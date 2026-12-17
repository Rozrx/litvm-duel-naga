// E2E bug Mat ronde 4 + Sam tambahan (18 Des): API lokal + cek statis UI.
// Jalankan: node test/mat4-sam-e2e.mjs
import { spawn } from "child_process";
import fs from "fs";
const BASE = "http://localhost:8791";
let pass = 0, fail = 0;
const ok = (n, c, x = "") => { c ? (pass++, console.log("PASS", n)) : (fail++, console.log("FAIL", n, x)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const server = spawn("node", ["test/local-server.mjs"], { stdio: "ignore" });
await sleep(1200);
let cookie = "";
async function api(path, body, method = "POST") {
  const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", cookie },
    body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get("set-cookie"); if (sc) cookie = sc.split(";")[0];
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
try {
  const html = fs.readFileSync("index.html", "utf8");
  const route = fs.readFileSync("functions/api/[[route]].js", "utf8");
  // 1 prompt trap PvP server + lokal 30 dtk
  ok("server pending trap + trapResponse", route.includes("pvpResolvePending") && route.includes('"trapResponse"'));
  ok("klien prompt pending PvP", html.includes("pvpPendingPrompt") && html.includes('type:"trapResponse"'));
  ok("prompt lokal 30 detik", (html.match(/LIMIT=30000/g) || []).length === 2);
  // Sam quick-play: penyerang hancur = serangan batal
  ok("serangan batal bila penyerang hilang", html.includes("attack is cancelled — the attacker was destroyed"));
  ok("quickplay tunggu busy selesai", html.includes("while(D&&(D.pending||D.busy)"));
  // 2 banner settling netral
  ok("banner AI Duel settling bukan LOST", html.includes("lastDuel={win:null") && html.includes('"⏳ "'));
  // 3+4 recent duels + reward konsisten
  ok("rewardText satu format", html.includes("function rewardText") && html.includes("rewardText(h.reward)"));
  // 5 processing tidak nyangkut
  ok("lfEcon timeout + watchdog", html.includes("AbortSignal.timeout(20000)") && html.includes("watchdog: pill"));
  // 6 pack ditahan sampai sobek
  ok("pack hold sampai tear", html.includes("packHoldCards(d.cards") && html.includes("packReleaseCards();\n clearTimeout(packAutoTear)"));
  // 7 odds resolved + timer WIB
  ok("odds final pool + jam WIB", html.includes("Final pool Yes") && html.includes('timeZone:"Asia/Jakarta"'));
  ok("odds server berbobot aegis x10", (route.match(/aegisYes \* 10/g) || []).length >= 3);
  // 8 collection reset + combine spasi
  ok("collection reset filter All", html.includes('S.filter="all"'));
  ok("combine teks spasi", html.includes("Combine&nbsp;") && html.includes("&nbsp;Coin"));
  // 9 log/turn tidak mundur
  ok("view basi ditolak", html.includes("view.version<=PVP.version") && html.includes("d.view.version>PVP.version"));
  ok("log per event", html.includes("if(ev.msg){D.log=ev.msg"));
  // 10 hand limit + AI aktif
  ok("hand limit server discard", route.includes("pvpDiscardToLimit(state, state.turnUser)"));
  ok("hand limit pemain lokal", html.includes("Hand limit 6 — discarded"));
  ok("bot flip defense + serang equal", route.includes("Flip Defense monsters") && route.includes("pvpAtk(a.m) >= pvpAtk(y.m)"));
  // Sam lain-lain
  ok("CLAIM ALL dihapus, per misi", !html.includes("CLAIM ALL (") && html.includes("tap CLAIM on each mission"));
  ok("profile AEGIS sumber jujur", html.includes("net $AEGIS from Predictions") && !html.includes("$AEGIS earned from Predictions"));
  ok("activity nama fighter", route.includes("PRED_FIGHTER_NAMES") && !route.includes('"Fighter A"'));
  ok("kartu dekorasi hasil PvP dihapus", !html.includes('cardHTML(win?"zeus":"hades")'));
  ok("kartu story berlabel hadiah", html.includes("New card reward — added to your Collection"));
  ok("recent gabung casual/story", route.includes("Casual AI [BOT]"));
  ok("odds resolved 100/0", route.includes('market.result === "yes" ? 100'));
  ok("invite tetap dihapus", !html.includes('id="invitecreate" onclick'));

  const user = "uji4" + Math.floor(Math.random() * 1e8);
  const reg = await api("/api/register", { username: user, password: "rahasia123" });
  ok("register", reg.status === 201 || reg.d.username === user, JSON.stringify(reg.d).slice(0, 160));
  const me = await api("/api/me", null, "GET");
  const owned = me.d.state?.owned || {};
  const low = ["pegasus","harpy","amaterasu","pyrewing","emberwhelp","pyrejet","emberbot"]
    .reduce((a, id) => a + (owned[id] || 0), 0);
  ok("starter 13 monster Lv<=4 (anti-brick)", low === 13, "low=" + low + " " + JSON.stringify(owned));

  // klaim satu misi hanya mengklaim misi itu
  await api("/api/econ/duel-result", { win: true, storyIdx: 0 });
  const claim = await api("/api/econ/mission-claim", { id: "win" });
  const claimed = claim.d.state?.missions?.claimed || {};
  ok("klaim per misi saja", claim.d.ok && claimed.win === true && !claimed.duel,
    JSON.stringify(claimed));

  // pack beli: kartu kembali dari server (tampilan ditahan klien sampai sobek)
  const pack = await api("/api/econ/pack", { pack: "gods", n: 1, premium: false });
  ok("pack 3 kartu dari server", pack.d.ok && (pack.d.cards || []).length === 3,
    JSON.stringify(pack.d).slice(0, 200));

  // PvP bot: trapResponse dikenal; surrender -> Recent Duels terupdate + reward coin
  const bot = await api("/api/pvp/bot", {});
  let v = bot.d.view || {};
  ok("bot match dibuat", bot.d.ok && !!v.matchId, JSON.stringify(bot.d).slice(0, 200));
  // tunggu giliran saya / pending bila bot menyerang ke trap saya
  for (let i = 0; i < 10 && v.status === "active" && !v.myTurn && !(v.pending && v.pending.mine); i++) {
    await sleep(400);
    const st = await api("/api/pvp/state?matchId=" + v.matchId, null, "GET");
    if (st.d.view) v = st.d.view;
  }
  if (v.pending && v.pending.mine) {
    const resp = await api("/api/pvp/action", { matchId: v.matchId, version: v.version,
      action: { type: "trapResponse", activate: true } });
    ok("trapResponse diterima server", resp.d.ok === true, JSON.stringify(resp.d).slice(0, 200));
    v = resp.d.view || v;
  } else {
    const resp = await api("/api/pvp/action", { matchId: v.matchId, version: v.version,
      action: { type: "trapResponse", activate: true } });
    ok("trapResponse dikenal (error sopan tanpa pending)",
      /No Trap response/.test(resp.d.error || ""), JSON.stringify(resp.d).slice(0, 200));
    if (resp.d.view) v = resp.d.view;
  }
  ok("tangan lawan <= 7 (limit 6 + draw)", (v.foe?.handCount ?? 0) <= 7, "foeHand=" + v.foe?.handCount);
  const sur = await api("/api/pvp/action", { matchId: v.matchId, version: v.version,
    action: { type: "surrender" } });
  ok("surrender selesai", sur.d.ok && sur.d.view?.status === "finished",
    JSON.stringify(sur.d).slice(0, 200));
  const hist = await api("/api/pvp/history", null, "GET");
  const row = (hist.d.history || [])[0] || {};
  ok("Recent Duels terupdate + reward coin ada",
    row.matchId === v.matchId && row.reward && typeof row.reward.coin === "number",
    JSON.stringify(row).slice(0, 220));
} finally {
  server.kill();
  console.log(`\n${pass} pass / ${fail} fail`);
  process.exit(fail ? 1 : 0);
}
