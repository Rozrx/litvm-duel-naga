/* Empat sisa bug PvP (Bos 19 Des): ack deadline prompt, reward atomik,
   pilihan Tribute/Ritual pemain, chain Counter dibalas defender.
   Handler asli + D1 in-memory; state match di-seed langsung ke baris
   pvp_matches supaya skenario chain persis dan deterministik.
     node test/pvp-four-fixes-e2e.js */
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
  const src = fs.readFileSync(path.join(__dirname, "..", "functions", "api", "[[route]].js"), "utf8");
  const tmp = path.join(os.tmpdir(), "lf-route-fourfixes-test.mjs");
  fs.writeFileSync(tmp, src);
  const { onRequest } = await import("file://" + tmp + "?t=" + Date.now());
  const db = makeDb(); const sq = db._sqlite;
  let batchFailures = 0; /* fault injection: batch pertama gagal total */
  const realBatch = db.batch;
  db.batch = async (stmts) => {
    if (batchFailures > 0) { batchFailures--; throw new Error("injected batch crash"); }
    return realBatch(stmts);
  };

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
  await A("register", "POST", { username: "fixa", password: "testpass123" });
  await B("register", "POST", { username: "fixb", password: "testpass123" });
  const aId = sq.prepare("SELECT id FROM users WHERE username='fixa'").get().id;
  const bId = sq.prepare("SELECT id FROM users WHERE username='fixb'").get().id;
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
      p.grave = 0; p.graveCards = []; p.graveUnknown = 0; p.monsters = [null, null, null]; p.st = [null, null, null];
      p.extra = ["typhon", "allfather", "eclipsedragon", "omegaforge"];
      p.extraUsed = false; p.timeouts = 0;
    }
    st.turnCount = 5; st.turn = 3; st.phase = "battle";
    st.turnUser = aId; st.summonUsed = false; st.firstTurn = false;
    st.field = null; st.pending = null; st.winner = null; st.rewards = null;
    st.startedAt = Date.now() - 120000; st.deadline = Date.now() + 90000;
    st.events = []; st.eventSeq = 0; st.log = "";
    if (mut) mut(st);
    sq.prepare("UPDATE pvp_matches SET state=?, turn_user=?, turn_deadline=? WHERE id=?")
      .run(JSON.stringify(st), st.turnUser, st.deadline, mid);
    return st;
  }
  /* A menyerang Zeus -> Hydra; B Mirror + Counter legal (set giliran lama) */
  const chainSetup = (st, bExtra) => {
    st.players[aId].monsters[0] = mon("zeus");
    st.players[aId].st[0] = { id: "sealfates", setTurn: 1 };
    st.players[bId].monsters[0] = mon("hydra");
    st.players[bId].st[0] = { id: "mirroraegis", setTurn: 1 };
    st.players[bId].st[1] = { id: "decreefate", setTurn: 1 };
    if (bExtra) bExtra(st);
  };

  /* ---- 1. ACK DEADLINE ---- */
  seed(st => chainSetup(st));
  let r = await act(A, { type: "attack", attacker: 0, target: 0 });
  let pend = state().pending;
  ck("ack: pending trap dibuat belum ter-ack, deadline jawab null",
    r.status === 200 && pend && pend.stage === "trap" && pend.responderId === bId &&
    pend.ackedAt === null && pend.deadline === null && pend.ackDeadline > Date.now() + 40000);
  r = await B("pvp/state?matchId=" + mid, "GET");
  ck("ack: view responder menandai unacked + ackDeadline",
    r.data.view.pending.acked === false && r.data.view.pending.ackDeadline > Date.now());
  r = await A("pvp/pending/ack", "POST", { matchId: mid, pendingId: pend.id, stage: "trap" });
  ck("ack: bukan responder ditolak", r.status === 409);
  r = await B("pvp/pending/ack", "POST", { matchId: mid, pendingId: pend.id, stage: "counter" });
  ck("ack: stage salah ditolak", r.status === 409);
  const t0 = Date.now();
  r = await B("pvp/pending/ack", "POST", { matchId: mid, pendingId: pend.id, stage: "trap" });
  ck("ack: jam 30 detik dimulai saat prompt tampil",
    r.status === 200 && r.data.deadline >= t0 + 29000 && r.data.deadline <= Date.now() + 31000);
  const ackDeadline1 = r.data.deadline, ackVersion1 = r.data.version;
  r = await B("pvp/pending/ack", "POST", { matchId: mid, pendingId: pend.id, stage: "trap" });
  ck("ack: ack ulang idempoten, tidak memperpanjang",
    r.status === 200 && r.data.deadline === ackDeadline1 && r.data.version === ackVersion1);
  r = await act(B, { type: "trapResponse", activate: false, zone: -1 });
  ck("ack: skip sesudah ack, serangan resolve (Hydra hancur, B -100)",
    r.status === 200 && state().players[bId].monsters[0] === null &&
    state().players[bId].lp === 4900 && !state().pending);

  /* tanpa ack: lewat batas ack -> auto-pass, duel tidak terkunci */
  seed(st => chainSetup(st));
  await act(A, { type: "attack", attacker: 0, target: 0 });
  const stExp = state();
  stExp.pending.ackDeadline = Date.now() - 1000; stExp.deadline = Date.now() - 1000;
  sq.prepare("UPDATE pvp_matches SET state=?, turn_deadline=? WHERE id=?")
    .run(JSON.stringify(stExp), stExp.deadline, mid);
  r = await B("pvp/state?matchId=" + mid, "GET");
  ck("ack: tanpa ack lewat batas = auto-pass, serangan jalan",
    r.status === 200 && !state().pending && state().players[bId].lp === 4900);

  /* ---- 3. PILIHAN TRIBUTE / RITUAL ---- */
  seed(st => { st.phase = "main";
    st.players[aId].hand = [{ uid: 101, id: "zeus" }];
    st.players[aId].monsters = [mon("pegasus"), mon("harpy"), mon("cerberus")]; });
  for (const [name, tributes] of [["absen", undefined], ["kurang", [0]],
      ["duplikat", [0, 0]], ["zone ilegal", [0, 5]], ["zone kosong", [0, 1, 2].slice(0, 2).concat() && [0, 3]]]) {
    r = await act(A, { type: "summon", handUid: 101, cardId: "zeus", pos: "atk",
      ...(tributes ? { tributes } : {}) });
    ck("tribute ilegal ditolak (" + name + ")", r.status === 400 &&
      state().players[aId].hand.length === 1);
  }
  r = await act(A, { type: "summon", handUid: 101, cardId: "zeus", pos: "atk", tributes: [2, 0], zone: 0 });
  const aMons = state().players[aId].monsters.map(m => m && m.id);
  ck("tribute pilihan pemain yang gugur (Cerberus+Pegasus), Harpy tetap",
    r.status === 200 && aMons.includes("zeus") && aMons.includes("harpy") &&
    !aMons.includes("cerberus") && !aMons.includes("pegasus") &&
    state().players[aId].grave === 2);

  seed(st => { st.phase = "main";
    st.players[aId].hand = [{ uid: 101, id: "ritelabyrinth" }, { uid: 102, id: "fenrir" },
      { uid: 103, id: "pegasus" }, { uid: 104, id: "harpy" }, { uid: 105, id: "pegasus" }];
    st.players[aId].monsters = [mon("cerberus"), null, null]; });
  for (const [name, materials] of [
      ["absen", undefined],
      ["level kurang", [{ src: "hand", uid: 103 }, { src: "hand", uid: 104 }]],
      ["duplikat", [{ src: "hand", uid: 103 }, { src: "hand", uid: 103 }]],
      ["spell jadi bahan", [{ src: "hand", uid: 101 }, { src: "hand", uid: 103 }]],
      ["target jadi bahan", [{ src: "hand", uid: 102 }, { src: "hand", uid: 103 }]],
      ["zone kosong", [{ src: "field", zone: 1 }, { src: "hand", uid: 103 }]]]) {
    r = await act(A, { type: "ritual", spellUid: 101, targetUid: 102,
      ...(materials ? { materials } : {}) });
    ck("ritual ilegal ditolak (" + name + ")", r.status === 400 &&
      state().players[aId].hand.length === 5);
  }
  r = await act(A, { type: "ritual", spellUid: 101, targetUid: 102, zone: 1,
    materials: [{ src: "hand", uid: 103 }, { src: "hand", uid: 105 }] });
  const aMons2 = state().players[aId].monsters.map(m => m && m.id);
  ck("ritual bahan tangan pilihan pemain, Cerberus di field tetap hidup",
    r.status === 200 && aMons2.includes("fenrir") && aMons2.includes("cerberus") &&
    state().players[aId].hand.some(h => h.uid === 104) &&
    !state().players[aId].hand.some(h => h.uid === 103 || h.uid === 105));

  /* ---- 4. CHAIN COUNTER DIBALAS DEFENDER ---- */
  seed(st => chainSetup(st));
  await act(A, { type: "attack", attacker: 0, target: 0 });
  r = await act(B, { type: "trapResponse", activate: true, zone: 0 });
  ck("chain: Mirror -> prompt Counter penyerang",
    r.status === 200 && state().pending.stage === "counter" &&
    state().pending.responderId === aId);
  r = await act(A, { type: "trapResponse", activate: true, zone: 0 });
  pend = state().pending;
  ck("chain: Counter penyerang -> prompt countercounter defender",
    r.status === 200 && pend && pend.stage === "countercounter" &&
    pend.responderId === bId && pend.ackedAt === null);
  r = await B("pvp/state?matchId=" + mid, "GET");
  ck("chain: opsi defender = Counter Trap legalnya",
    r.data.view.pending.options.some(o => o.id === "decreefate" && o.zone === 1));
  r = await act(B, { type: "trapResponse", activate: true, zone: 1 });
  ck("chain: Counter dibalas Counter -> Mirror resolve, Zeus hancur di tempat",
    r.status === 200 && state().players[aId].monsters[0] === null &&
    state().players[bId].monsters[0].id === "hydra" &&
    state().players[aId].lp === 5000 && state().players[bId].lp === 5000 &&
    state().players[aId].grave === 2 && state().players[bId].grave === 2 && !state().pending);

  seed(st => chainSetup(st));
  await act(A, { type: "attack", attacker: 0, target: 0 });
  await act(B, { type: "trapResponse", activate: true, zone: 0 });
  await act(A, { type: "trapResponse", activate: true, zone: 0 });
  r = await act(B, { type: "trapResponse", activate: false, zone: -1 });
  ck("chain: defender pass -> Mirror gugur, serangan lanjut (B -100)",
    r.status === 200 && state().players[aId].monsters[0].id === "zeus" &&
    state().players[bId].monsters[0] === null && state().players[bId].lp === 4900 &&
    state().players[aId].grave === 1 && state().players[bId].grave === 2);

  seed(st => chainSetup(st, s => {
    s.players[bId].st[1] = null;
    s.players[bId].monsters[1] = mon("allfather");
  }));
  await act(A, { type: "attack", attacker: 0, target: 0 });
  await act(B, { type: "trapResponse", activate: true, zone: 0 });
  await act(A, { type: "trapResponse", activate: true, zone: 0 });
  r = await B("pvp/state?matchId=" + mid, "GET");
  ck("chain: opsi defender = Allfather",
    r.data.view.pending.stage === "countercounter" &&
    r.data.view.pending.options.some(o => o.id === "allfather" && o.zone === -2));
  r = await act(B, { type: "trapResponse", activate: true, zone: -2 });
  ck("chain: Allfather membalas Counter -> Mirror resolve, Allfather terpakai",
    r.status === 200 && state().players[aId].monsters[0] === null &&
    state().players[bId].monsters[1].effTurn === 5 &&
    state().players[aId].grave === 2 && state().players[bId].grave === 1);

  seed(st => chainSetup(st, s => { s.players[bId].st[1].setTurn = 5; }));
  await act(A, { type: "attack", attacker: 0, target: 0 });
  await act(B, { type: "trapResponse", activate: true, zone: 0 });
  r = await act(A, { type: "trapResponse", activate: true, zone: 0 });
  ck("chain: Counter defender baru di-Set giliran ini tidak bisa membalas",
    r.status === 200 && !state().pending &&
    state().players[bId].monsters[0] === null && state().players[bId].lp === 4900 &&
    state().players[bId].st[1] && state().players[bId].st[1].id === "decreefate");

  /* bot defender otomatis membalas Counter manusia */
  const C = client();
  await C("register", "POST", { username: "fixc", password: "testpass123" });
  const cId = sq.prepare("SELECT id FROM users WHERE username='fixc'").get().id;
  const botMatch = await C("pvp/bot", "POST", {});
  const botMid = botMatch.data.view.matchId;
  const botRow = () => sq.prepare("SELECT * FROM pvp_matches WHERE id=?").get(botMid);
  const botId = botRow().p2 === cId ? botRow().p1 : botRow().p2;
  const botAct = action => C("pvp/action", "POST",
    { matchId: botMid, version: botRow().version, action });
  function seedBot(mut) {
    const st = JSON.parse(botRow().state);
    for (const id of Object.keys(st.players)) {
      const p = st.players[id];
      p.lp = 5000; p.hand = []; p.deck = Array(20).fill("pegasus");
      p.grave = 0; p.graveCards = []; p.graveUnknown = 0; p.monsters = [null, null, null]; p.st = [null, null, null];
      p.extra = ["typhon", "allfather", "eclipsedragon", "omegaforge"];
      p.extraUsed = false; p.timeouts = 0;
    }
    st.turnCount = 5; st.turn = 3; st.phase = "battle"; st.turnUser = cId;
    st.summonUsed = false; st.firstTurn = false; st.field = null;
    st.pending = null; st.winner = null; st.rewards = null;
    st.startedAt = Date.now() - 120000; st.deadline = Date.now() + 90000;
    st.events = []; st.eventSeq = 0; st.log = "";
    mut(st);
    sq.prepare("UPDATE pvp_matches SET state=?, turn_user=?, turn_deadline=? WHERE id=?")
      .run(JSON.stringify(st), st.turnUser, st.deadline, botMid);
    return st;
  }
  const botState = () => JSON.parse(botRow().state);
  seedBot(st => {
    st.players[cId].monsters[0] = mon("zeus");
    st.players[cId].st[0] = { id: "sealfates", setTurn: 1 };
    st.players[botId].monsters[0] = mon("hydra");
    st.players[botId].st[0] = { id: "mirroraegis", setTurn: 1 };
    st.players[botId].st[1] = { id: "decreefate", setTurn: 1 };
  });
  r = await botAct({ type: "attack", attacker: 0, target: 0 });
  ck("chain bot: Mirror bot -> prompt Counter manusia",
    r.status === 200 && botState().pending.stage === "counter" &&
    botState().pending.responderId === cId);
  r = await botAct({ type: "trapResponse", activate: true, zone: 0 });
  ck("chain bot: bot defender auto-Counter, Zeus manusia hancur",
    r.status === 200 && !botState().pending &&
    botState().players[cId].monsters[0] === null &&
    botState().players[botId].grave === 2 && botState().players[cId].grave === 2);

  /* bot penyerang Counter -> manusia defender dapat prompt countercounter */
  seedBot(st => {
    st.turnUser = botId;
    st.players[botId].monsters[0] = mon("zeus");
    st.players[botId].st[0] = { id: "sealfates", setTurn: 1 };
    st.players[cId].monsters[0] = mon("hydra");
    st.players[cId].st[0] = { id: "mirroraegis", setTurn: 1 };
    st.players[cId].st[1] = { id: "decreefate", setTurn: 1 };
    st.pending = { id: 999, stage: "trap", responderId: cId, attackerId: botId,
      defenderId: cId, attackerZone: 0, target: 0, trapZone: 0, trapId: "mirroraegis",
      createdAt: Date.now(), ackDeadline: Date.now() + 45000, ackedAt: Date.now(),
      deadline: Date.now() + 30000, turnRemaining: 60000 };
  });
  r = await botAct({ type: "trapResponse", activate: true, zone: 0 });
  ck("chain bot: Counter bot -> prompt countercounter manusia",
    r.status === 200 && botState().pending &&
    botState().pending.stage === "countercounter" &&
    botState().pending.responderId === cId);
  r = await botAct({ type: "trapResponse", activate: true, zone: 1 });
  ck("chain bot: manusia membalas -> Zeus bot hancur, Mirror resolve",
    r.status === 200 && botState().players[botId].monsters[0] === null);

  /* ---- 2. REWARD ATOMIK / IDEMPOTEN ---- */
  const econ = id => sq.prepare("SELECT * FROM economy WHERE user_id=?").get(id);
  const day = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
  sq.prepare("INSERT INTO claims (user_id, claim_key, created_at) VALUES (?,?,?)")
    .run(aId, "free_coin|" + day, 49); /* cap Coin gratis A sisa 1 */
  seed(st => { st.phase = "main"; });
  const beforeA = { ...econ(aId) }, beforeB = { ...econ(bId) };
  batchFailures = 3; /* crash simulasi: semua retry batch gagal */
  r = await act(B, { type: "surrender" });
  ck("reward: batch gagal = match tetap aktif, saldo utuh (tidak separuh)",
    r.status === 500 && row().status === "active" &&
    econ(aId).gems === beforeA.gems && econ(aId).coin === beforeA.coin &&
    econ(bId).gems === beforeB.gems &&
    sq.prepare("SELECT COUNT(*) n FROM pvp_reward_payments WHERE match_id=?").get(mid).n === 0);
  r = await act(B, { type: "surrender" });
  const rewards = state().rewards;
  ck("reward: retry membayar tepat sekali, Coin tampilan = terkredit (cap sisa 1)",
    r.status === 200 && row().status === "finished" &&
    rewards[aId].coin === 1 && econ(aId).coin === beforeA.coin + 1 &&
    econ(aId).gems === beforeA.gems + rewards[aId].gems &&
    econ(bId).gems === beforeB.gems + rewards[bId].gems &&
    econ(bId).coin === beforeB.coin + rewards[bId].coin);
  ck("reward: baris pembayaran 1 per pemain, ledger 1 per pemain",
    sq.prepare("SELECT COUNT(*) n FROM pvp_reward_payments WHERE match_id=?").get(mid).n === 2 &&
    sq.prepare("SELECT COUNT(*) n FROM transactions WHERE kind='pvp_reward' AND detail LIKE ?").get('%"matchId":"' + mid + '"%').n === 2);
  const paidA = { ...econ(aId) }, paidB = { ...econ(bId) };
  await A("pvp/state?matchId=" + mid, "GET"); await B("pvp/state?matchId=" + mid, "GET");
  r = await act(B, { type: "surrender" });
  ck("reward: poll + aksi ulang sesudah finished tidak membayar lagi",
    econ(aId).gems === paidA.gems && econ(aId).coin === paidA.coin &&
    econ(bId).gems === paidB.gems && econ(bId).coin === paidB.coin &&
    sq.prepare("SELECT COUNT(*) n FROM transactions WHERE kind='pvp_reward' AND detail LIKE ?").get('%"matchId":"' + mid + '"%').n === 2);

  console.log("\n" + pass + " pass, " + fail + " fail");
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
