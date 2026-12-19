// E2E bug Mat/Sam/Gig 18 Des: server API (local harness) + UI via CDP.
// Jalankan: node test/mat-sam-gig-e2e.mjs
import { spawn } from "child_process";
import fs from "fs";

const BASE = "http://localhost:8791";
let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log("PASS", name); }
  else { fail++; console.log("FAIL", name, extra); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn("node", ["test/local-server.mjs"], { stdio: "ignore" });
await sleep(1200);

let cookie = "";
async function api(path, body, method = "POST") {
  const r = await fetch(BASE + path, {
    method,
    headers: { "content-type": "application/json", cookie },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setc = r.headers.get("set-cookie");
  if (setc) cookie = setc.split(";")[0];
  return { status: r.status, d: await r.json().catch(() => ({})) };
}

try {
  const user = "uji" + Math.floor(Math.random() * 1e8);
  const reg = await api("/api/register", { username: user, password: "rahasia123" });
  ok("register", reg.status === 201 || reg.d.username === user, JSON.stringify(reg.d).slice(0, 200));
  const me = await api("/api/me", null, "GET");
  const st = me.d.state || {};
  ok("welcome coin 50 satu sumber", st.coin === 50, "coin=" + st.coin);
  ok("welcome gems 1000", st.gems === 1000, "gems=" + st.gems);
  const ownedTotal = Object.values(st.owned || {}).reduce((a, b) => a + b, 0);
  ok("starter 24 kartu", ownedTotal === 24, "owned=" + ownedTotal);
  ok("starter pegasus x2 (Lv4)", (st.owned || {}).pegasus === 2);
  const deckTotal = Object.values(st.deck || {}).reduce((a, b) => a + b, 0);
  ok("starter deck 24", deckTotal === 24, "deck=" + deckTotal);

  // pack beli + history ledger
  const pack = await api("/api/econ/pack", { pack: "myth", n: 1, premium: false });
  ok("buy single pack 17 Coin", pack.d.ok && pack.d.cards.length === 3, JSON.stringify(pack.d).slice(0, 160));
  const ex = await api("/api/econ/exchange", { kind: "gems" });
  ok("exchange gems->coin", ex.d.ok === true);
  const buyA = await api("/api/econ/exchange", { kind: "buy-aegis" });
  ok("buy aegis 50 Coin", buyA.d.ok === true, JSON.stringify(buyA.d).slice(0, 160));
  const me2 = await api("/api/me", null, "GET");
  const kinds = (me2.d.state.history || []).map((h) => h.kind || "pack");
  ok("history ada pack+exchange+buy_aegis",
    kinds.includes("pack") && kinds.includes("exchange") && kinds.includes("buy_aegis"),
    kinds.join(","));

  // misi spell server
  const mp = await api("/api/econ/mission-progress", { id: "spell", n: 3 });
  ok("Spellweaver server prog 3", mp.d.missions && mp.d.missions.prog.spell === 3,
    JSON.stringify(mp.d).slice(0, 160));
  const claim = await api("/api/econ/mission-claim", { id: "spell" });
  ok("claim misi ok", claim.d.ok !== false, JSON.stringify(claim.d).slice(0, 160));

  // pred settle dua kali: won konsisten (Sam LOST padahal WON)
  const bet = await api("/api/econ/pred-bet",
    { kind: "duel", a: 0, b: 1, side: "a", stake: 50, currency: "gems" });
  ok("pred bet", !!bet.d.betId, JSON.stringify(bet.d).slice(0, 160));
  await sleep(16000); // settleAfter duel = +15 dtk
  const s1 = await api("/api/econ/pred-settle", { betId: bet.d.betId });
  const s2 = await api("/api/econ/pred-settle", { betId: bet.d.betId });
  ok("settle pertama ada won", typeof s1.d.won === "boolean", JSON.stringify(s1.d).slice(0, 160));
  ok("settle kedua won sama + payout", s2.d.won === s1.d.won && !!s2.d.payout,
    JSON.stringify(s2.d).slice(0, 200));
  const me3 = await api("/api/me", null, "GET");
  const hist = (me3.d.state.predHist || []).filter((h) => h.betId === bet.d.betId);
  ok("activity pred tidak ganda", hist.length <= 1, "n=" + hist.length);

  // market history endpoint
  const mh = await api("/api/market/history", null, "GET");
  ok("market/history endpoint", Array.isArray(mh.d.history));
  const list = await api("/api/market/list", { cardId: "harpy" });
  ok("list kartu", !!list.d.listingId, JSON.stringify(list.d).slice(0, 160));
  const mh2 = await api("/api/market/history", null, "GET");
  ok("my listings tampil open",
    (mh2.d.history || []).some((h) => h.id === list.d.listingId && h.status === "open"));

  // ---------- UI via CDP ----------
  const chrome = spawn(process.env.HOME +
    "/.cache/ms-playwright/chromium_headless_shell-1187/chrome-linux/headless_shell",
    ["--remote-debugging-port=9223", "--no-sandbox", "--window-size=390,844",
     "about:blank"], { stdio: "ignore" });
  await sleep(1500);
  const targets = await (await fetch("http://localhost:9223/json")).json();
  const ws = new WebSocket(targets[0].webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener("open", r, { once: true }));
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
  await cdp("Page.navigate", { url: BASE + "/" });
  await sleep(3500);
  const ev = async (expr) => {
    const r = await cdp("Runtime.evaluate",
      { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails)
      return { err: JSON.stringify(r.result.exceptionDetails).slice(0, 300) };
    return r.result.result.value;
  };

  ok("UI: starter Lv1-4 >=10",
    await ev(`Object.entries(STARTER).reduce((a,[id,n])=>a+(CARDS[id].kind==="monster"&&CARDS[id].lv<=4?n:0),0)`) >= 10);
  ok("UI: go shop reset tab utama",
    await ev(`S.shopTab="nft";go("shop");S.shopTab`) === "shop");
  ok("UI: go collection reset Coin Cards",
    await ev(`S.colTab="nft";go("collection");S.colTab`) === "coin");
  ok("UI: go market reset Buy",
    await ev(`S.marketTab="nft";go("market");S.marketTab`) === "buy");
  ok("UI: go profile reset Overview",
    await ev(`S.profTab="settings";go("profile");S.profTab`) === "overview");
  ok("UI: go predict reset Live Markets",
    await ev(`S.predTab="duel";go("predict");S.predTab`) === "market");
  ok("UI: deep-link NFT shop tetap",
    await ev(`openNftShop();S.shopTab`) === "nft");
  ok("UI: toast basi dibersihkan go()",
    await ev(`toast("basi",8000);go("home");document.querySelector("#toast").classList.contains("on")`) === false);
  ok("UI: lfConfirm modal muncul (bukan confirm native)",
    await ev(`window.__p=lfConfirm("tes?");document.querySelector("#lfconfirm").classList.contains("on")`) === true);
  await ev(`document.querySelector("#lfconfirm-no").click()`);
  ok("UI: buyPack Coin kurang -> toast jelas, tanpa modal",
    await ev(`S.coin=0;buyPack("myth",1).then(()=>document.querySelector("#toast").textContent)`)
      .then((t) => /Not enough Coin/.test(t || "")));
  ok("UI: auto-build tanpa Oracle bila tak ada pasangan Ritual",
    await ev(`S.owned={pegasus:3,harpy:3,amaterasu:3,pyrewing:3,emberwhelp:3,pyrejet:3,emberbot:3,oracledelphi:3,ambrosia:3,mirrormedusa:3};
      autoBuildDeck();JSON.stringify(S.deck)`)
      .then((t) => t && !/oracledelphi/.test(t)));
  ok("UI: label TRAP ACTIVATED + popup Close tanpa timer",
    await ev(`window.__actP=spellCastFx("mirrormedusa");
      new Promise(r=>setTimeout(r,1400)).then(()=>
        document.querySelector("#spellfx").classList.contains("on")+"|"+
        document.querySelector("#spellstage").textContent)`)
      .then((t) => /^true\|/.test(t || "") &&
        /TRAP ACTIVATED/.test(t || "") && /Close/.test(t || "")));
  ok("UI: popup aktivasi bisa diketuk (pointer-events auto)",
    await ev(`getComputedStyle(document.querySelector("#spellfx")).pointerEvents`) === "auto");
  await ev(`document.querySelector(".lf-act-close").click();
    window.__actP.then(()=>true)`);
  await sleep(450);
  ok("UI: sesudah Close overlay pointer-events none lagi",
    await ev(`getComputedStyle(document.querySelector("#spellfx")).pointerEvents`) === "none");
  ok("UI: predOpenCount hitung live+duel",
    await ev(`PRED.live.markets=[{myPosition:{status:"open"}}];PRED.duelBet={};predOpenCount()`) >= 2);
  ok("UI: history label ledger",
    await ev(`S.shopTab="history";S.history=[{kind:"exchange",label:"Exchange 100 Gems",price:"100 Gems",at:Date.now()}];renderShop();document.querySelector("#shopwrap").textContent`)
      .then((t) => /account ledger/.test(t || "") && /Exchange 100 Gems/.test(t || "")));
  ok("UI: misi label +Coin",
    await ev(`renderMissions();document.querySelector("#missionwrap").textContent`)
      .then((t) => /Gems \+ 10 Coin/.test(t || "")));
  ok("UI: ranking hadiah season tampil",
    await ev(`renderRank();document.querySelector("#rankwrap").textContent`)
      .then((t) => /Season 1 Rewards/.test(t || "")));
  ok("UI: Get Gems menuju Missions",
    await ev(`getGems();document.querySelector("#toast").textContent`)
      .then((t) => /Gems are free/.test(t || "")));
  ok("UI: direct attack ditawarkan field kosong",
    await ev(`D={myTurn:true,busy:false,over:false,phase:"battle",turn:3,attacker:null,pending:null,log:"",
      me:{lp:4000,hand:[],deck:[],grave:0,monsters:[{id:"pegasus",faceup:true,pos:"atk",attacked:false,atkMod:0},null,null],st:[null,null,null]},
      ai:{lp:4000,hand:[],deck:[],grave:0,monsters:[null,null,null],st:[null,null,null]},
      foe:{name:"Veyra",title:"AI",avatar:""}};
      renderDuel();document.querySelector("#scr-duel").textContent`)
      .then((t) => /DIRECT ATTACK/.test(t || "")));
  ok("UI: overlay DEFEAT tanpa tombol OPPONENT TURN",
    await ev(`D.over=true;D.myTurn=false;renderDuel();document.querySelector("#scr-duel").textContent`)
      .then((t) => !/OPPONENT TURN/.test(t || "")));
  ok("UI: Ambrosia +700 ATK di teks kartu",
    await ev(`CARDS.ambrosia.desc + "|" + CARDS.nectargods.desc`)
      .then((t) => /700 ATK/.test(t || "") && /700 LP/.test(t || "")));

  // screenshot Shop + Prediction + Market mine
  fs.mkdirSync("shots-mat-sam-gig", { recursive: true });
  await ev(`fetch("/api/register",{method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({username:"shot"+Math.floor(Math.random()*1e8),password:"rahasia123"})})
    .then(r=>r.text())`);
  await cdp("Page.navigate", { url: BASE + "/" });
  await sleep(3500);
  for (const [name, expr] of [
    ["shop", `go("shop")`],
    ["predict", `go("predict")`],
    ["market-mine", `S.marketTab="mine";go("market",true)`],
    ["rank", `go("rank")`],
  ]) {
    await ev(expr); await sleep(900);
    const shot = await cdp("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(`shots-mat-sam-gig/${name}-390.png`,
      Buffer.from(shot.result.data, "base64"));
  }
  ws.close(); chrome.kill();
} finally {
  server.kill();
}
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
