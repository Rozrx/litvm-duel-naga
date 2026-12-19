/* 8 kartu gameplay inti (Bos 19 Des): Veil, Call, Tome, Moonlit,
   Wisp, Mirrorback, Warhorn, Twin Tokens.
   Handler asli + D1 in-memory; state match di-seed deterministik.
     node test/core8-e2e.js */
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
  /* ---- data statis: 88 kartu, 22/seri, limit, frame/art ---- */
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  const route = fs.readFileSync(path.join(__dirname, "..", "functions", "api", "[[route]].js"), "utf8");
  const core = ["veilfallenstar","callancestors","sealedtome","moonlitshackles",
    "gravelanternwisp","mirrorbackgolem","piercingwarhorn","twinemberservants"];
  ck("client: 8 kartu inti ada", core.every((id) => html.includes(id + ":{")));
  ck("server pool: 8 kartu inti ada", core.every((id) => route.includes('["' + id + '"')));
  const poolBlock = route.match(/const CARD_POOL = \[([\s\S]*?)\];/)[1];
  const pool = [...poolBlock.matchAll(/\["([^"]+)","(UR|SR|R)","(myth|gods|dragon|mecha)"\]/g)];
  ck("pool 88 kartu, 22 per seri", pool.length === 88 &&
    ["myth","gods","dragon","mecha"].every((p) => pool.filter((x) => x[3] === p).length === 22));
  ck("tanpa UR baru (tetap 12 UR)", pool.filter((x) => x[2] === "UR").length === 12);
  for (const id of [...core, "embertoken"]) {
    const artVer = "-v4"; /* 8 kartu inti + Ember Token semua artwork redo v4 */
    ck("artwork " + id, fs.existsSync(path.join(__dirname, "..", "assets", id + artVer + ".webp")) &&
      fs.existsSync(path.join(__dirname, "..", "assets", "card-sm", id + artVer + ".webp")));
  }
  for (const id of ["gravelanternwisp","mirrorbackgolem"]) {
    ck("hologram " + id, fs.existsSync(path.join(__dirname, "..", "assets", "holo", id + "-v3.webp")) &&
      fs.existsSync(path.join(__dirname, "..", "assets", "holo-sm", id + "-v3.webp")));
  }
  ck("hologram embertoken v4 konsisten Twin Ember",
    fs.existsSync(path.join(__dirname, "..", "assets", "holo", "embertoken-v4.webp")) &&
    fs.existsSync(path.join(__dirname, "..", "assets", "holo-sm", "embertoken-v4.webp")));

  const tmp = path.join(os.tmpdir(), "lf-route-core8-test.mjs");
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
  const A = client(), B = client();
  await A("register", "POST", { username: "corea", password: "testpass123" });
  await B("register", "POST", { username: "coreb", password: "testpass123" });
  const aId = sq.prepare("SELECT id FROM users WHERE username='corea'").get().id;
  const bId = sq.prepare("SELECT id FROM users WHERE username='coreb'").get().id;

  /* ---- deck limit server: Limit 2 dipangkas di PUT /api/state ---- */
  sq.prepare("INSERT INTO cards_owned (user_id,card_id,qty) VALUES (?,?,3) " +
    "ON CONFLICT(user_id,card_id) DO UPDATE SET qty=3").run(aId, "veilfallenstar");
  let r = await A("state", "PUT", { state: { deck: { veilfallenstar: 3 } } });
  ck("deck limit: Veil 3 kopi dipangkas server jadi 2",
    r.status === 200 && r.data.state.deck.veilfallenstar === 2);

  const inv = await A("pvp/invite/create", "POST", {});
  const joined = await B("pvp/invite/join", "POST", { code: inv.data.code });
  const mid = joined.data.view.matchId;
  const row = () => sq.prepare("SELECT * FROM pvp_matches WHERE id=?").get(mid);
  const state = () => JSON.parse(row().state);
  const version = () => row().version;
  const act = (c, action) => c("pvp/action", "POST", { matchId: mid, version: version(), action });
  const mon = (id, extra = {}) => ({ id, pos: "atk", faceup: true, atkMod: 0,
    attacked: false, posTurn: 1, effTurn: -1, ...extra });
  function seed(mut) {
    const st = state();
    for (const id of [aId, bId]) {
      const p = st.players[id];
      p.lp = 5000; p.hand = []; p.deck = Array(20).fill("pegasus");
      p.grave = 0; p.graveCards = []; p.graveUnknown = 0;
      p.monsters = [null, null, null]; p.st = [null, null, null];
      p.extra = ["typhon", "allfather", "eclipsedragon", "omegaforge"];
      p.extraOwned = [...p.extra]; p.extraUsed = false; p.timeouts = 0;
    }
    st.turnCount = 5; st.turn = 3; st.phase = "main";
    st.turnUser = aId; st.summonUsed = false; st.firstTurn = false;
    st.field = null; st.pending = null; st.winner = null; st.rewards = null;
    st.wispTurn = {}; st.wispQueue = [];
    st.startedAt = Date.now() - 120000; st.deadline = Date.now() + 90000;
    st.events = []; st.eventSeq = 0; st.log = "";
    if (mut) mut(st);
    sq.prepare("UPDATE pvp_matches SET state=?, turn_user=?, turn_deadline=? WHERE id=?")
      .run(JSON.stringify(st), st.turnUser, st.deadline, mid);
    return st;
  }

  /* ---- Veil: prompt, negasi efek summon, tidak menghancurkan ---- */
  seed((st) => {
    st.players[aId].hand = [{ uid: 101, id: "zeus" }];
    st.players[aId].monsters = [mon("pegasus"), mon("harpy"), null];
    st.players[bId].hand = [{ uid: 201, id: "veilfallenstar" }];
  });
  r = await act(A, { type: "summon", handUid: 101, cardId: "zeus", pos: "atk", tributes: [0, 1], zone: 0 });
  ck("veil: summon Lv8 ditahan prompt Veil, belum diterapkan",
    r.status === 200 && state().pending?.stage === "veil" &&
    state().players[aId].hand.length === 1);
  r = await act(B, { type: "trapResponse", activate: true, zone: 999 });
  ck("veil: uid palsu ditolak tanpa perubahan",
    r.status === 400 && state().pending?.stage === "veil" &&
    state().players[bId].hand.length === 1);
  r = await act(B, { type: "trapResponse", activate: true, zone: 201 });
  ck("veil: Zeus masuk, efek burn dinegasi, Veil ke Graveyard",
    r.status === 200 && state().players[aId].monsters[0]?.id === "zeus" &&
    state().players[aId].monsters[0].negatedTurn === 5 &&
    state().players[bId].lp === 5000 &&
    state().players[bId].graveCards.includes("veilfallenstar"));

  /* Veil dibalas Counter Trap summoner */
  seed((st) => {
    st.players[aId].hand = [{ uid: 101, id: "zeus" }];
    st.players[aId].monsters = [mon("pegasus"), mon("harpy"), null];
    st.players[aId].st[0] = { id: "sealfates", setTurn: 1 };
    st.players[bId].hand = [{ uid: 201, id: "veilfallenstar" }];
  });
  await act(A, { type: "summon", handUid: 101, cardId: "zeus", pos: "atk", tributes: [0, 1], zone: 0 });
  await act(B, { type: "trapResponse", activate: true, zone: 201 });
  ck("veil: chain Counter summoner dibuka", state().pending?.stage === "veilcounter");
  r = await act(A, { type: "trapResponse", activate: true, zone: 0 });
  ck("veil: Counter menegasikan Veil, burn Zeus jalan",
    r.status === 200 && state().players[bId].lp === 4800 &&
    !state().players[aId].monsters[0].negatedTurn);

  /* ---- Call of the Ancestors ---- */
  seed((st) => {
    st.players[aId].hand = [{ uid: 101, id: "callancestors" }];
    st.players[aId].graveCards = ["hydra", "ambrosia"];
    st.players[aId].grave = 2;
  });
  r = await act(A, { type: "spell", handUid: 101, cardId: "callancestors", graveIndex: 1, zone: 1 });
  ck("call: Spell di Graveyard ditolak", r.status === 400 &&
    state().players[aId].hand.length === 1);
  r = await act(A, { type: "spell", handUid: 101, cardId: "callancestors", graveIndex: 0, zone: 2 });
  ck("call: Hydra hidup di kolom pilihan, tidak bisa menyerang",
    r.status === 200 && state().players[aId].monsters[2]?.id === "hydra" &&
    state().players[aId].monsters[2].attacked === true &&
    state().players[aId].graveCards.includes("callancestors") &&
    !state().players[aId].graveCards.includes("hydra"));

  /* ---- Sealed Tome ---- */
  seed((st) => {
    st.players[aId].hand = [{ uid: 101, id: "sealedtome" }, { uid: 102, id: "harpy" }];
    st.players[aId].deck = ["pegasus", "griffin", "harpy"];
  });
  r = await act(A, { type: "spell", handUid: 101, cardId: "sealedtome", discardUid: 101 });
  ck("tome: buang dirinya sendiri ditolak", r.status === 400);
  r = await act(A, { type: "spell", handUid: 101, cardId: "sealedtome", discardUid: 102 });
  ck("tome: buang 1 ambil 2, Graveyard nyata",
    r.status === 200 && state().players[aId].hand.length === 2 &&
    state().players[aId].deck.length === 1 &&
    state().players[aId].graveCards.join() === "sealedtome,harpy");

  /* ---- Moonlit Shackles: tangan + Set respons serangan ---- */
  seed((st) => {
    st.players[aId].hand = [{ uid: 101, id: "moonlitshackles" }];
    st.players[bId].monsters[1] = mon("zeus");
  });
  r = await act(A, { type: "spell", handUid: 101, cardId: "moonlitshackles", targetZone: 1 });
  ck("moonlit: monster lawan face-down Defense",
    r.status === 200 && state().players[bId].monsters[1].faceup === false &&
    state().players[bId].monsters[1].pos === "def");
  seed((st) => {
    st.phase = "battle";
    st.players[aId].monsters[0] = mon("zeus");
    st.players[bId].st[0] = { id: "moonlitshackles", setTurn: 1 };
  });
  await act(A, { type: "attack", attacker: 0, target: null });
  ck("moonlit: Set Quick-Play bisa merespons serangan",
    state().pending?.stage === "trap");
  r = await act(B, { type: "trapResponse", activate: true, zone: 0 });
  ck("moonlit: penyerang face-down, serangan batal, LP utuh",
    r.status === 200 && state().players[aId].monsters[0].faceup === false &&
    state().players[bId].lp === 5000);

  /* ---- Grave Lantern Wisp ---- */
  seed((st) => {
    st.phase = "battle";
    st.players[aId].monsters[0] = mon("zeus");
    st.players[bId].monsters[0] = mon("gravelanternwisp", { pos: "def" });
    st.players[bId].deck = ["harpy", "griffin", "pegasus"];
  });
  await act(A, { type: "attack", attacker: 0, target: 0 });
  ck("wisp: hancur battle membuka pilihan search Lv4",
    state().pending?.stage === "wisp" && state().pending.responderId === bId);
  r = await act(B, { type: "trapResponse", activate: true, zone: 0 });
  ck("wisp: pilihan bukan Lv4 ditolak", r.status === 400);
  r = await act(B, { type: "trapResponse", activate: true, zone: 1 });
  ck("wisp: Griffin Lv4 masuk tangan",
    r.status === 200 && state().players[bId].hand.some((h) => h.id === "griffin") &&
    !state().pending);

  /* ---- Mirrorback Golem ---- */
  seed((st) => {
    st.phase = "battle";
    st.players[aId].monsters[0] = mon("zeus");
    st.players[bId].monsters[0] = mon("mirrorbackgolem");
  });
  r = await act(A, { type: "attack", attacker: 0, target: 0 });
  ck("mirrorback: selamat battle, damage tetap 1700",
    r.status === 200 && state().players[bId].monsters[0]?.id === "mirrorbackgolem" &&
    state().players[bId].lp === 3300);

  /* ---- Piercing Warhorn ---- */
  seed((st) => {
    st.players[aId].hand = [{ uid: 101, id: "piercingwarhorn" }];
    st.players[aId].monsters[0] = mon("griffin");
    st.players[bId].monsters[0] = mon("harpy", { pos: "def" });
  });
  r = await act(A, { type: "spell", handUid: 101, cardId: "piercingwarhorn", targetZone: 0 });
  ck("warhorn: Equip menempati ST Zone, terlihat publik",
    r.status === 200 && state().players[aId].st.some((s) => s?.equip && s.equipZone === 0));
  await act(A, { type: "battle" });
  r = await act(A, { type: "attack", attacker: 0, target: 0 });
  ck("warhorn: ATK 1850+400, piercing 1150 ke LP",
    r.status === 200 && state().players[bId].lp === 3850 &&
    state().players[bId].monsters[0] === null);

  /* ---- Twin Ember Servants + Fusion material ---- */
  seed((st) => {
    st.players[aId].hand = [{ uid: 101, id: "twinemberservants" }];
    st.players[aId].monsters[0] = mon("zeus");
  });
  r = await act(A, { type: "spell", handUid: 101, cardId: "twinemberservants", zones: [1, 1] });
  ck("twin: zona duplikat ditolak", r.status === 400);
  r = await act(A, { type: "spell", handUid: 101, cardId: "twinemberservants", zones: [1, 2] });
  ck("twin: 2 Token Lv4 di kolom pilihan, tidak menyerang",
    r.status === 200 && state().players[aId].monsters[1]?.id === "embertoken" &&
    state().players[aId].monsters[2]?.id === "embertoken" &&
    state().players[aId].monsters[1].attacked === true);
  r = await act(A, { type: "fusionSummon", cardId: "allfather", materials: [0, 1, 2], zone: 1 });
  ck("twin: Token sah bahan Fusion, Token tidak masuk Graveyard",
    r.status === 200 && state().players[aId].monsters[1]?.id === "allfather" &&
    !state().players[aId].graveCards.includes("embertoken") &&
    state().players[aId].graveCards.includes("zeus"));

  /* ---- bot deck memuat kartu inti ---- */
  ck("bot deck: Veil/Moonlit/Call/Wisp/Twin ada",
    ["veilfallenstar","moonlitshackles","callancestors","gravelanternwisp","twinemberservants"]
      .every((id) => route.includes('"' + id + '"')));

  console.log(`\n${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
