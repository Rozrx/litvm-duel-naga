// Extra Deck battle (Bos 19 Des 23:05): Eclipse Dragon milik Bos
// lewat NFT Fusion harus menyala terang di panel battle walau bahan
// belum siap dan fusionUnlocked klien basi. Yang terkunci tetap redup.
// Jalankan: node test/extra-deck-fusion-nft-e2e.mjs
import { spawn } from "child_process";
import fs from "fs";
import path from "path";

let pass = 0, fail = 0;
const ck = (name, cond, extra = "") => {
  if (cond) { pass++; console.log("PASS", name); }
  else { fail++; console.log("FAIL", name, extra); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let server = null;
try { await fetch("http://localhost:8791/"); }
catch { server = spawn("node", ["test/local-server.mjs"], { stdio: "ignore" }); await sleep(1200); }
const chrome = spawn(process.env.HOME +
  "/.cache/ms-playwright/chromium_headless_shell-1187/chrome-linux/headless_shell",
  ["--remote-debugging-port=9227", "--no-sandbox",
   "--window-size=390,844", "about:blank"], { stdio: "ignore" });
try {
  await sleep(1500);
  const targets = await (await fetch("http://localhost:9227/json")).json();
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
  await cdp("Emulation.setDeviceMetricsOverride",
    { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp("Page.navigate", { url: "http://localhost:8791/" });
  await sleep(3500);
  const ev = async (expr) => {
    const r = await cdp("Runtime.evaluate",
      { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails)
      return { err: JSON.stringify(r.result.exceptionDetails).slice(0, 500) };
    return r.result.result.value;
  };
  const waitFor = async (expr, ms = 10000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await ev(expr) === true) return true;
      await ev(`document.querySelector(".lf-act-close")?.click(); true`);
      await sleep(200);
    }
    return false;
  };

  await ev(`window.__seedExtra=(monsters,withNft)=>{
    const a=document.querySelector("#lfauth");
    if(a){a.classList.remove("on");a.style.display="none"}
    document.querySelectorAll(".screen").forEach(e=>e.classList.remove("on"));
    document.querySelector("#scr-duel").classList.add("on");
    /* Kasus Bos: NFT Eclipse ada, fusionUnlocked klien basi kosong,
       duel lama Extra Deck-nya juga kosong. */
    S.fusionOwned={}; S.fusionUnlocked=[];
    S.nfts=withNft?[{id:"eclipsedragon",token:1,onchain:true,fusion:true,
      contract:"0x08f4FAe3a8588801eC6517e403Ff4fe7d3645Ece"}]:[];
    const mon=id=>id?{id,faceup:true,pos:"atk",attacked:false,atkMod:0,posTurn:1,effTurn:-1}:null;
    D={myTurn:true,busy:false,over:false,phase:"main",turn:3,turnSeq:5,turnCount:5,
      attacker:null,pending:null,log:"Your move.",logHist:[],field:null,
      firstTurn:false,summonUsed:false,justSet:null,trapFx:null,justSummoned:null,
      endQueued:false,directQueued:false,deckOut:null,story:null,
      me:{lp:5000,maxLp:5000,hand:[],deck:Array(15).fill("pegasus"),grave:0,
        extra:[],extraOwned:[],extraSummoned:[],extraUsed:false,
        monsters:monsters.map(mon),st:[null,null,null]},
      ai:{lp:5000,maxLp:5000,hand:[],deck:Array(15).fill("pegasus"),grave:0,
        extra:[],extraOwned:[],extraSummoned:[],extraUsed:false,
        monsters:[null,null,null],st:[null,null,null]},
      foe:{name:"Veyra",title:"TESTNET AI",img:"hades",avatar:null}};
    renderDuel(); true}`);
  const cellInfo = () => ev(`(()=>{const cells=[...document.querySelectorAll(".xcell")];
    const pick=(name)=>{const c=cells.find(x=>x.textContent.includes(name));
      if(!c)return null;const cs=getComputedStyle(c),is=getComputedStyle(c.querySelector("img"));
      return {cls:c.className,label:c.querySelector(".xreq")?.textContent||"",
        opacity:cs.opacity,filter:cs.filter,imgFilter:is.filter,disabled:c.disabled}};
    return {eclipse:pick("Eclipse Dragon"),typhon:pick("Typhon"),
      sub:document.querySelector(".xsub")?.textContent||"",
      extra:[...D.me.extra],extraOwned:[...D.me.extraOwned]}})()`);

  /* 1. Bahan belum siap: Eclipse milik tetap terang, bukan grayscale */
  await ev(`__seedExtra([null,null,null],true); extraTap(); true`);
  await sleep(500);
  let info = await cellInfo();
  ck("NFT Eclipse membuka Extra Deck walau fusionUnlocked basi",
    info.extra.includes("eclipsedragon") && info.extraOwned.includes("eclipsedragon") &&
    /1 \/ 4 owned/.test(info.sub), JSON.stringify(info));
  ck("Eclipse milik menyala terang + label OWNED · NEEDS AURELION OR VEXALITH + 2 LV4",
    info.eclipse.cls.includes("owned") && !info.eclipse.cls.includes("locked") &&
    info.eclipse.opacity === "1" && info.eclipse.filter === "none" &&
    info.eclipse.imgFilter === "none" && /OWNED · NEEDS AURELION OR VEXALITH \+ 2 LV4/.test(info.eclipse.label),
    JSON.stringify(info.eclipse));
  ck("Typhon tanpa kartu/NFT tetap terkunci redup",
    info.typhon.cls.includes("locked") && /LOCKED/.test(info.typhon.label) &&
    info.typhon.imgFilter.includes("grayscale"), JSON.stringify(info.typhon));
  fs.mkdirSync(path.join(process.env.HOME, "workspace", "fusion-final-shots"),
    { recursive: true });
  const shot = await cdp("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(process.env.HOME, "workspace", "fusion-final-shots",
    "extra-deck-eclipse-owned-390.png"), Buffer.from(shot.result.data, "base64"));

  /* 2. Tanpa NFT/kartu: Eclipse tetap terkunci, tidak goib */
  await ev(`closeDetail(); __seedExtra([null,null,null],false); extraTap(); true`);
  await sleep(400);
  info = await cellInfo();
  ck("tanpa NFT/kartu Eclipse terkunci dan tidak masuk Extra Deck",
    info.eclipse.cls.includes("locked") && !info.extra.includes("eclipsedragon") &&
    /0 \/ 4 owned/.test(info.sub), JSON.stringify(info));

  /* 3. Bahan legal: Eclipse hijau siap dan benar-benar ter-summon */
  await ev(`closeDetail(); __seedExtra(["aurelion","pegasus","griffin"],true);
    extraTap(); true`);
  await sleep(500);
  info = await cellInfo();
  ck("bahan Aurelion + 2 Lv.4 siap: Eclipse hijau FUSION SUMMON",
    info.eclipse.cls.includes("ready") && !info.eclipse.disabled &&
    /FUSION SUMMON/.test(info.eclipse.label), JSON.stringify(info.eclipse));
  await ev(`[...document.querySelectorAll(".xcell")]
    .find(x=>x.textContent.includes("Eclipse Dragon")).click(); true`);
  await sleep(400);
  await ev(`document.querySelector(".mpgo").click(); true`);
  await sleep(400);
  await ev(`document.querySelector('[data-zone="me-1"]').click(); true`);
  ck("Eclipse ter-summon ke kolom 1 pilihan",
    await waitFor(`!D.busy&&D.me.monsters[1]?.id==="eclipsedragon"`) &&
    await ev(`D.me.extra.length===0&&D.me.extraSummoned.includes("eclipsedragon")`));
  await ev(`extraTap(); true`); await sleep(400);
  info = await cellInfo();
  ck("sesudah summon Eclipse tampil SUMMONED, tidak hidup lagi",
    /SUMMONED/.test(info.eclipse.label) && !info.extra.includes("eclipsedragon"),
    JSON.stringify(info));

  console.log(`\n${pass} pass, ${fail} fail`);
  process.exitCode = fail ? 1 : 0;
} finally {
  chrome.kill();
  if (server) server.kill();
}
