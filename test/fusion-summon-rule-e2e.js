/* Syarat Fusion Summon duel (Bos 19 Des 23:12): 1 UR nama bahan
   resmi + 2 monster tepat Level 4 face-up. Kartu Fusion biasa/NFT
   tetap wajib dimiliki. Ekonomi NFT Fusion tidak diuji di sini dan
   tidak berubah: burn 2 NFT bahan persis + 1.000 AEGIS.
     node test/fusion-summon-rule-e2e.js */
const fs = require("fs"); const path = require("path"); const os = require("os");
const { DatabaseSync } = require("node:sqlite");
let pass = 0, fail = 0;
const ck = (n, c, extra = "") => {
  console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + extra));
  c ? pass++ : fail++;
};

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
  const tmp = path.join(os.tmpdir(), "lf-route-fusionrule-test.mjs");
  fs.writeFileSync(tmp, src);
  const { onRequest } = await import("file://" + tmp + "?t=" + Date.now());
  const db = makeDb(); const sq = db._sqlite;

  function client() {
    let cookie = "";
    return async (route, method, body) => {
      const req = new Request("https://game.test/api/" + route, { method,
        headers: { "content-type": "application/json", cookie },
        body: body ? JSON.stringify(body) : undefined });
      const res = await onRequest({ request: req, env: { DB: db },
        params: { route: route.split("?")[0].split("/") } });
      const sc = res.headers.get("set-cookie");
      if (sc) cookie = sc.split(";")[0];
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
  }
  const A = client(), B = client();
  await A("register", "POST", { username: "fusrulea", password: "testpass123" });
  await B("register", "POST", { username: "fusruleb", password: "testpass123" });
  const aId = sq.prepare("SELECT id FROM users WHERE username='fusrulea'").get().id;
  const bId = sq.prepare("SELECT id FROM users WHERE username='fusruleb'").get().id;

  const cfg = await A("config", "GET");
  const fp = cfg.data.config ? cfg.data.config.fusionPack : cfg.data.fusionPack;
  ck("config: aturan summon 1 UR bernama + 2 Lv.4, odds pack utuh",
    fp && fp.summonRule === "1 named UR material + 2 Level 4 monsters face-up" &&
    fp.oddsPerCard.normal === 0.5 && fp.oddsPerCard.premium === 2);
  ck("config: resep NFT Fusion tetap dua bahan persis",
    fp && fp.summonMaterials.eclipsedragon.join() === "aurelion,voidragon");

  const inv = await A("pvp/invite/create", "POST", {});
  const joined = await B("pvp/invite/join", "POST", { code: inv.data.code });
  const mid = joined.data.view.matchId;
  const row = () => sq.prepare("SELECT * FROM pvp_matches WHERE id=?").get(mid);
  const state = () => JSON.parse(row().state);
  const me = () => state().players[aId];
  const act = (action) => A("pvp/action", "POST",
    { matchId: mid, version: row().version, action });
  const mon = (id, extra = {}) => ({ id, pos: "atk", faceup: true, atkMod: 0,
    attacked: false, posTurn: 1, effTurn: -1, ...extra });

  function seed(monsters, extra = ["typhon", "allfather", "eclipsedragon", "omegaforge"]) {
    const st = state();
    for (const id of [aId, bId]) {
      const p = st.players[id];
      p.lp = 5000; p.hand = []; p.deck = Array(20).fill("pegasus");
      p.grave = 0; p.graveCards = []; p.graveUnknown = 0; p.monsters = [null, null, null]; p.st = [null, null, null];
      p.extra = [...extra]; p.extraOwned = [...extra]; p.extraUsed = false;
      p.timeouts = 0;
    }
    st.players[aId].monsters = monsters;
    st.turnCount = 5; st.turn = 3; st.phase = "main";
    st.turnUser = aId; st.summonUsed = false; st.firstTurn = false;
    st.field = null; st.pending = null; st.winner = null; st.rewards = null;
    st.startedAt = Date.now() - 120000; st.deadline = Date.now() + 90000;
    st.events = []; st.eventSeq = 0; st.log = "";
    sq.prepare("UPDATE pvp_matches SET state=?, turn_user=?, turn_deadline=? WHERE id=?")
      .run(JSON.stringify(st), st.turnUser, st.deadline, mid);
  }

  /* Empat Fusion legal, masing-masing memakai salah satu UR resmi. */
  const legal = [
    ["typhon", "cerberus", "pegasus", "griffin"],
    ["allfather", "odin", "artemis", "amaterasu"],
    ["eclipsedragon", "voidragon", "dunefang", "pyrewing"],
    ["omegaforge", "voidreaper", "dunestriker", "pyrejet"],
  ];
  for (const [fusion, named, lv4a, lv4b] of legal) {
    seed([mon(named), mon(lv4a), mon(lv4b)]);
    const r = await act({ type: "fusionSummon", cardId: fusion,
      materials: [2, 0, 1], zone: 1 });
    ck(`legal ${fusion}: ${named} + 2 Lv.4, masuk kolom pilihan, tidak menyerang`,
      r.status === 200 && me().monsters[1]?.id === fusion &&
      me().monsters[1].attacked === true && me().grave === 3 &&
      me().extraUsed === true && !me().extra.includes(fusion),
      JSON.stringify(r.data));
  }

  /* Penolakan: state + version harus utuh persis. */
  async function rejected(name, monsters, action, extra) {
    seed(monsters, extra);
    const beforeState = row().state, beforeVersion = row().version;
    const r = await act(action);
    ck(name, r.status >= 400 && row().state === beforeState &&
      row().version === beforeVersion, JSON.stringify(r.data));
  }
  await rejected("UR salah ditolak (Zeus bukan bahan Eclipse)",
    [mon("zeus"), mon("dunefang"), mon("pyrewing")],
    { type: "fusionSummon", cardId: "eclipsedragon", materials: [0, 1, 2], zone: 0 });
  await rejected("Level 3 ditolak sebagai bahan Lv.4",
    [mon("aurelion"), mon("emberwhelp"), mon("pyrewing")],
    { type: "fusionSummon", cardId: "eclipsedragon", materials: [0, 1, 2], zone: 0 });
  await rejected("Level 5 ditolak sebagai bahan Lv.4",
    [mon("aurelion"), mon("thornwyrm"), mon("pyrewing")],
    { type: "fusionSummon", cardId: "eclipsedragon", materials: [0, 1, 2], zone: 0 });
  await rejected("dua UR resmi + 1 Lv.4 ditolak (tetap butuh 2 Lv.4)",
    [mon("aurelion"), mon("voidragon"), mon("pyrewing")],
    { type: "fusionSummon", cardId: "eclipsedragon", materials: [0, 1, 2], zone: 0 });
  await rejected("face-down ditolak",
    [mon("aurelion"), mon("dunefang", { faceup: false, pos: "def" }), mon("pyrewing")],
    { type: "fusionSummon", cardId: "eclipsedragon", materials: [0, 1, 2], zone: 0 });
  await rejected("bahan kurang ditolak",
    [mon("aurelion"), mon("dunefang"), null],
    { type: "fusionSummon", cardId: "eclipsedragon", materials: [0, 1], zone: 0 });
  await rejected("zona bahan duplikat ditolak",
    [mon("aurelion"), mon("dunefang"), mon("pyrewing")],
    { type: "fusionSummon", cardId: "eclipsedragon", materials: [0, 1, 1], zone: 0 });
  await rejected("tanpa materials ditolak untuk manusia",
    [mon("aurelion"), mon("dunefang"), mon("pyrewing")],
    { type: "fusionSummon", cardId: "eclipsedragon", zone: 0 });
  await rejected("tanpa kartu Fusion tetap terkunci/goib",
    [mon("aurelion"), mon("dunefang"), mon("pyrewing")],
    { type: "fusionSummon", cardId: "eclipsedragon", materials: [0, 1, 2], zone: 0 },
    ["typhon"]);

  console.log(`\n${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
