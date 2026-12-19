/* Pilihan kolom Monster Zone (Bos 19 Des 22:44): sesudah tekan
   Summon pemain memilih sendiri kolomnya. Server PvP memvalidasi
   zona dari state sendiri; zona terisi/ilegal/tanpa zona ditolak
   tanpa perubahan state. Bot tetap otomatis.
     node test/pvp-summon-zone-e2e.js */
const fs = require("fs"); const path = require("path"); const os = require("os");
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
  const src = fs.readFileSync(path.join(__dirname, "..", "functions", "api", "[[route]].js"), "utf8");
  const tmp = path.join(os.tmpdir(), "lf-route-summonzone-test.mjs");
  fs.writeFileSync(tmp, src);
  const { onRequest } = await import("file://" + tmp + "?t=" + Date.now());
  const db = makeDb(); const sq = db._sqlite;

  function client() {
    let cookie = "";
    return async (route, method, body) => {
      const req = new Request("https://game.test/api/" + route, { method,
        headers: { "content-type": "application/json", cookie },
        body: body ? JSON.stringify(body) : undefined });
      const res = await onRequest({ request: req, env: { DB: db }, params: { route: route.split("?")[0].split("/") } });
      const sc = res.headers.get("set-cookie");
      if (sc) cookie = sc.split(";")[0];
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
  }
  const A = client(), B = client();
  await A("register", "POST", { username: "zonea", password: "testpass123" });
  await B("register", "POST", { username: "zoneb", password: "testpass123" });
  const aId = sq.prepare("SELECT id FROM users WHERE username='zonea'").get().id;
  const bId = sq.prepare("SELECT id FROM users WHERE username='zoneb'").get().id;
  const inv = await A("pvp/invite/create", "POST", {});
  const joined = await B("pvp/invite/join", "POST", { code: inv.data.code });
  const mid = joined.data.view.matchId;
  const row = () => sq.prepare("SELECT * FROM pvp_matches WHERE id=?").get(mid);
  const state = () => JSON.parse(row().state);
  const version = () => row().version;
  const act = (c, action) => c("pvp/action", "POST", { matchId: mid, version: version(), action });
  const me = () => state().players[aId];

  const mon = (id, extra = {}) => ({ id, pos: "atk", faceup: true, atkMod: 0,
    attacked: false, posTurn: 1, effTurn: -1, ...extra });
  let uid = 100;
  const hand = (...ids) => ids.map((id) => ({ uid: uid++, id }));
  function seed(mut) {
    const st = state();
    for (const id of [aId, bId]) {
      const p = st.players[id];
      p.lp = 5000; p.hand = []; p.deck = Array(20).fill("pegasus");
      p.grave = 0; p.graveCards = []; p.graveUnknown = 0; p.monsters = [null, null, null]; p.st = [null, null, null];
      p.extra = ["typhon", "allfather", "eclipsedragon", "omegaforge"];
      p.extraUsed = false; p.timeouts = 0;
    }
    st.turnCount = 5; st.turn = 3; st.phase = "main";
    st.turnUser = aId; st.summonUsed = false; st.firstTurn = false;
    st.field = null; st.pending = null; st.winner = null; st.rewards = null;
    st.startedAt = Date.now() - 120000; st.deadline = Date.now() + 90000;
    st.events = []; st.eventSeq = 0; st.log = "";
    if (mut) mut(st);
    sq.prepare("UPDATE pvp_matches SET state=?, turn_user=?, turn_deadline=? WHERE id=?")
      .run(JSON.stringify(st), st.turnUser, st.deadline, mid);
    return st;
  }

  /* Normal Summon ke kolom pilihan (bukan kolom kosong pertama) */
  seed(st => { st.players[aId].hand = hand("harpy"); });
  let h = me().hand[0];
  let r = await act(A, { type: "summon", handUid: h.uid, cardId: "harpy", pos: "atk", zone: 2 });
  ck("normal: masuk kolom 2 pilihan pemain, kolom 0/1 tetap kosong",
    r.status === 200 && me().monsters[2]?.id === "harpy" &&
    !me().monsters[0] && !me().monsters[1]);
  ck("normal: event membawa zona pilihan",
    state().events.at(-1)?.zone === 2);

  /* Tanpa zona: ditolak, kartu tetap di tangan, summon belum terpakai */
  seed(st => { st.players[aId].hand = hand("harpy"); });
  h = me().hand[0];
  r = await act(A, { type: "summon", handUid: h.uid, cardId: "harpy", pos: "atk" });
  ck("normal: tanpa zona ditolak tanpa perubahan state",
    r.status >= 400 && me().hand.length === 1 && !me().monsters.some(Boolean) &&
    state().summonUsed === false);

  /* Zona terisi / di luar jangkauan: ditolak tanpa perubahan */
  seed(st => {
    st.players[aId].hand = hand("harpy");
    st.players[aId].monsters[1] = mon("pegasus");
  });
  h = me().hand[0];
  r = await act(A, { type: "summon", handUid: h.uid, cardId: "harpy", pos: "atk", zone: 1 });
  ck("normal: zona terisi ditolak, penghuni lama utuh",
    r.status >= 400 && me().monsters[1]?.id === "pegasus" &&
    me().hand.length === 1 && state().summonUsed === false);
  r = await act(A, { type: "summon", handUid: h.uid, cardId: "harpy", pos: "atk", zone: 7 });
  ck("normal: zona di luar 0-2 ditolak",
    r.status >= 400 && me().hand.length === 1 && !me().monsters[0] && !me().monsters[2]);

  /* Set face-down juga ke kolom pilihan */
  seed(st => { st.players[aId].hand = hand("harpy"); });
  h = me().hand[0];
  r = await act(A, { type: "summon", handUid: h.uid, cardId: "harpy", pos: "def", zone: 1 });
  ck("set: face-down di kolom 1 pilihan pemain",
    r.status === 200 && me().monsters[1]?.id === "harpy" && me().monsters[1].faceup === false);

  /* Tribute Summon: boleh ke kolom bekas Tribute, dan ke kolom kosong lain */
  seed(st => {
    st.players[aId].hand = hand("cerberus"); /* Lv.7 = 2 Tribute */
    st.players[aId].monsters[0] = mon("harpy");
    st.players[aId].monsters[2] = mon("pegasus");
  });
  h = me().hand[0];
  r = await act(A, { type: "summon", handUid: h.uid, cardId: "cerberus", pos: "atk",
    tributes: [0, 2], zone: 2 });
  ck("tribute: Cerberus masuk kolom 2 bekas Tribute-nya",
    r.status === 200 && me().monsters[2]?.id === "cerberus" &&
    !me().monsters[0] && !me().monsters[1] && me().grave === 2);

  seed(st => {
    st.players[aId].hand = hand("cerberus");
    st.players[aId].monsters[0] = mon("harpy");
    st.players[aId].monsters[1] = mon("pegasus");
    st.players[aId].monsters[2] = mon("harpy");
  });
  h = me().hand[0];
  const before = JSON.stringify(me());
  r = await act(A, { type: "summon", handUid: h.uid, cardId: "cerberus", pos: "atk",
    tributes: [0, 1], zone: 2 }); /* zona 2 terisi dan bukan Tribute */
  ck("tribute: zona terisi bukan-Tribute ditolak, Tribute belum pergi",
    r.status >= 400 && JSON.stringify(me()) === before && state().summonUsed === false);

  /* Tribute Lv.6 = 1 tumbal pilihan pemain + kolom bekas tumbal */
  seed(st => {
    st.players[aId].hand = hand("minotaur"); /* Lv.6 = 1 Tribute */
    st.players[aId].monsters[0] = mon("harpy");
    st.players[aId].monsters[1] = mon("pegasus");
  });
  h = me().hand[0];
  r = await act(A, { type: "summon", handUid: h.uid, cardId: "minotaur", pos: "atk",
    tributes: [0, 1], zone: 1 });
  ck("tribute Lv6 PvP: 2 tumbal untuk Lv.6 ditolak, state utuh",
    r.status >= 400 && me().hand.length === 1 &&
    me().monsters[0]?.id === "harpy" && me().monsters[1]?.id === "pegasus");
  r = await act(A, { type: "summon", handUid: h.uid, cardId: "minotaur", pos: "atk",
    tributes: [1], zone: 1 });
  ck("tribute Lv6 PvP: 1 tumbal Pegasus, Minotaur masuk kolom 1, Harpy tetap",
    r.status === 200 && me().monsters[1]?.id === "minotaur" &&
    me().monsters[0]?.id === "harpy" && me().grave === 1 &&
    state().events.at(-1)?.zone === 1);

  /* Tribute Lv.5 = 1 tumbal, kolom kosong lain */
  seed(st => {
    st.players[aId].hand = hand("sphinx"); /* Lv.5 = 1 Tribute */
    st.players[aId].monsters[0] = mon("harpy");
  });
  h = me().hand[0];
  r = await act(A, { type: "summon", handUid: h.uid, cardId: "sphinx", pos: "atk",
    tributes: [0], zone: 2 });
  ck("tribute Lv5 PvP: Sphinx masuk kolom 2 kosong pilihan, grave 1",
    r.status === 200 && me().monsters[2]?.id === "sphinx" &&
    !me().monsters[0] && me().grave === 1);

  /* Ritual: bahan field + kolom bekas bahan; zona ilegal ditolak utuh */
  seed(st => {
    st.players[aId].hand = hand("ritelabyrinth", "fenrir", "hydra"); /* Lv.8 bahan tangan */
    st.players[aId].monsters[0] = mon("pegasus");
  });
  let rite = me().hand[0], fen = me().hand[1], hyd = me().hand[2];
  r = await act(A, { type: "ritual", spellUid: rite.uid, targetUid: fen.uid,
    materials: [{ src: "hand", uid: hyd.uid }], zone: 0 });
  ck("ritual: zona terisi bukan-bahan ditolak, spell/bahan utuh",
    r.status >= 400 && me().hand.length === 3 && me().monsters[0]?.id === "pegasus");
  r = await act(A, { type: "ritual", spellUid: rite.uid, targetUid: fen.uid,
    materials: [{ src: "hand", uid: hyd.uid }], zone: 2 });
  ck("ritual: Fenrir masuk kolom 2 pilihan pemain",
    r.status === 200 && me().monsters[2]?.id === "fenrir" && me().monsters[0]?.id === "pegasus");

  seed(st => {
    st.players[aId].hand = hand("ritelabyrinth", "fenrir");
    st.players[aId].monsters[0] = mon("pegasus");
    st.players[aId].monsters[1] = mon("hydra"); /* Lv.8 bahan field */
    st.players[aId].monsters[2] = mon("harpy");
  });
  rite = me().hand[0]; fen = me().hand[1];
  r = await act(A, { type: "ritual", spellUid: rite.uid, targetUid: fen.uid,
    materials: [{ src: "field", zone: 1 }], zone: 1 });
  ck("ritual: kolom penuh, Fenrir masuk bekas bahan field kolom 1",
    r.status === 200 && me().monsters[1]?.id === "fenrir" &&
    me().monsters[0]?.id === "pegasus" && me().monsters[2]?.id === "harpy");

  /* Fusion: kolom bekas bahan atau kolom kosong lain; ilegal ditolak */
  seed(st => {
    st.players[aId].monsters[0] = mon("hydra");
    st.players[aId].monsters[1] = mon("pegasus");
    st.players[aId].monsters[2] = mon("griffin");
  });
  r = await act(A, { type: "fusionSummon", cardId: "typhon", materials: [0, 1, 2], zone: 1 });
  ck("fusion: Typhon masuk kolom 1 bekas bahan pilihan pemain",
    r.status === 200 && me().monsters[1]?.id === "typhon" &&
    !me().monsters[0] && !me().monsters[2] && me().monsters[1].attacked === true);

  seed(st => {
    st.players[aId].monsters[0] = mon("hydra");
    st.players[aId].monsters[1] = mon("pegasus");
    st.players[aId].monsters[2] = mon("griffin");
  });
  r = await act(A, { type: "fusionSummon", cardId: "typhon", materials: [0, 1], zone: 1 });
  ck("fusion: bahan kurang dari 3 ditolak, bahan utuh",
    r.status >= 400 && me().monsters[0]?.id === "hydra" &&
    me().monsters[2]?.id === "griffin" && me().extraUsed === false);
  r = await act(A, { type: "fusionSummon", cardId: "typhon", materials: [0, 1, 2] });
  ck("fusion: tanpa zona ditolak untuk manusia",
    r.status >= 400 && me().monsters[0]?.id === "hydra" && me().extraUsed === false);

  console.log(`\n${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
