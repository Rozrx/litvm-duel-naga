// UI 8 kartu inti: frame sama, Collection/Shop/Deck, hologram baru.
// node test/core8-ui-e2e.mjs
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
  ["--remote-debugging-port=9237", "--no-sandbox", "--disable-gpu",
   "--user-data-dir=/tmp/lf-core8-chrome", "--window-size=390,844", "about:blank"],
  { stdio: "inherit" });
try {
  let targets = null;
  for (let i = 0; i < 30 && !targets; i++) {
    try { targets = await (await fetch("http://127.0.0.1:9237/json")).json(); }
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
    const dir = path.join(root, "shots-core8");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), Buffer.from(s.result.data, "base64"));
  };
  await viewport(390, 844);
  await cdp("Page.navigate", { url: "http://localhost:8791/" });
  await sleep(3500);

  const core = ["veilfallenstar","callancestors","sealedtome","moonlitshackles",
    "gravelanternwisp","mirrorbackgolem","piercingwarhorn","twinemberservants"];
  let out = await ev(`(() => {
    const core = ${JSON.stringify(core)};
    const frame = (id) => {
      const d = document.createElement("div"); d.innerHTML = cardHTML(id);
      const c = d.firstElementChild;
      return { cls: c.className, corners: c.querySelectorAll(".cnr").length,
        name: !!c.querySelector(".cname"), art: !!c.querySelector(".cart img"),
        box: !!c.querySelector(".cbox"), serial: c.querySelector(".cserial")?.textContent || "" };
    };
    return { base: BASE_CARD_IDS.length, tokenInBase: BASE_CARD_IDS.includes("embertoken"),
      perPack: ["myth","gods","dragon","mecha"].map(p =>
        BASE_CARD_IDS.filter(id => CARDS[id].pack === p).length),
      frames: core.map(frame), limits: core.map(id => deckLimit(id)),
      veil: cardHTML("veilfallenstar").includes("HAND TRAP"),
      equip: cardHTML("piercingwarhorn").includes("EQUIP SPELL") };
  })()`);
  ck("88 kartu biasa, 22 per seri, Token bukan kartu koleksi",
    out.base === 88 && !out.tokenInBase && out.perPack.every((n) => n === 22), JSON.stringify(out));
  ck("frame sama existing: .card + 4 corner + name/art/box/serial",
    out.frames.every((f) => f.cls.startsWith("card ") && f.corners === 4 && f.name && f.art && f.box && f.serial),
    JSON.stringify(out.frames));
  ck("limit 2/3 sesuai kartu", JSON.stringify(out.limits) === "[2,2,3,2,3,2,3,2]", JSON.stringify(out.limits));
  ck("label HAND TRAP + EQUIP SPELL di frame lama", out.veil && out.equip);

  out = await ev(`(() => {
    const a = document.querySelector("#lfauth");
    if (a) { a.classList.remove("on"); a.style.display = "none"; }
    for (const id of ${JSON.stringify(core)}) S.owned[id] = 3;
    S.deck = { veilfallenstar: 2, callancestors: 2, sealedtome: 3, moonlitshackles: 2,
      gravelanternwisp: 3, mirrorbackgolem: 2, piercingwarhorn: 3, twinemberservants: 2,
      pegasus: 3, harpy: 3, griffin: 3, amaterasu: 3 };
    S.filter = "all"; S.colTab = "coin"; S.deckFilter = "all";
    go("collection"); renderCollection();
    const colText = document.querySelector("#scr-collection").textContent;
    go("shop"); renderShop();
    const shopText = document.querySelector("#scr-shop").innerText;
    go("deck"); renderDeck();
    const deckText = document.querySelector("#scr-deck").textContent;
    return { col: ${JSON.stringify(core)}.map(id => colText.includes(CARDS[id].name)),
      shop22: shopText.includes("22 CARDS + 1 FUSION") && shopText.includes("/23 COLLECTED"),
      deckTotal: deckTotal(), deckHasCore: deckText.includes("Veil of the Fallen Star") };
  })()`);
  await sleep(700); await shot("deck-390.png");
  ck("Collection menampilkan 8 kartu", out.col?.every(Boolean), JSON.stringify(out));
  ck("Shop 22+1 /23", out.shop22 === true, JSON.stringify(out));
  ck("Deck Builder total + kartu inti tampil", out.deckTotal === 31 && out.deckHasCore, JSON.stringify(out));

  out = await ev(`(() => {
    const before = JSON.stringify(S.deck);
    return { before };
  })()`);
  // AUTO BUILD tidak boleh melanggar limit
  out = await ev(`(async () => {
    S.deck = {};
    await autoBuildDeck();
    const over = Object.entries(S.deck).filter(([id, n]) => n > deckLimit(id));
    return { total: deckTotal(), over, token: S.deck.embertoken || 0 };
  })()`);
  ck("AUTO BUILD dalam limit, tanpa Token", out.total >= 20 && out.over.length === 0 && !out.token,
    JSON.stringify(out));

  // Duel: hologram Wisp/Mirrorback/Token + Equip badge
  await ev(`(() => {
    document.querySelectorAll(".screen").forEach(e => e.classList.remove("on"));
    document.querySelector("#scr-duel").classList.add("on");
    let uid = 700;
    const mon = (id, extra = {}) => ({ id, faceup: true, pos: "atk", attacked: false,
      atkMod: 0, posTurn: 1, effTurn: -1, ...extra });
    D = { myTurn: true, busy: false, over: false, phase: "main", turn: 3, turnSeq: 5,
      attacker: null, pending: null, log: "Core cards", logHist: [], field: null,
      firstTurn: false, summonUsed: true, justSet: null, trapFx: null, justSummoned: null,
      endQueued: false, directQueued: false, deckOut: null, story: null,
      me: { lp: 5000, maxLp: 5000, hand: ["veilfallenstar","callancestors","sealedtome"].map(id => ({ uid: uid++, id })),
        deck: Array(20).fill("pegasus"), grave: 1, graveCards: ["hydra"], graveUnknown: 0,
        extra: [], extraUsed: false,
        monsters: [mon("gravelanternwisp"), mon("mirrorbackgolem"), mon("embertoken", { token: true })],
        st: [{ id: "piercingwarhorn", equip: true, equipZone: 1, setTurn: 5 }, null, null] },
      ai: { lp: 5000, maxLp: 5000, hand: [], deck: Array(20).fill("pegasus"), grave: 0,
        graveCards: [], graveUnknown: 0, extra: [], extraUsed: false,
        monsters: [null, mon("zeus", { negatedTurn: 5 }), null], st: [null, null, null] },
      foe: { name: "ROOK", title: "TESTNET AI", img: "hades", avatar: null } };
    renderDuel(); return true;
  })()`);
  await sleep(900); await shot("duel-390.png");
  out = await ev(`(() => ({
    holos: [...document.querySelectorAll(".holo img")].map(i => i.getAttribute("src")),
    text: document.querySelector("#scr-duel").innerText,
    overflow: document.documentElement.scrollWidth > innerWidth + 1
  }))()`);
  ck("hologram Wisp/Mirrorback/Token termuat",
    ["gravelanternwisp","mirrorbackgolem","embertoken"].every((id) =>
      out.holos.some((s) => s && s.includes(id))), JSON.stringify(out.holos));
  ck("badge Equip +400 PIERCE tampil", out.text.includes("+400") && out.text.includes("PIERCE"));
  ck("badge EFFECTS NEGATED tampil", out.text.includes("EFFECTS NEGATED"));
  ck("HP 390 tanpa overflow horizontal", !out.overflow);

  await viewport(820, 1180); await sleep(600); await shot("duel-pad.png");
  out = await ev(`({ overflow: document.documentElement.scrollWidth > innerWidth + 1 })`);
  ck("pad tanpa overflow horizontal", !out.overflow, JSON.stringify(out));
  await viewport(1366, 768); await sleep(600); await shot("duel-laptop.png");
  out = await ev(`({ overflow: document.documentElement.scrollWidth > innerWidth + 1 })`);
  ck("laptop tanpa overflow horizontal", !out.overflow, JSON.stringify(out));

  // Collection grid screenshot HP
  await viewport(390, 844);
  await ev(`S.filter="all"; S.colTab="coin"; go("collection"); renderCollection(); true`);
  await sleep(800); await shot("collection-390.png");
} finally {
  chrome.kill(); if (server) server.kill();
}
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
