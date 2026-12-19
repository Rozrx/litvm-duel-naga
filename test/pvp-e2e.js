/* PvP ranked E2E: real API handler + in-memory D1 stand-in.
   Two accounts queue, get matched by the server, and play a FULL duel
   through /api/pvp/* only (summon/ritual/spell/trap/attack/end turn).
   Also proves: opponent hand/Set cards never leave the server,
   out-of-turn / not-in-hand / illegal-attack / fake-result actions
   are rejected, disconnect+reconnect resumes intact, turn timeout
   auto-passes and 3 timeouts forfeit, rewards land in the ledger
   exactly once, and history survives a fresh login.
     node test/pvp-e2e.js
*/
const fs = require("fs");
const path = require("path");
const os = require("os");
const { DatabaseSync } = require("node:sqlite");

let pass = 0, fail = 0;
const ck = (n, c) => { console.log((c ? "PASS " : "FAIL ") + n); c ? pass++ : fail++; };

const idx = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
const cs = idx.indexOf("const CARDS={");
const CARDS = eval("(" + idx.slice(cs + 12, idx.indexOf("\n};", cs) + 2) + ")");

function makeDb() {
  const sqlite = new DatabaseSync(":memory:");
  const wrap = (sql, args) => ({
    _sql: sql, _args: args,
    bind(...a) { return wrap(sql, a); },
    async first() { return sqlite.prepare(sql).get(...args) || null; },
    async all() { return { results: sqlite.prepare(sql).all(...args) }; },
    async run() {
      const info = sqlite.prepare(sql).run(...args);
      return { meta: { last_row_id: Number(info.lastInsertRowid), changes: Number(info.changes) } };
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
  const handlerSrc = fs.readFileSync(
    path.join(__dirname, "..", "functions", "api", "[[route]].js"), "utf8");
  const tmpFile = path.join(os.tmpdir(), "lf-route-pvp-test.mjs");
  fs.writeFileSync(tmpFile, handlerSrc);
  const { onRequest } = await import("file://" + tmpFile + "?t=" + Date.now());
  const db = makeDb();

  function client() {
    let cookie = "";
    const call = async (route, method, body) => {
      const req = new Request("https://game.test/api/" + route, {
        method,
        headers: { "content-type": "application/json",
          ...(cookie ? { cookie } : {}), "cf-connecting-ip": "1.2.3.4" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const res = await onRequest({ request: req, env: { DB: db },
        params: { route: route.split("?")[0].split("/") } });
      const setCookie = res.headers.get("set-cookie");
      if (setCookie && setCookie.includes("lf_session=") && !setCookie.includes("Max-Age=0"))
        cookie = setCookie.split(";")[0];
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
    call.relogin = () => { cookie = ""; };
    return call;
  }
  const A = client(), B = client(), C = client();

  async function setupPlayer(call, name) {
    let r = await call("register", "POST", { username: name, password: "testpass123" });
    ck(`register ${name}`, r.status === 201);
    // 1000 welcome Gems -> two 10-packs (450 each) = 60 cards.
    r = await call("econ/pack", "POST", { pack: "myth", n: 10 });
    ck(`${name} pack myth x10`, r.status === 200 && r.data.cards.length === 30);
    r = await call("econ/pack", "POST", { pack: "gods", n: 10 });
    ck(`${name} pack gods x10`, r.status === 200 && r.data.cards.length === 30);
  }
  await setupPlayer(A, "pvp_alice");
  await setupPlayer(B, "pvp_bob");

  /* --- queue: cannot match yourself, cancel works --- */
  let r = await A("pvp/queue/join", "POST", {});
  ck("A joins queue -> waiting (no self-match)", r.data.status === "waiting");
  r = await A("pvp/queue", "GET");
  ck("A still waiting alone", r.data.status === "waiting");
  r = await A("pvp/queue/leave", "POST", {});
  ck("A cancels queue", r.data.status === "idle");
  r = await A("pvp/queue/join", "POST", {});
  ck("A rejoins queue", r.data.status === "waiting" && r.data.deckSize >= 20);
  r = await B("pvp/queue/join", "POST", {});
  ck("B joins -> matched instantly", r.data.status === "matched" && !!r.data.view.matchId);
  const matchId = r.data.view.matchId;
  r = await A("pvp/queue", "GET");
  ck("A poll sees the match", r.data.status === "matched" && r.data.view.matchId === matchId);

  const viewOf = async (call) =>
    (await call("pvp/state?matchId=" + matchId, "GET")).data.view;
  let va = await viewOf(A), vb = await viewOf(B);
  ck("exactly one player to move", va.myTurn !== vb.myTurn);
  ck("opening hands 4/4, LP 5000/5000",
    va.me.hand.length === 4 && vb.me.hand.length === 4 &&
    va.me.lp === 5000 && va.foe.lp === 5000);
  ck("foe hand hidden (count only)", va.foe.handCount === 4 && !("hand" in va.foe));
  const foeHandIds = vb.me.hand.map((h) => h.id);
  const vaJson = JSON.stringify(va);
  ck("A view contains no B hand uids", vb.me.hand.every((h) => !vaJson.includes(`"uid":${h.uid}`)));

  /* --- cheat attempts --- */
  const idle = va.myTurn ? B : A, idleView = va.myTurn ? vb : va;
  r = await idle("pvp/action", "POST", { matchId, version: idleView.version,
    action: { type: "endTurn" } });
  ck("out-of-turn action rejected", r.status === 400 && /not your turn/i.test(r.data.error));
  const mover = va.myTurn ? A : B, moverView = va.myTurn ? va : vb;
  r = await mover("pvp/action", "POST", { matchId, version: moverView.version,
    action: { type: "summon", handUid: 999999, cardId: "zeus", pos: "atk" } });
  ck("summon card not in hand rejected", r.status === 400);
  r = await mover("pvp/action", "POST", { matchId, version: moverView.version,
    action: { type: "claimWin" } });
  ck("fake result claim rejected", r.status === 400);
  r = await mover("pvp/action", "POST", { matchId, version: moverView.version,
    action: { type: "attack", attacker: 0, target: null } });
  ck("attack in Main Phase rejected", r.status === 400);
  r = await mover("pvp/action", "POST", { matchId, version: moverView.version - 1,
    action: { type: "endTurn" } });
  ck("stale version rejected 409", r.status === 409);
  r = await C("register", "POST", { username: "pvp_eve", password: "testpass123" });
  r = await C("pvp/state?matchId=" + matchId, "GET");
  ck("third party cannot read the match", r.status === 404);
  r = await C("pvp/queue/join", "POST", {});
  ck("no cards -> cannot queue", r.status === 400 && /20\+ cards/.test(r.data.error));

  /* --- bot plays a full duel through the API --- */
  const stats = { summon: 0, ritual: 0, spell: 0, setTrap: 0, attack: 0, trapSprung: 0, turns: 0 };
  async function act(call, view, action) {
    const res = await call("pvp/action", "POST",
      { matchId, version: view.version, action });
    if (res.status !== 200) throw new Error(
      `action ${JSON.stringify(action)} -> ${res.status} ${res.data.error}`);
    if (stats[action.type] !== undefined) stats[action.type]++;
    return res.data.view;
  }
  function ritualPossible(v) {
    const spell = v.me.hand.find((h) => CARDS[h.id].fx === "ritual");
    if (!spell) return null;
    for (const t of v.me.hand) {
      const tc = CARDS[t.id];
      if (!tc.ritual || tc.kind !== "monster") continue;
      const mats = [
        ...v.me.hand.filter((h) => h.uid !== spell.uid && h.uid !== t.uid &&
          CARDS[h.id].kind === "monster")
          .map((h) => ({ src: "hand", uid: h.uid, lv: CARDS[h.id].lv })),
        ...v.me.monsters.map((m, i) => m ? { src: "field", zone: i, lv: CARDS[m.id].lv } : null)
          .filter(Boolean),
      ];
      // subset-sum >= lv (small n); bahan dipilih klien seperti picker
      for (let mask = 1; mask < (1 << mats.length); mask++) {
        let sum = 0; const sel = [];
        for (let j = 0; j < mats.length; j++)
          if (mask & (1 << j)) { sum += mats[j].lv; sel.push(mats[j]); }
        if (sum >= tc.lv) return { spellUid: spell.uid, targetUid: t.uid,
          materials: sel.map((m) => m.src === "hand"
            ? { src: "hand", uid: m.uid } : { src: "field", zone: m.zone }) };
      }
    }
    return null;
  }
  async function resolvePending(call, v) {
    // Klien asli: responder ack lalu menjawab prompt; chain bisa
    // bolak-balik (trap -> counter -> countercounter).
    for (let i = 0; i < 8 && v.status === "active" && v.pending; i++) {
      const responder = v.pending.mine ? call : (call === A ? B : A);
      let rv = await viewOf(responder);
      if (!rv.pending) break;
      await responder("pvp/pending/ack", "POST",
        { matchId, pendingId: rv.pending.id, stage: rv.pending.stage });
      rv = await viewOf(responder);
      const opt = rv.pending && rv.pending.options && rv.pending.options[0];
      await act(responder, rv, { type: "trapResponse",
        activate: !!opt, zone: opt ? opt.zone : -1 });
      v = await viewOf(call);
    }
    return v;
  }
  async function playTurn(call, v) {
    stats.turns++;
    v = await resolvePending(call, v);
    // main phase loop
    for (let guard = 0; guard < 12 && v.status === "active" && v.myTurn; guard++) {
      const rit = ritualPossible(v);
      if (rit && v.me.monsters.some((m) => !m)) {
        v = await act(call, v, { type: "ritual", ...rit,
          zone: v.me.monsters.findIndex((m) => !m) }); continue;
      }
      if (!v.summonUsed) {
        const own = v.me.monsters.filter(Boolean).length;
        const cands = v.me.hand
          .map((h) => ({ h, c: CARDS[h.id] }))
          .filter((x) => x.c.kind === "monster" && !x.c.ritual)
          .filter((x) => (x.c.lv >= 7 ? 2 : x.c.lv >= 5 ? 1 : 0) <= own)
          .filter((x) => v.me.monsters.some((m) => !m) || (x.c.lv >= 5))
          .sort((a, b) => b.c.atk - a.c.atk);
        if (cands.length) {
          const need = cands[0].c.lv >= 7 ? 2 : cands[0].c.lv >= 5 ? 1 : 0;
          const tributes = v.me.monsters.map((m, i) => m ? i : -1).filter((i) => i >= 0)
            .sort((a, b) => CARDS[v.me.monsters[a].id].atk - CARDS[v.me.monsters[b].id].atk)
            .slice(0, need);
          const zone = v.me.monsters.findIndex((m) => !m);
          v = await act(call, v, { type: "summon", handUid: cands[0].h.uid,
            cardId: cands[0].h.id, pos: "atk", zone: zone >= 0 ? zone : tributes[0],
            ...(need ? { tributes } : {}) });
          continue;
        }
      }
      const trap = v.me.hand.find((h) => CARDS[h.id].kind === "trap");
      if (trap && v.me.st.some((s) => !s)) {
        v = await act(call, v, { type: "setTrap", handUid: trap.uid }); continue;
      }
      let didSpell = false;
      for (const h of v.me.hand) {
        const c = CARDS[h.id];
        if (c.kind !== "spell" || c.fx === "ritual") continue;
        let tz;
        if (c.fx === "destroy") {
          tz = v.foe.monsters.map((m, i) => (m && m.faceup ? i : -1))
            .filter((i) => i >= 0)
            .sort((a, b) => CARDS[v.foe.monsters[b].id].atk - CARDS[v.foe.monsters[a].id].atk)[0];
          if (tz === undefined || CARDS[v.foe.monsters[tz].id].atk < 1900) continue;
        } else if (c.fx === "stkill") {
          tz = v.foe.st.findIndex(Boolean);
          if (tz < 0) continue;
        } else if (c.fx === "boost") {
          tz = v.me.monsters.findIndex((m) => m && m.faceup);
          if (tz < 0 || !v.foe.monsters.some(Boolean)) continue;
        } else if (c.fx === "healspell") {
          if (v.me.lp > 2600) continue;
        } else if (c.fx === "ritualsearch") {
          // only if a ritual piece is missing
          const hasRite = v.me.hand.some((x) => CARDS[x.id].fx === "ritual");
          const hasMon = v.me.hand.some((x) => CARDS[x.id].ritual && CARDS[x.id].kind === "monster");
          if (hasRite && hasMon) continue;
        } else continue;
        v = await act(call, v, { type: "spell", handUid: h.uid, cardId: h.id,
          ...(tz !== undefined ? { targetZone: tz } : {}) });
        didSpell = true; break;
      }
      if (didSpell) continue;
      break;
    }
    if (v.status !== "active" || !v.myTurn) return v;
    if (!v.firstTurn) {
      v = await act(call, v, { type: "battle" });
      for (let i = 0; i < 3 && v.status === "active"; i++) {
        const m = v.me.monsters[i];
        if (!m || !m.faceup || m.pos !== "atk" || m.attacked) continue;
        const atk = CARDS[m.id].atk + (m.atkMod || 0);
        const targets = v.foe.monsters.map((t, j) => (t ? j : -1)).filter((j) => j >= 0);
        if (!targets.length) {
          v = await act(call, v, { type: "attack", attacker: i, target: null });
          v = await resolvePending(call, v);
          continue;
        }
        const win = targets.filter((j) => {
          const t = v.foe.monsters[j];
          if (!t.faceup) return atk >= 2000;
          return t.pos === "atk" ? atk > CARDS[t.id].atk + (t.atkMod || 0)
                                 : atk > CARDS[t.id].def;
        }).sort((a, b) => (v.foe.monsters[b].faceup ? CARDS[v.foe.monsters[b].id].atk : 0) -
                          (v.foe.monsters[a].faceup ? CARDS[v.foe.monsters[a].id].atk : 0))[0];
        if (win !== undefined) {
          v = await act(call, v, { type: "attack", attacker: i, target: win });
          v = await resolvePending(call, v);
        } else if (atk >= 1600) {
          // trade into the weakest target rather than stall forever
          const weakest = targets.sort((a, b) => {
            const ta = v.foe.monsters[a], tb = v.foe.monsters[b];
            const sa = !ta.faceup ? 0 : ta.pos === "atk" ? CARDS[ta.id].atk : CARDS[ta.id].def;
            const sb = !tb.faceup ? 0 : tb.pos === "atk" ? CARDS[tb.id].atk : CARDS[tb.id].def;
            return sa - sb;
          })[0];
          v = await act(call, v, { type: "attack", attacker: i, target: weakest });
          v = await resolvePending(call, v);
        }
      }
    }
    v = await resolvePending(call, v);
    if (v.status === "active" && v.myTurn) v = await act(call, v, { type: "endTurn" });
    return v;
  }

  let disconnected = false;
  for (let round = 0; round < 80; round++) {
    va = await viewOf(A); vb = await viewOf(B);
    if (va.status === "finished") break;
    if (!disconnected && stats.turns >= 4) {
      // disconnect/reconnect: fresh login, state must be intact
      disconnected = true;
      const before = JSON.stringify({ ...va, serverNow: 0, deadline: 0 });
      A.relogin();
      r = await A("login", "POST", { username: "pvp_alice", password: "testpass123" });
      ck("re-login after disconnect", r.status === 200);
      const after = await viewOf(A);
      ck("state intact after reconnect",
        JSON.stringify({ ...after, serverNow: 0, deadline: 0 }) === before);
      va = after;
    }
    if (va.myTurn) await playTurn(A, va); else await playTurn(B, vb);
  }
  va = await viewOf(A); vb = await viewOf(B);
  ck("duel finished", va.status === "finished" && !!va.winner);
  ck("winner/loser views agree", va.winner !== vb.winner);
  stats.trapSprung = va.events.filter((e) => e.type === "trap").length;
  console.log("STATS", JSON.stringify(stats), "turnCount", va.turnCount,
    "LP", va.me.lp, "/", va.foe.lp, "winner", va.winner === "me" ? "alice" : "bob");
  ck("summons happened", stats.summon + stats.ritual >= 2);
  ck("attacks happened", stats.attack >= 3);
  ck("spells or traps used", stats.spell + stats.setTrap >= 1);
  const winView = va.winner === "me" ? va : vb;
  const loseView = va.winner === "me" ? vb : va;
  ck("winner reward 300/15/40", winView.myReward.gems === 300 &&
    winView.myReward.coin === 15 && winView.myReward.rp === 40);
  ck("loser reward 100/5/10", loseView.myReward.gems === 100 &&
    loseView.myReward.coin === 5 && loseView.myReward.rp === 10);

  const sql = db._sqlite;
  const ledgerRows = sql.prepare(
    "SELECT user_id, detail FROM transactions WHERE kind='pvp_reward'").all();
  ck("ledger has exactly 2 pvp_reward rows", ledgerRows.length === 2);
  const econRows = sql.prepare(
    "SELECT u.username, e.wins, e.losses, e.rp FROM economy e JOIN users u ON u.id=e.user_id ORDER BY u.username").all();
  console.log("ECON", JSON.stringify(econRows));
  ck("wins/losses recorded", econRows.filter((e) => e.username.startsWith("pvp_a") || e.username.startsWith("pvp_b"))
    .reduce((a, e) => a + e.wins + e.losses, 0) === 2);
  const actionCount = sql.prepare("SELECT COUNT(*) n FROM pvp_actions WHERE match_id=?").get(matchId).n;
  ck("action log recorded", actionCount >= 10);

  /* finished match: no more actions, no double reward */
  r = await A("pvp/action", "POST", { matchId, version: va.version, action: { type: "surrender" } });
  ck("action after finish rejected", r.status === 409);
  ck("still exactly 2 reward rows",
    sql.prepare("SELECT COUNT(*) n FROM transactions WHERE kind='pvp_reward'").get().n === 2);

  /* history on a fresh login (second device) */
  B.relogin();
  r = await B("login", "POST", { username: "pvp_bob", password: "testpass123" });
  r = await B("pvp/history", "GET");
  ck("history intact on second device",
    r.data.history.length === 1 && r.data.history[0].opponent === "pvp_alice" &&
    !!r.data.history[0].reward);

  /* --- turn timeout: auto-pass, then forfeit at 3 --- */
  r = await A("pvp/queue/join", "POST", {});
  r = await B("pvp/queue/join", "POST", {});
  ck("rematch matched", r.data.status === "matched");
  const m2 = r.data.view.matchId;
  const forceDeadline = () => {
    const row = sql.prepare("SELECT state FROM pvp_matches WHERE id=?").get(m2);
    const st = JSON.parse(row.state);
    st.deadline = Date.now() - 1000;
    sql.prepare("UPDATE pvp_matches SET state=? WHERE id=?").run(JSON.stringify(st), m2);
    return st.turnUser;
  };
  let v2 = (await A("pvp/state?matchId=" + m2, "GET")).data.view;
  const firstTurnUser = v2.myTurn ? "alice" : "bob";
  forceDeadline();
  v2 = (await A("pvp/state?matchId=" + m2, "GET")).data.view;
  ck("timeout auto-passes the turn",
    (v2.myTurn ? "alice" : "bob") !== firstTurnUser && v2.status === "active");
  // keep expiring whoever is to move until someone hits 3 timeouts
  for (let i = 0; i < 8 && v2.status === "active"; i++) {
    forceDeadline();
    v2 = (await A("pvp/state?matchId=" + m2, "GET")).data.view;
  }
  ck("3 timeouts -> forfeit finish", v2.status === "finished" && v2.endReason === "timeout");
  ck("timeout match rewarded once",
    sql.prepare("SELECT COUNT(*) n FROM transactions WHERE kind='pvp_reward'").get().n === 4);

  /* --- instant surrender farming pays reduced --- */
  r = await A("pvp/queue/join", "POST", {});
  r = await B("pvp/queue/join", "POST", {});
  const m3 = r.data.view.matchId;
  r = await B("pvp/action", "POST", { matchId: m3, version: r.data.view.version,
    action: { type: "surrender" } });
  ck("instant surrender: winner reduced reward",
    r.data.view.status === "finished" && r.data.view.winner === "foe");
  const va3 = (await A("pvp/state?matchId=" + m3, "GET")).data.view;
  ck("instant surrender pays 100/5/10 not 300/15/40",
    va3.myReward.gems === 100 && va3.myReward.rp === 10);

  /* --- scripted effects: Ritual + destroy spell + Mirror vs Counter ---
     State is seeded directly in the test DB so every effect fires
     deterministically; all moves still go through the real API. */
  r = await A("pvp/queue/join", "POST", {});
  r = await B("pvp/queue/join", "POST", {});
  const m4 = r.data.view.matchId;
  const aliceId = sql.prepare("SELECT id FROM users WHERE username='pvp_alice'").get().id;
  const bobId = sql.prepare("SELECT id FROM users WHERE username='pvp_bob'").get().id;
  {
    const row = sql.prepare("SELECT state FROM pvp_matches WHERE id=?").get(m4);
    const st = JSON.parse(row.state);
    st.turnUser = aliceId; st.firstTurn = false; st.phase = "main";
    st.summonUsed = false; st.deadline = Date.now() + 90000;
    st.players[aliceId].hand = [
      { uid: 9001, id: "ritepantheon" }, { uid: 9002, id: "odin" },
      { uid: 9003, id: "athena" }, { uid: 9004, id: "artemis" },
      { uid: 9005, id: "divinethunderbolt" },
    ];
    st.players[aliceId].monsters = [null, null, null];
    st.players[aliceId].st = [{ id: "decreefate" }, null, null];
    st.players[aliceId].lp = 5000;
    st.players[bobId].monsters = [
      { id: "zeus", pos: "atk", faceup: true, atkMod: 0, attacked: false }, null, null];
    st.players[bobId].st = [{ id: "mirroraegis" }, null, null];
    st.players[bobId].lp = 5000;
    st.uidSeq = 9100;
    sql.prepare("UPDATE pvp_matches SET state=? WHERE id=?")
      .run(JSON.stringify(st), m4);
  }
  let v4 = (await A("pvp/state?matchId=" + m4, "GET")).data.view;
  ck("scripted: foe Set trap identity hidden",
    v4.foe.st[0] && v4.foe.st[0].set === true && !v4.foe.st[0].id);
  r = await A("pvp/action", "POST", { matchId: m4, version: v4.version,
    action: { type: "ritual", spellUid: 9001, targetUid: 9002 } });
  ck("ritual summon Odin via API", r.status === 200 &&
    r.data.view.me.monsters.some((m) => m && m.id === "odin"));
  v4 = r.data.view;
  r = await A("pvp/action", "POST", { matchId: m4, version: v4.version,
    action: { type: "spell", handUid: 9005, cardId: "divinethunderbolt", targetZone: 0 } });
  ck("destroy spell removes Zeus", r.status === 200 &&
    !r.data.view.foe.monsters.some(Boolean));
  v4 = r.data.view;
  r = await A("pvp/action", "POST", { matchId: m4, version: v4.version,
    action: { type: "battle" } });
  v4 = r.data.view;
  const odinZone = v4.me.monsters.findIndex((m) => m && m.id === "odin");
  r = await A("pvp/action", "POST", { matchId: m4, version: v4.version,
    action: { type: "attack", attacker: odinZone, target: null } });
  ck("Mirror trap springs, Counter Trap negates, direct hit lands",
    r.status === 200 && r.data.view.foe.lp === 5000 - 2850 &&
    r.data.view.events.some((e) => e.type === "trap" && /Counter Trap/.test(e.msg)));
  r = await A("pvp/action", "POST", { matchId: m4, version: r.data.view.version,
    action: { type: "endTurn" } });
  r = await B("pvp/action", "POST", { matchId: m4,
    version: (await B("pvp/state?matchId=" + m4, "GET")).data.view.version,
    action: { type: "surrender" } });
  ck("scripted match closes cleanly", r.data.view.status === "finished");

  console.log(`\n${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
