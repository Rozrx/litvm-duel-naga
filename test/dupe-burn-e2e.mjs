/* Duplicate burn E2E (Bos 18 Des): excess copies above 3 burn for
   GEMS ONLY, server-authoritative, ledger recorded.
     node test/dupe-burn-e2e.mjs */
import fs from "fs";
import path from "path";
import os from "os";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "url";

let pass = 0, fail = 0;
const ck = (n, c) => { console.log((c ? "PASS " : "FAIL ") + n); c ? pass++ : fail++; };
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sqlite = new DatabaseSync(":memory:");
const wrap = (sql, args) => ({
  bind(...a) { return wrap(sql, a); },
  async first() { return sqlite.prepare(sql).get(...args) || null; },
  async all() { return { results: sqlite.prepare(sql).all(...args) }; },
  async run() {
    const info = sqlite.prepare(sql).run(...args);
    return { meta: { last_row_id: Number(info.lastInsertRowid), changes: Number(info.changes) } };
  },
});
const db = { prepare: (sql) => wrap(sql, []) };

const src = fs.readFileSync(path.join(root, "functions/api/[[route]].js"), "utf8");
const tmp = path.join(os.tmpdir(), "lf-route-dupe-test.mjs");
fs.writeFileSync(tmp, src);
const { onRequest } = await import("file://" + tmp);

let cookie = "";
async function call(route, method, body) {
  const req = new Request("https://game.test/api/" + route, {
    method,
    headers: { "content-type": "application/json",
      ...(cookie ? { cookie } : {}), "cf-connecting-ip": "1.2.3.4" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await onRequest({ request: req, env: { DB: db },
    params: { route: route.split("/") } });
  const sc = res.headers.get("set-cookie");
  if (sc && sc.includes("lf_session=") && !sc.includes("Max-Age=0"))
    cookie = sc.split(";")[0];
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

let r = await call("config", "GET");
ck("config dupeBurn keep=3 rates R10/SR50/UR200 gems",
  r.data.dupeBurn && r.data.dupeBurn.keep === 3 &&
  r.data.dupeBurn.rates.R === 10 && r.data.dupeBurn.rates.SR === 50 &&
  r.data.dupeBurn.rates.UR === 200);

r = await call("register", "POST", { username: "dupe_a", password: "testpass123" });
ck("register", r.status === 201);
const uid = sqlite.prepare("SELECT id FROM users WHERE username='dupe_a'").get().id;
const gems0 = sqlite.prepare("SELECT gems FROM economy WHERE user_id=?").get(uid).gems;
// Seed duplicates: pegasus R x7 (excess 4), medusa SR x5 (excess 2),
// zeus UR x4 (excess 1), harpy R x3 (no excess).
for (const [id, q] of [["pegasus", 7], ["medusa", 5], ["zeus", 4], ["harpy", 3]])
  sqlite.prepare(`INSERT INTO cards_owned (user_id, card_id, qty) VALUES (?,?,?)
    ON CONFLICT(user_id, card_id) DO UPDATE SET qty=?`).run(uid, id, q, q);

// Coin payout must be rejected (Gems only).
r = await call("econ/burn-duplicates", "POST", { cardId: "pegasus", currency: "coin" });
ck("coin payout rejected", r.status === 400 && /Gems only/.test(r.data.error || ""));
ck("nothing burned on reject",
  sqlite.prepare("SELECT qty FROM cards_owned WHERE user_id=? AND card_id='pegasus'").get(uid).qty === 7);

// Burn single card excess: 4 x R 10 = 40 Gems, keep 3.
r = await call("econ/burn-duplicates", "POST", { cardId: "pegasus", currency: "gems" });
ck("burn pegasus excess 4 -> +40 Gems",
  r.status === 200 && r.data.totalBurned === 4 && r.data.payout === 40 &&
  r.data.currency === "gems");
ck("pegasus kept at 3",
  sqlite.prepare("SELECT qty FROM cards_owned WHERE user_id=? AND card_id='pegasus'").get(uid).qty === 3);
ck("gems credited +40",
  sqlite.prepare("SELECT gems FROM economy WHERE user_id=?").get(uid).gems === gems0 + 40);
ck("state mirror owned pegasus=3", r.data.state.owned.pegasus === 3);

// Burn all remaining: medusa 2x50 + zeus 1x200 = 300 Gems.
r = await call("econ/burn-duplicates", "POST", { currency: "gems" });
ck("burn all -> 3 cards +300 Gems",
  r.status === 200 && r.data.totalBurned === 3 && r.data.payout === 300);
ck("medusa/zeus/harpy all at 3",
  ["medusa", "zeus", "harpy"].every((id) =>
    sqlite.prepare("SELECT qty FROM cards_owned WHERE user_id=? AND card_id=?").get(uid, id).qty === 3));
ck("gems total +340",
  sqlite.prepare("SELECT gems FROM economy WHERE user_id=?").get(uid).gems === gems0 + 340);

// Nothing left to burn.
r = await call("econ/burn-duplicates", "POST", { currency: "gems" });
ck("second burn-all rejected 400", r.status === 400);
r = await call("econ/burn-duplicates", "POST", { cardId: "harpy", currency: "gems" });
ck("burn at keep limit rejected 400", r.status === 400);
r = await call("econ/burn-duplicates", "POST", { cardId: "nope", currency: "gems" });
ck("invalid card rejected 400", r.status === 400);

// Ledger recorded both burns.
const led = sqlite.prepare(
  "SELECT detail FROM transactions WHERE user_id=? AND kind='dupe_burn' ORDER BY id").all(uid);
ck("ledger has 2 dupe_burn rows", led.length === 2);
const d0 = JSON.parse(led[0].detail), d1 = JSON.parse(led[1].detail);
ck("ledger details payout/currency",
  d0.payout === 40 && d0.currency === "gems" && d1.payout === 300 &&
  d1.details.length === 2);

// History mirror shows burn entries.
r = await call("me", "GET");
const hist = (r.data.state && r.data.state.history) || [];
ck("history shows dupe burn", hist.some((h) => h.kind === "dupe_burn"));

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
