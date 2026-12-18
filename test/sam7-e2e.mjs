// E2E bug Sam ronde 7: modal VICTORY PvP +0 (balapan reward),
// verifikasi Quick-Play Set + AI Story + pesan empty field.
import fs from "fs";
let pass = 0, fail = 0;
const ok = (n, c, x = "") => { c ? (pass++, console.log("PASS", n)) : (fail++, console.log("FAIL", n, x)); };
const html = fs.readFileSync("index.html", "utf8");
const route = fs.readFileSync("functions/api/[[route]].js", "utf8");

// Reward dihitung sebelum write finished pertama
const persist = route.slice(route.indexOf("async function pvpPersist"), route.indexOf("async function pvpComputeRewards"));
ok("compute reward sebelum UPDATE finished", persist.indexOf("pvpComputeRewards") > -1 &&
   persist.indexOf("pvpComputeRewards") < persist.indexOf("UPDATE pvp_matches"));
ok("state.rewards ikut write yang sama", route.includes("state.rewards = { [winner]: winReward"));
ok("pay membaca state.rewards", route.includes("const winReward = state.rewards[winner]"));
ok("tidak ada write rewards kedua terpisah", !route.includes("// Store rewards back into the match state"));
ok("view myReward dari state.rewards", route.includes("myReward: state.rewards ? state.rewards[userId] : null"));
// Klien jaga-jaga ambil ulang bila myReward belum datang
ok("klien refetch state bila myReward null", html.includes('view.status==="finished"&&!view.myReward') &&
   html.includes("/api/pvp/state?matchId="));
ok("modal chip dari r server", html.includes('val:"+"+(r.gems||0)') && html.includes('val:"+"+(r.coin||0)'));
// Quick-Play Set + AI Story tetap beres sesudah fix Sam 6
ok("SET QUICK-PLAY ada", html.includes("SET QUICK-PLAY"));
ok("server tolak set quick aktif giliran sama", route.includes("A Set Quick-Play cannot activate the turn it was Set."));
ok("AI Story hunting monster", html.includes("hunting for a monster"));
// Empty field setelah semua menyerang: alasan spesifik + arahan
ok("empty field alasan sudah menyerang", html.includes("have already attacked this turn — End Turn when ready"));
ok("hint empty field beralasan", html.includes("Enemy field is empty, but you cannot attack directly: "));

console.log(`\n${pass} pass / ${fail} fail`);
process.exit(fail ? 1 : 0);
