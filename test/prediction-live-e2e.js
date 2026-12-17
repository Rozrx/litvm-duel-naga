/* Live prediction market E2E: real handler + in-memory D1, mocked feeds.
   node test/prediction-live-e2e.js */
const fs = require("fs"); const path = require("path"); const os = require("os");
const { DatabaseSync } = require("node:sqlite");
let pass = 0, fail = 0;
const ck = (n, c) => { console.log((c ? "PASS " : "FAIL ") + n); c ? pass++ : fail++; };

let btcPrice = 100, ethPrice = 50;
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  const json = (obj) => new Response(JSON.stringify(obj),
    { status: 200, headers: { "content-type": "application/json" } });
  if (u.includes("api.coinbase.com"))
    return json({ data: { amount: String(u.includes("BTC") ? btcPrice : ethPrice) } });
  if (u.includes("query1.finance.yahoo.com"))
    return json({ chart: { result: [{ meta: { regularMarketPrice: 7000 } }] } });
  if (u.includes("thesportsdb.com") && u.includes("eventsnextleague"))
    return json({ events: [{ idEvent: "999", strHomeTeam: "Arsenal",
      strAwayTeam: "Chelsea", strTimestamp: new Date(Date.now() + 864e5).toISOString().slice(0, 19),
      strHomeTeamBadge: "https://example.com/a.png", strAwayTeamBadge: "https://example.com/c.png",
      strLeagueBadge: null }] });
  if (u.includes("rpc.testnet.liteforge")) {
    const body = JSON.parse(opts.body);
    if (body.method === "eth_call")
      return json({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(63) + "1" });
    return json({ jsonrpc: "2.0", id: 1, result: null });
  }
  throw new Error("unexpected fetch " + u);
};

function makeDb() {
  const sqlite = new DatabaseSync(":memory:");
  const wrap = (sql, args) => ({
    bind(...a) { return wrap(sql, a); },
    async first() { return sqlite.prepare(sql).get(...args) || null; },
    async all() { return { results: sqlite.prepare(sql).all(...args) }; },
    async run() { const i = sqlite.prepare(sql).run(...args);
      return { meta: { last_row_id: Number(i.lastInsertRowid), changes: Number(i.changes) } }; },
  });
  return { prepare: (sql) => wrap(sql, []), _sqlite: sqlite };
}

async function main() {
  const src = fs.readFileSync(path.join(__dirname, "..", "functions", "api", "[[route]].js"), "utf8");
  const tmp = path.join(os.tmpdir(), "lf-route-pred-test.mjs");
  fs.writeFileSync(tmp, src);
  const { onRequest } = await import("file://" + tmp);
  const db = makeDb();
  function client() {
    let cookie = "";
    return async (route, method, body) => {
      const req = new Request("https://game.test/api/" + route, { method,
        headers: { "content-type": "application/json",
          ...(cookie ? { cookie } : {}), "cf-connecting-ip": "1.2.3.4" },
        body: body === undefined ? undefined : JSON.stringify(body) });
      const res = await onRequest({ request: req, env: { DB: db },
        params: { route: route.split("/") } });
      const sc = res.headers.get("set-cookie");
      if (sc && sc.includes("lf_session=") && !sc.includes("Max-Age=0"))
        cookie = sc.split(";")[0];
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
  }
  const A = client(), B = client(), H = client();
  await A("register", "POST", { username: "pred_a", password: "testpass123" });
  await B("register", "POST", { username: "pred_b", password: "testpass123" });
  await H("register", "POST", { username: "pred_h", password: "testpass123" });

  let r = await A("pred/markets", "GET");
  const btc5 = r.data.markets.find((m) => m.asset === "BTC" && m.meta.label === "5 min");
  ck("markets live: BTC 5m ada, strike=100, livePrice=100, source Coinbase",
    !!btc5 && btc5.strike === 100 && btc5.livePrice === 100 && btc5.source === "Coinbase");
  ck("markets: ETH/SPX/AAPL/EPL ada",
    ["ETH", "SPX", "AAPL", "EPL"].every((a) => r.data.markets.some((m) => m.asset === a)));
  const epl = r.data.markets.find((m) => m.asset === "EPL");
  ck("football: Arsenal vs Chelsea + badge", !!epl && epl.meta.home === "Arsenal" && !!epl.meta.homeBadge);

  // Coin balances for the new Coin-stake prediction (owner 2026-12-17)
  for (const u of ["pred_a", "pred_b"]) {
    const uid = db._sqlite.prepare("SELECT id FROM users WHERE username=?").get(u).id;
    db._sqlite.prepare(`INSERT INTO economy (user_id, gems, coin, token_tenths, wins, losses, rp, story, snapshot_at, updated_at)
      VALUES (?, 1000, 1000, 0, 0, 0, 0, 0, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET coin = 1000`).run(uid, Date.now(), Date.now());
  }
  r = await A("pred/bet", "POST", { marketId: btc5.id, pick: "yes", stake: 100 });
  ck("bet COIN yes 100 escrow (coin 1000->900, gems utuh 1000)",
    r.status === 200 && r.data.currency === "coin" && r.data.state.coin === 900 && r.data.state.gems === 1000);
  r = await A("pred/bet", "POST", { marketId: btc5.id, pick: "no", stake: 100 });
  ck("bet dobel market sama 409", r.status === 409);
  r = await B("pred/bet", "POST", { marketId: btc5.id, pick: "no", stake: 100 });
  ck("bet lawan no 100 Coin", r.status === 200 && r.data.state.coin === 900);
  r = await A("pred/markets", "GET");
  const m1 = r.data.markets.find((m) => m.id === btc5.id);
  ck("pool pari-mutuel coin yes100/no100 yesPct50", m1.pool.coinYes === 100 && m1.pool.coinNo === 100 && m1.yesPct === 50);

  // Holder: link wallet row + token balance, on-chain balanceOf mock = 1
  const hid = db._sqlite.prepare("SELECT id FROM users WHERE username='pred_h'").get().id;
  db._sqlite.prepare("INSERT INTO wallets (user_id, address, chain_id, linked_at) VALUES (?, ?, 4441, ?)")
    .run(hid, "0xa661bf4b21cd782a4d4d84bee10957ad5873cf27", Date.now());
  db._sqlite.prepare("UPDATE economy SET token_tenths = 5000 WHERE user_id = ?").run(hid);
  r = await H("pred/markets", "GET");
  ck("holder terdeteksi on-chain", r.data.holder === true);
  r = await H("pred/bet", "POST", { marketId: btc5.id, pick: "yes", stake: 100 });
  ck("holder bet AEGIS 100 (500->400)", r.status === 200 && r.data.currency === "aegis" && r.data.state.token === 400);

  // Expire + price rises to 110 -> YES wins
  db._sqlite.prepare("UPDATE pred_markets SET close_at = ? WHERE id = ?").run(Date.now() - 1000, btc5.id);
  btcPrice = 110;
  r = await A("pred/bet", "POST", { marketId: btc5.id, pick: "yes", stake: 10 });
  ck("bet sesudah kunci ditolak", r.status === 409 || r.status === 400);
  r = await A("pred/markets", "GET");
  const resolved = r.data.markets.find((m) => m.id === btc5.id);
  ck("resolusi harga nyata: close 110 result yes source Coinbase",
    resolved && resolved.status === "resolved" && resolved.closePrice === 110 && resolved.result === "yes");
  r = await A("me", "GET");
  ck("pemenang Coin: 900 + 100 stake + 95 profit (fee 5%) = 1095, gems utuh", r.data.state.coin === 1095 && r.data.state.gems === 1000);
  r = await B("me", "GET");
  ck("kalah Coin tetap 900", r.data.state.coin === 900);
  r = await H("me", "GET");
  ck("holder menang: AEGIS kembali 500 (pool lawan 0) + bonus COIN 2x=200, gems utuh 1000",
    r.data.state.token === 500 && r.data.state.coin === 200 && r.data.state.gems === 1000);
  r = await A("pred/positions", "GET");
  ck("posisi tercatat settled payoutCoin 195", r.data.positions[0].status === "settled" && r.data.positions[0].payoutCoin === 195);
  const coinBefore = (await A("me", "GET")).data.state.coin;
  await A("pred/markets", "GET");
  r = await A("me", "GET");
  ck("settle idempotent saldo tidak dobel", r.data.state.coin === coinBefore);
  // Coin stake cap 250 for non-holders
  r = await A("pred/markets", "GET");
  const eth5 = r.data.markets.find((m) => m.asset === "ETH" && m.meta.label === "5 min" && m.status === "open");
  r = await A("pred/bet", "POST", { marketId: eth5.id, pick: "yes", stake: 300 });
  ck("stake Coin 300 > cap 250 ditolak 400", r.status === 400);
  // Legacy Gems positions (placed before the change) settle in Gems
  const aid = db._sqlite.prepare("SELECT id FROM users WHERE username='pred_a'").get().id;
  const bid = db._sqlite.prepare("SELECT id FROM users WHERE username='pred_b'").get().id;
  db._sqlite.prepare("UPDATE economy SET gems = 900 WHERE user_id IN (?, ?)").run(aid, bid);
  const insPos = db._sqlite.prepare(`INSERT INTO pred_positions
    (user_id, market_id, pick, stake, holder, currency, bonus_currency, status, created_at)
    VALUES (?, ?, ?, 100, 0, 'gems', 'gems', 'open', ?)`);
  insPos.run(aid, eth5.id, "yes", Date.now());
  insPos.run(bid, eth5.id, "no", Date.now());
  db._sqlite.prepare("UPDATE pred_markets SET close_at = ? WHERE id = ?").run(Date.now() - 1000, eth5.id);
  ethPrice = 60;
  await A("pred/markets", "GET");
  r = await A("me", "GET");
  ck("posisi Gems lama menang settle Gems 900+195=1095 (Coin tidak berubah)",
    r.data.state.gems === 1095 && r.data.state.coin === coinBefore);
  r = await B("me", "GET");
  ck("posisi Gems lama kalah tetap 900 Gems", r.data.state.gems === 900);
  r = await A("econ/pred-bet", "POST", { kind: "market", eventIdx: 0, dir: "up", stake: 100 });
  ck("market simulasi lama ditutup 410", r.status === 410);

  console.log(`\n${pass} PASS, ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
