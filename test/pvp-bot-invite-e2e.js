/* PvP BOT + private invite E2E (owner task 2026-12-17 20:22 WIB).
   Solo player: queue alone -> BOT offer flag -> instant BOT duel ->
   full duel to a finish -> reward with ZERO RP; bot moves inside the
   same response as the player's endTurn (no polling wait); bot view
   never leaks the player's hand; daily bot cap zeroes rewards.
   Invite: host creates one-time code, friend joins by code, code
   cannot be reused or self-joined, private duel plays + pays.
     node test/pvp-bot-invite-e2e.js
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
  const tmpFile = path.join(os.tmpdir(), "lf-route-pvpbot-test.mjs");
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
    return call;
  }
  const A = client(), B = client(), C = client();

  async function setupPlayer(call, name) {
    let r = await call("register", "POST", { username: name, password: "testpass123" });
    ck(`register ${name}`, r.status === 201);
    r = await call("econ/pack", "POST", { pack: "myth", n: 10 });
    r = await call("econ/pack", "POST", { pack: "gods", n: 10 });
    ck(`${name} has cards`, r.status === 200);
  }
  await setupPlayer(A, "solo_bos");
  await setupPlayer(B, "friend_b");
  await setupPlayer(C, "friend_c");

  /* --- alone in queue: BOT offer metadata present --- */
  let r = await A("pvp/queue/join", "POST", {});
  ck("alone in queue -> waiting", r.data.status === "waiting");
  ck("queue advertises BOT offer after 15s", r.data.botOfferAfterMs === 15000);
  r = await A("pvp/queue", "GET");
  ck("waiting poll carries botOffer flag", r.data.status === "waiting" && "botOffer" in r.data);

  /* --- instant BOT duel, honestly labelled --- */
  r = await A("pvp/bot", "POST", {});
  ck("BOT duel starts instantly", r.data.status === "matched" && !!r.data.view.matchId);
  let view = r.data.view;
  ck("mode is bot", view.mode === "bot");
  ck("opponent labelled BOT", view.foe.isBot === true && /\[BOT\]/.test(view.foe.name));
  ck("bot hand hidden (count only)", !("hand" in view.foe) && typeof view.foe.handCount === "number");
  const matchId = view.matchId;

  /* --- play the full duel with a simple human strategy --- */
  const act = async (action) => {
    const res = await A("pvp/action", "POST", { matchId, version: view.version, action });
    if (res.data.view) view = res.data.view;
    return res;
  };
  let botMovedInSameResponse = false, botSummoned = false, guard = 0;
  while (view.status === "active" && guard++ < 300) {
    if (view.pending && view.pending.mine) {
      await act({ type: "trapResponse", activate: false, zone: null });
      continue;
    }
    if (!view.myTurn) { // should not happen: bot replies synchronously
      const res = await A("pvp/state?matchId=" + matchId, "GET");
      view = res.data.view; continue;
    }
    // summon strongest affordable monster
    const own = view.me.monsters.filter(Boolean).length;
    const cand = view.me.hand
      .map((h) => ({ h, c: CARDS[h.id] }))
      .filter((x) => x.c && x.c.kind === "monster" && !x.c.ritual)
      .map((x) => ({ ...x, need: x.c.lv >= 7 ? 2 : x.c.lv >= 5 ? 1 : 0 }))
      .filter((x) => x.need <= own && (view.me.monsters.some((m) => !m) || x.need > 0))
      .sort((a, b) => b.c.atk - a.c.atk)[0];
    if (cand && !view.summonUsed) {
      const tributes = view.me.monsters.map((m, i) => m ? i : -1)
        .filter((i) => i >= 0)
        .sort((a, b) => CARDS[view.me.monsters[a].id].atk -
          CARDS[view.me.monsters[b].id].atk).slice(0, cand.need);
      const zone = view.me.monsters.findIndex((m) => !m);
      await act({ type: "summon", handUid: cand.h.uid, cardId: cand.h.id,
        pos: "atk", zone: zone >= 0 ? zone : tributes[0],
        ...(cand.need ? { tributes } : {}) });
    }
    if (view.status !== "active") break;
    const trap = view.me.hand.find((h) => CARDS[h.id] && CARDS[h.id].kind === "trap");
    if (trap && view.me.st.some((x) => !x)) await act({ type: "setTrap", handUid: trap.uid });
    if (!view.firstTurn && view.me.monsters.some((m) => m && m.faceup && m.pos === "atk")) {
      await act({ type: "battle" });
      for (let i = 0; i < 3 && view.status === "active"; i++) {
        const att = view.me.monsters[i];
        if (!att || !att.faceup || att.pos !== "atk" || att.attacked) continue;
        const foeMons = view.foe.monsters;
        let target = null;
        if (foeMons.some(Boolean)) {
          const killable = foeMons.map((m, j) => ({ m, j }))
            .filter((x) => x.m && !x.m.facedown)
            .filter((x) => (CARDS[att.id].atk + (att.atkMod || 0)) >
              (x.m.pos === "atk" ? CARDS[x.m.id].atk + (x.m.atkMod || 0) : CARDS[x.m.id].def));
          const down = foeMons.findIndex((m) => m && m.facedown);
          if (killable.length) target = killable[0].j;
          else if (down >= 0 && CARDS[att.id].atk >= 1900) target = down;
          else continue;
        }
        await act({ type: "attack", attacker: i, target });
      }
    }
    if (view.status !== "active") break;
    const beforeTurn = view.turnCount;
    await act({ type: "endTurn" });
    if (view.status === "active" && view.myTurn && view.turnCount > beforeTurn + 1)
      botMovedInSameResponse = true;
    if (view.events.some((e) => !e.mine && e.type === "summon")) botSummoned = true;
  }
  ck("full BOT duel reaches a finish", view.status === "finished" && !!view.winner);
  ck("bot replied inside the endTurn response (no polling wait)", botMovedInSameResponse);
  ck("bot actually summoned monsters (not a punching bag)", botSummoned);
  ck("BOT reward has ZERO RP", view.myReward && view.myReward.rp === 0);
  ck("BOT reward gems within bot table",
    [0, 15, 50].includes(view.myReward.gems));
  const hist = (await A("pvp/history", "GET")).data.history;
  ck("history labels BOT match", hist.length >= 1 && hist[0].isBot === true &&
     hist[0].mode === "bot" && /\[BOT\]/.test(hist[0].opponent));
  const ledgerRows = db._sqlite.prepare(
    "SELECT detail FROM transactions WHERE kind = 'pvp_reward'").all();
  ck("ledger records bot mode + rp 0", ledgerRows.some((x) => {
    const d = JSON.parse(x.detail); return d.mode === "bot" && d.rp === 0;
  }));
  const rpRow = db._sqlite.prepare(
    "SELECT rp FROM economy WHERE user_id = (SELECT id FROM users WHERE username='solo_bos')").get();
  ck("ranked RP untouched by BOT duel", rpRow.rp === 0);

  /* --- daily bot cap: 5 finished bot matches today -> reward 0 --- */
  const aId = db._sqlite.prepare("SELECT id FROM users WHERE username='solo_bos'").get().id;
  const now = Date.now();
  for (let i = 0; i < 5; i++)
    db._sqlite.prepare(`INSERT INTO pvp_matches
      (id,p1,p2,state,version,status,created_at,updated_at,finished_at,rewarded,winner)
      VALUES (?,?,?,?,1,'finished',?,?,?,1,?)`)
      .run("cap_" + i, aId, -1, JSON.stringify({ mode: "bot" }), now, now, now, aId);
  r = await A("pvp/bot", "POST", {});
  view = r.data.view;
  // Client polls first (bot first turn runs + version advances).
  r = await A("pvp/state?matchId=" + view.matchId, "GET");
  view = r.data.view;
  // Make the surrender non-instant so only the cap can zero the reward.
  const st = JSON.parse(db._sqlite.prepare(
    "SELECT state FROM pvp_matches WHERE id = ?").get(view.matchId).state);
  st.startedAt = now - 3600000; st.turnCount = 9;
  db._sqlite.prepare("UPDATE pvp_matches SET state = ? WHERE id = ?")
    .run(JSON.stringify(st), view.matchId);
  r = await A("pvp/action", "POST", { matchId: view.matchId, version: view.version,
    action: { type: "surrender" } });
  ck("bot daily cap zeroes reward", r.data.view.myReward.gems === 0 &&
     r.data.view.myReward.rp === 0 && r.data.view.rewardCapped === true);

  /* --- private invite: create, self-join rejected, friend joins --- */
  r = await A("pvp/invite/create", "POST", {});
  ck("invite created with code", r.data.status === "waiting" && /^[A-Z2-9]{8}$/.test(r.data.code));
  const code = r.data.code;
  r = await A("pvp/invite/join", "POST", { code });
  ck("host cannot join own invite", r.status === 400);
  r = await B("pvp/invite/join", "POST", { code: "ZZZZZZZZ" });
  ck("wrong code rejected", r.status === 404);
  r = await B("pvp/invite/join", "POST", { code });
  ck("friend joins by code -> private duel", r.data.status === "matched" &&
     r.data.view.mode === "private" && r.data.view.foe.name === "solo_bos");
  const privId = r.data.view.matchId;
  r = await C("pvp/invite/join", "POST", { code });
  ck("one-time code cannot be reused", r.status === 404 || r.status === 409);
  r = await A("pvp/invite/status?code=" + code, "GET");
  ck("host poll sees the private duel", r.data.status === "matched" &&
     r.data.view.matchId === privId && r.data.view.foe.name === "friend_b");
  // Private duel plays through the same validated actions.
  let va = r.data.view;
  const mover = va.myTurn ? A : B;
  let mv = va.myTurn ? va : (await B("pvp/state?matchId=" + privId, "GET")).data.view;
  r = await mover("pvp/action", "POST", { matchId: privId, version: mv.version,
    action: { type: "endTurn" } });
  ck("private duel action validated + applied", r.status === 200 && r.data.view.myTurn === false);
  // Finish by surrender (non-instant) and check ranked-style reward.
  const st2 = JSON.parse(db._sqlite.prepare(
    "SELECT state FROM pvp_matches WHERE id = ?").get(privId).state);
  st2.startedAt = now - 3600000; st2.turnCount = 9;
  db._sqlite.prepare("UPDATE pvp_matches SET state = ? WHERE id = ?")
    .run(JSON.stringify(st2), privId);
  const cur = (await A("pvp/state?matchId=" + privId, "GET")).data.view;
  r = await A("pvp/action", "POST", { matchId: privId, version: cur.version,
    action: { type: "surrender" } });
  ck("private duel finishes with reward recorded",
    r.data.view.status === "finished" && r.data.view.myReward.gems === 100);
  const bh = (await B("pvp/history", "GET")).data.history;
  ck("private win in friend history with RP", bh.length >= 1 &&
     bh[0].mode === "private" && bh[0].win === true && bh[0].reward.rp === 40);

  console.log(`\n${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
