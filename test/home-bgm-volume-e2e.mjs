// Slider volume BGM Home (Bos 19 Des 23:00): default 45%, geser
// langsung terdengar, tersimpan di akun server, duel tetap 0.25.
// Jalankan: node test/home-bgm-volume-e2e.mjs
import { spawn } from "child_process";
import fs from "fs";
import path from "path";

let pass = 0, fail = 0;
const ck = (name, cond, extra = "") => {
  if (cond) { pass++; console.log("PASS", name); }
  else { fail++; console.log("FAIL", name, extra); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b) => Math.abs(Number(a) - b) < 0.011;

let server = null;
try { await fetch("http://localhost:8791/"); }
catch {
  server = spawn("node", ["test/local-server.mjs"], { stdio: "ignore" });
  await sleep(1200);
}
const chrome = spawn(process.env.HOME +
  "/.cache/ms-playwright/chromium_headless_shell-1187/chrome-linux/headless_shell",
  ["--remote-debugging-port=9237", "--no-sandbox",
   "--autoplay-policy=no-user-gesture-required",
   "--window-size=390,844", "about:blank"], { stdio: "ignore" });
try {
  await sleep(1500);
  const targets = await (await fetch("http://localhost:9237/json")).json();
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
  const ev = async (expr) => {
    const r = await cdp("Runtime.evaluate",
      { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails)
      return { err: JSON.stringify(r.result.exceptionDetails).slice(0, 700) };
    return r.result.result.value;
  };
  const waitFor = async (expr, ms = 9000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await ev(expr) === true) return true;
      await sleep(150);
    }
    return false;
  };
  const openSettings = async () => {
    await ev(`S.profTab="settings"; go("profile",true); renderProfile(); true`);
    await sleep(350);
    return ev(`(()=>{const el=document.querySelector("#home-bgm-volume");
      const pct=document.querySelector("#home-bgm-volume-pct");
      if(!el)return null; const r=el.getBoundingClientRect();
      return {value:+el.value,pct:pct?.textContent||"",state:S.homeBgmVolume,
        min:el.min,max:el.max,label:el.getAttribute("aria-label"),
        left:r.left,right:r.right,width:r.width,height:r.height,
        innerWidth,scrollWidth:document.documentElement.scrollWidth}})()`);
  };
  const setSlider = async (value) => {
    await ev(`(()=>{const el=document.querySelector("#home-bgm-volume");
      el.value=${value}; el.dispatchEvent(new Event("input",{bubbles:true}));
      el.dispatchEvent(new Event("change",{bubbles:true})); return true})()`);
    await sleep(120);
    return ev(`({state:S.homeBgmVolume,
      slider:+document.querySelector("#home-bgm-volume").value,
      pct:document.querySelector("#home-bgm-volume-pct").textContent,
      menu:BGM.menu.volume,duel:BGM.duel.volume,music:S.music})`);
  };

  await viewport(390, 844);
  await cdp("Page.navigate", { url: "http://localhost:8791/" });
  await sleep(3000);
  const user = "vol" + Date.now().toString(36);
  const reg = await ev(`fetch("/api/register",{method:"POST",
    headers:{"content-type":"application/json"},
    body:JSON.stringify({username:${JSON.stringify(user)},
      password:"testpass123"})}).then(async r=>({status:r.status,
      data:await r.json().catch(()=>({}))}))`);
  ck("server: akun baru default Home BGM 45%",
    reg.status === 201 && reg.data.state?.homeBgmVolume === 45,
    JSON.stringify(reg).slice(0, 300));
  await cdp("Page.reload", { ignoreCache: true });
  await sleep(3500);
  ck("login: state akun termuat", await waitFor(
    `typeof lfAuthed!=="undefined"&&lfAuthed&&S.homeBgmVolume===45`));
  let info = await openSettings();
  ck("settings HP: slider 0-100 default 45% terlihat",
    info && info.value === 45 && info.pct === "45%" &&
    info.min === "0" && info.max === "100" &&
    info.label === "Home BGM volume" && info.height >= 32,
    JSON.stringify(info));
  ck("settings HP: slider tidak overflow",
    info && info.left >= 0 && info.right <= info.innerWidth + 1 &&
    info.scrollWidth <= info.innerWidth + 1, JSON.stringify(info));

  await ev(`S.sound=true;S.music=true;bgmWant="menu";bgmStarted=true;
    BGM.menu.volume=.45;BGM.duel.volume=0;BGM.duel.pause();true`);
  let got = await setSlider(0);
  ck("geser 0%: label/state/volume Home langsung 0",
    got.state === 0 && got.slider === 0 && got.pct === "0%" &&
    near(got.menu, 0), JSON.stringify(got));
  got = await setSlider(45);
  ck("geser 45%: volume Home langsung 0.45",
    got.state === 45 && got.pct === "45%" && near(got.menu, .45),
    JSON.stringify(got));
  got = await setSlider(100);
  ck("geser 100%: volume Home langsung 1.00",
    got.state === 100 && got.pct === "100%" && near(got.menu, 1),
    JSON.stringify(got));
  ck("simpan: 100% masuk akun server", await waitFor(
    `fetch("/api/me").then(r=>r.json()).then(d=>d.state.homeBgmVolume===100)`,
    6000));

  await cdp("Page.reload", { ignoreCache: true });
  await sleep(3500);
  ck("refresh: login ulang nilai 100% bertahan", await waitFor(
    `typeof lfAuthed!=="undefined"&&lfAuthed&&S.homeBgmVolume===100`));
  info = await openSettings();
  ck("refresh: slider Settings tetap 100%",
    info && info.value === 100 && info.pct === "100%", JSON.stringify(info));

  await ev(`S.sound=true;S.music=true;bgmWant="menu";bgmStarted=true;
    BGM.menu.volume=1;toggleMusic();true`);
  ck("toggle off: Home diam walau slider 100%",
    await waitFor(`!S.music&&BGM.menu.volume===0&&BGM.menu.paused`, 5000));
  info = await openSettings();
  ck("toggle off: nilai slider tidak hilang",
    info && info.value === 100 && info.pct === "100%", JSON.stringify(info));
  await ev(`toggleMusic();true`);
  ck("toggle on: kembali ke volume slider 100%",
    await waitFor(`S.music&&Math.abs(BGM.menu.volume-1)<.011`, 6000));

  await openSettings();
  got = await setSlider(45);
  await ev(`setBgm("duel");true`);
  ck("duel: BGM Home berhenti, duel tetap 0.25",
    await waitFor(`bgmWant==="duel"&&BGM.menu.volume===0&&
      Math.abs(BGM.duel.volume-.25)<.011`, 5000));
  await ev(`setBgm("menu");true`);
  ck("kembali Home: volume pilihan 45% lagi",
    await waitFor(`bgmWant==="menu"&&BGM.duel.volume===0&&
      Math.abs(BGM.menu.volume-.45)<.011`, 5000));

  const clamp = await ev(`(async()=>{
    const put=v=>fetch("/api/state",{method:"PUT",
      headers:{"content-type":"application/json"},
      body:JSON.stringify({state:{...S,homeBgmVolume:v}})})
      .then(r=>r.json());
    const hi=await put(150), lo=await put(-5);
    S.homeBgmVolume=45; await lfSave(true);
    return {hi:hi.state?.homeBgmVolume,lo:lo.state?.homeBgmVolume}})()`);
  ck("server: nilai slider di-clamp 0-100",
    clamp.hi === 100 && clamp.lo === 0, JSON.stringify(clamp));

  await viewport(390, 844);
  info = await openSettings();
  await ev(`document.querySelector("#home-bgm-volume")
    .scrollIntoView({block:"center"});true`);
  await sleep(350);
  const shotDir = path.join(process.env.HOME, "workspace",
    "fusion-final-shots");
  fs.mkdirSync(shotDir, { recursive: true });
  const shot = await cdp("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(shotDir, "settings-home-bgm-volume-390.png"),
    Buffer.from(shot.result.data, "base64"));
  ck("screenshot Settings HP tersimpan", !!shot.result.data);

  for (const [name, w, h] of [["pad", 768, 1024], ["laptop", 1366, 800]]) {
    await viewport(w, h);
    info = await openSettings();
    ck(`settings ${name}: slider rapi tanpa overflow`,
      info && info.value === 45 && info.left >= 0 &&
      info.right <= info.innerWidth + 1 &&
      info.scrollWidth <= info.innerWidth + 1, JSON.stringify(info));
  }
  ws.close();
} finally {
  chrome.kill();
  if (server) server.kill();
}
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
