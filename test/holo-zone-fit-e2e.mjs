// Hologram duel tidak raksasa/menutupi baris lawan (Bos 19 Des 23:15).
// Jalankan dari root repo: node test/holo-zone-fit-e2e.mjs
import { spawn } from "child_process";
import fs from "fs";
import path from "path";

let pass = 0, fail = 0;
const ck = (name, cond, extra = "") => {
  if (cond) { pass++; console.log("PASS", name); }
  else { fail++; console.log("FAIL", name, extra); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
let server = null;
try { await fetch("http://localhost:8791/"); }
catch {
  server = spawn("node", ["test/local-server.mjs"], { cwd: root, stdio: "ignore" });
  await sleep(1200);
}
const chrome = spawn(process.env.HOME +
  "/.cache/ms-playwright/chromium_headless_shell-1187/chrome-linux/headless_shell",
  ["--remote-debugging-port=9231", "--no-sandbox", "--window-size=390,844", "about:blank"],
  { stdio: "ignore" });
try {
  await sleep(1500);
  const targets = await (await fetch("http://localhost:9231/json")).json();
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
    await sleep(300);
  };
  await viewport(390, 844);
  await cdp("Page.navigate", { url: "http://localhost:8791/" });
  await sleep(3500);
  const ev = async (expr) => {
    const r = await cdp("Runtime.evaluate",
      { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails)
      return { err: JSON.stringify(r.result.exceptionDetails).slice(0, 800) };
    return r.result.result.value;
  };
  await ev(`window.__seedHolo=(me,ai,handIds)=>{
    const a=document.querySelector("#lfauth");
    if(a){a.classList.remove("on");a.style.display="none"}
    document.querySelectorAll(".screen").forEach(e=>e.classList.remove("on"));
    document.querySelector("#scr-duel").classList.add("on");
    S.fusionOwned={};S.fusionUnlocked=["typhon","allfather","eclipsedragon","omegaforge"];S.nfts=[];
    let uid=900;
    const mon=x=>x?{id:x.id||x,faceup:true,pos:x.pos||"atk",attacked:false,atkMod:0,posTurn:1,effTurn:-1}:null;
    D={myTurn:true,busy:false,over:false,phase:"main",turn:3,turnSeq:5,turnCount:5,
      attacker:null,pending:null,log:"Summon used",logHist:[],field:null,
      firstTurn:false,summonUsed:true,justSet:null,trapFx:null,justSummoned:null,
      endQueued:false,directQueued:false,deckOut:null,story:null,
      me:{lp:5000,maxLp:5000,hand:(handIds||[]).map(id=>({uid:uid++,id})),
        deck:Array(26).fill("pegasus"),grave:0,extra:["eclipsedragon"],extraUsed:false,
        monsters:me.map(mon),st:[null,null,null]},
      ai:{lp:5000,maxLp:5000,hand:[],deck:Array(26).fill("pegasus"),grave:0,
        extra:[],extraUsed:false,monsters:ai.map(mon),st:[null,null,null]},
      foe:{name:"ROOK",title:"TESTNET AI",img:"hades",avatar:null}};
    renderDuel(); true}`);
  const measure = (side, i) => ev(`(()=>{
    const z=document.querySelector('[data-zone="${side}-${i}"]');
    const h=z?.querySelector(".holo"), img=h?.querySelector("img");
    const mini=z?.querySelector(".mini"), plate=z?.querySelector(".nameplate");
    const oppRow=document.querySelector(".board .zrow.opp:not(.st)");
    const meRow=[...document.querySelectorAll(".board .zrow:not(.st):not(.opp)")][0];
    const r=e=>e?Object.fromEntries(["x","y","width","height","top","right","bottom","left"]
      .map(k=>[k,+e.getBoundingClientRect()[k].toFixed(1)])):null;
    const cs=h?getComputedStyle(h):null;
    return {zone:r(z),holo:r(h),img:r(img),mini:r(mini),plate:r(plate),
      oppRow:r(oppRow),meRow:r(meRow),
      computed:cs?{width:cs.width,bottom:cs.bottom,left:cs.left,contain:cs.contain,
        transform:cs.transform,animation:cs.animationName}:null,
      rowContain:meRow?getComputedStyle(meRow).contain:null,
      src:img?.getAttribute("src")||null};
  })()`);
  const shot = async (name) => {
    const s = await cdp("Page.captureScreenshot", { format: "png" });
    const dir = path.join(root, "shots-holo-zone-fit");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), Buffer.from(s.result.data, "base64"));
  };
  const fits = (m, side) => {
    if (!m.zone || !m.holo) return false;
    const center = Math.abs((m.holo.left + m.holo.right) / 2 -
      (m.zone.left + m.zone.right) / 2) <= 1.5;
    const miniOk = !m.mini || (m.mini.left >= m.zone.left - 4 &&
      m.mini.right <= m.zone.right + 4 && m.mini.top >= m.zone.top - 1 &&
      m.mini.bottom <= m.zone.bottom + 1);
    /* Ukuran/posisi persis versi lama 1335d84; yang dicek di sini
       hologram utuh tidak kepotong paint containment baris. */
    return center && miniOk && m.rowContain === "none";
  };

  await ev(`__seedHolo([null,"dunefang",null],[null,null,null],
    ["mirrordragonglass","voidragon","pyrewing"]); true`);
  await sleep(700);
  let m = await measure("me", 1);
  console.log("MEASURE screenshot-case", JSON.stringify(m));
  ck("HP screenshot: Dunefang persis ukuran lama 110.2px bottom31, utuh tidak kepotong",
    fits(m, "me") && Math.abs(m.holo.width - 110.2) < 0.2 &&
    m.computed.bottom === "31px" && m.zone.width === 70 && m.zone.height === 102,
    JSON.stringify(m));
  await shot("holo-dunefang-390.png");

  for (const side of ["me", "ai"]) {
    for (let i = 0; i < 3; i++) {
      const me = side === "me" ? [null, null, null] : [null, null, null];
      const ai = [null, null, null];
      (side === "me" ? me : ai)[i] = "dunefang";
      await ev(`__seedHolo(${JSON.stringify(me)},${JSON.stringify(ai)},[]); true`);
      await sleep(250);
      m = await measure(side, i);
      ck(`HP ${side} kolom ${i}: hologram pas kolom`, fits(m, side), JSON.stringify(m));
    }
  }
  for (const pos of ["atk", "def"]) {
    await ev(`__seedHolo([null,{id:"dunefang",pos:"${pos}"},null],[null,null,null],[]); true`);
    await sleep(250); m = await measure("me", 1);
    ck(`HP Dunefang ${pos}: hologram pas`, fits(m, "me"), JSON.stringify(m));
  }
  await ev(`__seedHolo([null,"eclipsedragon",null],[null,"typhon",null],[]); true`);
  await sleep(500);
  m = await measure("me", 1);
  ck("HP Fusion Bos: hologram pas", fits(m, "me"), JSON.stringify(m));
  m = await measure("ai", 1);
  ck("HP Fusion lawan: hologram pas", fits(m, "ai"), JSON.stringify(m));

  await viewport(360, 690);
  await ev(`__seedHolo([null,"dunefang",null],[null,null,null],
    ["mirrordragonglass","voidragon","pyrewing"]); true`);
  await sleep(600);
  m = await measure("me", 1);
  console.log("MEASURE hp-short", JSON.stringify(m));
  ck("HP pendek 360x690: Dunefang persis ukuran lama 100.4px, utuh",
    fits(m, "me") && Math.abs(m.holo.width - 100.4) < 0.2, JSON.stringify(m));
  await shot("holo-dunefang-360x690.png");

  for (const [name, w, h] of [["pad", 820, 1180], ["laptop", 1366, 768]]) {
    await viewport(w, h);
    await ev(`__seedHolo([null,"dunefang",null],[null,"eclipsedragon",null],
      ["harpy","pegasus","amaterasu"]); true`);
    await sleep(600);
    m = await measure("me", 1);
    console.log("MEASURE", name, JSON.stringify(m));
    ck(`${name}: Dunefang pas kolom`, fits(m, "me"), JSON.stringify(m));
    m = await measure("ai", 1);
    ck(`${name}: Fusion lawan pas kolom`, fits(m, "ai"), JSON.stringify(m));
    await shot(`holo-dunefang-${name}.png`);
  }
} finally {
  chrome.kill();
  if (server) server.kill();
}
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
