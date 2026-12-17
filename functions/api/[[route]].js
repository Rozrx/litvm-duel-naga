// LiteForge Duel Arena — real player accounts on Cloudflare Pages + D1.
// Binding required in the Pages project: D1 database bound as `DB`.
// Routes: POST /api/register, POST /api/login, POST /api/logout,
//         GET /api/me, PUT /api/state, POST /api/claim-legacy
// Passwords are PBKDF2-SHA256 hashed; session tokens are random and only
// their SHA-256 hash is stored. New accounts start empty: no cards, no
// deck, no history, no wins/losses/RP (welcome Gems only, to buy packs).
//
// PERMANENT PLAYER DATA PROTECTION (owner spec):
// - All player data lives server-side in D1; frontend deploys never touch it.
// - Migrations are versioned and ADDITIVE ONLY (CREATE TABLE IF NOT EXISTS /
//   ADD COLUMN). Never DROP, never recreate, never reset production tables.
// - Every balance/collection change is recorded in the append-only
//   `transactions` ledger.
// - State writes are validated server-side (finite, non-negative, bounded).
// - Login/register are rate limited per IP+username.

const WELCOME_GEMS = 1000;
const SESSION_DAYS = 30;
const RATE_MAX_FAILS = 10;
const RATE_WINDOW_MS = 10 * 60 * 1000;

function emptyState(username) {
  return {
    gems: WELCOME_GEMS, owned: {}, deck: {}, wins: 0, losses: 0,
    pack: "myth", sound: true, music: true, bgmStyle: "epic",
    filter: "all", shopTab: "shop", shopRar: "all", banner: "myth",
    history: [], rp: 0, story: 0, missions: null,
    name: username, avatar: "assets/hero.webp",
  };
}

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...extraHeaders },
  });
}

const enc = new TextEncoder();
function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function sha256(text) {
  return hex(await crypto.subtle.digest("SHA-256", enc.encode(text)));
}
async function hashPassword(password, saltHex) {
  const salt = Uint8Array.from(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 }, key, 256);
  return hex(bits);
}
function randomHex(bytes) {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)).buffer);
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* ---------- versioned additive migrations ---------- */
const MIGRATIONS = [
  { version: 1, statements: [
    `CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      salt TEXT NOT NULL, pass_hash TEXT NOT NULL,
      state TEXT NOT NULL, created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL,
      expires_at INTEGER NOT NULL)`,
  ]},
  { version: 2, statements: [
    `CREATE TABLE IF NOT EXISTS transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL, kind TEXT NOT NULL,
      detail TEXT NOT NULL, created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS auth_attempts (
      key TEXT PRIMARY KEY, fails INTEGER NOT NULL,
      window_start INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    // legacy_claimed_at column is added in ensureSchema (needs a pragma check)
  ]},
];

async function ensureSchema(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)`).run();
  const applied = new Set();
  const rows = await db.prepare("SELECT version FROM schema_migrations").all();
  for (const r of rows.results || []) applied.add(r.version);
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    for (const sql of m.statements) await db.prepare(sql).run();
    if (m.version === 2) {
      const cols = await db.prepare("PRAGMA table_info(users)").all();
      const has = (cols.results || []).some((c) => c.name === "legacy_claimed_at");
      if (!has) await db.prepare("ALTER TABLE users ADD COLUMN legacy_claimed_at INTEGER").run();
    }
    await db.prepare("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)")
      .bind(m.version, Date.now()).run();
  }
}

/* ---------- ledger ---------- */
async function ledger(db, userId, kind, detail) {
  await db.prepare("INSERT INTO transactions (user_id, kind, detail, created_at) VALUES (?, ?, ?, ?)")
    .bind(userId, kind, JSON.stringify(detail), Date.now()).run();
}

/* ---------- rate limit ---------- */
function clientIp(request) {
  return request.headers.get("cf-connecting-ip") ||
    (request.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
}
async function rateLimited(db, key) {
  const row = await db.prepare("SELECT fails, window_start FROM auth_attempts WHERE key = ?")
    .bind(key).first();
  if (!row) return false;
  if (Date.now() - row.window_start > RATE_WINDOW_MS) return false;
  return row.fails >= RATE_MAX_FAILS;
}
async function recordFail(db, key) {
  const now = Date.now();
  const row = await db.prepare("SELECT fails, window_start FROM auth_attempts WHERE key = ?")
    .bind(key).first();
  if (!row || now - row.window_start > RATE_WINDOW_MS) {
    await db.prepare(`INSERT INTO auth_attempts (key, fails, window_start, updated_at)
      VALUES (?, 1, ?, ?) ON CONFLICT(key) DO UPDATE SET fails = 1, window_start = ?, updated_at = ?`)
      .bind(key, now, now, now, now).run();
  } else {
    await db.prepare("UPDATE auth_attempts SET fails = fails + 1, updated_at = ? WHERE key = ?")
      .bind(now, key).run();
  }
}
async function clearFails(db, key) {
  await db.prepare("DELETE FROM auth_attempts WHERE key = ?").bind(key).run();
}

/* ---------- state validation ---------- */
const NUM_FIELDS = {
  gems: 10000000, coin: 10000000, token: 100000000,
  wins: 1000000, losses: 1000000, rp: 10000000, story: 100000,
  nftSeq: 1000000, predStake: 10000000, predTokenStake: 100000000,
};
function validateState(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) return "Missing state.";
  for (const [field, max] of Object.entries(NUM_FIELDS)) {
    const v = state[field];
    if (v === undefined || v === null) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > max)
      return `Invalid ${field}.`;
  }
  for (const field of ["owned", "deck"]) {
    const v = state[field];
    if (v === undefined || v === null) continue;
    if (typeof v !== "object" || Array.isArray(v)) return `Invalid ${field}.`;
    const keys = Object.keys(v);
    if (keys.length > 500) return `Invalid ${field}.`;
    for (const k of keys) {
      if (k.length > 64) return `Invalid ${field}.`;
      const n = v[k];
      if (!Number.isInteger(n) || n < 0 || n > 9999) return `Invalid ${field} count.`;
    }
  }
  for (const field of ["nfts", "history", "predHist"]) {
    const v = state[field];
    if (v === undefined || v === null) continue;
    if (!Array.isArray(v) || v.length > 1000) return `Invalid ${field}.`;
  }
  if (state.name !== undefined && (typeof state.name !== "string" || state.name.length > 40))
    return "Invalid name.";
  return null;
}

function ownedTotal(state) {
  let total = 0;
  for (const n of Object.values(state.owned || {})) total += Number(n) || 0;
  return total;
}
function stateDiff(before, after) {
  const diff = {};
  for (const f of ["gems", "coin", "token"]) {
    const d = (Number(after[f]) || 0) - (Number(before[f]) || 0);
    if (d !== 0) diff[f] = d;
  }
  const od = ownedTotal(after) - ownedTotal(before);
  if (od !== 0) diff.ownedTotal = od;
  const nftD = (after.nfts || []).length - (before.nfts || []).length;
  if (nftD !== 0) diff.nfts = nftD;
  return diff;
}

/* ---------- legacy (localStorage / Backup) one-time claim merge ---------- */
function mergeLegacy(server, legacy) {
  const out = { ...legacy, ...server };
  for (const f of ["gems", "coin", "token", "wins", "losses", "rp", "story"])
    out[f] = Math.max(Number(server[f]) || 0, Number(legacy[f]) || 0);
  for (const f of ["owned", "deck"]) {
    const merged = { ...(legacy[f] || {}) };
    for (const [k, n] of Object.entries(server[f] || {}))
      merged[k] = Math.max(Number(merged[k]) || 0, Number(n) || 0);
    out[f] = merged;
  }
  const seen = new Set((server.nfts || []).map((n) => JSON.stringify(n)));
  out.nfts = [...(server.nfts || [])];
  for (const n of legacy.nfts || [])
    if (!seen.has(JSON.stringify(n))) out.nfts.push(n);
  out.name = server.name || legacy.name;
  return out;
}

async function startSession(db, userId) {
  const token = randomHex(32);
  const expires = Date.now() + SESSION_DAYS * 86400000;
  await db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .bind(await sha256(token), userId, expires).run();
  return `lf_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`;
}

async function currentUser(db, request) {
  const cookie = request.headers.get("cookie") || "";
  const m = cookie.match(/(?:^|;\s*)lf_session=([0-9a-f]{64})/);
  if (!m) return null;
  const row = await db.prepare(
    `SELECT u.id, u.username, u.state, u.legacy_claimed_at FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`)
    .bind(await sha256(m[1]), Date.now()).first();
  return row || null;
}

export async function onRequest(context) {
  const { request, env, params } = context;
  if (!env.DB) return json({ error: "Account server is not configured yet (missing D1 binding DB)." }, 503);
  const db = env.DB;
  await ensureSchema(db);
  const route = (params.route || []).join("/");
  const method = request.method;
  const ip = clientIp(request);

  try {
    if (route === "register" && method === "POST") {
      const { username, password } = await request.json().catch(() => ({}));
      const name = String(username || "").trim();
      const rateKey = `reg|${ip}`;
      if (await rateLimited(db, rateKey))
        return json({ error: "Too many attempts. Try again in a few minutes." }, 429);
      if (!/^[A-Za-z0-9_]{3,16}$/.test(name))
        return json({ error: "Username must be 3-16 letters, numbers or _." }, 400);
      if (typeof password !== "string" || password.length < 6)
        return json({ error: "Password must be at least 6 characters." }, 400);
      const salt = randomHex(16);
      const state = emptyState(name);
      let info;
      try {
        info = await db.prepare(
          "INSERT INTO users (username, salt, pass_hash, state, created_at) VALUES (?, ?, ?, ?, ?)")
          .bind(name, salt, await hashPassword(password, salt), JSON.stringify(state), Date.now()).run();
      } catch (e) {
        await recordFail(db, rateKey);
        if (String(e).includes("UNIQUE")) return json({ error: "That username is already taken." }, 409);
        throw e;
      }
      await recordFail(db, rateKey); // count creations too: stops account spam
      await ledger(db, info.meta.last_row_id, "register", { gems: WELCOME_GEMS });
      const cookie = await startSession(db, info.meta.last_row_id);
      return json({ username: name, state }, 201, { "set-cookie": cookie });
    }

    if (route === "login" && method === "POST") {
      const { username, password } = await request.json().catch(() => ({}));
      const rateKey = `login|${ip}|${String(username || "").trim().toLowerCase()}`;
      if (await rateLimited(db, rateKey))
        return json({ error: "Too many failed attempts. Try again in a few minutes." }, 429);
      const row = await db.prepare("SELECT id, username, salt, pass_hash, state FROM users WHERE username = ?")
        .bind(String(username || "").trim()).first();
      if (!row || typeof password !== "string" ||
          !timingSafeEqual(await hashPassword(password, row.salt), row.pass_hash)) {
        await recordFail(db, rateKey);
        return json({ error: "Wrong username or password." }, 401);
      }
      await clearFails(db, rateKey);
      const cookie = await startSession(db, row.id);
      return json({ username: row.username, state: JSON.parse(row.state) }, 200, { "set-cookie": cookie });
    }

    if (route === "logout" && method === "POST") {
      const cookie = request.headers.get("cookie") || "";
      const m = cookie.match(/(?:^|;\s*)lf_session=([0-9a-f]{64})/);
      if (m) await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(m[1])).run();
      return json({ ok: true }, 200, {
        "set-cookie": "lf_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
      });
    }

    if (route === "me" && method === "GET") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      return json({ username: user.username, state: JSON.parse(user.state) });
    }

    if (route === "state" && method === "PUT") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      const body = await request.json().catch(() => null);
      if (!body || typeof body.state !== "object" || body.state === null)
        return json({ error: "Missing state." }, 400);
      const invalid = validateState(body.state);
      if (invalid) return json({ error: invalid }, 400);
      const text = JSON.stringify(body.state);
      if (text.length > 512000) return json({ error: "State too large." }, 413);
      const before = JSON.parse(user.state);
      // UPDATE-SAFETY GUARD (owner rule): a fresh/empty client state must
      // never erase existing server progress. Frontend updates, upgrades or
      // new features deploy independently of D1 and cannot wipe accounts.
      const beforeOwned = ownedTotal(before), afterOwned = ownedTotal(body.state);
      const beforeNfts = (before.nfts || []).length, afterNfts = (body.state.nfts || []).length;
      if ((beforeOwned >= 3 && afterOwned === 0) ||
          (beforeNfts > 0 && afterNfts === 0) ||
          ((Number(before.wins) || 0) > 0 && (Number(body.state.wins) || 0) === 0 && afterOwned === 0))
        return json({ error: "Save rejected: it would erase existing progress on the server." }, 409);
      await db.prepare("UPDATE users SET state = ? WHERE id = ?").bind(text, user.id).run();
      const diff = stateDiff(before, body.state);
      if (Object.keys(diff).length) await ledger(db, user.id, "state", diff);
      return json({ ok: true });
    }

    if (route === "claim-legacy" && method === "POST") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      if (user.legacy_claimed_at)
        return json({ error: "Legacy data was already claimed for this account." }, 409);
      const body = await request.json().catch(() => null);
      if (!body || typeof body.state !== "object" || body.state === null)
        return json({ error: "Missing state." }, 400);
      const invalid = validateState(body.state);
      if (invalid) return json({ error: invalid }, 400);
      const before = JSON.parse(user.state);
      const merged = mergeLegacy(before, body.state);
      const text = JSON.stringify(merged);
      if (text.length > 512000) return json({ error: "State too large." }, 413);
      await db.prepare("UPDATE users SET state = ?, legacy_claimed_at = ? WHERE id = ? AND legacy_claimed_at IS NULL")
        .bind(text, Date.now(), user.id).run();
      await ledger(db, user.id, "legacy_claim", stateDiff(before, merged));
      return json({ username: user.username, state: merged });
    }

    return json({ error: "Not found." }, 404);
  } catch (e) {
    return json({ error: "Server error. Please try again." }, 500);
  }
}
