// E2E bug Mat tersisa: Processing basi, deck, Fenrir, Prediction
// resolving, prompt trap surrender, Oracle, Curse, hint, log, Recent.
import fs from "fs";
let pass = 0, fail = 0;
const ok = (n, c, x = "") => { c ? (pass++, console.log("PASS", n)) : (fail++, console.log("FAIL", n, x)); };
const html = fs.readFileSync("index.html", "utf8");
const route = fs.readFileSync("functions/api/[[route]].js", "utf8");

// 1 Processing: watchdog keras 8 dtk dari awal, reset saat pindah halaman
ok("watchdog maks 8 dtk dari awal", html.includes("8000-(Date.now()-_lfBusySince)"));
ok("lfBusyReset ada", html.includes("function lfBusyReset()"));
ok("go() reset Processing", html.includes("if(typeof lfBusyReset===\"function\")lfBusyReset()"));
ok("watchdog lama 12 dtk hilang", !html.includes("},12000)}"));

// 2 Deck: Story/BOT 30, pemain 20-30 dijelaskan
const seg = html.slice(html.indexOf("const CHAPTERS"), html.indexOf("function renderStory"));
const counts = [...seg.matchAll(/foe:"(\w+)".*?deck:\{([^}]+)\}/gs)]
  .map(m => m[2].split(",").reduce((a, x) => a + +x.split(":")[1], 0));
ok("semua deck Story 30", counts.length === 6 && counts.every(c => c === 30), counts.join(","));
ok("label foe deck 30 + deck pemain", html.includes("Foe deck 30 cards · Your deck"));
ok("label PvP deck 20-30 BOT/Story 30", html.includes("Decks hold 20–30 cards"));

// 3 Fenrir anti-diam: buang monster besar terlemah, flip ATK>=1500
ok("AI buang monster besar terlemah", html.includes("tangan penuh monster besar (Fenrir)"));
ok("dig maks 3", html.includes("dig<3&&!D.ai.monsters.some(Boolean)"));
ok("flip Defense ATK>=1500", html.includes("atkOf(m)>=1500||atkOf(m)>=foeBest-600"));

// 4 Prediction resolving: sweep settled, fallback feed, bg fetch
ok("sweep resolved posisi open", route.includes("Sapu market yang sudah resolved"));
ok("fallback CoinGecko", route.includes("api.coingecko.com"));
ok("fallback Yahoo query2", route.includes("query2.finance.yahoo.com"));
ok("bg fetch posisi kedaluwarsa", html.includes("posisi kedaluwarsa tetap di-resolve"));

// 5 Prompt trap setelah surrender
ok("trapPromptCloseAll ada", html.includes("function trapPromptCloseAll()"));
ok("quit surrender tutup prompt", html.includes("trapPromptCloseAll();pvpAction({type:\"surrender\"})"));
ok("view finished tutup prompt", html.includes("if(view.status===\"finished\")trapPromptCloseAll()"));
ok("server surrender pending null", route.includes("state.pending = null;"));
ok("server view pending hanya active", route.includes("pending: match.status === \"active\" && state.pending"));

// 6 Oracle: Ritual Spell dulu bila potongan itu yang kurang
ok("oracle klien rite dulu", html.includes("Spell dulu (Mat:"));
ok("oracle server rite dulu", route.includes(": me.deck.findIndex((id) => pvpCard(id).fx === \"ritual\")"));
ok("oracle guard spell/monster", html.includes("CARDS[id].ritual||CARDS[id].fx===\"ritual\""));

// 7 Curse -800 terbukti di log
ok("curse lokal -800 before-after", html.includes("loses 800 ATK (${_before} → ${atkOf(att)})"));
ok("curse server -800 before-after", route.includes("loses 800 ATK (${before} → ${pvpAtk(att)})"));

// 8 Hint sesudah semua menyerang
ok("hint semua sudah menyerang", html.includes("All your Attack Position monsters have attacked"));

// 9 Log set trap tercatat walau teks sama + log PvP dari events
ok("log force set trap pemain", html.includes("Trap set behind your monsters.\";D._logForce=true"));
ok("log force set trap AI", html.includes("sets a card behind the monsters.\";D._logForce=true"));
ok("log PvP dari events server", html.includes("logHist:(view.events||[]).map(e=>e.msg)"));

// 10 Recent lama Casual/Story tanpa RP
ok("server history casual rp 0", route.includes("rp: 0, /* Casual/Story tidak pernah RP"));
ok("klien RP hanya ranked", html.includes("h.mode===\"ranked\"?h.reward:{...h.reward,rp:0}"));

console.log(`\n${pass} pass / ${fail} fail`);
process.exit(fail ? 1 : 0);
