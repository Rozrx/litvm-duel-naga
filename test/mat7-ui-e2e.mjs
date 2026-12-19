// UI bug Mat 20 Des 2026 di HP/pad/laptop.
// node test/mat7-ui-e2e.mjs
import { spawn } from "child_process";
import fs from "fs";
import path from "path";
let pass = 0, fail = 0;
const ck = (n, c, x = "") => { console.log((c ? "PASS " : "FAIL ") + n + (c ? "" : " " + x)); c ? pass++ : fail++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
let server = null;
try { await fetch("http://localhost:8791/"); }
catch { server = spawn("node", ["test/local-server.mjs"], { cwd: root, stdio: "ignore" }); await sleep(1200); }
const chrome = spawn(process.env.HOME +
  "/.cache/ms-playwright/chromium_headless_shell-1187/chrome-linux/headless_shell",
  ["--remote-debugging-port=9241", "--no-sandbox", "--disable-gpu",
   "--user-data-dir=/tmp/lf-mat7-chrome", "--window-size=390,844", "about:blank"],
  { stdio: "ignore" });
try {
  let targets = null;
  for (let i = 0; i < 30 && !targets; i++) {
    try { targets = await (await fetch("http://127.0.0.1:9241/json")).json(); }
    catch { await sleep(500); }
  }
  if (!targets) throw new Error("chrome CDP tidak naik");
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
    await sleep(350);
  };
  const ev = async (expr) => {
    const r = await cdp("Runtime.evaluate",
      { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails)
      return { err: JSON.stringify(r.result.exceptionDetails).slice(0, 900) };
    return r.result.result.value;
  };
  const shot = async (name) => {
    const s = await cdp("Page.captureScreenshot", { format: "png" });
    const dir = path.join(root, "shots-mat7");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), Buffer.from(s.result.data, "base64"));
  };

  await viewport(390, 844);
  await cdp("Page.navigate", { url: "http://localhost:8791/" });
  await sleep(3000);
  // akun nyata di harness lokal
  let out = await ev(`(async () => {
    const u = "mat7ui" + Math.floor(Math.random() * 1e6);
    const r = await fetch("/api/register", { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: u, password: "testpass123" }) });
    return { status: r.status, u };
  })()`);
  ck("register harness", out.status === 201, JSON.stringify(out));
  await cdp("Page.navigate", { url: "http://localhost:8791/" });
  await sleep(3500);

  // Fenrir repair klien + format angka + teks spasi
  out = await ev(`(() => {
    const a = document.querySelector("#lfauth");
    if (a) { a.classList.remove("on"); a.style.display = "none"; }
    const old = { ...STARTER }; delete old.ritelabyrinth;
    applyServerState({ deck: old, owned: { ...STARTER } });
    const repaired = { fenrir: S.deck.fenrir, rite: S.deck.ritelabyrinth };
    S.gems = 1234567; S.coin = 12345; S.token = 1234.56;
    go("shop"); renderShop(); syncGems();
    const shop = document.querySelector("#scr-shop").innerText;
    return { repaired,
      gem: document.querySelector(".gemnum")?.textContent,
      coin: document.querySelector(".coinnum")?.textContent,
      token: document.querySelector(".tokennum")?.textContent,
      noSpace: /◆\\d/.test(shop) || /C150 Coin/.test(shop),
      priceSpace: shop.includes("C 150 Coin") || shop.includes("150 Coin") };
  })()`);
  ck("deck lama klien: Fenrir+Rite", out.repaired?.fenrir === 1 && out.repaired?.rite === 1, JSON.stringify(out));
  ck("format ribuan en-US + AEGIS 1 desimal",
    out.gem === "1,234,567" && out.coin === "12,345" && out.token === "1,234.6", JSON.stringify(out));
  ck("teks harga berspasi", out.noSpace === false && out.priceSpace, JSON.stringify(out));

  // Processing watchdog nyata
  out = await ev(`(async () => {
    lfBusyReset(); lfBusy(true);
    await new Promise(r => setTimeout(r, 350));
    const shown = document.getElementById("lfbusy")?.style.opacity;
    await new Promise(r => setTimeout(r, 2600));
    const el = document.getElementById("lfbusy");
    return { shown, after: el?.style.opacity, display: el?.style.display };
  })()`);
  ck("Processing tampil lalu hilang <=2,5 dtk",
    out.shown === "1" && out.after === "0" && out.display === "none", JSON.stringify(out));

  // Market cancel nyata dari My Listings tanpa cache listings
  out = await ev(`(async () => {
    const d = await lfEcon("/api/market/list", { cardId: "pegasus" });
    delete MKT.listings[d.listingId];
    MKT_HISTORY = [{ id: d.listingId, card: "pegasus", price: d.price, status: "open" }];
    window.__origHist = loadMarketHistory; window.__origConn = marketConnect;
    loadMarketHistory = async () => MKT_HISTORY;
    marketConnect = async () => true;
    S.marketTab = "mine";
    document.querySelectorAll(".screen").forEach(e => e.classList.remove("on"));
    document.querySelector("#scr-market").classList.add("on");
    await renderMyListings();
    const before = document.querySelector("#mktbody").innerText;
    await marketCancel(d.listingId);
    await new Promise(r => setTimeout(r, 400));
    const after = document.querySelector("#mktbody").innerText;
    loadMarketHistory = window.__origHist; marketConnect = window.__origConn;
    return { before: before.includes("1 live"), afterLive: /\\b1 live\\b/.test(after),
      afterNone: after.includes("No live card listings"), hist: MKT_HISTORY.length };
  })()`);
  ck("Market cancel: 1 live -> 0 tanpa reload",
    out.before && !out.afterLive && out.afterNone && out.hist === 0, JSON.stringify(out));

  // Prediction: harga basi dilabeli + umur bergerak
  out = await ev(`(async () => {
    PRED.live.at = Date.now(); PRED.live.clockOffset = 0;
    PRED.live.markets = [{ id: "btc-test", kind: "price", asset: "BTC",
      question: "Will BTC close higher today?", status: "open",
      closeAt: Date.now() + 3600000, livePrice: 97000.5,
      priceAt: Date.now() - 20000, liveSource: "Coinbase", source: "Coinbase",
      yesPct: 55, noPct: 45, meta: { label: "BTC" },
      pool: { gemsYes: 1000, gemsNo: 900, aegisYes: 10, aegisNo: 9 } }];
    S.predTab = "market";
    document.querySelectorAll(".screen").forEach(e => e.classList.remove("on"));
    document.querySelector("#scr-predict").classList.add("on");
    renderPredict();
    const t1 = document.querySelector("[data-price-at]")?.textContent || "";
    await new Promise(r => setTimeout(r, 1300));
    predPaint();
    const t2 = document.querySelector("[data-price-at]")?.textContent || "";
    const cd = document.querySelector("[data-countdown]")?.textContent || "";
    return { t1, t2, cd };
  })()`);
  ck("Prediction harga basi dilabeli stale + umur bergerak",
    /stale — refreshing/.test(out.t1) && out.t1 !== out.t2, JSON.stringify(out));
  ck("Prediction countdown tampil", /\d/.test(out.cd), JSON.stringify(out));

  // Gameplay HUD giliran di HP/pad/laptop
  for (const [name, w, h] of [["HP", 390, 844], ["pad", 820, 1180], ["laptop", 1366, 768]]) {
    await viewport(w, h);
    out = await ev(`(() => {
      document.querySelectorAll(".screen").forEach(e => e.classList.remove("on"));
      document.querySelector("#scr-duel").classList.add("on");
      let uid = 900;
      D = { myTurn: false, busy: false, over: false, phase: "main", turn: 2, turnSeq: 4,
        attacker: null, pending: null, log: "Opponent turn", logHist: [], field: null,
        firstTurn: false, summonUsed: false, justSet: null, trapFx: null, justSummoned: null,
        endQueued: false, directQueued: false, deckOut: null, story: null,
        me: { lp: 5000, maxLp: 5000, hand: [{ uid: uid++, id: "fenrir" }, { uid: uid++, id: "ritelabyrinth" }],
          deck: Array(20).fill("pegasus"), grave: 0, graveCards: [], graveUnknown: 0,
          extra: [], extraUsed: false, monsters: [null, null, null], st: [null, null, null] },
        ai: { lp: 5000, maxLp: 5000, hand: [], deck: Array(20).fill("pegasus"), grave: 0,
          graveCards: [], graveUnknown: 0, extra: [], extraUsed: false,
          monsters: [null, null, null], st: [null, null, null] },
        foe: { name: "ROOK", title: "CASUAL AI", img: "hades", avatar: null } };
      renderDuel();
      const text = document.querySelector("#scr-duel").innerText;
      return { turn4: text.includes("TURN 4"), turn2: text.includes("TURN 2"),
        overflow: document.documentElement.scrollWidth > innerWidth + 1 };
    })()`);
    await sleep(500);
    await shot("duel-" + name + ".png");
    ck(name + ": label TURN 4 sinkron, tanpa overflow",
      out.turn4 && !out.turn2 && !out.overflow, JSON.stringify(out));
  }
} finally {
  chrome.kill(); if (server) server.kill();
}
console.log("\n" + pass + " pass, " + fail + " fail");
process.exit(fail ? 1 : 0);
