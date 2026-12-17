// E2E bug Mat ronde 3 + Sam tambahan (18 Des): API lokal + cek statis UI.
// Jalankan: node test/mat3-sam-e2e.mjs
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
  ok("label Box jujur 15 CARDS, tanpa 10 PACKS/30 CARDS",
    html.includes("15 CARDS") && !html.includes("10 PACKS") && !html.includes("BOOSTER BOX · 15 CARDS · 30"));
  ok("prompt trap 30 detik", (html.match(/LIMIT=30000/g) || []).length === 2);
  ok("clear deck + buy aegis konfirmasi",
    html.includes('lfConfirm("Clear your whole deck') && html.includes('lfConfirm("Buy 8 $AEGIS'));
  ok("casual label AI jujur", html.includes("Casual · AI opponent [BOT]") && html.includes("VEYRA [BOT]"));
  ok("invite tetap dihapus (tanpa tombol invite)", !html.includes('id="invitecreate" onclick'));
  ok("loading pill lfEcon", html.includes("lfbusy") && html.includes("Processing…"));
  ok("hasil duel menunggu klaim", html.includes("Promise.all([claim,"));
  ok("deck dirty tidak ditimpa server", html.includes("localDeck=deckDirty?S.deck:null"));
  ok("settings tab dipertahankan", html.includes("profTab:S.profTab"));
  ok("my listings loading tidak di-cache", html.includes('Loading your listings…</div>`,false)'));
  ok("wrath dikonsumsi saat pending", html.includes("card:h}"));
  ok("ganti posisi klien", html.includes('type:"position"'));

  const user = "uji3" + Math.floor(Math.random() * 1e8);
  const reg = await api("/api/register", { username: user, password: "rahasia123" });
  ok("register", reg.status === 201 || reg.d.username === user, JSON.stringify(reg.d).slice(0, 160));

  // Story first clear: reward 300 + bonus 200 + kartu griffin (bukan +0)
  const dr = await api("/api/econ/duel-result", { win: true, storyIdx: 0 });
  ok("story reward+bouns+kartu", dr.d.reward?.gems === 300 && dr.d.storyBonus === 200 && dr.d.storyCard === "griffin",
    JSON.stringify(dr.d).slice(0, 220));
  // langsung lagi: cooldown terstruktur, bukan 429 telanjang
  const dr2 = await api("/api/econ/duel-result", { win: true, storyIdx: null });
  ok("cooldown terstruktur + penjelasan", dr2.status === 200 && dr2.d.cooldown === true && /cooldown/i.test(dr2.d.capNote || ""),
    JSON.stringify(dr2.d).slice(0, 220));

  // Prediction pool langsung di respons bet
  const mk = await api("/api/pred/markets", null, "GET");
  const open = (mk.d.markets || []).find((m) => m.status === "open");
  ok("market open / feed lokal timeout (skip pool)", !!open || (mk.d.feedErrors||[]).length>0, JSON.stringify(mk.d).slice(0,160));
  if (open) {
    const bet = await api("/api/pred/bet", { marketId: open.id, pick: "yes", stake: 50, currency: "gems" });
    ok("bet respons pool>0", bet.d.ok && bet.d.pool && (bet.d.pool.gemsYes >= 50) && bet.d.yesPct != null,
      JSON.stringify(bet.d).slice(0, 220));
  }

  // PvP bot: papan bersih di view pertama (rematch tidak terbawa)
  const bot = await api("/api/pvp/bot", {});
  const v = bot.d.view || {};
  ok("bot match dibuat", bot.d.ok && !!v.matchId, JSON.stringify(bot.d).slice(0, 200));
  const foeSt = (v.foe?.st || []).filter(Boolean).length;
  const mySt = (v.me?.st || []).filter(Boolean).length;
  ok("papan awal bersih (tanpa set card)", foeSt === 0 && mySt === 0, `foeSt=${foeSt} mySt=${mySt}`);
  ok("hand awal 4/4", (v.me?.hand?.length ?? v.me?.handCount) === 4,
    JSON.stringify(v.me).slice(0, 200));
  // position action ditolak sopan bila tak ada monster (bukan crash)
  let pos = null, vv = v;
  for (let i = 0; i < 4; i++) {
    const st = await api("/api/pvp/state?matchId=" + v.matchId, null, "GET");
    vv = st.d.view || vv;
    pos = await api("/api/pvp/action", { matchId: v.matchId, version: vv.version, action: { type: "position", zone: 0 } });
    if (!/state changed/.test(pos.d.error || "")) break;
  }
  ok("position action dikenal server", pos.status === 400 || pos.d.ok === true,
    JSON.stringify(pos.d).slice(0, 160));
} finally {
  server.kill();
  console.log(`\n${pass} pass / ${fail} fail`);
  process.exit(fail ? 1 : 0);
}
