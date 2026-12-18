/* Coin gacha pity E2E: real API handler + in-memory D1 stand-in.
     node test/pity-e2e.js
   Pity: 30 Coin packs without UR -> next Coin pack/box guarantees UR.
   Single = 1, Box = 10. Any UR resets. NFT gacha untouched. */
const fs = require("fs");
const path = require("path");
const os = require("os");
const { DatabaseSync } = require("node:sqlite");

let pass = 0, fail = 0;
const ck = (n, c) => { console.log((c ? "PASS " : "FAIL ") + n); c ? pass++ : fail++; };
const UR = new Set(["hydra","fenrir","cerberus","zeus","odin","poseidon",
  "aurelion","voidragon","voltragon","aegisprime","voidreaper","stormtitan"]);

function makeDb() {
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
  return { prepare: (sql) => wrap(sql, []), _sqlite: sqlite };
}

async function main() {
  const handlerSrc = fs.readFileSync(
    path.join(__dirname, "..", "functions", "api", "[[route]].js"), "utf8");
  const tmpFile = path.join(os.tmpdir(), "lf-route-pity-test.mjs");
  fs.writeFileSync(tmpFile, handlerSrc);
  const { onRequest } = await import("file://" + tmpFile);
  const db = makeDb();

  function client() {
    let cookie = "";
    return async (route, method, body) => {
      const req = new Request("https://game.test/api/" + route, {
        method,
        headers: { "content-type": "application/json",
          ...(cookie ? { cookie } : {}), "cf-connecting-ip": "1.2.3.4" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const res = await onRequest({ request: req, env: { DB: db },
        params: { route: route.split("/") } });
      const setCookie = res.headers.get("set-cookie");
      if (setCookie && setCookie.includes("lf_session=") && !setCookie.includes("Max-Age=0"))
        cookie = setCookie.split(";")[0];
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
  }
  const A = client(), B = client();
  const uid = (name) => db._sqlite.prepare(
    "SELECT id FROM users WHERE username = ?").get(name).id;
  const setCoin = (name, coin) => db._sqlite.prepare(
    "UPDATE economy SET coin = ? WHERE user_id = ?").run(coin, uid(name));
  const setPity = (name, counter) => db._sqlite.prepare(
    `INSERT INTO gacha_pity (user_id, counter, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET counter = excluded.counter`)
    .run(uid(name), counter, Date.now());

  let r = await A("config", "GET");
  ck("config pity limit 30 coinOnly", r.data.gachaPity &&
    r.data.gachaPity.limit === 30 && r.data.gachaPity.coinOnly === true);
  ck("config NFT gacha unchanged (box .10/100, single .01/5, direct .05/20)",
    r.data.nftGacha.box.price === "0.10" && r.data.nftGacha.box.odds === 100 &&
    r.data.nftGacha.single.price === "0.01" && r.data.nftGacha.single.odds === 5 &&
    r.data.nftGacha.direct.price === "0.05" && r.data.nftGacha.direct.odds === 20);

  r = await A("register", "POST", { username: "pity_a", password: "testpass123" });
  ck("register pity 0/30 in state", r.status === 201 &&
    r.data.state.gachaPity.counter === 0 && r.data.state.gachaPity.limit === 30 &&
    r.data.state.gachaPity.due === false);
  setCoin("pity_a", 10000);

  // Forged client pity must be ignored (server counter wins).
  const forged = { ...r.data.state, gachaPity: { counter: 30, limit: 30, due: true } };
  await A("state", "PUT", { state: forged });
  r = await A("me", "GET");
  ck("forged pity counter ignored", r.data.state.gachaPity.counter === 0);

  // Due pity: next single pack guarantees a UR and resets.
  setPity("pity_a", 30);
  r = await A("me", "GET");
  ck("counter 30 shows due", r.data.state.gachaPity.counter === 30 &&
    r.data.state.gachaPity.due === true && r.data.state.gachaPity.remaining === 0);
  r = await A("econ/pack", "POST", { pack: "myth", n: 1, premium: false });
  ck("pity triggered on next pack", r.status === 200 && r.data.pity.triggered === true);
  ck("pity pack contains UR", r.data.cards.some((id) => UR.has(id)));
  ck("counter resets to 0 after pity UR",
    r.data.pity.counter === 0 && r.data.state.gachaPity.counter === 0);

  // No-UR increments by 1 (single) / resets on natural UR.
  let sawIncrement = false, sawReset = false;
  for (let i = 0; i < 40 && !(sawIncrement && sawReset); i++) {
    setPity("pity_a", 5);
    r = await A("econ/pack", "POST", { pack: "gods", n: 1, premium: false });
    const gotUR = r.data.cards.some((id) => UR.has(id));
    if (gotUR) { sawReset = r.data.pity.counter === 0; }
    else { sawIncrement = r.data.pity.counter === 6; }
    if (r.data.pity.counter !== (gotUR ? 0 : 6)) break;
  }
  ck("single no-UR: counter +1 (5->6)", sawIncrement);
  ck("natural UR: counter resets to 0", sawReset);

  // Box counts as 10, capped at 30.
  let boxOk = false;
  for (let i = 0; i < 20 && !boxOk; i++) {
    setPity("pity_a", 25);
    r = await A("econ/pack", "POST", { pack: "dragon", n: 10, premium: false });
    const gotUR = r.data.cards.some((id) => UR.has(id));
    boxOk = gotUR ? r.data.pity.counter === 0
                  : (r.data.pity.counter === 30 && r.data.pity.due === true);
    if (!gotUR) break; // capped case proven
  }
  ck("box counts 10 capped at 30 (or UR resets)", boxOk);

  // Per-account isolation.
  setPity("pity_a", 30);
  r = await B("register", "POST", { username: "pity_b", password: "testpass123" });
  ck("other account pity starts 0", r.data.state.gachaPity.counter === 0);
  r = await A("me", "GET");
  ck("first account pity untouched by second", r.data.state.gachaPity.counter === 30);

  console.log(`\n${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
