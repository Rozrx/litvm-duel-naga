// Local harness: static files + real API handler on in-memory D1 shim.
// Used only for screenshots/timing; not deployed.
import http from "http";
import fs from "fs";
import path from "path";
import { DatabaseSync } from "node:sqlite";
import { onRequest } from "../functions/api/[[route]].js";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const sqlite = new DatabaseSync(":memory:");
const wrap = (sql, args) => ({
  _sql: sql, _args: args,
  bind(...a) { return wrap(sql, a); },
  async first() { return sqlite.prepare(sql).get(...args) || null; },
  async all() { return { results: sqlite.prepare(sql).all(...args) }; },
  async run() {
    const info = sqlite.prepare(sql).run(...args);
    return { meta: { last_row_id: Number(info.lastInsertRowid), changes: Number(info.changes) } };
  },
});
const batch = async (stmts) => {
  sqlite.exec("BEGIN");
  try {
    const out = [];
    for (const st of stmts) out.push(await st.run());
    sqlite.exec("COMMIT");
    return out;
  } catch (e) { sqlite.exec("ROLLBACK"); throw e; }
};
const db = { prepare: (sql) => wrap(sql, []), batch };
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
  ".webp": "image/webp", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg", ".json": "application/json", ".ico": "image/x-icon" };

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname.startsWith("/api/")) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const request = new Request("http://localhost" + url.pathname + url.search, {
      method: req.method,
      headers: { ...req.headers, "cf-connecting-ip": "1.2.3.4" },
      body: ["GET", "HEAD"].includes(req.method) ? undefined : body,
    });
    const out = await onRequest({ request, env: { DB: db },
      params: { route: url.pathname.slice(5).split("/") } });
    res.writeHead(out.status, Object.fromEntries(out.headers.entries()));
    res.end(Buffer.from(await out.arrayBuffer()));
    return;
  }
  let file = path.join(root, url.pathname === "/" ? "index.html" : url.pathname);
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); res.end("not found"); return;
  }
  res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
}).listen(8791, () => console.log("local harness on 8791"));
