/* Story replay economy E2E.
   Once all six chapters are complete, replaying Story pays no Gems/Coin.
   The final first clear and ordinary Casual duels still pay normally.
     node test/story-replay-e2e.mjs
*/
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
let pass = 0, fail = 0;
const ck = (name, cond, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${cond ? "" : " " + detail}`);
  cond ? pass++ : fail++;
};

const sqlite = new DatabaseSync(":memory:");
const wrap = (sql, args = []) => ({
  bind(...a) { return wrap(sql, a); },
  async first() { return sqlite.prepare(sql).get(...args) || null; },
  async all() { return { results: sqlite.prepare(sql).all(...args) }; },
  async run() {
    const info = sqlite.prepare(sql).run(...args);
    return { meta: { last_row_id: Number(info.lastInsertRowid),
      changes: Number(info.changes) } };
  },
});
const db = { prepare: (sql) => wrap(sql) };

const handlerSrc = fs.readFileSync(
  path.join(here, "..", "functions", "api", "[[route]].js"), "utf8");
const tmpFile = path.join(os.tmpdir(), `lf-route-story-replay-${process.pid}.mjs`);
fs.writeFileSync(tmpFile, handlerSrc);
const { onRequest } = await import("file://" + tmpFile);

let cookie = "";
async function api(route, method = "POST", body) {
  const req = new Request("https://game.test/api/" + route, {
    method,
    headers: { "content-type": "application/json",
      ...(cookie ? { cookie } : {}), "cf-connecting-ip": "1.2.3.4" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await onRequest({ request: req, env: { DB: db },
    params: { route: route.split("/") } });
  const setCookie = res.headers.get("set-cookie");
  if (setCookie && setCookie.includes("lf_session=") &&
      !setCookie.includes("Max-Age=0"))
    cookie = setCookie.split(";")[0];
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

let r = await api("register", "POST",
  { username: "story_replay", password: "testpass123" });
ck("register story_replay", r.status === 201, JSON.stringify(r.data));

const userId = sqlite.prepare(
  "SELECT id FROM users WHERE username = 'story_replay'").get().id;
sqlite.prepare(`UPDATE economy
  SET gems = 1000, coin = 100, wins = 0, losses = 0, story = 5
  WHERE user_id = ?`).run(userId);

// Final chapter first clear: ordinary duel reward + 800 chapter bonus.
r = await api("econ/duel-result", "POST", { win: true, storyIdx: 5 });
ck("final first clear pays 100+800 Gems and 3 Coin",
  r.status === 200 && r.data.firstClear === true &&
  r.data.reward.gems === 100 && r.data.reward.coin === 3 &&
  r.data.storyBonus === 800 && r.data.state.gems === 1900 &&
  r.data.state.coin === 103 && r.data.state.story === 6,
  JSON.stringify(r.data));
const duelProgAfterFinal = r.data.state.missions.prog.duel || 0;
const winProgAfterFinal = r.data.state.missions.prog.win || 0;
// Age the rewarded-duel cooldown from the final first clear. The replay
// below must not refresh it, so the following Casual duel can pay at once.
sqlite.prepare(`UPDATE claims SET created_at = ?
  WHERE user_id = ? AND claim_key LIKE 'duel_last|%'`)
  .run(Date.now() - 31000, userId);

// Immediate replay win: no cooldown response, exactly zero currency.
r = await api("econ/duel-result", "POST", { win: true, storyIdx: 0 });
ck("completed Story replay win pays 0 Gems and 0 Coin",
  r.status === 200 && r.data.storyCompleteReplay === true &&
  r.data.reward.gems === 0 && r.data.reward.coin === 0 &&
  r.data.storyBonus === 0 && r.data.state.gems === 1900 &&
  r.data.state.coin === 103 && r.data.state.wins === 2 &&
  /no Gems or Coin/.test(r.data.capNote || ""),
  JSON.stringify(r.data));
ck("completed Story replay does not advance duel/win missions",
  (r.data.state.missions.prog.duel || 0) === duelProgAfterFinal &&
  (r.data.state.missions.prog.win || 0) === winProgAfterFinal,
  JSON.stringify(r.data.state.missions));

// Replay loss is also zero.
r = await api("econ/duel-result", "POST", { win: false, storyIdx: 5 });
ck("completed Story replay loss pays 0 Gems and 0 Coin",
  r.status === 200 && r.data.storyCompleteReplay === true &&
  r.data.reward.gems === 0 && r.data.reward.coin === 0 &&
  r.data.state.gems === 1900 && r.data.state.coin === 103 &&
  r.data.state.losses === 1,
  JSON.stringify(r.data));

// Replay did not consume rewarded-duel cooldown/cap: Casual pays at once.
r = await api("econ/duel-result", "POST", { win: true, storyIdx: null });
ck("Casual after Story replay still pays 100 Gems and 3 Coin",
  r.status === 200 && !r.data.cooldown && !r.data.capped &&
  r.data.reward.gems === 100 && r.data.reward.coin === 3 &&
  r.data.state.gems === 2000 && r.data.state.coin === 106,
  JSON.stringify(r.data));

// Boundary: before all chapters are complete, replaying a cleared
// chapter still uses the ordinary duel reward (no chapter bonus).
sqlite.prepare("UPDATE economy SET story = 4 WHERE user_id = ?").run(userId);
sqlite.prepare(`DELETE FROM claims WHERE user_id = ? AND
  (claim_key LIKE 'duel_last|%' OR claim_key LIKE 'duel_count|%')`).run(userId);
r = await api("econ/duel-result", "POST", { win: true, storyIdx: 0 });
ck("cleared-chapter replay before Story completion still pays duel reward",
  r.status === 200 && r.data.storyCompleteReplay === false &&
  r.data.reward.gems === 100 && r.data.reward.coin === 3 &&
  r.data.storyBonus === 0 && r.data.state.gems === 2100 &&
  r.data.state.coin === 109,
  JSON.stringify(r.data));

const html = fs.readFileSync(path.join(here, "..", "index.html"), "utf8");
ck("client Story screen says completed replay pays no Gems or Coin",
  html.includes("Story replays pay no Gems or Coin") &&
  html.includes("Replay — no Gems or Coin"));
ck("client guest replay is zero and guest duel rates match server cut",
  html.includes("const storyCompleteReplay=storyIdx!==null&&S.story>=CHAPTERS.length") &&
  html.includes("reward=storyCompleteReplay?0:(win?100:30)") &&
  html.includes("coinReward=storyCompleteReplay?0:(win?3:1)"));

// Concurrency: 10 simultaneous Casual wins — cooldown slot is atomic,
// exactly one pays 100 Gems/3 Coin, the rest are cooldown zeroes.
sqlite.prepare(`DELETE FROM claims WHERE user_id = ? AND
  (claim_key LIKE 'duel_last|%' OR claim_key LIKE 'duel_count|%')`).run(userId);
sqlite.prepare("UPDATE economy SET gems = 0, coin = 0 WHERE user_id = ?").run(userId);
const parallel = await Promise.all(Array.from({ length: 10 }, () =>
  api("econ/duel-result", "POST", { win: true, storyIdx: null })));
const paid = parallel.filter((x) => x.data.reward && x.data.reward.gems === 100);
const econAfter = sqlite.prepare(
  "SELECT gems, coin FROM economy WHERE user_id = ?").get(userId);
ck("10 simultaneous duel claims pay exactly once (atomic cooldown/cap)",
  paid.length === 1 && econAfter.gems === 100 && econAfter.coin === 3,
  JSON.stringify({ paid: paid.length, econAfter }));

// Concurrency: exchange cap 1,000 Gems/day is atomic — at 900 used,
// 5 simultaneous exchanges let exactly one through (100 Gems = 5 Coin).
sqlite.prepare("UPDATE economy SET gems = 5000, coin = 0 WHERE user_id = ?").run(userId);
sqlite.prepare(`DELETE FROM claims WHERE user_id = ? AND
  (claim_key LIKE 'exchange_gems|%' OR claim_key LIKE 'free_coin|%')`).run(userId);
const dayKey = "exchange_gems|" +
  new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
sqlite.prepare(`INSERT INTO claims (user_id, claim_key, created_at)
  VALUES (?, ?, 900)`).run(userId, dayKey);
const exParallel = await Promise.all(Array.from({ length: 5 }, () =>
  api("econ/exchange", "POST", { kind: "gems" })));
const exOk = exParallel.filter((x) => x.status === 200);
const econEx = sqlite.prepare(
  "SELECT gems, coin FROM economy WHERE user_id = ?").get(userId);
ck("5 simultaneous exchanges at cap boundary: exactly one 100->5",
  exOk.length === 1 && econEx.gems === 4900 && econEx.coin === 5,
  JSON.stringify({ ok: exOk.length, econEx,
    statuses: exParallel.map((x) => x.status) }));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
