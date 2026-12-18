/* Dragonforge Ascendant pack E2E: server RNG/economy + frontend data.
     node test/dragon-pack-e2e.js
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
  const root = path.join(__dirname, "..");
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const dragonIds = [...html.matchAll(/^\s+(\w+):\{name:"[^"]+"[^\n]*pack:"dragon"/gm)]
    .map((m) => m[1]);
  ck("frontend: tepat 18 kartu dragon", dragonIds.length === 18);
  ck("frontend: 3 UR naga aurelion/voidragon/voltragon",
    ["aurelion", "voidragon", "voltragon"].every((id) =>
      new RegExp(`${id}:\\{[^\\n]*rar:"UR"[^\\n]*pack:"dragon"`).test(html)));
  ck("frontend: pack Dragonforge Ascendant terdaftar",
    html.includes('dragon:{name:"Dragonforge Ascendant"'));
  ck("frontend: NFT shop dragon LIVE (tanpa COMING NEXT)",
    !html.includes('nftReady:false') && !html.includes('COMING NEXT') &&
    html.includes('BURN → 10,000 AEGIS'));
  const imgs = [...html.matchAll(/pack:"dragon",fx:"[^"]+"\}|pack:"dragon"\}/g)];
  ck("frontend: semua kartu dragon punya pack dragon", imgs.length === 18);
  const imgNames = [...html.matchAll(/img:"([^"]+)"[^\n]*pack:"dragon"/g)].map((m) => m[1]);
  ck("artwork: 18 gambar kartu berbeda dan file ada",
    new Set(imgNames).size === 18 &&
    imgNames.every((n) => fs.existsSync(path.join(root, "assets", `${n}.webp`))));
  const monsterImgs = ["aurelion", "voidragon", "voltragon", "aurorawing", "nerion",
    "thornwyrm", "dunefang", "pyrewing", "emberwhelp"];
  ck("artwork: 9 hologram monster naga ada",
    monsterImgs.every((n) => fs.existsSync(path.join(root, "assets", "holo", `${n}.webp`))));

  const handlerSrc = fs.readFileSync(
    path.join(root, "functions", "api", "[[route]].js"), "utf8");
  const tmpFile = path.join(os.tmpdir(), "lf-route-dragon-test.mjs");
  fs.writeFileSync(tmpFile, handlerSrc);
  const { onRequest } = await import("file://" + tmpFile);
  const db = makeDb();

  function client() {
    let cookie = "";
    return async (route, method, body) => {
      const req = new Request("https://game.test/api/" + route, {
        method,
        headers: { "content-type": "application/json",
          ...(cookie ? { cookie } : {}), "cf-connecting-ip": "5.6.7.8" },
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

  const A = client();
  let r = await A("register", "POST", { username: "dragon_uji", password: "testpass123" });
  ck("register akun uji", r.status === 201 && r.data.state.gems === 1000);

  r = await A("econ/pack", "POST", { pack: "dragon", n: 1, premium: false });
  ck("single pack dragon: -50 gems +3 kartu",
    r.status === 200 && r.data.cards.length === 3 && r.data.state.gems === 950);
  ck("single pack: semua kartu dari series dragon",
    r.data.cards.every((id) => dragonIds.includes(id)));
  ck("single pack: koleksi server bertambah 3",
    Object.values(r.data.state.owned).reduce((a, b) => a + b, 0) === 3);

  r = await A("econ/pack", "POST", { pack: "dragon", n: 10, premium: false });
  ck("booster box dragon: -450 gems +30 kartu, SR+ terjamin",
    r.status === 200 && r.data.cards.length === 30 && r.data.state.gems === 500 &&
    r.data.cards.every((id) => dragonIds.includes(id)));

  // Test-only balance top-up in the in-memory DB to exercise premium box.
  db._sqlite.prepare(
    "UPDATE economy SET coin = 1000 WHERE user_id = (SELECT id FROM users WHERE username='dragon_uji')")
    .run();
  r = await A("econ/pack", "POST", { pack: "dragon", n: 10, premium: true });
  const premiumUrs = (r.data.cards || []).filter((id) =>
    ["aurelion", "voidragon", "voltragon"].includes(id)).length;
  ck("premium box dragon: -250 coin +30 kartu + minimal 1 UR naga",
    r.status === 200 && r.data.cards.length === 30 && r.data.state.coin === 750 &&
    premiumUrs >= 1 && r.data.cards.every((id) => dragonIds.includes(id)));

  const ledgerRows = db._sqlite.prepare(
    "SELECT detail FROM transactions WHERE kind='pack_open'").all();
  ck("ledger: 3 pack_open dragon tercatat",
    ledgerRows.length === 3 && ledgerRows.every((x) => x.detail.includes('"pack":"dragon"')));

  const before = (await A("me", "GET")).data.state;
  const forged = { ...before, gems: 9999999, coin: 9999999,
    owned: { ...before.owned, aurelion: 9999 } };
  r = await A("state", "PUT", { state: forged });
  ck("anti-karang: PUT owned aurelion 9999 diabaikan server",
    r.status === 200 && (r.data.state.owned.aurelion || 0) === (before.owned.aurelion || 0) &&
    r.data.state.gems === before.gems && r.data.state.coin === before.coin);

  const deck = {};
  let deckTotal = 0;
  for (const [id, qty] of Object.entries(before.owned)) {
    if (deckTotal >= 24) break;
    deck[id] = Math.min(qty, 3, 24 - deckTotal);
    deckTotal += deck[id];
  }
  r = await A("state", "PUT", { state: { ...before, deck } });
  ck("deck kartu naga tersimpan dari koleksi sah",
    r.status === 200 && Object.keys(r.data.state.deck).length > 0 &&
    Object.keys(r.data.state.deck).every((id) => dragonIds.includes(id)));

  r = await A("combine", "POST", { cardId: "aurelion" });
  ck("combine UR naga ditolak sampai mint NFT siap (tidak membakar kartu)",
    r.status === 400);

  const B = client();
  r = await B("login", "POST", { username: "dragon_uji", password: "testpass123" });
  ck("login perangkat kedua: koleksi dragon utuh",
    r.status === 200 &&
    Object.values(r.data.state.owned).reduce((a, b) => a + b, 0) === 63 &&
    Object.keys(r.data.state.deck).length > 0);

  console.log(`\n${pass} PASS, ${fail} FAIL`);
  if (fail) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
