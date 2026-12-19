/* Server-authoritative economy E2E: real API handler + in-memory D1
   stand-in (node:sqlite). Proves client-forged balances/cards are
   ignored and every economy path is decided by the server.
     node test/economy-e2e.js
*/
const fs = require("fs");
const path = require("path");
const os = require("os");
const { DatabaseSync } = require("node:sqlite");

let pass = 0, fail = 0;
const ck = (n, c) => { console.log((c ? "PASS " : "FAIL ") + n); c ? pass++ : fail++; };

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
  const tmpFile = path.join(os.tmpdir(), "lf-route-econ-test.mjs");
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

  // Pre-v4 style account: register, then simulate legacy state by
  // deleting economy row and writing old blob, to prove snapshot.
  let r = await A("register", "POST", { username: "econ_a", password: "testpass123" });
  ck("register econ_a gems=1000", r.status === 201 && r.data.state.gems === 1000);
  db._sqlite.prepare("DELETE FROM economy WHERE user_id = (SELECT id FROM users WHERE username='econ_a')").run();
  const legacyBlob = { gems: 2345, coin: 88, token: 9, owned: { hydra: 3, zeus: 2, pegasus: 4 },
    deck: { pegasus: 2 }, wins: 10, losses: 2, rp: 450, story: 4, name: "econ_a", history: [], nfts: [] };
  db._sqlite.prepare("UPDATE users SET state = ? WHERE username = 'econ_a'")
    .run(JSON.stringify(legacyBlob));
  r = await A("me", "GET");
  ck("migration snapshot utuh gems2345 coin88 token9 hydra3 wins10 rp450 story4",
    r.data.state.gems === 2345 && r.data.state.coin === 88 && r.data.state.token === 9 &&
    r.data.state.owned.hydra === 3 && r.data.state.owned.pegasus === 4 &&
    r.data.state.wins === 10 && r.data.state.rp === 450 && r.data.state.story === 4);

  // CHEAT: forged PUT state
  const forged = { ...r.data.state, gems: 9999999, coin: 9999999, token: 999999,
    owned: { hydra: 9999, zeus: 9999 }, wins: 99999, story: 99,
    nfts: [{ id: "hydra", token: 777, onchain: true }] };
  r = await A("state", "PUT", { state: forged });
  ck("PUT palsu diabaikan: gems tetap 2345", r.status === 200 && r.data.state.gems === 2345);
  ck("PUT palsu: coin/token/hydra tetap server",
    r.data.state.coin === 88 && r.data.state.token === 9 && r.data.state.owned.hydra === 3);
  ck("PUT palsu: NFT onchain palsu tidak masuk", r.data.state.nfts.length === 0);
  ck("PUT palsu: economyIgnored=true", r.data.economyIgnored === true);
  r = await A("me", "GET");
  ck("GET /me sesudah curang tetap 2345/88/9", r.data.state.gems === 2345 && r.data.state.coin === 88);

  // Pack: server RNG + cost
  r = await A("econ/pack", "POST", { pack: "myth", n: 1, premium: false });
  ck("pack normal: -17 coin, +3 kartu server",
    r.status === 200 && r.data.cards.length === 3 && r.data.state.coin === 71 && r.data.state.gems === 2345);
  const ownedTotal = Object.values(r.data.state.owned).reduce((a, b) => a + b, 0);
  ck("pack: kartu server masuk owned", ownedTotal >= 12);
  r = await A("econ/pack", "POST", { pack: "myth", n: 10, premium: false });
  ck("pack box normal: coin 71 < 150 ditolak", r.status === 400);
  r = await A("econ/pack", "POST", { pack: "gods", n: 10, premium: true });
  ck("pack premium box: coin 88 < 400 ditolak", r.status === 400);

  // Exchange
  r = await A("econ/exchange", "POST", { kind: "gems" });
  ck("exchange 100 gems -> +25 coin fee 10% (2245/96)",
    r.status === 200 && r.data.state.gems === 2245 && r.data.state.coin === 96);
  r = await A("econ/exchange", "POST", { kind: "aegis" });
  ck("exchange aegis: token 9 < 10 ditolak", r.status === 400);

  // Duel reward + cooldown + story sequential
  r = await A("econ/duel-result", "POST", { win: true, storyIdx: 4 });
  ck("duel win: +300 gems +15 coin, story4 first-clear +500",
    r.status === 200 && r.data.state.gems === 3045 && r.data.state.coin === 111 &&
    r.data.storyBonus === 500 && r.data.state.story === 5 && r.data.state.wins === 11);
  r = await A("econ/duel-result", "POST", { win: true, storyIdx: 4 });
  ck("duel reward cooldown 30dtk: klaim berulang 429", r.status === 429);

  // Missions: progress server, claim once
  await A("econ/mission-progress", "POST", { id: "summon", n: 3 });
  await A("econ/mission-progress", "POST", { id: "summon", n: 3 });
  r = await A("econ/mission-progress", "POST", { id: "summon", n: 3 });
  ck("mission summon prog cap 8", r.data.missions.prog.summon === 8);
  r = await A("econ/mission-progress", "POST", { id: "win", n: 1 });
  ck("mission win tidak bisa di-report client", r.status === 400);
  const gemsBefore = (await A("me", "GET")).data.state.gems;
  r = await A("econ/mission-claim", "POST", { id: "summon" });
  ck("mission claim +100 gems +10 coin",
    r.status === 200 && r.data.state.gems === gemsBefore + 100);
  r = await A("econ/mission-claim", "POST", { id: "summon" });
  ck("mission claim kedua ditolak", r.status === 400);

  // Prediction: bet deducts, settle before end rejected, settle pays server-side
  const preBet = (await A("me", "GET")).data.state;
  r = await A("econ/pred-bet", "POST", { kind: "duel", a: 0, b: 1, side: "a", stake: 100 });
  ck("pred duel bet GEMS -100 (coin utuh)", r.status === 200 && r.data.currency === "gems" &&
    r.data.state.gems === preBet.gems - 100 && r.data.state.coin === preBet.coin);
  const betId = r.data.betId;
  r = await A("econ/pred-bet", "POST", { kind: "duel", a: 0, b: 1, side: "a", stake: 100 });
  ck("pred bet dobel event sama 409", r.status === 409);
  r = await A("econ/pred-settle", "POST", { betId });
  ck("pred settle sebelum berakhir 409", r.status === 409);
  db._sqlite.prepare("UPDATE pred_bets SET settle_after = 0 WHERE id = ?").run(betId);
  r = await A("econ/pred-settle", "POST", { betId });
  ck("pred settle server memutuskan + payout tercatat",
    r.status === 200 && typeof r.data.won === "boolean");
  const coinAfterSettle = r.data.state.gems;
  r = await A("econ/pred-settle", "POST", { betId });
  ck("pred settle ulang idempotent, saldo tidak dobel",
    r.status === 200 && r.data.already === true && r.data.state.gems === coinAfterSettle);

  // NFT gacha free-grant closed
  r = await A("econ/nft-gacha", "POST", { pack: "myth", kind: "box" });
  ck("legacy econ/nft-gacha 410 tanpa grant (live via /nft-gacha/order+verify)", r.status === 410);

  // Market escrow between two accounts
  r = await B("register", "POST", { username: "econ_b", password: "testpass123" });
  ck("register econ_b", r.status === 201);
  r = await A("market/list", "POST", { cardId: "pegasus" });
  ck("market list pegasus harga server 50, kartu escrow keluar",
    r.status === 200 && r.data.price === 50 && r.data.state.owned.pegasus === 3);
  const listingId = r.data.listingId;
  r = await B("market/listings", "GET");
  ck("market listings terlihat pembeli", r.data.listings.some((m) => m.id === listingId));
  const aGemsBefore = (await A("me", "GET")).data.state.gems;
  r = await B("market/buy", "POST", { listingId });
  ck("market buy: pembeli -50 gems +1 pegasus",
    r.status === 200 && r.data.state.gems === 950 && r.data.state.owned.pegasus === 1);
  r = await A("me", "GET");
  ck("market buy: penjual +50 gems dari server", r.data.state.gems === aGemsBefore + 50);
  r = await B("market/buy", "POST", { listingId });
  ck("market buy listing terjual ditolak", r.status === 404);
  r = await A("market/list", "POST", { cardId: "hydra" });
  const lid2 = r.data.listingId;
  r = await A("market/cancel", "POST", { listingId: lid2 });
  ck("market cancel: kartu kembali", r.status === 200 && r.data.state.owned.hydra === 3);

  // Legacy claim: new account (post-v4) not eligible
  r = await B("claim-legacy", "POST", { state: { gems: 50000, coin: 10000, token: 5000, owned: { hydra: 999 } } });
  ck("claim-legacy akun baru ditolak 403 (anti farming save palsu)", r.status === 403);
  r = await B("me", "GET");
  ck("saldo econ_b tidak berubah sesudah claim palsu", r.data.state.gems === 950 && !r.data.state.owned.hydra);

  // AEGIS pools reconcile
  const pools = db._sqlite.prepare("SELECT pool, cap_tenths, issued_tenths FROM aegis_pools").all();
  const capSum = pools.reduce((a, p) => a + p.cap_tenths, 0);
  ck("AEGIS pool caps total = 10B supply (tenths)", capSum === 100000000000);
  ck("AEGIS pool tidak ada yang negatif / melebihi cap",
    pools.every((p) => p.issued_tenths >= 0 && p.issued_tenths <= p.cap_tenths));
  const eco = pools.find((p) => p.pool === "ecosystem");
  ck("ecosystem issued = token snapshot 9 AEGIS (90 tenths)", eco.issued_tenths === 90);
  const locked = pools.filter((p) => p.pool.includes("locked") || p.pool.includes("vesting"));
  ck("pool terkunci tidak pernah diterbitkan", locked.every((p) => p.issued_tenths === 0));

  // Ledger has economy entries
  const kinds = db._sqlite.prepare("SELECT DISTINCT kind FROM transactions").all().map((x) => x.kind);
  ck("ledger mencatat snapshot/pack/exchange/duel/mission/pred/market",
    ["economy_snapshot", "pack_open", "exchange", "duel_reward", "mission_claim",
     "pred_bet", "pred_settle", "market_list", "market_buy", "market_sold"]
      .every((k) => kinds.includes(k)));

  // Exchange daily cap: already used 100 today, 9 more OK, 11th rejected
  let capOk = true;
  for (let i = 0; i < 9; i++) {
    r = await A("econ/exchange", "POST", { kind: "gems" });
    if (r.status !== 200) capOk = false;
  }
  ck("exchange sampai cap 1000 gems/hari OK", capOk);
  r = await A("econ/exchange", "POST", { kind: "gems" });
  ck("exchange lewat cap harian 429", r.status === 429);

  console.log(`\n${pass} PASS, ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
