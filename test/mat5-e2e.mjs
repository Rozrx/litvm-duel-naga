// E2E bug Mat ronde 5 (18 Des): cek statis UI + deck bot + opsi respon server.
import fs from "fs";
let pass = 0, fail = 0;
const ok = (n, c, x = "") => { c ? (pass++, console.log("PASS", n)) : (fail++, console.log("FAIL", n, x)); };
const html = fs.readFileSync("index.html", "utf8");
const route = fs.readFileSync("functions/api/[[route]].js", "utf8");

// 1 toast/processing basi
ok("go() bersihkan toast+processing", html.includes("toastClear(); /* toast basi") && html.includes('_b.style.opacity="0"'));
ok("toast maks 6 detik", html.includes("Math.min(ms||2600,6000)"));
ok("processing watchdog 12 detik", html.includes("},12000)"));

// 2 listing market peringatan simpan palsu
ok("lfSave snapshot sesudah merge", html.includes("lfLastSaved=JSON.stringify(now)"));
ok("lfSave retry diam-diam", html.includes("lfSaveInner(true,true)"));
ok("marketSell tandai tersimpan", html.includes("markSaveOk();const _c="));

// 3 reward konsisten
ok("reward satu format di mana-mana",
  (html.match(/◆\+300 Gems · Coin \+15 · ★\+40 RP/g) || []).length >= 3);

// 4 Auto Build 30
ok("teks Auto Build 30", html.includes("balanced 30-card deck") && !html.includes("up to 24 cards"));
ok("target Auto Build 30", html.includes("TARGET=Math.min(30,ownedTotal)"));

// 5 deck bot 30 dua-duanya
const ai = html.match(/const AI_DECK=\{([^}]+)\}/)[1];
const aiTotal = [...ai.matchAll(/:(\d+)/g)].reduce((a, m) => a + +m[1], 0);
ok("deck bot lokal 30", aiTotal === 30, aiTotal);
const bot = route.match(/BOT_DECK = \[([\s\S]*?)\];/)[1];
const botTotal = (bot.match(/"/g) || []).length / 2;
ok("deck bot server 30", botTotal === 30, botTotal);

// 6 AI aktif
ok("AI lokal serang trade", html.includes("atkOf(m)>=1400&&atkOf(m)>=atkOf(D.me.monsters[weakest])-500"));
ok("bot server serang trade", route.includes("pvpAtk(a.m) >= pvpAtk(weakest.m) - 500"));

// 7 duel log dibuka ulang
ok("duel log overlay + tombol", html.includes("function duelLogOpen()") && html.includes('onclick="duelLogOpen()">LOG<'));
ok("log history terkumpul", html.includes("D.logHist.push(D.log)"));

// 8 prompt respon semua kartu
ok("prompt daftar opsi", html.includes("Choose a card:") && html.includes("SKIP — HOLD ALL"));
ok("lokal tawarkan semua trap", html.includes("const opts=B.st.map"));
ok("quickplay tawarkan semua", html.includes("const cand=D.me.hand.map"));
ok("server opsi respon + validasi zona", route.includes("options: state.pending.responderId") &&
  route.includes("That response card is not available."));
ok("klien kirim zona pilihan", html.includes('type:"trapResponse",activate:!!pick,zone:'));

// 9 prediction pool kosong jelas
ok("pool kosong tegas", html.includes("NO OPPOSING POOL YET: winning returns your stake only"));

// 10 Story tampil
ok("tombol Story home", html.includes('<button class="hstory"') && html.includes("▶ STORY ·"));
ok("Story tidak disembunyikan CSS", !html.includes(".hstory{display:none"));

// 11 exchange fee jelas
ok("fee exchange di dalam 100", html.includes("fee 10 Gems is taken from those 100") &&
  html.includes("no extra charge"));

// 12 DIRECT ATTACK nama monster
ok("direct attack berlabel nama", (html.match(/DIRECT ATTACK · \$\{esc\(CARDS\[/g) || []).length === 2);

console.log(`\n${pass} pass / ${fail} fail`);
process.exit(fail ? 1 : 0);
