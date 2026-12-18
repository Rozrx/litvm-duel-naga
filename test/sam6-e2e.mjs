// E2E bug Sam ronde 6 (18 Des): Quick-Play Set dulu, AI Story anti-pasif,
// Recent Story bonus, toast lobi, pesan direct attack beralasan.
import fs from "fs";
let pass = 0, fail = 0;
const ok = (n, c, x = "") => { c ? (pass++, console.log("PASS", n)) : (fail++, console.log("FAIL", n, x)); };
const html = fs.readFileSync("index.html", "utf8");
const route = fs.readFileSync("functions/api/[[route]].js", "utf8");

// 1 pesan enemy field empty beralasan spesifik
ok("direct why: tanpa monster", html.includes("you control no monster"));
ok("direct why: face-down", html.includes("your monster is face-down"));
ok("direct why: defense", html.includes("your monsters are in Defense Position"));
ok("direct why: sudah menyerang", html.includes("have already attacked this turn"));
ok("pesan lama membingungkan hilang", !html.includes("no monster ready to attack."));

// 2 Quick-Play aturan YuGiOh: Set dulu
ok("tombol SET QUICK-PLAY", html.includes("SET QUICK-PLAY"));
ok("setTrap terima quick", html.includes('CARDS[h.id].kind==="trap"||isQuickPlay(CARDS[h.id])'));
ok("setTurn dicatat klien", html.includes("D.me.st[z]={id:h.id,setTurn:D.turn}"));
ok("dari tangan giliran lawan dilarang", html.includes("cannot activate from hand on your opponent's turn"));
ok("window lawan dari Set field", html.includes("const cand=D.me.st.map") && !html.includes("const cand=D.me.hand.map"));
ok("activateSetSpell ada", html.includes("async function activateSetSpell(z)"));
ok("set giliran sama tidak bisa aktif", html.includes("cannot activate the turn it was Set"));
ok("detail Set quick ada tombol aktif", html.includes("ACTIVATE SET QUICK-PLAY"));
ok("respon serangan hanya trap/quick sah", html.includes("const respOk=") && html.includes('c.kind==="trap")return c.fx!=="counter"'));
ok("quick destroy respon hancurkan penyerang", html.includes('CARDS[trap.id].fx==="destroy"'));
ok("counter hanya lawan Trap", html.includes('CARDS[trap.id].kind==="trap"?A.st.findIndex'));
ok("server setTrap terima quick", route.includes('pvpCard(h.id).kind === "trap" || pvpIsQuick(pvpCard(h.id))'));
ok("server setTurn", route.includes("me.st[z] = { id: h.id, setTurn: state.turnCount }"));
ok("server spell dari setZone", route.includes("const fromSet = Number.isInteger(action.setZone)"));
ok("server set giliran sama ditolak", route.includes("A Set Quick-Play cannot activate the turn it was Set."));
ok("server respon eligibility", route.includes("function pvpResponseOk("));
ok("server quick destroy/boost respon", route.includes('fx === "destroy"') && route.includes('fx === "boost" && pend.target'));
ok("bot server set quick", route.includes("pvpIsQuick(h.c)"));
ok("AI lokal set quick", html.includes("isQuickPlay(CARDS[h.id])") && html.includes("setTurn:D.turn"));

// 3 AI Story anti-pasif
const story = [...html.matchAll(/deck:\{([^}]+)\},/g)]
  .map(m => [...m[1].matchAll(/:(\d+)/g)].reduce((a, x) => a + +x[1], 0)).filter(n => n > 0).slice(0, 6);
ok("6 deck Story masing-masing 30", story.length === 6 && story.every(n => n === 30), story.join(","));
ok("tangan awal AI dijamin monster Lv<=4", html.includes("anti-brick: tangan awal lawan dijamin"));
ok("AI field kosong discard+draw cari monster", html.includes("hunting for a monster"));

// 4 Recent Story +600 (300 duel + 300 bonus chapter)
ok("history gems termasuk storyBonus", route.includes("(d.gems || 0) + (d.storyBonus || 0)"));

// 5 toast tidak menetap di lobi
ok("toast maks 4,5 detik", html.includes("Math.min(ms||2400,4500)"));
ok("toast token anti timer basi", html.includes("t._tok=(t._tok||0)+1"));
ok("toastClear kosongkan isi", html.includes('t.classList.remove("on");t.innerHTML=""'));
ok("go() bersihkan toast sesudah render", html.includes("toastClear();syncGems();"));
ok("toast bisa diketuk tutup", html.includes("t.onclick=()=>toastClear()"));

// invite tetap hapus (UI)
ok("invite UI tetap tidak ada", !html.includes('id="invitecreate"') && !html.includes('id="invitebox"'));

console.log(`\n${pass} pass / ${fail} fail`);
process.exit(fail ? 1 : 0);
