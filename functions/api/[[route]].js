// LiteForge Duel Arena — real player accounts on Cloudflare Pages + D1.
// Binding required in the Pages project: D1 database bound as `DB`.
// Routes: POST /api/register, POST /api/login, POST /api/logout,
//         GET /api/me, PUT /api/state
// Passwords are PBKDF2-SHA256 hashed; session tokens are random and only
// their SHA-256 hash is stored. New accounts start empty: no cards, no
// deck, no history, no wins/losses/RP (welcome Gems only, to buy packs).

const WELCOME_GEMS = 1000;
const SESSION_DAYS = 30;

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

async function ensureSchema(db) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      salt TEXT NOT NULL, pass_hash TEXT NOT NULL,
      state TEXT NOT NULL, created_at INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL,
      expires_at INTEGER NOT NULL)`),
  ]);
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
    `SELECT u.id, u.username, u.state FROM sessions s JOIN users u ON u.id = s.user_id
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

  try {
    if (route === "register" && method === "POST") {
      const { username, password } = await request.json().catch(() => ({}));
      const name = String(username || "").trim();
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
        if (String(e).includes("UNIQUE")) return json({ error: "That username is already taken." }, 409);
        throw e;
      }
      const cookie = await startSession(db, info.meta.last_row_id);
      return json({ username: name, state }, 201, { "set-cookie": cookie });
    }

    if (route === "login" && method === "POST") {
      const { username, password } = await request.json().catch(() => ({}));
      const row = await db.prepare("SELECT id, username, salt, pass_hash, state FROM users WHERE username = ?")
        .bind(String(username || "").trim()).first();
      if (!row || typeof password !== "string" ||
          !timingSafeEqual(await hashPassword(password, row.salt), row.pass_hash))
        return json({ error: "Wrong username or password." }, 401);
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
      const text = JSON.stringify(body.state);
      if (text.length > 512000) return json({ error: "State too large." }, 413);
      await db.prepare("UPDATE users SET state = ? WHERE id = ?").bind(text, user.id).run();
      return json({ ok: true });
    }

    return json({ error: "Not found." }, 404);
  } catch (e) {
    return json({ error: "Server error. Please try again." }, 500);
  }
}
