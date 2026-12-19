/* Bug Mat 20 Des 2026: Fenrir/Rite deck lama, Processing basi PvP,
   label giliran Casual, teks tanpa spasi, Market cancel, Prediction basi,
   format angka. Handler server asli + audit klien.
     node test/mat7-e2e.js */
const fs = require("fs"); const path = require("path"); const os = require("os");
const { DatabaseSync } = require("node:sqlite");
let pass = 0, fail = 0;
const ck = (n, c) => { console.log((c ? "PASS " : "FAIL ") + n); c ? pass++ : fail++; };

function makeDb() {
  const sqlite = new DatabaseSync(":memory:");
  const wrap = (sql, args) => ({
    _sql: sql, _args: args,
    bind(...a) { return wrap(sql, a); },
    async first() { return sqlite.prepare(sql).get(...args) || null; },
    async all() { return { results: sqlite.prepare(sql).all(...args) }; },
    async run() {
      const i = sqlite.prepare(sql).run(...args);
      return { meta: { last_row_id: Number(i.lastInsertRowid), changes: Number(i.changes) } };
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
  return { prepare: (sql) => wrap(sql, []), batch, _sqlite: sqlite };
}

async function main() {
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  const route = fs.readFileSync(path.join(__dirname, "..", "functions", "api", "[[route]].js"), "utf8");

  /* Fenrir: starter berpasangan + repair deck lama di server & klien */
  ck("starter klien: fenrir + ritelabyrinth",
    /STARTER=\{[^}]*fenrir:1[^}]*ritelabyrinth:1/.test(html) ||
    /STARTER=\{[^}]*ritelabyrinth:1[^}]*fenrir:1/.test(html));
  ck("starter server: fenrir + ritelabyrinth",
    /STARTER_DECK = \[[^\]]*"fenrir","ritelabyrinth"/.test(route));
  ck("klien punya repairRitualDeck", html.includes("function repairRitualDeck"));
  ck("server punya repairRitualDeck", route.includes("function repairRitualDeck"));
  ck("AUTO BUILD memakai repair", /function autoBuild[\s\S]{0,4000}repairRitualDeck/.test(html));

  /* Processing: watchdog pendek + cek umur saat render/tick + reset PvP */
  ck("Processing watchdog <= 3 detik", /_lfBusyW=setTimeout\(lfBusyReset,Math\.max\(0,2500-/.test(html));
  ck("Processing dicek umurnya di renderDuel/pvpTick",
    html.includes("lfBusyAgeCheck") && (html.match(/lfBusyAgeCheck\(\)/g) || []).length >= 3);
  ck("Processing reset saat view PvP diterapkan",
    /function pvpApplyView[\s\S]{0,900}lfBusyReset\(\)/.test(html));

  /* Label giliran Casual memakai turnSeq (giliran global), bukan turn ronde */
  ck("HUD Casual: TURN memakai D.turnSeq", html.includes("TURN ${D.pvpServer?D.turn:(D.turnSeq"));
  ck("HUD Casual: tidak lagi TURN ${D.turn} polos", !html.includes("TURN ${D.turn} ·"));

  /* Teks tanpa spasi: ikon mata uang + angka harus berspasi */
  ck("tidak ada ◆100 / ◆1,000 nempel", !/◆\d/.test(html));
  ck("tombol harga pack berspasi", !/coinic">C<\/span>\d/.test(html));
  ck("stake Prediction berspasi", !/\$\{(?:holder\?AEGIS_IC:GEMS_IC)\}\$\{stake/.test(html));

  /* Market cancel: tidak bergantung cache listings, update history+cache */
  ck("marketCancel tidak diam bila listing tak di cache",
    !/async function marketCancel\(lid\)\{\s*const l=MKT\.listings\[lid\];if\(!l\)return;/.test(html));
  ck("marketCancel memperbarui MKT_HISTORY", /async function marketCancel[\s\S]{0,1600}MKT_HISTORY/.test(html));
  ck("marketCancel mengosongkan cache market", /async function marketCancel[\s\S]{0,1600}_mktCacheAt=0/.test(html));

  /* Prediction: segar saat masuk/kembali + umur harga bergerak + label basi */
  ck("Prediction force-fetch saat masuk menu", html.includes('name==="predict"&&S.predTab==="market"') && html.includes("lmFetch(true)"));
  ck("Prediction throttle <= 5 detik", /lmFetch[\s\S]{0,400}Date\.now\(\)-PRED\.live\.at<5000/.test(html));
  ck("umur harga Prediction diperbarui tiap tick", html.includes("data-price-at") &&
    /function predPaint[\s\S]{0,1200}data-price-at/.test(html));
  ck("harga basi dilabeli stale", html.includes("stale — refreshing"));

  /* Format angka: locale tetap en-US, AEGIS satu desimal konsisten */
  const bareLocale = [...html.matchAll(/\.toLocaleString\(\)/g)].length;
  const dateLocale = [...html.matchAll(/new Date\([^)]*\)\.toLocaleString\(\)/g)].length;
  ck("tidak ada toLocaleString() angka tanpa locale", bareLocale === dateLocale);
  ck("tokennum memakai fmtLedgerAegis", /tokennum"\)\.forEach\(e=>e\.textContent=fmtLedgerAegis\(S\.token\)\)/.test(html));
  ck("curAmt AEGIS satu desimal", /function curAmt[\s\S]{0,200}fmtLedgerAegis/.test(html));

  /* ---- server: deck lama Fenrir tanpa Rite diperbaiki, aset utuh ---- */
  const tmp = path.join(os.tmpdir(), "lf-route-mat7-test.mjs");
  fs.writeFileSync(tmp, route);
  const { onRequest } = await import("file://" + tmp + "?t=" + Date.now());
  const db = makeDb(); const sq = db._sqlite;
  function client() {
    let cookie = "";
    return async (routeName, method, body) => {
      const req = new Request("https://game.test/api/" + routeName, { method,
        headers: { "content-type": "application/json", cookie },
        body: body ? JSON.stringify(body) : undefined });
      const res = await onRequest({ request: req, env: { DB: db },
        params: { route: routeName.split("?")[0].split("/") } });
      const sc = res.headers.get("set-cookie");
      if (sc) cookie = sc.split(";")[0];
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
  }
  const A = client();
  await A("register", "POST", { username: "matseven", password: "testpass123" });
  const aId = sq.prepare("SELECT id FROM users WHERE username='matseven'").get().id;
  const owned = (id) => sq.prepare(
    "SELECT qty FROM cards_owned WHERE user_id=? AND card_id=?").get(aId, id)?.qty || 0;

  /* akun lama: deck 24 berisi fenrir tanpa rite; koleksi punya rite */
  const starter = JSON.parse(sq.prepare(
    "SELECT state FROM users WHERE id=?").get(aId).state);
  const oldDeck = { ...starter.deck }; delete oldDeck.ritelabyrinth;
  let r = await A("state", "PUT", { state: { deck: oldDeck } });
  ck("PUT deck lama: rite masuk deck otomatis",
    r.status === 200 && r.data.state.deck.fenrir === 1 && r.data.state.deck.ritelabyrinth === 1);
  ck("PUT deck lama: koleksi rite tidak berkurang", owned("ritelabyrinth") === 1);

  /* deck penuh 30 tanpa rite: satu kartu aman diganti rite */
  sq.prepare("INSERT INTO cards_owned (user_id,card_id,qty) VALUES (?,?,3) " +
    "ON CONFLICT(user_id,card_id) DO UPDATE SET qty=3").run(aId, "pegasus");
  sq.prepare("INSERT INTO cards_owned (user_id,card_id,qty) VALUES (?,?,3) " +
    "ON CONFLICT(user_id,card_id) DO UPDATE SET qty=3").run(aId, "harpy");
  const full = { ...oldDeck, pegasus: 3, harpy: 3, sphinx: 1 };
  const fullTotal = Object.values(full).reduce((a, b) => a + b, 0);
  r = await A("state", "PUT", { state: { deck: full } });
  const newTotal = Object.values(r.data.state.deck || {}).reduce((a, b) => a + b, 0);
  ck("deck penuh " + fullTotal + ": rite masuk, total tetap <=30",
    r.status === 200 && r.data.state.deck.ritelabyrinth === 1 &&
    r.data.state.deck.fenrir === 1 && newTotal <= 30);

  /* rite tidak dimiliki: fenrir keluar deck saja, koleksi fenrir utuh */
  sq.prepare("DELETE FROM cards_owned WHERE user_id=? AND card_id='ritelabyrinth'").run(aId);
  r = await A("state", "PUT", { state: { deck: oldDeck } });
  ck("rite tak dimiliki: fenrir keluar deck, koleksi utuh",
    r.status === 200 && !r.data.state.deck.fenrir && owned("fenrir") === 1);

  /* GET state juga memperbaiki deck lama tersimpan */
  sq.prepare("INSERT INTO cards_owned (user_id,card_id,qty) VALUES (?,?,1) " +
    "ON CONFLICT(user_id,card_id) DO UPDATE SET qty=1").run(aId, "ritelabyrinth");
  const stRow = sq.prepare("SELECT state FROM users WHERE id=?").get(aId);
  const stObj = JSON.parse(stRow.state); stObj.deck = oldDeck;
  sq.prepare("UPDATE users SET state=? WHERE id=?").run(JSON.stringify(stObj), aId);
  r = await A("me", "GET");
  ck("GET me: deck lama ter-repair fenrir+rite",
    r.status === 200 && r.data.state.deck.fenrir === 1 && r.data.state.deck.ritelabyrinth === 1);

  console.log("\n" + pass + " pass, " + fail + " fail");
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
