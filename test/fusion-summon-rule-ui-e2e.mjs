// UI syarat Fusion Summon (Bos 19 Des 23:12): 1 UR nama resmi +
// 2 monster tepat Level 4 face-up, picker bahan + batal aman, AI,
// teks Shop/Collection/Deck Builder, HP/pad/laptop nol overflow.
// Jalankan: node test/fusion-summon-rule-ui-e2e.mjs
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
  ["--remote-debugging-port=9228", "--no-sandbox",
   "--window-size=390,844", "about:blank"], { stdio: "ignore" });
try {
  await sleep(1500);
  const targets = await (await fetch("http://localhost:9228/json")).json();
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
  const viewport = (w, h) => cdp("Emulation.setDeviceMetricsOverride",
    { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 });
  await viewport(390, 844);
  await cdp("Page.navigate", { url: "http://localhost:8791/" });
  await sleep(3500);
  const ev = async (expr) => {
    const r = await cdp("Runtime.evaluate",
      { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails)
      return { err: JSON.stringify(r.result.exceptionDetails).slice(0, 600) };
    return r.result.result.value;
  };
  const waitFor = async (expr, ms = 14000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await ev(expr) === true) return true;
      await ev(`document.querySelector(".lf-act-close")?.click(); true`);
      await sleep(200);
    }
    return false;
  };

  await ev(`window.__seedFusion=(meMons,aiMons,owned)=>{
    const a=document.querySelector("#lfauth");
    if(a){a.classList.remove("on");a.style.display="none"}
    document.querySelectorAll(".screen").forEach(e=>e.classList.remove("on"));
    document.querySelector("#scr-duel").classList.add("on");
    S.fusionOwned={}; S.fusionUnlocked=owned||[]; S.nfts=[];
    const mon=x=>!x?null:typeof x==="string"
      ?{id:x,faceup:true,pos:"atk",attacked:false,atkMod:0,posTurn:1,effTurn:-1}
      :{id:x.id,faceup:x.faceup!==false,pos:x.faceup===false?"def":"atk",
        attacked:false,atkMod:0,posTurn:1,effTurn:-1};
    const player=mons=>({lp:5000,maxLp:5000,hand:[],deck:Array(15).fill("pegasus"),
      grave:0,extra:[...(owned||[])],extraOwned:[...(owned||[])],
      extraSummoned:[],extraUsed:false,monsters:mons.map(mon),
      st:[null,null,null]});
    D={myTurn:true,busy:false,over:false,phase:"main",turn:3,turnSeq:5,turnCount:5,
      attacker:null,pending:null,log:"Your move.",logHist:[],field:null,
      firstTurn:false,summonUsed:false,justSet:null,trapFx:null,justSummoned:null,
      endQueued:false,directQueued:false,deckOut:null,story:null,
      aiStage:0,aiStageTurn:5,aiSetsDone:0,aiSummoned:false,aiSafe:true,
      me:player(meMons),ai:player(aiMons),
      foe:{name:"Veyra",title:"TESTNET AI",img:"hades",avatar:null}};
    renderDuel(); true}`);

  /* Kombinasi klien: tepat 1 UR resmi + 2 Lv.4 face-up. */
  const combos = await ev(`(()=>{
    const p=ids=>({monsters:ids.map(x=>!x?null:typeof x==="string"
      ?{id:x,faceup:true}:{id:x.id,faceup:x.faceup!==false})});
    return {
      legal:fusionZones(p(["aurelion","dunefang","pyrewing"]),"eclipsedragon"),
      legalAlt:fusionZones(p(["voidragon","dunefang","pyrewing"]),"eclipsedragon"),
      wrongUr:fusionZones(p(["zeus","dunefang","pyrewing"]),"eclipsedragon"),
      lv3:fusionZones(p(["aurelion","emberwhelp","pyrewing"]),"eclipsedragon"),
      lv5:fusionZones(p(["aurelion","thornwyrm","pyrewing"]),"eclipsedragon"),
      bothUr:fusionZones(p(["aurelion","voidragon","pyrewing"]),"eclipsedragon"),
      facedown:fusionZones(p(["aurelion",{id:"dunefang",faceup:false},"pyrewing"]),"eclipsedragon"),
      kurang:fusionZones(p(["aurelion","dunefang",null]),"eclipsedragon"),
      deckOneNamed:fusionForDeck({aurelion:1,pegasus:2}),
      deckNoLv4:fusionForDeck({aurelion:1,pegasus:1}),
      need:fusionSummonNeed("eclipsedragon"),
      desc:CARDS.eclipsedragon.desc,
    }})()`);
  ck("klien: Aurelion/Vexalith + 2 Lv.4 legal",
    JSON.stringify([...combos.legal].sort()) === "[0,1,2]" &&
    JSON.stringify([...combos.legalAlt].sort()) === "[0,1,2]", JSON.stringify(combos));
  ck("klien: UR salah/Lv.3/Lv.5/dua UR/face-down/kurang semua ditolak",
    !combos.wrongUr && !combos.lv3 && !combos.lv5 && !combos.bothUr &&
    !combos.facedown && !combos.kurang, JSON.stringify(combos));
  ck("AI/Story Extra: cukup 1 UR resmi + 2 Lv.4 di deck, tanpa Lv.4 tidak dibawa",
    combos.deckOneNamed.includes("eclipsedragon") &&
    !combos.deckNoLv4.includes("eclipsedragon"), JSON.stringify(combos));
  ck("teks kebutuhan + deskripsi kartu jujur aturan baru",
    combos.need === "Aurelion or Vexalith + 2 Lv.4 monsters" &&
    /1 Aurelion.*or Vexalith.*\+ 2 Level 4 monsters/.test(combos.desc),
    JSON.stringify(combos));

  /* Picker bahan tampil, batal aman, lalu summon sah ke kolom pilihan. */
  await ev(`__seedFusion(["aurelion","dunefang","pyrewing"],[null,null,null],
    ["eclipsedragon"]); extraTap(); true`);
  await sleep(450);
  await ev(`[...document.querySelectorAll(".xcell")]
    .find(x=>x.textContent.includes("Eclipse Dragon")).click(); true`);
  await sleep(450);
  let picker = await ev(`(()=>{const w=document.querySelector(".matpickwrap");
    return {open:!!w,title:w?.querySelector("h3")?.textContent||"",
      sub:w?.querySelector(".mpsub")?.textContent||"",
      status:w?.querySelector(".mpstatus")?.textContent||"",
      selected:w?.querySelectorAll(".matcand.sel").length||0,
      goDisabled:w?.querySelector(".mpgo")?.disabled,
      overflow:document.documentElement.scrollWidth>innerWidth+1}})()`);
  ck("picker bahan: 3 bahan terpilih, status 1 UR + 2 Lv.4, HP nol overflow",
    picker.open && picker.selected === 3 && picker.goDisabled === false &&
    /Aurelion or Vexalith \+ 2 Lv\.4/.test(picker.sub) &&
    /1 named UR \+ 2 Level 4/.test(picker.status) && !picker.overflow,
    JSON.stringify(picker));
  fs.mkdirSync(path.join(process.env.HOME, "workspace", "fusion-final-shots"),
    { recursive: true });
  const shot = await cdp("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(process.env.HOME, "workspace", "fusion-final-shots",
    "fusion-material-picker-390.png"), Buffer.from(shot.result.data, "base64"));
  await ev(`document.querySelector(".mpcancel").click(); true`);
  await sleep(350);
  ck("batal picker: bahan utuh, Extra Deck utuh, summon belum terpakai",
    await ev(`D.me.monsters.map(m=>m?.id).join()=== "aurelion,dunefang,pyrewing" &&
      D.me.extra.includes("eclipsedragon") && D.me.extraUsed===false &&
      D.me.grave===0`));
  await ev(`extraTap(); true`); await sleep(400);
  await ev(`[...document.querySelectorAll(".xcell")]
    .find(x=>x.textContent.includes("Eclipse Dragon")).click(); true`);
  await sleep(400);
  await ev(`document.querySelector(".mpgo").click(); true`); await sleep(400);
  await ev(`document.querySelector('[data-zone="me-2"]').click(); true`);
  ck("summon sah: Eclipse kolom 2, 3 bahan ke Grave, tidak menyerang",
    await waitFor(`!D.busy&&D.me.monsters[2]?.id==="eclipsedragon"`) &&
    await ev(`D.me.grave===3&&D.me.extraUsed===true&&
      D.me.monsters[2].attacked===true&&!D.me.extra.includes("eclipsedragon")`));

  /* AI lokal Fusion dengan aturan baru. */
  await ev(`__seedFusion([null,null,null],["zeus","artemis","amaterasu"],
    ["allfather"]); D.me.extra=[];D.me.extraOwned=[];
    D.myTurn=false;D.aiStage=11;D.aiStageTurn=D.turnSeq;renderDuel();
    aiTurnInner(); true`);
  ck("AI: Allfather di-Fusion dari Zeus + 2 Lv.4",
    await waitFor(`D.ai.monsters.some(m=>m?.id==="allfather")`, 16000));

  /* Teks Shop/Collection/Deck Builder + overflow tiga ukuran. */
  for (const [w, h, name] of [[390, 844, "HP"], [820, 1180, "pad"],
      [1366, 768, "laptop"]]) {
    await viewport(w, h);
    const texts = await ev(`(()=>{
      S.fusionOwned={};S.fusionUnlocked=[];S.nfts=[];
      S.owned={...STARTER};S.deck={...STARTER};S.shopTab="shop";
      go("shop",true);renderShop();
      const shop=document.body.innerText;
      go("collection",true);S.filter="all";S.colTab="coin";renderCollection();
      const col=document.body.innerText;
      go("deck",true);renderDeck();
      const deck=document.body.innerText;
      return {shop:/Summon: Aurelion or Vexalith \\+ 2 Lv\\.4 monsters/.test(shop),
        shopNft:/Burn 2 material UR NFTs/.test(shop),
        col:/Fusion Summon materials face-up/.test(col)&&
          /2 Level 4 monsters/.test(col),
        deck:/1 named UR material \\+ 2 Level 4 monsters/.test(deck),
        overflow:document.documentElement.scrollWidth>innerWidth+1}})()`);
    ck(`teks ${name}: Shop/Collection/Deck aturan baru, NFT burn tetap, nol overflow`,
      texts.shop && texts.shopNft && texts.col && texts.deck && !texts.overflow,
      JSON.stringify(texts));
  }

  console.log(`\n${pass} pass, ${fail} fail`);
  process.exitCode = fail ? 1 : 0;
} finally {
  chrome.kill();
  if (server) server.kill();
}
