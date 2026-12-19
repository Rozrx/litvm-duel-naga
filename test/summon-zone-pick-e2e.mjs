// Pilihan kolom Monster Zone (Bos 19 Des 22:44): pilih kartu di
// tangan -> tekan Summon -> pilih kolom di meja. Cancel aman, zona
// terisi ditolak, Tribute/Ritual/Fusion/Set ikut memilih kolom.
// Jalankan: node test/summon-zone-pick-e2e.mjs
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
  ["--remote-debugging-port=9226", "--no-sandbox",
   "--window-size=390,844", "about:blank"], { stdio: "ignore" });
try {
  await sleep(1500);
  const targets = await (await fetch("http://localhost:9226/json")).json();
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
      return { err: JSON.stringify(r.result.exceptionDetails).slice(0, 500) };
    return r.result.result.value;
  };
  const waitFor = async (expr, ms = 8000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await ev(expr) === true) return true;
      /* popup aktivasi Spell/Trap tombol Close: tutup bila muncul */
      await ev(`document.querySelector(".lf-act-close")?.click(); true`);
      await sleep(200);
    }
    return false;
  };

  await ev(`window.__seed=(handIds,monsters,extra)=>{
    const _a=document.querySelector("#lfauth");
    if(_a){_a.classList.remove("on");_a.style.display="none"}
    document.querySelectorAll(".screen").forEach(e=>e.classList.remove("on"));
    document.querySelector("#scr-duel").classList.add("on");
    S.fusionOwned={};S.fusionUnlocked=["typhon","allfather","eclipsedragon","omegaforge"];S.nfts=[];
    let uid=500;
    const mon=id=>id?{id,faceup:true,pos:"atk",attacked:false,atkMod:0,posTurn:1,effTurn:-1}:null;
    D={myTurn:true,busy:false,over:false,phase:"main",turn:3,turnSeq:5,turnCount:5,
      attacker:null,pending:null,log:"Your move.",logHist:[],field:null,
      firstTurn:false,summonUsed:false,justSet:null,trapFx:null,justSummoned:null,
      endQueued:false,directQueued:false,deckOut:null,story:null,
      me:{lp:5000,maxLp:5000,hand:handIds.map(id=>({uid:uid++,id})),
        deck:Array(15).fill("pegasus"),grave:0,extra:extra||["typhon","allfather","eclipsedragon","omegaforge"],
        extraUsed:false,monsters:monsters.map(mon),st:[null,null,null]},
      ai:{lp:5000,maxLp:5000,hand:[],deck:Array(15).fill("pegasus"),grave:0,
        extra:[],extraUsed:false,monsters:[mon("hydra"),null,null],st:[null,null,null]},
      foe:{name:"Veyra",title:"TESTNET AI",img:"hades",avatar:null}};
    renderDuel(); true}`);
  const clickBtn = (re) => ev(`(()=>{const b=[...document.querySelectorAll("button")]
    .find(x=>/${re}/.test(x.textContent)); if(b){b.click();return true} return false})()`);
  const zoneInfo = () => ev(`(()=>({
    picks:[...document.querySelectorAll(".zone.zonepick")].map(e=>e.dataset.zone),
    hint:document.querySelector(".hintline")?.textContent||"",
    cancel:[...document.querySelectorAll("button")].some(b=>/CANCEL SUMMON/.test(b.textContent)),
    monsters:D.me.monsters.map(m=>m?m.id+(m.faceup?"":"-down"):null),
    hand:D.me.hand.map(h=>h.id), summonUsed:D.summonUsed, busy:D.busy,
    grave:D.me.grave, extraUsed:D.me.extraUsed}))()`);

  /* 1. Alur Bos: kartu tangan -> Summon -> kolom menyala -> ketuk kolom 2 */
  await ev(`__seed(["harpy"],[null,null,null]); handTap(0); true`);
  await sleep(300);
  ck("alur: tombol SUMMON ada di detail kartu tangan", await clickBtn("SUMMON · ATK"));
  await sleep(400);
  let info = await zoneInfo();
  ck("alur: 3 kolom menyala + hint + CANCEL SUMMON, belum ter-summon",
    info.picks.length === 3 && /glowing zone/.test(info.hint) &&
    info.cancel && info.monsters.every((m) => !m) && info.hand.length === 1,
    JSON.stringify(info));
  await ev(`const _a=document.querySelector("#lfauth");
    if(_a){_a.classList.remove("on");_a.style.display="none"} true`);
  await sleep(300);
  fs.mkdirSync(path.join(process.env.HOME, "workspace", "fusion-final-shots"),
    { recursive: true });
  const shot = await cdp("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(process.env.HOME, "workspace", "fusion-final-shots",
    "summon-zone-pick-390.png"), Buffer.from(shot.result.data, "base64"));
  await ev(`document.querySelector('[data-zone="me-2"]').click(); true`);
  ck("alur: Harpy masuk kolom 2 pilihan, bukan kolom pertama",
    await waitFor(`!D.busy&&D.me.monsters[2]?.id==="harpy"`) &&
    (await zoneInfo()).monsters[0] === null);

  /* 2. Cancel aman: kartu utuh, summon belum terpakai, bisa summon lagi */
  await ev(`__seed(["harpy"],[null,null,null]); handTap(0); true`);
  await sleep(300); await clickBtn("SUMMON · ATK"); await sleep(400);
  await clickBtn("CANCEL SUMMON"); await sleep(300);
  info = await zoneInfo();
  ck("cancel: kartu tetap di tangan, summon belum terpakai, glow hilang",
    info.hand.length === 1 && info.summonUsed === false &&
    info.picks.length === 0 && info.monsters.every((m) => !m),
    JSON.stringify(info));
  await ev(`handTap(0); true`); await sleep(300);
  await clickBtn("SUMMON · ATK"); await sleep(400);
  await ev(`document.querySelector('[data-zone="me-0"]').click(); true`);
  ck("cancel: sesudah batal tetap bisa summon ke kolom 0",
    await waitFor(`!D.busy&&D.me.monsters[0]?.id==="harpy"`));

  /* 3. Zona terisi tidak menyala dan ketukannya ditolak */
  await ev(`__seed(["harpy"],[null,"pegasus",null]); handTap(0); true`);
  await sleep(300); await clickBtn("SUMMON · ATK"); await sleep(400);
  info = await zoneInfo();
  ck("terisi: hanya kolom kosong 0+2 yang menyala",
    JSON.stringify(info.picks) === JSON.stringify(["me-0", "me-2"]),
    JSON.stringify(info.picks));
  await ev(`document.querySelector('[data-zone="me-1"]').click(); true`);
  await sleep(300);
  info = await zoneInfo();
  ck("terisi: ketuk kolom terisi ditolak, masih memilih, belum summon",
    info.picks.length === 2 && info.hand.length === 1 &&
    info.monsters[1] === "pegasus", JSON.stringify(info));
  await ev(`document.querySelector('[data-zone="me-2"]').click(); true`);
  ck("terisi: lalu kolom 2 diterima",
    await waitFor(`!D.busy&&D.me.monsters[2]?.id==="harpy"`));

  /* 4. Set face-down juga pilih kolom */
  await ev(`__seed(["harpy"],[null,null,null]); handTap(0); true`);
  await sleep(300); await clickBtn("SET · DEF"); await sleep(400);
  await ev(`document.querySelector('[data-zone="me-1"]').click(); true`);
  ck("set: face-down di kolom 1 pilihan",
    await waitFor(`!D.busy&&D.me.monsters[1]?.id==="harpy"&&!D.me.monsters[1].faceup`));

  /* 5. Tribute: pilih bahan dulu, lalu kolom (boleh bekas Tribute) */
  await ev(`__seed(["cerberus"],["harpy",null,"pegasus"]); handTap(0); true`);
  await sleep(300); await clickBtn("TRIBUTE SUMMON · ATK"); await sleep(400);
  ck("tribute: picker bahan tampil", await ev(
    `!!document.querySelector(".matpick")`));
  await ev(`document.querySelector(".matpick .mpgo").click(); true`);
  await sleep(400);
  info = await zoneInfo();
  ck("tribute: sesudah bahan, kolom 0+1+2 menyala (bekas bahan legal)",
    info.picks.length === 3, JSON.stringify(info.picks));
  await ev(`document.querySelector('[data-zone="me-2"]').click(); true`);
  ck("tribute: Cerberus masuk kolom 2 bekas Tribute",
    await waitFor(`!D.busy&&D.me.monsters[2]?.id==="cerberus"`) &&
    (await zoneInfo()).grave === 2);

  /* 5b. Tribute Lv.6 = 1 tumbal: tombol muncul, tumbal bisa diganti,
     kolom bekas tumbal bisa dipilih (Bos belum pernah berhasil) */
  await ev(`__seed(["minotaur"],["harpy","pegasus",null]); handTap(0); true`);
  await sleep(300);
  ck("tribute Lv6: tombol TRIBUTE SUMMON muncul di detail kartu",
    await clickBtn("TRIBUTE SUMMON · ATK"));
  await sleep(400);
  const tribInfo = await ev(`(()=>{const p=document.querySelector(".matpick");
    return {open:!!p,title:p?.querySelector("h3")?.textContent||"",
      cands:p?[...p.querySelectorAll(".matcand")].map(b=>b.textContent):[],
      sel:p?[...p.querySelectorAll(".matcand.sel")].map(b=>b.dataset.key):[]}})()`);
  ck("tribute Lv6: picker 1 tumbal, 2 kandidat, preselect terlemah",
    tribInfo.open && /Choose Tribute$/.test(tribInfo.title) &&
    tribInfo.cands.length === 2 && tribInfo.sel.length === 1,
    JSON.stringify(tribInfo));
  /* ganti tumbal ke Pegasus (kolom 1), bukan preselect Harpy */
  await ev(`document.querySelector('.matcand[data-key="field:1"]').click(); true`);
  await sleep(200);
  await ev(`document.querySelector(".matpick .mpgo").click(); true`);
  await sleep(400);
  info = await zoneInfo();
  ck("tribute Lv6: kolom menyala = bekas tumbal 1 + kosong 2",
    JSON.stringify(info.picks) === JSON.stringify(["me-1", "me-2"]),
    JSON.stringify(info.picks));
  await ev(`document.querySelector('[data-zone="me-1"]').click(); true`);
  ck("tribute Lv6: Minotaur masuk kolom 1, Harpy tetap, grave 1",
    await waitFor(`!D.busy&&D.me.monsters[1]?.id==="minotaur"`) &&
    (await zoneInfo()).monsters[0] === "harpy" &&
    (await zoneInfo()).grave === 1);

  /* 5c. Tribute Lv.5 = 1 tumbal, kolom kosong lain */
  await ev(`__seed(["sphinx"],["harpy",null,null]); handTap(0); true`);
  await sleep(300); await clickBtn("TRIBUTE SUMMON · ATK"); await sleep(400);
  await ev(`document.querySelector(".matpick .mpgo").click(); true`);
  await sleep(400);
  await ev(`document.querySelector('[data-zone="me-2"]').click(); true`);
  ck("tribute Lv5: Sphinx masuk kolom 2 kosong pilihan, grave 1",
    await waitFor(`!D.busy&&D.me.monsters[2]?.id==="sphinx"`, 12000) &&
    (await zoneInfo()).grave === 1);

  /* 6. Ritual: bahan -> kolom pilihan */
  await ev(`__seed(["ritelabyrinth","fenrir","hydra"],["pegasus",null,null]);
    handTap(0); true`);
  await sleep(300); await clickBtn("RITUAL SUMMON"); await sleep(400);
  await ev(`document.querySelector(".matpick .mpgo").click(); true`);
  await sleep(400);
  info = await zoneInfo();
  ck("ritual: kolom kosong 1+2 menyala", info.picks.length === 2,
    JSON.stringify(info.picks));
  await ev(`document.querySelector('[data-zone="me-2"]').click(); true`);
  ck("ritual: Fenrir masuk kolom 2 pilihan",
    await waitFor(`!D.busy&&D.me.monsters[2]?.id==="fenrir"`, 12000));

  /* 7. Fusion: Extra Deck -> kolom pilihan */
  await ev(`__seed([],["hydra","pegasus","griffin"]); extraTap(); true`);
  await sleep(400);
  await ev(`document.querySelector(".xcell.ready").click(); true`);
  await sleep(400);
  await ev(`document.querySelector(".mpgo").click(); true`);
  await sleep(400);
  info = await zoneInfo();
  ck("fusion: kolom 0+1+2 menyala (bekas bahan legal)",
    info.picks.length === 3, JSON.stringify(info.picks));
  await ev(`document.querySelector('[data-zone="me-1"]').click(); true`);
  ck("fusion: Typhon masuk kolom 1 bekas bahan pilihan",
    await waitFor(`!D.busy&&D.me.monsters[1]?.id==="typhon"`, 12000));

  /* 8. Pad + laptop: kolom menyala muat layar, tidak overflow */
  for (const [w, h, name] of [[768, 1024, "pad"], [1366, 768, "laptop"]]) {
    await viewport(w, h);
    await ev(`__seed(["harpy"],[null,"pegasus",null]); handTap(0); true`);
    await sleep(300); await clickBtn("SUMMON · ATK"); await sleep(400);
    const info2 = await ev(`(()=>{const zs=[...document.querySelectorAll(".zone.zonepick")];
      return {n:zs.length,
        inView:zs.every(e=>{const r=e.getBoundingClientRect();
          return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight}),
        overflow:document.documentElement.scrollWidth>innerWidth+1}})()`);
    ck(`layout ${name}: 2 kolom menyala muat, nol overflow`,
      info2.n === 2 && info2.inView && !info2.overflow, JSON.stringify(info2));
    await clickBtn("CANCEL SUMMON"); await sleep(250);
  }

  console.log(`\n${pass} pass, ${fail} fail`);
  process.exitCode = fail ? 1 : 0;
} finally {
  chrome.kill();
  if (server) server.kill();
}
