// Popup aktivasi Spell/Trap/Counter tombol Close (Bos 19 Des 22:42):
// tanpa timer di klien, jeda baca PvP terikat batas di server.
// Jalankan: node test/activation-popup-e2e.mjs
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { DatabaseSync } from "node:sqlite";

let pass = 0, fail = 0;
const ck = (name, cond, extra = "") => {
  if (cond) { pass++; console.log("PASS", name); }
  else { fail++; console.log("FAIL", name, extra); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- server: jeda baca PvP ---------- */
function makeDb() {
  const sqlite = new DatabaseSync(":memory:");
  const wrap = (sql, args) => ({
    _sql: sql, _args: args,
    bind(...a) { return wrap(sql, a); },
    async first() { return sqlite.prepare(sql).get(...args) || null; },
    async all() { return { results: sqlite.prepare(sql).all(...args) }; },
    async run() {
      const i = sqlite.prepare(sql).run(...args);
      return { meta: { last_row_id: Number(i.lastInsertRowid),
                       changes: Number(i.changes) } };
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

const src = fs.readFileSync(
  path.join(process.cwd(), "functions", "api", "[[route]].js"), "utf8");
const tmp = path.join(os.tmpdir(), "lf-route-activation-popup-test.mjs");
fs.writeFileSync(tmp, src);
const { onRequest } = await import("file://" + tmp + "?t=" + Date.now());
const db = makeDb(), sq = db._sqlite;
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
await A("register", "POST", { username: "popa", password: "testpass123" });
await B("register", "POST", { username: "popb", password: "testpass123" });
const aId = sq.prepare("SELECT id FROM users WHERE username='popa'").get().id;
const bId = sq.prepare("SELECT id FROM users WHERE username='popb'").get().id;
const inv = await A("pvp/invite/create", "POST", {});
const joined = await B("pvp/invite/join", "POST", { code: inv.data.code });
const mid = joined.data.view.matchId;
const row = () => sq.prepare("SELECT * FROM pvp_matches WHERE id=?").get(mid);
const state = () => JSON.parse(row().state);
const save = (st) => sq.prepare(
  "UPDATE pvp_matches SET state=?, turn_user=?, turn_deadline=? WHERE id=?")
  .run(JSON.stringify(st), st.turnUser, st.deadline, mid);

const baseDeadline = Date.now() + 10000;
{
  const st = state();
  st.turnUser = aId; st.phase = "battle"; st.turnCount = 5;
  st.deadline = baseDeadline; st.winner = null;
  st.events = [{ seq: 1, type: "trap", by: bId,
                 cardId: "mirrormedusa", msg: "Mirror springs" },
               { seq: 2, type: "spell", by: aId,
                 cardId: "ambrosia", msg: "Ambrosia activates" }];
  st.eventSeq = 2;
  st.pending = { id: 1, stage: "trap", responderId: bId,
                 attackerId: aId, defenderId: bId, trapId: "mirrormedusa",
                 attackerZone: 0, target: 0, createdAt: Date.now(),
                 ackDeadline: baseDeadline, ackedAt: null, deadline: null,
                 turnRemaining: 60000 };
  save(st);
}
let r = await B("pvp/reading-pause/start", "POST",
  { matchId: mid, eventSeq: 1, cardId: "ambrosia" });
ck("pause: cardId tidak cocok event ditolak", r.status === 409);
r = await B("pvp/reading-pause/start", "POST",
  { matchId: mid, eventSeq: 1, cardId: "mirrormedusa" });
ck("pause: start B jeda 60 detik", r.status === 200 && r.data.paused &&
   r.data.mine && r.data.capMs === 60000, JSON.stringify(r.data));
r = await A("pvp/action", "POST",
  { matchId: mid, version: row().version, action: { type: "endTurn" } });
ck("pause: aksi lawan ditahan selama membaca",
   r.status === 409 && r.data.readingPause === true);
r = await B("pvp/pending/ack", "POST",
  { matchId: mid, pendingId: 1, stage: "trap" });
ck("pause: ack ditahan, jam 30 detik belum jalan",
   r.status === 409 && r.data.readingPause === true &&
   state().pending.ackedAt === null);
{ const st = state();
  st.readingPauses[bId].startedAt = Date.now() - 5000; save(st); }
r = await B("pvp/reading-pause/end", "POST",
  { matchId: mid, eventSeq: 1, cardId: "mirrormedusa" });
ck("pause: Close menggeser deadline + ackDeadline ~5 detik",
   r.status === 200 && !r.data.paused &&
   Math.abs(state().deadline - (baseDeadline + 5000)) < 1500 &&
   Math.abs(state().pending.ackDeadline - (baseDeadline + 5000)) < 1500,
   "deadline=" + state().deadline + " base=" + baseDeadline);
r = await B("pvp/reading-pause/start", "POST",
  { matchId: mid, eventSeq: 1, cardId: "mirrormedusa" });
ck("pause: event sama tidak bisa dijeda dua kali oleh pemain sama",
   r.status === 200 && r.data.paused === false);

/* Pemain lain membaca event sama, lalu batas 60 detik lewat:
   server jalan lagi walau popup klien masih terbuka. */
r = await A("pvp/reading-pause/start", "POST",
  { matchId: mid, eventSeq: 1, cardId: "mirrormedusa" });
ck("pause: pemain lain boleh jeda event sama", r.data.paused === true);
{ const st = state();
  st.readingPauses[aId].startedAt = Date.now() - 61000; save(st); }
r = await B("pvp/state?matchId=" + mid, "GET");
ck("pause: lewat batas 60 detik server finalisasi + geser 60 detik",
   r.status === 200 && !state().readingPauses[aId] &&
   Math.abs(state().deadline - (baseDeadline + 65000)) < 2000,
   "deadline=" + state().deadline);
const tAck = Date.now();
r = await B("pvp/pending/ack", "POST",
  { matchId: mid, pendingId: 1, stage: "trap" });
ck("pause: sesudah jeda ack memberi 30 detik penuh",
   r.status === 200 && r.data.deadline >= tAck + 29000 &&
   r.data.deadline <= Date.now() + 31000);

/* Total jeda per pemain per match terikat 180 detik. */
{ const st = state();
  st.pending = null; st.deadline = Date.now() + 90000;
  st.readingPauseTotalMs = { [aId]: 179000 }; save(st); }
r = await A("pvp/reading-pause/start", "POST",
  { matchId: mid, eventSeq: 2, cardId: "ambrosia" });
ck("pause: sisa total membatasi cap popup berikutnya",
   r.status === 200 && r.data.paused && r.data.capMs === 1000,
   JSON.stringify(r.data));
await A("pvp/reading-pause/end", "POST",
  { matchId: mid, eventSeq: 2, cardId: "ambrosia" });

/* ---------- UI: popup Close tanpa timer ---------- */
const server = spawn("node", ["test/local-server.mjs"], { stdio: "ignore" });
await sleep(1200);
const chrome = spawn(process.env.HOME +
  "/.cache/ms-playwright/chromium_headless_shell-1187/chrome-linux/headless_shell",
  ["--remote-debugging-port=9224", "--no-sandbox",
   "--window-size=390,844", "about:blank"], { stdio: "ignore" });
try {
  await sleep(1500);
  const targets = await (await fetch("http://localhost:9224/json")).json();
  const ws = new WebSocket(targets[0].webSocketDebuggerUrl);
  await new Promise((res) => ws.addEventListener("open", res, { once: true }));
  let idc = 0; const pending = new Map();
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const cdp = (method, params = {}) => new Promise((res) => {
    const id = ++idc; pending.set(id, res);
    ws.send(JSON.stringify({ id, method, params }));
  });
  await cdp("Page.enable"); await cdp("Runtime.enable");
  const viewport = async (w, h) => {
    await cdp("Emulation.setDeviceMetricsOverride",
      { width: w, height: h, deviceScaleFactor: 1, mobile: w < 768 });
    await sleep(250);
  };
  await viewport(390, 844);
  await cdp("Page.navigate", { url: "http://localhost:8791/" });
  await sleep(3500);
  const ev = async (expr) => {
    const r = await cdp("Runtime.evaluate",
      { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails)
      return { err: JSON.stringify(r.result.exceptionDetails).slice(0, 400) };
    return r.result.result.value;
  };
  await ev(`document.querySelector("#auth")?.classList.remove("on");
    const _lf=document.querySelector("#lfauth");
    if(_lf)_lf.style.display="none";
    document.querySelectorAll(".screen").forEach(e=>e.classList.remove("on"));
    document.querySelector("#scr-duel").classList.add("on");
    D={myTurn:true,busy:true,over:false,phase:"battle",turn:3,turnCount:5,
      attacker:null,pending:null,log:"Mirror of Medusa springs!",
      field:null,firstTurn:false,
      me:{lp:5000,hand:[{uid:1,id:"pegasus"},{uid:2,id:"harpy"}],
        deck:[],grave:0,extra:[],extraUsed:false,
        monsters:[{id:"pegasus",faceup:true,pos:"atk",attacked:false,atkMod:0},null,null],
        st:[{id:"mirrormedusa",setTurn:1},null,null]},
      ai:{lp:5000,hand:[],deck:[],grave:0,extra:[],extraUsed:false,
        monsters:[{id:"hydra",faceup:true,pos:"atk",attacked:false,atkMod:0},null,null],
        st:[null,null,null]},
      foe:{name:"Veyra",title:"TESTNET AI",img:"hades",avatar:null}};
    renderDuel(); true`);
  await ev(`window.__actCount=0;
    window.__actP=spellCastFx("mirrormedusa").then(()=>{window.__actCount++});
    true`);
  await sleep(1700); /* melewati durasi lama 1,05 detik */
  const trapInfo = await ev(`(()=>{const fx=document.querySelector("#spellfx");
    const st=document.querySelector("#spellstage");
    const btn=st.querySelector(".lf-act-close");
    const r=st.getBoundingClientRect(), br=btn.getBoundingClientRect();
    return {open:fx.classList.contains("on")&&
      fx.classList.contains("lf-activation-popup"),
      text:st.textContent, btnH:br.height,
      inView:r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight,
      countdown:!!st.querySelector(".tpbar")}})()`);
  ck("UI HP: Trap popup tetap terbuka melewati durasi lama",
     trapInfo.open && /TRAP ACTIVATED/.test(trapInfo.text) &&
     /Mirror of Medusa/.test(trapInfo.text) &&
     /destroy that monster/.test(trapInfo.text) &&
     /Close/.test(trapInfo.text), JSON.stringify(trapInfo));
  ck("UI HP: tombol Close besar, popup muat, tanpa countdown",
     trapInfo.btnH >= 50 && trapInfo.inView && !trapInfo.countdown,
     JSON.stringify(trapInfo));
  fs.mkdirSync("shots-activation-popup", { recursive: true });
  const shot = async (name) => {
    const r = await cdp("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join("shots-activation-popup", name),
      Buffer.from(r.result.data, "base64"));
  };
  await shot("popup-close-390.png");
  await ev(`const b=document.querySelector(".lf-act-close");
    b.click(); b.click(); true`);
  await ev(`window.__actP.then(()=>window.__actCount)`);
  await sleep(450);
  ck("UI HP: klik ganda Close melanjutkan efek tepat sekali",
     await ev(`window.__actCount`) === 1 &&
     await ev(`document.querySelector("#spellfx").classList.contains("on")`) === false);

  for (const [id, label] of [["ambrosia", "SPELL ACTIVATED"],
                             ["decreefate", "COUNTER TRAP ACTIVATED"]]) {
    await ev(`window.__actP=spellCastFx("${id}"); true`);
    await sleep(250);
    const info = await ev(`document.querySelector("#spellstage").textContent`);
    ck("UI: label " + label, (info || "").includes(label), info);
    await ev(`document.querySelector(".lf-act-close").click(); true`);
    await ev(`window.__actP.then(()=>true)`);
    await sleep(400);
  }

  await ev(`window.__actP=fieldActivateFx("fieldmyth","me"); true`);
  await sleep(250);
  const fieldInfo = await ev(
    `document.querySelector("#spellstage").textContent`);
  ck("UI: Field Spell popup deskripsi + Close",
     /FIELD SPELL ACTIVATED/.test(fieldInfo || "") &&
     /gain 300 ATK/.test(fieldInfo || "") && /Close/.test(fieldInfo || ""),
     fieldInfo);
  await ev(`document.querySelector(".lf-act-close").click(); true`);
  await ev(`window.__actP.then(()=>true)`);
  await sleep(450);

  for (const [w, h, name] of [[768, 1024, "popup-close-pad.png"],
                              [1366, 768, "popup-close-laptop.png"]]) {
    await viewport(w, h);
    await ev(`window.__actP=spellCastFx("mirrormedusa"); true`);
    await sleep(350);
    const info = await ev(`(()=>{const st=document.querySelector("#spellstage");
      const r=st.getBoundingClientRect();
      return {open:document.querySelector("#spellfx").classList.contains("on"),
        inView:r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight,
        w:r.width,h:r.height}})()`);
    ck(`UI ${w}x${h}: popup muat tanpa overflow`,
       info.open && info.inView, JSON.stringify(info));
    await shot(name);
    await ev(`document.querySelector(".lf-act-close").click(); true`);
    await ev(`window.__actP.then(()=>true)`);
    await sleep(400);
  }
  ws.close();
} finally {
  chrome.kill(); server.kill();
}
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
