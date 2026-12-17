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

/* ---------- LiteForge testnet NFT config (SINGLE SOURCE OF TRUTH) ----------
   COMBINE_REQUIRED is the one place that decides how many copies of the
   same UR card a combine burns. The server validates with it and the
   frontend reads it from GET /api/config — changing 10 -> 50 later is
   this one value, nothing else. Same for the contract address. */
const COMBINE_REQUIRED = 10;
const COMBINE_COST = 100;      // Coin burned per combine attempt
const COMBINE_ODDS = 25;       // % success chance, rolled server-side
const CHAIN_ID = 4441;         // LitVM LiteForge testnet
const RPC_URL = "https://rpc.testnet.liteforge.zeeve.net/";
const EXPLORER_URL = "https://explorer.testnet.liteforge.zeeve.net";
const FAUCET_URL = "https://faucet.testnet.liteforge.zeeve.net/";
const CONTRACT_ADDRESS = "0x82867295C582e14AaE15e4dBc60BdE340B226B09"; // LitVM testnet deploy 2026-12-17
const UR_CARDS = ["hydra", "fenrir", "cerberus", "zeus", "odin", "poseidon"];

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

/*ETH-CRYPTO-BEGIN*/
/* Minimal Ethereum crypto for Workers (no dependencies):
   Keccak-256 (original Keccak padding, NOT NIST SHA3) + secp256k1
   ECDSA sign / public-key recovery with BigInt. Written for this
   project; constants are the public secp256k1 / Keccak-f1600 specs. */
const _KECCAK_RC = [
  0x0000000000000001n,0x0000000000008082n,0x800000000000808an,0x8000000080008000n,
  0x000000000000808bn,0x0000000080000001n,0x8000000080008081n,0x8000000000008009n,
  0x000000000000008an,0x0000000000000088n,0x0000000080008009n,0x000000008000000an,
  0x000000008000808bn,0x800000000000008bn,0x8000000000008089n,0x8000000000008003n,
  0x8000000000008002n,0x8000000000000080n,0x000000000000800an,0x800000008000000an,
  0x8000000080008081n,0x8000000000008080n,0x0000000080000001n,0x8000000080008008n];
const _KECCAK_ROT = [0,1,62,28,27,36,44,6,55,20,3,10,43,25,39,41,45,15,21,8,18,2,61,56,14];
const _MASK64 = (1n << 64n) - 1n;
function _rotl64(x, n) { n = BigInt(n); return n === 0n ? x : ((x << n) | (x >> (64n - n))) & _MASK64; }
function keccak256(bytes) {
  const rate = 136; // 1088-bit rate for 256-bit output
  const st = new Array(25).fill(0n);
  const padded = new Uint8Array(bytes.length + (rate - (bytes.length % rate)));
  padded.set(bytes);
  padded[bytes.length] |= 0x01;               // Keccak domain padding
  padded[padded.length - 1] |= 0x80;
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n;
      for (let j = 7; j >= 0; j--) lane = (lane << 8n) | BigInt(padded[off + i * 8 + j]);
      st[i] ^= lane;
    }
    for (let round = 0; round < 24; round++) {
      const c = [], d = [];
      for (let x = 0; x < 5; x++) c[x] = st[x] ^ st[x + 5] ^ st[x + 10] ^ st[x + 15] ^ st[x + 20];
      for (let x = 0; x < 5; x++) d[x] = c[(x + 4) % 5] ^ _rotl64(c[(x + 1) % 5], 1);
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) st[x + 5 * y] ^= d[x];
      const b = new Array(25).fill(0n);
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++)
        b[y + 5 * ((2 * x + 3 * y) % 5)] = _rotl64(st[x + 5 * y], _KECCAK_ROT[x + 5 * y]);
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++)
        st[x + 5 * y] = b[x + 5 * y] ^ ((~b[((x + 1) % 5) + 5 * y]) & b[((x + 2) % 5) + 5 * y]);
      st[0] ^= _KECCAK_RC[round];
      for (let i = 0; i < 25; i++) st[i] &= _MASK64;
    }
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i++) {
    let lane = st[i];
    for (let j = 0; j < 8; j++) { out[i * 8 + j] = Number(lane & 0xffn); lane >>= 8n; }
  }
  return out;
}
function bytesToHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function hexToBytes(hexStr) {
  const h = hexStr.startsWith("0x") ? hexStr.slice(2) : hexStr;
  if (h.length % 2 || /[^0-9a-fA-F]/.test(h)) return null;
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}
const _SECP_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const _SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const _SECP_G = [
  0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n];
function _mod(a, m) { const r = a % m; return r >= 0n ? r : r + m; }
function _modPow(base, exp, m) {
  let r = 1n; base = _mod(base, m);
  while (exp > 0n) { if (exp & 1n) r = (r * base) % m; base = (base * base) % m; exp >>= 1n; }
  return r;
}
function _pointAdd(p1, p2) {
  if (!p1) return p2;
  if (!p2) return p1;
  const [x1, y1] = p1, [x2, y2] = p2;
  let slope;
  if (x1 === x2) {
    if (_mod(y1 + y2, _SECP_P) === 0n) return null;
    slope = _mod(3n * x1 * x1 * _modPow(2n * y1, _SECP_P - 2n, _SECP_P), _SECP_P);
  } else {
    slope = _mod((y2 - y1) * _modPow(x2 - x1, _SECP_P - 2n, _SECP_P), _SECP_P);
  }
  const x3 = _mod(slope * slope - x1 - x2, _SECP_P);
  const y3 = _mod(slope * (x1 - x3) - y1, _SECP_P);
  return [x3, y3];
}
/* Jacobian coordinates (X,Y,Z) with affine x=X/Z^2, y=Y/Z^3:
   one modular inversion per scalar multiplication instead of one
   per point addition, so signing/recovery stay fast in Workers. */
function _jacDouble(p) {
  if (!p) return null;
  const [x, y, z] = p;
  if (y === 0n) return null;
  const yy = _mod(y * y, _SECP_P);
  const s = _mod(4n * x * yy, _SECP_P);
  const m = _mod(3n * x * x, _SECP_P);
  const x3 = _mod(m * m - 2n * s, _SECP_P);
  const y3 = _mod(m * (s - x3) - 8n * yy * yy, _SECP_P);
  const z3 = _mod(2n * y * z, _SECP_P);
  return [x3, y3, z3];
}
function _jacAddAffine(p, q) { // p Jacobian, q affine [x,y]
  if (!p) return [q[0], q[1], 1n];
  const [x1, y1, z1] = p;
  const z1z1 = _mod(z1 * z1, _SECP_P);
  const u2 = _mod(q[0] * z1z1, _SECP_P);
  const s2 = _mod(q[1] * z1 * z1z1, _SECP_P);
  const h = _mod(u2 - x1, _SECP_P);
  if (h === 0n) {
    if (_mod(s2 - y1, _SECP_P) === 0n) return _jacDouble(p);
    return null;
  }
  const hh = _mod(h * h, _SECP_P);
  const i = _mod(4n * hh, _SECP_P);
  const j = _mod(h * i, _SECP_P);
  const r = _mod(2n * (s2 - y1), _SECP_P);
  const v = _mod(x1 * i, _SECP_P);
  const x3 = _mod(r * r - j - 2n * v, _SECP_P);
  const y3 = _mod(r * (v - x3) - 2n * y1 * j, _SECP_P);
  const z3 = _mod(2n * z1 * h, _SECP_P);
  return [x3, y3, z3];
}
function _jacToAffine(p) {
  if (!p) return null;
  const zInv = _modPow(p[2], _SECP_P - 2n, _SECP_P);
  const zInv2 = _mod(zInv * zInv, _SECP_P);
  return [_mod(p[0] * zInv2, _SECP_P), _mod(p[1] * zInv2 * zInv, _SECP_P)];
}
function _pointMul(k, point) {
  let result = null;
  k = _mod(k, _SECP_N);
  const bits = k.toString(2);
  for (const bit of bits) {
    result = _jacDouble(result);
    if (bit === "1") result = _jacAddAffine(result, point);
  }
  return _jacToAffine(result);
}
function _pubToAddress(point) {
  const buf = new Uint8Array(64);
  const put = (v, off) => { for (let i = 31; i >= 0; i--) { buf[off + i] = Number(v & 0xffn); v >>= 8n; } };
  put(point[0], 0); put(point[1], 32);
  return "0x" + bytesToHex(keccak256(buf).slice(12));
}
function privKeyToAddress(privHex) {
  const d = BigInt(privHex.startsWith("0x") ? privHex : "0x" + privHex);
  if (d <= 0n || d >= _SECP_N) return null;
  return _pubToAddress(_pointMul(d, _SECP_G));
}
function _randomScalar() {
  for (;;) {
    const b = crypto.getRandomValues(new Uint8Array(32));
    const v = BigInt("0x" + bytesToHex(b));
    if (v > 0n && v < _SECP_N) return v;
  }
}
/* ECDSA sign of a 32-byte digest. Returns 0x + r(32) + s(32) + v(1), low-s. */
function signDigest(privHex, digestBytes) {
  const d = BigInt(privHex.startsWith("0x") ? privHex : "0x" + privHex);
  const z = BigInt("0x" + bytesToHex(digestBytes));
  for (;;) {
    const k = _randomScalar();
    const point = _pointMul(k, _SECP_G);
    const r = _mod(point[0], _SECP_N);
    if (r === 0n) continue;
    let s = _mod(_modPow(k, _SECP_N - 2n, _SECP_N) * (z + r * d), _SECP_N);
    if (s === 0n) continue;
    let recId = Number(point[1] & 1n) | (point[0] >= _SECP_N ? 2 : 0);
    if (s > _SECP_N / 2n) { s = _SECP_N - s; recId ^= 1; }
    const pad = (v) => v.toString(16).padStart(64, "0");
    return "0x" + pad(r) + pad(s) + (27 + recId).toString(16).padStart(2, "0");
  }
}
/* Recover signer address from 32-byte digest + 65-byte signature, or null. */
function recoverAddress(digestBytes, sigHex) {
  const sig = hexToBytes(sigHex || "");
  if (!sig || sig.length !== 65) return null;
  const r = BigInt("0x" + bytesToHex(sig.slice(0, 32)));
  const s = BigInt("0x" + bytesToHex(sig.slice(32, 64)));
  let v = sig[64];
  if (v < 27) v += 27;
  if (v !== 27 && v !== 28) return null;
  if (r <= 0n || r >= _SECP_N || s <= 0n || s > _SECP_N / 2n) return null;
  const recId = v - 27;
  const x = r + BigInt(recId >> 1) * _SECP_N;
  if (x >= _SECP_P) return null;
  const alpha = _mod(x * x * x + 7n, _SECP_P);
  let y = _modPow(alpha, (_SECP_P + 1n) / 4n, _SECP_P);
  if (_mod(y * y, _SECP_P) !== alpha) return null;
  if (Number(y & 1n) !== (recId & 1)) y = _SECP_P - y;
  const z = BigInt("0x" + bytesToHex(digestBytes));
  const rInv = _modPow(r, _SECP_N - 2n, _SECP_N);
  // Q = r^-1 (s*R - z*G)
  const sR = _pointMul(s, [x, y]);
  const zG = _pointMul(z, _SECP_G);
  const diff = _pointAdd(sR, zG ? [zG[0], _SECP_P - zG[1]] : null);
  if (!diff) return null;
  const q = _pointMul(rInv, diff);
  return q ? _pubToAddress(q) : null;
}
function eip191Hash(messageBytes) {
  const prefix = enc.encode("\x19Ethereum Signed Message:\n" + messageBytes.length);
  const buf = new Uint8Array(prefix.length + messageBytes.length);
  buf.set(prefix); buf.set(messageBytes, prefix.length);
  return keccak256(buf);
}
function _u256be(v) {
  const out = new Uint8Array(32);
  let n = BigInt(v);
  for (let i = 31; i >= 0; i--) { out[i] = Number(n & 0xffn); n >>= 8n; }
  return out;
}
/* Must match LiteForgeDuelNFT.voucherDigest exactly:
   keccak256(abi.encodePacked(contract, chainId, to, keccak256(cardId), nonce, expiry)) */
function voucherDigest(contract, chainId, to, cardId, nonce, expiry) {
  const parts = [hexToBytes(contract), _u256be(chainId), hexToBytes(to),
    keccak256(enc.encode(cardId)), _u256be(nonce), _u256be(expiry)];
  const buf = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let off = 0;
  for (const p of parts) { buf.set(p, off); off += p.length; }
  return keccak256(buf);
}
/*ETH-CRYPTO-END*/


/* ---------- wallet link / combine / mint helpers ---------- */
function isAddress(a) { return typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a); }
async function linkedWallet(db, userId) {
  return db.prepare("SELECT address, chain_id, linked_at FROM wallets WHERE user_id = ?")
    .bind(userId).first();
}
function publicConfig() {
  return {
    combineRequired: COMBINE_REQUIRED,
    combineCost: COMBINE_COST,
    combineOdds: COMBINE_ODDS,
    chainId: CHAIN_ID,
    chainIdHex: "0x" + CHAIN_ID.toString(16),
    chainName: "LitVM LiteForge",
    rpcUrl: RPC_URL,
    explorerUrl: EXPLORER_URL,
    faucetUrl: FAUCET_URL,
    currency: { name: "zkLTC", symbol: "zkLTC", decimals: 18 },
    contractAddress: CONTRACT_ADDRESS,
    urCards: UR_CARDS,
  };
}
async function rpcCall(method, params) {
  const r = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const data = await r.json().catch(() => null);
  if (!data || data.error) throw new Error("RPC error");
  return data.result;
}
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";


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
  { version: 3, statements: [
    `CREATE TABLE IF NOT EXISTS wallets (
      user_id INTEGER PRIMARY KEY, address TEXT NOT NULL UNIQUE,
      chain_id INTEGER NOT NULL, linked_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS wallet_nonces (
      user_id INTEGER PRIMARY KEY, address TEXT NOT NULL,
      nonce TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS mint_vouchers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL, wallet TEXT NOT NULL, card_id TEXT NOT NULL,
      nonce TEXT NOT NULL UNIQUE, expiry INTEGER NOT NULL,
      signature TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      tx_hash TEXT, token_id INTEGER,
      created_at INTEGER NOT NULL, confirmed_at INTEGER)`,
    // Server-only secrets (voucher signer key). Never returned by any
    // endpoint. For mainnet, move this to a Pages secret env var.
    `CREATE TABLE IF NOT EXISTS secrets (
      key TEXT PRIMARY KEY, value TEXT NOT NULL, created_at INTEGER NOT NULL)`,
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
      // On-chain NFTs are server-recorded truth: a client save can
      // neither delete them nor forge new ones.
      const serverOnchain = (before.nfts || []).filter((n) => n && n.onchain);
      if (Array.isArray(body.state.nfts) || serverOnchain.length) {
        const kept = (body.state.nfts || []).filter((n) => !(n && n.onchain));
        body.state.nfts = [...kept, ...serverOnchain];
      }
      const finalText = JSON.stringify(body.state);
      if (finalText.length > 512000) return json({ error: "State too large." }, 413);
      await db.prepare("UPDATE users SET state = ? WHERE id = ?").bind(finalText, user.id).run();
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

    if (route === "config" && method === "GET") {
      return json(publicConfig());
    }

    if (route === "wallet" && method === "GET") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      const w = await linkedWallet(db, user.id);
      return json({ wallet: w ? { address: w.address, chainId: w.chain_id, linkedAt: w.linked_at } : null,
                    config: publicConfig() });
    }

    if (route === "wallet/nonce" && method === "POST") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      const rateKey = `wallet|${ip}|${user.id}`;
      if (await rateLimited(db, rateKey))
        return json({ error: "Too many attempts. Try again in a few minutes." }, 429);
      const body = await request.json().catch(() => ({}));
      if (!isAddress(body.address)) return json({ error: "Invalid wallet address." }, 400);
      const address = body.address.toLowerCase();
      const nonce = randomHex(16);
      const expires = Date.now() + 10 * 60 * 1000;
      await db.prepare(`INSERT INTO wallet_nonces (user_id, address, nonce, expires_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET address = ?, nonce = ?, expires_at = ?`)
        .bind(user.id, address, nonce, expires, address, nonce, expires).run();
      const message = `LiteForge Duel Arena: link this wallet to my game account.\n` +
        `Account: ${user.username}\nWallet: ${address}\nChain: ${CHAIN_ID}\nNonce: ${nonce}`;
      return json({ message, expiresAt: expires });
    }

    if (route === "wallet/link" && method === "POST") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      const rateKey = `wallet|${ip}|${user.id}`;
      if (await rateLimited(db, rateKey))
        return json({ error: "Too many attempts. Try again in a few minutes." }, 429);
      const body = await request.json().catch(() => ({}));
      if (!isAddress(body.address) || typeof body.signature !== "string")
        return json({ error: "Invalid wallet link request." }, 400);
      const address = body.address.toLowerCase();
      const row = await db.prepare(
        "SELECT address, nonce, expires_at FROM wallet_nonces WHERE user_id = ?")
        .bind(user.id).first();
      if (!row || row.address !== address || row.expires_at < Date.now()) {
        await recordFail(db, rateKey);
        return json({ error: "Link nonce expired. Connect the wallet again." }, 400);
      }
      const message = `LiteForge Duel Arena: link this wallet to my game account.\n` +
        `Account: ${user.username}\nWallet: ${address}\nChain: ${CHAIN_ID}\nNonce: ${row.nonce}`;
      const recovered = recoverAddress(eip191Hash(enc.encode(message)), body.signature);
      if (!recovered || recovered.toLowerCase() !== address) {
        await recordFail(db, rateKey);
        return json({ error: "Wallet signature does not match the address." }, 401);
      }
      // One wallet per account; a wallet already linked to another
      // account cannot be taken over.
      const taken = await db.prepare(
        "SELECT user_id FROM wallets WHERE address = ? AND user_id != ?")
        .bind(address, user.id).first();
      if (taken) return json({ error: "That wallet is already linked to another account." }, 409);
      await db.prepare(`INSERT INTO wallets (user_id, address, chain_id, linked_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET address = ?, chain_id = ?, linked_at = ?`)
        .bind(user.id, address, CHAIN_ID, Date.now(), address, CHAIN_ID, Date.now()).run();
      await db.prepare("DELETE FROM wallet_nonces WHERE user_id = ?").bind(user.id).run();
      await clearFails(db, rateKey);
      await ledger(db, user.id, "wallet_link", { address, chainId: CHAIN_ID });
      return json({ wallet: { address, chainId: CHAIN_ID } });
    }

    if (route === "combine" && method === "POST") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      const rateKey = `combine|${ip}|${user.id}`;
      if (await rateLimited(db, rateKey))
        return json({ error: "Too many attempts. Try again in a few minutes." }, 429);
      const body = await request.json().catch(() => ({}));
      const cardId = String(body.cardId || "");
      if (!UR_CARDS.includes(cardId)) return json({ error: "Only UR cards can combine into an NFT." }, 400);
      const wallet = await linkedWallet(db, user.id);
      if (!wallet) return json({ error: "Connect and link your wallet first." }, 400);
      if (!CONTRACT_ADDRESS)
        return json({ error: "NFT contract is not deployed yet." }, 503);
      const signerRow = await db.prepare("SELECT value FROM secrets WHERE key = 'voucher_signer_key'")
        .first();
      if (!signerRow) return json({ error: "Mint signer is not configured yet." }, 503);

      const state = JSON.parse(user.state);
      const owned = Number((state.owned || {})[cardId]) || 0;
      const coin = Number(state.coin) || 0;
      if (owned < COMBINE_REQUIRED)
        return json({ error: `Need ${COMBINE_REQUIRED} copies of this UR card to combine (you have ${owned}).` }, 400);
      if (coin < COMBINE_COST)
        return json({ error: `Need ${COMBINE_COST} Coin to combine.` }, 400);

      // Burn first, server-side. Optimistic guard on the exact state we
      // read so a concurrent save cannot double-spend the cards.
      state.owned[cardId] = owned - COMBINE_REQUIRED;
      state.coin = coin - COMBINE_COST;
      if (state.deck && state.deck[cardId] > state.owned[cardId])
        state.deck[cardId] = state.owned[cardId];
      const upd = await db.prepare("UPDATE users SET state = ? WHERE id = ? AND state = ?")
        .bind(JSON.stringify(state), user.id, user.state).run();
      if (!upd.meta || upd.meta.changes !== 1)
        return json({ error: "Your save changed just now. Try combine again." }, 409);

      const roll = crypto.getRandomValues(new Uint32Array(1))[0] / 4294967296 * 100;
      const success = roll < COMBINE_ODDS;
      if (!success) {
        await ledger(db, user.id, "combine_fail",
          { cardId, burned: COMBINE_REQUIRED, coin: COMBINE_COST, odds: COMBINE_ODDS });
        return json({ success: false, state, combineRequired: COMBINE_REQUIRED,
                      combineCost: COMBINE_COST, combineOdds: COMBINE_ODDS });
      }
      const nonce = BigInt("0x" + randomHex(16)).toString(10);
      const expiry = Math.floor(Date.now() / 1000) + 3600;
      const digest = voucherDigest(CONTRACT_ADDRESS, CHAIN_ID, wallet.address, cardId, nonce, expiry);
      const signature = signDigest(signerRow.value, eip191Hash(digest));
      const ins = await db.prepare(`INSERT INTO mint_vouchers
        (user_id, wallet, card_id, nonce, expiry, signature, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`)
        .bind(user.id, wallet.address, cardId, nonce, expiry, signature, Date.now()).run();
      await ledger(db, user.id, "combine_success",
        { cardId, burned: COMBINE_REQUIRED, coin: COMBINE_COST, voucherId: ins.meta.last_row_id });
      return json({ success: true, state,
        voucher: { id: ins.meta.last_row_id, contractAddress: CONTRACT_ADDRESS,
          chainId: CHAIN_ID, to: wallet.address, cardId, nonce, expiry, signature } });
    }

    if (route === "mint/confirm" && method === "POST") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      const rateKey = `mint|${ip}|${user.id}`;
      if (await rateLimited(db, rateKey))
        return json({ error: "Too many attempts. Try again in a few minutes." }, 429);
      const body = await request.json().catch(() => ({}));
      const txHash = String(body.txHash || "").toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(txHash)) return json({ error: "Invalid transaction hash." }, 400);
      const voucherId = Number(body.voucherId);
      if (!Number.isInteger(voucherId) || voucherId <= 0)
        return json({ error: "Invalid voucher." }, 400);
      const voucher = await db.prepare(
        "SELECT * FROM mint_vouchers WHERE id = ? AND user_id = ?")
        .bind(voucherId, user.id).first();
      if (!voucher) return json({ error: "Voucher not found for this account." }, 404);
      const state = JSON.parse(user.state);
      if (voucher.status === "confirmed") {
        if (voucher.tx_hash === txHash)
          return json({ ok: true, already: true, tokenId: voucher.token_id, state });
        return json({ error: "Voucher already confirmed with another transaction." }, 409);
      }
      let receipt;
      try { receipt = await rpcCall("eth_getTransactionReceipt", [txHash]); }
      catch (e) { return json({ error: "Could not reach the LiteForge RPC. Try again." }, 502); }
      if (!receipt) return json({ error: "Transaction not mined yet. Try again shortly." }, 409);
      if (receipt.status !== "0x1") return json({ error: "Mint transaction failed on-chain." }, 400);
      if (!CONTRACT_ADDRESS || (receipt.to || "").toLowerCase() !== CONTRACT_ADDRESS.toLowerCase())
        return json({ error: "Transaction was not sent to the NFT contract." }, 400);
      let tokenId = null;
      for (const log of receipt.logs || []) {
        if ((log.address || "").toLowerCase() !== CONTRACT_ADDRESS.toLowerCase()) continue;
        if (!log.topics || log.topics[0] !== TRANSFER_TOPIC) continue;
        const from = "0x" + (log.topics[1] || "").slice(-40);
        const to = "0x" + (log.topics[2] || "").slice(-40);
        if (from === "0x0000000000000000000000000000000000000000" &&
            to === voucher.wallet.toLowerCase())
          tokenId = Number(BigInt(log.topics[3]));
      }
      if (tokenId === null) {
        await recordFail(db, rateKey);
        return json({ error: "No NFT mint to your linked wallet in that transaction." }, 400);
      }
      const clash = await db.prepare(
        "SELECT id FROM mint_vouchers WHERE token_id = ? AND status = 'confirmed' AND id != ?")
        .bind(tokenId, voucherId).first();
      if (clash) return json({ error: "That token is already recorded." }, 409);
      state.nfts = Array.isArray(state.nfts) ? state.nfts : [];
      if (!state.nfts.some((n) => n && n.onchain && Number(n.token) === tokenId)) {
        state.nfts.push({ id: voucher.card_id, token: tokenId, onchain: true,
          tx: txHash, contract: CONTRACT_ADDRESS, wallet: voucher.wallet });
      }
      await db.prepare(`UPDATE mint_vouchers SET status = 'confirmed', tx_hash = ?,
        token_id = ?, confirmed_at = ? WHERE id = ? AND status = 'pending'`)
        .bind(txHash, tokenId, Date.now(), voucherId).run();
      await db.prepare("UPDATE users SET state = ? WHERE id = ?")
        .bind(JSON.stringify(state), user.id).run();
      await ledger(db, user.id, "mint_confirmed",
        { cardId: voucher.card_id, tokenId, txHash, voucherId });
      return json({ ok: true, tokenId, txHash, state,
        explorerUrl: EXPLORER_URL + "/tx/" + txHash });
    }

    return json({ error: "Not found." }, 404);
  } catch (e) {
    return json({ error: "Server error. Please try again." }, 500);
  }
}
