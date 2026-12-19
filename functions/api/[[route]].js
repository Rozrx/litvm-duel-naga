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
const WELCOME_COIN = 50;
const STARTER_DECK = ["pegasus","pegasus","harpy","harpy","amaterasu","amaterasu",
  "pyrewing","pyrewing","emberwhelp","emberwhelp","pyrejet","pyrejet","emberbot","griffin","ares",
  "cerberus","fenrir","ritelabyrinth","wratholympus","shattersnare",
  "ambrosia","mirrormedusa","sealfates","nectargods",
  "fieldmyth","fieldgods","fielddragon","fieldmecha"];
// 28 cards: 13x Lv1-4 monsters (anti-brick, Mat ronde 4), 2 tribute,
// Cerberus, Fenrir ritual pair, 6 spell/trap, 4 Field Spells (one per
// series, owner order). Mirrors client STARTER.
const FIELD_SPELL_GRANT = ["fieldmyth", "fieldgods", "fielddragon", "fieldmecha"];
function starterCounts() {
  const o = {};
  for (const id of STARTER_DECK) o[id] = (o[id] || 0) + 1;
  return o;
}
const SESSION_DAYS = 30;
const RATE_MAX_FAILS = 10;
const RATE_WINDOW_MS = 10 * 60 * 1000;

/* ---------- LiteForge testnet NFT config (SINGLE SOURCE OF TRUTH) ----------
   COMBINE_REQUIRED is the one place that decides how many copies of the
   same UR card a combine burns. The server validates with it and the
   frontend reads it from GET /api/config — changing 10 -> 50 later is
   this one value, nothing else. Same for the contract address. */
const COMBINE_REQUIRED = 10;
const COMBINE_COST = 75;      // Coin burned per combine attempt
const COMBINE_ODDS = 25;       // % success chance, rolled server-side
const CHAIN_ID = 4441;         // LitVM LiteForge testnet
const RPC_URL = "https://rpc.testnet.liteforge.zeeve.net/";
const EXPLORER_URL = "https://explorer.testnet.liteforge.zeeve.net";
const FAUCET_URL = "https://faucet.testnet.liteforge.zeeve.net/";
const CONTRACT_ADDRESS = "0x82867295C582e14AaE15e4dBc60BdE340B226B09"; // v1: 6 UR, no burn fn
const DRAGON_CONTRACT_ADDRESS = "0x0b665C05d30d44ecD9346f211927557B610a69b0"; // LFDRAGON, owner-only burn()
const MECHA_CONTRACT_ADDRESS = "0x70243FbEf21a3F756eB49d70171688478B7726ea"; // LFMECHA, owner-only burn() (Bos 18 Des)
const FUSION_CONTRACT_ADDRESS = "0x08f4FAe3a8588801eC6517e403Ff4fe7d3645Ece"; // LFFUSION, owner-only burn() (Bos 19 Des)
const UR_CARDS = ["hydra", "fenrir", "cerberus", "zeus", "odin", "poseidon"];
const DRAGON_CARDS = ["aurelion", "voidragon", "voltragon"];
const MECHA_CARDS = ["aegisprime", "voidreaper", "stormtitan"];
const ALL_UR_CARDS = [...UR_CARDS, ...DRAGON_CARDS, ...MECHA_CARDS];
/* FUSION NFT economy (Bos 19 Des): burn the 2 exact material UR NFTs
   permanently + 1,000 AEGIS, 100% success, mint 1 Fusion NFT. Fusion NFT
   holders earn 4x Prediction Gems bonus; ordinary NFT holders 2x.
   Server-authoritative order + on-chain burn verification + ledger;
   Fusion NFTs are sellable in the marketplace escrow like UR NFTs. */
const FUSION_CARDS = ["typhon", "allfather", "eclipsedragon", "omegaforge"];
/* Ordinary Fusion cards (Bos 19 Des 22:48): no longer free for every
   player. Each one is a chase card in Coin packs of its material
   series only. Odds are per eligible card slot; the guaranteed
   SR/UR slot in a box (and a pity UR slot) can never become Fusion,
   so box chances use 14 / 29 eligible slots. Premium is 4x normal.
   A Fusion NFT of the same monster also unlocks the ordinary card. */
const FUSION_SERIES = { typhon: "myth", allfather: "gods",
  eclipsedragon: "dragon", omegaforge: "mecha" };
const FUSION_BY_SERIES = { myth: "typhon", gods: "allfather",
  dragon: "eclipsedragon", mecha: "omegaforge" };
const FUSION_PACK_ODDS = { normal: 0.5, premium: 2 }; // % per eligible card
const FUSION_DUPE_BURN_GEMS = 200; // excess above the 1 Extra Deck copy
function fusionPackChance(premium, eligibleSlots) {
  const per = (premium ? FUSION_PACK_ODDS.premium : FUSION_PACK_ODDS.normal) / 100;
  return Math.round((1 - Math.pow(1 - per, eligibleSlots)) * 10000) / 100;
}
const FUSION_RECIPES = {
  typhon: ["hydra", "cerberus"],
  allfather: ["zeus", "odin"],
  eclipsedragon: ["aurelion", "voidragon"],
  omegaforge: ["aegisprime", "voidreaper"],
};
const FUSION_COMBINE_COST = 1000;  // AEGIS per Fusion (Bos 19 Des: 100 Coin -> 1,000 AEGIS)
const FUSION_COMBINE_COST_TENTHS = FUSION_COMBINE_COST * 10;
const FUSION_COMBINE_ODDS = 100;   // % success, guaranteed
const PRED_BONUS_MULT = 2;         // ordinary NFT holder Gems bonus
const FUSION_BONUS_MULT = 4;       // Fusion NFT holder Gems bonus
const BURN_DEAD_ADDRESS = "0x000000000000000000000000000000000000dEaD";
/* Voucher digest binds the contract, so every voucher/mint/burn must be
   issued and verified against the contract that owns that cardId. */
function contractForCard(cardId) {
  return FUSION_CARDS.includes(cardId) ? FUSION_CONTRACT_ADDRESS
    : MECHA_CARDS.includes(cardId) ? MECHA_CONTRACT_ADDRESS
    : DRAGON_CARDS.includes(cardId) ? DRAGON_CONTRACT_ADDRESS : CONTRACT_ADDRESS;
}
const NFT_CONTRACTS = [CONTRACT_ADDRESS, DRAGON_CONTRACT_ADDRESS,
  MECHA_CONTRACT_ADDRESS, FUSION_CONTRACT_ADDRESS];
function canonicalNftContract(addr) {
  return NFT_CONTRACTS.find(
    (c) => c.toLowerCase() === String(addr || "").toLowerCase()) || null;
}
function isNftContract(addr) { return !!canonicalNftContract(addr); }
/* Paid NFT gacha (owner order 2026-12-17: "aku mau coba mint kok masih
   coming soon"). Real zkLTC payment, verified on-chain before anything
   is issued. Prices cut by owner 2026-12-17 20:38 WIB (Box 0.50->0.10,
   Single 0.05->0.01, Direct 0.25->0.05, all series incl. dragon);
   odds unchanged (100/5/20). Unpaid orders at an old price are expired
   and can no longer be paid — the player creates a fresh order.
   Treasury is the testnet test wallet; mainnet switches to the owner's
   wallet. Dragon series mints on the separate LFDRAGON contract. */
const TREASURY_ADDRESS = "0xa661Bf4b21cd782A4D4D84BeE10957ad5873Cf27";
const NFT_GACHA = {
  box:    { priceWei: "100000000000000000", price: "0.10", odds: 100, cards: 15 }, // Bos 18 Des: bonus 15 kartu
  single: { priceWei: "10000000000000000",  price: "0.01", odds: 5,   cards: 3 },
  direct: { priceWei: "50000000000000000",  price: "0.05", odds: 20,  cards: 0 },
};
const NFT_GACHA_SERIES = {
  myth: ["hydra", "fenrir", "cerberus"],
  gods: ["zeus", "odin", "poseidon"],
  dragon: ["aurelion", "voidragon", "voltragon"],
  mecha: ["aegisprime", "voidreaper", "stormtitan"],
};
const NFT_GACHA_ORDER_TTL_MS = 30 * 60 * 1000;

/* NFT MARKETPLACE (owner order 2026-12-17) — TESTNET ESCROW design.
   Why escrow, not a marketplace contract + approvals: AEGIS prices are
   paid from the in-game ledger (server-authoritative, finite pool), so
   no on-chain contract can settle an AEGIS sale atomically; a contract
   would still need a server key to release the NFT after a ledger
   debit, i.e. the same custody with extra approval risk on top.
   Escrow flow, NO approvals ever (no approve / setApprovalForAll):
   1. Seller creates a listing intent; server checks ownerOf == the
      seller's linked wallet and cardOf on-chain.
   2. Seller plain-transferFrom's the NFT to the dedicated escrow
      wallet; server verifies the Transfer log + ownerOf == escrow.
      While listed the seller cannot burn or double-sell it: they no
      longer own it on-chain.
   3. Buyer pays: AEGIS = in-game ledger debit (consistent with burn
      payouts and holder grants; on-chain AEGIS withdrawal is a later
      stage), or zkLTC = plain transfer to escrow, verified by RPC
      exactly like the gacha (from/to/value/input/block time, txHash
      single-use). zkLTC listings are reserved for one buyer first so
      two buyers cannot both pay for the same NFT.
   4. Server (escrow key in D1 secrets, never returned by any endpoint)
      releases the NFT to the buyer's linked wallet and pays the
      seller price minus the 5% market fee; the AEGIS fee returns to
      the ecosystem pool, the zkLTC fee stays in the escrow pool.
   This is custodial testnet escrow and the UI says so honestly; it is
   NOT trustless. Mainnet would move to a marketplace contract. */
const NFT_MARKET_FEE_PCT = 5; // single source of truth for the market fee
const NFT_MARKET_LIST_TTL_MS = 30 * 60 * 1000;   // escrow deposit window
const NFT_MARKET_RESERVE_MS = 15 * 60 * 1000;    // zkLTC payment window
const NFT_MARKET_AEGIS_MIN_TENTHS = 100;         // 10 AEGIS
const NFT_MARKET_AEGIS_MAX_TENTHS = 10000000;    // 1,000,000 AEGIS
const NFT_MARKET_ZKLTC_MIN_WEI = 1000000000000000n;    // 0.001 zkLTC
const NFT_MARKET_ZKLTC_MAX_WEI = 10000000000000000000n; // 10 zkLTC

function emptyState(username) {
  const starter = starterCounts();
  return {
    gems: WELCOME_GEMS, coin: WELCOME_COIN, token: 0, owned: { ...starter }, deck: { ...starter }, extra: {}, wins: 0, losses: 0, nfts: [],
    fusionOwned: {}, fusionUnlocked: [],
    pack: "myth", sound: true, music: true, homeBgmVolume: 45, bgmStyle: "epic",
    filter: "all", shopTab: "shop", shopRar: "all", banner: "myth",
    history: [], rp: 0, story: 0, missions: null,
    gachaPity: { counter: 0, limit: PITY_LIMIT, remaining: PITY_LIMIT, due: false },
    playmats: { owned: [], equipped: null },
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
    dragonContractAddress: DRAGON_CONTRACT_ADDRESS,
    mechaContractAddress: MECHA_CONTRACT_ADDRESS,
    fusionContractAddress: FUSION_CONTRACT_ADDRESS,
    nftContracts: { v1: CONTRACT_ADDRESS, dragon: DRAGON_CONTRACT_ADDRESS, mecha: MECHA_CONTRACT_ADDRESS, fusion: FUSION_CONTRACT_ADDRESS },
    urCards: ALL_UR_CARDS,
    fusionCombine: { cost: FUSION_COMBINE_COST, currency: "aegis",
      aegisCost: FUSION_COMBINE_COST, odds: FUSION_COMBINE_ODDS,
      cards: FUSION_CARDS, recipes: FUSION_RECIPES,
      bonusMult: FUSION_BONUS_MULT, holderBonusMult: PRED_BONUS_MULT,
      contractAddress: FUSION_CONTRACT_ADDRESS },
    dragonCards: DRAGON_CARDS,
    mechaCards: MECHA_CARDS,
    nftBurn: { aegis: NFT_BURN_AEGIS_TENTHS / 10, fusionAegis: FUSION_BURN_AEGIS_TENTHS / 10, deadAddress: BURN_DEAD_ADDRESS,
      payout: "in-game AEGIS ledger balance (testnet); withdraw to your linked wallet from the Wallet page" },
    aegisTokenAddress: AEGIS_TOKEN_ADDRESS,
    aegisWithdraw: { min: AEGIS_WITHDRAW_MIN_TENTHS / 10,
      dailyCap: AEGIS_WITHDRAW_DAILY_CAP_TENTHS / 10,
      treasury: TREASURY_ADDRESS, network: "LitVM LiteForge testnet",
      gasPayer: "game treasury (testnet)", destination: "linked wallet only" },
    nftMarket: { feePct: NFT_MARKET_FEE_PCT, escrow: null, custody: "testnet escrow",
      aegis: "in-game AEGIS ledger balance",
      aegisMin: NFT_MARKET_AEGIS_MIN_TENTHS / 10, aegisMax: NFT_MARKET_AEGIS_MAX_TENTHS / 10,
      zkltcMin: "0.001", zkltcMax: "10" },
    nftGacha: { treasury: TREASURY_ADDRESS, series: Object.keys(NFT_GACHA_SERIES),
      box: { price: NFT_GACHA.box.price, odds: NFT_GACHA.box.odds, cards: NFT_GACHA.box.cards },
      single: { price: NFT_GACHA.single.price, odds: NFT_GACHA.single.odds, cards: NFT_GACHA.single.cards },
      direct: { price: NFT_GACHA.direct.price, odds: NFT_GACHA.direct.odds, cards: NFT_GACHA.direct.cards } },
    serverEconomy: true,
    aegisTotalSupply: AEGIS_TOTAL_SUPPLY,
    aegisAllocation: AEGIS_ALLOCATION,
    nftBurnAegis: NFT_BURN_AEGIS_TENTHS / 10,
    predFeePct: PRED_FEE_PCT,
    predStake: { min: PRED_GEMS_STAKE_MIN, gemsMax: PRED_GEMS_STAKE_MAX,
      aiDuelGemsMax: PRED_AI_GEMS_STAKE_MAX,
      holderMin: PRED_STAKE_MIN, aegisMax: PRED_AEGIS_STAKE_MAX,
      currency: "gems", holderBonusCurrency: "gems",
      holderBonusMult: PRED_BONUS_MULT, fusionBonusMult: FUSION_BONUS_MULT,
      holderBonusDailyCap: PRED_HOLDER_BONUS_DAILY_CAP },
    earn: { duelReward: DUEL_REWARD, duelDailyCap: DUEL_REWARD_DAILY_CAP,
      missions: MISSIONS_DEF, missionBonusGems: MISSION_BONUS_GEMS,
      missionBonusCoin: MISSION_BONUS_COIN, freeCoinDailyCap: FREE_COIN_DAILY_CAP },
    packCost: PACK_COST,
    packRates: { normal: { UR: 2, SR: 25, R: 73, FUSION: FUSION_PACK_ODDS.normal },
      premium: { UR: 15, SR: 45, R: 40, FUSION: FUSION_PACK_ODDS.premium } },
    fusionPack: { cards: FUSION_CARDS, series: FUSION_SERIES,
      bySeries: FUSION_BY_SERIES,
      oddsPerCard: FUSION_PACK_ODDS,
      chance: {
        normal: { single: fusionPackChance(false, 3),
          box: fusionPackChance(false, 14) },
        premium: { single: fusionPackChance(true, 3),
          box: fusionPackChance(true, 29) },
      },
      guaranteeSlotExcluded: true, duplicateKeep: 1,
      duplicateBurnGems: FUSION_DUPE_BURN_GEMS, nftUnlocks: true,
      summonRule: "1 named UR material + 2 Level 4 monsters face-up",
      summonMaterials: FUSION_RECIPES },
    gachaPity: { limit: PITY_LIMIT, coinOnly: true, boxCounts: 10 },
    dupeBurn: { keep: DUPE_KEEP, rates: DUPE_BURN_RATES,
      dailyCap: DUPE_BURN_DAILY_CAP },
    exchange: { gemsCost: EXCHANGE_GEMS_COST, gemsCoin: EXCHANGE_GEMS_COIN,
      gemsFeePct: EXCHANGE_GEMS_FEE_PCT, gemsDailyCap: EXCHANGE_GEMS_DAILY_CAP,
      aegisCost: EXCHANGE_AEGIS_COST_TENTHS / 10, aegisCoin: EXCHANGE_AEGIS_COIN,
      buyAegisCoin: BUY_AEGIS_COIN_COST, buyAegis: BUY_AEGIS_TENTHS / 10,
      buyAegisDailyCap: BUY_AEGIS_DAILY_CAP_TENTHS / 10 },
  };
}
async function rpcCall(method, params) {
  // Read calls retry: the public RPC is load-balanced and individual
  // nodes lag (stale receipts/nonces observed live 2026-12-17).
  // Broadcasts never auto-retry here; escrowBroadcast handles those.
  const tries = method === "eth_sendRawTransaction" ? 1 : 3;
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(RPC_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const data = await r.json().catch(() => null);
      if (!data || data.error) {
        const err = new Error("RPC error");
        err.rpcMessage = data && data.error ? String(data.error.message || "") : "";
        throw err;
      }
      return data.result;
    } catch (e) {
      lastErr = e;
      if (e.rpcMessage && /revert|nonexistent|invalid/i.test(e.rpcMessage)) throw e;
      if (i < tries - 1) await sleepMs(700);
    }
  }
  throw lastErr;
}
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const MINTED_TOPIC = "0xf5c82eda717141c5f0cfeb894e7b7819c158a337b62ec13d412aecad30b0ad9e";
const BURNED_TOPIC = "0x0bd10d08cdd688ae27d8149d34aea2ddb78c6e0116355640cf1af79a2c9ab394";
const BURN_SELECTOR = "0x42966c68";        // burn(uint256)
const TRANSFER_FROM_SELECTOR = "0x23b872dd"; // transferFrom(address,address,uint256)
/* Decode an ABI string return / event-data string (offset,length,bytes). */
function decodeAbiString(hexData) {
  const h = String(hexData || "").replace(/^0x/, "");
  if (h.length < 128 || /[^0-9a-fA-F]/.test(h)) return null;
  try {
    const off = Number(BigInt("0x" + h.slice(0, 64))) * 2;
    const len = Number(BigInt("0x" + h.slice(off, off + 64)));
    if (!(len >= 0 && len <= 128) || h.length < off + 64 + len * 2) return null;
    const bytes = hexToBytes(h.slice(off + 64, off + 64 + len * 2));
    return bytes ? new TextDecoder().decode(bytes) : null;
  } catch (e) { return null; }
}
function topicAddress(topic) { return "0x" + String(topic || "").slice(-40).toLowerCase(); }

/* ---------- NFT marketplace escrow helpers ---------- */
/* Exact decimal-string price -> scaled BigInt (no floats near money). */
function parseScaledPrice(text, decimals) {
  const s = String(text ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const [whole, frac = ""] = s.split(".");
  if (frac.length > decimals) return null;
  return BigInt(whole) * (10n ** BigInt(decimals)) +
    BigInt((frac + "0".repeat(decimals)).slice(0, decimals) || "0");
}
function fmtScaled(scaled, decimals) {
  let v = BigInt(scaled);
  const base = 10n ** BigInt(decimals);
  const whole = v / base, frac = (v % base).toString().padStart(decimals, "0")
    .replace(/0+$/, "");
  return whole.toString() + (frac ? "." + frac : "");
}
const OWNER_OF_SELECTOR = "0x6352211e"; // ownerOf(uint256)
const CARD_OF_SELECTOR = "0xc22b8d82";  // cardOf(uint256)
function tokenWord(tokenId) { return BigInt(tokenId).toString(16).padStart(64, "0"); }
async function nftOwnerOf(contract, tokenId) {
  let out;
  try {
    out = await rpcCall("eth_call",
      [{ to: contract, data: OWNER_OF_SELECTOR + tokenWord(tokenId) }, "latest"]);
  } catch (e) {
    if (/revert|nonexistent|invalid token/i.test(e.rpcMessage || "")) return null;
    throw e;
  }
  if (!out || out === "0x") return null;
  const addr = topicAddress(out);
  return addr === "0x0000000000000000000000000000000000000000" ? null : addr;
}
async function nftCardOf(contract, tokenId) {
  let out;
  try {
    out = await rpcCall("eth_call",
      [{ to: contract, data: CARD_OF_SELECTOR + tokenWord(tokenId) }, "latest"]);
  } catch (e) {
    if (/revert|nonexistent|invalid token/i.test(e.rpcMessage || "")) return null;
    throw e;
  }
  return decodeAbiString(out);
}
function transferFromData(from, to, tokenId) {
  return TRANSFER_FROM_SELECTOR +
    from.toLowerCase().replace("0x", "").padStart(64, "0") +
    to.toLowerCase().replace("0x", "").padStart(64, "0") + tokenWord(tokenId);
}
/* Dedicated marketplace escrow wallet. Key lives ONLY in D1 secrets
   (market_escrow_key), separate from the voucher signer so a leak of
   one does not compromise the other. Never returned by any endpoint. */
async function escrowWallet(db) {
  const row = await db.prepare(
    "SELECT value FROM secrets WHERE key = 'market_escrow_key'").first();
  if (!row || !row.value) return null;
  const address = privKeyToAddress(row.value);
  return address ? { key: row.value, address: address.toLowerCase() } : null;
}
/* Minimal RLP + EIP-155 legacy tx signing with the existing ECDSA. */
function rlpEncode(item) {
  if (Array.isArray(item)) {
    const payload = item.map(rlpEncode);
    const total = payload.reduce((a, p) => a + p.length, 0);
    const head = total < 56 ? Uint8Array.from([0xc0 + total])
      : Uint8Array.from([0xf7 + total.toString(16).padStart(2, "0").length / 2,
          ...hexToBytes(total.toString(16).padStart(2, "0"))]);
    const out = new Uint8Array(head.length + total);
    out.set(head); let off = head.length;
    for (const p of payload) { out.set(p, off); off += p.length; }
    return out;
  }
  const bytes = item; // Uint8Array, already minimal big-endian
  if (bytes.length === 1 && bytes[0] < 0x80) return bytes;
  if (bytes.length < 56)
    return Uint8Array.from([0x80 + bytes.length, ...bytes]);
  const lenHex = bytes.length.toString(16).padStart(2, "0");
  return Uint8Array.from([0xb7 + lenHex.length / 2, ...hexToBytes(lenHex), ...bytes]);
}
function bigintBytes(v) {
  let n = BigInt(v);
  if (n === 0n) return new Uint8Array(0);
  let hex = n.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  return hexToBytes(hex);
}
function signLegacyTx(privHex, { nonce, gasPrice, gasLimit, to, value, data }) {
  const fields = [bigintBytes(nonce), bigintBytes(gasPrice), bigintBytes(gasLimit),
    hexToBytes(to), bigintBytes(value), hexToBytes(data || "0x")];
  const unsigned = rlpEncode([...fields, bigintBytes(CHAIN_ID),
    new Uint8Array(0), new Uint8Array(0)]);
  const sig = signDigest(privHex, keccak256(unsigned));
  const r = BigInt("0x" + sig.slice(2, 66)), s = BigInt("0x" + sig.slice(66, 130));
  const recId = parseInt(sig.slice(130, 132), 16) - 27;
  const v = BigInt(CHAIN_ID) * 2n + 35n + BigInt(recId);
  return "0x" + bytesToHex(rlpEncode(
    [...fields, bigintBytes(v), bigintBytes(r), bigintBytes(s)]));
}
const sleepMs = (ms) => new Promise((res) => setTimeout(res, ms));
/* Serialize escrow broadcasts: one nonce stream, no double-send race.
   Lock row in claims (user_id 0), stealable after 60s if a worker died. */
async function escrowLock(db) {
  for (let i = 0; i < 20; i++) {
    const ins = await db.prepare(`INSERT OR IGNORE INTO claims
      (user_id, claim_key, created_at) VALUES (0, 'escrow_tx_lock', ?)`)
      .bind(Date.now()).run();
    if (ins.meta && ins.meta.changes === 1) return true;
    const row = await db.prepare(`SELECT created_at FROM claims
      WHERE user_id = 0 AND claim_key = 'escrow_tx_lock'`).first();
    if (row && Date.now() - row.created_at > 60000) {
      await db.prepare(`DELETE FROM claims
        WHERE user_id = 0 AND claim_key = 'escrow_tx_lock' AND created_at = ?`)
        .bind(row.created_at).run();
      continue;
    }
    await sleepMs(500);
  }
  return false;
}
async function escrowUnlock(db) {
  await db.prepare(
    "DELETE FROM claims WHERE user_id = 0 AND claim_key = 'escrow_tx_lock'").run();
}
/* Broadcast one escrow tx. Caller records the returned hash BEFORE
   polling, so a retry can check that hash instead of paying twice. */
async function escrowBroadcast(db, { to, valueWei, data, gasLimit }) {
  const esc = await escrowWallet(db);
  if (!esc) throw new Error("Marketplace escrow is not configured yet.");
  if (!(await escrowLock(db))) throw new Error("Escrow is busy — retry in a few seconds.");
  try {
    const chainIdHex = await rpcCall("eth_chainId", []);
    if (parseInt(chainIdHex, 16) !== CHAIN_ID) throw new Error("RPC is on the wrong chain.");
    let gasPrice = BigInt(await rpcCall("eth_gasPrice", [])) * 2n;
    if (gasPrice < 1000000n) gasPrice = 1000000n;
    // Nonce floor recorded in D1: lagging RPC nodes report stale counts
    // and reject the next escrow tx as a duplicate nonce (seen live).
    const stored = await db.prepare(
      "SELECT value FROM secrets WHERE key = 'market_escrow_nonce'").first();
    let nonce = Math.max(
      Number(BigInt(await rpcCall("eth_getTransactionCount", [esc.address, "pending"]))),
      stored ? Number(stored.value) || 0 : 0);
    for (let attempt = 0; attempt < 4; attempt++) {
      const raw = signLegacyTx(esc.key, { nonce, gasPrice, gasLimit,
        to, value: BigInt(valueWei || 0), data: data || "0x" });
      try {
        const hash = await rpcCall("eth_sendRawTransaction", [raw]);
        await db.prepare(`INSERT INTO secrets (key, value, created_at)
          VALUES ('market_escrow_nonce', ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = ?`)
          .bind(String(nonce + 1), Date.now(), String(nonce + 1)).run();
        return hash;
      } catch (e) {
        if (!/nonce|already known|already imported/i.test(e.rpcMessage || ""))
          throw e;
        nonce += 1; // stale node: next nonce and retry the same step
        await sleepMs(800);
      }
    }
    throw new Error("Escrow nonce conflict — retry in a few seconds.");
  } finally { await escrowUnlock(db); }
}
async function waitReceipt(txHash, tries = 10) {
  for (let i = 0; i < tries; i++) {
    const receipt = await rpcCall("eth_getTransactionReceipt", [txHash])
      .catch(() => null);
    if (receipt) return receipt;
    await sleepMs(1200);
  }
  return null;
}
/* One idempotent escrow step (release / payout / return): if a hash is
   already recorded, verify it instead of sending again. A failed tx
   clears the field so the next poke resends; a pending tx just waits. */
async function escrowStep(db, listing, field, txParams) {
  /* Re-read fresh + claim the step atomically BEFORE broadcast, so two
     concurrent settle/cancel pokes can never both pay out (audit
     19 Des: stale listing object + unguarded hash write double-paid). */
  const fresh = await db.prepare(
    "SELECT * FROM nft_market_listings WHERE id = ?").bind(listing.id).first();
  if (fresh) Object.assign(listing, fresh);
  if (listing[field] && !String(listing[field]).startsWith("claim:")) {
    const receipt = await waitReceipt(listing[field], 6);
    if (!receipt) return { pending: true, txHash: listing[field] };
    if (receipt.status === "0x1") return { ok: true, txHash: listing[field] };
    const clr = await db.prepare(`UPDATE nft_market_listings SET ${field} = NULL,
      updated_at = ? WHERE id = ? AND ${field} = ?`)
      .bind(Date.now(), listing.id, listing[field]).run();
    if (!clr.meta || clr.meta.changes !== 1)
      return { pending: true, txHash: listing[field] };
    listing[field] = null;
  }
  const claim = "claim:" + Date.now() + ":" + randomHex(8);
  let claimUpd;
  if (!listing[field]) {
    claimUpd = await db.prepare(`UPDATE nft_market_listings SET ${field} = ?,
      updated_at = ? WHERE id = ? AND ${field} IS NULL`)
      .bind(claim, Date.now(), listing.id).run();
  } else {
    /* Stale claim (crashed poke >2 min): take over only that exact value. */
    const claimAt = Number(String(listing[field]).split(":")[1]) || 0;
    if (Date.now() - claimAt < 120000) return { pending: true };
    claimUpd = await db.prepare(`UPDATE nft_market_listings SET ${field} = ?,
      updated_at = ? WHERE id = ? AND ${field} = ?`)
      .bind(claim, Date.now(), listing.id, listing[field]).run();
  }
  if (!claimUpd.meta || claimUpd.meta.changes !== 1)
    return { pending: true };
  listing[field] = claim;
  let txHash;
  try {
    txHash = await escrowBroadcast(db, txParams);
  } catch (e) {
    await db.prepare(`UPDATE nft_market_listings SET ${field} = NULL,
      updated_at = ? WHERE id = ? AND ${field} = ?`)
      .bind(Date.now(), listing.id, claim).run();
    listing[field] = null;
    throw e;
  }
  await db.prepare(`UPDATE nft_market_listings SET ${field} = ?,
    updated_at = ? WHERE id = ? AND ${field} = ?`)
    .bind(txHash, Date.now(), listing.id, claim).run();
  listing[field] = txHash;
  const receipt = await waitReceipt(txHash);
  if (!receipt) return { pending: true, txHash };
  if (receipt.status !== "0x1") {
    await db.prepare(`UPDATE nft_market_listings SET ${field} = NULL,
      error = ?, updated_at = ? WHERE id = ? AND ${field} = ?`)
      .bind(field + " tx failed on-chain", Date.now(), listing.id, txHash).run();
    listing[field] = null;
    return { failed: true, txHash };
  }
  return { ok: true, txHash };
}
function nftMarketPublic(r, userId) {
  return { id: r.id, cardId: r.card_id, tokenId: r.token_id,
    contractAddress: r.contract_address,
    series: CARD_INFO[r.card_id] ? CARD_INFO[r.card_id].pack
      : (typeof FUSION_PACK !== "undefined" ? FUSION_PACK[r.card_id] : null) || null,
    fusion: FUSION_CARDS.includes(r.card_id),
    currency: r.currency,
    price: r.currency === "aegis" ? r.price_tenths / 10 : fmtScaled(r.price_wei, 18),
    priceTenths: r.price_tenths, priceWei: r.price_wei,
    status: r.status, seller: r.seller_name || null,
    sellerWallet: r.seller_wallet, mine: userId ? r.seller_id === userId : false,
    buyerWallet: r.buyer_wallet, escrowTxHash: r.escrow_tx_hash,
    payTxHash: r.pay_tx_hash, releaseTxHash: r.release_tx_hash,
    payoutTxHash: r.payout_tx_hash, returnTxHash: r.return_tx_hash,
    fee: r.currency === "aegis"
      ? (r.fee_tenths == null ? null : r.fee_tenths / 10)
      : (r.fee_wei == null ? null : fmtScaled(r.fee_wei, 18)),
    sellerNet: r.currency === "aegis"
      ? (r.seller_net_tenths == null ? null : r.seller_net_tenths / 10)
      : (r.seller_net_wei == null ? null : fmtScaled(r.seller_net_wei, 18)),
    createdAt: r.created_at, soldAt: r.sold_at, cancelledAt: r.cancelled_at,
    reserveExpiresAt: r.reserve_expires_at, error: r.error };
}
async function expireStaleNftListings(db) {
  const now = Date.now();
  await db.prepare(`UPDATE nft_market_listings SET status = 'expired',
    updated_at = ? WHERE status = 'awaiting_escrow' AND created_at < ?`)
    .bind(now, now - NFT_MARKET_LIST_TTL_MS).run();
  // Unpaid zkLTC reservation lapses back to open for the next buyer.
  await db.prepare(`UPDATE nft_market_listings SET status = 'open',
    buyer_id = NULL, buyer_wallet = NULL, reserved_at = NULL,
    reserve_expires_at = NULL, updated_at = ?
    WHERE status = 'reserved' AND pay_tx_hash IS NULL
      AND reserve_expires_at < ?`).bind(now, now).run();
}
async function activeNftListing(db, contract, tokenId) {
  return db.prepare(`SELECT * FROM nft_market_listings
    WHERE contract_address = ? AND token_id = ?
      AND status IN ('awaiting_escrow','open','reserved',
                     'sold_pending_release','returning')`)
    .bind(contract, tokenId).first();
}
/* Move the collection record to the buyer so Collection / holder /
   burn follow the NFT. Provenance stays in the ledger + listing row. */
async function transferNftRecord(db, listing) {
  const upd = await db.prepare(`UPDATE mint_vouchers
    SET user_id = ?, wallet = ?
    WHERE token_id = ? AND status = 'confirmed'
      AND COALESCE(contract_address, ?) = ?`)
    .bind(listing.buyer_id, listing.buyer_wallet, listing.token_id,
      CONTRACT_ADDRESS, listing.contract_address).run();
  if (!upd.meta || upd.meta.changes !== 1) {
    await db.prepare(`INSERT OR IGNORE INTO mint_vouchers
      (user_id, wallet, card_id, nonce, expiry, signature, status,
       tx_hash, token_id, created_at, confirmed_at, contract_address)
      VALUES (?, ?, ?, ?, ?, 'marketplace-sale', 'confirmed', ?, ?, ?, ?, ?)`)
      .bind(listing.buyer_id, listing.buyer_wallet, listing.card_id,
        "mkt_" + listing.id, Date.now(), listing.release_tx_hash,
        listing.token_id, Date.now(), Date.now(), listing.contract_address).run();
  }
}
/* Settle a paid sale: release NFT escrow -> buyer, pay seller (zkLTC
   from escrow; AEGIS ledger credit), fee to pool, finalize once.
   Every step is recorded + idempotent, so poking settle again after
   a timeout/RPC failure can never double-pay or double-release. */
async function settleNftSale(db, listing) {
  const esc = await escrowWallet(db);
  if (!esc) return { error: "Marketplace escrow is not configured yet.", status: 503 };
  if (listing.status === "sold") return { ok: true, already: true, listing };
  if (listing.status !== "sold_pending_release")
    return { error: "This listing is not awaiting settlement.", status: 409 };
  try {
    const rel = await escrowStep(db, listing, "release_tx_hash", {
      to: listing.contract_address, valueWei: 0n, gasLimit: 200000,
      data: transferFromData(esc.address, listing.buyer_wallet, listing.token_id) });
    if (rel.pending) return { pending: true, listing,
      error: "NFT release is mining — tap again in a few seconds. Do not pay again." };
    if (rel.failed) return { error: "NFT release failed on-chain — tap again to retry. Your payment is held safely in escrow.", status: 502 };
    if (listing.currency === "zkltc") {
      const pay = await escrowStep(db, listing, "payout_tx_hash", {
        to: listing.seller_wallet, valueWei: BigInt(listing.seller_net_wei),
        data: "0x", gasLimit: 100000 });
      if (pay.pending) return { pending: true, listing,
        error: "Seller payout is mining — tap again in a few seconds." };
      if (pay.failed) return { error: "Seller payout failed on-chain — tap again to retry.", status: 502 };
    }
  } catch (e) {
    await db.prepare(`UPDATE nft_market_listings SET error = ?, updated_at = ?
      WHERE id = ?`).bind(String((e && (e.rpcMessage || e.message)) || e).slice(0, 200),
        Date.now(), listing.id).run();
    return { error: "Settlement could not reach the chain — tap again shortly. Payment is held in escrow, do not pay again.", status: 502 };
  }
  // Finalize exactly once: only the winner credits AEGIS + writes ledgers.
  const fin = await db.prepare(`UPDATE nft_market_listings
    SET status = 'sold', sold_at = ?, error = NULL, updated_at = ?
    WHERE id = ? AND status = 'sold_pending_release'`)
    .bind(Date.now(), Date.now(), listing.id).run();
  listing = await db.prepare("SELECT * FROM nft_market_listings WHERE id = ?")
    .bind(listing.id).first();
  if (fin.meta && fin.meta.changes === 1) {
    await transferNftRecord(db, listing);
    if (listing.currency === "aegis") {
      await db.prepare(`INSERT OR IGNORE INTO economy
        (user_id, gems, coin, token_tenths, wins, losses, rp, story, snapshot_at, updated_at)
        SELECT id, 0, 0, 0, 0, 0, 0, 0, ?, ? FROM users WHERE id = ?`)
        .bind(Date.now(), Date.now(), listing.seller_id).run();
      await adjustBalance(db, listing.seller_id, "token_tenths",
        listing.seller_net_tenths);
      await aegisReturn(db, listing.fee_tenths, "ecosystem");
    }
    const detail = { listingId: listing.id, cardId: listing.card_id,
      tokenId: listing.token_id, contract: listing.contract_address,
      currency: listing.currency,
      price: listing.currency === "aegis" ? listing.price_tenths / 10
        : fmtScaled(listing.price_wei, 18),
      fee: listing.currency === "aegis" ? listing.fee_tenths / 10
        : fmtScaled(listing.fee_wei, 18),
      sellerNet: listing.currency === "aegis" ? listing.seller_net_tenths / 10
        : fmtScaled(listing.seller_net_wei, 18),
      feePool: listing.currency === "aegis" ? "ecosystem" : "market_escrow",
      escrowTxHash: listing.escrow_tx_hash, payTxHash: listing.pay_tx_hash,
      releaseTxHash: listing.release_tx_hash,
      payoutTxHash: listing.payout_tx_hash,
      sellerId: listing.seller_id, buyerId: listing.buyer_id,
      sellerWallet: listing.seller_wallet, buyerWallet: listing.buyer_wallet };
    await ledger(db, listing.buyer_id, "nft_market_bought", detail);
    await ledger(db, listing.seller_id, "nft_market_sold", detail);
  }
  return { ok: true, listing };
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
  { version: 4, statements: [
    // SERVER-AUTHORITATIVE ECONOMY (owner order 2026-12-17): balances and
    // card ownership live in these tables, never in the client state blob.
    // AEGIS is finite: total supply is fixed at 10,000,000,000 (owner
    // decision, no mint after deploy); in-game AEGIS payouts come from the
    // treasury pool tracked in aegis_pool and reconcile to that supply.
    `CREATE TABLE IF NOT EXISTS economy (
      user_id INTEGER PRIMARY KEY, gems INTEGER NOT NULL DEFAULT 0,
      coin INTEGER NOT NULL DEFAULT 0, token_tenths INTEGER NOT NULL DEFAULT 0,
      wins INTEGER NOT NULL DEFAULT 0, losses INTEGER NOT NULL DEFAULT 0,
      rp INTEGER NOT NULL DEFAULT 0, story INTEGER NOT NULL DEFAULT 0,
      snapshot_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS cards_owned (
      user_id INTEGER NOT NULL, card_id TEXT NOT NULL, qty INTEGER NOT NULL,
      PRIMARY KEY (user_id, card_id))`,
    `CREATE TABLE IF NOT EXISTS mission_progress (
      user_id INTEGER NOT NULL, day TEXT NOT NULL, mission_id TEXT NOT NULL,
      prog INTEGER NOT NULL DEFAULT 0, claimed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, day, mission_id))`,
    `CREATE TABLE IF NOT EXISTS claims (
      user_id INTEGER NOT NULL, claim_key TEXT NOT NULL,
      created_at INTEGER NOT NULL, PRIMARY KEY (user_id, claim_key))`,
    `CREATE TABLE IF NOT EXISTS pred_bets (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
      kind TEXT NOT NULL, event_idx INTEGER NOT NULL, pick TEXT NOT NULL,
      stake INTEGER NOT NULL, holder INTEGER NOT NULL, mult REAL NOT NULL,
      chance INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'open',
      settle_after INTEGER NOT NULL, created_at INTEGER NOT NULL,
      settled_at INTEGER, result TEXT)`,
    `CREATE TABLE IF NOT EXISTS market_listings (
      id TEXT PRIMARY KEY, seller_id INTEGER NOT NULL, card_id TEXT NOT NULL,
      price INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'open',
      buyer_id INTEGER, created_at INTEGER NOT NULL, sold_at INTEGER)`,
    // AEGIS allocation (owner-approved direction 2026-12-17): fixed 10B
    // supply, closed loop. 40% ecosystem/reward, 25% prediction,
    // 15% locked liquidity, 10% treasury reserve, 10% team/dev vesting.
    // Locked pools are never issued by game endpoints.
    `CREATE TABLE IF NOT EXISTS aegis_pools (
      pool TEXT PRIMARY KEY, cap_tenths INTEGER NOT NULL,
      issued_tenths INTEGER NOT NULL DEFAULT 0)`,
    `INSERT OR IGNORE INTO aegis_pools (pool, cap_tenths, issued_tenths) VALUES
      ('ecosystem', 40000000000, 0), ('prediction', 25000000000, 0),
      ('liquidity_locked', 15000000000, 0), ('treasury_reserve', 10000000000, 0),
      ('team_vesting', 10000000000, 0)`,
    // NFT burn -> 10,000 AEGIS from ecosystem pool (owner decision).
    // Contract has no burn function yet; burn implementation is the next
    // stage. This table makes the claim once-per-tokenId when it lands.
    `CREATE TABLE IF NOT EXISTS nft_burn_claims (
      token_id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL,
      wallet TEXT NOT NULL, tx_hash TEXT, amount_tenths INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL)`,
  ]},
  { version: 5, statements: [
    // LIVE PREDICTION MARKETS (owner order 2026-12-17, Polymarket-style):
    // real global events, real prices, pari-mutuel pools, server escrow.
    `CREATE TABLE IF NOT EXISTS pred_markets (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, asset TEXT NOT NULL,
      question TEXT NOT NULL, strike REAL, open_price REAL,
      open_at INTEGER NOT NULL, close_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'open', close_price REAL,
      source TEXT, result TEXT, resolved_at INTEGER,
      meta TEXT, created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS pred_positions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
      market_id TEXT NOT NULL, pick TEXT NOT NULL, stake INTEGER NOT NULL,
      holder INTEGER NOT NULL DEFAULT 0, currency TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      payout_gems INTEGER NOT NULL DEFAULT 0,
      payout_token_tenths INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, settled_at INTEGER,
      UNIQUE(user_id, market_id))`,
    `CREATE TABLE IF NOT EXISTS price_cache (
      asset TEXT PRIMARY KEY, price REAL NOT NULL, source TEXT NOT NULL,
      fetched_at INTEGER NOT NULL, meta TEXT)`,
  ]},
  { version: 6, statements: [
    // PAID NFT GACHA (owner order 2026-12-17): zkLTC payment orders,
    // verified on-chain. pay_tx_hash UNIQUE = one payment, one order,
    // forever. Status flow: awaiting_payment -> paid -> fulfilling ->
    // fulfilled (expired only marks an unpaid order past its TTL; a
    // real payment made after order creation is still honored).
    `CREATE TABLE IF NOT EXISTS nft_gacha_orders (
      id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, wallet TEXT NOT NULL,
      kind TEXT NOT NULL, series TEXT NOT NULL, card_id TEXT,
      price_wei TEXT NOT NULL, treasury TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'awaiting_payment',
      pay_tx_hash TEXT UNIQUE, roll REAL, result_card_id TEXT,
      result_cards TEXT, voucher_id INTEGER,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      paid_at INTEGER, fulfilled_at INTEGER)`,
  ]},
  { version: 7, statements: [
    // PREDICTION STAKE = COIN (owner decision 2026-12-17 19:40 WIB):
    // new non-holder bets stake Coin, holder bonus becomes Coin 2x.
    // Existing rows keep bonus_currency 'gems' / currency 'gems' so
    // positions placed before this change settle exactly as placed.
    `ALTER TABLE pred_positions ADD COLUMN payout_coin INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE pred_positions ADD COLUMN bonus_currency TEXT NOT NULL DEFAULT 'gems'`,
    `ALTER TABLE pred_bets ADD COLUMN currency TEXT NOT NULL DEFAULT 'gems'`,
    `ALTER TABLE pred_bets ADD COLUMN bonus_currency TEXT NOT NULL DEFAULT 'gems'`,
    `ALTER TABLE pred_bets ADD COLUMN payout_coin INTEGER NOT NULL DEFAULT 0`,
  ]},
  { version: 8, statements: [
    // DRAGON NFT + BURN -> 10,000 AEGIS (owner decision 2026-12-17).
    // Additive only: mint_vouchers gains its contract (old rows are v1);
    // burn claims move to a NEW table keyed by (contract, token_id)
    // because tokenIds collide across the v1 and dragon contracts and
    // the v4 table's token_id-only PRIMARY KEY cannot tell them apart.
    // The v4 nft_burn_claims table is left untouched (never dropped).
    `ALTER TABLE mint_vouchers ADD COLUMN contract_address TEXT`,
    `UPDATE mint_vouchers SET contract_address = '0x82867295C582e14AaE15e4dBc60BdE340B226B09'
     WHERE contract_address IS NULL`,
    `CREATE TABLE IF NOT EXISTS nft_burn_claims_v2 (
      contract_address TEXT NOT NULL, token_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL, wallet TEXT NOT NULL, card_id TEXT,
      tx_hash TEXT, amount_tenths INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL, claimed_at INTEGER,
      PRIMARY KEY (contract_address, token_id))`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_nft_burn_claims_v2_tx
     ON nft_burn_claims_v2 (tx_hash) WHERE tx_hash IS NOT NULL`,
  ]},
  { version: 9, statements: [
    // PVP RANKED (server-authoritative): matchmaking queue, duel state,
    // and an append-only action log. Additive only; no existing table
    // or player data is touched.
    `CREATE TABLE IF NOT EXISTS pvp_queue (
      user_id INTEGER PRIMARY KEY, username TEXT NOT NULL,
      rp INTEGER NOT NULL DEFAULT 0, deck TEXT NOT NULL,
      joined_at INTEGER NOT NULL, last_seen INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS pvp_matches (
      id TEXT PRIMARY KEY, p1 INTEGER NOT NULL, p2 INTEGER NOT NULL,
      state TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'active', turn_user INTEGER,
      turn_deadline INTEGER, winner INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      finished_at INTEGER, rewarded INTEGER NOT NULL DEFAULT 0)`,
    `CREATE INDEX IF NOT EXISTS idx_pvp_matches_players
     ON pvp_matches (p1, p2, status)`,
    `CREATE TABLE IF NOT EXISTS pvp_actions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, match_id TEXT NOT NULL,
      user_id INTEGER NOT NULL, action TEXT NOT NULL,
      version_after INTEGER NOT NULL, created_at INTEGER NOT NULL)`,
  ]},
  { version: 10, statements: [
    // NFT MARKETPLACE (testnet escrow): one row per listing, full money
    // trail. Additive only. Status flow:
    // awaiting_escrow -> open -> (reserved ->) sold_pending_release
    // -> sold | cancelled | expired. escrow/pay tx hashes are UNIQUE =
    // one transaction can never fund or list two sales.
    `CREATE TABLE IF NOT EXISTS nft_market_listings (
      id TEXT PRIMARY KEY, seller_id INTEGER NOT NULL,
      seller_wallet TEXT NOT NULL, contract_address TEXT NOT NULL,
      token_id INTEGER NOT NULL, card_id TEXT NOT NULL,
      currency TEXT NOT NULL, price_tenths INTEGER, price_wei TEXT,
      status TEXT NOT NULL DEFAULT 'awaiting_escrow',
      escrow_tx_hash TEXT UNIQUE, buyer_id INTEGER, buyer_wallet TEXT,
      pay_tx_hash TEXT UNIQUE, release_tx_hash TEXT, payout_tx_hash TEXT,
      return_tx_hash TEXT, fee_tenths INTEGER, fee_wei TEXT,
      seller_net_tenths INTEGER, seller_net_wei TEXT,
      reserved_at INTEGER, reserve_expires_at INTEGER,
      error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      sold_at INTEGER, cancelled_at INTEGER)`,
    // At most one ACTIVE listing per NFT, enforced by the database.
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_nft_market_active
     ON nft_market_listings (contract_address, token_id)
     WHERE status IN ('awaiting_escrow','open','reserved',
                      'sold_pending_release','returning')`,
    `CREATE INDEX IF NOT EXISTS idx_nft_market_status
     ON nft_market_listings (status, created_at)`,
  ]},
  { version: 11, statements: [
    // AEGIS WITHDRAWALS (owner order 2026-12-17): ledger debit -> on-chain
    // transfer from treasury to the linked wallet. One row per attempt,
    // idempotency_key UNIQUE per user = a retried tap can never debit or
    // pay twice; tx_hash UNIQUE = one chain tx settles one withdrawal.
    // Status: pending -> sent -> confirmed | refunded | rejected.
    // Additive only; no existing table or player data is touched.
    `CREATE TABLE IF NOT EXISTS aegis_withdrawals (
      id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, wallet TEXT NOT NULL,
      amount_tenths INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      debited INTEGER NOT NULL DEFAULT 0, tx_hash TEXT UNIQUE,
      idempotency_key TEXT NOT NULL, day TEXT NOT NULL, error TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      UNIQUE(user_id, idempotency_key))`,
    `CREATE INDEX IF NOT EXISTS idx_aegis_withdrawals_user
     ON aegis_withdrawals (user_id, created_at)`,
  ]},
  { version: 12, statements: [
    // ARENA PLAYMAT THEMES (owner order 2026-12-17): cosmetic per-side
    // arena backgrounds bought with Coin in the Shop, permanent per
    // account. Your theme shows on YOUR half of the table, the
    // opponent's theme on theirs. Additive only.
    `CREATE TABLE IF NOT EXISTS playmats_owned (
      user_id INTEGER NOT NULL, mat_id TEXT NOT NULL,
      equipped INTEGER NOT NULL DEFAULT 0, bought_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, mat_id))`,
  ]},
  { version: 13, statements: [
    // COIN GACHA PITY (owner order 2026-12-18): per-account counter of
    // Coin packs opened without a UR. At 30, the next Coin pack/box is
    // guaranteed a UR and the counter resets; any UR resets it too.
    // NFT (zkLTC) gacha is untouched. Additive only.
    `CREATE TABLE IF NOT EXISTS gacha_pity (
      user_id INTEGER PRIMARY KEY,
      counter INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL)`,
  ]},
  { version: 14, statements: [
    // D1 ROWS-READ OPTIMIZATION (2026-12-18: 77% of the 5M/day free
    // rows_read budget burned by polling full scans). Indexes only —
    // no table or player data is touched, gameplay unchanged.
    // syncMirror/history read transactions by (user_id, kind) on
    // nearly every economy response; without this it scanned the
    // whole ledger every time.
    `CREATE INDEX IF NOT EXISTS idx_transactions_user_kind
     ON transactions (user_id, kind, id)`,
    // Prediction polling (markets every few seconds per viewer):
    // pools per market, my positions, stuck-settle sweep.
    `CREATE INDEX IF NOT EXISTS idx_pred_positions_market
     ON pred_positions (market_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_pred_positions_user
     ON pred_positions (user_id, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_pred_positions_status
     ON pred_positions (status, market_id)`,
    `CREATE INDEX IF NOT EXISTS idx_pred_markets_status_close
     ON pred_markets (status, close_at)`,
    `CREATE INDEX IF NOT EXISTS idx_pred_markets_status_resolved
     ON pred_markets (status, resolved_at)`,
    // PvP long-poll queue/state checks + player-duel listing.
    `CREATE INDEX IF NOT EXISTS idx_pvp_matches_p1
     ON pvp_matches (p1, status, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_pvp_matches_p2
     ON pvp_matches (p2, status, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_pvp_matches_status_created
     ON pvp_matches (status, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_pvp_matches_status_finished
     ON pvp_matches (status, finished_at)`,
    `CREATE INDEX IF NOT EXISTS idx_pvp_queue_fresh
     ON pvp_queue (last_seen, joined_at)`,
    // Marketplace / gacha / holder checks by owner.
    `CREATE INDEX IF NOT EXISTS idx_market_listings_status
     ON market_listings (status, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_market_listings_seller
     ON market_listings (seller_id, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_mint_vouchers_user
     ON mint_vouchers (user_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_nft_gacha_orders_user
     ON nft_gacha_orders (user_id, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_nft_market_seller
     ON nft_market_listings (seller_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_pred_bets_user
     ON pred_bets (user_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_user
     ON sessions (user_id)`,
  ]},
  { version: 15, statements: [
    // FUSION NFT ECONOMY (Bos 19 Des): combine order burns the 2 exact
    // material UR NFTs on-chain + 100 Coin, 100% success, 1 Fusion NFT
    // voucher. Reservations make a material NFT single-use across all
    // orders; material burns are unique per (contract, token) and per
    // tx forever. Prediction bonus multiplier is recorded at bet time
    // (Fusion holder 4x, ordinary holder 2x; old rows default 2x).
    // Additive only; no existing table or player data is touched.
    `CREATE TABLE IF NOT EXISTS fusion_combine_orders (
      id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, wallet TEXT NOT NULL,
      fusion_card_id TEXT NOT NULL,
      mat1_contract TEXT NOT NULL, mat1_token_id INTEGER NOT NULL,
      mat1_card_id TEXT NOT NULL, mat1_burn_tx TEXT,
      mat2_contract TEXT NOT NULL, mat2_token_id INTEGER NOT NULL,
      mat2_card_id TEXT NOT NULL, mat2_burn_tx TEXT,
      coin_cost INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'awaiting_burns',
      voucher_id INTEGER, completed_token_id INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_fusion_orders_user
     ON fusion_combine_orders (user_id, status, created_at)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_fusion_orders_voucher
     ON fusion_combine_orders (voucher_id) WHERE voucher_id IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS fusion_material_reservations (
      contract_address TEXT NOT NULL, token_id INTEGER NOT NULL,
      order_id TEXT NOT NULL, slot INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (contract_address, token_id))`,
    `CREATE TABLE IF NOT EXISTS fusion_material_burns (
      contract_address TEXT NOT NULL, token_id INTEGER NOT NULL,
      order_id TEXT NOT NULL, card_id TEXT NOT NULL,
      tx_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
      PRIMARY KEY (contract_address, token_id))`,
    `ALTER TABLE pred_positions ADD COLUMN bonus_mult INTEGER NOT NULL DEFAULT 2`,
    `ALTER TABLE pred_bets ADD COLUMN bonus_mult INTEGER NOT NULL DEFAULT 2`,
  ]},
  { version: 16, statements: [
    // FUSION COST AEGIS (Bos 19 Des): new orders pay 1,000 AEGIS
    // (token_tenths) instead of 100 Coin. Old orders keep
    // cost_currency='coin' + coin_cost, so cancel still refunds the
    // exact currency they paid. aegis_settled flips once both
    // materials are burned (irreversible): only then does the escrowed
    // AEGIS return to the ecosystem pool, so cancel-before-burn can
    // always refund in full. Additive only.
    `ALTER TABLE fusion_combine_orders ADD COLUMN cost_currency TEXT NOT NULL DEFAULT 'coin'`,
    `ALTER TABLE fusion_combine_orders ADD COLUMN aegis_cost_tenths INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE fusion_combine_orders ADD COLUMN aegis_settled INTEGER NOT NULL DEFAULT 0`,
  ]},
  { version: 17, statements: [
    // PVP REWARD ATOMIC (Bos 19 Des): one payment row per (match, player)
    // inserted in the SAME D1 batch as the match-finish update, balances,
    // RP, missions, free-Coin cap and ledger. Crash mid-batch rolls back
    // everything; retry can never double-pay (PK) or half-pay.
    `CREATE TABLE IF NOT EXISTS pvp_reward_payments (
      match_id TEXT NOT NULL, user_id INTEGER NOT NULL,
      batch_id TEXT NOT NULL,
      gems INTEGER NOT NULL CHECK (gems >= 0),
      coin INTEGER NOT NULL CHECK (coin >= 0),
      rp INTEGER NOT NULL CHECK (rp >= 0),
      win INTEGER NOT NULL, mode TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (match_id, user_id))`,
  ]},
  { version: 18, statements: [
    // ORDINARY FUSION OWNERSHIP (Bos 19 Des 22:48): Fusion cards are
    // pulled from Coin packs of their series, not free for everyone.
    // Separate from cards_owned so a Fusion can never enter the main
    // deck, marketplace card listings, or Combine by accident. Qty
    // above 1 is a duplicate (Extra Deck still holds exactly one).
    // Additive only; existing accounts start with no ordinary Fusion
    // unless a Fusion NFT unlocks it at read time.
    `CREATE TABLE IF NOT EXISTS fusion_cards_owned (
      user_id INTEGER NOT NULL, card_id TEXT NOT NULL,
      qty INTEGER NOT NULL DEFAULT 0 CHECK (qty >= 0),
      obtained_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, card_id))`,
    `CREATE INDEX IF NOT EXISTS idx_fusion_cards_owned_user
     ON fusion_cards_owned (user_id, qty)`,
  ]},
];

let schemaReady = null;
async function ensureSchema(db) {
  if (schemaReady) return schemaReady;
  schemaReady = ensureSchemaOnce(db).catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}
async function ensureSchemaOnce(db) {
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


/* ---------- AEGIS withdraw: ledger -> linked on-chain wallet ----------
   Flow: validate (linked wallet only, min, daily cap, one in flight)
   -> pre-check treasury key + on-chain pool -> insert row (idempotent)
   -> debit ledger (atomic, never negative) -> broadcast ERC-20
   transfer from treasury -> record tx hash -> verify receipt.
   Any send failure after the debit refunds the ledger automatically
   (append-only ledger entry), so player AEGIS can never vanish.
   Withdrawn AEGIS stays counted as issued in aegis_pools: it moved
   from the game ledger to the player's wallet, it was not un-issued,
   so the pool can never re-issue the same AEGIS twice. */
function wdParseTenths(amount) {
  if (typeof amount === "string") {
    const s = amount.trim();
    if (!/^\d+(\.\d)?$/.test(s)) return null;
    const [whole, frac = "0"] = s.split(".");
    return Number(whole) * 10 + Number(frac);
  }
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) return null;
  const t = Math.round(n * 10);
  return Math.abs(n * 10 - t) < 1e-9 ? t : null;
}
async function treasuryWallet(db) {
  const row = await db.prepare(
    "SELECT value FROM secrets WHERE key = 'treasury_key'").first()
    .catch(() => null);
  if (!row || !row.value) return null;
  const address = privKeyToAddress(row.value);
  if (!address || address.toLowerCase() !== TREASURY_ADDRESS.toLowerCase())
    return null;
  return { key: row.value, address: address.toLowerCase() };
}
/* Minimal RLP + EIP-155 legacy tx signing with the existing ECDSA
   (wd-prefixed so this stays independent of other signing helpers). */
function wdRlp(item) {
  if (Array.isArray(item)) {
    const payload = item.map(wdRlp);
    const total = payload.reduce((a, p) => a + p.length, 0);
    const head = total < 56 ? Uint8Array.from([0xc0 + total])
      : Uint8Array.from([0xf7 + total.toString(16).padStart(2, "0").length / 2,
          ...hexToBytes(total.toString(16).padStart(2, "0"))]);
    const out = new Uint8Array(head.length + total);
    out.set(head); let off = head.length;
    for (const p of payload) { out.set(p, off); off += p.length; }
    return out;
  }
  const bytes = item;
  if (bytes.length === 1 && bytes[0] < 0x80) return bytes;
  if (bytes.length < 56)
    return Uint8Array.from([0x80 + bytes.length, ...bytes]);
  const lenHex = bytes.length.toString(16).padStart(2, "0");
  return Uint8Array.from([0xb7 + lenHex.length / 2, ...hexToBytes(lenHex), ...bytes]);
}
function wdBigintBytes(v) {
  let n = BigInt(v);
  if (n === 0n) return new Uint8Array(0);
  let hex = n.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  return hexToBytes(hex);
}
function wdSignLegacyTx(privHex, { nonce, gasPrice, gasLimit, to, value, data }) {
  const fields = [wdBigintBytes(nonce), wdBigintBytes(gasPrice),
    wdBigintBytes(gasLimit), hexToBytes(to), wdBigintBytes(value),
    hexToBytes(data || "0x")];
  const unsigned = wdRlp([...fields, wdBigintBytes(CHAIN_ID),
    new Uint8Array(0), new Uint8Array(0)]);
  const sig = signDigest(privHex, keccak256(unsigned));
  const r = BigInt("0x" + sig.slice(2, 66)), s = BigInt("0x" + sig.slice(66, 130));
  const recId = parseInt(sig.slice(130, 132), 16) - 27;
  const v = BigInt(CHAIN_ID) * 2n + 35n + BigInt(recId);
  return "0x" + bytesToHex(wdRlp(
    [...fields, wdBigintBytes(v), wdBigintBytes(r), wdBigintBytes(s)]));
}
const wdSleep = (ms) => new Promise((res) => setTimeout(res, ms));
/* Serialize treasury broadcasts: one nonce stream, no double-send.
   Lock row in claims (user_id 0), stealable after 60s if a worker died. */
async function wdLock(db) {
  for (let i = 0; i < 20; i++) {
    const ins = await db.prepare(`INSERT OR IGNORE INTO claims
      (user_id, claim_key, created_at) VALUES (0, 'treasury_tx_lock', ?)`)
      .bind(Date.now()).run();
    if (ins.meta && ins.meta.changes === 1) return true;
    const row = await db.prepare(`SELECT created_at FROM claims
      WHERE user_id = 0 AND claim_key = 'treasury_tx_lock'`).first();
    if (row && Date.now() - row.created_at > 60000) {
      await db.prepare(`DELETE FROM claims
        WHERE user_id = 0 AND claim_key = 'treasury_tx_lock' AND created_at = ?`)
        .bind(row.created_at).run();
      continue;
    }
    await wdSleep(500);
  }
  return false;
}
async function wdUnlock(db) {
  await db.prepare(
    "DELETE FROM claims WHERE user_id = 0 AND claim_key = 'treasury_tx_lock'").run();
}
async function wdWaitReceipt(txHash, tries = 20) {
  for (let i = 0; i < tries; i++) {
    const receipt = await rpcCall("eth_getTransactionReceipt", [txHash])
      .catch(() => null);
    if (receipt) return receipt;
    await wdSleep(1500);
  }
  return null;
}
function wdPublic(r) {
  return { id: r.id, amount: r.amount_tenths / 10, wallet: r.wallet,
    status: r.status, txHash: r.tx_hash, error: r.error,
    createdAt: r.created_at, updatedAt: r.updated_at };
}
async function wdInfo(db, userId) {
  const row = await db.prepare(
    `SELECT COALESCE(SUM(amount_tenths),0) AS used FROM aegis_withdrawals
     WHERE user_id = ? AND day = ? AND status IN ('pending','sent','confirmed')`)
    .bind(userId, serverDay()).first();
  const used = row ? row.used : 0;
  return { min: AEGIS_WITHDRAW_MIN_TENTHS / 10,
    dailyCap: AEGIS_WITHDRAW_DAILY_CAP_TENTHS / 10,
    withdrawnToday: used / 10,
    remainingToday: Math.max(0, AEGIS_WITHDRAW_DAILY_CAP_TENTHS - used) / 10,
    gasPayer: "game treasury (testnet)", network: "LitVM LiteForge testnet" };
}
/* Refund a debited withdrawal exactly once (status guard is atomic). */
async function wdRefund(db, row, reason) {
  const upd = await db.prepare(
    `UPDATE aegis_withdrawals SET status = 'refunded', error = ?, updated_at = ?
     WHERE id = ? AND status IN ('pending','sent') AND debited = 1`)
    .bind(reason, Date.now(), row.id).run();
  if (upd.meta && upd.meta.changes === 1) {
    await adjustBalance(db, row.user_id, "token_tenths", row.amount_tenths);
    await ledger(db, row.user_id, "aegis_withdraw_refund",
      { withdrawId: row.id, amount: row.amount_tenths / 10,
        wallet: row.wallet, reason });
    row.status = "refunded"; row.error = reason;
  }
  return row;
}
async function wdConfirm(db, row) {
  const upd = await db.prepare(
    `UPDATE aegis_withdrawals SET status = 'confirmed', updated_at = ?
     WHERE id = ? AND status IN ('pending','sent')`)
    .bind(Date.now(), row.id).run();
  if (upd.meta && upd.meta.changes === 1) {
    await ledger(db, row.user_id, "aegis_withdraw_confirmed",
      { withdrawId: row.id, amount: row.amount_tenths / 10,
        wallet: row.wallet, txHash: row.tx_hash });
    row.status = "confirmed";
  }
  return row;
}
/* Verify a sent withdrawal against the chain (resume path). */
async function wdResume(db, row, tries = 3) {
  if (row.status !== "sent" || !row.tx_hash) return row;
  const receipt = await wdWaitReceipt(row.tx_hash, tries);
  if (!receipt) return row;
  if (receipt.status === "0x1") return wdConfirm(db, row);
  return wdRefund(db, row, "On-chain transfer failed; AEGIS returned.");
}
/* Broadcast the treasury transfer for a debited row, then verify.
   The tx hash is computed locally BEFORE sending and recorded first,
   so an ambiguous RPC error can be resolved by looking the hash up
   instead of paying twice or refunding a payment that landed. */
async function wdProcess(db, row) {
  const treasury = await treasuryWallet(db);
  if (!treasury)
    return wdRefund(db, row, "Withdrawals are not configured yet; AEGIS returned.");
  if (!(await wdLock(db)))
    return row; // stays pending; a retry resumes it
  /* Re-read inside the lock: a concurrent resume may already have sent
     (audit 19 Des: stale row double-broadcast treasury transfer). */
  const freshRow = await db.prepare(
    "SELECT * FROM aegis_withdrawals WHERE id = ?").bind(row.id).first();
  if (freshRow) Object.assign(row, freshRow);
  if (row.status === "confirmed" || row.status === "refunded") {
    await wdUnlock(db);
    return row;
  }
  let txHash = row.tx_hash;
  try {
    if (!txHash) {
      const chainIdHex = await rpcCall("eth_chainId", []);
      if (parseInt(chainIdHex, 16) !== CHAIN_ID)
        throw new Error("RPC is on the wrong chain.");
      const nonce = Number(BigInt(await rpcCall(
        "eth_getTransactionCount", [treasury.address, "pending"])));
      let gasPrice = BigInt(await rpcCall("eth_gasPrice", [])) * 2n;
      if (gasPrice < 1000000n) gasPrice = 1000000n;
      const amountWei = BigInt(row.amount_tenths) * (10n ** 17n);
      const data = AEGIS_TRANSFER_SELECTOR +
        row.wallet.toLowerCase().replace("0x", "").padStart(64, "0") +
        amountWei.toString(16).padStart(64, "0");
      const raw = wdSignLegacyTx(treasury.key, { nonce, gasPrice,
        gasLimit: 200000, to: AEGIS_TOKEN_ADDRESS, value: 0n, data });
      txHash = "0x" + bytesToHex(keccak256(hexToBytes(raw)));
      const cas = await db.prepare(
        `UPDATE aegis_withdrawals SET tx_hash = ?, status = 'sent', updated_at = ?
         WHERE id = ? AND status = 'pending' AND tx_hash IS NULL`)
        .bind(txHash, Date.now(), row.id).run();
      if (!cas.meta || cas.meta.changes !== 1) {
        /* Someone else already sent: never broadcast ours. */
        const cur = await db.prepare(
          "SELECT * FROM aegis_withdrawals WHERE id = ?").bind(row.id).first();
        await wdUnlock(db);
        return cur || row;
      }
      row.tx_hash = txHash; row.status = "sent";
      try {
        await rpcCall("eth_sendRawTransaction", [raw]);
      } catch (sendErr) {
        const found = await rpcCall("eth_getTransactionByHash", [txHash])
          .catch(() => null);
        if (!found) throw sendErr;
      }
    }
  } catch (e) {
    await wdUnlock(db);
    return wdRefund(db, row,
      "Could not send on-chain; AEGIS returned to your in-game balance.");
  }
  await wdUnlock(db);
  const receipt = await wdWaitReceipt(txHash, 20);
  if (!receipt) return row; // sent, still confirming; history resumes it
  if (receipt.status === "0x1") return wdConfirm(db, row);
  return wdRefund(db, row, "On-chain transfer failed; AEGIS returned.");
}

/* ---------- ledger ---------- */
async function ledger(db, userId, kind, detail) {
  await db.prepare("INSERT INTO transactions (user_id, kind, detail, created_at) VALUES (?, ?, ?, ?)")
    .bind(userId, kind, JSON.stringify(detail), Date.now()).run();
}

/* ---------- arena playmat themes (Coin sink, cosmetic) ---------- */
const PLAYMATS = { marble: 500, forge: 800, cosmic: 1200 }; // Coin prices
async function playmatState(db, userId) {
  try {
    const rows = await db.prepare(
      "SELECT mat_id, equipped FROM playmats_owned WHERE user_id = ?")
      .bind(userId).all();
    const owned = [], equipped = { v: null };
    for (const r of rows.results || []) {
      if (!Object.hasOwn(PLAYMATS, r.mat_id)) continue;
      owned.push(r.mat_id);
      if (r.equipped) equipped.v = r.mat_id;
    }
    return { owned, equipped: equipped.v };
  } catch (e) { return { owned: [], equipped: null }; } // pre-v12 database
}
async function playmatEquipped(db, userId) {
  if (!userId || userId <= 0) return "cosmic"; // AEGIS Bot wears Cosmic Void
  return (await playmatState(db, userId)).equipped;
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
  for (const field of ["owned", "deck", "extra"]) {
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
    `SELECT u.id, u.username, u.state, u.legacy_claimed_at, u.created_at FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`)
    .bind(await sha256(m[1]), Date.now()).first();
  return row || null;
}


/* ---------- SERVER-AUTHORITATIVE ECONOMY ----------
   Owner order 2026-12-17 (security first): Gems/Coin/$AEGIS balances and
   card ownership are decided ONLY here. The client state blob is a mirror
   for display + non-economy progress (deck layout, settings, profile).
   PUT /api/state ignores every economy field.
   AEGIS: total supply fixed at 10,000,000,000, no mint after deploy
   (owner decision 2026-12-17). In-game AEGIS is issued from the finite
   treasury pool (aegis_pool.issued_tenths) and returns to it when spent
   in-game, so sum(player AEGIS) + pool remainder reconciles to supply.
   The AEGIS token contract itself is NOT deployed yet. */
const AEGIS_TOTAL_SUPPLY = 10000000000;
const AEGIS_SUPPLY_TENTHS = AEGIS_TOTAL_SUPPLY * 10;
const HOLDER_AEGIS_GRANT_TENTHS = 5000; // 500 AEGIS, once, from ecosystem pool
const NFT_BURN_AEGIS_TENTHS = 100000; // 10,000 AEGIS per burned UR NFT
const FUSION_BURN_AEGIS_TENTHS = 250000; // 25,000 AEGIS per burned Fusion NFT (Bos 19 Des)
const PRED_FEE_PCT = 5; // prediction fee returns to the pool
const AEGIS_ALLOCATION = { ecosystem: 40, prediction: 25, liquidity_locked: 15,
                           treasury_reserve: 10, team_vesting: 10 };
const CARD_POOL = [
  ["hydra","UR","myth"],["fenrir","UR","myth"],["medusa","SR","myth"],["cerberus","UR","myth"],
  ["minotaur","R","myth"],["pegasus","R","myth"],["griffin","R","myth"],["sphinx","R","myth"],
  ["harpy","R","myth"],["ritelabyrinth","SR","myth"],["wratholympus","SR","myth"],["shattersnare","R","myth"],
  ["ambrosia","R","myth"],["oracledelphi","R","myth"],["mirrormedusa","SR","myth"],["sealfates","SR","myth"],
  ["webarachne","R","myth"],["curselabyrinth","R","myth"],["fieldmyth","SR","myth"],["counterfieldmyth","SR","myth"],
  ["callancestors","SR","myth"],["gravelanternwisp","R","myth"],
  ["zeus","UR","gods"],["odin","UR","gods"],["poseidon","UR","gods"],["hades","SR","gods"],
  ["athena","R","gods"],["ares","R","gods"],["artemis","R","gods"],["anubis","R","gods"],
  ["amaterasu","R","gods"],["ritepantheon","SR","gods"],["divinethunderbolt","SR","gods"],
  ["banishomen","R","gods"],["blessingathena","R","gods"],["nectargods","R","gods"],
  ["mirroraegis","SR","gods"],["decreefate","SR","gods"],["chainshades","R","gods"],["cursetartarus","R","gods"],["fieldgods","SR","gods"],["counterfieldgods","SR","gods"],
  ["veilfallenstar","SR","gods"],["moonlitshackles","SR","gods"],
  ["aurelion","UR","dragon"],["voidragon","UR","dragon"],["voltragon","UR","dragon"],["aurorawing","SR","dragon"],
  ["nerion","R","dragon"],["thornwyrm","R","dragon"],["dunefang","R","dragon"],["pyrewing","R","dragon"],
  ["emberwhelp","R","dragon"],["riteofdawn","SR","dragon"],["dragonfirejudgment","SR","dragon"],
  ["shatterthechain","R","dragon"],["scaleancients","R","dragon"],["calldragonwood","R","dragon"],
  ["mirrordragonglass","SR","dragon"],["voidscaledecree","SR","dragon"],["lotussnare","R","dragon"],
  ["fallingstarcurse","R","dragon"],["fielddragon","SR","dragon"],["counterfielddragon","SR","dragon"],
  ["piercingwarhorn","R","dragon"],["twinemberservants","SR","dragon"],
  ["aegisprime","UR","mecha"],["voidreaper","UR","mecha"],["stormtitan","UR","mecha"],["prismara","SR","mecha"],
  ["hydrojuggernaut","R","mecha"],["thornmech","R","mecha"],["dunestriker","R","mecha"],["pyrejet","R","mecha"],
  ["emberbot","R","mecha"],["riteofforge","SR","mecha"],["orbitaljudgment","SR","mecha"],
  ["shattercircuit","R","mecha"],["titanplating","R","mecha"],["callforge","R","mecha"],
  ["mirrormech","SR","mecha"],["voidcircuitdecree","SR","mecha"],["magnetsnare","R","mecha"],
  ["orbitalcurse","R","mecha"],["fieldmecha","SR","mecha"],["counterfieldmecha","SR","mecha"],
  ["sealedtome","R","mecha"],["mirrorbackgolem","SR","mecha"],
];
const CARD_INFO = Object.fromEntries(CARD_POOL.map(([id, rar, pack]) => [id, { rar, pack }]));
/* Limit deck per kartu (8 kartu inti): 5 kartu Limit 2, sisanya 3.
   Ditegakkan PUT /api/state dan deck PvP. Duplicate-burn keep tetap 3 (ekonomi tidak berubah). */
const CARD_LIMITS = { veilfallenstar: 2, callancestors: 2,
  moonlitshackles: 2, mirrorbackgolem: 2, twinemberservants: 2 };
function cardLimit(id) { return CARD_LIMITS[id] || 3; }
/* Pasangan Ritual per seri (Mat 20 Des): Ritual Monster tanpa Ritual
   Spell pasangannya adalah kartu mati di deck (Fenrir tanpa Rite of
   the Ancient Labyrinth). Repair deck lama aman: pasangan yang
   dimiliki dimasukkan (deck penuh: ganti satu kopi duplikat/aman),
   pasangan yang tidak dimiliki -> potongan Ritual keluar DECK saja,
   koleksi tidak pernah dihapus. */
const RITUAL_PAIRS = { fenrir: "ritelabyrinth", odin: "ritepantheon",
  aurelion: "riteofdawn", aegisprime: "riteofforge" };
function repairRitualDeck(deck, owned) {
  if (!deck || typeof deck !== "object") return deck;
  const total = () => Object.values(deck).reduce((a, b) => a + (b || 0), 0);
  const rarRank = { R: 0, SR: 1, UR: 2 };
  const ritualIds = new Set([...Object.keys(RITUAL_PAIRS),
    ...Object.values(RITUAL_PAIRS)]);
  const addPair = (id) => {
    if ((deck[id] || 0) > 0) return true;
    if (!owned || !(owned[id] > 0)) return false;
    if (total() >= 30) {
      const cand = Object.keys(deck)
        .filter((x) => deck[x] > 0 && !ritualIds.has(x))
        .sort((a, b) => ((deck[b] > 1) - (deck[a] > 1)) ||
          ((rarRank[CARD_INFO[a]?.rar] ?? 1) - (rarRank[CARD_INFO[b]?.rar] ?? 1)) ||
          a.localeCompare(b))[0];
      if (!cand) return false;
      deck[cand]--; if (!deck[cand]) delete deck[cand];
    }
    deck[id] = 1; return true;
  };
  for (const [mon, spell] of Object.entries(RITUAL_PAIRS)) {
    if ((deck[mon] || 0) > 0 && !(deck[spell] > 0) && !addPair(spell))
      delete deck[mon];
    if ((deck[spell] || 0) > 0 && !(deck[mon] > 0) && !addPair(mon))
      delete deck[spell];
  }
  return deck;
}
const PACK_COST = { normal: { 1: 17, 10: 150 }, premium: { 1: 30, 10: 400 } }; // coin (Bos 18 Des: box 150, single 17)
const PITY_LIMIT = 30; // Coin packs without UR -> next Coin pack/box guarantees UR (Bos 18 Des)
/* Bos 19 Des: Gems/Coin terlalu gampang — misi total 300 Gems +
   10 Coin/hari (200 dari 6 misi + bonus 100 Gems/10 Coin). */
const MISSIONS_DEF = [
  { id: "win", goal: 1, reward: 30 }, { id: "duel", goal: 3, reward: 40 },
  { id: "summon", goal: 8, reward: 30 }, { id: "attack", goal: 10, reward: 30 },
  { id: "spell", goal: 3, reward: 30 }, { id: "pack", goal: 2, reward: 40 },
];
const MISSION_BONUS_GEMS = 100;
const MISSION_BONUS_COIN = 10;
const CHAPTER_REWARDS = [200, 250, 300, 400, 500, 800];
const CHAPTER_CARDS = { 0: "griffin", 1: "medusa", 2: "cerberus", 3: "zeus", 4: "hades", 5: "fenrir" };
const DUEL_REWARD = { win: { gems: 100, coin: 3, rp: 0 }, lose: { gems: 30, coin: 1, rp: 0 } }; // Casual/Story: no RP — Ranked PvP only (Bos 18 Des; dipotong 19 Des)
const DUEL_REWARD_MIN_INTERVAL_MS = 30000;
const DUEL_REWARD_DAILY_CAP = 15;
const PRED_EVENTS_DEF = [
  { chance: 56, horizon: "day" }, { chance: 34, horizon: "day24" },
  { chance: 47, horizon: "week" }, { chance: 53, horizon: "day" },
  { chance: 41, horizon: "week" }, { chance: 55, horizon: "usclose" },
  { chance: 68, horizon: "quarter" }, { chance: 44, horizon: "match" },
  { chance: 38, horizon: "match" }, { chance: 46, horizon: "match" },
  { chance: 29, horizon: "season" },
];
const PRED_FIGHTER_ODDS = [1.6, 2.3, 1.55, 2.4, 1.7, 2.15];
const PRED_FIGHTER_NAMES = ["ZeusPrime", "HadesReaper", "AthenaGG", "FenrirFang", "MedusaQueen", "PoseidonX"];
const SELL_PRICE = { UR: 350, SR: 140, R: 50 }; // matches frontend sellPrice()
/* Duplicate burn (Bos 18 Des): copies ABOVE DUPE_KEEP burn for GEMS
   ONLY (owner simplified Coin-or-Gems to Gems only, dedicated Burn
   menu). Owner-approved rates R10/SR50/UR200 Gems (18 Des).
   NFT burn is separate and still pays 10,000 AEGIS. */
const DUPE_KEEP = 3;
const DUPE_BURN_RATES = { R: 10, SR: 50, UR: 200 }; // Gems per excess copy (Bos approved 18 Des)
const DUPE_BURN_DAILY_CAP = 500; // max Gems/day from duplicate burn (Bos 19 Des)
/* Exchange (owner decision 2026-12-19): Coin must stay scarce for
   premium gacha. 100 Gems = 5 Coin, 10% fee burned,
   max 1,000 Gems/day/account (= max 50 Coin/day). AEGIS->Coin: 10 = 50 Coin. */
const EXCHANGE_GEMS_COST = 100;
const EXCHANGE_GEMS_COIN = 5;
const EXCHANGE_GEMS_FEE_PCT = 10;
const EXCHANGE_GEMS_DAILY_CAP = 1000;
const EXCHANGE_AEGIS_COST_TENTHS = 100; // sell: 10 AEGIS
const EXCHANGE_AEGIS_COIN = 50;
/* Buy AEGIS with Coin (owner ask 2026-12-17 "cara beli token aegis"):
   50 Coin = 8 AEGIS from the ecosystem pool. Spread is deliberate:
   buy 6.25 Coin/AEGIS vs sell 5 Coin/AEGIS, so buy->sell round trips
   always lose Coin (no arbitrage). Daily cap anti-farming. */
const BUY_AEGIS_COIN_COST = 50;
const BUY_AEGIS_TENTHS = 80; // 8 AEGIS
const BUY_AEGIS_DAILY_CAP_TENTHS = 400; // max 40 AEGIS/day/account
/* AEGIS WITHDRAW (owner order 2026-12-17 "wd ke wallet"): in-game ledger
   AEGIS -> the account's LINKED on-chain wallet only (never a typed
   address). Sent from the testnet treasury pool wallet; the treasury
   key lives ONLY in D1 secrets (treasury_key), never in the repo and
   never returned by any endpoint. For mainnet the treasury becomes the
   owner's wallet and the signer MUST move to a Pages secret env var,
   and the on-chain AEGIS liquidity pool must be funded per allocation
   before withdrawals open to the public. Gas is paid by the treasury,
   so the player receives the full amount. */
const AEGIS_TOKEN_ADDRESS = "0x211cA1aa9c5eB62CEC0561f9c4c7688B7320deD9";
const AEGIS_WITHDRAW_MIN_TENTHS = 100;        // 10 AEGIS minimum
const AEGIS_WITHDRAW_DAILY_CAP_TENTHS = 100000; // 10,000 AEGIS/day/account
const AEGIS_TRANSFER_SELECTOR = "0xa9059cbb"; // transfer(address,uint256)

function serverDay() { return new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10); } /* hari WIB */
function rand01() { return crypto.getRandomValues(new Uint32Array(1))[0] / 4294967296; }
function clampInt(v, lo, hi) {
  const n = Math.floor(Number(v) || 0);
  return Math.max(lo, Math.min(hi, n));
}

async function ensureEconomy(db, user) {
  let econ = await db.prepare("SELECT * FROM economy WHERE user_id = ?").bind(user.id).first();
  if (econ) return econ;
  // One-time opening-balance snapshot from the pre-v4 state blob.
  // Nothing is lost or reduced: whatever the player had becomes the
  // server balance, recorded in the ledger as economy_snapshot.
  const st = JSON.parse(user.state || "{}");
  const gems = clampInt(st.gems, 0, 10000000);
  const coin = clampInt(st.coin, 0, 10000000);
  const tokenTenths = clampInt(Math.round((Number(st.token) || 0) * 10), 0, 1000000000);
  const now = Date.now();
  const ins = await db.prepare(`INSERT OR IGNORE INTO economy
    (user_id, gems, coin, token_tenths, wins, losses, rp, story, snapshot_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(user.id, gems, coin, tokenTenths, clampInt(st.wins, 0, 1000000),
      clampInt(st.losses, 0, 1000000), clampInt(st.rp, 0, 10000000),
      clampInt(st.story, 0, 100000), now, now).run();
  if (ins.meta && ins.meta.changes === 1) {
    const owned = {};
    for (const [cardId, qty] of Object.entries(st.owned || {})) {
      if (!CARD_INFO[cardId]) continue;
      const q = clampInt(qty, 0, 9999);
      if (q > 0) {
        owned[cardId] = q;
        await db.prepare("INSERT OR IGNORE INTO cards_owned (user_id, card_id, qty) VALUES (?, ?, ?)")
          .bind(user.id, cardId, q).run();
      }
    }
    if (tokenTenths > 0)
      await db.prepare(
        "UPDATE aegis_pools SET issued_tenths = issued_tenths + ? WHERE pool = 'ecosystem'")
        .bind(tokenTenths).run();
    await ledger(db, user.id, "economy_snapshot",
      { gems, coin, token: tokenTenths / 10, owned, wins: clampInt(st.wins, 0, 1000000),
        losses: clampInt(st.losses, 0, 1000000), rp: clampInt(st.rp, 0, 10000000),
        story: clampInt(st.story, 0, 100000) });
  }
  econ = await db.prepare("SELECT * FROM economy WHERE user_id = ?").bind(user.id).first();
  return econ;
}

async function loadOwned(db, userId) {
  const rows = await db.prepare("SELECT card_id, qty FROM cards_owned WHERE user_id = ? AND qty > 0")
    .bind(userId).all();
  const owned = {};
  for (const r of rows.results || []) owned[r.card_id] = r.qty;
  return owned;
}
async function adjustBalance(db, userId, field, delta) {
  if (!["gems", "coin", "token_tenths"].includes(field)) return false;
  const upd = await db.prepare(
    `UPDATE economy SET ${field} = ${field} + ?, updated_at = ? WHERE user_id = ? AND ${field} + ? >= 0`)
    .bind(delta, Date.now(), userId, delta).run();
  return !!(upd.meta && upd.meta.changes === 1);
}
async function adjustCards(db, userId, cardId, delta) {
  if (delta > 0) {
    await db.prepare(`INSERT INTO cards_owned (user_id, card_id, qty) VALUES (?, ?, ?)
      ON CONFLICT(user_id, card_id) DO UPDATE SET qty = qty + ?`)
      .bind(userId, cardId, delta, delta).run();
    return true;
  }
  const upd = await db.prepare(
    "UPDATE cards_owned SET qty = qty + ? WHERE user_id = ? AND card_id = ? AND qty + ? >= 0")
    .bind(delta, userId, cardId, delta).run();
  return !!(upd.meta && upd.meta.changes === 1);
}
async function loadFusionOwned(db, userId) {
  try {
    const rows = await db.prepare(
      "SELECT card_id, qty FROM fusion_cards_owned WHERE user_id = ? AND qty > 0")
      .bind(userId).all();
    const owned = {};
    for (const r of rows.results || [])
      if (FUSION_CARDS.includes(r.card_id)) owned[r.card_id] = r.qty;
    return owned;
  } catch (e) { return {}; } // pre-v18 database during migration
}
async function adjustFusionCards(db, userId, cardId, delta) {
  if (!FUSION_CARDS.includes(cardId)) return false;
  if (delta > 0) {
    const now = Date.now();
    await db.prepare(`INSERT INTO fusion_cards_owned
        (user_id, card_id, qty, obtained_at, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user_id, card_id) DO UPDATE
        SET qty = qty + ?, updated_at = ?`)
      .bind(userId, cardId, delta, now, now, delta, now).run();
    return true;
  }
  const upd = await db.prepare(
    `UPDATE fusion_cards_owned SET qty = qty + ?, updated_at = ?
     WHERE user_id = ? AND card_id = ? AND qty + ? >= 0`)
    .bind(delta, Date.now(), userId, cardId, delta).run();
  return !!(upd.meta && upd.meta.changes === 1);
}
/* A confirmed, unburned Fusion NFT unlocks the ordinary Fusion card
   of the same monster. Listed/escrow-held NFTs do not unlock while
   the seller no longer holds them on-chain; after a sale the buyer
   record unlocks it instead. */
async function fusionNftUnlocked(db, userId) {
  try {
    const rows = await db.prepare(
      `SELECT DISTINCT v.card_id FROM mint_vouchers v
       WHERE v.user_id = ? AND v.status = 'confirmed'
         AND v.card_id IN ('typhon','allfather','eclipsedragon','omegaforge')
         AND COALESCE(v.contract_address, ?) = ?
         AND NOT EXISTS (SELECT 1 FROM nft_burn_claims_v2 b
           WHERE b.contract_address = ? AND b.token_id = v.token_id
             AND b.status = 'credited')
         AND NOT EXISTS (SELECT 1 FROM nft_market_listings l
           WHERE l.seller_id = v.user_id
             AND l.contract_address = ?
             AND l.token_id = v.token_id
             AND l.status IN ('awaiting_escrow','open','reserved',
                              'sold_pending_release','returning'))`)
      .bind(userId, FUSION_CONTRACT_ADDRESS, FUSION_CONTRACT_ADDRESS,
        FUSION_CONTRACT_ADDRESS, FUSION_CONTRACT_ADDRESS).all();
    return (rows.results || []).map((r) => r.card_id)
      .filter((id) => FUSION_CARDS.includes(id));
  } catch (e) { return []; }
}
async function fusionExtraForUser(db, userId) {
  const [owned, nft] = await Promise.all([
    loadFusionOwned(db, userId), fusionNftUnlocked(db, userId)]);
  const unlocked = new Set([...Object.keys(owned), ...nft]);
  return FUSION_CARDS.filter((id) => unlocked.has(id));
}
/* AEGIS finite pool: issue = treasury -> player, return = player -> treasury. */
async function aegisIssue(db, tenths, pool = "ecosystem") {
  if (tenths <= 0) return true;
  const upd = await db.prepare(
    `UPDATE aegis_pools SET issued_tenths = issued_tenths + ?
     WHERE pool = ? AND issued_tenths + ? <= cap_tenths`)
    .bind(tenths, pool, tenths).run();
  return !!(upd.meta && upd.meta.changes === 1);
}
async function aegisReturn(db, tenths, pool = "ecosystem") {
  if (tenths <= 0) return;
  await db.prepare(
    "UPDATE aegis_pools SET issued_tenths = MAX(0, issued_tenths - ?) WHERE pool = ?")
    .bind(tenths, pool).run();
}
async function missionsMirror(db, userId) {
  const day = serverDay();
  const rows = await db.prepare(
    "SELECT mission_id, prog, claimed FROM mission_progress WHERE user_id = ? AND day = ?")
    .bind(userId, day).all();
  const prog = {}, claimed = {};
  let bonus = false;
  for (const r of rows.results || []) {
    if (r.mission_id === "__bonus") { bonus = !!r.claimed; continue; }
    prog[r.mission_id] = r.prog;
    if (r.claimed) claimed[r.mission_id] = true;
  }
  return { date: day, prog, claimed, bonus };
}
async function missionProgress(db, userId, missionId, add) {
  const def = MISSIONS_DEF.find((m) => m.id === missionId);
  if (!def) return;
  const day = serverDay();
  await db.prepare(`INSERT INTO mission_progress (user_id, day, mission_id, prog, claimed)
    VALUES (?, ?, ?, ?, 0) ON CONFLICT(user_id, day, mission_id)
    DO UPDATE SET prog = MIN(?, prog + ?)`)
    .bind(userId, day, missionId, Math.min(def.goal, add), def.goal, add).run();
}
/* Mirror server economy into the state blob the frontend renders.
   On-chain NFTs only: preview NFTs from the old client gacha are not
   server truth and are dropped from the mirror. */
async function syncMirror(db, user) {
  const econ = await ensureEconomy(db, user);
  // One-time starter backfill: accounts registered before the starter
  // grant existed started with 0 cards / 0 Coin (guest got both).
  const starterClaim = await db.prepare(
    "SELECT 1 AS x FROM claims WHERE user_id = ? AND claim_key = 'starter_grant'")
    .bind(user.id).first();
  if (!starterClaim) {
    const ownedNow = await loadOwned(db, user.id);
    if (Object.keys(ownedNow).length === 0) {
      const ins = await db.prepare(
        "INSERT OR IGNORE INTO claims (user_id, claim_key, created_at) VALUES (?, 'starter_grant', ?)")
        .bind(user.id, Date.now()).run();
      if (ins.meta && ins.meta.changes === 1) {
        for (const cardId of STARTER_DECK) await adjustCards(db, user.id, cardId, 1);
        await adjustBalance(db, user.id, "coin", WELCOME_COIN);
        econ.coin += WELCOME_COIN; // respons sync ini juga harus segar
        await ledger(db, user.id, "starter_grant",
          { coin: WELCOME_COIN, starterCards: STARTER_DECK.length, backfill: true });
        const st = JSON.parse(user.state || "{}");
        if (!st.deck || Object.keys(st.deck).length === 0) {
          st.deck = starterCounts();
          await db.prepare("UPDATE users SET state = ? WHERE id = ?")
            .bind(JSON.stringify(st), user.id).run();
          user.state = JSON.stringify(st);
        }
      }
    }
  }
  const owned = await loadOwned(db, user.id);
  const state = JSON.parse(user.state || "{}");
  state.gems = econ.gems; state.coin = econ.coin; state.token = econ.token_tenths / 10;
  state.owned = owned; state.wins = econ.wins; state.losses = econ.losses;
  state.rp = econ.rp; state.story = econ.story;
  try {
    const pityRow = await db.prepare(
      "SELECT counter FROM gacha_pity WHERE user_id = ?").bind(user.id).first();
    const pityCounter = Math.min(PITY_LIMIT, Math.max(0, pityRow ? pityRow.counter : 0));
    state.gachaPity = { counter: pityCounter, limit: PITY_LIMIT,
      remaining: Math.max(0, PITY_LIMIT - pityCounter), due: pityCounter >= PITY_LIMIT };
  } catch (e) { state.gachaPity = { counter: 0, limit: PITY_LIMIT, remaining: PITY_LIMIT, due: false }; }
  state.missions = await missionsMirror(db, user.id);
  // Net $AEGIS P/L from Predictions only (Sam: Profile source was wrong).
  try {
    const tx = await db.prepare(
      `SELECT COALESCE(SUM(
         (CASE WHEN kind = 'pred_settle'
               THEN COALESCE(json_extract(detail, '$.payout.token'), 0)
               ELSE COALESCE(json_extract(detail, '$.payoutToken'), 0) END)
         - COALESCE(json_extract(detail, '$.stake'), 0)), 0) AS earned
       FROM transactions WHERE user_id = ?
       AND kind IN ('pred_settle','pred_live_settle')
       AND (json_extract(detail, '$.holder') = 1
            OR json_extract(detail, '$.currency') = 'aegis')`).bind(user.id).first();
    const earned = tx ? tx.earned : 0;
    state.predAegisEarned = Math.round(earned * 10) / 10;
  } catch (e) { state.predAegisEarned = state.predAegisEarned || 0; }
  // Backfill old Activity rows that said "Fighter A/B" (Sam).
  try {
    if (Array.isArray(state.predHist) && state.predHist.some((h) => /^Fighter [AB]$/.test(h.pick || ""))) {
      for (const h of state.predHist) {
        if (!/^Fighter [AB]$/.test(h.pick || "") || !h.betId) continue;
        const bet = await db.prepare("SELECT event_idx, pick FROM pred_bets WHERE id = ?")
          .bind(h.betId).first();
        if (bet) h.pick = PRED_FIGHTER_NAMES[bet.pick === "a"
          ? Math.floor(bet.event_idx / 10) : bet.event_idx % 10] || h.pick;
      }
    }
  } catch (e) {}
  // One-time anti-brick grant for accounts made before the new starter.
  try {
    const ab = await db.prepare(
      "SELECT 1 AS x FROM claims WHERE user_id = ? AND claim_key = 'starter_antibrick_v2'")
      .bind(user.id).first();
    if (!ab) {
      const ins = await db.prepare(
        "INSERT OR IGNORE INTO claims (user_id, claim_key, created_at) VALUES (?, 'starter_antibrick_v2', ?)")
        .bind(user.id, Date.now()).run();
      if (ins.meta && ins.meta.changes === 1) {
        const ownedBefore = await loadOwned(db, user.id);
        if ((ownedBefore.pyrewing || 0) < 2) await adjustCards(db, user.id, "pyrewing", 1);
        if ((ownedBefore.pyrejet || 0) < 2) await adjustCards(db, user.id, "pyrejet", 1);
        state.owned = await loadOwned(db, user.id);
        const deckTotal = Object.values(state.deck || {}).reduce((a, b) => a + b, 0);
        if (state.deck && deckTotal <= 28) {
          if ((ownedBefore.pyrewing || 0) < 2) state.deck.pyrewing = Math.min(3, (state.deck.pyrewing || 0) + 1);
          if ((ownedBefore.pyrejet || 0) < 2) state.deck.pyrejet = Math.min(3, (state.deck.pyrejet || 0) + 1);
          await db.prepare("UPDATE users SET state = ? WHERE id = ?")
            .bind(JSON.stringify(state), user.id).run();
          user.state = JSON.stringify(state);
        }
        await ledger(db, user.id, "starter_antibrick_v2", { cards: ["pyrewing", "pyrejet"] });
      }
    }
  } catch (e) {}
  // One-time Field Spell grant (owner order): every existing account
  // that does not own a series Field Spell receives one copy of each.
  // Claim-key guarded + ledger recorded; never duplicates a Field
  // Spell the player already owns.
  try {
    const fg = await db.prepare(
      "SELECT 1 AS x FROM claims WHERE user_id = ? AND claim_key = 'field_spell_grant_v1'")
      .bind(user.id).first();
    if (!fg) {
      const ins = await db.prepare(
        "INSERT OR IGNORE INTO claims (user_id, claim_key, created_at) VALUES (?, 'field_spell_grant_v1', ?)")
        .bind(user.id, Date.now()).run();
      if (ins.meta && ins.meta.changes === 1) {
        const ownedBefore = await loadOwned(db, user.id);
        const granted = [];
        for (const cardId of FIELD_SPELL_GRANT) {
          if ((ownedBefore[cardId] || 0) < 1) {
            await adjustCards(db, user.id, cardId, 1);
            granted.push(cardId);
          }
        }
        if (granted.length) {
          state.owned = await loadOwned(db, user.id);
          // Masukkan ke deck bila masih ada ruang (maks 30).
          let deckTotal = Object.values(state.deck || {}).reduce((a, b) => a + b, 0);
          if (state.deck && deckTotal > 0) {
            for (const cardId of granted) {
              if (deckTotal >= 30) break;
              if (!state.deck[cardId]) { state.deck[cardId] = 1; deckTotal++; }
            }
            await db.prepare("UPDATE users SET state = ? WHERE id = ?")
              .bind(JSON.stringify(state), user.id).run();
            user.state = JSON.stringify(state);
          }
        }
        await ledger(db, user.id, "field_spell_grant_v1", { cards: granted });
      }
    }
  } catch (e) {}
  // Purchase history from the ledger (authoritative): every pack/box
  // and NFT gacha fulfilment, newest first. The state-blob copy raced
  // with periodic client saves and dropped entries.
  try {
    const txRows = await db.prepare(
      `SELECT kind, detail, created_at FROM transactions
       WHERE user_id = ? AND kind IN ('pack_open','nft_gacha_fulfilled',
         'exchange','buy_aegis','playmat_buy','dupe_burn')
       ORDER BY id DESC LIMIT 30`).bind(user.id).all();
    const hist = [];
    for (const r of txRows.results || []) {
      let d = {}; try { d = JSON.parse(r.detail || "{}"); } catch (e) {}
      if (r.kind === "pack_open") {
        const cards = Array.isArray(d.cards) ? d.cards : [];
        hist.push({ pack: d.pack, n: d.n, cost: d.cost, premium: !!d.premium,
          cards: cards.length, cardIds: cards,
          ur: cards.filter((id) => CARD_INFO[id] && CARD_INFO[id].rar === "UR").length,
          fusion: cards.filter((id) => FUSION_CARDS.includes(id)).length,
          at: r.created_at });
      } else if (r.kind === "exchange") {
        hist.push({ kind: "exchange",
          label: d.from === "aegis" ? "Exchange 10 $AEGIS → " + d.coin + " Coin"
            : "Exchange " + d.amount + " Gems → " + d.coin + " Coin",
          price: d.from === "aegis" ? "10 $AEGIS" : d.amount + " Gems",
          at: r.created_at });
      } else if (r.kind === "buy_aegis") {
        hist.push({ kind: "buy_aegis",
          label: "Buy " + d.aegis + " $AEGIS",
          price: d.coin + " Coin", at: r.created_at });
      } else if (r.kind === "dupe_burn") {
        hist.push({ kind: "dupe_burn",
          label: "Burn " + d.totalBurned + " duplicate card" + (d.totalBurned > 1 ? "s" : "") +
            " → +" + d.payout + " " + (d.currency === "coin" ? "Coin" : "Gems"),
          price: "+" + d.payout + " " + (d.currency === "coin" ? "Coin" : "Gems"),
          at: r.created_at });
      } else if (r.kind === "playmat_buy") {
        hist.push({ kind: "playmat", label: "Arena theme: " + d.mat,
          price: d.price + " Coin", at: r.created_at });
      } else {
        const cards = Array.isArray(d.cards) ? d.cards : [];
        hist.push({ pack: d.series, n: d.kind === "box" ? 10 : 1,
          nft: d.kind === "box" ? "box" : d.kind === "direct" ? "direct" : "ecer",
          cost: Number(BigInt(d.priceWei || "0")) / 1e18,
          cards: cards.length, hit: !!d.resultCardId, at: r.created_at });
      }
    }
    state.history = hist; // ledger only; empty means no purchases
  } catch (e) { /* keep blob history */ }
  state.playmats = await playmatState(db, user.id);
  const confirmed = await db.prepare(
    `SELECT v.card_id, v.token_id, v.tx_hash, v.wallet,
            COALESCE(v.contract_address, ?) AS contract_address
     FROM mint_vouchers v
     WHERE v.user_id = ? AND v.status = 'confirmed'
       AND NOT EXISTS (SELECT 1 FROM nft_burn_claims_v2 b
         WHERE b.contract_address = COALESCE(v.contract_address, ?)
           AND b.token_id = v.token_id AND b.status = 'credited')`)
    .bind(CONTRACT_ADDRESS, user.id, CONTRACT_ADDRESS).all();
  state.nfts = (confirmed.results || []).map((v) => ({
    id: v.card_id, token: v.token_id, onchain: true,
    tx: v.tx_hash, contract: v.contract_address, wallet: v.wallet,
    series: CARD_INFO[v.card_id] ? CARD_INFO[v.card_id].pack
      : FUSION_PACK[v.card_id] || null,
    fusion: FUSION_CARDS.includes(v.card_id),
  }));
  state.fusionOwned = await loadFusionOwned(db, user.id);
  state.fusionUnlocked = await fusionExtraForUser(db, user.id);
  // Marketplace: mark NFTs this account has listed (escrow-held ones
  // cannot be burned or re-listed until cancelled/sold).
  try {
    const listed = await db.prepare(`SELECT id, contract_address, token_id,
      currency, price_tenths, price_wei, status FROM nft_market_listings
      WHERE seller_id = ? AND status IN ('awaiting_escrow','open','reserved',
        'sold_pending_release','returning')`).bind(user.id).all();
    const byKey = {};
    for (const l of listed.results || [])
      byKey[l.contract_address.toLowerCase() + ":" + l.token_id] = l;
    for (const n of state.nfts) {
      const l = byKey[String(n.contract || "").toLowerCase() + ":" + n.token];
      if (l) n.listed = { listingId: l.id, status: l.status, currency: l.currency,
        price: l.currency === "aegis" ? l.price_tenths / 10 : fmtScaled(l.price_wei, 18) };
    }
  } catch (e) { /* pre-v10 database: no marketplace yet */ }
  if (state.deck && typeof state.deck === "object")
    for (const k of Object.keys(state.deck)) {
      if (!CARD_INFO[k]) { delete state.deck[k]; continue; }
      state.deck[k] = Math.min(state.deck[k] || 0, owned[k] || 0, cardLimit(k));
      if (!state.deck[k]) delete state.deck[k];
    }
  if (state.deck && typeof state.deck === "object")
    repairRitualDeck(state.deck, state.owned || owned);
  const text = JSON.stringify(state);
  if (text !== user.state)
    await db.prepare("UPDATE users SET state = ? WHERE id = ?").bind(text, user.id).run();
  user.state = text;
  return state;
}
function rollCardServer(pack, guarantee, queue, premium, allowFusion = true) {
  /* Ordinary Fusion chase slot (Coin packs only): rolled first, so
     the displayed per-card odds are exact. Guarantee slots pass
     allowFusion=false and always stay SR/UR as promised. */
  if (allowFusion && FUSION_BY_SERIES[pack] &&
      rand01() * 100 < (premium ? FUSION_PACK_ODDS.premium
                                : FUSION_PACK_ODDS.normal))
    return FUSION_BY_SERIES[pack];
  const pool = CARD_POOL.filter((c) => c[2] === pack);
  const r = rand01() * 100;
  /* Bos 19 Des: UR normal 2% (SR 25%, R 73%), premium tetap UR 15%. */
  let rar = premium ? (r < 15 ? "UR" : r < 60 ? "SR" : "R")
                    : (r < 2 ? "UR" : r < 27 ? "SR" : "R");
  if (guarantee === "UR") rar = "UR";
  else if (guarantee && rar === "R") rar = "SR";
  let opts = pool.filter((c) => c[1] === rar);
  if (!opts.length) opts = pool;
  if (queue && queue.length) {
    const counts = {};
    queue.forEach((id) => counts[id] = (counts[id] || 0) + 1);
    const min = Math.min(...opts.map((c) => counts[c[0]] || 0));
    opts = opts.filter((c) => (counts[c[0]] || 0) === min);
  }
  return opts[Math.floor(rand01() * opts.length)][0];
}
function predEndsServer(horizon) {
  const n = new Date(), y = n.getUTCFullYear(), m = n.getUTCMonth(), d = n.getUTCDate();
  let t;
  if (horizon === "day") t = Date.UTC(y, m, d + 1);
  else if (horizon === "day24") t = Date.now() + 864e5;
  else if (horizon === "week") t = Date.UTC(y, m, d + (((7 - n.getUTCDay()) % 7) || 7));
  else if (horizon === "usclose") {
    t = Date.UTC(y, m, d, 21);
    while (t <= Date.now() || [0, 6].includes(new Date(t).getUTCDay())) t += 864e5;
  }
  else if (horizon === "quarter") t = Date.UTC(y, Math.floor(m / 3) * 3 + 3, 1);
  else if (horizon === "season") {
    t = Date.UTC(y, 4, 31, 19); if (t <= Date.now()) t = Date.UTC(y + 1, 4, 31, 19);
  }
  else { // match: next Saturday 19:00 UTC (matches frontend timer)
    t = Date.UTC(y, m, d + (((6 - n.getUTCDay()) % 7 + 7) % 7), 19);
    if (t <= Date.now()) t += 7 * 864e5;
  }
  return t;
}


/* ---------- LIVE PREDICTION MARKETS (Polymarket-style) ----------
   Real prices, real timers, pari-mutuel pools, server escrow.
   Feeds (free, no key, verified 2026-12-17):
   - BTC/ETH: Coinbase public spot, Kraken public ticker fallback.
     (Binance public is geo-blocked from some regions; not used.)
   - Stocks/index: Yahoo Finance chart API (unofficial, cached 60s).
   - Football: TheSportsDB free test key fixtures/results + badges.
   Prices are cached in D1 so player traffic never hammers the feeds.
   Resolution uses the same feed family, recorded with source + time;
   if a feed is down at expiry the market stays locked and retries on
   the next request — it never resolves on invented data. */
const PRED_STAKE_MIN = 10; // NFT holder $AEGIS stake range 10-500
const PRED_GEMS_STAKE_MIN = 50; // free players stake Gems only (owner 2026-12-17 23:27 WIB)
const PRED_GEMS_STAKE_MAX = 500;
const PRED_AI_GEMS_STAKE_MAX = 100; // AI Duel saja (Bos 19 Des); market live tetap 500
const PRED_AEGIS_STAKE_MAX = 500; // holder stake range unchanged
const PRED_HOLDER_BONUS_DAILY_CAP = 500; // bonus Gems holder maks/hari (Bos 19 Des)
const FREE_COIN_DAILY_CAP = 50; // Coin gratis maks/hari semua sumber (Bos 19 Des)
/* Cap bonus Gems holder per hari WIB, atomik via CAS di claims
   (created_at = total bonus sudah dibayar hari itu). Mengembalikan
   jumlah yang boleh dibayar dari raw (0..raw). Bonus Coin legacy
   posisi lama tidak disentuh — settle persis seperti dipasang. */
async function holderBonusGemsCapped(db, userId, raw) {
  if (!(raw > 0)) return 0;
  const key = `pred_bonus_gems|${serverDay()}`;
  await db.prepare(`INSERT OR IGNORE INTO claims (user_id, claim_key, created_at)
    VALUES (?, ?, 0)`).bind(userId, key).run();
  for (let i = 0; i < 5; i++) {
    const row = await db.prepare(
      "SELECT created_at FROM claims WHERE user_id = ? AND claim_key = ?")
      .bind(userId, key).first();
    const used = row ? Number(row.created_at) || 0 : 0;
    const allowed = Math.min(raw, Math.max(0, PRED_HOLDER_BONUS_DAILY_CAP - used));
    if (!allowed) return 0;
    const upd = await db.prepare(`UPDATE claims SET created_at = created_at + ?
      WHERE user_id = ? AND claim_key = ? AND created_at = ?`)
      .bind(allowed, userId, key, used).run();
    if (upd.meta && upd.meta.changes === 1) return allowed;
  }
  return 0; // kalah CAS terus — fail closed, bonus tidak dicetak
}
/* Batas Coin GRATIS 50/hari WIB dari SEMUA sumber gratis: duel,
   PvP/BOT, misi, exchange Gems, bonus Coin legacy prediksi.
   Yang tidak dihitung: welcome 50 sekali seumur akun, jual $AEGIS
   (aset), payout pool prediksi (stake pemain), refund. CAS atomik
   di claims (created_at = Coin gratis sudah dibayar hari itu). */
async function freeCoinCapped(db, userId, raw) {
  if (!(raw > 0)) return 0;
  const key = `free_coin|${serverDay()}`;
  await db.prepare(`INSERT OR IGNORE INTO claims (user_id, claim_key, created_at)
    VALUES (?, ?, 0)`).bind(userId, key).run();
  for (let i = 0; i < 5; i++) {
    const row = await db.prepare(
      "SELECT created_at FROM claims WHERE user_id = ? AND claim_key = ?")
      .bind(userId, key).first();
    const used = row ? Number(row.created_at) || 0 : 0;
    const allowed = Math.min(raw, Math.max(0, FREE_COIN_DAILY_CAP - used));
    if (!allowed) return 0;
    const upd = await db.prepare(`UPDATE claims SET created_at = created_at + ?
      WHERE user_id = ? AND claim_key = ? AND created_at = ?`)
      .bind(allowed, userId, key, used).run();
    if (upd.meta && upd.meta.changes === 1) return allowed;
  }
  return 0;
}
async function freeCoinRelease(db, userId, amount) {
  if (!(amount > 0)) return;
  await db.prepare(`UPDATE claims SET created_at = MAX(0, created_at - ?)
    WHERE user_id = ? AND claim_key = ?`)
    .bind(amount, userId, `free_coin|${serverDay()}`).run();
}
/* Reservasi counter harian atomik (CAS): request bersamaan tidak bisa
   menembus cap. Mengembalikan total sesudah reservasi, atau -1 bila
   cap penuh / kalah CAS terus (fail closed). */
async function claimCounterReserve(db, userId, key, amount, cap) {
  await db.prepare(`INSERT OR IGNORE INTO claims (user_id, claim_key, created_at)
    VALUES (?, ?, 0)`).bind(userId, key).run();
  for (let i = 0; i < 5; i++) {
    const row = await db.prepare(
      "SELECT created_at FROM claims WHERE user_id = ? AND claim_key = ?")
      .bind(userId, key).first();
    const used = row ? Number(row.created_at) || 0 : 0;
    if (used + amount > cap) return -1;
    const upd = await db.prepare(`UPDATE claims SET created_at = created_at + ?
      WHERE user_id = ? AND claim_key = ? AND created_at = ?`)
      .bind(amount, userId, key, used).run();
    if (upd.meta && upd.meta.changes === 1) return used + amount;
  }
  return -1;
}
async function claimCounterRelease(db, userId, key, amount) {
  if (!(amount > 0)) return;
  await db.prepare(`UPDATE claims SET created_at = MAX(0, created_at - ?)
    WHERE user_id = ? AND claim_key = ?`).bind(amount, userId, key).run();
}
async function claimCounterUsed(db, userId, key) {
  const row = await db.prepare(
    "SELECT created_at FROM claims WHERE user_id = ? AND claim_key = ?")
    .bind(userId, key).first();
  return row ? Math.max(0, Number(row.created_at) || 0) : 0;
}
// New positions: free = Gems, NFT holder = $AEGIS + Gems bonus 2x.
// Currency/bonus_currency are recorded per position, so older Coin
// positions and Coin-bonus holder positions settle exactly as placed.
const PRICE_TTL_MS = { BTC: 10000, ETH: 10000, SPX: 60000, AAPL: 60000 };
async function fetchJson(url, headers) {
  const r = await fetch(url, { signal: AbortSignal.timeout(2500), headers: { "user-agent": "Mozilla/5.0 (compatible; LiteForgeDuelArena/1.0)", ...(headers || {}) } });
  if (!r.ok) throw new Error("feed " + r.status);
  return r.json();
}
async function fetchSpot(asset) {
  if (asset === "BTC" || asset === "ETH") {
    try {
      const d = await fetchJson(`https://api.coinbase.com/v2/prices/${asset}-USD/spot`);
      const price = Number(d && d.data && d.data.amount);
      if (price > 0) return { price, source: "Coinbase" };
    } catch (e) { /* fall through to Kraken */ }
    try {
      const pair = asset === "BTC" ? "XBTUSD" : "ETHUSD";
      const d = await fetchJson(`https://api.kraken.com/0/public/Ticker?pair=${pair}`);
      const row = d && d.result && Object.values(d.result)[0];
      const price = Number(row && row.c && row.c[0]);
      if (price > 0) return { price, source: "Kraken" };
    } catch (e) { /* fall through to CoinGecko */ }
    const cgId = asset === "BTC" ? "bitcoin" : "ethereum";
    const d = await fetchJson(
      `https://api.coingecko.com/api/v3/simple/price?ids=${cgId}&vs_currencies=usd`);
    const price = Number(d && d[cgId] && d[cgId].usd);
    if (!(price > 0)) throw new Error("no price");
    return { price, source: "CoinGecko" };
  }
  const symbol = asset === "SPX" ? "%5EGSPC" : "AAPL";
  let d;
  try {
    d = await fetchJson(
      `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=1d&interval=5m`);
  } catch (e) {
    d = await fetchJson(
      `https://query2.finance.yahoo.com/v8/finance/chart/${symbol}?range=1d&interval=5m`);
  }
  const meta = d && d.chart && d.chart.result && d.chart.result[0] && d.chart.result[0].meta;
  const price = Number(meta && meta.regularMarketPrice);
  if (!(price > 0)) throw new Error("no price");
  return { price, source: "Yahoo Finance" };
}
async function livePrice(db, asset, force) {
  const ttl = PRICE_TTL_MS[asset] || 30000;
  const cached = await db.prepare("SELECT price, source, fetched_at FROM price_cache WHERE asset = ?")
    .bind(asset).first();
  if (!force && cached && Date.now() - cached.fetched_at < ttl)
    return { price: cached.price, source: cached.source, fetchedAt: cached.fetched_at, cached: true };
  try {
    const fresh = await fetchSpot(asset);
    await db.prepare(`INSERT INTO price_cache (asset, price, source, fetched_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(asset) DO UPDATE SET price = ?, source = ?, fetched_at = ?`)
      .bind(asset, fresh.price, fresh.source, Date.now(), fresh.price, fresh.source, Date.now()).run();
    return { price: fresh.price, source: fresh.source, fetchedAt: Date.now(), cached: false };
  } catch (e) {
    if (cached) return { price: cached.price, source: cached.source,
                         fetchedAt: cached.fetched_at, cached: true, stale: true };
    throw e;
  }
}
function fmtUsd(n) {
  return "$" + Number(n).toLocaleString("en-US",
    { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
async function ensurePriceMarket(db, asset, windowMs, label) {
  const now = Date.now();
  let closeAt = Math.ceil((now + 1000) / windowMs) * windowMs;
  if (closeAt - now < 60000) closeAt += windowMs; // never open nearly-expired
  const id = `${asset.toLowerCase()}-${windowMs / 60000}m-${closeAt}`;
  const existing = await db.prepare("SELECT * FROM pred_markets WHERE id = ?").bind(id).first();
  if (existing) return existing;
  const { price, source } = await livePrice(db, asset);
  const names = { BTC: "Bitcoin", ETH: "Ethereum", SPX: "S&P 500", AAPL: "Apple (AAPL)" };
  const question = `Will ${names[asset]} be above ${fmtUsd(price)} at ` +
    `${new Date(closeAt).toISOString().slice(11, 16)} UTC?`;
  await db.prepare(`INSERT OR IGNORE INTO pred_markets
    (id, kind, asset, question, strike, open_price, open_at, close_at, status, source, meta, created_at)
    VALUES (?, 'price', ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`)
    .bind(id, asset, question, price, price, now, closeAt, source,
      JSON.stringify({ label, windowMs }), now).run();
  return db.prepare("SELECT * FROM pred_markets WHERE id = ?").bind(id).first();
}
async function ensureDailyStockMarket(db, asset) {
  const now = new Date();
  let close = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 21);
  while (close - Date.now() < 3600000 || [0, 6].includes(new Date(close).getUTCDay())) close += 864e5;
  const id = `${asset.toLowerCase()}-daily-${close}`;
  const existing = await db.prepare("SELECT * FROM pred_markets WHERE id = ?").bind(id).first();
  if (existing) return existing;
  const { price, source } = await livePrice(db, asset);
  const names = { SPX: "S&P 500", AAPL: "Apple (AAPL)" };
  const question = `Will ${names[asset]} close above ${fmtUsd(price)} at the daily close (${new Date(close).toISOString().slice(0, 10)} 21:00 UTC)?`;
  await db.prepare(`INSERT OR IGNORE INTO pred_markets
    (id, kind, asset, question, strike, open_price, open_at, close_at, status, source, meta, created_at)
    VALUES (?, 'price', ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`)
    .bind(id, asset, question, price, price, Date.now(), close, source,
      JSON.stringify({ label: "Daily close" }), Date.now()).run();
  return db.prepare("SELECT * FROM pred_markets WHERE id = ?").bind(id).first();
}
async function ensureFootballMarket(db) {
  // Next English Premier League fixture from TheSportsDB (free test key).
  const cached = await db.prepare("SELECT meta, fetched_at FROM price_cache WHERE asset = 'EPL_NEXT'")
    .first();
  let ev = null;
  if (cached && Date.now() - cached.fetched_at < 10 * 60 * 1000) {
    try { ev = JSON.parse(cached.meta); } catch (e) { ev = null; }
  }
  if (!ev) {
    const d = await fetchJson(
      "https://www.thesportsdb.com/api/v1/json/123/eventsnextleague.php?id=4328");
    ev = d && d.events && d.events[0];
    if (!ev) throw new Error("no fixture");
    await db.prepare(`INSERT INTO price_cache (asset, price, source, fetched_at, meta)
      VALUES ('EPL_NEXT', 0, 'TheSportsDB', ?, ?)
      ON CONFLICT(asset) DO UPDATE SET fetched_at = ?, meta = ?`)
      .bind(Date.now(), JSON.stringify(ev), Date.now(), JSON.stringify(ev)).run();
  }
  const kickoff = Date.parse(ev.strTimestamp + "Z");
  if (!(kickoff > Date.now())) return null;
  const id = `epl-${ev.idEvent}`;
  const existing = await db.prepare("SELECT * FROM pred_markets WHERE id = ?").bind(id).first();
  if (existing) return existing;
  const question = `Will ${ev.strHomeTeam} beat ${ev.strAwayTeam}?`;
  const meta = { label: "Premier League", home: ev.strHomeTeam, away: ev.strAwayTeam,
    homeBadge: ev.strHomeTeamBadge || null, awayBadge: ev.strAwayTeamBadge || null,
    leagueBadge: ev.strLeagueBadge || null, eventId: ev.idEvent };
  await db.prepare(`INSERT OR IGNORE INTO pred_markets
    (id, kind, asset, question, strike, open_price, open_at, close_at, status, source, meta, created_at)
    VALUES (?, 'football', 'EPL', ?, NULL, NULL, ?, ?, 'open', 'TheSportsDB', ?, ?)`)
    .bind(id, question, Date.now(), kickoff, JSON.stringify(meta), Date.now()).run();
  return db.prepare("SELECT * FROM pred_markets WHERE id = ?").bind(id).first();
}
async function settleMarketPositions(db, market) {
  const positions = await db.prepare(
    "SELECT * FROM pred_positions WHERE market_id = ? AND status = 'open'")
    .bind(market.id).all();
  const rows = positions.results || [];
  const pool = { gemsYes: 0, gemsNo: 0, coinYes: 0, coinNo: 0, aegisYes: 0, aegisNo: 0 };
  for (const p of rows) {
    if (p.currency === "gems") pool[p.pick === "yes" ? "gemsYes" : "gemsNo"] += p.stake;
    else if (p.currency === "coin") pool[p.pick === "yes" ? "coinYes" : "coinNo"] += p.stake;
    else pool[p.pick === "yes" ? "aegisYes" : "aegisNo"] += p.stake * 10;
  }
  for (const p of rows) {
    const upd = await db.prepare(`UPDATE pred_positions SET status = 'settled', settled_at = ?
      WHERE id = ? AND status = 'open'`).bind(Date.now(), p.id).run();
    if (!upd.meta || upd.meta.changes !== 1) continue; // already settled
    const won = p.pick === market.result;
    let payoutGems = 0, payoutCoin = 0, payoutTenths = 0;
    if (won && p.currency === "gems") {
      const winPool = market.result === "yes" ? pool.gemsYes : pool.gemsNo;
      const losePool = market.result === "yes" ? pool.gemsNo : pool.gemsYes;
      payoutGems = p.stake + (winPool > 0
        ? Math.floor(p.stake / winPool * losePool * (100 - PRED_FEE_PCT) / 100) : 0);
      await adjustBalance(db, p.user_id, "gems", payoutGems);
    } else if (won && p.currency === "coin") {
      const winPool = market.result === "yes" ? pool.coinYes : pool.coinNo;
      const losePool = market.result === "yes" ? pool.coinNo : pool.coinYes;
      payoutCoin = p.stake + (winPool > 0
        ? Math.floor(p.stake / winPool * losePool * (100 - PRED_FEE_PCT) / 100) : 0);
      await adjustBalance(db, p.user_id, "coin", payoutCoin);
    } else if (won && p.currency === "aegis") {
      const winPool = market.result === "yes" ? pool.aegisYes : pool.aegisNo;
      const losePool = market.result === "yes" ? pool.aegisNo : pool.aegisYes;
      const profit = winPool > 0
        ? Math.floor(p.stake * 10 / winPool * losePool * (100 - PRED_FEE_PCT) / 100) : 0;
      // Stake escrow + net profit issued from the finite prediction
      // pool; the 5% fee stays in the pool. Holder bonus is the
      // multiplier recorded at bet time (Fusion NFT 4x, ordinary NFT
      // 2x, old rows default 2x) in the currency recorded at bet
      // time: Gems for new bets, Coin for earlier Coin-bonus rows.
      if (await aegisIssue(db, p.stake * 10 + profit, "prediction")) {
        payoutTenths = p.stake * 10 + profit;
      } else if (await aegisIssue(db, p.stake * 10, "prediction")) {
        payoutTenths = p.stake * 10;
      }
      if (payoutTenths > 0)
        await adjustBalance(db, p.user_id, "token_tenths", payoutTenths);
      const bonusMult = p.bonus_mult === FUSION_BONUS_MULT
        ? FUSION_BONUS_MULT : PRED_BONUS_MULT;
      if ((p.bonus_currency || "gems") === "coin") {
        payoutCoin = await freeCoinCapped(db, p.user_id, p.stake * bonusMult);
        if (payoutCoin) await adjustBalance(db, p.user_id, "coin", payoutCoin);
      } else {
        payoutGems = await holderBonusGemsCapped(db, p.user_id, p.stake * bonusMult);
        if (payoutGems) await adjustBalance(db, p.user_id, "gems", payoutGems);
      }
    }
    // Lost AEGIS stake already sits in the prediction pool (escrow).
    // Lost Coin/Gems stake funds the pari-mutuel winners; the 5% fee
    // slice is never re-issued, so Coin does not inflate.
    await db.prepare(`UPDATE pred_positions SET payout_gems = ?, payout_coin = ?,
      payout_token_tenths = ? WHERE id = ?`)
      .bind(payoutGems, payoutCoin, payoutTenths, p.id).run();
    await ledger(db, p.user_id, "pred_live_settle",
      { marketId: market.id, pick: p.pick, stake: p.stake, currency: p.currency,
        holder: !!p.holder, won, result: market.result,
        closePrice: market.close_price, source: market.source,
        payoutGems, payoutCoin, payoutToken: payoutTenths / 10,
        bonusMult: p.bonus_mult || PRED_BONUS_MULT, feePct: PRED_FEE_PCT });
  }
}
let _resolveSweepAt = 0;
async function resolveExpiredMarkets(db) {
  const now = Date.now();
  if (now - _resolveSweepAt < 10000) return; /* hemat D1: sapu maks 10 dtk/isolate */
  _resolveSweepAt = now;
  /* Sapu market yang sudah resolved tapi posisinya masih open
     (settle pernah gagal di tengah) — payout tidak boleh nyangkut. */
  try {
    const stuck = await db.prepare(`SELECT m.* FROM pred_positions p
      JOIN pred_markets m ON m.id = p.market_id
      WHERE p.status = 'open' AND m.status = 'resolved'
      GROUP BY m.id LIMIT 10`).all();
    for (const m of stuck.results || [])
      await settleMarketPositions(db, m);
  } catch (e) { /* retry next request */ }
  const rows = await db.prepare(
    "SELECT * FROM pred_markets WHERE status IN ('open','locked') AND close_at <= ?")
    .bind(now).all();
  for (const m of rows.results || []) {
    try {
      if (m.kind === "price") {
        const { price, source } = await livePrice(db, m.asset, true);
        const result = price > m.strike ? "yes" : "no";
        const upd = await db.prepare(`UPDATE pred_markets SET status = 'resolved',
          close_price = ?, source = ?, result = ?, resolved_at = ?
          WHERE id = ? AND status IN ('open','locked')`)
          .bind(price, source, result, now, m.id).run();
        if (upd.meta && upd.meta.changes === 1)
          await settleMarketPositions(db,
            { ...m, close_price: price, source, result });
      } else if (m.kind === "football") {
        await db.prepare("UPDATE pred_markets SET status = 'locked' WHERE id = ? AND status = 'open'")
          .bind(m.id).run();
        const meta = JSON.parse(m.meta || "{}");
        const d = await fetchJson(
          `https://www.thesportsdb.com/api/v1/json/123/lookupevent.php?id=${meta.eventId}`);
        const ev = d && d.events && d.events[0];
        if (!ev || ev.intHomeScore === null || ev.intHomeScore === undefined) continue;
        const home = Number(ev.intHomeScore), away = Number(ev.intAwayScore);
        const result = home > away ? "yes" : "no";
        const upd = await db.prepare(`UPDATE pred_markets SET status = 'resolved',
          close_price = ?, result = ?, resolved_at = ?
          WHERE id = ? AND status IN ('open','locked')`)
          .bind(home * 100 + away, result, now, m.id).run();
        if (upd.meta && upd.meta.changes === 1)
          await settleMarketPositions(db, { ...m, close_price: home * 100 + away, result });
      }
    } catch (e) { /* feed down: stays locked, retries next request */ }
  }
}
/* Pools for many markets in ONE indexed query (pred/markets poll).
   Same numbers as marketPools() per market, ~13x fewer rows read. */
async function marketPoolsBatch(db, marketIds) {
  const pools = {};
  for (const id of marketIds)
    pools[id] = { gemsYes: 0, gemsNo: 0, coinYes: 0, coinNo: 0,
                  aegisYes: 0, aegisNo: 0, bettors: 0 };
  if (!marketIds.length) return pools;
  const marks = marketIds.map(() => "?").join(",");
  const rows = await db.prepare(`SELECT market_id, pick, currency,
      SUM(stake) AS total, COUNT(*) AS n FROM pred_positions
    WHERE market_id IN (${marks}) GROUP BY market_id, pick, currency`)
    .bind(...marketIds).all();
  for (const r of rows.results || []) {
    const pool = pools[r.market_id];
    if (!pool) continue;
    pool.bettors += r.n;
    if (r.currency === "gems") pool[r.pick === "yes" ? "gemsYes" : "gemsNo"] = r.total;
    else if (r.currency === "coin") pool[r.pick === "yes" ? "coinYes" : "coinNo"] = r.total;
    else pool[r.pick === "yes" ? "aegisYes" : "aegisNo"] = r.total;
  }
  return pools;
}
async function marketPools(db, marketId) {
  const rows = await db.prepare(`SELECT pick, currency, SUM(stake) AS total, COUNT(*) AS n
    FROM pred_positions WHERE market_id = ? GROUP BY pick, currency`).bind(marketId).all();
  const pool = { gemsYes: 0, gemsNo: 0, coinYes: 0, coinNo: 0, aegisYes: 0, aegisNo: 0, bettors: 0 };
  for (const r of rows.results || []) {
    pool.bettors += r.n;
    if (r.currency === "gems") pool[r.pick === "yes" ? "gemsYes" : "gemsNo"] = r.total;
    else if (r.currency === "coin") pool[r.pick === "yes" ? "coinYes" : "coinNo"] = r.total;
    else pool[r.pick === "yes" ? "aegisYes" : "aegisNo"] = r.total;
  }
  return pool;
}
async function isNftHolderOnChain(db, userId) {
  // Tier at bet time: Fusion NFT owner = 4x Gems bonus, ordinary NFT
  // owner = 2x. On-chain balanceOf is authoritative (a listed NFT in
  // marketplace escrow no longer counts for the seller); the mint
  // record is only a fallback when the RPC cannot answer cleanly.
  const wallet = await linkedWallet(db, userId);
  if (wallet) {
    let fusion = null, ordinary = null;
    try {
      const data = "0x70a08231" + wallet.address.toLowerCase().replace("0x", "").padStart(64, "0");
      const out = await rpcCall("eth_call",
        [{ to: FUSION_CONTRACT_ADDRESS, data }, "latest"]);
      fusion = BigInt(out) > 0n;
    } catch (e) { fusion = null; }
    let cleanZero = true;
    for (const contract of [CONTRACT_ADDRESS, DRAGON_CONTRACT_ADDRESS, MECHA_CONTRACT_ADDRESS]) {
      try {
        const data = "0x70a08231" + wallet.address.toLowerCase().replace("0x", "").padStart(64, "0");
        const out = await rpcCall("eth_call", [{ to: contract, data }, "latest"]);
        if (BigInt(out) > 0n) { ordinary = true; break; }
      } catch (e) { cleanZero = false; }
    }
    if (ordinary === null && cleanZero) ordinary = false;
    if (fusion === true)
      return { holder: true, fusion: true, bonusMult: FUSION_BONUS_MULT,
               wallet: wallet.address, via: "onchain" };
    if (ordinary === true && fusion === false)
      return { holder: true, fusion: false, bonusMult: PRED_BONUS_MULT,
               wallet: wallet.address, via: "onchain" };
    if (ordinary === false && fusion === false)
      return { holder: false, fusion: false, bonusMult: PRED_BONUS_MULT,
               wallet: wallet.address, via: "onchain" };
    // RPC partially down: fall through to mint records below.
  }
  const rows = await db.prepare(
    `SELECT v.card_id FROM mint_vouchers v
     WHERE v.user_id = ? AND v.status = 'confirmed'
       AND NOT EXISTS (SELECT 1 FROM nft_burn_claims_v2 b
         WHERE b.contract_address = COALESCE(v.contract_address, ?)
           AND b.token_id = v.token_id AND b.status = 'credited')
       AND NOT EXISTS (SELECT 1 FROM nft_market_listings l
         WHERE l.contract_address = COALESCE(v.contract_address, ?)
           AND l.token_id = v.token_id AND l.seller_id = v.user_id
           AND l.status IN ('awaiting_escrow','open','reserved',
                            'sold_pending_release','returning'))`)
    .bind(userId, CONTRACT_ADDRESS, CONTRACT_ADDRESS).all()
    .catch(async () => db.prepare(
      `SELECT v.card_id FROM mint_vouchers v
       WHERE v.user_id = ? AND v.status = 'confirmed'
         AND NOT EXISTS (SELECT 1 FROM nft_burn_claims_v2 b
           WHERE b.contract_address = COALESCE(v.contract_address, ?)
             AND b.token_id = v.token_id AND b.status = 'credited')`)
      .bind(userId, CONTRACT_ADDRESS).all());
  const cards = (rows.results || []).map((r) => r.card_id);
  const fusion = cards.some((c) => FUSION_CARDS.includes(c));
  const holder = cards.length > 0;
  return { holder, fusion,
           bonusMult: fusion ? FUSION_BONUS_MULT : PRED_BONUS_MULT,
           wallet: wallet ? wallet.address : null, via: "mint-record" };
}

/* ---------- PAID NFT GACHA helpers ---------- */
function gachaPriceText(priceWei) {
  const t = fmtScaled(priceWei, 18);
  const [whole, frac = ""] = t.split(".");
  return whole + "." + frac.padEnd(2, "0");
}
function gachaOrderPublic(o) {
  if (!o) return null;
  return { id: o.id, kind: o.kind, series: o.series, cardId: o.card_id,
    price: gachaPriceText(o.price_wei),
    priceWei: o.price_wei, treasury: o.treasury, wallet: o.wallet,
    status: o.status, payTxHash: o.pay_tx_hash, roll: o.roll,
    resultCardId: o.result_card_id,
    resultCards: o.result_cards ? JSON.parse(o.result_cards) : null,
    voucherId: o.voucher_id, createdAt: o.created_at, expiresAt: o.expires_at,
    odds: NFT_GACHA[o.kind] ? NFT_GACHA[o.kind].odds : null };
}
async function gachaVoucher(db, user, order) {
  // Reuse the voucher already issued for this order (idempotent retry).
  if (order.voucher_id) {
    const v = await db.prepare("SELECT * FROM mint_vouchers WHERE id = ?")
      .bind(order.voucher_id).first();
    if (v) return { id: v.id,
      contractAddress: v.contract_address || contractForCard(v.card_id), chainId: CHAIN_ID,
      to: v.wallet, cardId: v.card_id, nonce: v.nonce, expiry: v.expiry,
      signature: v.signature, status: v.status, tokenId: v.token_id };
  }
  const signerRow = await db.prepare("SELECT value FROM secrets WHERE key = 'voucher_signer_key'")
    .first();
  if (!signerRow) return null;
  const nonce = BigInt("0x" + randomHex(16)).toString(10);
  const expiry = Math.floor(Date.now() / 1000) + 7 * 86400; // paid: 7 days to mint
  const contractAddress = contractForCard(order.result_card_id);
  const digest = voucherDigest(contractAddress, CHAIN_ID, order.wallet,
    order.result_card_id, nonce, expiry);
  const signature = signDigest(signerRow.value, eip191Hash(digest));
  const ins = await db.prepare(`INSERT INTO mint_vouchers
    (user_id, wallet, card_id, nonce, expiry, signature, status, created_at, contract_address)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
    .bind(user.id, order.wallet, order.result_card_id, nonce, expiry, signature,
      Date.now(), contractAddress).run();
  const cas = await db.prepare(
    "UPDATE nft_gacha_orders SET voucher_id = ? WHERE id = ? AND voucher_id IS NULL")
    .bind(ins.meta.last_row_id, order.id).run();
  if (!cas.meta || cas.meta.changes !== 1) {
    /* Lost the race: void our voucher, return the winner's. */
    await db.prepare("UPDATE mint_vouchers SET status = 'void' WHERE id = ?")
      .bind(ins.meta.last_row_id).run();
    const freshOrder = await db.prepare(
      "SELECT * FROM nft_gacha_orders WHERE id = ?").bind(order.id).first();
    if (freshOrder && freshOrder.voucher_id) {
      order.voucher_id = freshOrder.voucher_id;
      return gachaVoucher(db, user, order);
    }
    return null;
  }
  order.voucher_id = ins.meta.last_row_id;
  return { id: ins.meta.last_row_id, contractAddress, chainId: CHAIN_ID,
    to: order.wallet, cardId: order.result_card_id, nonce, expiry, signature,
    status: "pending", tokenId: null };
}

/* ---------- FUSION NFT COMBINE (Bos 19 Des) ----------
   Burn the 2 exact material UR NFTs on-chain + 1,000 AEGIS -> 100%
   success -> 1 Fusion NFT voucher (LFFUSION contract). The order is
   server-authoritative: materials are reserved single-use, AEGIS is
   debited with a guarded update and held in escrow (still counted as
   issued) until both materials are burned, then returned to the
   ecosystem pool exactly once. Each material burn tx is verified
   on-chain and recorded forever (it can never claim the ordinary
   10,000 AEGIS burn payout), and exactly one live voucher exists per
   order. Cancel refunds the paid currency (AEGIS now; Coin for
   pre-change orders) only before any material is burned. */
async function completeFusionOrder(db, user, voucher) {
  if (!voucher || !FUSION_CARDS.includes(voucher.card_id)) return;
  const upd = await db.prepare(`UPDATE fusion_combine_orders
    SET status = 'completed', completed_token_id = ?, updated_at = ?
    WHERE voucher_id = ? AND user_id = ? AND status != 'completed'`)
    .bind(voucher.token_id, Date.now(), voucher.id, user.id).run()
    .catch(() => null);
  if (upd && upd.meta && upd.meta.changes === 1)
    await ledger(db, user.id, "fusion_combine_completed",
      { fusionCardId: voucher.card_id, tokenId: voucher.token_id,
        voucherId: voucher.id, contract: FUSION_CONTRACT_ADDRESS,
        bonusMult: FUSION_BONUS_MULT });
}
function fusionOrderPublic(o, voucher) {
  if (!o) return null;
  return { id: o.id, fusionCardId: o.fusion_card_id, wallet: o.wallet,
    materials: [
      { slot: 1, cardId: o.mat1_card_id, contractAddress: o.mat1_contract,
        tokenId: o.mat1_token_id, burnTxHash: o.mat1_burn_tx,
        burned: !!o.mat1_burn_tx },
      { slot: 2, cardId: o.mat2_card_id, contractAddress: o.mat2_contract,
        tokenId: o.mat2_token_id, burnTxHash: o.mat2_burn_tx,
        burned: !!o.mat2_burn_tx },
    ],
    costCurrency: o.cost_currency || "coin",
    cost: (o.cost_currency === "aegis")
      ? (o.aegis_cost_tenths || 0) / 10 : o.coin_cost,
    aegisCost: (o.aegis_cost_tenths || 0) / 10,
    coinCost: o.coin_cost, odds: FUSION_COMBINE_ODDS,
    bonusMult: FUSION_BONUS_MULT, status: o.status,
    voucher: voucher || null, voucherId: o.voucher_id,
    completedTokenId: o.completed_token_id,
    createdAt: o.created_at, updatedAt: o.updated_at };
}
async function fusionVoucherFor(db, user, order) {
  // Exactly one live voucher per order: reuse while valid, reissue
  // only after expiry (old one marked expired so it can never mint).
  if (order.voucher_id) {
    const v = await db.prepare("SELECT * FROM mint_vouchers WHERE id = ?")
      .bind(order.voucher_id).first();
    if (v && v.status === "confirmed")
      return { id: v.id, contractAddress: FUSION_CONTRACT_ADDRESS,
        chainId: CHAIN_ID, to: v.wallet, cardId: v.card_id,
        nonce: v.nonce, expiry: v.expiry, signature: v.signature,
        status: v.status, tokenId: v.token_id };
    if (v && v.status === "pending" &&
        v.expiry > Math.floor(Date.now() / 1000) + 60)
      return { id: v.id, contractAddress: FUSION_CONTRACT_ADDRESS,
        chainId: CHAIN_ID, to: v.wallet, cardId: v.card_id,
        nonce: v.nonce, expiry: v.expiry, signature: v.signature,
        status: v.status, tokenId: v.token_id };
    if (v && v.status === "pending")
      await db.prepare("UPDATE mint_vouchers SET status = 'expired' WHERE id = ? AND status = 'pending'")
        .bind(v.id).run();
  }
  const signerRow = await db.prepare(
    "SELECT value FROM secrets WHERE key = 'voucher_signer_key'").first();
  if (!signerRow) return null;
  const nonce = BigInt("0x" + randomHex(16)).toString(10);
  const expiry = Math.floor(Date.now() / 1000) + 7 * 86400; // materials burned: 7 days
  const digest = voucherDigest(FUSION_CONTRACT_ADDRESS, CHAIN_ID,
    order.wallet, order.fusion_card_id, nonce, expiry);
  const signature = signDigest(signerRow.value, eip191Hash(digest));
  const ins = await db.prepare(`INSERT INTO mint_vouchers
    (user_id, wallet, card_id, nonce, expiry, signature, status, created_at, contract_address)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
    .bind(user.id, order.wallet, order.fusion_card_id, nonce, expiry,
      signature, Date.now(), FUSION_CONTRACT_ADDRESS).run();
  const upd = await db.prepare(`UPDATE fusion_combine_orders
    SET voucher_id = ?, status = 'voucher_issued', updated_at = ?
    WHERE id = ? AND status IN ('awaiting_burns','voucher_issued')`)
    .bind(ins.meta.last_row_id, Date.now(), order.id).run();
  if (!upd.meta || upd.meta.changes !== 1) {
    // Lost a race: kill our voucher, return the winner's.
    await db.prepare("UPDATE mint_vouchers SET status = 'expired' WHERE id = ?")
      .bind(ins.meta.last_row_id).run();
    const fresh = await db.prepare(
      "SELECT * FROM fusion_combine_orders WHERE id = ?").bind(order.id).first();
    return fresh && fresh.voucher_id !== order.voucher_id
      ? fusionVoucherFor(db, user, fresh) : null;
  }
  order.voucher_id = ins.meta.last_row_id;
  order.status = "voucher_issued";
  await ledger(db, user.id, "fusion_voucher_issued",
    { orderId: order.id, fusionCardId: order.fusion_card_id,
      voucherId: ins.meta.last_row_id, contract: FUSION_CONTRACT_ADDRESS });
  return { id: ins.meta.last_row_id,
    contractAddress: FUSION_CONTRACT_ADDRESS, chainId: CHAIN_ID,
    to: order.wallet, cardId: order.fusion_card_id, nonce, expiry,
    signature, status: "pending", tokenId: null };
}
/* Verify one material burn tx on-chain. Returns {ok} or {error,status}.
   Same fail-closed checks as the ordinary NFT burn claim. */
async function verifyMaterialBurn(db, order, slot, txHash) {
  const contract = slot === 1 ? order.mat1_contract : order.mat2_contract;
  const tokenId = slot === 1 ? order.mat1_token_id : order.mat2_token_id;
  const cardId = slot === 1 ? order.mat1_card_id : order.mat2_card_id;
  const walletAddr = order.wallet.toLowerCase();
  const burnFn = contract !== CONTRACT_ADDRESS; // dragon/mecha burn()
  let chainIdHex, tx, receipt;
  try {
    chainIdHex = await rpcCall("eth_chainId", []);
    tx = await rpcCall("eth_getTransactionByHash", [txHash]);
    receipt = await rpcCall("eth_getTransactionReceipt", [txHash]);
  } catch (e) {
    return { error: "Could not reach the LiteForge RPC. Your burn is safe — tap Verify again, do not burn again.", status: 502 };
  }
  if (parseInt(chainIdHex, 16) !== CHAIN_ID)
    return { error: "RPC is on the wrong chain. Try again shortly.", status: 502 };
  if (!tx || !receipt)
    return { error: "Burn transaction not mined yet. Wait a few seconds and tap Verify again — do not burn again.", status: 409 };
  if (receipt.status !== "0x1")
    return { error: "Burn transaction failed on-chain. The material NFT is still yours.", status: 400 };
  if ((tx.from || "").toLowerCase() !== walletAddr)
    return { error: "Burn must be sent from your linked wallet " + order.wallet + ".", status: 400 };
  if ((tx.to || "").toLowerCase() !== contract.toLowerCase())
    return { error: "Burn transaction was not sent to the material NFT contract.", status: 400 };
  if (BigInt(tx.value || "0x0") !== 0n)
    return { error: "Burn transaction must carry 0 zkLTC value (gas only).", status: 400 };
  const input = String(tx.input || "0x").toLowerCase();
  const word = tokenId.toString(16).padStart(64, "0");
  let transferOk = false, burnedCard = null;
  for (const log of receipt.logs || []) {
    if ((log.address || "").toLowerCase() !== contract.toLowerCase()) continue;
    if (!log.topics || log.topics.length < 3) continue;
    if (log.topics[0] === TRANSFER_TOPIC && log.topics[3]) {
      const wantTo = burnFn
        ? "0x0000000000000000000000000000000000000000"
        : BURN_DEAD_ADDRESS.toLowerCase();
      if (topicAddress(log.topics[1]) === walletAddr &&
          topicAddress(log.topics[2]) === wantTo &&
          Number(BigInt(log.topics[3])) === tokenId) transferOk = true;
    } else if (log.topics[0] === BURNED_TOPIC && burnFn) {
      if (topicAddress(log.topics[1]) === walletAddr &&
          Number(BigInt(log.topics[2])) === tokenId)
        burnedCard = decodeAbiString(log.data);
    }
  }
  if (burnFn) {
    if (!input.startsWith(BURN_SELECTOR) || !input.includes(word))
      return { error: "Transaction is not a burn(tokenId) call for this material.", status: 400 };
    if (!transferOk || burnedCard !== cardId)
      return { error: "No matching burn of this material NFT by your wallet in that transaction.", status: 400 };
  } else {
    const fromWord = walletAddr.replace("0x", "").padStart(64, "0");
    const deadWord = BURN_DEAD_ADDRESS.toLowerCase().replace("0x", "").padStart(64, "0");
    if (!input.startsWith(TRANSFER_FROM_SELECTOR) ||
        !input.includes(fromWord) || !input.includes(deadWord) ||
        !input.includes(word))
      return { error: "Transaction is not a transfer of this material NFT to the dead address.", status: 400 };
    if (!transferOk)
      return { error: "No transfer of this material NFT from your wallet to the dead address in that transaction.", status: 400 };
    try {
      const cardOut = await rpcCall("eth_call",
        [{ to: contract, data: CARD_OF_SELECTOR + word }, "latest"]);
      const ownerOut = await rpcCall("eth_call",
        [{ to: contract, data: OWNER_OF_SELECTOR + word }, "latest"]);
      if (decodeAbiString(cardOut) !== cardId)
        return { error: "On-chain card does not match the material NFT.", status: 400 };
      if (topicAddress(ownerOut) !== BURN_DEAD_ADDRESS.toLowerCase())
        return { error: "That material NFT is not held by the dead address.", status: 400 };
    } catch (e) {
      return { error: "Could not verify the burned material on-chain. Tap Verify again — do not burn again.", status: 502 };
    }
  }
  return { ok: true, contract, tokenId, cardId };
}

/* Fulfill a PAID order exactly once: server RNG at the shown odds,
   coin cards granted server-side, NFT win issues a mint voucher.
   The plan (roll/cards/result) is stored before granting and the grant
   is guarded by a claims row, so refresh/retry can never double-issue. */
async function fulfillGachaOrder(db, user, order) {
  if (order.status === "fulfilled") {
    const voucher = order.result_card_id ? await gachaVoucher(db, user, order) : null;
    return { order: gachaOrderPublic(order), voucher, already: true };
  }
  const claim = await db.prepare(`UPDATE nft_gacha_orders SET status = 'fulfilling'
    WHERE id = ? AND status = 'paid'`).bind(order.id).run();
  if (!claim.meta || claim.meta.changes !== 1) {
    /* Another request is fulfilling (or it just finished): wait for it
       instead of fulfilling twice (audit 19 Des: 2 vouchers / order). */
    for (let i = 0; i < 10; i++) {
      await sleepMs(500);
      const cur = await db.prepare(
        "SELECT * FROM nft_gacha_orders WHERE id = ?").bind(order.id).first();
      if (cur && cur.status === "fulfilled") {
        const voucher = cur.result_card_id ? await gachaVoucher(db, user, cur) : null;
        return { order: gachaOrderPublic(cur), voucher, already: true };
      }
      if (cur && cur.status === "paid")
        return fulfillGachaOrder(db, user, cur);
    }
    return { error: "Order is being fulfilled — retry in a few seconds.", status: 409 };
  }
  order = await db.prepare("SELECT * FROM nft_gacha_orders WHERE id = ?").bind(order.id).first();
  if (order.roll === null || order.roll === undefined) {
    const def = NFT_GACHA[order.kind];
    const roll = rand01() * 100;
    const won = roll < def.odds;
    const resultCardId = !won ? null
      : order.kind === "direct" ? order.card_id
      : NFT_GACHA_SERIES[order.series][Math.floor(rand01() * 3)];
    const cards = [];
    for (let i = 0; i < def.cards; i++) cards.push(rollCardServer(order.series, false, cards, false, false));
    await db.prepare(`UPDATE nft_gacha_orders SET roll = ?, result_card_id = ?,
      result_cards = ? WHERE id = ?`)
      .bind(roll, resultCardId, JSON.stringify(cards), order.id).run();
    order.roll = roll; order.result_card_id = resultCardId;
    order.result_cards = JSON.stringify(cards);
  }
  const grant = await db.prepare(`INSERT OR IGNORE INTO claims
    (user_id, claim_key, created_at) VALUES (?, ?, ?)`)
    .bind(user.id, "gacha_grant_" + order.id, Date.now()).run();
  if (grant.meta && grant.meta.changes === 1) {
    await ensureEconomy(db, user);
    for (const cardId of JSON.parse(order.result_cards || "[]"))
      await adjustCards(db, user.id, cardId, 1);
    await missionProgress(db, user.id, "pack", 1);
    await ledger(db, user.id, "nft_gacha_fulfilled",
      { orderId: order.id, kind: order.kind, series: order.series,
        priceWei: order.price_wei, payTxHash: order.pay_tx_hash,
        roll: order.roll, odds: NFT_GACHA[order.kind].odds,
        resultCardId: order.result_card_id,
        cards: JSON.parse(order.result_cards || "[]") });
  }
  const voucher = order.result_card_id ? await gachaVoucher(db, user, order) : null;
  if (order.result_card_id && !voucher)
    return { error: "Mint signer is not configured yet. Your paid order is safe — retry shortly.", status: 503 };
  await db.prepare(`UPDATE nft_gacha_orders SET status = 'fulfilled', fulfilled_at = ?
    WHERE id = ?`).bind(Date.now(), order.id).run();
  order.status = "fulfilled";
  return { order: gachaOrderPublic(order), voucher };
}


/* ================= PVP RANKED — SERVER-AUTHORITATIVE =================
   Real two-player duels decided entirely here (owner task 2026-12-17).
   The old peer-to-peer WebRTC duel trusted the other phone with the
   full state (including both hands) and let either side forge the
   result; it is replaced by this:
   - Matchmaking queue + duel state live in D1 (pvp_queue/pvp_matches).
     Pages Functions has no long-lived sockets in this stack, so the
     client polls (1.5s) with a version number; every action is a POST
     validated against the stored state and written back with an
     optimistic version check, so two devices can never both move.
   - A player's view NEVER contains the opponent's hand, deck order,
     Set Spell/Trap identities, or face-down monster identities.
   - Decks are built server-side from cards_owned (the player's saved
     deck layout, capped by ownership and 3 copies, filled from the
     collection to 20). The client cannot bring cards it does not own.
   - Rules mirror the client AI duel exactly: 5000 LP, 4-card opening
     hand, draw each turn after the first, no Battle Phase on the very
     first turn, 1 Normal Summon/turn, Tributes Lv5-6:1 / Lv7+:2,
     Ritual Summon by total Level, summon effects (burn/heal/draw),
     spells (destroy/stkill/boost/healspell/ritualsearch), Set traps
     springing on attack (mirror/weaken/snare) and Counter Traps
     negating them. One deliberate difference: a Set trap ALWAYS
     springs (the AI duel rolls 92%); PvP must be deterministic.
   - Turn timer 90s: on expiry the turn auto-passes (checked on every
     poll/action); 3 timeouts by one player = forfeit. Disconnects
     change nothing — state is in D1, reconnecting resumes the duel.
   - Rewards are paid once, by the server, when the match finishes:
     winner 100 Gems/3 Coin/+40 RP, loser 30/1/+10 (same as AI
     duels, dipotong Bos 19 Des), written to the append-only ledger
     as pvp_reward. Anti-farming: instant-surrender wins pay reduced
     rewards, and after 3 rewarded matches against the same opponent
     in a day (or 15 rewarded PvP matches/day) Gems/Coin stop and
     only +10 RP for
     the winner remains. Wins/losses/RP/missions update server-side. */
const PVP_TURN_MS = 90000;
const PVP_QUEUE_FRESH_MS = 25000;
const PVP_MAX_TIMEOUTS = 3;
const PVP_PAIR_DAILY_FULL = 3;
const PVP_DAILY_FULL = 15;
/* BOT duels (owner task 2026-12-17 20:22 WIB: "belom karna g ada yang
   main"): when the ranked queue is empty the player may fight a
   server BOT instead of waiting forever. The bot is a normal PvP
   participant (same state, same pvpApplyAction validation) with the
   reserved id below, an honestly labelled name, and NO ranked RP so
   the human ladder is never polluted. Rewards are smaller than ranked
   and capped per day; private invite duels keep ranked rewards with
   the same same-pair anti-farming cap. Mode lives in the match state
   JSON, so no schema migration version is needed for bot/private. */
const PVP_BOT_ID = -1;
const PVP_BOT_NAME = "AEGIS Bot [BOT]";
const PVP_BOT_OFFER_MS = 15000;
const PVP_BOT_DAILY_FULL = 5;
const PVP_INVITE_TTL_MS = 30 * 60 * 1000;
/* Balanced bot deck from the existing series (curve: 7 low, 5 mid,
   3 high monsters + spells/traps incl. ritual pieces). */
const PVP_BOT_DECK = [
  "amaterasu","amaterasu","pyrewing","pyrewing","pegasus","harpy",
  "emberwhelp","griffin","dunefang","artemis","ares","odin",
  "voidragon","zeus","aurelion","riteofdawn",
  "dragonfirejudgment","divinethunderbolt","scaleancients",
  "nectargods","shatterthechain","mirrordragonglass","cursetartarus",
  "lotussnare","voidscaledecree","veilfallenstar","moonlitshackles",
  "callancestors","gravelanternwisp","twinemberservants",
]; /* 30 kartu, sama dengan maks deck pemain */
/* [kind, level, atk, def, fx, ritual, name] — mirrors CARDS in index.html */
const PVP_CARDS = {
  hydra:["monster",8,2800,2400,"burn",0,"Lernaean Hydra"],
  fenrir:["monster",8,2900,2300,"ritualburn",1,"Fenrir, the World Wolf"],
  medusa:["monster",6,2200,1900,"draw",0,"Medusa, the Gorgon Queen"],
  cerberus:["monster",7,2500,2100,"burn",0,"Cerberus, Hound of Hades"],
  minotaur:["monster",6,2300,1800,null,0,"Minotaur of the Labyrinth"],
  pegasus:["monster",4,1700,1400,"heal",0,"Pegasus, Winged Steed"],
  griffin:["monster",4,1850,1500,null,0,"Griffin of the Marble Cliffs"],
  sphinx:["monster",5,2100,2300,"draw",0,"Sphinx of the Golden Sands"],
  harpy:["monster",3,1400,1100,null,0,"Harpy of the Storm Cliffs"],
  ritelabyrinth:["spell",0,0,0,"ritual",1,"Rite of the Ancient Labyrinth"],
  wratholympus:["spell",0,0,0,"destroy",0,"Wrath of Olympus"],
  shattersnare:["spell",0,0,0,"stkill",0,"Shatter the Snare"],
  ambrosia:["spell",0,0,0,"boost",0,"Ambrosia Blessing"],
  oracledelphi:["spell",0,0,0,"ritualsearch",0,"Oracle of Delphi"],
  mirrormedusa:["trap",0,0,0,"mirror",0,"Mirror of Medusa"],
  sealfates:["trap",0,0,0,"counter",0,"Seal of the Fates"],
  webarachne:["trap",0,0,0,"snare",0,"Web of Arachne"],
  curselabyrinth:["trap",0,0,0,"weaken",0,"Curse of the Labyrinth"],
  zeus:["monster",8,2900,2500,"burn",0,"Zeus, King of Olympus"],
  odin:["monster",8,2850,2600,"draw",1,"Odin, the All-Father"],
  poseidon:["monster",7,2600,2200,"burn",0,"Poseidon, Lord of the Seas"],
  hades:["monster",7,2550,2300,"draw",0,"Hades, King of the Dead"],
  athena:["monster",6,2200,2400,"heal",0,"Athena, Goddess of Wisdom"],
  ares:["monster",6,2400,1600,null,0,"Ares, God of War"],
  artemis:["monster",4,1800,1500,"burn",0,"Artemis, Goddess of the Hunt"],
  anubis:["monster",5,2150,2100,"heal",0,"Anubis, Judge of Souls"],
  amaterasu:["monster",4,1800,1500,"burn",0,"Amaterasu, Sun Goddess"],
  ritepantheon:["spell",0,0,0,"ritual",1,"Rite of the Pantheon"],
  divinethunderbolt:["spell",0,0,0,"destroy",0,"Divine Thunderbolt"],
  banishomen:["spell",0,0,0,"stkill",0,"Banish the Omen"],
  blessingathena:["spell",0,0,0,"boost",0,"Blessing of Athena"],
  nectargods:["spell",0,0,0,"healspell",0,"Nectar of the Gods"],
  mirroraegis:["trap",0,0,0,"mirror",0,"Mirror Aegis"],
  decreefate:["trap",0,0,0,"counter",0,"Decree of Fate"],
  chainshades:["trap",0,0,0,"snare",0,"Chains of Hades"],
  cursetartarus:["trap",0,0,0,"weaken",0,"Curse of Tartarus"],
  aurelion:["monster",8,2900,2600,"draw",1,"Aurelion, Dawnforged Dragon"],
  voidragon:["monster",8,2850,2400,"burn",0,"Vexalith, the Void Dragon"],
  voltragon:["monster",7,2650,2200,"burn",0,"Voltragon, Stormscale Tyrant"],
  aurorawing:["monster",6,2300,2100,"draw",0,"Aurorawing, Prism Serpent"],
  nerion:["monster",6,2350,1900,null,0,"Nerion, Tidebound Dragon"],
  thornwyrm:["monster",5,2250,2300,"heal",0,"Thornwyrm of the Deepwood"],
  dunefang:["monster",4,1900,1500,null,0,"Dunefang, Ashen Marauder"],
  pyrewing:["monster",4,1800,1400,"burn",0,"Pyrewing, the Ashen Dragon"],
  emberwhelp:["monster",3,1450,1200,"heal",0,"Emberwhelp, Hoardling Spark"],
  riteofdawn:["spell",0,0,0,"ritual",1,"Rite of the First Dawn"],
  dragonfirejudgment:["spell",0,0,0,"destroy",0,"Dragonfire Judgment"],
  shatterthechain:["spell",0,0,0,"stkill",0,"Shatter the Chain"],
  scaleancients:["spell",0,0,0,"boost",0,"Scale of the Ancients"],
  calldragonwood:["spell",0,0,0,"ritualsearch",0,"Call of the Dragonwood"],
  mirrordragonglass:["trap",0,0,0,"mirror",0,"Mirror of Dragon Glass"],
  voidscaledecree:["trap",0,0,0,"counter",0,"Voidscale Decree"],
  lotussnare:["trap",0,0,0,"snare",0,"Lotus Snare"],
  fallingstarcurse:["trap",0,0,0,"weaken",0,"Falling Star Curse"],
  aegisprime:["monster",8,2900,2600,"ritualburn",1,"Aegis Prime, Forgeheart Titan"],
  voidreaper:["monster",8,2850,2400,"burn",0,"Voidreaper, Eclipse Engine"],
  stormtitan:["monster",7,2650,2200,"burn",0,"Stormtitan, Railgun Colossus"],
  prismara:["monster",6,2300,2100,"draw",0,"Prismara, Crystal Seraph Mech"],
  hydrojuggernaut:["monster",6,2350,1900,null,0,"Hydrojuggernaut, Tidebreaker"],
  thornmech:["monster",5,2250,2300,"heal",0,"Thornmech of the Deepwood"],
  dunestriker:["monster",4,1900,1500,null,0,"Dunestriker, Scorpion Engine"],
  pyrejet:["monster",4,1800,1400,"burn",0,"Pyrejet, Ashwing Interceptor"],
  emberbot:["monster",3,1450,1200,"heal",0,"Emberbot, Hoardling Spark"],
  riteofforge:["spell",0,0,0,"ritual",1,"Rite of the Forgeheart"],
  orbitaljudgment:["spell",0,0,0,"destroy",0,"Orbital Judgment"],
  shattercircuit:["spell",0,0,0,"stkill",0,"Shatter the Circuit"],
  titanplating:["spell",0,0,0,"boost",0,"Titan Plating"],
  callforge:["spell",0,0,0,"ritualsearch",0,"Call of the Forge"],
  mirrormech:["trap",0,0,0,"mirror",0,"Mirror Mech Aegis"],
  voidcircuitdecree:["trap",0,0,0,"counter",0,"Void Circuit Decree"],
  magnetsnare:["trap",0,0,0,"snare",0,"Magnet Snare"],
  orbitalcurse:["trap",0,0,0,"weaken",0,"Orbital Curse"],
  fieldmyth:["spell",0,0,0,"field",0,"Marble Labyrinth"],
  counterfieldmyth:["trap",0,0,0,"fieldcounter",0,"Labyrinth Collapse"],
  fieldgods:["spell",0,0,0,"field",0,"Mount Olympus"],
  counterfieldgods:["trap",0,0,0,"fieldcounter",0,"Olympus Shattered"],
  fielddragon:["spell",0,0,0,"field",0,"Dragonforge Ascendant"],
  counterfielddragon:["trap",0,0,0,"fieldcounter",0,"Forgefire Reversal"],
  fieldmecha:["spell",0,0,0,"field",0,"Mecha Forgeworks"],
  counterfieldmecha:["trap",0,0,0,"fieldcounter",0,"Circuit Breaker Decree"],
  /* 8 kartu gameplay inti + Token (Token bukan kartu deck/pool) */
  callancestors:["spell",0,0,0,"revive",0,"Call of the Ancestors"],
  gravelanternwisp:["monster",3,900,1200,"gravesearch",0,"Grave Lantern Wisp"],
  veilfallenstar:["trap",0,0,0,"handtrap",0,"Veil of the Fallen Star"],
  moonlitshackles:["spell",0,0,0,"facedown",0,"Moonlit Shackles"],
  piercingwarhorn:["spell",0,0,0,"equip",0,"Piercing Warhorn"],
  twinemberservants:["spell",0,0,0,"tokens",0,"Twin Ember Servants"],
  sealedtome:["spell",0,0,0,"discarddraw",0,"Sealed Tome of Two Fates"],
  mirrorbackgolem:["monster",4,1200,2200,"battleprotect",0,"Mirrorback Golem"],
  embertoken:["monster",4,800,800,"token",0,"Ember Token"],
  /* FUSION EXTRA DECK: bukan kartu box/deck/Collection */
  typhon:["monster",9,3400,3000,"fusionbattle",0,"Typhon, Labyrinth Chimera"],
  allfather:["monster",9,3500,3200,"fusionnegate",0,"Allfather Storm King"],
  eclipsedragon:["monster",9,3600,3000,"fusionburn",0,"Eclipse Dragon"],
  omegaforge:["monster",9,3400,3400,"fusionimmune",0,"Omega Forge Titan"],
};
const FUSION_IDS = FUSION_CARDS;
const FUSION_MATS = FUSION_RECIPES;
const FUSION_PACK = FUSION_SERIES;
const PVP_BOT_EXTRA = ["allfather", "eclipsedragon"]; // named UR + Lv.4 materials are in PVP_BOT_DECK
/* lf-fusion-summon-1ur-2lv4 (Bos 19 Des 23:12): Fusion Summon di
   duel = 1 UR nama bahan resmi + 2 monster tepat Level 4 face-up.
   FUSION_RECIPES tetap resep NFT Fusion: burn 2 NFT bahan persis. */
function pvpFusionNeedText(id) {
  return FUSION_MATS[id].map((m) => pvpCard(m).name.split(",")[0]).join(" or ")
    + " + 2 Level 4 monsters";
}
function pvpFusionMaterialsValid(p, id, zones) {
  const mats = FUSION_MATS[id];
  if (!mats || !Array.isArray(zones) || zones.length !== 3) return false;
  if (new Set(zones).size !== 3) return false;
  let named = 0, lv4 = 0;
  for (const z of zones) {
    if (!Number.isInteger(z) || z < 0 || z > 2) return false;
    const m = p.monsters[z];
    if (!m || !m.faceup) return false;
    const c = pvpCard(m.id);
    if (!c || c.kind !== "monster") return false;
    if (mats.includes(m.id)) named++;
    else if (c.lv === 4) lv4++;
    else return false;
  }
  return named === 1 && lv4 === 2;
}
function pvpFusionZones(p, id) {
  const mats = FUSION_MATS[id]; if (!mats) return null;
  const named = p.monsters
    .map((m, i) => m && m.faceup && mats.includes(m.id) ? i : -1)
    .filter((i) => i >= 0);
  const lv4 = p.monsters
    .map((m, i) => m && m.faceup && pvpCard(m.id)?.kind === "monster"
      && pvpCard(m.id).lv === 4 ? i : -1)
    .filter((i) => i >= 0);
  if (!named.length || lv4.length < 2) return null;
  const byAtk = (a, b) =>
    (pvpCard(p.monsters[a].id).atk + (p.monsters[a].atkMod || 0))
    - (pvpCard(p.monsters[b].id).atk + (p.monsters[b].atkMod || 0));
  const zones = [[...named].sort(byAtk)[0], ...[...lv4].sort(byAtk).slice(0, 2)];
  return pvpFusionMaterialsValid(p, id, zones) ? zones : null;
}
function pvpNormalizeExtra(state) {
  for (const id of state.order) {
    const p = state.players[id];
    /* Never refill from nothing: a missing/corrupt Extra Deck stays
       empty. Ownership is snapshotted at match creation (and pruned
       once for matches created before ordinary Fusion ownership). */
    p.extra = Array.isArray(p.extra)
      ? [...new Set(p.extra.filter((x) => FUSION_IDS.includes(x)))] : [];
    p.extraOwned = Array.isArray(p.extraOwned)
      ? [...new Set(p.extraOwned.filter((x) => FUSION_IDS.includes(x)))]
      : [...p.extra];
  }
}
function pvpEffectsNegated(state, m) {
  return !!(m && m.negatedTurn === state.turnCount);
}
function pvpEffReady(state, m, id) {
  return !!(m && m.faceup && m.id === id && m.effTurn !== state.turnCount &&
    !pvpEffectsNegated(state, m));
}
function pvpBattleProtectReady(state, m) {
  return !!(m && m.faceup && !pvpEffectsNegated(state, m) &&
    m.effTurn !== state.turnCount &&
    (m.id === "typhon" || pvpCard(m.id).fx === "battleprotect"));
}
function pvpAllfather(state, playerId) {
  const p = state.players[playerId];
  const i = p.monsters.findIndex((m) => pvpEffReady(state, m, "allfather"));
  return i < 0 ? null : { i, m: p.monsters[i] };
}
function pvpOmegaProtect(state, playerId, zone) {
  const m = state.players[playerId].monsters[zone];
  if (!pvpEffReady(state, m, "omegaforge")) return false;
  m.effTurn = state.turnCount;
  return true;
}
function pvpCard(id) {
  const c = PVP_CARDS[id];
  return c ? { kind: c[0], lv: c[1], atk: c[2], def: c[3], fx: c[4], ritual: !!c[5], name: c[6] } : null;
}
function pvpIsQuick(c){return c&&c.kind==="spell"&&["destroy","stkill","boost","facedown"].includes(c.fx)}
/* ===== Graveyard nyata + Equip/Token/Wisp (8 kartu inti) ===== */
function pvpNormalizeGrave(state) {
  for (const id of state.order || []) {
    const p = state.players[id]; if (!p) continue;
    if (!Array.isArray(p.graveCards)) p.graveCards = [];
    p.graveCards = p.graveCards.filter((x) => PVP_CARDS[x] && x !== "embertoken");
    if (!Number.isInteger(p.graveUnknown))
      p.graveUnknown = Math.max(0, (p.grave || 0) - p.graveCards.length);
    p.grave = p.graveCards.length + p.graveUnknown;
  }
  if (!state.wispTurn || typeof state.wispTurn !== "object") state.wispTurn = {};
  if (!Array.isArray(state.wispQueue)) state.wispQueue = [];
}
function pvpSyncGrave(p) { p.grave = p.graveCards.length + p.graveUnknown; }
function pvpSendToGrave(p, id) {
  if (!p || !id || !PVP_CARDS[id] || id === "embertoken") return false;
  if (!Array.isArray(p.graveCards)) { p.graveCards = []; p.graveUnknown = p.grave || 0; }
  p.graveCards.push(id); pvpSyncGrave(p); return true;
}
function pvpClearEquips(p, zone) {
  p.st.forEach((st, i) => {
    if (st && st.equip && st.equipZone === zone) {
      p.st[i] = null; pvpSendToGrave(p, st.id);
    }
  });
}
function pvpSendMonsterToGrave(p, zone) {
  const m = p.monsters[zone]; if (!m) return null;
  pvpClearEquips(p, zone); p.monsters[zone] = null;
  if (m.id !== "embertoken") pvpSendToGrave(p, m.id);
  return m;
}
function pvpSendStToGrave(p, zone) {
  const st = p.st[zone]; if (!st) return null;
  p.st[zone] = null; pvpSendToGrave(p, st.id); return st;
}
function pvpFlipFaceDown(p, zone) {
  const m = p.monsters[zone]; if (!m || !m.faceup) return false;
  pvpClearEquips(p, zone);
  m.faceup = false; m.pos = "def"; m.atkMod = 0;
  return true;
}
function pvpEquipAtk(state, m) {
  if (!m || !m.faceup) return 0;
  let n = 0;
  for (const id of state.order) {
    const p = state.players[id], zi = p.monsters.indexOf(m);
    if (zi < 0) continue;
    p.st.forEach((st) => {
      if (st && st.equip && st.equipZone === zi && pvpCard(st.id).fx === "equip") n += 400;
    });
  }
  return n;
}
function pvpHasPiercing(state, m) { return pvpEquipAtk(state, m) > 0; }
function pvpQueueWisp(state, ownerId, deadMon) {
  if (!deadMon || pvpCard(deadMon.id).fx !== "gravesearch") return false;
  if (pvpEffectsNegated(state, deadMon)) return false;
  pvpNormalizeGrave(state);
  if (state.wispTurn[ownerId] === state.turnCount) return false;
  const p = state.players[ownerId];
  if (!p.deck.some((id) => pvpCard(id).kind === "monster" && pvpCard(id).lv === 4))
    return false;
  state.wispTurn[ownerId] = state.turnCount;
  state.wispQueue.push({ ownerId, cardId: deadMon.id });
  return true;
}
function pvpProcessWispQueue(state) {
  pvpNormalizeGrave(state);
  if (state.winner || state.pending || !state.wispQueue.length) return;
  const q = state.wispQueue[0], p = state.players[q.ownerId];
  const idxs = p.deck.map((id, i) =>
    pvpCard(id).kind === "monster" && pvpCard(id).lv === 4 ? i : -1)
    .filter((i) => i >= 0);
  if (!idxs.length) { state.wispQueue.shift(); return; }
  if (q.ownerId === PVP_BOT_ID) {
    state.wispQueue.shift();
    const idx = idxs.sort((a, b) => pvpCard(p.deck[b]).atk - pvpCard(p.deck[a]).atk)[0];
    const got = p.deck.splice(idx, 1)[0];
    p.hand.push({ uid: state.uidSeq++, id: got });
    pvpEvent(state, "effect", q.ownerId, q.cardId,
      `Grave Lantern Wisp searches ${state.names[q.ownerId]}'s Deck for a Level 4 monster.`);
    return;
  }
  state.pending = {
    id: (state.eventSeq || 0) + 1, stage: "wisp",
    activatorId: q.ownerId, responderId: q.ownerId, defenderId: q.ownerId,
    cardId: q.cardId, attackerZone: null, target: null,
    ...pvpPendingFields(state),
  };
  pvpEvent(state, "effect", q.ownerId, q.cardId,
    `Grave Lantern Wisp was destroyed — ${state.names[q.ownerId]} may add a Level 4 monster from the Deck to the hand.`);
}
function pvpResponseOk(state,defender,x,target,attackerId){
 if(!x||x.equip)return false;const c=pvpCard(x.id);
 if(c.kind==="trap")return c.fx!=="counter"&&c.fx!=="fieldcounter"&&c.fx!=="handtrap";
 if(!pvpIsQuick(c)||!(x.setTurn===undefined||x.setTurn<state.turnCount))return false;
 if(c.fx==="destroy"||c.fx==="facedown")return true;
 if(c.fx==="boost")return target!==null&&target!==undefined&&!!defender.monsters[target]&&defender.monsters[target].faceup;
 if(c.fx==="stkill"&&attackerId!==undefined&&attackerId!==null){
  const att=state.players[attackerId];
  return !!(att&&(att.st.some(Boolean)||(state.field&&state.field.owner===attackerId)));}
 return false;
}
function pvpShuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand01() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
async function pvpBuildDeck(db, user) {
  const owned = await loadOwned(db, user.id);
  const state = JSON.parse(user.state || "{}");
  const deck = {};
  let total = 0;
  for (const [cardId, qty] of Object.entries(state.deck || {})) {
    if (!PVP_CARDS[cardId] || FUSION_IDS.includes(cardId) || cardId === "embertoken") continue;
    const q = Math.min(cardLimit(cardId), owned[cardId] || 0,
      clampInt(qty, 0, cardLimit(cardId)));
    if (q > 0) { deck[cardId] = q; total += q; }
  }
  repairRitualDeck(deck, owned);
  total = Object.values(deck).reduce((a, b) => a + b, 0);
  if (total < 20) {
    const rarRank = { UR: 0, SR: 1, R: 2 };
    // Balanced curve, not just strongest cards: a deck of only Lv7-8
    // monsters can never Normal Summon. Low-level monsters first,
    // then Spells/Traps, then mid/high monsters.
    const curve = (id) => {
      const c = pvpCard(id);
      if (c.kind !== "monster") return 1;
      return c.lv <= 4 ? 0 : c.lv <= 6 ? 2 : 3;
    };
    const fill = Object.keys(owned)
      .filter((id) => PVP_CARDS[id] && CARD_INFO[id])
      .sort((a, b) => (curve(a) - curve(b)) ||
        (rarRank[CARD_INFO[a].rar] - rarRank[CARD_INFO[b].rar]) ||
        ((pvpCard(b).atk || 0) - (pvpCard(a).atk || 0)));
    for (const id of fill) {
      while (total < 20 && (deck[id] || 0) < Math.min(cardLimit(id), owned[id] || 0)) {
        deck[id] = (deck[id] || 0) + 1; total++;
      }
      if (total >= 20) break;
    }
  }
  repairRitualDeck(deck, owned);
  total = Object.values(deck).reduce((a, b) => a + b, 0);
  if (total < 20) {
    const ownedTotal = Object.values(owned).reduce((a, b) => a + b, 0);
    return { error: `Ranked PvP needs a deck of 20+ cards from your collection (you own ${ownedTotal}). Open packs in the Shop first.` };
  }
  const list = [];
  for (const [id, q] of Object.entries(deck)) for (let i = 0; i < q; i++) list.push(id);
  const extra = await fusionExtraForUser(db, user.id);
  return { deck: list.slice(0, 30), extra };
}
/* Deck queue/invite adalah snapshot: kartu bisa dijual/dibakar
   sesudah snapshot dibuat. Saat match benar-benar terbentuk, deck
   dibangun ulang dari kepemilikan sekarang — kartu yang sudah
   tidak dimiliki tidak ikut duel. */
async function pvpFreshDeck(db, userId) {
  const row = await db.prepare("SELECT id, username, state FROM users WHERE id = ?")
    .bind(userId).first();
  if (!row) return null;
  const built = await pvpBuildDeck(db, row);
  return built.error ? null : built;
}
function pvpStoredDeck(json) {
  try {
    const v = JSON.parse(json || "[]");
    if (Array.isArray(v)) return { deck: v.filter((id) => !FUSION_IDS.includes(id) && id !== "embertoken"), extra: [] };
    return { deck: (Array.isArray(v.deck) ? v.deck : []).filter((id) => !FUSION_IDS.includes(id) && id !== "embertoken"),
      extra: Array.isArray(v.extra)
        ? [...new Set(v.extra.filter((id) => FUSION_IDS.includes(id)))] : [] };
  } catch { return { deck: [], extra: [] }; }
}
function pvpNewPlayerState(deckList, uidSeq, extra) {
  const deck = pvpShuffle([...deckList]);
  const hand = [];
  for (let i = 0; i < 4 && deck.length; i++) hand.push({ uid: uidSeq.v++, id: deck.pop() });
  return { lp: 5000, deck, hand, grave: 0, graveCards: [], graveUnknown: 0,
           monsters: [null, null, null], st: [null, null, null], timeouts: 0,
           extra: [...new Set((extra || []).filter((id) =>
             FUSION_IDS.includes(id)))],
           extraOwned: [...new Set((extra || []).filter((id) =>
             FUSION_IDS.includes(id)))],
           extraUsed: false };
}
async function pvpCreateMatch(db, a, b, mode) {
  // a/b: {userId, username, deck:[ids]} — first player is a coin flip.
  const first = rand01() < 0.5 ? a : b;
  const second = first === a ? b : a;
  const uidSeq = { v: 1 };
  const now = Date.now();
  const state = {
    players: {
      [a.userId]: pvpNewPlayerState(a.deck, uidSeq, a.extra),
      [b.userId]: pvpNewPlayerState(b.deck, uidSeq, b.extra),
    },
    names: { [a.userId]: a.username, [b.userId]: b.username },
    order: [first.userId, second.userId],
    turnUser: first.userId, turn: 1, turnCount: 1, phase: "main",
    summonUsed: false, firstTurn: true, field: null, deadline: now + PVP_TURN_MS,
    uidSeq: uidSeq.v, eventSeq: 0, events: [],
    log: `${first.username} goes first.`,
    winner: null, endReason: null, rewards: null, startedAt: now,
    mode: mode || "ranked", extraOwnershipV: 1,
    mats: { [a.userId]: await playmatEquipped(db, a.userId),
            [b.userId]: await playmatEquipped(db, b.userId) },
  };
  const id = "pvp_" + randomHex(10);
  await db.prepare(`INSERT INTO pvp_matches
    (id, p1, p2, state, version, status, turn_user, turn_deadline, winner,
     created_at, updated_at, finished_at, rewarded)
    VALUES (?, ?, ?, ?, 1, 'active', ?, ?, NULL, ?, ?, NULL, 0)`)
    .bind(id, a.userId, b.userId, JSON.stringify(state), first.userId,
      state.deadline, now, now).run();
  await Promise.all([
    a.userId > 0 ? ledger(db, a.userId, "pvp_match_start", { matchId: id, opponent: b.username, mode: state.mode }) : null,
    b.userId > 0 ? ledger(db, b.userId, "pvp_match_start", { matchId: id, opponent: a.username, mode: state.mode }) : null,
  ]);
  return { id, p1: a.userId, p2: b.userId, state: JSON.stringify(state),
           version: 1, status: "active", winner: null };
}
async function pvpActiveMatch(db, userId) {
  // Two indexed lookups (p1 / p2) instead of an OR full scan of
  // pvp_matches — this runs inside the queue long-poll loop.
  const [a, b] = await Promise.all([
    db.prepare(`SELECT * FROM pvp_matches
      WHERE p1 = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1`)
      .bind(userId).first(),
    db.prepare(`SELECT * FROM pvp_matches
      WHERE p2 = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1`)
      .bind(userId).first(),
  ]);
  if (!a) return b || null;
  if (!b) return a;
  return a.created_at >= b.created_at ? a : b;
}
function pvpEvent(state, type, by, cardId, msg, extra) {
  state.events.push({ seq: ++state.eventSeq, type, by, cardId: cardId || null, msg,
    ...(extra || {}) });
  if (state.events.length > 40) state.events = state.events.slice(-40);
  state.log = msg;
}
function pvpDraw(state, p, ownerId) {
  // Aturan Yu-Gi-Oh: wajib draw tapi deck kosong = kalah seketika.
  if (state.winner) return false;
  if (!p.deck.length) {
    state.winner = state.order.find((id) => id !== ownerId);
    state.endReason = "deckout";
    state.pending = null;
    return false;
  }
  p.hand.push({ uid: state.uidSeq++, id: p.deck.pop() });
  return true;
}
function pvpCheckEnd(state, actorId) {
  if (state.winner) return true;
  const [x, y] = state.order;
  const lx = state.players[x].lp, ly = state.players[y].lp;
  if (lx > 0 && ly > 0) return false;
  // Both at/below 0 (e.g. burn into a losing clash): the player who
  // just acted wins, mirroring the client duel's win check order.
  state.winner = (lx <= 0 && ly <= 0) ? actorId : (lx <= 0 ? y : x);
  state.endReason = state.endReason || "lp";
  return true;
}
function pvpDiscardToLimit(state, userId) {
  const p = state.players[userId];
  while (p.hand.length > 6) {
    let wi = 0, wv = Infinity;
    p.hand.forEach((h, i) => {
      const c = pvpCard(h.id);
      const v = c.kind === "monster" ? c.atk : 900;
      if (v < wv) { wv = v; wi = i; }
    });
    const gone = p.hand.splice(wi, 1)[0];
    pvpSendToGrave(p, gone.id);
    pvpEvent(state, "discard", userId, gone.id,
      `${state.names[userId]} discards ${pvpCard(gone.id).name} (hand limit 6).`);
  }
}
function pvpEndTurn(state) {
  pvpDiscardToLimit(state, state.turnUser);
  /* atkMod expires end of THIS turn for BOTH sides: a defensive boost
     played on the opponent's turn must not carry into the next turn. */
  for (const pid of state.order)
    state.players[pid].monsters.forEach((m) => { if (m) m.atkMod = 0; });
  const nextId = state.order.find((id) => id !== state.turnUser);
  state.turnUser = nextId;
  state.turnCount++;
  if (nextId === state.order[0]) state.turn++;
  state.phase = "main";
  state.summonUsed = false;
  state.firstTurn = state.turnCount <= 1;
  const nxt = state.players[nextId];
  nxt.extraUsed = false;
  nxt.monsters.forEach((m) => { if (m) m.attacked = false; });
  const drew = pvpDraw(state, nxt, nextId);
  state.deadline = Date.now() + PVP_TURN_MS;
  if (drew) pvpEvent(state, "turn", nextId, null, `${state.names[nextId]}'s turn — draw!`);
  else pvpEvent(state, "end", state.winner, null,
    `${state.names[nextId]} cannot draw — deck is empty. ${state.names[state.winner]} wins!`);
}
async function pvpPersist(db, match, state) {
  const finished = !!state.winner;
  if (!finished) {
    const upd = await db.prepare(`UPDATE pvp_matches SET state = ?, version = version + 1,
        status = ?, turn_user = ?, turn_deadline = ?, winner = ?, updated_at = ?,
        finished_at = ?, rewarded = ?
      WHERE id = ? AND version = ? AND status = 'active'`)
      .bind(JSON.stringify(state), "active",
        state.turnUser, state.deadline, state.winner, Date.now(),
        null, 0, match.id, match.version).run();
    if (!upd.meta || upd.meta.changes !== 1) return false;
    match.version += 1;
    match.state = JSON.stringify(state);
    match.status = "active";
    match.winner = state.winner;
    return true;
  }
  /* FINISHED = satu batch D1 atomik (Bos 19 Des): update match +
     baris pembayaran unik + saldo/RP/misi/cap Coin gratis/ledger.
     Crash di tengah batch = rollback semua (match tetap active,
     retry membayar sekali); crash sesudah batch = sudah terbayar
     semua, poll berikutnya hanya membaca hasil. Tidak ada lagi
     jendela "finished tapi reward hilang separuh / dobel". */
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!state.rewards) await pvpComputeRewards(db, match, state);
    let results;
    try {
      results = await db.batch(pvpRewardStatements(db, match, state));
    } catch (e) {
      const fresh = await db.prepare("SELECT * FROM pvp_matches WHERE id = ?")
        .bind(match.id).first().catch(() => null);
      if (!fresh || fresh.status === "finished" || fresh.version !== match.version)
        return false; // sudah terbayar / state berubah: jangan bayar lagi
      /* Batch rollback (mis. cap Coin gratis keburu dipakai sumber
         lain sehingga CHECK coin gagal): hitung ulang reward dengan
         cap terbaru supaya tampilan = yang terkredit, lalu coba lagi. */
      state.rewards = null;
      if (attempt === 2) throw e;
      continue;
    }
    if (!results[0].meta || results[0].meta.changes !== 1) return false;
    match.version += 1;
    match.state = JSON.stringify(state);
    match.status = "finished";
    match.winner = state.winner;
    match.finished_at = Date.now();
    // Player-duel prediction market settles from this same server
    // state the moment the duel ends (never a client claim). Its own
    // retry path (prediction settle sweep) covers a crash here.
    await settlePvpDuelMarket(db, match).catch(() => {});
    return true;
  }
  return false;
}
/* Semua statement pembayaran reward. Setiap statement sesudah update
   match ter-gate baris pembayaran batch ini (batch_id acak): bila CAS
   match gagal (versi berubah), pembayaran tidak jalan sama sekali;
   bila pembayaran sudah ada (retry sesudah sukses), INSERT menabrak
   PK dan seluruh batch rollback. Coin di-CHECK terhadap cap gratis
   harian di dalam batch yang sama: cap keburu penuh = batch gagal,
   pvpPersist menghitung ulang, tampilan tidak pernah bohong. */
function pvpRewardStatements(db, match, state) {
  const now = Date.now();
  const token = randomHex(8);
  const winner = state.winner;
  const loser = state.order.find((id) => id !== winner);
  const { capped, instantSurrender, mode } = state.rewards;
  const day = serverDay();
  const coinKey = `free_coin|${day}`;
  const stmts = [db.prepare(`UPDATE pvp_matches SET state = ?, version = version + 1,
      status = 'finished', turn_user = ?, turn_deadline = ?, winner = ?,
      updated_at = ?, finished_at = ?, rewarded = 1
    WHERE id = ? AND version = ? AND status = 'active'`)
    .bind(JSON.stringify(state), state.turnUser, state.deadline,
      state.winner, now, now, match.id, match.version)];
  const gate = `EXISTS (SELECT 1 FROM pvp_reward_payments
    WHERE match_id = ? AND user_id = ? AND batch_id = ?)`;
  for (const [uid, reward, isWin] of
       [[winner, state.rewards[winner], true], [loser, state.rewards[loser], false]]) {
    if (uid <= 0) continue; // the BOT has no account, balance or ledger
    stmts.push(db.prepare(`INSERT INTO pvp_reward_payments
        (match_id, user_id, batch_id, gems, coin, rp, win, mode, created_at)
      SELECT ?, ?, ?, ?,
        CASE WHEN COALESCE((SELECT created_at FROM claims
                WHERE user_id = ? AND claim_key = ?), 0) + ? <= ${FREE_COIN_DAILY_CAP}
             THEN ? ELSE -1 END,
        ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM pvp_matches
        WHERE id = ? AND status = 'finished' AND version = ?)`)
      .bind(match.id, uid, token, reward.gems,
        uid, coinKey, reward.coin, reward.coin,
        reward.rp, isWin ? 1 : 0, mode, now,
        match.id, match.version + 1));
    stmts.push(db.prepare(`INSERT OR IGNORE INTO economy
        (user_id, gems, coin, token_tenths, wins, losses, rp, story,
         snapshot_at, updated_at)
      SELECT ?, 0, 0, 0, 0, 0, 0, 0, ?, ? WHERE ${gate}`)
      .bind(uid, now, now, match.id, uid, token));
    stmts.push(db.prepare(`INSERT OR IGNORE INTO claims
        (user_id, claim_key, created_at)
      SELECT ?, ?, 0 WHERE ${gate}`)
      .bind(uid, coinKey, match.id, uid, token));
    stmts.push(db.prepare(`UPDATE claims SET created_at = created_at + ?
      WHERE user_id = ? AND claim_key = ? AND ${gate}`)
      .bind(reward.coin, uid, coinKey, match.id, uid, token));
    stmts.push(db.prepare(`UPDATE economy SET gems = gems + ?, coin = coin + ?,
        wins = wins + ?, losses = losses + ?, rp = rp + ?, updated_at = ?
      WHERE user_id = ? AND ${gate}`)
      .bind(reward.gems, reward.coin,
        mode === "bot" ? 0 : isWin ? 1 : 0,
        mode === "bot" ? 0 : isWin ? 0 : 1,
        reward.rp, now, uid, match.id, uid, token));
    for (const missionId of isWin ? ["duel", "win"] : ["duel"]) {
      const def = MISSIONS_DEF.find((m) => m.id === missionId);
      if (!def) continue;
      stmts.push(db.prepare(`INSERT INTO mission_progress
          (user_id, day, mission_id, prog, claimed)
        SELECT ?, ?, ?, ?, 0 WHERE ${gate}
        ON CONFLICT(user_id, day, mission_id)
        DO UPDATE SET prog = MIN(?, prog + ?)`)
        .bind(uid, day, missionId, Math.min(def.goal, 1),
          match.id, uid, token, def.goal, 1));
    }
    stmts.push(db.prepare(`INSERT INTO transactions
        (user_id, kind, detail, created_at)
      SELECT ?, 'pvp_reward', ?, ? WHERE ${gate}`)
      .bind(uid, JSON.stringify({
        matchId: match.id,
        opponent: state.names[uid === winner ? loser : winner],
        win: isWin, gems: reward.gems, coin: reward.coin, rp: reward.rp,
        capped, instantSurrender, mode, endReason: state.endReason,
        turns: state.turnCount,
      }), now, match.id, uid, token));
  }
  return stmts;
}
async function pvpComputeRewards(db, match, state) {
  const winner = state.winner;
  const loser = state.order.find((id) => id !== winner);
  const dayStart = Date.parse(serverDay() + "T00:00:00+07:00");
  const pairRow = await db.prepare(`SELECT COUNT(*) AS n FROM pvp_matches
    WHERE status = 'finished' AND id != ? AND finished_at >= ?
      AND ((p1 = ? AND p2 = ?) OR (p1 = ? AND p2 = ?))`)
    .bind(match.id, dayStart, winner, loser, loser, winner).first();
  const dailyOf = async (uid) => {
    const r = await db.prepare(`SELECT COUNT(*) AS n FROM pvp_matches
      WHERE status = 'finished' AND id != ? AND finished_at >= ? AND (p1 = ? OR p2 = ?)`)
      .bind(match.id, dayStart, uid, uid).first();
    return r ? r.n : 0;
  };
  const pairToday = pairRow ? pairRow.n : 0;
  const mode = state.mode || "ranked";
  const botDailyOf = async (uid) => {
    const r = await db.prepare(`SELECT COUNT(*) AS n FROM pvp_matches
      WHERE status = 'finished' AND id != ? AND finished_at >= ?
        AND ((p1 = ? AND p2 = ?) OR (p1 = ? AND p2 = ?))`)
      .bind(match.id, dayStart, uid, PVP_BOT_ID, PVP_BOT_ID, uid).first();
    return r ? r.n : 0;
  };
  const humanId = winner === PVP_BOT_ID ? loser : winner;
  const capped = mode === "bot"
    ? (await botDailyOf(humanId)) >= PVP_BOT_DAILY_FULL
    : pairToday >= PVP_PAIR_DAILY_FULL ||
      (await dailyOf(winner)) >= PVP_DAILY_FULL ||
      (await dailyOf(loser)) >= PVP_DAILY_FULL;
  const instantSurrender = state.endReason === "surrender" &&
    (state.turnCount < 3 || Date.now() - state.startedAt < 60000);
  let winReward = { gems: 100, coin: 3, rp: 40 };
  let loseReward = { gems: 30, coin: 1, rp: 10 };
  if (mode === "bot") {
    // Honest bot economy: half-ish of ranked, ZERO RP either way.
    winReward = { gems: 50, coin: 2, rp: 0 };
    loseReward = { gems: 15, coin: 0, rp: 0 };
    if (capped || instantSurrender) {
      winReward = { gems: 0, coin: 0, rp: 0 };
      loseReward = { gems: 0, coin: 0, rp: 0 };
    }
  } else if (instantSurrender) { winReward = { gems: 30, coin: 1, rp: 10 }; loseReward = { gems: 0, coin: 0, rp: 0 }; }
  else if (capped) { winReward = { gems: 0, coin: 0, rp: 10 }; loseReward = { gems: 0, coin: 0, rp: 0 }; }
  /* Tampilan Coin harus sama dengan yang dikreditkan: intip sisa
     cap Coin gratis hari ini (reservasi atomik tetap di pay). */
  for (const [uid, reward] of [[winner, winReward], [loser, loseReward]]) {
    if (uid > 0 && reward.coin > 0) {
      const row = await db.prepare(
        "SELECT created_at FROM claims WHERE user_id = ? AND claim_key = ?")
        .bind(uid, `free_coin|${serverDay()}`).first();
      const used = row ? Number(row.created_at) || 0 : 0;
      reward.coin = Math.min(reward.coin, Math.max(0, FREE_COIN_DAILY_CAP - used));
    }
  }
  state.rewards = { [winner]: winReward, [loser]: loseReward, capped, instantSurrender, mode };
}
/* Jeda baca popup aktivasi PvP (Bos 19 Des 22:42): popup di klien
   TANPA timer sampai Close, tetapi deadline server dijeda hanya
   maks 60 detik per popup dan maks 180 detik total per pemain per
   match. Sesudah batas itu server jalan lagi walau popup masih
   terbuka di klien, jadi popup tidak bisa dipakai menahan duel
   tanpa batas. Deadline turn + ack/respons digeser sebesar waktu
   jeda yang benar-benar dipakai. */
const PVP_READING_PAUSE_MS = 60000;
const PVP_READING_PAUSE_TOTAL_MS = 180000;
function pvpReadingPauses(state) {
  if (!state.readingPauses || typeof state.readingPauses !== "object" ||
      Array.isArray(state.readingPauses)) state.readingPauses = {};
  return state.readingPauses;
}
function pvpReadingPauseElapsed(pause, now) {
  return Math.max(0, Math.min(now - pause.startedAt, pause.capMs));
}
function pvpReadingPauseShift(state, now = Date.now()) {
  return Object.values(pvpReadingPauses(state)).reduce(
    (m, pause) => Math.max(m, pvpReadingPauseElapsed(pause, now)), 0);
}
function pvpReadingPauseActive(state, now = Date.now()) {
  return Object.values(pvpReadingPauses(state)).some(
    (pause) => now - pause.startedAt < pause.capMs);
}
function pvpFinalizeReadingPauses(state, now, endingUserId = null) {
  const pauses = pvpReadingPauses(state);
  const entries = Object.entries(pauses);
  if (!entries.length) return 0;
  const targets = new Set(entries
    .filter(([uid, pause]) => String(uid) === String(endingUserId) ||
      now - pause.startedAt >= pause.capMs)
    .map(([uid]) => String(uid)));
  if (!targets.size) return 0;
  const shift = pvpReadingPauseShift(state, now);
  state.deadline = (state.deadline || now) + shift;
  if (state.pending) {
    if (state.pending.ackDeadline) state.pending.ackDeadline += shift;
    if (state.pending.deadline) state.pending.deadline += shift;
  }
  if (!state.readingPauseUsed || typeof state.readingPauseUsed !== "object")
    state.readingPauseUsed = {};
  if (!state.readingPauseTotalMs ||
      typeof state.readingPauseTotalMs !== "object")
    state.readingPauseTotalMs = {};
  for (const [uid, pause] of entries) {
    const elapsed = pvpReadingPauseElapsed(pause, now);
    state.readingPauseTotalMs[uid] =
      (state.readingPauseTotalMs[uid] || 0) + elapsed;
    if (targets.has(String(uid))) {
      const used = state.readingPauseUsed[uid] || [];
      if (!used.includes(pause.eventSeq)) used.push(pause.eventSeq);
      state.readingPauseUsed[uid] = used.slice(-80);
      delete pauses[uid];
    } else {
      /* Jeda pemain lain masih jalan: sisa batasnya dihitung dari
         sekarang, supaya total geseran deadline = lama timeline
         benar-benar dijeda, bukan jumlah dua jeda yang tumpang tindih. */
      pause.capMs -= elapsed;
      pause.startedAt = now;
      if (pause.capMs <= 0) {
        const used = state.readingPauseUsed[uid] || [];
        if (!used.includes(pause.eventSeq)) used.push(pause.eventSeq);
        state.readingPauseUsed[uid] = used.slice(-80);
        delete pauses[uid];
      }
    }
  }
  return shift;
}
/* Turn timer: expiry auto-passes; PVP_MAX_TIMEOUTS timeouts = forfeit.
   Runs on every poll/action so a disconnected player cannot stall a
   duel forever, and a reconnecting player finds the state intact. */
async function pvpApplyTimeout(db, match) {
  if (!match || match.status !== "active") return match;
  const state = JSON.parse(match.state);
  if (state.winner) return match;
  if (state.extraOwnershipV !== 1) {
    /* Match created before ordinary Fusion ownership: prune the old
       free-for-everyone Extra Deck to what each human really owns
       (pack copy or Fusion NFT) exactly once. Bot keeps only the
       Fusion monsters whose named UR + Lv.4 materials are in its deck. */
    pvpNormalizeExtra(state);
    for (const uid of state.order) {
      const owned = uid === PVP_BOT_ID ? PVP_BOT_EXTRA
        : await fusionExtraForUser(db, uid);
      const pl = state.players[uid];
      pl.extra = (pl.extra || []).filter((id) => owned.includes(id));
      pl.extraOwned = [...owned];
    }
    state.extraOwnershipV = 1;
    await pvpPersist(db, match, state);
    match = await db.prepare("SELECT * FROM pvp_matches WHERE id = ?")
      .bind(match.id).first() || match;
    return pvpApplyTimeout(db, match);
  }
  if (Object.keys(pvpReadingPauses(state)).length) {
    const shift = pvpFinalizeReadingPauses(state, Date.now());
    if (pvpReadingPauseActive(state)) {
      if (shift) await pvpPersist(db, match, state);
      return match;
    }
    if (shift && !(await pvpPersist(db, match, state))) return match;
  }
  if (state.pending) {
    /* Deadline respons baru jalan sesudah prompt benar-benar tampil
       dan di-ack klien; sebelum ack yang berlaku batas ack (antrean
       animasi bot tidak memakan waktu jawab). Pend lama tanpa field
       ack memakai deadline aslinya. */
    const pend = state.pending;
    const expiry = pend.ackedAt ? pend.deadline
      : (pend.ackDeadline || pend.deadline);
    if (Date.now() <= expiry) return match;
    pvpResolvePending(state, false); // response window expired = pass
    pvpProcessWispQueue(state);
    await pvpPersist(db, match, state);
    if (!state.winner && !state.pending && state.turnUser === PVP_BOT_ID)
      return pvpRunBotTurn(db, match);
    return match;
  }
  if (state.turnUser === PVP_BOT_ID) return pvpRunBotTurn(db, match);
  if (Date.now() <= state.deadline) return match;
  const idle = state.players[state.turnUser];
  idle.timeouts = (idle.timeouts || 0) + 1;
  if (idle.timeouts >= PVP_MAX_TIMEOUTS) {
    state.winner = state.order.find((id) => id !== state.turnUser);
    state.endReason = "timeout";
    pvpEvent(state, "end", state.winner, null,
      `${state.names[state.turnUser]} timed out — ${state.names[state.winner]} wins!`);
  } else {
    pvpEvent(state, "timeout", state.turnUser, null,
      `${state.names[state.turnUser]} ran out of time — turn passed (${idle.timeouts}/${PVP_MAX_TIMEOUTS} timeouts).`);
    pvpEndTurn(state);
  }
  await pvpPersist(db, match, state);
  return match;
}
function pvpView(match, userId) {
  const state = JSON.parse(match.state);
  pvpNormalizeExtra(state); pvpNormalizeGrave(state);
  const foeId = state.order.find((id) => id !== userId);
  const me = state.players[userId], foe = state.players[foeId];
  const monsterView = (m, own) => {
    if (!m) return null;
    if (!own && !m.faceup) return { facedown: true, pos: m.pos };
    return { id: m.id, pos: m.pos, faceup: m.faceup, atkMod: m.atkMod || 0,
      attacked: !!m.attacked, effTurn: m.effTurn ?? -1,
      negatedTurn: m.negatedTurn ?? null, token: !!m.token,
      noAttackTurn: m.noAttackTurn ?? null,
      ...(own ? { posTurn: m.posTurn ?? null } : {}) };
  };
  return {
    matchId: match.id, version: match.version, status: match.status,
    mode: state.mode || "ranked",
    turn: state.turn, turnCount: state.turnCount, phase: state.phase,
    myTurn: match.status === "active" && state.turnUser === userId,
    summonUsed: state.summonUsed, firstTurn: state.firstTurn,
    field: state.field ? { id: state.field.id, mine: state.field.owner === userId } : null,
    deadline: state.deadline +
      (match.status === "active" ? pvpReadingPauseShift(state) : 0),
    readingPause: match.status === "active" &&
      pvpReadingPauseActive(state) ? {
        mine: !!pvpReadingPauses(state)[userId],
        eventSeq: (pvpReadingPauses(state)[userId] ||
          Object.values(pvpReadingPauses(state))[0] || {}).eventSeq || null,
      } : null,
    serverNow: Date.now(),
    log: state.log, events: state.events.map((e) => ({ ...e, mine: e.by === userId })),
    pending: match.status === "active" && state.pending ? {
      id: state.pending.id, stage: state.pending.stage,
      mine: state.pending.responderId === userId,
      deadline: state.pending.deadline
        ? state.pending.deadline + pvpReadingPauseShift(state) : null,
      ackDeadline: state.pending.ackDeadline
        ? state.pending.ackDeadline + pvpReadingPauseShift(state) : null,
      acked: !!state.pending.ackedAt,
      responseMs: PVP_RESPONSE_MS,
      trapId: state.pending.responderId === userId ? state.pending.trapId : null,
      options: state.pending.responderId === userId
        ? (state.pending.stage === "allfather"
            ? [{ id: "allfather", zone: -2 }]
            : state.pending.stage === "veil"
            ? state.players[userId].hand
                .filter((h) => pvpCard(h.id).fx === "handtrap")
                .map((h) => ({ id: h.id, zone: h.uid }))
            : state.pending.stage === "wisp"
            ? [...new Map(state.players[userId].deck
                .map((id, i) => ({ id, i }))
                .filter((x) => pvpCard(x.id).kind === "monster" && pvpCard(x.id).lv === 4)
                .map((x) => [x.id, x])).values()]
                .map((x) => ({ id: x.id, zone: x.i }))
            : [...((state.pending.stage === "counter" || state.pending.stage === "trapcounter" ||
                    state.pending.stage === "countercounter" ||
                    state.pending.stage === "veilcounter") && pvpAllfather(state, userId)
                ? [{ id: "allfather", zone: -2 }] : []),
               ...state.players[userId].st.map((x, i) => x && (state.pending.stage === "counter" || state.pending.stage === "trapcounter" ||
                    state.pending.stage === "countercounter" ||
                    state.pending.stage === "veilcounter"
            ? pvpCard(x.id).fx === "counter" &&
              (x.setTurn === undefined || x.setTurn < state.turnCount)
            : state.pending.stage === "fieldcounter"
            ? pvpCard(x.id).fx === "fieldcounter" &&
              (x.setTurn === undefined || x.setTurn < state.turnCount)
            : pvpResponseOk(state,state.players[userId],x,state.pending.target,state.pending.attackerId))
            ? { id: x.id, zone: i } : null).filter(Boolean)])
        : [],
      cardId: state.pending.responderId === userId ? (state.pending.cardId || null) : null,
      attackerZone: state.pending.attackerZone, target: state.pending.target,
      fieldId: state.pending.fieldId || null,
    } : null,
    winner: state.winner ? (state.winner === userId ? "me" : "foe") : null,
    endReason: state.endReason,
    myReward: state.rewards ? state.rewards[userId] : null,
    rewardCapped: state.rewards ? !!state.rewards.capped : false,
    me: {
      mat: (state.mats || {})[userId] || null,
      lp: me.lp, hand: me.hand, deckCount: me.deck.length, grave: me.grave,
      graveCards: [...me.graveCards],
      monsters: me.monsters.map((m) => monsterView(m, true)),
      extra: [...(me.extra || [])],
      extraOwned: [...(me.extraOwned || me.extra || [])],
      extraUsed: !!me.extraUsed,
      ritualDeckIds: {
        monster: me.deck.find((id) => pvpCard(id).ritual && pvpCard(id).kind === "monster") || null,
        spell: me.deck.find((id) => pvpCard(id).fx === "ritual") || null,
      },
      st: me.st.map((s) => (s ? { id: s.id, setTurn: s.setTurn ?? null,
        equip: !!s.equip, equipZone: s.equipZone ?? null } : null)),
      timeouts: me.timeouts || 0,
    },
    foe: {
      mat: (state.mats || {})[foeId] || null,
      name: state.names[foeId], isBot: foeId === PVP_BOT_ID,
      lp: foe.lp, handCount: foe.hand.length,
      deckCount: foe.deck.length, grave: foe.grave,
      graveCards: [...foe.graveCards],
      monsters: foe.monsters.map((m) => monsterView(m, false)),
      extraCount: (foe.extra || []).length,
      st: foe.st.map((s) => (s ? (s.equip
        ? { id: s.id, equip: true, equipZone: s.equipZone ?? null }
        : { set: true }) : null)),
      timeouts: foe.timeouts || 0,
    },
  };
}
const PVP_FIELD_MODS = { fieldmyth:[300,-200], fieldgods:[300,-200],
  fielddragon:[300,-200], fieldmecha:[300,-200] };
function pvpFieldMatch(state, m) {
  const pack = CARD_INFO[m.id] ? CARD_INFO[m.id].pack : FUSION_PACK[m.id];
  return !!(state && state.field && CARD_INFO[state.field.id] &&
    pack && CARD_INFO[state.field.id].pack === pack);
}
function pvpFieldMod(state, m) {
  return pvpFieldMatch(state, m) ? (PVP_FIELD_MODS[state.field.id] || [0,0]) : [0,0];
}
function pvpAtk(state, m) {
  return Math.max(0, pvpCard(m.id).atk + (m.atkMod || 0) +
    pvpFieldMod(state, m)[0] + pvpEquipAtk(state, m));
}
function pvpDef(state, m) {
  return Math.max(0, pvpCard(m.id).def + pvpFieldMod(state, m)[1]);
}
function pvpPlaceMonster(p, id, pos, turnCount, zone) {
  /* Kolom DIPILIH pemain (Bos 19 Des): zona pilihan dipakai persis;
     tanpa zona (bot) kolom kosong pertama. Zona terisi tidak pernah
     ditimpa — pemanggil memvalidasi sebelum mutasi apa pun. */
  const i = Number.isInteger(zone) ? zone : p.monsters.findIndex((m) => !m);
  if (i < 0 || i > 2 || p.monsters[i]) return -1;
  p.monsters[i] = { id, pos, faceup: pos === "atk", atkMod: 0, attacked: false, posTurn: turnCount ?? 0, effTurn: -1 };
  return i;
}
/* Validasi kolom summon pilihan pemain dari state server sendiri.
   willFree = zona yang akan kosong karena bahan/Tribute pergi, jadi
   pemain boleh summon ke kolom bekas bahannya sendiri. Manusia wajib
   mengirim zone; bot otomatis kolom kosong/bekas bahan pertama.
   Mengembalikan {zone} atau {error} — belum ada mutasi saat error. */
function pvpSummonZone(userId, action, me, willFree) {
  const free = (willFree || []).filter((j) => Number.isInteger(j) && j >= 0 && j <= 2);
  const legal = (j) => Number.isInteger(j) && j >= 0 && j <= 2 &&
    (!me.monsters[j] || free.includes(j));
  if (action.zone !== undefined) {
    if (!legal(action.zone))
      return { error: "Choose an empty Monster Zone on your field." };
    return { zone: action.zone };
  }
  if (userId === PVP_BOT_ID) {
    const z = [0, 1, 2].find((j) => legal(j));
    return z === undefined ? { error: "Monster Zones are full." } : { zone: z };
  }
  return { error: "Choose an empty Monster Zone on your field." };
}
function pvpSummonFx(state, sideId, cardId) {
  const c = pvpCard(cardId);
  const foeId = state.order.find((id) => id !== sideId);
  if (c.fx === "burn") { state.players[foeId].lp -= 200; return `${c.name} burns for 200 damage!`; }
  if (c.fx === "fusionburn") { state.players[foeId].lp -= 500; return `${c.name} eclipses the field — 500 damage!`; }
  if (c.fx === "ritualburn") { state.players[foeId].lp -= 400; return `${c.name} burns for 400 damage!`; }
  if (c.fx === "heal") { state.players[sideId].lp += 500; return `${c.name} restores 500 LP.`; }
  if (c.fx === "draw") {
    return pvpDraw(state, state.players[sideId], sideId)
      ? `${c.name} draws 1 card.`
      : `${c.name} — ${state.names[sideId]} cannot draw, deck is empty!`;
  }
  return null;
}
function pvpRitualPlan(p, excludeUids, lv) {
  const mats = [];
  p.hand.forEach((h) => {
    const c = pvpCard(h.id);
    if (c.kind === "monster" && !excludeUids.includes(h.uid))
      mats.push({ src: "hand", uid: h.uid, id: h.id, lv: c.lv });
  });
  p.monsters.forEach((m, i) => { if (m) mats.push({ src: "field", i, id: m.id, lv: pvpCard(m.id).lv }); });
  let best = null;
  for (let mask = 1; mask < (1 << mats.length); mask++) {
    const sel = mats.filter((_, j) => (mask >> j) & 1);
    const sum = sel.reduce((a, m) => a + m.lv, 0);
    if (sum < lv) continue;
    const field = sel.filter((m) => m.src === "field").length;
    if (!p.monsters.some((m) => !m) && !field) continue;
    const score = (sum - lv) * 10 + field * 3 + sel.length;
    if (!best || score < best.score)
      best = { sel, sum, score, names: sel.map((m) => pvpCard(m.id).name.split(",")[0] + ` Lv.${m.lv}`) };
  }
  return best;
}
const PVP_RESPONSE_MS = 30000;
/* Batas ack prompt: antrean animasi bot/lawan boleh jalan dulu,
   jam 30 detik baru mulai saat prompt tampil + di-ack. Total
   penantian lawan terikat ack+respons (75 dtk), tidak tanpa batas. */
const PVP_ACK_MS = 45000;
function pvpPendingFields(state, turnRemaining) {
  const now = Date.now();
  const ackDeadline = now + PVP_ACK_MS;
  const prevDeadline = state.deadline || now;
  state.deadline = ackDeadline;
  return { createdAt: now, ackDeadline, ackedAt: null, deadline: null,
    turnRemaining: turnRemaining !== undefined ? turnRemaining
      : Math.max(5000, prevDeadline - now) };
}
/* Resolve attack damage after any Trap/Counter window. Attacker
   identity is re-validated: if it left the field, the attack is
   cancelled with no damage (Sam bug: destroyed attacker still hit). */
function pvpResolveAttackDamage(state, attackerId, ai2, di) {
  const foeId = state.order.find((id) => id !== attackerId);
  const me = state.players[attackerId], foe = state.players[foeId];
  const att = me.monsters[ai2];
  if (!att || !att.faceup || att.pos !== "atk") {
    pvpEvent(state, "attack", attackerId, null, "The attack is cancelled — the attacker is gone.");
    return;
  }
  const attName = pvpCard(att.id).name;
  const direct = di === null || di === undefined;
  if (direct) {
    foe.lp -= pvpAtk(state, att);
    pvpEvent(state, "attack", attackerId, att.id, `${attName} attacks directly for ${pvpAtk(state, att)}!`);
  } else {
    const def = foe.monsters[di];
    if (!def) {
      pvpEvent(state, "attack", attackerId, att.id, "The attack is cancelled — the target is gone.");
      return;
    }
    const wasFacedown = !def.faceup;
    def.faceup = true;
    const defName = pvpCard(def.id).name;
    if (def.pos === "atk") {
      const diff = pvpAtk(state, att) - pvpAtk(state, def);
      if (diff > 0) {
        foe.lp -= diff;
        if (pvpBattleProtectReady(state, def)) {
          def.effTurn = state.turnCount;
          pvpEvent(state, "attack", attackerId, att.id, `${attName} attacks ${defName}! ${diff} damage. ${defName} survives by its effect — it cannot be destroyed by battle this turn!`);
        } else {
          const dead = pvpSendMonsterToGrave(foe, di);
          pvpEvent(state, "attack", attackerId, att.id, `${attName} destroys ${defName}! ${diff} damage.`);
          pvpQueueWisp(state, foeId, dead);
        }
      } else if (diff < 0) {
        me.lp += diff;
        if (pvpBattleProtectReady(state, att)) {
          att.effTurn = state.turnCount;
          pvpEvent(state, "attack", attackerId, att.id, `${defName} wins the clash! ${-diff} damage. ${attName} survives by its effect — it cannot be destroyed by battle this turn!`);
        } else {
          const dead = pvpSendMonsterToGrave(me, ai2);
          pvpEvent(state, "attack", attackerId, att.id, `${defName} wins the clash against ${attName}! ${-diff} damage.`);
          pvpQueueWisp(state, attackerId, dead);
        }
      } else {
        const attSaved = pvpBattleProtectReady(state, att);
        const defSaved = pvpBattleProtectReady(state, def);
        if (attSaved) att.effTurn = state.turnCount;
        if (defSaved) def.effTurn = state.turnCount;
        const deadDef = !defSaved ? pvpSendMonsterToGrave(foe, di) : null;
        const deadAtt = !attSaved ? pvpSendMonsterToGrave(me, ai2) : null;
        pvpEvent(state, "attack", attackerId, att.id,
          attSaved || defSaved
            ? `${attName} and ${defName} clash at equal strength! ${(attSaved ? attName : defName)} survives by its effect — it cannot be destroyed by battle this turn!`
            : `${attName} and ${defName} destroy each other!`);
        pvpQueueWisp(state, foeId, deadDef);
        pvpQueueWisp(state, attackerId, deadAtt);
      }
    } else {
      const diff = pvpAtk(state, att) - pvpDef(state, def);
      if (diff > 0 && pvpBattleProtectReady(state, def)) {
        def.effTurn = state.turnCount;
        pvpEvent(state, "attack", attackerId, att.id,
          `${attName} attacks ${defName}! ${defName} survives by its effect — it cannot be destroyed by battle this turn!`);
      } else if (diff > 0) {
        const dead = pvpSendMonsterToGrave(foe, di);
        const piercing = pvpHasPiercing(state, att);
        if (piercing) foe.lp -= diff;
        pvpEvent(state, "attack", attackerId, att.id,
          piercing
            ? `${attName} breaks through ${wasFacedown ? "the face-down " : ""}${defName}'s defense — piercing damage ${diff}!`
            : `${attName} breaks through ${wasFacedown ? "the face-down " : ""}${defName}'s defense!`);
        pvpQueueWisp(state, foeId, dead);
      } else if (diff < 0) {
        me.lp += diff;
        pvpEvent(state, "attack", attackerId, att.id, `${defName}'s defense holds! ${-diff} damage.`);
      } else {
        pvpEvent(state, "attack", attackerId, att.id, `${attName}'s attack is blocked — equal strength.`);
      }
    }
  }
  pvpCheckEnd(state, attackerId);
}
function pvpApplyTrapEffect(state, pend) {
  const me = state.players[pend.attackerId], foe = state.players[pend.defenderId];
  const att = me.monsters[pend.attackerZone];
  const trapName = pvpCard(pend.trapId).name;
  const fx = pvpCard(pend.trapId).fx;
  if (!att) { pvpEvent(state, "trap", pend.defenderId, pend.trapId, `${trapName} springs, but the attacker is already gone.`); return; }
  const attName = pvpCard(att.id).name;
  if (fx === "destroy") {
    if (pvpOmegaProtect(state, pend.attackerId, pend.attackerZone)) {
      pvpEvent(state, "spell", pend.defenderId, pend.trapId, `${trapName} strikes ${attName}, but it survives by its effect — it cannot be destroyed by card effects this turn!`);
      pvpResolveAttackDamage(state, pend.attackerId, pend.attackerZone, pend.target);
      return;
    }
    const dead = pvpSendMonsterToGrave(me, pend.attackerZone);
    pvpEvent(state, "spell", pend.defenderId, pend.trapId, `${trapName} destroys ${attName}!`);
    pvpQueueWisp(state, pend.attackerId, dead);
  } else if (fx === "facedown") {
    pvpFlipFaceDown(me, pend.attackerZone);
    pvpEvent(state, "spell", pend.defenderId, pend.trapId,
      `${trapName} flips ${attName} face-down in Defense Position — the attack is negated!`);
  } else if (fx === "boost" && pend.target !== null && foe.monsters[pend.target]) {
    foe.monsters[pend.target].atkMod = (foe.monsters[pend.target].atkMod || 0) + 700;
    pvpEvent(state, "spell", pend.defenderId, pend.trapId, `${trapName}: ${pvpCard(foe.monsters[pend.target].id).name} gains 700 ATK!`);
    pvpResolveAttackDamage(state, pend.attackerId, pend.attackerZone, pend.target);
  } else if (fx === "mirror") {
    if (pvpOmegaProtect(state, pend.attackerId, pend.attackerZone)) {
      pvpEvent(state, "trap", pend.defenderId, pend.trapId, `${trapName} strikes ${attName}, but it survives by its effect — it cannot be destroyed by card effects this turn!`);
      pvpResolveAttackDamage(state, pend.attackerId, pend.attackerZone, pend.target);
      return;
    }
    const dead = pvpSendMonsterToGrave(me, pend.attackerZone);
    pvpEvent(state, "trap", pend.defenderId, pend.trapId, `${trapName} destroys ${attName}!`);
    pvpQueueWisp(state, pend.attackerId, dead);
  } else if (fx === "weaken") {
    const before = pvpAtk(state, att);
    att.atkMod = (att.atkMod || 0) - 800;
    pvpEvent(state, "trap", pend.defenderId, pend.trapId, `${trapName}: ${attName} loses 800 ATK (${before} → ${pvpAtk(state, att)})!`);
    pvpResolveAttackDamage(state, pend.attackerId, pend.attackerZone, pend.target);
  } else if (fx === "stkill") {
    // Set Quick-Play Shatter/Banish merespons serangan: hancurkan
    // Field Spell penyerang (prioritas) atau 1 kartu Set-nya, lalu
    // serangan tetap lanjut.
    if (state.field && state.field.owner === pend.attackerId) {
      const dead = state.field; state.field = null; pvpSendToGrave(me, dead.id);
      pvpEvent(state, "spell", pend.defenderId, pend.trapId,
        `${trapName} destroys the Field Spell ${pvpCard(dead.id).name}! The attack continues!`);
    } else {
      const zi = me.st.findIndex(Boolean);
      if (zi >= 0) pvpSendStToGrave(me, zi);
      pvpEvent(state, "spell", pend.defenderId, pend.trapId,
        `${trapName} destroys a Set card! The attack continues!`);
    }
    pvpResolveAttackDamage(state, pend.attackerId, pend.attackerZone, pend.target);
  } else if (fx === "snare") { // Web of Arachne dkk: negate + Defense + draw, BUKAN ATK-500
    att.pos = "def";
    const drew = pvpDraw(state, foe, pend.defenderId);
    pvpEvent(state, "trap", pend.defenderId, pend.trapId, drew
      ? `${trapName} negates the attack, switches ${attName} to Defense Position, and ${state.names[pend.defenderId]} draws 1 card!`
      : `${trapName} negates the attack — ${state.names[pend.defenderId]} cannot draw, deck is empty!`);
  }
}
function pvpConsumeActivation(state, activatorId, action) {
  const p = state.players[activatorId];
  if (action.type === "spell" && Number.isInteger(action.setZone)) {
    pvpSendStToGrave(p, action.setZone);
  } else if (action.type === "fieldCounter") {
    pvpSendStToGrave(p, action.setZone);
  } else {
    const uid = action.type === "ritual" ? action.spellUid : action.handUid;
    const gone = p.hand.find((h) => h.uid === uid);
    p.hand = p.hand.filter((h) => h.uid !== uid);
    if (gone) pvpSendToGrave(p, gone.id);
  }
}
/* Allfather gate: lawan punya Allfather siap -> aktivasi Spell/Trap
   ditahan. Bot otomatis menegasikan; manusia memilih lewat pending.
   Return true bila aktivasi sudah ditangani gate. */
function pvpAllfatherGate(state, activatorId, cardId, action) {
  if (action._afChecked) return false;
  const foeId = state.order.find((id) => id !== activatorId);
  const af = pvpAllfather(state, foeId);
  if (!af) return false;
  const checked = { ...action, _afChecked: true };
  if (foeId === PVP_BOT_ID) {
    af.m.effTurn = state.turnCount;
    pvpConsumeActivation(state, activatorId, checked);
    pvpEvent(state, "trap", foeId, "allfather",
      `Allfather Storm King negates ${pvpCard(cardId).name}!`);
    return true;
  }
  state.pending = {
    id: (state.eventSeq || 0) + 1, stage: "allfather",
    activatorId, responderId: foeId, defenderId: foeId,
    cardId, spellAction: checked, attackerZone: null, target: null,
    ...pvpPendingFields(state),
  };
  pvpEvent(state, "spell", activatorId, cardId,
    `${state.names[activatorId]} activates ${pvpCard(cardId).name}! ${state.names[foeId]} may negate with Allfather Storm King…`);
  return true;
}

/* Veil of the Fallen Star gate: lawan boleh membuang Hand Trap dari
   tangan saat Lv.5+ di-Summon face-up. Summon belum diterapkan
   selama prompt; aktivasi Veil bisa dibalas Counter/Allfather
   summoner. Return true bila summon ditangani gate. */
function pvpVeilWorthIt(id) {
  const c = pvpCard(id);
  return !!(c.fx || FUSION_IDS.includes(id) || c.ritual || c.atk >= 2600);
}
function pvpVeilChainGate(state, summonerId, defenderId, summonedId, action) {
  const summoner = state.players[summonerId];
  const af = pvpAllfather(state, summonerId);
  const ctrIdx = summoner.st.findIndex((x) => x && pvpCard(x.id).fx === "counter" &&
    (x.setTurn === undefined || x.setTurn < state.turnCount));
  const checked = { ...action, _veilChecked: true };
  if (!af && ctrIdx < 0) {
    pvpApplyAction(state, summonerId, { ...checked, _veilNegated: true });
    return true;
  }
  if (summonerId === PVP_BOT_ID) {
    if (af) {
      af.m.effTurn = state.turnCount;
      pvpEvent(state, "trap", summonerId, "allfather",
        `Allfather Storm King negates Veil of the Fallen Star! ${pvpCard(summonedId).name}'s effects apply!`);
    } else {
      const ctr = summoner.st[ctrIdx];
      pvpSendStToGrave(summoner, ctrIdx);
      pvpEvent(state, "trap", summonerId, ctr.id,
        `Counter Trap ${pvpCard(ctr.id).name} negates Veil of the Fallen Star! ${pvpCard(summonedId).name}'s effects apply!`);
    }
    pvpApplyAction(state, summonerId, checked);
    return true;
  }
  state.pending = {
    id: (state.eventSeq || 0) + 1, stage: "veilcounter",
    activatorId: defenderId, responderId: summonerId, defenderId,
    cardId: "veilfallenstar", trapId: "veilfallenstar",
    summonedId, spellAction: checked, counterZone: ctrIdx,
    attackerZone: null, target: null,
    ...pvpPendingFields(state),
  };
  pvpEvent(state, "handtrap", defenderId, "veilfallenstar",
    `${state.names[defenderId]} discards Veil of the Fallen Star! ${state.names[summonerId]} may Counter…`);
  return true;
}
function pvpVeilGate(state, summonerId, summonedId, action) {
  if (action._veilChecked) return false;
  const c = pvpCard(summonedId);
  if (!c || c.lv < 5) return false;
  const defenderId = state.order.find((id) => id !== summonerId);
  const defender = state.players[defenderId];
  const hi = defender.hand.findIndex((h) => pvpCard(h.id).fx === "handtrap");
  if (hi < 0) return false;
  const checked = { ...action, _veilChecked: true };
  if (defenderId === PVP_BOT_ID) {
    if (!pvpVeilWorthIt(summonedId)) return false;
    defender.hand.splice(hi, 1);
    pvpSendToGrave(defender, "veilfallenstar");
    pvpEvent(state, "handtrap", defenderId, "veilfallenstar",
      `${state.names[defenderId]} discards Veil of the Fallen Star — ${c.name}'s effects are negated this turn!`);
    return pvpVeilChainGate(state, summonerId, defenderId, summonedId, checked);
  }
  state.pending = {
    id: (state.eventSeq || 0) + 1, stage: "veil",
    activatorId: summonerId, responderId: defenderId, defenderId,
    cardId: summonedId, trapId: "veilfallenstar", summonedId,
    spellAction: checked, attackerZone: null, target: null,
    ...pvpPendingFields(state),
  };
  pvpEvent(state, "summonDeclare", summonerId, summonedId,
    `${state.names[summonerId]} Summons ${c.name}! ${state.names[defenderId]} may activate Veil of the Fallen Star…`);
  return true;
}
/* Chain lapis 3 (Bos 19 Des): Counter Trap PENYERANG bisa dibalas
   defender dengan Allfather / Counter Trap legal. Return true bila
   chain ditangani di sini (bot defender otomatis / prompt manusia);
   false = tidak ada balasan, Counter penyerang resolve seperti biasa.
   Counter defender yang baru di-Set giliran ini tidak legal. */
function pvpCounterCounterGate(state, pend, attackerCounterZone) {
  const defenderId = pend.defenderId, attackerId = pend.attackerId;
  const def = state.players[defenderId], att = state.players[attackerId];
  const atkCtr = att.st[attackerCounterZone];
  if (!atkCtr || pvpCard(atkCtr.id).fx !== "counter") return false;
  const af = pvpAllfather(state, defenderId);
  const ctrIdx = def.st.findIndex((x) => x && pvpCard(x.id).fx === "counter" &&
    (x.setTurn === undefined || x.setTurn < state.turnCount));
  if (!af && ctrIdx < 0) return false;
  if (defenderId === PVP_BOT_ID) {
    pvpSendStToGrave(att, attackerCounterZone);
    if (af) {
      af.m.effTurn = state.turnCount;
      pvpEvent(state, "trap", defenderId, "allfather",
        `Allfather Storm King negates ${pvpCard(atkCtr.id).name}! ${pvpCard(pend.trapId).name} resolves!`);
    } else {
      const ctr = def.st[ctrIdx]; pvpSendStToGrave(def, ctrIdx);
      pvpEvent(state, "trap", defenderId, ctr.id,
        `Counter Trap ${pvpCard(ctr.id).name} negates ${pvpCard(atkCtr.id).name}! ${pvpCard(pend.trapId).name} resolves!`);
    }
    pvpApplyTrapEffect(state, pend);
    return true;
  }
  state.pending = { ...pend, stage: "countercounter",
    responderId: defenderId, counterZone: ctrIdx,
    attackerCounterZone, cardId: atkCtr.id,
    ...pvpPendingFields(state, pend.turnRemaining) };
  pvpEvent(state, "trap", attackerId, atkCtr.id,
    `Counter Trap ${pvpCard(atkCtr.id).name} springs! ${state.names[defenderId]} may Counter…`);
  return true;
}
/* Continue a pending attack after the responder chose (or timed out
   = pass). Trap stage -> maybe Counter stage -> maybe
   Counter-Counter stage -> trap effect / damage. */
function pvpResolvePending(state, activate) {
  const pend = state.pending;
  if (!pend) return;
  pvpNormalizeGrave(state);
  state.pending = null;
  state.deadline = Date.now() + Math.max(5000, pend.turnRemaining || PVP_TURN_MS);
  if (pend.stage === "allfather") {
    const af = pvpAllfather(state, pend.responderId);
    if (activate && af) {
      af.m.effTurn = state.turnCount;
      pvpConsumeActivation(state, pend.activatorId, pend.spellAction);
      pvpEvent(state, "trap", pend.responderId, "allfather",
        `Allfather Storm King negates ${pvpCard(pend.cardId).name}!`);
      return;
    }
    pvpApplyAction(state, pend.activatorId, pend.spellAction);
    return;
  }
  if (pend.stage === "veil") {
    if (!activate) {
      pvpApplyAction(state, pend.activatorId, pend.spellAction);
      return;
    }
    const defender = state.players[pend.responderId];
    const hi = defender.hand.findIndex((h) => h.uid === pend.veilUid &&
      pvpCard(h.id).fx === "handtrap");
    if (hi < 0) {
      pvpApplyAction(state, pend.activatorId, pend.spellAction);
      return;
    }
    defender.hand.splice(hi, 1);
    pvpSendToGrave(defender, "veilfallenstar");
    pvpEvent(state, "handtrap", pend.responderId, "veilfallenstar",
      `${state.names[pend.responderId]} discards Veil of the Fallen Star — ${pvpCard(pend.summonedId).name}'s effects are negated this turn!`);
    pvpVeilChainGate(state, pend.activatorId, pend.responderId,
      pend.summonedId, pend.spellAction);
    return;
  }
  if (pend.stage === "veilcounter") {
    const summoner = state.players[pend.responderId];
    if (activate && pend.counterZone === -2) {
      const af = pvpAllfather(state, pend.responderId);
      if (af) {
        af.m.effTurn = state.turnCount;
        pvpEvent(state, "trap", pend.responderId, "allfather",
          `Allfather Storm King negates Veil of the Fallen Star! ${pvpCard(pend.summonedId).name}'s effects apply!`);
        pvpApplyAction(state, pend.responderId, pend.spellAction);
        return;
      }
    }
    if (activate) {
      const ctr = summoner.st[pend.counterZone];
      if (ctr && pvpCard(ctr.id).fx === "counter" &&
          (ctr.setTurn === undefined || ctr.setTurn < state.turnCount)) {
        pvpSendStToGrave(summoner, pend.counterZone);
        pvpEvent(state, "trap", pend.responderId, ctr.id,
          `Counter Trap ${pvpCard(ctr.id).name} negates Veil of the Fallen Star! ${pvpCard(pend.summonedId).name}'s effects apply!`);
        pvpApplyAction(state, pend.responderId, pend.spellAction);
        return;
      }
    }
    pvpApplyAction(state, pend.responderId,
      { ...pend.spellAction, _veilNegated: true });
    return;
  }
  if (pend.stage === "wisp") {
    state.wispQueue.shift();
    const owner = state.players[pend.responderId];
    if (activate && Number.isInteger(pend.wispIndex)) {
      const id = owner.deck[pend.wispIndex];
      if (id && pvpCard(id).kind === "monster" && pvpCard(id).lv === 4) {
        owner.deck.splice(pend.wispIndex, 1);
        owner.hand.push({ uid: state.uidSeq++, id });
        pvpEvent(state, "effect", pend.responderId, pend.cardId,
          `Grave Lantern Wisp adds ${pvpCard(id).name} from ${state.names[pend.responderId]}'s Deck to the hand.`);
      }
    } else {
      pvpEvent(state, "effect", pend.responderId, pend.cardId,
        `${state.names[pend.responderId]} declines Grave Lantern Wisp's search.`);
    }
    pvpProcessWispQueue(state);
    return;
  }
  if (pend.stage === "trapcounter") {
    // Manual Field Counter activation: responder may negate it with
    // a Counter Trap or Allfather; pass/timeout lets it destroy the
    // Field Spell (Bos 19 Des).
    const activator = state.players[pend.activatorId];
    const responder = state.players[pend.responderId];
    const consumeActivator = () => {
      const z = pend.spellAction.setZone;
      if (activator.st[z] && activator.st[z].id === pend.cardId) {
        pvpSendStToGrave(activator, z);
      }
    };
    if (activate && pend.counterZone === -2) {
      const af = pvpAllfather(state, pend.responderId);
      if (af) {
        af.m.effTurn = state.turnCount;
        consumeActivator();
        pvpEvent(state, "trap", pend.responderId, "allfather",
          `Allfather Storm King negates ${pvpCard(pend.cardId).name}!`);
        return;
      }
    }
    if (activate) {
      const ctr = responder.st[pend.counterZone];
      if (ctr && pvpCard(ctr.id).fx === "counter" &&
          (ctr.setTurn === undefined || ctr.setTurn < state.turnCount)) {
        pvpSendStToGrave(responder, pend.counterZone);
        consumeActivator();
        pvpEvent(state, "trap", pend.responderId, ctr.id,
          `Counter Trap ${pvpCard(ctr.id).name} negates ${pvpCard(pend.cardId).name}!`);
        return;
      }
    }
    pvpApplyAction(state, pend.activatorId, pend.spellAction);
    return;
  }
  if (pend.stage === "fieldcounter") {
    const activator = state.players[pend.activatorId];
    const responder = state.players[pend.responderId];
    const ctr = responder.st[pend.counterZone];
    if (activate && ctr && pvpCard(ctr.id).fx === "fieldcounter") {
      pvpSendStToGrave(responder, pend.counterZone);
      pvpSendToGrave(activator, pend.fieldId);
      pvpEvent(state, "trap", pend.responderId, ctr.id,
        `Counter Trap ${pvpCard(ctr.id).name} negates the Field Spell ${pvpCard(pend.fieldId).name}!`);
      return;
    }
    if (state.field && state.players[state.field.owner])
      pvpSendToGrave(state.players[state.field.owner], state.field.id);
    state.field = { id: pend.fieldId, owner: pend.activatorId };
    pvpEvent(state, "spell", pend.activatorId, pend.fieldId,
      `${state.names[pend.activatorId]} activated the Field Spell ${pvpCard(pend.fieldId).name} — its Field effect is active!`);
    return;
  }
  const me = state.players[pend.attackerId], foe = state.players[pend.defenderId];
  if (pend.stage === "countercounter") {
    const atkCtr = me.st[pend.attackerCounterZone];
    const consumeAttackerCounter = () => {
      if (atkCtr && atkCtr.id === pend.cardId) {
        pvpSendStToGrave(me, pend.attackerCounterZone);
      }
    };
    if (activate && pend.counterZone === -2) {
      const af = pvpAllfather(state, pend.defenderId);
      if (af) {
        af.m.effTurn = state.turnCount;
        consumeAttackerCounter();
        pvpEvent(state, "trap", pend.defenderId, "allfather",
          `Allfather Storm King negates ${pvpCard(pend.cardId).name}! ${pvpCard(pend.trapId).name} resolves!`);
        pvpApplyTrapEffect(state, pend);
        return;
      }
    }
    if (activate) {
      const ctr = foe.st[pend.counterZone];
      if (ctr && pvpCard(ctr.id).fx === "counter" &&
          (ctr.setTurn === undefined || ctr.setTurn < state.turnCount)) {
        pvpSendStToGrave(foe, pend.counterZone);
        consumeAttackerCounter();
        pvpEvent(state, "trap", pend.defenderId, ctr.id,
          `Counter Trap ${pvpCard(ctr.id).name} negates ${pvpCard(pend.cardId).name}! ${pvpCard(pend.trapId).name} resolves!`);
        pvpApplyTrapEffect(state, pend);
        return;
      }
    }
    consumeAttackerCounter();
    pvpEvent(state, "trap", pend.attackerId, pend.cardId,
      `Counter Trap ${pvpCard(pend.cardId).name} negates ${pvpCard(pend.trapId).name}! The attack continues!`);
    pvpResolveAttackDamage(state, pend.attackerId, pend.attackerZone, pend.target);
    return;
  }
  if (pend.stage === "trap") {
    if (!activate) {
      pvpEvent(state, "trap", pend.defenderId, null,
        `${state.names[pend.defenderId]} holds the Trap — the attack continues!`);
      pvpResolveAttackDamage(state, pend.attackerId, pend.attackerZone, pend.target);
      return;
    }
    const trap = foe.st[pend.trapZone];
    if (!trap || trap.id !== pend.trapId) {
      pvpResolveAttackDamage(state, pend.attackerId, pend.attackerZone, pend.target);
      return;
    }
    pvpSendStToGrave(foe, pend.trapZone);
    const ctrIdx = pvpCard(pend.trapId).kind === "trap"
      ? me.st.findIndex((x) => x && pvpCard(x.id).fx === "counter" &&
          (x.setTurn === undefined || x.setTurn < state.turnCount)) : -1;
    const af = pvpAllfather(state, pend.attackerId);
    if ((ctrIdx >= 0 || af) && pend.attackerId !== PVP_BOT_ID) {
      state.pending = { ...pend, stage: "counter", responderId: pend.attackerId,
        counterZone: ctrIdx, ...pvpPendingFields(state, pend.turnRemaining) };
      pvpEvent(state, "trap", pend.defenderId, pend.trapId,
        `${pvpCard(pend.trapId).name} springs! ${state.names[pend.attackerId]} may Counter…`);
      return;
    }
    if (af) { // bot attacker negates with Allfather automatically
      af.m.effTurn = state.turnCount;
      pvpEvent(state, "trap", pend.defenderId, pend.trapId,
        `${pvpCard(pend.trapId).name} springs — but Allfather Storm King negates it! The attack continues!`);
      pvpResolveAttackDamage(state, pend.attackerId, pend.attackerZone, pend.target);
      return;
    }
    if (ctrIdx >= 0) { // bot attacker counters automatically
      if (pvpCounterCounterGate(state, pend, ctrIdx)) return;
      const ctr = me.st[ctrIdx]; pvpSendStToGrave(me, ctrIdx);
      pvpEvent(state, "trap", pend.defenderId, pend.trapId,
        `${pvpCard(pend.trapId).name} springs — but Counter Trap ${pvpCard(ctr.id).name} negates it! The attack continues!`);
      pvpResolveAttackDamage(state, pend.attackerId, pend.attackerZone, pend.target);
      return;
    }
    pvpApplyTrapEffect(state, pend);
    return;
  }
  // counter stage
  if (activate && pend.counterZone === -2) {
    const af = pvpAllfather(state, pend.attackerId);
    if (af) {
      af.m.effTurn = state.turnCount;
      pvpEvent(state, "trap", pend.attackerId, "allfather",
        `Allfather Storm King negates ${pvpCard(pend.trapId).name}! The attack continues!`);
      pvpResolveAttackDamage(state, pend.attackerId, pend.attackerZone, pend.target);
      return;
    }
  }
  if (activate) {
    const ctr = me.st[pend.counterZone];
    if (ctr && pvpCard(ctr.id).fx === "counter" &&
        (ctr.setTurn === undefined || ctr.setTurn < state.turnCount)) {
      if (pvpCounterCounterGate(state, pend, pend.counterZone)) return;
      pvpSendStToGrave(me, pend.counterZone);
      pvpEvent(state, "trap", pend.attackerId, ctr.id,
        `Counter Trap ${pvpCard(ctr.id).name} negates ${pvpCard(pend.trapId).name}! The attack continues!`);
      pvpResolveAttackDamage(state, pend.attackerId, pend.attackerZone, pend.target);
      return;
    }
  }
  pvpApplyTrapEffect(state, pend);
}
/* Validate + apply one action. Returns an error string, or null. */
function pvpApplyAction(state, userId, action) {
  const err = pvpApplyActionInner(state, userId, action);
  if (!err) pvpProcessWispQueue(state);
  return err;
}
function pvpApplyActionInner(state, userId, action) {
  pvpNormalizeExtra(state); pvpNormalizeGrave(state);
  const foeId = state.order.find((id) => id !== userId);
  const me = state.players[userId], foe = state.players[foeId];
  const myName = state.names[userId];
  const type = String(action.type || "");
  if (type === "surrender") {
    state.winner = foeId; state.endReason = "surrender"; state.pending = null;
    state.readingPauses = {};
    pvpEvent(state, "end", userId, null, `${myName} surrendered — ${state.names[foeId]} wins!`);
    return null;
  }
  if (type === "trapResponse") {
    const pend = state.pending;
    if (!pend) return "No Trap response is pending.";
    if (pend.responderId !== userId) return "Waiting for the other player's Trap response.";
    if (action.activate && action.zone === -2 &&
        (pend.stage === "allfather" || pend.stage === "counter" ||
         pend.stage === "trapcounter" || pend.stage === "countercounter" ||
         pend.stage === "veilcounter")) {
      if (!pvpAllfather(state, userId)) return "Allfather Storm King is not available.";
      if (pend.stage !== "allfather") pend.counterZone = -2;
    } else if (action.activate && pend.stage === "veil") {
      const mine = state.players[userId].hand.find((h) => h.uid === action.zone);
      if (!mine || pvpCard(mine.id).fx !== "handtrap")
        return "Veil of the Fallen Star is not in your hand.";
      pend.veilUid = action.zone;
    } else if (action.activate && pend.stage === "wisp") {
      const id = state.players[userId].deck[action.zone];
      if (!id || pvpCard(id).kind !== "monster" || pvpCard(id).lv !== 4)
        return "Choose a Level 4 monster in your Deck.";
      pend.wispIndex = action.zone;
    } else if (action.activate && Number.isInteger(action.zone)) {
      const mine = state.players[userId].st[action.zone];
      const wantCounter = pend.stage === "counter" || pend.stage === "trapcounter" ||
        pend.stage === "countercounter" || pend.stage === "veilcounter";
      const wantFieldCounter = pend.stage === "fieldcounter";
      if (!mine || (wantCounter ? pvpCard(mine.id).fx !== "counter" ||
          (mine.setTurn !== undefined && mine.setTurn >= state.turnCount)
          : wantFieldCounter ? pvpCard(mine.id).fx !== "fieldcounter" ||
          (mine.setTurn !== undefined && mine.setTurn >= state.turnCount)
          : !pvpResponseOk(state,state.players[userId],mine,pend.target,pend.attackerId)))
        return "That response card is not available.";
      if (wantCounter || wantFieldCounter) pend.counterZone = action.zone;
      else { pend.trapZone = action.zone; pend.trapId = mine.id; }
    }
    pvpResolvePending(state, !!action.activate);
    return null;
  }
  if (state.pending) return "Waiting for a Trap response — the attack is paused.";
  if (type === "fieldCounter") {
    const z = Number.isInteger(action.setZone) ? action.setZone : -1;
    const s = z >= 0 && z < 3 ? me.st[z] : null;
    if (!s || pvpCard(s.id).fx !== "fieldcounter") return "That Field Counter is not Set there.";
    if (action.cardId && action.cardId !== s.id) return "Card mismatch.";
    if (s.setTurn !== undefined && s.setTurn >= state.turnCount)
      return "A Set Counter Trap cannot activate the turn it was Set.";
    if (!state.field || state.field.owner !== foeId)
      return "Your opponent has no active Field Spell to destroy.";
    /* Manual Field Counter can be negated by a Counter Trap or
       Allfather (Bos 19 Des). Bot responder negates automatically
       (Allfather first); human responder gets a pending prompt. */
    if (!action._counterChecked) {
      const checked = { ...action, _counterChecked: true, _afChecked: true };
      const af = pvpAllfather(state, foeId);
      const ctrIdx = foe.st.findIndex((x) => x && pvpCard(x.id).fx === "counter" &&
        (x.setTurn === undefined || x.setTurn < state.turnCount));
      if (foeId === PVP_BOT_ID && (af || ctrIdx >= 0)) {
        pvpSendStToGrave(me, z);
        if (af) {
          af.m.effTurn = state.turnCount;
          pvpEvent(state, "trap", foeId, "allfather",
            `Allfather Storm King negates ${pvpCard(s.id).name}!`);
        } else {
          const ctr = foe.st[ctrIdx]; pvpSendStToGrave(foe, ctrIdx);
          pvpEvent(state, "trap", foeId, ctr.id,
            `Counter Trap ${pvpCard(ctr.id).name} negates ${pvpCard(s.id).name}!`);
        }
        return null;
      }
      if (foeId !== PVP_BOT_ID && (af || ctrIdx >= 0)) {
        state.pending = {
          id: (state.eventSeq || 0) + 1, stage: "trapcounter",
          activatorId: userId, responderId: foeId, defenderId: foeId,
          cardId: s.id, trapId: s.id, spellAction: checked,
          counterZone: ctrIdx, attackerZone: null, target: null,
          ...pvpPendingFields(state),
        };
        pvpEvent(state, "trap", userId, s.id,
          `${myName} activates ${pvpCard(s.id).name}! ${state.names[foeId]} may Counter…`);
        return null;
      }
    }
    const dead = state.field;
    pvpSendStToGrave(me, z);
    state.field = null; pvpSendToGrave(foe, dead.id);
    pvpEvent(state, "trap", userId, s.id,
      `Counter Trap ${pvpCard(s.id).name} destroys the Field Spell ${pvpCard(dead.id).name}!`);
    return null;
  }
  /* Set Quick-Play may activate proactively on the opponent's turn
     (validated inside the spell branch: quick + setTurn). */
  if (state.turnUser !== userId &&
      !(type === "spell" && Number.isInteger(action.setZone)))
    return "It is not your turn.";
  const handCard = (uid) => me.hand.find((h) => h.uid === uid);
  if (type === "summon") {
    if (state.phase !== "main") return "You can only summon in the Main Phase.";
    const h = handCard(action.handUid);
    if (!h) return "That card is not in your hand.";
    if (action.cardId && action.cardId !== h.id) return "Card mismatch.";
    const c = pvpCard(h.id);
    if (c.kind !== "monster" || c.ritual || FUSION_IDS.includes(h.id)) return "That card cannot be Normal Summoned.";
    if (state.summonUsed) return "Normal Summon already used this turn.";
    const need = c.lv >= 7 ? 2 : c.lv >= 5 ? 1 : 0;
    const own = me.monsters.map((m, j) => (m ? j : -1)).filter((j) => j >= 0);
    if (need > own.length) return `Needs ${need} Tribute${need > 1 ? "s" : ""}.`;
    if (!me.monsters.some((m) => !m) && need === 0) return "Monster Zones are full.";
    const pos = action.pos === "def" ? "def" : "atk";
    let chosen = [];
    if (need) {
      /* Tribute DIPILIH pemain (Bos 19 Des), server memvalidasi dari
         state sendiri: jumlah persis, zona unik 0-2, terisi monster
         milik pengirim. Bot tetap otomatis terlemah. */
      if (action.tributes !== undefined) {
        if (!Array.isArray(action.tributes) ||
            action.tributes.length !== need ||
            new Set(action.tributes).size !== need ||
            action.tributes.some((j) => !Number.isInteger(j) || j < 0 || j > 2 ||
              !me.monsters[j]))
          return `Choose exactly ${need} Tribute${need > 1 ? "s" : ""} from your field.`;
        chosen = action.tributes;
      } else if (userId === PVP_BOT_ID) {
        own.sort((a, b) => pvpAtk(state, me.monsters[a]) - pvpAtk(state, me.monsters[b]));
        chosen = own.slice(0, need);
      } else return `Choose exactly ${need} Tribute${need > 1 ? "s" : ""} from your field.`;
    }
    /* Kolom dipilih pemain sesudah tekan Summon (Bos 19 Des):
       divalidasi SEBELUM Tribute/kartu tangan berubah, jadi zona
       ilegal = tidak ada perubahan state sama sekali. */
    const zr = pvpSummonZone(userId, action, me, chosen);
    if (zr.error) return zr.error;
    if (pos === "atk" && pvpVeilGate(state, userId, h.id, action)) return null;
    chosen.forEach((j) => pvpSendMonsterToGrave(me, j));
    me.hand = me.hand.filter((x) => x.uid !== h.uid);
    state.summonUsed = true;
    pvpPlaceMonster(me, h.id, pos, state.turnCount, zr.zone);
    if (pos === "atk" && action._veilNegated)
      me.monsters[zr.zone].negatedTurn = state.turnCount;
    if (pos === "atk") {
      const fxMsg = action._veilNegated ? "Its effects are negated this turn."
        : pvpSummonFx(state, userId, h.id);
      pvpEvent(state, "summon", userId, h.id, `${myName} summoned ${c.name}!${fxMsg ? " " + fxMsg : ""}`, { zone: zr.zone });
    } else {
      pvpEvent(state, "set", userId, null, `${myName} set a monster face-down.`, { zone: zr.zone });
    }
    pvpCheckEnd(state, userId);
    return null;
  }
  if (type === "ritual") {
    if (state.phase !== "main") return "You can only Ritual Summon in the Main Phase.";
    const spell = handCard(action.spellUid), target = handCard(action.targetUid);
    if (!spell || !target) return "Ritual Spell and Ritual Monster must both be in your hand.";
    const sc = pvpCard(spell.id), tc = pvpCard(target.id);
    if (sc.fx !== "ritual" || tc.kind !== "monster" || !tc.ritual)
      return "That is not a valid Ritual Summon.";
    if (CARD_INFO[spell.id] && CARD_INFO[target.id] &&
        CARD_INFO[spell.id].pack !== CARD_INFO[target.id].pack)
      return `${tc.name} can only be Ritual Summoned with its own series' Ritual Spell.`;
    /* Bahan Ritual DIPILIH pemain (Bos 19 Des): server memvalidasi
       kepemilikan (uid tangan / zona field sendiri), unik, bukan
       spell/target itu sendiri, monster, total Level cukup, dan
       ada zona bebas sesudah bahan field pergi. Bot otomatis. */
    let plan;
    if (action.materials !== undefined) {
      if (!Array.isArray(action.materials) || !action.materials.length)
        return "Choose Ritual materials totaling Level " + tc.lv + " or more.";
      const seen = new Set(), sel = [];
      for (const m of action.materials) {
        if (!m || (m.src !== "hand" && m.src !== "field"))
          return "Invalid Ritual material.";
        const key = m.src === "hand" ? "hand:" + m.uid : "field:" + m.zone;
        if (seen.has(key)) return "Ritual materials must be different cards.";
        seen.add(key);
        if (m.src === "hand") {
          if (m.uid === spell.uid || m.uid === target.uid)
            return "The Ritual Spell and Ritual Monster cannot be materials.";
          const h = handCard(m.uid);
          if (!h || pvpCard(h.id).kind !== "monster")
            return "That Ritual material is not a monster in your hand.";
          sel.push({ src: "hand", uid: h.uid, id: h.id, lv: pvpCard(h.id).lv });
        } else {
          if (!Number.isInteger(m.zone) || m.zone < 0 || m.zone > 2 ||
              !me.monsters[m.zone])
            return "That Ritual material is not on your field.";
          const fm = me.monsters[m.zone];
          sel.push({ src: "field", i: m.zone, id: fm.id, lv: pvpCard(fm.id).lv });
        }
      }
      const sum = sel.reduce((a, m) => a + m.lv, 0);
      if (sum < tc.lv)
        return "Ritual materials total Level " + sum + " — need " + tc.lv + " or more.";
      if (!me.monsters.some((m) => !m) && !sel.some((m) => m.src === "field"))
        return "Monster Zones are full — include a field monster as material.";
      plan = { sel, sum,
        names: sel.map((m) => pvpCard(m.id).name.split(",")[0] + ` Lv.${m.lv}`) };
    } else if (userId === PVP_BOT_ID) {
      plan = pvpRitualPlan(me, [spell.uid, target.uid], tc.lv);
      if (!plan) return "Not enough tribute Levels for the ritual.";
    } else return "Choose Ritual materials totaling Level " + tc.lv + " or more.";
    /* Kolom Ritual dipilih pemain; boleh kolom bekas bahan field.
       Divalidasi sebelum Allfather gate/mutasi: zona ilegal tidak
       mengubah state dan tidak memicu prompt negasi. */
    const zr = pvpSummonZone(userId, action, me,
      plan.sel.filter((m) => m.src === "field").map((m) => m.i));
    if (zr.error) return zr.error;
    if (pvpAllfatherGate(state, userId, spell.id, action)) return null;
    if (pvpVeilGate(state, userId, target.id, action)) return null;
    plan.sel.filter((m) => m.src === "field")
      .forEach((m) => pvpSendMonsterToGrave(me, m.i));
    const gone = new Set([spell.uid, target.uid, ...plan.sel.filter((m) => m.src === "hand").map((m) => m.uid)]);
    me.hand = me.hand.filter((h) => !gone.has(h.uid));
    pvpSendToGrave(me, spell.id);
    plan.sel.filter((m) => m.src === "hand")
      .forEach((m) => pvpSendToGrave(me, m.id));
    pvpPlaceMonster(me, target.id, "atk", state.turnCount, zr.zone);
    if (action._veilNegated) me.monsters[zr.zone].negatedTurn = state.turnCount;
    const fxMsg = action._veilNegated ? "Its effects are negated this turn."
      : pvpSummonFx(state, userId, target.id);
    pvpEvent(state, "summon", userId, target.id,
      `Ritual Summon! ${myName} tributes ${plan.names.join(" + ")} — ${tc.name} descends!${fxMsg ? " " + fxMsg : ""}`,
      { zone: zr.zone });
    pvpCheckEnd(state, userId);
    return null;
  }
  if (type === "position") {
    if (state.phase !== "main") return "You can only switch position in the Main Phase.";
    const z = Number.isInteger(action.zone) ? action.zone : -1;
    const m = z >= 0 && z < 3 ? me.monsters[z] : null;
    if (!m) return "No monster there.";
    if (m.attacked) return "That monster already attacked this turn.";
    if (m.posTurn !== undefined && m.posTurn >= state.turnCount)
      return "That monster was just Summoned/Set — switch its position next turn.";
    if (!m.faceup && pvpVeilGate(state, userId, m.id, action)) return null;
    m.posTurn = state.turnCount;
    if (!m.faceup) { // Flip Summon: Set Defense monster rises to Attack
      m.faceup = true; m.pos = "atk";
      if (action._veilNegated) m.negatedTurn = state.turnCount;
      const fxMsg = action._veilNegated ? "Its effects are negated this turn."
        : pvpSummonFx(state, userId, m.id);
      pvpEvent(state, "position", userId, m.id,
        `Flip Summon! ${myName}'s ${pvpCard(m.id).name} rises in Attack Position!${fxMsg ? " " + fxMsg : ""}`);
      pvpCheckEnd(state, userId);
      return null;
    }
    m.pos = m.pos === "def" ? "atk" : "def";
    pvpEvent(state, "position", userId, m.id,
      `${myName}'s ${pvpCard(m.id).name} switches to ${m.pos === "atk" ? "Attack" : "Defense"} Position.`);
    return null;
  }
  if (type === "setTrap") {
    if (state.phase !== "main") return "You can only Set a card in the Main Phase.";
    const h = handCard(action.handUid);
    if (!h) return "That card is not in your hand.";
    if (pvpCard(h.id).fx === "handtrap" ||
        !(pvpCard(h.id).kind === "trap" || pvpIsQuick(pvpCard(h.id))) || pvpCard(h.id).fx === "field")
      return "Only Trap Cards and Quick-Play Spells can be Set.";
    const z = [1, 0, 2].find((i) => !me.st[i] && me.monsters[i]) ??
              [1, 0, 2].find((i) => !me.st[i]) ?? -1;
    if (z < 0) return "Spell/Trap Zones are full.";
    me.hand = me.hand.filter((x) => x.uid !== h.uid);
    me.st[z] = { id: h.id, setTurn: state.turnCount };
    pvpEvent(state, "set", userId, null, `${myName} set a card behind the monsters.`);
    return null;
  }
  if (type === "field") {
    if (state.phase !== "main") return "Field Spells activate in the Main Phase.";
    const h = handCard(action.handUid);
    if (!h) return "That card is not in your hand.";
    if (action.cardId && action.cardId !== h.id) return "Card mismatch.";
    const c = pvpCard(h.id);
    if (c.fx !== "field") return "That is not a Field Spell.";
    // Same Field Spell already active (either owner): its effect
    // already applies to both sides, so re-activating would only
    // waste the card and swap the zone owner (Bos 19 Des). A
    // different Field Spell still replaces the active one below.
    if (state.field && state.field.id === h.id)
      return `${c.name} is already active — its effect already applies to both sides.`;
    if (pvpAllfatherGate(state, userId, h.id, action)) return null;
    me.hand = me.hand.filter((x) => x.uid !== h.uid);
    const ctrIdx = foe.st.findIndex((x) => x && pvpCard(x.id).fx === "fieldcounter" &&
      (x.setTurn === undefined || x.setTurn < state.turnCount));
    if (ctrIdx >= 0 && foeId === PVP_BOT_ID) {
      const ctr = foe.st[ctrIdx]; pvpSendStToGrave(foe, ctrIdx);
      pvpSendToGrave(me, h.id);
      pvpEvent(state, "trap", foeId, ctr.id,
        `Counter Trap ${pvpCard(ctr.id).name} negates the Field Spell ${c.name}!`);
      return null;
    }
    if (ctrIdx >= 0) {
      state.pending = {
        id: (state.eventSeq || 0) + 1, stage: "fieldcounter",
        activatorId: userId, responderId: foeId, defenderId: foeId,
        fieldId: h.id, counterZone: ctrIdx, trapZone: ctrIdx,
        trapId: foe.st[ctrIdx].id, attackerZone: null, target: null,
        ...pvpPendingFields(state),
      };
      pvpEvent(state, "spell", userId, h.id,
        `${myName} activates the Field Spell ${c.name}! ${state.names[foeId]} may Counter…`);
      return null;
    }
    if (state.field && state.players[state.field.owner])
      pvpSendToGrave(state.players[state.field.owner], state.field.id);
    state.field = { id: h.id, owner: userId };
    pvpEvent(state, "spell", userId, h.id,
      `${myName} activated the Field Spell ${c.name} — its Field effect is active!`);
    return null;
  }
  if (type === "fusionSummon" || type === "extraSummon") {
    if (state.phase !== "main") return "Fusion Summon only in the Main Phase.";
    if (me.extraUsed) return "Fusion Summon already used this turn.";
    const id = action.cardId;
    if (!FUSION_IDS.includes(id)) return "That is not a Fusion monster.";
    if (!(me.extra || []).includes(id)) {
      if (!(me.extraOwned || []).includes(id)) {
        const seriesName = { myth: "Mythic Legends", gods: "Pantheon of Gods",
          dragon: "Dragonforge", mecha: "Mecha Forge" }[FUSION_PACK[id]];
        return `You do not own ${pvpCard(id).name}. Find the ordinary Fusion card in ${seriesName} Coin packs in the Shop, or unlock it with its Fusion NFT.`;
      }
      return "That Fusion monster has already been summoned.";
    }
    if (!pvpFusionZones(me, id))
      return `Fusion needs ${pvpFusionNeedText(id)} face-up on your field.`;
    /* Bahan pilihan pemain wajib dikirim dan divalidasi dari state
       server: tepat 1 UR nama resmi + 2 Level 4, zona unik, milik
       sendiri, face-up. Palsu ditolak sebelum state berubah. */
    if (!pvpFusionMaterialsValid(me, id, action.materials))
      return `Fusion materials must be exactly ${pvpFusionNeedText(id)}, all face-up on your field.`;
    const zones = [...action.materials];
    /* Kolom Fusion dipilih pemain; boleh kolom bekas bahannya. */
    const zr = pvpSummonZone(userId, action, me, zones);
    if (zr.error) return zr.error;
    if (pvpVeilGate(state, userId, id, action)) return null;
    const c = pvpCard(id);
    const matNames = zones.map((z) => pvpCard(me.monsters[z].id).name);
    zones.forEach((z) => pvpSendMonsterToGrave(me, z));
    me.extra = me.extra.filter((x) => x !== id);
    me.extraUsed = true;
    const zi = pvpPlaceMonster(me, id, "atk", state.turnCount, zr.zone);
    if (zi >= 0) {
      me.monsters[zi].attacked = true; // cannot attack the turn it is Fusion Summoned
      me.monsters[zi].noAttackTurn = state.turnCount;
      if (action._veilNegated) me.monsters[zi].negatedTurn = state.turnCount;
    }
    const fxMsg = action._veilNegated ? "Its effects are negated this turn."
      : pvpSummonFx(state, userId, id);
    pvpEvent(state, "summon", userId, id,
      `Fusion Summon! ${myName} fuses ${matNames.join(" + ")} — ${c.name} descends! It cannot attack this turn.${fxMsg ? " " + fxMsg : ""}`,
      { zone: zr.zone });
    pvpCheckEnd(state, userId);
    return null;
  }
  if (type === "spell") {
    const fromSet = Number.isInteger(action.setZone);
    const setCard = fromSet && action.setZone >= 0 && action.setZone < 3 ? me.st[action.setZone] : null;
    const h = fromSet ? (setCard ? { uid: null, id: setCard.id } : null) : handCard(action.handUid);
    if (!h) return fromSet ? "That Set card is not there." : "That card is not in your hand.";
    if (action.cardId && action.cardId !== h.id) return "Card mismatch.";
    const c = pvpCard(h.id);
    if (c.kind !== "spell" || c.fx === "ritual" || c.fx === "field") return "That Spell cannot be activated like this.";
    if (fromSet && !pvpIsQuick(c)) return "Only a Set Quick-Play Spell can activate from the field.";
    if (state.turnUser !== userId && !(fromSet && pvpIsQuick(c)))
      return "It is not your turn.";
    if (fromSet && setCard.setTurn !== undefined && setCard.setTurn >= state.turnCount)
      return "A Set Quick-Play cannot activate the turn it was Set.";
    if (state.phase !== "main" && !pvpIsQuick(c))
      return "You can only activate Normal Spells in the Main Phase.";
    const tz = Number.isInteger(action.targetZone) ? action.targetZone : -1;
    if (c.fx === "destroy" && !(tz >= 0 && tz < 3 && foe.monsters[tz]))
      return "Choose an opponent monster to destroy.";
    if (c.fx === "stkill" && !((tz >= 0 && tz < 3 && foe.st[tz]) ||
        (tz === 3 && state.field && state.field.owner === foeId)))
      return "Choose an opponent Set Spell/Trap or Field Spell to destroy.";
    if (c.fx === "boost" && !(tz >= 0 && tz < 3 && me.monsters[tz]))
      return "Choose a monster you control.";
    if (c.fx === "ritualsearch" && !me.deck.some((id) => pvpCard(id).ritual || pvpCard(id).fx === "ritual"))
      return "No Ritual card left in your Deck.";
    if (c.fx === "facedown" && !(tz >= 0 && tz < 3 && foe.monsters[tz] && foe.monsters[tz].faceup))
      return "Choose a face-up opponent monster.";
    if (c.fx === "equip" && !(tz >= 0 && tz < 3 && me.monsters[tz] && me.monsters[tz].faceup))
      return "Choose a face-up monster you control.";
    if (c.fx === "equip" && !me.st.some((x) => !x))
      return "Spell/Trap Zones are full — Equip cannot attach.";
    let reviveId = null;
    if (c.fx === "revive") {
      const gi = action.graveIndex;
      if (!Number.isInteger(gi) || gi < 0 || gi >= me.graveCards.length)
        return "Choose a non-Fusion monster in your Graveyard.";
      reviveId = me.graveCards[gi];
      const rc = pvpCard(reviveId);
      if (!rc || rc.kind !== "monster" || FUSION_IDS.includes(reviveId) ||
          reviveId === "embertoken")
        return "Choose a non-Fusion monster in your Graveyard.";
      if (!Number.isInteger(action.zone) || action.zone < 0 || action.zone > 2 ||
          me.monsters[action.zone])
        return "Choose an empty Monster Zone on your field.";
    }
    if (c.fx === "discarddraw") {
      const discard = me.hand.find((x) => x.uid === action.discardUid);
      if (!discard || discard.uid === h.uid)
        return "Choose another card in your hand to discard.";
    }
    let tokenZones = null;
    if (c.fx === "tokens") {
      if (action.zones !== undefined) {
        if (!Array.isArray(action.zones) || action.zones.length !== 2 ||
            new Set(action.zones).size !== 2 ||
            action.zones.some((z) => !Number.isInteger(z) || z < 0 || z > 2 || me.monsters[z]))
          return "Choose 2 empty Monster Zones.";
        tokenZones = [...action.zones];
      } else if (userId === PVP_BOT_ID) {
        tokenZones = me.monsters.map((m, i) => m ? -1 : i).filter((i) => i >= 0).slice(0, 2);
        if (tokenZones.length < 2) return "Choose 2 empty Monster Zones.";
      } else return "Choose 2 empty Monster Zones.";
    }
    if (pvpAllfatherGate(state, userId, h.id, action)) return null;
    if (c.fx === "revive" && pvpVeilGate(state, userId, reviveId, action)) return null;
    if (fromSet) me.st[action.setZone] = null;
    else me.hand = me.hand.filter((x) => x.uid !== h.uid);
    if (c.fx !== "equip") pvpSendToGrave(me, h.id);
    if (c.fx === "destroy") {
      const dead = foe.monsters[tz];
      if (pvpOmegaProtect(state, foeId, tz)) {
        pvpEvent(state, "spell", userId, h.id, `${c.name} strikes ${pvpCard(dead.id).name}, but it survives by its effect — it cannot be destroyed by card effects this turn!`);
      } else {
        const deadMon = pvpSendMonsterToGrave(foe, tz);
        pvpEvent(state, "spell", userId, h.id, `${c.name} destroys ${pvpCard(dead.id).name}!`);
        pvpQueueWisp(state, foeId, deadMon);
      }
    } else if (c.fx === "stkill" && tz === 3) {
      const dead = state.field;
      state.field = null; pvpSendToGrave(foe, dead.id);
      pvpEvent(state, "spell", userId, h.id, `${c.name} destroys the Field Spell ${pvpCard(dead.id).name}!`);
    } else if (c.fx === "stkill") {
      const dead = foe.st[tz];
      pvpSendStToGrave(foe, tz);
      pvpEvent(state, "spell", userId, h.id, `${c.name} destroys a Set card!`);
    } else if (c.fx === "facedown") {
      const targetName = pvpCard(foe.monsters[tz].id).name;
      pvpFlipFaceDown(foe, tz);
      pvpEvent(state, "spell", userId, h.id,
        `${c.name} flips ${targetName} face-down in Defense Position!`);
    } else if (c.fx === "equip") {
      const slot = me.st.findIndex((x) => !x);
      me.st[slot] = { id: h.id, equip: true, equipZone: tz, setTurn: state.turnCount };
      pvpEvent(state, "spell", userId, h.id,
        `${c.name} equips ${pvpCard(me.monsters[tz].id).name}: +400 ATK and piercing battle damage!`);
    } else if (c.fx === "revive") {
      me.graveCards.splice(action.graveIndex, 1); pvpSyncGrave(me);
      const zi = pvpPlaceMonster(me, reviveId, "atk", state.turnCount, action.zone);
      if (zi >= 0) {
        me.monsters[zi].attacked = true;
        me.monsters[zi].noAttackTurn = state.turnCount;
        if (action._veilNegated) me.monsters[zi].negatedTurn = state.turnCount;
      }
      const fxMsg = action._veilNegated ? "Its effects are negated this turn."
        : pvpSummonFx(state, userId, reviveId);
      pvpEvent(state, "spell", userId, h.id,
        `${c.name} Special Summons ${pvpCard(reviveId).name} from ${myName}'s Graveyard! It cannot attack this turn.${fxMsg ? " " + fxMsg : ""}`,
        { zone: action.zone, summonedId: reviveId });
      pvpCheckEnd(state, userId);
    } else if (c.fx === "discarddraw") {
      const di = me.hand.findIndex((x) => x.uid === action.discardUid);
      const gone = me.hand.splice(di, 1)[0];
      pvpSendToGrave(me, gone.id);
      const drew1 = pvpDraw(state, me, userId);
      const drew2 = drew1 && pvpDraw(state, me, userId);
      pvpEvent(state, "spell", userId, h.id, drew2
        ? `${c.name}: ${myName} discards ${pvpCard(gone.id).name} and draws 2 cards.`
        : `${c.name}: ${myName} discards ${pvpCard(gone.id).name} — deck is empty, cannot draw!`);
      pvpCheckEnd(state, userId);
    } else if (c.fx === "tokens") {
      tokenZones.forEach((z) => {
        const zi = pvpPlaceMonster(me, "embertoken", "atk", state.turnCount, z);
        if (zi >= 0) {
          me.monsters[zi].attacked = true;
          me.monsters[zi].noAttackTurn = state.turnCount;
          me.monsters[zi].token = true;
        }
      });
      pvpEvent(state, "spell", userId, h.id,
        `${c.name} Special Summons 2 Ember Tokens for ${myName}! They cannot attack this turn, but can be Fusion/Tribute material.`,
        { zones: tokenZones });
    } else if (c.fx === "boost") {
      me.monsters[tz].atkMod = (me.monsters[tz].atkMod || 0) + 700;
      pvpEvent(state, "spell", userId, h.id, `${c.name}: ${pvpCard(me.monsters[tz].id).name} gains 700 ATK!`);
    } else if (c.fx === "healspell") {
      me.lp += 700;
      pvpEvent(state, "spell", userId, h.id, `${c.name}: ${myName} gains 700 LP.`);
    } else if (c.fx === "ritualsearch") {
      const hasRite = me.hand.some((x) => pvpCard(x.id).fx === "ritual");
      const hasMon = me.hand.some((x) => pvpCard(x.id).ritual && pvpCard(x.id).kind === "monster");
      let idx = action.ritualChoice === "monster"
        ? me.deck.findIndex((id) => pvpCard(id).ritual && pvpCard(id).kind === "monster")
        : action.ritualChoice === "spell"
        ? me.deck.findIndex((id) => pvpCard(id).fx === "ritual")
        : hasRite && !hasMon
        ? me.deck.findIndex((id) => pvpCard(id).ritual && pvpCard(id).kind === "monster")
        : me.deck.findIndex((id) => pvpCard(id).fx === "ritual");
      if (idx < 0) idx = me.deck.findIndex((id) => pvpCard(id).ritual && pvpCard(id).kind === "monster");
      if (idx < 0) idx = me.deck.findIndex((id) => pvpCard(id).fx === "ritual");
      if (idx >= 0) {
        const got = me.deck.splice(idx, 1)[0];
        me.hand.push({ uid: state.uidSeq++, id: got });
      }
      pvpEvent(state, "spell", userId, h.id, `${c.name} adds a Ritual card to ${myName}'s hand.`);
    } else return "Unknown Spell effect.";
    return null;
  }
  if (type === "battle") {
    if (state.firstTurn) return "No attacks on the first turn.";
    if (state.phase !== "main") return "Already in the Battle Phase.";
    state.phase = "battle";
    pvpEvent(state, "phase", userId, null, `${myName} enters the Battle Phase!`);
    return null;
  }
  if (type === "attack") {
    if (state.phase !== "battle") return "You can only attack in the Battle Phase.";
    const ai2 = action.attacker, di = action.target;
    if (!Number.isInteger(ai2) || ai2 < 0 || ai2 > 2) return "Invalid attacker.";
    const att = me.monsters[ai2];
    if (!att || !att.faceup || att.pos !== "atk") return "Only face-up Attack Position monsters can attack.";
    if (att.attacked) return "That monster already attacked.";
    const direct = di === null || di === undefined;
    if (direct && foe.monsters.some(Boolean)) return "You cannot attack directly while your opponent controls a monster.";
    if (!direct && (!Number.isInteger(di) || di < 0 || di > 2 || !foe.monsters[di]))
      return "Invalid attack target.";
    att.attacked = true;
    const attName = pvpCard(att.id).name;
    // Trap response window: a human defender CHOOSES (Mat ronde 4 —
    // the attack used to resolve instantly with no prompt). The bot
    // defender springs its Trap automatically; a human attacker then
    // gets the Counter window. Timeout = pass, handled on poll.
    const respRank = (id) => ["destroy","mirror"].includes(pvpCard(id).fx) ? 0
      : ["snare","facedown"].includes(pvpCard(id).fx) ? 1 : 2;
    const respWorth = (i) => {
      if (foeId !== PVP_BOT_ID) return true;
      const fx = pvpCard(foe.st[i].id).fx;
      const lethal = direct && pvpAtk(state, att) >= foe.lp;
      if (fx === "facedown") return pvpAtk(state, att) >= 1600 || lethal;
      if (fx === "destroy" || fx === "mirror") return pvpAtk(state, att) >= 1300 || lethal;
      if (fx === "weaken") return pvpAtk(state, att) >= 1500 || lethal;
      return true;
    };
    const trapIdx = foe.st.map((x,i)=>pvpResponseOk(state,foe,x,direct?null:di,userId)&&respWorth(i)?i:-1)
      .filter(i=>i>=0).sort((a,b)=>respRank(foe.st[a].id)-respRank(foe.st[b].id))[0] ?? -1;
    if (trapIdx >= 0) {
      const pend = {
        id: (state.eventSeq || 0) + 1, stage: "trap",
        attackerId: userId, defenderId: foeId, responderId: foeId,
        attackerZone: ai2, target: direct ? null : di,
        trapZone: trapIdx, trapId: foe.st[trapIdx].id,
        ...pvpPendingFields(state),
      };
      state.pending = pend;
      pvpEvent(state, "attackDeclare", userId, att.id,
        `${attName} attacks! ${state.names[foeId]} may respond…`);
      if (foeId === PVP_BOT_ID) pvpResolvePending(state, true);
      return null;
    }
    pvpResolveAttackDamage(state, userId, ai2, direct ? null : di);
    return null;
  }
  if (type === "endTurn") {
    pvpEndTurn(state);
    return null;
  }
  return "Unknown action.";
}
async function pvpTryMatch(db, user, myRp) {
  const now = Date.now();
  if (myRp === undefined) {
    const econ = await db.prepare("SELECT rp FROM economy WHERE user_id = ?").bind(user.id).first();
    myRp = econ ? econ.rp : 0;
  }
  const rows = await db.prepare(
    "SELECT * FROM pvp_queue WHERE user_id != ? AND last_seen > ? ORDER BY joined_at ASC LIMIT 5")
    .bind(user.id, now - PVP_QUEUE_FRESH_MS).all();
  const candidates = (rows.results || [])
    .sort((a, b) => Math.abs(a.rp - myRp) - Math.abs(b.rp - myRp));
  for (const cand of candidates) {
    // Claim both queue rows atomically: whoever deletes first wins the
    // pairing, so two joiners can never claim the same waiter, and a
    // player can never be paired with themselves (user_id != ? above).
    const delCand = await db.prepare("DELETE FROM pvp_queue WHERE user_id = ?")
      .bind(cand.user_id).run();
    if (!delCand.meta || delCand.meta.changes !== 1) continue;
    const mine = await db.prepare("SELECT * FROM pvp_queue WHERE user_id = ?")
      .bind(user.id).first();
    if (!mine) { // I was already claimed by someone else; restore cand
      await db.prepare(`INSERT OR IGNORE INTO pvp_queue
        (user_id, username, rp, deck, joined_at, last_seen) VALUES (?, ?, ?, ?, ?, ?)`)
        .bind(cand.user_id, cand.username, cand.rp, cand.deck, cand.joined_at, cand.last_seen).run();
      return pvpActiveMatch(db, user.id);
    }
    await db.prepare("DELETE FROM pvp_queue WHERE user_id = ?").bind(user.id).run();
    const myFresh = await pvpFreshDeck(db, user.id);
    const candFresh = await pvpFreshDeck(db, cand.user_id);
    if (!myFresh || !candFresh) {
      /* Deck salah satu pihak tidak lagi legal (kartu dijual/bakar):
         pihak yang masih legal dikembalikan ke antrean. */
      const restore = async (row) => db.prepare(`INSERT OR IGNORE INTO pvp_queue
        (user_id, username, rp, deck, joined_at, last_seen) VALUES (?, ?, ?, ?, ?, ?)`)
        .bind(row.user_id, row.username, row.rp, row.deck, row.joined_at, Date.now()).run();
      if (myFresh) await restore(mine);
      if (candFresh) await restore(cand);
      return null;
    }
    return pvpCreateMatch(db,
      { userId: user.id, username: user.username, deck: myFresh.deck, extra: myFresh.extra },
      { userId: cand.user_id, username: cand.username, deck: candFresh.deck, extra: candFresh.extra });
  }
  return null;
}

/* ---- BOT brain -----------------------------------------------------
   Plays a full turn through the SAME pvpApplyAction validation a
   human uses. It reads only its own hand plus public information
   (face-up opponent monsters, LP, Set-card count) — never the
   player's hand, deck order or face-down identities. Sensible, not
   perfect: ritual when possible, strongest affordable summon (only
   tributing for a real ATK gain), destroy the biggest threat, set
   traps, boost to win a clash, heal when low, attack only favourable
   or direct battles (face-downs only with a strong attacker). */
function pvpBotAction(state) {
  const me = state.players[PVP_BOT_ID];
  const foeId = state.order.find((id) => id !== PVP_BOT_ID);
  const foe = state.players[foeId];
  const hand = me.hand.map((h) => ({ ...h, c: pvpCard(h.id) }));
  const myMons = me.monsters.map((m, i) => (m ? { m, i } : null)).filter(Boolean);
  const foeFace = foe.monsters.map((m, i) => (m && m.faceup ? { m, i } : null)).filter(Boolean);
  const foeDown = foe.monsters.map((m, i) => (m && !m.faceup ? i : -1)).filter((i) => i >= 0);
  const myBestAtk = myMons.reduce((a, x) => Math.max(a, x.m.faceup ? pvpAtk(state, x.m) : 0), 0);

  if (state.phase === "main") {
    // 0a) Field Counter: hancurkan Field Spell lawan yang aktif.
    const fcIdx = me.st.findIndex((x) => x && pvpCard(x.id).fx === "fieldcounter" &&
      (x.setTurn === undefined || x.setTurn < state.turnCount));
    if (fcIdx >= 0 && state.field && state.field.owner === foeId)
      return { type: "fieldCounter", setZone: fcIdx, cardId: me.st[fcIdx].id };
    // 0) Field Spell + Fusion Summon bila bahan lengkap.
    const fieldCard = hand.find((h) => h.c.fx === "field" &&
      (!state.field || state.field.id !== h.id));
    if (fieldCard && !(state.field && state.field.owner === PVP_BOT_ID))
      return { type: "field", handUid: fieldCard.uid, cardId: fieldCard.id };
    if (!me.extraUsed && me.extra && me.extra.length) {
      const cand = me.extra.map((id) => ({ id, zones: pvpFusionZones(me, id) }))
        .filter((x) => x.zones)
        .sort((a, b) => pvpCard(b.id).atk - pvpCard(a.id).atk)[0];
      if (cand) return { type: "fusionSummon", cardId: cand.id, materials: cand.zones };
    }
    // 1) Ritual Summon when spell + ritual monster + tributes line up.
    const rite = hand.find((h) => h.c.fx === "ritual");
    const ritMon = hand.filter((h) => h.c.kind === "monster" && h.c.ritual)
      .sort((a, b) => b.c.atk - a.c.atk)[0];
    if (rite && ritMon && pvpRitualPlan(me, [rite.uid, ritMon.uid], ritMon.c.lv))
      return { type: "ritual", spellUid: rite.uid, targetUid: ritMon.uid };
    // 1b) Core spells: Tome dig, Call revive, Twin Tokens, Moonlit,
    // Warhorn — only when the payoff is real, never wasted.
    const tome = hand.find((h) => h.c.fx === "discarddraw");
    const summonable = hand.some((h) => h.c.kind === "monster" && !h.c.ritual &&
      (h.c.lv >= 7 ? 2 : h.c.lv >= 5 ? 1 : 0) <= myMons.length);
    if (tome && me.deck.length >= 2 && me.hand.length >= 3 && !summonable) {
      const discard = hand.filter((h) => h.c.fx !== "discarddraw" && h.c.fx !== "handtrap")
        .sort((a, b) => (a.c.atk || 700) - (b.c.atk || 700))[0];
      if (discard) return { type: "spell", handUid: tome.uid, cardId: tome.id,
        discardUid: discard.uid };
    }
    const call = hand.find((h) => h.c.fx === "revive");
    const graveBest = (me.graveCards || []).map((id, gi) => ({ id, gi }))
      .filter((x) => pvpCard(x.id).kind === "monster" &&
        !FUSION_IDS.includes(x.id) && x.id !== "embertoken")
      .sort((a, b) => pvpCard(b.id).atk - pvpCard(a.id).atk)[0];
    const freeZone = me.monsters.findIndex((m) => !m);
    const namedUr = myMons.some((x) => x.m.faceup &&
      ["zeus","odin","aurelion","voidragon"].includes(x.m.id));
    if (call && graveBest && freeZone >= 0 &&
        (pvpCard(graveBest.id).atk >= 1700 || !myMons.length ||
         (pvpCard(graveBest.id).lv === 4 && namedUr)))
      return { type: "spell", handUid: call.uid, cardId: call.id,
        graveIndex: graveBest.gi, zone: freeZone };
    const twin = hand.find((h) => h.c.fx === "tokens");
    const freeZones = me.monsters.map((m, i) => m ? -1 : i).filter((i) => i >= 0);
    const tributeInHand = hand.some((h) => h.c.kind === "monster" && h.c.lv >= 5);
    if (twin && freeZones.length >= 2 &&
        (namedUr || (myMons.length <= 1 && tributeInHand) || !myMons.length))
      return { type: "spell", handUid: twin.uid, cardId: twin.id,
        zones: freeZones.slice(0, 2) };
    const moonlit = hand.find((h) => h.c.fx === "facedown");
    const strongFoe = foeFace.sort((a, b) => pvpAtk(state, b.m) - pvpAtk(state, a.m))[0];
    if (moonlit && strongFoe && (pvpAtk(state, strongFoe.m) >= 2000 ||
        FUSION_IDS.includes(strongFoe.m.id)))
      return { type: "spell", handUid: moonlit.uid, cardId: moonlit.id,
        targetZone: strongFoe.i };
    const warhorn = hand.find((h) => h.c.fx === "equip");
    const equipTarget = myMons.filter((x) => x.m.faceup && x.m.pos === "atk" && !x.m.attacked)
      .sort((a, b) => pvpAtk(state, b.m) - pvpAtk(state, a.m))[0];
    if (warhorn && equipTarget && me.st.some((x) => !x) &&
        (foe.monsters.some((m) => m && m.pos === "def") || foeFace.length ||
         pvpAtk(state, equipTarget.m) + 400 >= foe.lp))
      return { type: "spell", handUid: warhorn.uid, cardId: warhorn.id,
        targetZone: equipTarget.i };
    // 2) Destroy the biggest face-up threat we cannot beat by battle.
    const destroy = hand.find((h) => h.c.fx === "destroy");
    const threat = foeFace.filter((x) => x.m.pos === "atk")
      .sort((a, b) => pvpAtk(state, b.m) - pvpAtk(state, a.m))[0];
    if (destroy && threat && pvpAtk(state, threat.m) >= Math.max(myBestAtk - 300, 1600))
      return { type: "spell", handUid: destroy.uid, cardId: destroy.id, targetZone: threat.i };
    // 3) Normal Summon: strongest affordable; tribute only for gain.
    if (!state.summonUsed) {
      const cands = hand.filter((h) => h.c.kind === "monster" && !h.c.ritual)
        .map((h) => ({ h, need: h.c.lv >= 7 ? 2 : h.c.lv >= 5 ? 1 : 0 }))
        .filter((x) => x.need <= myMons.length &&
          (me.monsters.some((m) => !m) || x.need > 0))
        .filter((x) => {
          if (!x.need) return true;
          const weakest = [...myMons].sort((a, b) => pvpAtk(state, a.m) - pvpAtk(state, b.m))
            .slice(0, x.need).reduce((a, y) => a + pvpAtk(state, y.m), 0);
          return x.h.c.atk > weakest + 100 || me.hand.length > 6;
        })
        .sort((a, b) => b.h.c.atk - a.h.c.atk);
      if (cands.length) {
        const top = cands[0].h;
        const pos = top.c.atk >= 1500 || !foeFace.length ? "atk" : "def";
        return { type: "summon", handUid: top.uid, cardId: top.id, pos };
      }
    }
    // 4) Set every Trap we hold (zones permitting).
    const trap = hand.find((h) => h.c.kind === "trap" && h.c.fx !== "handtrap") ||
      hand.find((h) => pvpIsQuick(h.c) && h.c.fx !== "boost");
    if (trap && me.st.some((x) => !x) && me.st.filter(Boolean).length < 2)
      return { type: "setTrap", handUid: trap.uid };
    // 5) Clear a Set card before attacking into it.
    const stkill = hand.find((h) => h.c.fx === "stkill");
    if (stkill && state.field && state.field.owner === foeId)
      return { type: "spell", handUid: stkill.uid, cardId: stkill.id, targetZone: 3 };
    if (stkill && foe.st.some(Boolean) && myMons.some((x) => x.m.faceup && x.m.pos === "atk"))
      return { type: "spell", handUid: stkill.uid, cardId: stkill.id,
               targetZone: foe.st.findIndex(Boolean) };
    // 6) Boost when it turns a clash into a kill (or lethal direct).
    const boost = hand.find((h) => h.c.fx === "boost");
    if (boost) {
      const attacker = myMons.filter((x) => x.m.faceup && x.m.pos === "atk")
        .sort((a, b) => pvpAtk(state, b.m) - pvpAtk(state, a.m))[0];
      if (attacker) {
        const kills = foeFace.some((x) => x.m.pos === "atk" &&
          pvpAtk(state, attacker.m) <= pvpAtk(state, x.m) && pvpAtk(state, attacker.m) + 700 > pvpAtk(state, x.m));
        const lethal = !foe.monsters.some(Boolean) &&
          pvpAtk(state, attacker.m) < foe.lp && pvpAtk(state, attacker.m) + 700 >= foe.lp;
        if (kills || lethal)
          return { type: "spell", handUid: boost.uid, cardId: boost.id, targetZone: attacker.i };
      }
    }
    // 7) Heal when low; search ritual pieces when holding one half.
    const heal = hand.find((h) => h.c.fx === "healspell");
    if (heal && (me.lp <= 3750 || me.hand.length > 6))
      return { type: "spell", handUid: heal.uid, cardId: heal.id };
    const search = hand.find((h) => h.c.fx === "ritualsearch");
    if (search && me.deck.some((id) => pvpCard(id).ritual))
      return { type: "spell", handUid: search.uid, cardId: search.id };
    // 7b) Flip Defense monsters that can fight into Attack Position.
    const flip = myMons.find((x) => x.m.pos === "def" && !x.m.attacked &&
      (x.m.posTurn === undefined || x.m.posTurn < state.turnCount) &&
      pvpAtk(state, x.m) >= 1200);
    if (flip) return { type: "position", zone: flip.i };
    // 8) Battle if anyone can swing favourably (or directly).
    if (!state.firstTurn) {
      const canSwing = myMons.some((x) => x.m.faceup && x.m.pos === "atk" && !x.m.attacked &&
        (!foe.monsters.some(Boolean) || foeDown.length ||
         foeFace.some((y) => y.m.pos === "atk" ? pvpAtk(state, x.m) >= pvpAtk(state, y.m) - 500
                                              : pvpAtk(state, x.m) > pvpDef(state, y.m) - 300)));
      if (canSwing) return { type: "battle" };
    }
    return { type: "endTurn" };
  }
  // Battle Phase: one favourable attack at a time.
  const attackers = myMons.filter((x) => x.m.faceup && x.m.pos === "atk" && !x.m.attacked)
    .sort((a, b) => pvpAtk(state, b.m) - pvpAtk(state, a.m));
  for (const a of attackers) {
    if (!foe.monsters.some(Boolean))
      return { type: "attack", attacker: a.i, target: null };
    const killable = foeFace.filter((y) => y.m.pos === "atk"
        ? pvpAtk(state, a.m) >= pvpAtk(state, y.m) : pvpAtk(state, a.m) > pvpDef(state, y.m))
      .sort((x, y) => pvpAtk(state, y.m) - pvpAtk(state, x.m))[0];
    if (killable) return { type: "attack", attacker: a.i, target: killable.i };
    if (foeDown.length && pvpAtk(state, a.m) >= 1200)
      return { type: "attack", attacker: a.i, target: foeDown[0] };
    // Agresif: serang yang terlemah bila selisihnya kecil (trade),
    // jangan diam total hanya karena tidak unggul mutlak.
    const weakest = [...foeFace].sort((x, y) => pvpAtk(state, x.m) - pvpAtk(state, y.m))[0];
    if (weakest && weakest.m.pos === "atk" && pvpAtk(state, a.m) >= 1400 &&
        pvpAtk(state, a.m) >= pvpAtk(state, weakest.m) - 500)
      return { type: "attack", attacker: a.i, target: weakest.i };
  }
  return { type: "endTurn" };
}
/* Run the bot's whole turn synchronously (no polling wait for the
   player) and persist once. Every bot move is recorded in
   pvp_actions like a human move. */
async function pvpRunBotTurn(db, match) {
  if (!match || match.status !== "active") return match;
  let state = JSON.parse(match.state);
  if (state.winner || state.turnUser !== PVP_BOT_ID) return match;
  const actions = [];
  for (let step = 0; step < 30 && !state.winner && !state.pending && state.turnUser === PVP_BOT_ID; step++) {
    const action = pvpBotAction(state);
    const err = pvpApplyAction(state, PVP_BOT_ID, action);
    if (err) { // never stall the duel on a bot bug: pass the turn
      pvpApplyAction(state, PVP_BOT_ID, { type: "endTurn" });
      actions.push({ type: "endTurn" });
      break;
    }
    actions.push(action);
    if (action.type === "endTurn") break;
  }
  if (!state.winner && !state.pending && state.turnUser === PVP_BOT_ID) {
    pvpApplyAction(state, PVP_BOT_ID, { type: "endTurn" });
    actions.push({ type: "endTurn" });
  }
  if (!(await pvpPersist(db, match, state)))
    return db.prepare("SELECT * FROM pvp_matches WHERE id = ?").bind(match.id).first();
  for (const action of actions)
    await db.prepare(`INSERT INTO pvp_actions (match_id, user_id, action, version_after, created_at)
      VALUES (?, ?, ?, ?, ?)`)
      .bind(match.id, PVP_BOT_ID, JSON.stringify(action), match.version, Date.now()).run();
  return match;
}
/* Private invite rooms: one-time code, 30-minute expiry. The table is
   created additively on first use (IF NOT EXISTS) so it can never
   collide with another feature's schema-migration version. */
async function pvpEnsureInvites(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS pvp_invites (
    code TEXT PRIMARY KEY, host_id INTEGER NOT NULL, host_name TEXT NOT NULL,
    deck TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
    match_id TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`).run();
}
function pvpInviteCode() {
  const abc = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < 8; i++) out += abc[Math.floor(rand01() * abc.length)];
  return out;
}
const pvpSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- PLAYER-DUEL PREDICTION (owner order 2026-12-17 21:58) ----
   Spectators bet on REAL ranked PvP duels between two human
   players. Anti-cheat design:
   - Only ranked human-vs-human matches are listed; bot/private duels
     NEVER appear here and can never be bet on as "real players".
   - Participants cannot bet on their own duel (403).
   - Betting is open only at the very start: first two turns, within
     5 minutes of match start, both LP above 2500. After that the
     market locks — nobody bets with the outcome already visible.
   - Pari-mutuel pools per currency: free players stake Gems
     (50-500 live, AI Duel 50-100), NFT holders stake $AEGIS (10-500) + Gems bonus 2x (maks 500 Gems/hari),
     5% fee stays in the pool (settleMarketPositions).
   - Result comes from the server duel state (pvp_matches.winner),
     settled the moment the duel finishes and lazily on listing.
   - Early surrender/timeout (before turn 4) VOIDS the market and
     refunds every stake, so a rigged quick surrender cannot pay out.
   Reuses pred_markets/pred_positions: kind 'pvp_duel', pick 'yes' =
   p1 wins, 'no' = p2 wins. No schema migration needed. */
const PRED_PVP_BET_WINDOW_MS = 5 * 60 * 1000;
const PRED_PVP_MAX_TURNCOUNT = 2;
const PRED_PVP_MIN_LP = 2500;
const PRED_PVP_VOID_TURNCOUNT = 4;
function pvpDuelMarketId(matchId) { return "pvpduel-" + matchId; }
function pvpDuelBettingState(match, state) {
  if (!match || match.p1 <= 0 || match.p2 <= 0 || (state.mode || "ranked") !== "ranked")
    return { open: false, reason: "not-ranked-human" };
  if (match.status !== "active" || state.winner)
    return { open: false, reason: "finished" };
  if ((state.turnCount || 1) > PRED_PVP_MAX_TURNCOUNT)
    return { open: false, reason: "duel-underway" };
  if (Date.now() - match.created_at > PRED_PVP_BET_WINDOW_MS)
    return { open: false, reason: "window-closed" };
  const lp1 = state.players[match.p1] ? state.players[match.p1].lp : 0;
  const lp2 = state.players[match.p2] ? state.players[match.p2].lp : 0;
  if (lp1 <= PRED_PVP_MIN_LP || lp2 <= PRED_PVP_MIN_LP)
    return { open: false, reason: "duel-underway" };
  return { open: true, reason: null };
}
async function ensurePvpDuelMarket(db, match, state) {
  if (match.p1 <= 0 || match.p2 <= 0 || (state.mode || "ranked") !== "ranked")
    return null;
  const id = pvpDuelMarketId(match.id);
  const existing = await db.prepare("SELECT * FROM pred_markets WHERE id = ?")
    .bind(id).first();
  if (existing) return existing;
  const p1Name = state.names[match.p1] || "Player 1";
  const p2Name = state.names[match.p2] || "Player 2";
  const meta = { label: "Player Duel", matchId: match.id,
    p1: match.p1, p2: match.p2, p1Name, p2Name, mode: "ranked" };
  await db.prepare(`INSERT OR IGNORE INTO pred_markets
    (id, kind, asset, question, strike, open_price, open_at, close_at,
     status, source, meta, created_at)
    VALUES (?, 'pvp_duel', 'PVP', ?, NULL, NULL, ?, ?, 'open',
            'LiteForge PvP server', ?, ?)`)
    .bind(id, `Will ${p1Name} beat ${p2Name}?`, match.created_at,
      match.created_at + PRED_PVP_BET_WINDOW_MS,
      JSON.stringify(meta), Date.now()).run();
  return db.prepare("SELECT * FROM pred_markets WHERE id = ?").bind(id).first();
}
async function settlePvpDuelMarket(db, match) {
  if (!match || match.status !== "finished" || !match.winner) return;
  const market = await db.prepare("SELECT * FROM pred_markets WHERE id = ?")
    .bind(pvpDuelMarketId(match.id)).first();
  if (!market || market.status === "resolved") return;
  const state = JSON.parse(match.state);
  const earlyQuit = (state.endReason === "surrender" || state.endReason === "timeout") &&
    (state.turnCount || 1) < PRED_PVP_VOID_TURNCOUNT;
  if (earlyQuit) {
    const upd = await db.prepare(`UPDATE pred_markets SET status = 'resolved',
      result = 'void', resolved_at = ? WHERE id = ? AND status != 'resolved'`)
      .bind(Date.now(), market.id).run();
    if (!upd.meta || upd.meta.changes !== 1) return;
    const rows = await db.prepare(
      "SELECT * FROM pred_positions WHERE market_id = ? AND status = 'open'")
      .bind(market.id).all();
    for (const p of rows.results || []) {
      const u = await db.prepare(`UPDATE pred_positions SET status = 'settled',
        settled_at = ?, payout_gems = ?, payout_coin = ?,
        payout_token_tenths = ? WHERE id = ? AND status = 'open'`)
        .bind(Date.now(), p.currency === "gems" ? p.stake : 0,
          p.currency === "coin" ? p.stake : 0,
          p.currency === "aegis" ? p.stake * 10 : 0, p.id).run();
      if (!u.meta || u.meta.changes !== 1) continue;
      // Refund in the currency the position was placed in.
      if (p.currency === "aegis") {
        if (await aegisIssue(db, p.stake * 10, "prediction"))
          await adjustBalance(db, p.user_id, "token_tenths", p.stake * 10);
      } else await adjustBalance(db, p.user_id,
        p.currency === "coin" ? "coin" : "gems", p.stake);
      await ledger(db, p.user_id, "pred_pvp_void_refund",
        { marketId: market.id, matchId: match.id, stake: p.stake,
          currency: p.currency, reason: "early-" + state.endReason });
    }
    return;
  }
  const result = match.winner === match.p1 ? "yes" : "no";
  const upd = await db.prepare(`UPDATE pred_markets SET status = 'resolved',
    result = ?, resolved_at = ? WHERE id = ? AND status != 'resolved'`)
    .bind(result, Date.now(), market.id).run();
  if (upd.meta && upd.meta.changes === 1)
    await settleMarketPositions(db, { ...market, result });
}
async function pvpDuelPublic(db, match, userId) {
  const state = JSON.parse(match.state);
  const market = await ensurePvpDuelMarket(db, match, state);
  if (!market) return null;
  const pool = await marketPools(db, market.id);
  const yesPool = pool.gemsYes + pool.coinYes + pool.aegisYes * 10;
  const noPool = pool.gemsNo + pool.coinNo + pool.aegisNo * 10;
  let yesPct = yesPool + noPool > 0
    ? Math.round(yesPool / (yesPool + noPool) * 100) : 50;
  if (market.status === "resolved")
    yesPct = market.result === "yes" ? 100 : market.result === "no" ? 0 : 50;
  let myPosition = null;
  if (userId) {
    const mine = await db.prepare(
      "SELECT * FROM pred_positions WHERE user_id = ? AND market_id = ?")
      .bind(userId, market.id).first();
    if (mine) myPosition = { pick: mine.pick === "yes" ? "p1" : "p2",
      stake: mine.stake, holder: !!mine.holder, currency: mine.currency,
      status: mine.status, payoutGems: mine.payout_gems || 0,
      payoutCoin: mine.payout_coin || 0,
      payoutToken: (mine.payout_token_tenths || 0) / 10 };
  }
  const betting = pvpDuelBettingState(match, state);
  return {
    matchId: match.id, marketId: market.id,
    p1Name: state.names[match.p1], p2Name: state.names[match.p2],
    lp1: state.players[match.p1] ? state.players[match.p1].lp : 0,
    lp2: state.players[match.p2] ? state.players[match.p2].lp : 0,
    turnCount: state.turnCount || 1,
    turnName: state.names[state.turnUser] || null,
    status: match.status, bettingOpen: betting.open,
    closeReason: betting.reason,
    betClosesAt: match.created_at + PRED_PVP_BET_WINDOW_MS,
    startedAt: match.created_at, finishedAt: match.finished_at || null,
    winnerName: match.winner ? state.names[match.winner] : null,
    endReason: state.endReason || null,
    marketStatus: market.status, result: market.result,
    pool: { gemsP1: pool.gemsYes, gemsP2: pool.gemsNo,
      aegisP1: pool.aegisYes, aegisP2: pool.aegisNo,
      coinP1: pool.coinYes, coinP2: pool.coinNo, bettors: pool.bettors },
    yesPct, noPct: 100 - yesPct,
    isParticipant: userId === match.p1 || userId === match.p2,
    myPosition,
  };
}

async function pvpRoute(db, request, route, method) {
  if (!route.startsWith("pvp/")) return null;
  const user = await currentUser(db, request);
  if (!user) return json({ error: "Log in with your account to play ranked PvP." }, 401);
  const econ = await ensureEconomy(db, user);
  const myRp = econ ? econ.rp : 0;
  const body = method === "POST" ? await request.json().catch(() => ({})) : {};

  if (route === "pvp/queue/join" && method === "POST") {
    let match = await pvpActiveMatch(db, user.id);
    if (match) {
      match = await pvpApplyTimeout(db, match);
      if (match.status === "active")
        return json({ ok: true, status: "matched", view: pvpView(match, user.id) });
    }
    const built = await pvpBuildDeck(db, user);
    if (built.error) return json({ error: built.error }, 400);
    const now = Date.now();
    await db.prepare(`INSERT INTO pvp_queue (user_id, username, rp, deck, joined_at, last_seen)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET username = excluded.username, rp = excluded.rp,
        deck = excluded.deck, last_seen = excluded.last_seen`)
      .bind(user.id, user.username, myRp,
        JSON.stringify({ deck: built.deck, extra: built.extra || [] }), now, now).run();
    match = await pvpTryMatch(db, user, myRp);
    if (!match) match = await pvpActiveMatch(db, user.id);
    if (match) return json({ ok: true, status: "matched", view: pvpView(match, user.id) });
    const waiting = await db.prepare(
      "SELECT COUNT(*) AS n FROM pvp_queue WHERE last_seen > ?")
      .bind(now - PVP_QUEUE_FRESH_MS).first();
    return json({ ok: true, status: "waiting", queueSize: waiting ? waiting.n : 1,
                  deckSize: built.deck.length, botOfferAfterMs: PVP_BOT_OFFER_MS });
  }
  if (route === "pvp/queue" && method === "GET") {
    // Long-poll (wait up to 5s): the instant a second duelist queues,
    // one of the two sides pairs them — target <1s to a match, not
    // the old poll-interval wait. D1 checks are single indexed reads
    // every 500ms inside the held request.
    const waitMs = Math.min(5000, Math.max(0,
      parseInt(new URL(request.url).searchParams.get("wait") || "0", 10) || 0));
    const deadline = Date.now() + waitMs;
    const upd = await db.prepare("UPDATE pvp_queue SET last_seen = ? WHERE user_id = ?")
      .bind(Date.now(), user.id).run();
    if (!upd.meta || upd.meta.changes !== 1) {
      const match = await pvpActiveMatch(db, user.id);
      if (match && match.status === "active")
        return json({ ok: true, status: "matched", view: pvpView(match, user.id) });
      return json({ ok: true, status: "idle" });
    }
    for (;;) {
      let match = await pvpActiveMatch(db, user.id);
      if (match) {
        match = await pvpApplyTimeout(db, match);
        if (match.status === "active")
          return json({ ok: true, status: "matched", view: pvpView(match, user.id) });
      }
      match = await pvpTryMatch(db, user, myRp);
      if (match) return json({ ok: true, status: "matched", view: pvpView(match, user.id) });
      if (Date.now() >= deadline) break;
      await pvpSleep(1000);
    }
    const row = await db.prepare("SELECT joined_at FROM pvp_queue WHERE user_id = ?")
      .bind(user.id).first();
    const waitingMs = row ? Date.now() - row.joined_at : 0;
    return json({ ok: true, status: "waiting", waitingMs,
                  botOffer: waitingMs >= PVP_BOT_OFFER_MS,
                  botOfferAfterMs: PVP_BOT_OFFER_MS });
  }
  if (route === "pvp/queue/leave" && method === "POST") {
    const match = await pvpActiveMatch(db, user.id);
    if (match) return json({ ok: true, status: "matched", view: pvpView(match, user.id) });
    await db.prepare("DELETE FROM pvp_queue WHERE user_id = ?").bind(user.id).run();
    return json({ ok: true, status: "idle" });
  }
  if (route === "pvp/active" && method === "GET") {
    let match = await pvpActiveMatch(db, user.id);
    if (!match) return json({ ok: true, view: null });
    match = await pvpApplyTimeout(db, match);
    return json({ ok: true, view: match.status === "active" ? pvpView(match, user.id) : null });
  }
  if (route === "pvp/state" && method === "GET") {
    // Long-poll with ?since=<version>&wait=<ms>: returns the moment
    // the opponent moves (checked every 500ms), so actions are seen
    // in well under a second instead of at the next poll tick.
    const params = new URL(request.url).searchParams;
    const matchId = params.get("matchId") || "";
    const since = parseInt(params.get("since") || "0", 10) || 0;
    const waitMs = Math.min(4000, Math.max(0,
      parseInt(params.get("wait") || "0", 10) || 0));
    const deadline = Date.now() + waitMs;
    for (;;) {
      /* hemat D1: cek ringan version/status/deadline saja; baris penuh
         (state blob besar) hanya dibaca bila berubah / timeout / bot. */
      const lite = await db.prepare(
        "SELECT version, status, p1, p2, turn_user, turn_deadline FROM pvp_matches WHERE id = ?")
        .bind(matchId).first();
      if (!lite || (lite.p1 !== user.id && lite.p2 !== user.id))
        return json({ error: "Match not found." }, 404);
      const needFull = lite.version !== since || lite.status !== "active" ||
        lite.turn_user === PVP_BOT_ID || Date.now() >= (lite.turn_deadline || 0) ||
        Date.now() >= deadline;
      if (needFull) {
        let match = await db.prepare("SELECT * FROM pvp_matches WHERE id = ?").bind(matchId).first();
        match = await pvpApplyTimeout(db, match);
        if (match.version !== since || match.status !== "active" ||
            Date.now() >= deadline)
          return json({ ok: true, view: pvpView(match, user.id) });
      }
      await pvpSleep(1000);
    }
  }
  if ((route === "pvp/reading-pause/start" ||
       route === "pvp/reading-pause/end") && method === "POST") {
    /* Popup aktivasi dibuka/ditutup di klien. Start menjeda deadline
       server terikat batas; end menggeser deadline sebesar waktu
       baca yang benar-benar dipakai. Sekali per pemain per event. */
    let match = await db.prepare("SELECT * FROM pvp_matches WHERE id = ?")
      .bind(String(body.matchId || "")).first();
    if (!match || (match.p1 !== user.id && match.p2 !== user.id))
      return json({ error: "Match not found." }, 404);
    match = await pvpApplyTimeout(db, match);
    if (match.status !== "active")
      return json({ ok: true, paused: false, mine: false,
                    serverNow: Date.now(), version: match.version });
    const state = JSON.parse(match.state);
    const pauses = pvpReadingPauses(state);
    const eventSeq = Number(body.eventSeq);
    const cardId = String(body.cardId || "");
    const reply = (paused, mine, capMs) => json({
      ok: true, paused, mine, eventSeq,
      capMs: capMs || 0,
      deadline: state.deadline + pvpReadingPauseShift(state),
      serverNow: Date.now(), version: match.version });
    if (route === "pvp/reading-pause/end") {
      const own = pauses[user.id];
      if (!own) return reply(false, false, 0);
      if (own.eventSeq !== eventSeq)
        return reply(true, true, Math.max(0,
          own.capMs - (Date.now() - own.startedAt)));
      pvpFinalizeReadingPauses(state, Date.now(), user.id);
      if (!(await pvpPersist(db, match, state))) {
        const fresh = await db.prepare(
          "SELECT * FROM pvp_matches WHERE id = ?").bind(match.id).first();
        if (!fresh || fresh.status !== "active" ||
            !pvpReadingPauses(JSON.parse(fresh.state))[user.id])
          return json({ ok: true, paused: false, mine: false, eventSeq,
                        serverNow: Date.now(),
                        version: fresh ? fresh.version : match.version });
        return json({ error: "The duel state changed — refreshed.",
                      view: pvpView(fresh, user.id) }, 409);
      }
      return reply(pvpReadingPauseActive(state), false, 0);
    }
    const ev = (state.events || []).find((e) => e.seq === eventSeq);
    if (!ev || !["spell", "trap"].includes(ev.type) ||
        (cardId && ev.cardId !== cardId))
      return json({ error: "That activation is no longer open.",
                    view: pvpView(match, user.id) }, 409);
    if (pauses[user.id] && pauses[user.id].eventSeq === eventSeq)
      return reply(true, true, Math.max(0,
        pauses[user.id].capMs - (Date.now() - pauses[user.id].startedAt)));
    if (pauses[user.id])
      pvpFinalizeReadingPauses(state, Date.now(), user.id);
    const used = (state.readingPauseUsed || {})[user.id] || [];
    if (used.includes(eventSeq)) return reply(false, false, 0);
    const totalUsed = (state.readingPauseTotalMs || {})[user.id] || 0;
    const capMs = Math.min(PVP_READING_PAUSE_MS,
      PVP_READING_PAUSE_TOTAL_MS - totalUsed);
    if (capMs <= 0) return reply(false, false, 0);
    pauses[user.id] = { eventSeq, cardId: ev.cardId,
                        startedAt: Date.now(), capMs };
    if (!(await pvpPersist(db, match, state))) {
      const fresh = await db.prepare(
        "SELECT * FROM pvp_matches WHERE id = ?").bind(match.id).first();
      const fp = fresh && fresh.status === "active"
        ? pvpReadingPauses(JSON.parse(fresh.state))[user.id] : null;
      if (fp && fp.eventSeq === eventSeq)
        return json({ ok: true, paused: true, mine: true, eventSeq,
                      capMs: fp.capMs, serverNow: Date.now(),
                      version: fresh.version });
      return json({ error: "The duel state changed — refreshed.",
                    view: fresh ? pvpView(fresh, user.id) : null }, 409);
    }
    return reply(true, true, capMs);
  }
  if (route === "pvp/pending/ack" && method === "POST") {
    /* Prompt respons baru tampil di klien (sesudah antrean animasi):
       jam 30 detik dimulai SEKARANG, terikat batas ack+respons.
       Hanya responder, id+stage persis, sekali saja (idempoten). */
    let match = await db.prepare("SELECT * FROM pvp_matches WHERE id = ?")
      .bind(String(body.matchId || "")).first();
    if (!match || (match.p1 !== user.id && match.p2 !== user.id))
      return json({ error: "Match not found." }, 404);
    match = await pvpApplyTimeout(db, match);
    if (match.status !== "active")
      return json({ error: "This duel is already finished.",
                    view: pvpView(match, user.id) }, 409);
    const state = JSON.parse(match.state);
    if (pvpReadingPauseActive(state))
      return json({ error: "A player is reading an activated card.",
                    readingPause: true,
                    eventSeq: (Object.values(pvpReadingPauses(state))[0] || {})
                      .eventSeq || null,
                    version: match.version,
                    view: pvpView(match, user.id) }, 409);
    const pend = state.pending;
    if (!pend || pend.responderId !== user.id ||
        pend.id !== body.pendingId || pend.stage !== body.stage)
      return json({ error: "That response window is no longer open.",
                    view: pvpView(match, user.id) }, 409);
    if (pend.ackedAt)
      return json({ ok: true, deadline: pend.deadline,
                    serverNow: Date.now(), version: match.version });
    const now = Date.now();
    pend.ackedAt = now;
    pend.deadline = Math.min(now + PVP_RESPONSE_MS,
      (pend.ackDeadline || now) + PVP_RESPONSE_MS);
    state.deadline = pend.deadline;
    if (!(await pvpPersist(db, match, state))) {
      const fresh = await db.prepare("SELECT * FROM pvp_matches WHERE id = ?")
        .bind(match.id).first();
      const fp = fresh && fresh.status === "active"
        ? JSON.parse(fresh.state).pending : null;
      if (fp && fp.id === pend.id && fp.stage === pend.stage && fp.ackedAt)
        return json({ ok: true, deadline: fp.deadline,
                      serverNow: Date.now(), version: fresh.version });
      return json({ error: "The duel state changed — refreshed.",
                    view: fresh ? pvpView(fresh, user.id) : null }, 409);
    }
    return json({ ok: true, deadline: pend.deadline,
                  serverNow: Date.now(), version: match.version });
  }
  if (route === "pvp/action" && method === "POST") {
    let match = await db.prepare("SELECT * FROM pvp_matches WHERE id = ?")
      .bind(String(body.matchId || "")).first();
    if (!match || (match.p1 !== user.id && match.p2 !== user.id))
      return json({ error: "Match not found." }, 404);
    match = await pvpApplyTimeout(db, match);
    if (match.status !== "active")
      return json({ error: "This duel is already finished.", view: pvpView(match, user.id) }, 409);
    const state = JSON.parse(match.state);
    if (pvpReadingPauseActive(state) &&
        String((body.action || {}).type || "") !== "surrender")
      return json({ error: "A player is reading an activated card — wait for Close.",
                    readingPause: true,
                    eventSeq: (Object.values(pvpReadingPauses(state))[0] || {})
                      .eventSeq || null,
                    version: match.version,
                    view: pvpView(match, user.id) }, 409);
    if (Number(body.version) !== match.version)
      return json({ error: "The duel state changed — refreshed.", view: pvpView(match, user.id) }, 409);
    /* Flag internal server (_afChecked/_counterChecked) tidak boleh
       datang dari klien: tanpa strip ini pemain bisa bypass prompt
       negasi Allfather/Counter dengan mengirim flag-nya sendiri. */
    const clientAction = {};
    for (const [k, v] of Object.entries(body.action || {}))
      if (!k.startsWith("_")) clientAction[k] = v;
    const err = pvpApplyAction(state, user.id, clientAction);
    if (err) return json({ error: err, view: pvpView(match, user.id) }, 400);
    if (!(await pvpPersist(db, match, state)))
      return json({ error: "The duel state changed — refreshed.",
                    view: pvpView(await db.prepare("SELECT * FROM pvp_matches WHERE id = ?")
                      .bind(match.id).first(), user.id) }, 409);
    await db.prepare(`INSERT INTO pvp_actions (match_id, user_id, action, version_after, created_at)
      VALUES (?, ?, ?, ?, ?)`)
      .bind(match.id, user.id, JSON.stringify(clientAction), match.version, Date.now()).run();
    const fresh = await pvpRunBotTurn(db, match);
    return json({ ok: true, view: pvpView(fresh, user.id) });
  }

  if (route === "pvp/bot" && method === "POST") {
    // Instant duel vs the labelled server BOT (no queue wait, no RP).
    let match = await pvpActiveMatch(db, user.id);
    if (match) {
      match = await pvpApplyTimeout(db, match);
      if (match.status === "active")
        return json({ ok: true, status: "matched", view: pvpView(match, user.id) });
    }
    const built = await pvpBuildDeck(db, user);
    if (built.error) return json({ error: built.error }, 400);
    await db.prepare("DELETE FROM pvp_queue WHERE user_id = ?").bind(user.id).run();
    match = await pvpCreateMatch(db,
      { userId: user.id, username: user.username, deck: built.deck, extra: built.extra },
      { userId: PVP_BOT_ID, username: PVP_BOT_NAME, deck: [...PVP_BOT_DECK], extra: [...PVP_BOT_EXTRA] },
      "bot");
    /* Giliran pertama bot TIDAK dijalankan sinkron: view pertama papan
       bersih, poll klien memicu bot + animasinya (rematch Mat). */
    return json({ ok: true, status: "matched", view: pvpView(match, user.id) });
  }
  if (route === "pvp/invite/create" && method === "POST") {
    await pvpEnsureInvites(db);
    let match = await pvpActiveMatch(db, user.id);
    if (match) {
      match = await pvpApplyTimeout(db, match);
      if (match.status === "active")
        return json({ ok: true, status: "matched", view: pvpView(match, user.id) });
    }
    const built = await pvpBuildDeck(db, user);
    if (built.error) return json({ error: built.error }, 400);
    await db.prepare("DELETE FROM pvp_queue WHERE user_id = ?").bind(user.id).run();
    await db.prepare("UPDATE pvp_invites SET status = 'cancelled' WHERE host_id = ? AND status = 'open'")
      .bind(user.id).run();
    const code = pvpInviteCode(), now = Date.now();
    await db.prepare(`INSERT INTO pvp_invites
      (code, host_id, host_name, deck, status, created_at, expires_at)
      VALUES (?, ?, ?, ?, 'open', ?, ?)`)
      .bind(code, user.id, user.username, JSON.stringify({ deck: built.deck, extra: built.extra || [] }),
        now, now + PVP_INVITE_TTL_MS).run();
    return json({ ok: true, status: "waiting", code, expiresAt: now + PVP_INVITE_TTL_MS });
  }
  if (route === "pvp/invite/status" && method === "GET") {
    await pvpEnsureInvites(db);
    const code = String(new URL(request.url).searchParams.get("code") || "").toUpperCase();
    const inv = await db.prepare("SELECT * FROM pvp_invites WHERE code = ?").bind(code).first();
    if (!inv || inv.host_id !== user.id) return json({ error: "Invite not found." }, 404);
    if (inv.status === "joined" && inv.match_id) {
      let match = await db.prepare("SELECT * FROM pvp_matches WHERE id = ?").bind(inv.match_id).first();
      if (match) {
        match = await pvpApplyTimeout(db, match);
        return json({ ok: true, status: "matched", view: pvpView(match, user.id) });
      }
    }
    if (inv.status !== "open" || Date.now() > inv.expires_at)
      return json({ ok: true, status: "expired" });
    return json({ ok: true, status: "waiting", code, expiresAt: inv.expires_at });
  }
  if (route === "pvp/invite/cancel" && method === "POST") {
    await pvpEnsureInvites(db);
    await db.prepare("UPDATE pvp_invites SET status = 'cancelled' WHERE host_id = ? AND status = 'open'")
      .bind(user.id).run();
    return json({ ok: true, status: "idle" });
  }
  if (route === "pvp/invite/join" && method === "POST") {
    await pvpEnsureInvites(db);
    const code = String(body.code || "").trim().toUpperCase();
    let match = await pvpActiveMatch(db, user.id);
    if (match) {
      match = await pvpApplyTimeout(db, match);
      if (match.status === "active")
        return json({ ok: true, status: "matched", view: pvpView(match, user.id) });
    }
    const inv = await db.prepare("SELECT * FROM pvp_invites WHERE code = ?").bind(code).first();
    if (!inv || inv.status !== "open" || Date.now() > inv.expires_at)
      return json({ error: "That invite code is invalid, already used, or expired." }, 404);
    if (inv.host_id === user.id)
      return json({ error: "That is your own invite — send the code to a friend." }, 400);
    /* Host tidak boleh punya 2 duel aktif: invite dibuat, lalu host
       mulai duel lain, lalu teman join — duel lama tertutup UI tapi
       tetap hidup dan bisa membayar reward. */
    let hostMatch = await pvpActiveMatch(db, inv.host_id);
    if (hostMatch) {
      hostMatch = await pvpApplyTimeout(db, hostMatch);
      if (hostMatch.status === "active")
        return json({ error: "The host is already in a duel — ask them to finish it first, then join again." }, 409);
    }
    const built = await pvpBuildDeck(db, user);
    if (built.error) return json({ error: built.error }, 400);
    const hostFresh = await pvpFreshDeck(db, inv.host_id);
    if (!hostFresh) {
      await db.prepare("UPDATE pvp_invites SET status = 'cancelled' WHERE code = ? AND status = 'open'")
        .bind(code).run();
      return json({ error: "The host's deck is no longer legal — ask them to create a new invite." }, 409);
    }
    // Claim the one-time code atomically before creating the duel.
    const claim = await db.prepare(
      "UPDATE pvp_invites SET status = 'joined' WHERE code = ? AND status = 'open'")
      .bind(code).run();
    if (!claim.meta || claim.meta.changes !== 1)
      return json({ error: "That invite code was just used by someone else." }, 409);
    await db.prepare("DELETE FROM pvp_queue WHERE user_id = ?").bind(user.id).run();
    match = await pvpCreateMatch(db,
      { userId: inv.host_id, username: inv.host_name, deck: hostFresh.deck, extra: hostFresh.extra },
      { userId: user.id, username: user.username, deck: built.deck, extra: built.extra },
      "private");
    await db.prepare("UPDATE pvp_invites SET match_id = ? WHERE code = ?")
      .bind(match.id, code).run();
    return json({ ok: true, status: "matched", view: pvpView(match, user.id) });
  }
  if (route === "pvp/history" && method === "GET") {
    const rows = await db.prepare(`SELECT * FROM pvp_matches
      WHERE status = 'finished' AND (p1 = ? OR p2 = ?)
      ORDER BY finished_at DESC LIMIT 20`).bind(user.id, user.id).all();
    const history = (rows.results || []).map((m) => {
      const state = JSON.parse(m.state);
      const foeId = state.order.find((id) => id !== user.id);
      return {
        matchId: m.id, opponent: state.names[foeId],
        mode: state.mode || "ranked", isBot: foeId === PVP_BOT_ID,
        win: m.winner === user.id, endReason: state.endReason,
        turns: state.turnCount, finishedAt: m.finished_at,
        reward: state.rewards ? state.rewards[user.id] : null,
      };
    });
    try {
      const tx = await db.prepare(
        `SELECT detail, created_at FROM transactions WHERE user_id = ?
         AND kind = 'duel_reward' ORDER BY id DESC LIMIT 20`).bind(user.id).all();
      for (const r of tx.results || []) {
        let d = {}; try { d = JSON.parse(r.detail || "{}"); } catch (e) {}
        history.push({
          matchId: "local-" + r.created_at,
          opponent: d.storyIdx != null ? "Story Chapter " + (d.storyIdx + 1) : "Casual AI [BOT]",
          mode: d.storyIdx != null ? "story" : "casual", isBot: true,
          win: !!d.win, endReason: null, turns: null, finishedAt: r.created_at,
          reward: { gems: (d.gems || 0) + (d.storyBonus || 0), coin: d.coin || 0, rp: 0, /* Casual/Story tidak pernah RP, termasuk catatan lama */
                  ...(d.storyBonus ? { storyBonus: d.storyBonus } : {}) },
        });
      }
      history.sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0));
    } catch (e) {}
    return json({ ok: true, history: history.slice(0, 20) });
  }
  return json({ error: "Unknown PvP route." }, 404);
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
    const pvpRes = await pvpRoute(db, request, route, method);
    if (pvpRes) return pvpRes;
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
      await db.prepare(`INSERT OR IGNORE INTO economy
        (user_id, gems, coin, token_tenths, wins, losses, rp, story, snapshot_at, updated_at)
        VALUES (?, ?, ?, 0, 0, 0, 0, 0, ?, ?)`)
        .bind(info.meta.last_row_id, WELCOME_GEMS, WELCOME_COIN, Date.now(), Date.now()).run();
      for (const cardId of STARTER_DECK)
        await adjustCards(db, info.meta.last_row_id, cardId, 1);
      await db.prepare("INSERT OR IGNORE INTO claims (user_id, claim_key, created_at) VALUES (?, 'starter_grant', ?)")
        .bind(info.meta.last_row_id, Date.now()).run();
      await db.prepare("INSERT OR IGNORE INTO claims (user_id, claim_key, created_at) VALUES (?, 'field_spell_grant_v1', ?)")
        .bind(info.meta.last_row_id, Date.now()).run();
      await ledger(db, info.meta.last_row_id, "register",
        { gems: WELCOME_GEMS, coin: WELCOME_COIN, starterCards: STARTER_DECK.length });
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
      const fresh = await db.prepare("SELECT id, username, state, legacy_claimed_at, created_at FROM users WHERE id = ?")
        .bind(row.id).first();
      return json({ username: row.username, state: await syncMirror(db, fresh) }, 200, { "set-cookie": cookie });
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
      return json({ username: user.username, state: await syncMirror(db, user) });
    }

    if (route === "state" && method === "PUT") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      const body = await request.json().catch(() => null);
      if (!body || typeof body.state !== "object" || body.state === null)
        return json({ error: "Missing state." }, 400);
      if (JSON.stringify(body.state).length > 512000)
        return json({ error: "State too large." }, 413);
      // SERVER-AUTHORITATIVE ECONOMY: gems/coin/token/owned/wins/losses/
      // rp/story/missions/nfts from the client are IGNORED. Only
      // non-economy progress (deck layout, settings, profile) is saved.
      const serverState = await syncMirror(db, user);
      const client = body.state;
      const next = { ...serverState };
      for (const f of ["sound", "music", "bgmStyle", "filter", "deckFilter",
                       "shopTab", "shopRar", "banner", "marketTab", "colTab",
                       "profTab", "predTab", "pack"])
        if (client[f] !== undefined) next[f] = client[f];
      if (typeof client.name === "string" && client.name.trim())
        next.name = client.name.slice(0, 16);
      if (typeof client.avatar === "string" && client.avatar.length <= 220000 &&
          (client.avatar.startsWith("assets/") || client.avatar.startsWith("data:image/")))
        next.avatar = client.avatar;
      // Profile border permanen di akun server: hanya border NFT yang
      // benar-benar dimiliki (daftar NFT server), atau kosong (None).
      if (typeof client.profileBorder === "string") {
        const borderIds = ["hydra","fenrir","cerberus","zeus","odin","poseidon",
          "aurelion","voidragon","voltragon","aegisprime","voidreaper",
          "stormtitan","typhon","allfather","eclipsedragon","omegaforge"];
        const ownedBorder = (serverState.nfts || []).some((n) => n && n.id === client.profileBorder);
        if (client.profileBorder === "" ||
            (borderIds.includes(client.profileBorder) && ownedBorder))
          next.profileBorder = client.profileBorder;
      }
      // Showcase NFT terpasang permanen di akun: hanya NFT milik server.
      if (typeof client.showcaseNft === "string") {
        const [sid, stok, scont] = client.showcaseNft.split("|");
        const ownedShow = (serverState.nfts || []).some((n) => n &&
          n.id === sid && String(n.token) === String(stok) &&
          (!scont || !n.contract ||
           String(n.contract).toLowerCase() === scont.toLowerCase()));
        if (client.showcaseNft === "" || ownedShow)
          next.showcaseNft = client.showcaseNft;
      }
      if (typeof client.showcaseManual === "boolean")
        next.showcaseManual = client.showcaseManual;
      // Slider volume BGM Home permanen di akun (Bos 19 Des 23:00).
      if (client.homeBgmVolume !== undefined)
        next.homeBgmVolume = clampInt(client.homeBgmVolume, 0, 100);
      for (const f of ["predStake", "predTokenStake"])
        if (client[f] !== undefined) next[f] = clampInt(client[f], 10, 500);
      if (client.deck && typeof client.deck === "object" && !Array.isArray(client.deck)) {
        const deck = {};
        let deckTotal = 0;
        for (const [cardId, qty] of Object.entries(client.deck)) {
          if (!CARD_INFO[cardId]) continue;
          const q = clampInt(qty, 0, Math.min(cardLimit(cardId), serverState.owned[cardId] || 0));
          if (q > 0) { deck[cardId] = q; deckTotal += q; }
        }
        if (deckTotal <= 30) next.deck = repairRitualDeck(deck, serverState.owned);
      }
      delete next.extra; delete next.extraTouched; // Extra Deck dari kepemilikan server, bukan pilihan klien
      for (const f of ["history", "predHist"])
        if (Array.isArray(client[f])) next[f] = client[f].slice(0, 60);
      const text = JSON.stringify(next);
      if (text.length > 512000) return json({ error: "State too large." }, 413);
      await db.prepare("UPDATE users SET state = ? WHERE id = ?").bind(text, user.id).run();
      user.state = text;
      const attempted = ["gems", "coin", "token", "owned", "wins", "losses", "rp", "story",
        "fusionOwned", "fusionUnlocked"]
        .some((f) => client[f] !== undefined &&
          JSON.stringify(client[f]) !== JSON.stringify(serverState[f]));
      return json({ ok: true, state: next, economyIgnored: attempted });
    }

    if (route === "claim-legacy" && method === "POST") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      if (user.legacy_claimed_at)
        return json({ error: "Legacy data was already claimed for this account." }, 409);
      // Only accounts that existed before the server-economy migration
      // (v4) may import old local data. New accounts cannot farm a forged
      // local save into server balances.
      const v4 = await db.prepare(
        "SELECT applied_at FROM schema_migrations WHERE version = 4").first();
      if (v4 && user.created_at && user.created_at > v4.applied_at)
        return json({ error: "Legacy import is only for accounts created before the server economy update." }, 403);
      const body = await request.json().catch(() => null);
      if (!body || typeof body.state !== "object" || body.state === null)
        return json({ error: "Missing state." }, 400);
      const invalid = validateState(body.state);
      if (invalid) return json({ error: invalid }, 400);
      const econ = await ensureEconomy(db, user);
      const legacy = body.state;
      const target = {
        gems: Math.max(econ.gems, clampInt(legacy.gems, 0, 50000)),
        coin: Math.max(econ.coin, clampInt(legacy.coin, 0, 10000)),
        token_tenths: Math.max(econ.token_tenths,
          clampInt(Math.round((Number(legacy.token) || 0) * 10), 0, 50000)),
        wins: Math.max(econ.wins, clampInt(legacy.wins, 0, 100000)),
        losses: Math.max(econ.losses, clampInt(legacy.losses, 0, 100000)),
        rp: Math.max(econ.rp, clampInt(legacy.rp, 0, 1000000)),
        story: Math.max(econ.story, clampInt(legacy.story, 0, 1000)),
      };
      const tokenDelta = target.token_tenths - econ.token_tenths;
      if (tokenDelta > 0 && !(await aegisIssue(db, tokenDelta)))
        return json({ error: "AEGIS treasury pool cannot cover this import." }, 409);
      const upd = await db.prepare(`UPDATE users SET legacy_claimed_at = ?
        WHERE id = ? AND legacy_claimed_at IS NULL`).bind(Date.now(), user.id).run();
      if (!upd.meta || upd.meta.changes !== 1) {
        if (tokenDelta > 0) await aegisReturn(db, tokenDelta);
        return json({ error: "Legacy data was already claimed for this account." }, 409);
      }
      await db.prepare(`UPDATE economy SET gems = ?, coin = ?, token_tenths = ?,
        wins = ?, losses = ?, rp = ?, story = ?, updated_at = ? WHERE user_id = ?`)
        .bind(target.gems, target.coin, target.token_tenths, target.wins,
          target.losses, target.rp, target.story, Date.now(), user.id).run();
      const ownedBefore = await loadOwned(db, user.id);
      const ownedAfter = { ...ownedBefore };
      for (const [cardId, qty] of Object.entries(legacy.owned || {})) {
        if (!CARD_INFO[cardId]) continue;
        const q = Math.max(ownedBefore[cardId] || 0, clampInt(qty, 0, 999));
        if (q > (ownedBefore[cardId] || 0)) {
          ownedAfter[cardId] = q;
          await adjustCards(db, user.id, cardId, q - (ownedBefore[cardId] || 0));
        }
      }
      await ledger(db, user.id, "legacy_claim", {
        gems: target.gems - econ.gems, coin: target.coin - econ.coin,
        token: tokenDelta / 10,
        ownedTotal: Object.values(ownedAfter).reduce((a, b) => a + b, 0) -
                    Object.values(ownedBefore).reduce((a, b) => a + b, 0),
      });
      const fresh = await db.prepare(
        "SELECT id, username, state, legacy_claimed_at, created_at FROM users WHERE id = ?")
        .bind(user.id).first();
      return json({ username: user.username, state: await syncMirror(db, fresh) });
    }

    if (route === "config" && method === "GET") {
      const cfg = publicConfig();
      // Ecosystem pool transparency: issued vs cap (burn payouts and
      // holder grants draw from here; it can never go negative).
      const pool = await db.prepare(
        "SELECT issued_tenths, cap_tenths FROM aegis_pools WHERE pool = 'ecosystem'").first();
      if (pool) cfg.aegisEcosystemPool = {
        cap: pool.cap_tenths / 10, issued: pool.issued_tenths / 10,
        remaining: (pool.cap_tenths - pool.issued_tenths) / 10 };
      const escRow = await db.prepare(
        "SELECT value FROM secrets WHERE key = 'market_escrow_address'")
        .first().catch(() => null);
      if (escRow && isAddress(escRow.value))
        cfg.nftMarket.escrow = escRow.value.toLowerCase();
      return json(cfg);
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


    if (route === "wallet/withdrawals" && method === "GET") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      const rows = await db.prepare(
        `SELECT * FROM aegis_withdrawals WHERE user_id = ?
         ORDER BY created_at DESC LIMIT 20`).bind(user.id).all();
      const list = rows.results || [];
      for (const r of list)
        if (r.status === "sent") await wdResume(db, r, 2);
      return json({ withdrawals: list.map(wdPublic),
                    info: await wdInfo(db, user.id) });
    }

    if (route === "wallet/withdraw" && method === "POST") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      const rateKey = `withdraw|${ip}|${user.id}`;
      if (await rateLimited(db, rateKey))
        return json({ error: "Too many attempts. Try again in a few minutes." }, 429);
      const body = await request.json().catch(() => ({}));
      const tenths = wdParseTenths(body.amount);
      const idem = typeof body.idempotencyKey === "string"
        ? body.idempotencyKey.trim() : "";
      if (tenths === null || tenths <= 0)
        return json({ error: "Enter a valid AEGIS amount (one decimal max)." }, 400);
      if (idem.length < 8 || idem.length > 80)
        return json({ error: "Invalid withdrawal request." }, 400);
      if (tenths < AEGIS_WITHDRAW_MIN_TENTHS)
        return json({ error: `Minimum withdrawal is ${AEGIS_WITHDRAW_MIN_TENTHS / 10} AEGIS.` }, 400);
      const linked = await linkedWallet(db, user.id);
      if (!linked)
        return json({ error: "Connect and link your wallet first, then withdraw." }, 400);
      const dest = linked.address.toLowerCase();
      /* Destination is ALWAYS the linked wallet. A typed address that
         differs is rejected outright — withdrawals can never be
         redirected to someone else's wallet. */
      const typed = body.address || body.to || body.destination;
      if (typed && String(typed).toLowerCase() !== dest) {
        await recordFail(db, rateKey);
        return json({ error: "Withdrawals go only to your linked wallet " +
          dest.slice(0, 6) + "…" + dest.slice(-4) + "." }, 400);
      }
      await ensureEconomy(db, user);
      const finish = async (row, status) => {
        const econ = await db.prepare(
          "SELECT token_tenths FROM economy WHERE user_id = ?")
          .bind(user.id).first();
        return json({ withdrawal: wdPublic(row),
          token: econ ? econ.token_tenths / 10 : null,
          info: await wdInfo(db, user.id) }, status);
      };
      /* Idempotent retry: same key returns/resumes the same withdrawal,
         never a second debit or payment. */
      let row = await db.prepare(
        `SELECT * FROM aegis_withdrawals
         WHERE user_id = ? AND idempotency_key = ?`)
        .bind(user.id, idem).first();
      if (row) {
        if (row.status === "sent") row = await wdResume(db, row, 4);
        else if (row.status === "pending" && row.debited) row = await wdProcess(db, row);
        return finish(row, row.status === "sent" || row.status === "pending" ? 202 : 200);
      }
      /* One withdrawal in flight per account. */
      const inFlight = await db.prepare(
        `SELECT * FROM aegis_withdrawals WHERE user_id = ?
         AND status IN ('pending','sent') ORDER BY created_at DESC LIMIT 1`)
        .bind(user.id).first();
      if (inFlight) {
        const resumed = inFlight.status === "sent"
          ? await wdResume(db, inFlight, 4) : inFlight;
        if (resumed.status === "pending" || resumed.status === "sent")
          return json({ error: "Your previous withdrawal is still processing. " +
            "Wait for it to finish before starting another.",
            withdrawal: wdPublic(resumed) }, 409);
      }
      const info = await wdInfo(db, user.id);
      if (tenths > AEGIS_WITHDRAW_DAILY_CAP_TENTHS - info.withdrawnToday * 10)
        return json({ error: `Daily withdrawal limit is ${info.dailyCap.toLocaleString()} AEGIS. ` +
          `${info.remainingToday.toLocaleString()} AEGIS left today.` }, 400);
      /* Pre-checks BEFORE any debit: signer configured for the treasury
         address, RPC on the right chain, on-chain pool can cover it. */
      const treasury = await treasuryWallet(db);
      if (!treasury)
        return json({ error: "Withdrawals are not configured yet. Your AEGIS stays in game." }, 503);
      try {
        const chainIdHex = await rpcCall("eth_chainId", []);
        if (parseInt(chainIdHex, 16) !== CHAIN_ID) throw new Error("wrong chain");
        const poolHex = await rpcCall("eth_call",
          [{ to: AEGIS_TOKEN_ADDRESS,
             data: "0x70a08231" + treasury.address.replace("0x", "").padStart(64, "0") },
           "latest"]);
        if (BigInt(poolHex) < BigInt(tenths) * (10n ** 17n))
          return json({ error: "The withdrawal pool cannot cover that amount right now." }, 503);
        const gasHex = await rpcCall("eth_getBalance", [treasury.address, "latest"]);
        if (BigInt(gasHex) <= 0n)
          return json({ error: "The withdrawal pool is out of testnet gas right now." }, 503);
      } catch (e) {
        return json({ error: "Could not reach the LiteForge network. Nothing was deducted — try again." }, 503);
      }
      const now = Date.now();
      row = { id: "wd_" + randomHex(12), user_id: user.id, wallet: dest,
        amount_tenths: tenths, status: "pending", debited: 0, tx_hash: null,
        idempotency_key: idem, day: serverDay(), error: null,
        created_at: now, updated_at: now };
      await db.prepare(
        `INSERT INTO aegis_withdrawals (id, user_id, wallet, amount_tenths,
           status, debited, tx_hash, idempotency_key, day, error,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', 0, NULL, ?, ?, NULL, ?, ?)`)
        .bind(row.id, user.id, dest, tenths, idem, row.day, now, now).run();
      /* Race guard: two concurrent new withdrawals both passed the
         in-flight + cap checks; the older row wins, ours is removed
         before any debit so the daily cap cannot be doubled. */
      const rival = await db.prepare(
        `SELECT id FROM aegis_withdrawals WHERE user_id = ? AND id != ?
         AND status IN ('pending','sent')
         AND (created_at < ? OR (created_at = ? AND id < ?)) LIMIT 1`)
        .bind(user.id, row.id, now, now, row.id).first();
      if (rival) {
        await db.prepare("DELETE FROM aegis_withdrawals WHERE id = ? AND debited = 0")
          .bind(row.id).run();
        return json({ error: "Your previous withdrawal is still processing. " +
          "Wait for it to finish before starting another." }, 409);
      }
      /* Debit the ledger (atomic: balance can never go negative). */
      const debited = await adjustBalance(db, user.id, "token_tenths", -tenths);
      if (!debited) {
        await db.prepare(
          `UPDATE aegis_withdrawals SET status = 'rejected',
             error = 'Insufficient in-game AEGIS balance.', updated_at = ?
           WHERE id = ?`).bind(Date.now(), row.id).run();
        row.status = "rejected";
        await recordFail(db, rateKey);
        return json({ error: "Not enough in-game AEGIS for that withdrawal.",
          withdrawal: wdPublic(row) }, 400);
      }
      await db.prepare(
        "UPDATE aegis_withdrawals SET debited = 1, updated_at = ? WHERE id = ?")
        .bind(Date.now(), row.id).run();
      row.debited = 1;
      await ledger(db, user.id, "aegis_withdraw_debit",
        { withdrawId: row.id, amount: tenths / 10, wallet: dest });
      row = await wdProcess(db, row);
      await clearFails(db, rateKey);
      return finish(row, row.status === "sent" || row.status === "pending" ? 202 : 200);
    }

    if (route === "combine" && method === "POST") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      const rateKey = `combine|${ip}|${user.id}`;
      if (await rateLimited(db, rateKey))
        return json({ error: "Too many attempts. Try again in a few minutes." }, 429);
      const body = await request.json().catch(() => ({}));
      const cardId = String(body.cardId || "");
      if (!ALL_UR_CARDS.includes(cardId)) return json({ error: "Only UR cards can combine into an NFT." }, 400);
      const wallet = await linkedWallet(db, user.id);
      if (!wallet) return json({ error: "Connect and link your wallet first." }, 400);
      if (!CONTRACT_ADDRESS)
        return json({ error: "NFT contract is not deployed yet." }, 503);
      const signerRow = await db.prepare("SELECT value FROM secrets WHERE key = 'voucher_signer_key'")
        .first();
      if (!signerRow) return json({ error: "Mint signer is not configured yet." }, 503);

      const econ = await ensureEconomy(db, user);
      const ownedMap = await loadOwned(db, user.id);
      const owned = ownedMap[cardId] || 0;
      const coin = econ.coin;
      if (owned < COMBINE_REQUIRED)
        return json({ error: `Need ${COMBINE_REQUIRED} copies of this UR card to combine (you have ${owned}).` }, 400);
      if (coin < COMBINE_COST)
        return json({ error: `Need ${COMBINE_COST} Coin to combine.` }, 400);

      // Burn first, server-side, from the authoritative tables.
      // Guarded updates make double-spend impossible.
      if (!(await adjustCards(db, user.id, cardId, -COMBINE_REQUIRED)))
        return json({ error: "Not enough copies on the server." }, 409);
      if (!(await adjustBalance(db, user.id, "coin", -COMBINE_COST))) {
        await adjustCards(db, user.id, cardId, COMBINE_REQUIRED); // refund cards
        return json({ error: "Not enough Coin on the server." }, 409);
      }

      const roll = crypto.getRandomValues(new Uint32Array(1))[0] / 4294967296 * 100;
      const success = roll < COMBINE_ODDS;
      if (!success) {
        await ledger(db, user.id, "combine_fail",
          { cardId, burned: COMBINE_REQUIRED, coin: COMBINE_COST, odds: COMBINE_ODDS });
        return json({ success: false, state: await syncMirror(db, user), combineRequired: COMBINE_REQUIRED,
                      combineCost: COMBINE_COST, combineOdds: COMBINE_ODDS });
      }
      const nonce = BigInt("0x" + randomHex(16)).toString(10);
      const expiry = Math.floor(Date.now() / 1000) + 3600;
      const contractAddress = contractForCard(cardId);
      const digest = voucherDigest(contractAddress, CHAIN_ID, wallet.address, cardId, nonce, expiry);
      const signature = signDigest(signerRow.value, eip191Hash(digest));
      const ins = await db.prepare(`INSERT INTO mint_vouchers
        (user_id, wallet, card_id, nonce, expiry, signature, status, created_at, contract_address)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
        .bind(user.id, wallet.address, cardId, nonce, expiry, signature, Date.now(),
          contractAddress).run();
      await ledger(db, user.id, "combine_success",
        { cardId, burned: COMBINE_REQUIRED, coin: COMBINE_COST,
          voucherId: ins.meta.last_row_id, contract: contractAddress });
      return json({ success: true, state: await syncMirror(db, user),
        voucher: { id: ins.meta.last_row_id, contractAddress,
          chainId: CHAIN_ID, to: wallet.address, cardId, nonce, expiry, signature } });
    }

    /* ---------- FUSION NFT COMBINE (Bos 19 Des) ----------
       Order: reserve the 2 exact material NFTs + debit 1,000 AEGIS.
       Player burns each material on-chain (value 0, gas only, no
       approvals); server verifies each burn; then exactly one Fusion
       mint voucher is issued. 100% success. Cancel refunds AEGIS only
       before any material burn. */
    if (route === "fusion-combine/order" && method === "POST") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      const rateKey = `fusioncombine|${ip}|${user.id}`;
      if (await rateLimited(db, rateKey))
        return json({ error: "Too many attempts. Try again in a few minutes." }, 429);
      const body = await request.json().catch(() => ({}));
      const fusionCardId = String(body.fusionCardId || "");
      const recipe = Object.hasOwn(FUSION_RECIPES, fusionCardId) ? FUSION_RECIPES[fusionCardId] : null;
      if (!recipe) return json({ error: "Pick a Fusion monster." }, 400);
      const matsIn = Array.isArray(body.materials) ? body.materials : [];
      if (matsIn.length !== 2)
        return json({ error: "Pick exactly the 2 material NFTs." }, 400);
      const wallet = await linkedWallet(db, user.id);
      if (!wallet) return json({ error: "Connect and link your wallet first." }, 400);
      const signerRow = await db.prepare(
        "SELECT value FROM secrets WHERE key = 'voucher_signer_key'").first();
      if (!signerRow) return json({ error: "Mint signer is not configured yet." }, 503);
      // Normalize + assign slots by the exact recipe card ids.
      const slots = [null, null];
      for (const m of matsIn) {
        const contract = canonicalNftContract(m && m.contractAddress);
        const tokenId = Number(m && m.tokenId);
        if (!contract || contract === FUSION_CONTRACT_ADDRESS ||
            !Number.isInteger(tokenId) || tokenId <= 0)
          return json({ error: "Invalid material NFT." }, 400);
        const record = await db.prepare(
          `SELECT card_id, wallet FROM mint_vouchers
           WHERE user_id = ? AND status = 'confirmed' AND token_id = ?
             AND COALESCE(contract_address, ?) = ?`)
          .bind(user.id, tokenId, CONTRACT_ADDRESS, contract).first();
        if (!record)
          return json({ error: "A material NFT is not in this account's collection." }, 404);
        const slot = recipe.indexOf(record.card_id);
        if (slot < 0 || contractForCard(record.card_id) !== contract)
          return json({ error: "Materials must be exactly " +
            recipe.join(" + ") + " for this Fusion." }, 400);
        if (slots[slot])
          return json({ error: "Pick one NFT of each material card." }, 400);
        if (record.wallet.toLowerCase() !== wallet.address.toLowerCase())
          return json({ error: "A material NFT was minted to a different wallet than the one linked now." }, 409);
        slots[slot] = { contract, tokenId, cardId: record.card_id };
      }
      if (!slots[0] || !slots[1])
        return json({ error: "Materials must be exactly " + recipe.join(" + ") + "." }, 400);
      // Idempotent retry: same materials already in an active order.
      const existing = await db.prepare(
        `SELECT * FROM fusion_combine_orders WHERE user_id = ?
           AND fusion_card_id = ? AND status IN ('awaiting_burns','voucher_issued')
           AND mat1_contract = ? AND mat1_token_id = ?
           AND mat2_contract = ? AND mat2_token_id = ?
         ORDER BY created_at DESC LIMIT 1`)
        .bind(user.id, fusionCardId, slots[0].contract, slots[0].tokenId,
          slots[1].contract, slots[1].tokenId).first();
      if (existing) {
        const voucher = existing.mat1_burn_tx && existing.mat2_burn_tx
          ? await fusionVoucherFor(db, user, existing) : null;
        return json({ ok: true, already: true,
          order: fusionOrderPublic(existing, voucher),
          state: await syncMirror(db, user) });
      }
      // Materials must be unburned, unlisted, unreserved, owned on-chain.
      for (const m of slots) {
        const burned = await db.prepare(
          `SELECT status FROM nft_burn_claims_v2
           WHERE contract_address = ? AND token_id = ?`)
          .bind(m.contract, m.tokenId).first();
        if (burned)
          return json({ error: "A material NFT was already burned." }, 409);
        const consumed = await db.prepare(
          `SELECT order_id FROM fusion_material_burns
           WHERE contract_address = ? AND token_id = ?`)
          .bind(m.contract, m.tokenId).first();
        if (consumed)
          return json({ error: "A material NFT was already used in a Fusion." }, 409);
        if (await activeNftListing(db, m.contract, m.tokenId))
          return json({ error: "A material NFT is listed in the marketplace. Cancel the listing first." }, 409);
        let owner, card;
        try {
          owner = await nftOwnerOf(m.contract, m.tokenId);
          card = owner ? await nftCardOf(m.contract, m.tokenId) : null;
        } catch (e) {
          return json({ error: "Could not reach the LiteForge RPC. Try again." }, 502);
        }
        if (!owner || owner !== wallet.address.toLowerCase())
          return json({ error: "A material NFT is not owned by your linked wallet on-chain." }, 403);
        if (card !== m.cardId)
          return json({ error: "On-chain material card does not match this account's record." }, 400);
      }
      const econ = await ensureEconomy(db, user);
      if ((econ.token_tenths || 0) < FUSION_COMBINE_COST_TENTHS)
        return json({ error: `Need ${FUSION_COMBINE_COST.toLocaleString()} AEGIS for Fusion (you have ${((econ.token_tenths || 0) / 10).toLocaleString()}).` }, 400);
      const id = "f" + randomHex(10), now = Date.now();
      await db.prepare(`INSERT INTO fusion_combine_orders
        (id, user_id, wallet, fusion_card_id,
         mat1_contract, mat1_token_id, mat1_card_id,
         mat2_contract, mat2_token_id, mat2_card_id,
         coin_cost, cost_currency, aegis_cost_tenths,
         status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'aegis', ?,
          'awaiting_burns', ?, ?)`)
        .bind(id, user.id, wallet.address, fusionCardId,
          slots[0].contract, slots[0].tokenId, slots[0].cardId,
          slots[1].contract, slots[1].tokenId, slots[1].cardId,
          FUSION_COMBINE_COST_TENTHS, now, now).run();
      try {
        for (const [i, m] of slots.entries())
          await db.prepare(`INSERT INTO fusion_material_reservations
            (contract_address, token_id, order_id, slot, created_at)
            VALUES (?, ?, ?, ?, ?)`)
            .bind(m.contract, m.tokenId, id, i + 1, now).run();
      } catch (e) {
        await db.prepare("DELETE FROM fusion_material_reservations WHERE order_id = ?")
          .bind(id).run();
        await db.prepare("DELETE FROM fusion_combine_orders WHERE id = ?")
          .bind(id).run();
        return json({ error: "A material NFT is already reserved by another Fusion." }, 409);
      }
      if (!(await adjustBalance(db, user.id, "token_tenths",
            -FUSION_COMBINE_COST_TENTHS))) {
        await db.prepare("DELETE FROM fusion_material_reservations WHERE order_id = ?")
          .bind(id).run();
        await db.prepare("DELETE FROM fusion_combine_orders WHERE id = ?")
          .bind(id).run();
        return json({ error: "Not enough AEGIS on the server." }, 409);
      }
      await ledger(db, user.id, "fusion_combine_order",
        { orderId: id, fusionCardId, aegis: FUSION_COMBINE_COST,
          currency: "aegis",
          odds: FUSION_COMBINE_ODDS, bonusMult: FUSION_BONUS_MULT,
          materials: slots.map((m) => ({ cardId: m.cardId,
            contract: m.contract, tokenId: m.tokenId })) });
      const order = await db.prepare(
        "SELECT * FROM fusion_combine_orders WHERE id = ?").bind(id).first();
      return json({ ok: true, order: fusionOrderPublic(order, null),
        state: await syncMirror(db, user) }, 201);
    }

    if (route === "fusion-combine/verify-burn" && method === "POST") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      const rateKey = `fusionburn|${ip}|${user.id}`;
      if (await rateLimited(db, rateKey))
        return json({ error: "Too many failed verifications. Try again in a few minutes." }, 429);
      const body = await request.json().catch(() => ({}));
      const orderId = String(body.orderId || "");
      const slot = Number(body.slot);
      const txHash = String(body.txHash || "").toLowerCase();
      if (slot !== 1 && slot !== 2)
        return json({ error: "Invalid material slot." }, 400);
      if (!/^0x[0-9a-f]{64}$/.test(txHash))
        return json({ error: "Invalid transaction hash." }, 400);
      let order = await db.prepare(
        "SELECT * FROM fusion_combine_orders WHERE id = ? AND user_id = ?")
        .bind(orderId, user.id).first();
      if (!order) return json({ error: "Fusion order not found for this account." }, 404);
      if (order.status === "cancelled")
        return json({ error: "This Fusion order was cancelled." }, 409);
      const slotTx = slot === 1 ? order.mat1_burn_tx : order.mat2_burn_tx;
      if (slotTx) {
        if (slotTx !== txHash)
          return json({ error: "That material was already burned with another transaction." }, 409);
        const voucher = order.mat1_burn_tx && order.mat2_burn_tx
          ? await fusionVoucherFor(db, user, order) : null;
        return json({ ok: true, already: true,
          order: fusionOrderPublic(order, voucher),
          state: await syncMirror(db, user) });
      }
      const otherTx = slot === 1 ? order.mat2_burn_tx : order.mat1_burn_tx;
      if (otherTx === txHash)
        return json({ error: "That transaction already burned the other material." }, 409);
      const txUsed = await db.prepare(
        `SELECT order_id FROM fusion_material_burns WHERE tx_hash = ?
         UNION SELECT contract_address FROM nft_burn_claims_v2 WHERE tx_hash = ? LIMIT 1`)
        .bind(txHash, txHash).first();
      if (txUsed)
        return json({ error: "That transaction was already used for another burn." }, 409);
      const contract = slot === 1 ? order.mat1_contract : order.mat2_contract;
      const tokenId = slot === 1 ? order.mat1_token_id : order.mat2_token_id;
      const cardId = slot === 1 ? order.mat1_card_id : order.mat2_card_id;
      const priorClaim = await db.prepare(
        `SELECT status, amount_tenths FROM nft_burn_claims_v2
         WHERE contract_address = ? AND token_id = ?`)
        .bind(contract, tokenId).first();
      if (priorClaim)
        return json({ error: "That material NFT burn was already claimed." }, 409);
      if (await activeNftListing(db, contract, tokenId))
        return json({ error: "That material NFT is listed in the marketplace." }, 409);
      const verdict = await verifyMaterialBurn(db, order, slot, txHash);
      if (!verdict.ok) {
        if (verdict.status === 400) await recordFail(db, rateKey);
        return json({ error: verdict.error }, verdict.status || 400);
      }
      // Record forever: material can never be reused nor claim the
      // ordinary 10,000 AEGIS burn payout (zero-AEGIS credited row).
      try {
        await db.prepare(`INSERT INTO fusion_material_burns
          (contract_address, token_id, order_id, card_id, tx_hash, created_at)
          VALUES (?, ?, ?, ?, ?, ?)`)
          .bind(contract, tokenId, order.id, cardId, txHash, Date.now()).run();
        await db.prepare(`INSERT INTO nft_burn_claims_v2
          (contract_address, token_id, user_id, wallet, card_id, tx_hash,
           amount_tenths, status, created_at, claimed_at)
          VALUES (?, ?, ?, ?, ?, ?, 0, 'credited', ?, ?)`)
          .bind(contract, tokenId, user.id, order.wallet.toLowerCase(),
            cardId, txHash, Date.now(), Date.now()).run();
      } catch (e) {
        return json({ error: "That material burn was already recorded." }, 409);
      }
      const col = slot === 1 ? "mat1_burn_tx" : "mat2_burn_tx";
      const matUpd = await db.prepare(`UPDATE fusion_combine_orders
        SET ${col} = ?, updated_at = ? WHERE id = ? AND ${col} IS NULL
        AND status IN ('awaiting_burns','voucher_issued')`)
        .bind(txHash, Date.now(), order.id).run();
      if (!matUpd.meta || matUpd.meta.changes !== 1)
        return json({ error: "This Fusion order was cancelled — the burn is recorded and cannot be reused." }, 409);
      await ledger(db, user.id, "fusion_material_burned",
        { orderId: order.id, fusionCardId: order.fusion_card_id, slot,
          cardId, contract, tokenId, txHash, aegis: 0 });
      await clearFails(db, rateKey);
      order = await db.prepare(
        "SELECT * FROM fusion_combine_orders WHERE id = ?").bind(order.id).first();
      let voucher = null;
      if (order.mat1_burn_tx && order.mat2_burn_tx) {
        // Irreversible now: escrowed AEGIS returns to the ecosystem
        // pool exactly once (guarded flip; retries cannot re-return).
        if (order.cost_currency === "aegis" && !order.aegis_settled) {
          const settled = await db.prepare(`UPDATE fusion_combine_orders
            SET aegis_settled = 1, updated_at = ?
            WHERE id = ? AND aegis_settled = 0`)
            .bind(Date.now(), order.id).run();
          if (settled.meta && settled.meta.changes === 1)
            await aegisReturn(db, order.aegis_cost_tenths || 0);
        }
        voucher = await fusionVoucherFor(db, user, order);
        if (!voucher)
          return json({ error: "Both materials burned, but the mint signer is not configured. Your Fusion is safe — tap Resume shortly.",
            order: fusionOrderPublic(order, null) }, 503);
        order = await db.prepare(
          "SELECT * FROM fusion_combine_orders WHERE id = ?").bind(order.id).first();
      }
      return json({ ok: true, order: fusionOrderPublic(order, voucher),
        state: await syncMirror(db, user) });
    }

    if (route === "fusion-combine/orders" && method === "GET") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      const rows = await db.prepare(
        `SELECT * FROM fusion_combine_orders WHERE user_id = ?
         ORDER BY created_at DESC LIMIT 20`).bind(user.id).all();
      const orders = [];
      for (const o of rows.results || []) {
        let voucher = null;
        if (o.status !== "cancelled" && o.mat1_burn_tx && o.mat2_burn_tx)
          voucher = await fusionVoucherFor(db, user, o);
        orders.push(fusionOrderPublic(o, voucher));
      }
      return json({ ok: true, orders,
        cost: FUSION_COMBINE_COST, currency: "aegis",
        aegisCost: FUSION_COMBINE_COST, odds: FUSION_COMBINE_ODDS,
        bonusMult: FUSION_BONUS_MULT, holderBonusMult: PRED_BONUS_MULT,
        recipes: FUSION_RECIPES, contractAddress: FUSION_CONTRACT_ADDRESS });
    }

    if (route === "fusion-combine/cancel" && method === "POST") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      const body = await request.json().catch(() => ({}));
      const order = await db.prepare(
        "SELECT * FROM fusion_combine_orders WHERE id = ? AND user_id = ?")
        .bind(String(body.orderId || ""), user.id).first();
      if (!order) return json({ error: "Fusion order not found for this account." }, 404);
      if (order.status === "cancelled")
        return json({ ok: true, already: true,
          order: fusionOrderPublic(order, null),
          state: await syncMirror(db, user) });
      if (order.mat1_burn_tx || order.mat2_burn_tx ||
          order.status === "voucher_issued" || order.status === "completed")
        return json({ error: "A material NFT is already burned — this Fusion cannot be cancelled. Resume it instead." }, 409);
      const upd = await db.prepare(`UPDATE fusion_combine_orders
        SET status = 'cancelled', updated_at = ?
        WHERE id = ? AND status = 'awaiting_burns'
          AND mat1_burn_tx IS NULL AND mat2_burn_tx IS NULL`)
        .bind(Date.now(), order.id).run();
      if (!upd.meta || upd.meta.changes !== 1)
        return json({ error: "Fusion order state changed. Refresh and try again." }, 409);
      await db.prepare(
        "DELETE FROM fusion_material_reservations WHERE order_id = ?")
        .bind(order.id).run();
      // Refund the exact currency this order paid: AEGIS for new
      // orders (escrowed, so always refundable in full), Coin for
      // orders created before the cost change.
      if (order.cost_currency === "aegis") {
        await adjustBalance(db, user.id, "token_tenths",
          order.aegis_cost_tenths || 0);
        await ledger(db, user.id, "fusion_combine_cancelled",
          { orderId: order.id, fusionCardId: order.fusion_card_id,
            aegisRefunded: (order.aegis_cost_tenths || 0) / 10,
            currency: "aegis" });
      } else {
        await adjustBalance(db, user.id, "coin", order.coin_cost);
        await ledger(db, user.id, "fusion_combine_cancelled",
          { orderId: order.id, fusionCardId: order.fusion_card_id,
            coinRefunded: order.coin_cost, currency: "coin" });
      }
      const fresh = await db.prepare(
        "SELECT * FROM fusion_combine_orders WHERE id = ?").bind(order.id).first();
      return json({ ok: true, order: fusionOrderPublic(fresh, null),
        state: await syncMirror(db, user) });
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
      const voucherContract = voucher.contract_address || contractForCard(voucher.card_id);
      if (voucher.status === "confirmed") {
        if (voucher.tx_hash === txHash) {
          await completeFusionOrder(db, user, voucher);
          return json({ ok: true, already: true, tokenId: voucher.token_id,
                        cardId: voucher.card_id, contractAddress: voucherContract,
                        state: await syncMirror(db, user) });
        }
        return json({ error: "Voucher already confirmed with another transaction." }, 409);
      }
      if (voucher.status === "expired")
        return json({ error: "That voucher expired. Resume the order to get a fresh voucher — do not mint with the old one." }, 409);
      let receipt;
      try { receipt = await rpcCall("eth_getTransactionReceipt", [txHash]); }
      catch (e) { return json({ error: "Could not reach the LiteForge RPC. Try again." }, 502); }
      if (!receipt) return json({ error: "Transaction not mined yet. Try again shortly." }, 409);
      if (receipt.status !== "0x1") return json({ error: "Mint transaction failed on-chain." }, 400);
      if ((receipt.to || "").toLowerCase() !== voucherContract.toLowerCase())
        return json({ error: "Transaction was not sent to the NFT contract for this card." }, 400);
      let tokenId = null, mintedCard = null;
      for (const log of receipt.logs || []) {
        if ((log.address || "").toLowerCase() !== voucherContract.toLowerCase()) continue;
        if (!log.topics) continue;
        if (log.topics[0] === TRANSFER_TOPIC) {
          const from = topicAddress(log.topics[1]);
          const to = topicAddress(log.topics[2]);
          if (from === "0x0000000000000000000000000000000000000000" &&
              to === voucher.wallet.toLowerCase())
            tokenId = Number(BigInt(log.topics[3]));
        } else if (log.topics[0] === MINTED_TOPIC &&
                   topicAddress(log.topics[1]) === voucher.wallet.toLowerCase()) {
          mintedCard = decodeAbiString(log.data);
          if (tokenId === null) tokenId = Number(BigInt(log.topics[2]));
        }
      }
      if (tokenId === null || mintedCard !== voucher.card_id) {
        await recordFail(db, rateKey);
        return json({ error: "No NFT mint of this card to your linked wallet in that transaction." }, 400);
      }
      const clash = await db.prepare(
        `SELECT id FROM mint_vouchers WHERE token_id = ? AND status = 'confirmed' AND id != ?
         AND COALESCE(contract_address, ?) = ?`)
        .bind(tokenId, voucherId, CONTRACT_ADDRESS, voucherContract).first();
      if (clash) return json({ error: "That token is already recorded." }, 409);
      await db.prepare(`UPDATE mint_vouchers SET status = 'confirmed', tx_hash = ?,
        token_id = ?, confirmed_at = ? WHERE id = ? AND status = 'pending'`)
        .bind(txHash, tokenId, Date.now(), voucherId).run();
      await db.prepare("UPDATE mint_vouchers SET contract_address = ? WHERE id = ?")
        .bind(voucherContract, voucherId).run();
      await ledger(db, user.id, "mint_confirmed",
        { cardId: voucher.card_id, tokenId, txHash, voucherId, contract: voucherContract });
      await completeFusionOrder(db, user, { ...voucher, token_id: tokenId });
      // First on-chain NFT: one-time holder AEGIS grant from the finite
      // treasury pool (fixed 10B supply, never newly minted).
      await ensureEconomy(db, user);
      const grant = await db.prepare(`INSERT OR IGNORE INTO claims
        (user_id, claim_key, created_at) VALUES (?, 'holder_aegis', ?)`)
        .bind(user.id, Date.now()).run();
      if (grant.meta && grant.meta.changes === 1) {
        if (await aegisIssue(db, HOLDER_AEGIS_GRANT_TENTHS)) {
          await adjustBalance(db, user.id, "token_tenths", HOLDER_AEGIS_GRANT_TENTHS);
          await ledger(db, user.id, "holder_aegis_grant",
            { token: HOLDER_AEGIS_GRANT_TENTHS / 10, source: "treasury_pool" });
        }
      }
      return json({ ok: true, tokenId, txHash, cardId: voucher.card_id,
        contractAddress: voucherContract, state: await syncMirror(db, user),
        explorerUrl: EXPLORER_URL + "/tx/" + txHash });
    }



    /* ---------- BURN NFT -> 10,000 AEGIS (owner decision) ----------
       Dragon NFT: owner calls burn(tokenId) on LFDRAGON.
       v1 NFT (no burn fn): owner transferFrom to the dead address.
       Payout is the in-game AEGIS ledger balance from the ecosystem
       pool (testnet); on-chain AEGIS withdrawal is a later stage and
       is never promised here. One claim per (contract, tokenId)
       forever; every fact is verified on-chain, fail closed. */
    if (route === "nft-burn/claim" && method === "POST") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Login to your game account first." }, 401);
      const rateKey = `nftburn|${ip}|${user.id}`;
      if (await rateLimited(db, rateKey))
        return json({ error: "Too many failed verifications. Try again in a few minutes." }, 429);
      const body = await request.json().catch(() => ({}));
      const contract = canonicalNftContract(body.contractAddress);
      const tokenId = Number(body.tokenId);
      const txHash = String(body.txHash || "").toLowerCase();
      if (!contract) return json({ error: "Unknown NFT contract." }, 400);
      if (!Number.isInteger(tokenId) || tokenId <= 0)
        return json({ error: "Invalid token id." }, 400);
      if (!/^0x[0-9a-f]{64}$/.test(txHash))
        return json({ error: "Invalid transaction hash." }, 400);
      const wallet = await linkedWallet(db, user.id);
      if (!wallet) return json({ error: "Connect and link your wallet first." }, 400);
      const walletAddr = wallet.address.toLowerCase();
      const isDragon = contract === DRAGON_CONTRACT_ADDRESS || contract === MECHA_CONTRACT_ADDRESS || contract === FUSION_CONTRACT_ADDRESS; // burn() contracts
      const burnTenths = contract === FUSION_CONTRACT_ADDRESS ? FUSION_BURN_AEGIS_TENTHS : NFT_BURN_AEGIS_TENTHS;

      const existing = await db.prepare(
        "SELECT * FROM nft_burn_claims_v2 WHERE contract_address = ? AND token_id = ?")
        .bind(contract, tokenId).first();
      if (existing && existing.amount_tenths === 0)
        return json({ error: "That NFT was burned as a Fusion material. It pays no AEGIS." }, 409);
      const reserved = await db.prepare(
        `SELECT r.order_id FROM fusion_material_reservations r
         JOIN fusion_combine_orders o ON o.id = r.order_id
         WHERE r.contract_address = ? AND r.token_id = ?
           AND o.status IN ('awaiting_burns','voucher_issued')`)
        .bind(contract, tokenId).first().catch(() => null);
      if (reserved)
        return json({ error: "That NFT is reserved by a Fusion order. Finish or cancel that order first." }, 409);
      if (existing && existing.status === "credited") {
        if (existing.user_id === user.id && existing.tx_hash === txHash)
          return json({ ok: true, already: true, aegis: (existing.amount_tenths || burnTenths) / 10,
                        contractAddress: contract, tokenId,
                        state: await syncMirror(db, user) });
        return json({ error: "That NFT burn was already claimed." }, 409);
      }
      if (existing && (existing.user_id !== user.id || existing.tx_hash !== txHash))
        return json({ error: "That NFT burn claim is already in progress for another claim." }, 409);
      const txUsed = await db.prepare(
        "SELECT contract_address, token_id FROM nft_burn_claims_v2 WHERE tx_hash = ?")
        .bind(txHash).first();
      if (txUsed && !(txUsed.contract_address === contract && txUsed.token_id === tokenId))
        return json({ error: "That transaction was already used for another burn claim." }, 409);

      // The NFT must be this account's confirmed mint record.
      const record = await db.prepare(
        `SELECT card_id, wallet FROM mint_vouchers
         WHERE user_id = ? AND status = 'confirmed' AND token_id = ?
           AND COALESCE(contract_address, ?) = ?`)
        .bind(user.id, tokenId, CONTRACT_ADDRESS, contract).first();
      if (!record)
        return json({ error: "That NFT is not in this account's collection." }, 404);
      if (record.wallet.toLowerCase() !== walletAddr)
        return json({ error: "That NFT was minted to a different wallet than the one linked now." }, 409);
      // A listed NFT sits in marketplace escrow: it cannot be burned
      // until the listing is cancelled and the NFT is back.
      const listedNow = await activeNftListing(db, contract, tokenId).catch(() => null);
      if (listedNow)
        return json({ error: "That NFT is listed in the marketplace. Cancel the listing first, then burn it." }, 409);

      // Fail closed: chain, tx and receipt all come from the RPC.
      let chainIdHex, tx, receipt;
      try {
        chainIdHex = await rpcCall("eth_chainId", []);
        tx = await rpcCall("eth_getTransactionByHash", [txHash]);
        receipt = await rpcCall("eth_getTransactionReceipt", [txHash]);
      } catch (e) {
        return json({ error: "Could not reach the LiteForge RPC. Your burn is safe — tap Verify again, do not burn again." }, 502);
      }
      if (parseInt(chainIdHex, 16) !== CHAIN_ID)
        return json({ error: "RPC is on the wrong chain. Try again shortly." }, 502);
      if (!tx || !receipt)
        return json({ error: "Burn transaction not mined yet. Wait a few seconds and tap Verify again — do not burn again." }, 409);
      const reject = async (msg) => { await recordFail(db, rateKey); return json({ error: msg }, 400); };
      if (receipt.status !== "0x1") return reject("Burn transaction failed on-chain. No AEGIS was paid.");
      if ((tx.from || "").toLowerCase() !== walletAddr)
        return reject("Burn must be sent from your linked wallet " + wallet.address + ".");
      if ((tx.to || "").toLowerCase() !== contract.toLowerCase())
        return reject("Burn transaction was not sent to the NFT contract for this token.");
      if (BigInt(tx.value || "0x0") !== 0n)
        return reject("Burn transaction must carry 0 zkLTC value.");
      const input = String(tx.input || "0x").toLowerCase();
      const tokenWord = tokenId.toString(16).padStart(64, "0");
      let transferOk = false, burnedCard = null;
      for (const log of receipt.logs || []) {
        if ((log.address || "").toLowerCase() !== contract.toLowerCase()) continue;
        if (!log.topics || log.topics.length < 3) continue;
        if (log.topics[0] === TRANSFER_TOPIC) {
          const from = topicAddress(log.topics[1]);
          const to = topicAddress(log.topics[2]);
          const wantTo = isDragon
            ? "0x0000000000000000000000000000000000000000"
            : BURN_DEAD_ADDRESS.toLowerCase();
          if (from === walletAddr && to === wantTo && log.topics[3] &&
              Number(BigInt(log.topics[3])) === tokenId) transferOk = true;
        } else if (log.topics[0] === BURNED_TOPIC && isDragon) {
          if (topicAddress(log.topics[1]) === walletAddr &&
              Number(BigInt(log.topics[2])) === tokenId)
            burnedCard = decodeAbiString(log.data);
        }
      }
      if (isDragon) {
        if (!input.startsWith(BURN_SELECTOR) || !input.includes(tokenWord))
          return reject("Transaction is not a burn(tokenId) call for this token.");
        if (!transferOk || burnedCard !== record.card_id)
          return reject("No matching burn of this NFT by your wallet in that transaction.");
      } else {
        const fromWord = walletAddr.replace("0x", "").padStart(64, "0");
        const deadWord = BURN_DEAD_ADDRESS.toLowerCase().replace("0x", "").padStart(64, "0");
        if (!input.startsWith(TRANSFER_FROM_SELECTOR) ||
            !input.includes(fromWord) || !input.includes(deadWord) ||
            !input.includes(tokenWord))
          return reject("Transaction is not a transfer of this NFT to the dead address.");
        if (!transferOk)
          return reject("No transfer of this NFT from your wallet to the dead address in that transaction.");
        // v1 token still exists at the dead address: card + owner must match.
        try {
          const cardOut = await rpcCall("eth_call",
            [{ to: contract, data: "0xc22b8d82" + tokenWord }, "latest"]); // cardOf
          const ownerOut = await rpcCall("eth_call",
            [{ to: contract, data: "0x6352211e" + tokenWord }, "latest"]); // ownerOf
          if (decodeAbiString(cardOut) !== record.card_id)
            return reject("On-chain card does not match this account's NFT record.");
          if (topicAddress(ownerOut) !== BURN_DEAD_ADDRESS.toLowerCase())
            return reject("That NFT is not held by the dead address.");
        } catch (e) {
          return json({ error: "Could not verify the burned NFT on-chain. Tap Verify again — do not burn again." }, 502);
        }
      }

      // Claim row first (unique per contract+token forever), then the
      // one-time credit guard, so retries can never double-pay.
      if (!existing) {
        try {
          await db.prepare(`INSERT INTO nft_burn_claims_v2
            (contract_address, token_id, user_id, wallet, card_id, tx_hash,
             amount_tenths, status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`)
            .bind(contract, tokenId, user.id, walletAddr, record.card_id, txHash,
              burnTenths, Date.now()).run();
        } catch (e) {
          return json({ error: "That NFT burn was already claimed." }, 409);
        }
      }
      await ensureEconomy(db, user);
      const guard = await db.prepare(`INSERT OR IGNORE INTO claims
        (user_id, claim_key, created_at) VALUES (?, ?, ?)`)
        .bind(user.id, `nft_burn_credit_${contract.toLowerCase()}_${tokenId}`, Date.now()).run();
      if (guard.meta && guard.meta.changes === 1) {
        if (!(await aegisIssue(db, burnTenths, "ecosystem"))) {
          await db.prepare("DELETE FROM claims WHERE user_id = ? AND claim_key = ?")
            .bind(user.id, `nft_burn_credit_${contract.toLowerCase()}_${tokenId}`).run();
          return json({ error: "Ecosystem pool cannot pay this burn right now. Your burn is recorded — tap Verify again shortly." }, 503);
        }
        await adjustBalance(db, user.id, "token_tenths", burnTenths);
        await ledger(db, user.id, "nft_burn_claim",
          { contract, tokenId, cardId: record.card_id, txHash,
            aegis: burnTenths / 10, pool: "ecosystem",
            payout: "in-game ledger" });
      }
      await db.prepare(`UPDATE nft_burn_claims_v2
        SET status = 'credited', claimed_at = ?
        WHERE contract_address = ? AND token_id = ?`)
        .bind(Date.now(), contract, tokenId).run();
      await clearFails(db, rateKey);
      return json({ ok: true, aegis: burnTenths / 10,
        contractAddress: contract, tokenId, cardId: record.card_id, txHash,
        state: await syncMirror(db, user),
        explorerUrl: EXPLORER_URL + "/tx/" + txHash });
    }

    /* ---------- PAID NFT GACHA (real zkLTC, verified on-chain) ---------- */
    if (route === "nft-gacha/order" && method === "POST") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Login to your game account first." }, 401);
      const body = await request.json().catch(() => ({}));
      const kind = String(body.kind || "");
      const series = String(body.series || "");
      const cardId = body.cardId ? String(body.cardId) : null;
      if (!Object.hasOwn(NFT_GACHA, kind)) return json({ error: "Invalid gacha kind." }, 400);
      if (!Object.hasOwn(NFT_GACHA_SERIES, series)) return json({ error: "Invalid series." }, 400);
      if (kind === "direct" && !NFT_GACHA_SERIES[series].includes(cardId))
        return json({ error: "Pick one of the 3 UR NFT of that series." }, 400);
      const wallet = await linkedWallet(db, user.id);
      if (!wallet) return json({ error: "Connect and link your wallet first." }, 400);
      if (!CONTRACT_ADDRESS) return json({ error: "NFT contract is not deployed yet." }, 503);
      const signerRow = await db.prepare("SELECT value FROM secrets WHERE key = 'voucher_signer_key'")
        .first();
      if (!signerRow) return json({ error: "Mint signer is not configured yet." }, 503);
      // Price changed since an old unpaid order? Expire it honestly —
      // it can never be paid at the old price; a fresh order is issued.
      await db.prepare(`UPDATE nft_gacha_orders SET status = 'expired'
        WHERE user_id = ? AND status = 'awaiting_payment' AND NOT (
          (kind = 'box' AND price_wei = ?) OR
          (kind = 'single' AND price_wei = ?) OR
          (kind = 'direct' AND price_wei = ?))`)
        .bind(user.id, NFT_GACHA.box.priceWei, NFT_GACHA.single.priceWei,
          NFT_GACHA.direct.priceWei).run();
      // Reuse an identical still-open order instead of spamming new ones.
      const open = await db.prepare(`SELECT * FROM nft_gacha_orders
        WHERE user_id = ? AND kind = ? AND series = ? AND IFNULL(card_id,'') = IFNULL(?,'')
          AND status = 'awaiting_payment' AND expires_at > ? AND price_wei = ?
        ORDER BY created_at DESC LIMIT 1`)
        .bind(user.id, kind, series, cardId, Date.now(), NFT_GACHA[kind].priceWei).first();
      if (open) return json({ order: gachaOrderPublic(open), reused: true,
        pay: { to: open.treasury, valueWei: open.price_wei,
               valueHex: "0x" + BigInt(open.price_wei).toString(16), chainId: CHAIN_ID } });
      const id = "g" + randomHex(12);
      const now = Date.now();
      await db.prepare(`INSERT INTO nft_gacha_orders
        (id, user_id, wallet, kind, series, card_id, price_wei, treasury,
         status, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_payment', ?, ?)`)
        .bind(id, user.id, wallet.address, kind, series, kind === "direct" ? cardId : null,
          NFT_GACHA[kind].priceWei, TREASURY_ADDRESS.toLowerCase(), now,
          now + NFT_GACHA_ORDER_TTL_MS).run();
      await ledger(db, user.id, "nft_gacha_order",
        { orderId: id, kind, series, cardId, priceWei: NFT_GACHA[kind].priceWei,
          treasury: TREASURY_ADDRESS, wallet: wallet.address });
      const order = await db.prepare("SELECT * FROM nft_gacha_orders WHERE id = ?").bind(id).first();
      return json({ order: gachaOrderPublic(order),
        pay: { to: TREASURY_ADDRESS, valueWei: NFT_GACHA[kind].priceWei,
               valueHex: "0x" + BigInt(NFT_GACHA[kind].priceWei).toString(16),
               chainId: CHAIN_ID } }, 201);
    }

    if (route === "nft-gacha/verify" && method === "POST") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Login to your game account first." }, 401);
      const rateKey = `gacha|${ip}|${user.id}`;
      if (await rateLimited(db, rateKey))
        return json({ error: "Too many failed verifications. Try again in a few minutes." }, 429);
      const body = await request.json().catch(() => ({}));
      const orderId = String(body.orderId || "");
      const txHash = String(body.txHash || "").toLowerCase();
      let order = await db.prepare(
        "SELECT * FROM nft_gacha_orders WHERE id = ? AND user_id = ?")
        .bind(orderId, user.id).first();
      if (!order) return json({ error: "Order not found for this account." }, 404);
      if (order.status === "fulfilled" || order.status === "paid" || order.status === "fulfilling") {
        const done = await fulfillGachaOrder(db, user, order);
        if (done.error) return json({ error: done.error }, done.status || 409);
        return json({ ok: true, already: !!done.already, order: done.order,
                      voucher: done.voucher, state: await syncMirror(db, user) });
      }
      if (String(order.price_wei) !== NFT_GACHA[order.kind].priceWei) {
        await db.prepare(`UPDATE nft_gacha_orders SET status = 'expired'
          WHERE id = ? AND status = 'awaiting_payment'`).bind(order.id).run();
        return json({ error: "NFT Gacha prices changed — this unpaid order at " +
          gachaPriceText(order.price_wei) + " zkLTC expired and cannot be paid. " +
          "Create a new order at " + NFT_GACHA[order.kind].price +
          " zkLTC. Do not pay the old amount." }, 409);
      }
      if (!/^0x[0-9a-f]{64}$/.test(txHash))
        return json({ error: "Invalid payment transaction hash." }, 400);
      const used = await db.prepare(
        "SELECT id FROM nft_gacha_orders WHERE pay_tx_hash = ?").bind(txHash).first();
      if (used) return json({ error: "That payment transaction was already used for another order." }, 409);
      // Fail closed: every fact below comes from the chain, never the client.
      let tx, receipt, block, chainIdHex;
      try {
        chainIdHex = await rpcCall("eth_chainId", []);
        tx = await rpcCall("eth_getTransactionByHash", [txHash]);
        receipt = await rpcCall("eth_getTransactionReceipt", [txHash]);
        if (receipt && receipt.blockNumber)
          block = await rpcCall("eth_getBlockByNumber", [receipt.blockNumber, false]);
      } catch (e) {
        return json({ error: "Could not reach the LiteForge RPC. Your payment is safe — tap Verify again." }, 502);
      }
      if (parseInt(chainIdHex, 16) !== CHAIN_ID)
        return json({ error: "RPC is on the wrong chain. Try again shortly." }, 502);
      if (!tx || !receipt)
        return json({ error: "Payment not mined yet. Wait a few seconds and tap Verify again — do not pay again." }, 409);
      const reject = async (msg) => { await recordFail(db, rateKey); return json({ error: msg }, 400); };
      if (receipt.status !== "0x1") return reject("Payment transaction failed on-chain. No NFT was issued.");
      if ((tx.from || "").toLowerCase() !== order.wallet.toLowerCase())
        return reject("Payment must come from your linked wallet " + order.wallet + ".");
      if ((tx.to || "").toLowerCase() !== order.treasury.toLowerCase())
        return reject("Payment recipient is not the game treasury.");
      if (BigInt(tx.value || "0x0") !== BigInt(order.price_wei))
        return reject("Payment amount must be exactly " + gachaPriceText(order.price_wei) + " zkLTC for this order.");
      if (tx.input && tx.input !== "0x")
        return reject("Payment must be a plain zkLTC transfer.");
      const blockTimeMs = block && block.timestamp ? Number(BigInt(block.timestamp)) * 1000 : 0;
      if (!blockTimeMs)
        return json({ error: "Could not read the payment block time. Tap Verify again." }, 502);
      if (blockTimeMs < order.created_at - 120000)
        return reject("That payment was made before this order was created.");
      let claimed;
      try {
        claimed = await db.prepare(`UPDATE nft_gacha_orders
          SET status = 'paid', pay_tx_hash = ?, paid_at = ?
          WHERE id = ? AND status IN ('awaiting_payment','expired')`)
          .bind(txHash, Date.now(), order.id).run();
      } catch (e) {
        return json({ error: "That payment transaction was already used for another order." }, 409);
      }
      if (!claimed.meta || claimed.meta.changes !== 1) {
        order = await db.prepare("SELECT * FROM nft_gacha_orders WHERE id = ?").bind(order.id).first();
        if (!order || (order.status !== "paid" && order.status !== "fulfilling" && order.status !== "fulfilled"))
          return json({ error: "Order state changed. Tap Verify again." }, 409);
      } else {
        await clearFails(db, rateKey);
        await ledger(db, user.id, "nft_gacha_paid",
          { orderId: order.id, kind: order.kind, series: order.series,
            priceWei: order.price_wei, payTxHash: txHash, blockTimeMs });
        order = await db.prepare("SELECT * FROM nft_gacha_orders WHERE id = ?").bind(order.id).first();
      }
      const done = await fulfillGachaOrder(db, user, order);
      if (done.error) return json({ error: done.error }, done.status || 409);
      return json({ ok: true, order: done.order, voucher: done.voucher,
                    state: await syncMirror(db, user) });
    }

    if (route === "nft-gacha/orders" && method === "GET") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      const rows = await db.prepare(`SELECT * FROM nft_gacha_orders
        WHERE user_id = ? ORDER BY created_at DESC LIMIT 30`).bind(user.id).all();
      const orders = [];
      for (const o of rows.results || []) {
        const pub = gachaOrderPublic(o);
        if (o.status === "fulfilled" && o.result_card_id && o.voucher_id) {
          const v = await db.prepare(
            "SELECT status, token_id, expiry FROM mint_vouchers WHERE id = ?")
            .bind(o.voucher_id).first();
          if (v) { pub.mintStatus = v.status; pub.tokenId = v.token_id; pub.voucherExpiry = v.expiry; }
        }
        orders.push(pub);
      }
      return json({ orders });
    }

    if (route === "leaderboard" && method === "GET") {
      const rows = await db.prepare(
        `SELECT u.username AS name, e.rp, e.wins, e.losses
         FROM economy e JOIN users u ON u.id = e.user_id
         ORDER BY e.rp DESC, e.wins DESC LIMIT 25`).all();
      return json({ players: rows.results || [] });
    }

    /* ---------- LIVE PREDICTION MARKETS ---------- */
    if (route === "pred/markets" && method === "GET") {
      // Guest lock (Bos 19 Des 2026): Prediction wajib akun.
      const predUser = await currentUser(db, request);
      if (!predUser) return json({ error: "Not logged in." }, 401);
      await resolveExpiredMarkets(db);
      const markets = [];
      const specs = [
        () => ensurePriceMarket(db, "BTC", 5 * 60 * 1000, "5 min"),
        () => ensurePriceMarket(db, "ETH", 5 * 60 * 1000, "5 min"),
        () => ensurePriceMarket(db, "BTC", 60 * 60 * 1000, "1 hour"),
        () => ensurePriceMarket(db, "ETH", 60 * 60 * 1000, "1 hour"),
        () => ensureDailyStockMarket(db, "SPX"),
        () => ensureDailyStockMarket(db, "AAPL"),
        () => ensureFootballMarket(db),
      ];
      const feedErrors = [];
      const made = await Promise.allSettled(specs.map((make) => make()));
      for (const r of made) {
        if (r.status === "fulfilled") { if (r.value) markets.push(r.value); }
        else feedErrors.push(String(r.reason && r.reason.message || r.reason).slice(0, 120));
      }
      // Recently resolved markets stay visible for proof/history.
      const resolved = await db.prepare(`SELECT * FROM pred_markets
        WHERE status = 'resolved' AND kind != 'pvp_duel'
        ORDER BY resolved_at DESC LIMIT 6`).all();
      const user = predUser;
      let mineMarkets = [];
      if (user) {
        const mine = await db.prepare(
          `SELECT m.* FROM pred_positions p JOIN pred_markets m ON m.id = p.market_id
           WHERE p.user_id = ? AND m.kind != 'pvp_duel'
           ORDER BY p.created_at DESC LIMIT 20`).bind(user.id).all();
        mineMarkets = mine.results || [];
      }
      const all = [...new Map([...markets, ...(resolved.results || []), ...mineMarkets]
        .map((m) => [m.id, m])).values()];
      const myPos = {};
      if (user) {
        const rows = await db.prepare(
          "SELECT * FROM pred_positions WHERE user_id = ? ORDER BY created_at DESC LIMIT 50")
          .bind(user.id).all();
        for (const r of rows.results || []) if (!myPos[r.market_id]) myPos[r.market_id] = r;
      }
      const poolsByMarket = await marketPoolsBatch(db, all.map((m) => m.id));
      const liveByAsset = {};
      const out = [];
      for (const m of all) {
        const pool = poolsByMarket[m.id];
        let live = null;
        if (m.kind === "price" && m.status === "open") {
          if (!(m.asset in liveByAsset)) {
            try { liveByAsset[m.asset] = await livePrice(db, m.asset); }
            catch (e) { liveByAsset[m.asset] = null; }
          }
          live = liveByAsset[m.asset];
        }
        const yesPool = pool.gemsYes + pool.coinYes + pool.aegisYes * 10;
        const noPool = pool.gemsNo + pool.coinNo + pool.aegisNo * 10;
        let yesPct = yesPool + noPool > 0
          ? Math.round(yesPool / (yesPool + noPool) * 100) : 50;
        if (m.status === "resolved")
          yesPct = m.result === "yes" ? 100 : m.result === "no" ? 0 : 50;
        out.push({
          id: m.id, kind: m.kind, asset: m.asset, question: m.question,
          strike: m.strike, openPrice: m.open_price, openAt: m.open_at,
          closeAt: m.close_at, status: m.status, closePrice: m.close_price,
          source: m.source, result: m.result, resolvedAt: m.resolved_at,
          meta: JSON.parse(m.meta || "{}"),
          livePrice: live ? live.price : null,
          liveSource: live ? live.source : m.source,
          priceAt: live ? (live.marketTime || live.fetchedAt) : null, priceStale: !!(live && live.stale),
          pool, yesPct, noPct: 100 - yesPct,
          myPosition: myPos[m.id] ? {
            id: myPos[m.id].id, pick: myPos[m.id].pick, stake: myPos[m.id].stake,
            holder: !!myPos[m.id].holder, currency: myPos[m.id].currency,
            bonusMult: myPos[m.id].bonus_mult || PRED_BONUS_MULT,
            status: myPos[m.id].status, payoutGems: myPos[m.id].payout_gems,
            payoutCoin: myPos[m.id].payout_coin || 0,
            payoutToken: myPos[m.id].payout_token_tenths / 10 } : null,
        });
      }
      let holderInfo = { holder: false, fusion: false, bonusMult: PRED_BONUS_MULT, wallet: null };
      if (user) holderInfo = await isNftHolderOnChain(db, user.id);
      return json({ markets: out, feedErrors, holder: holderInfo.holder,
                    holderFusion: !!holderInfo.fusion,
                    bonusMult: holderInfo.bonusMult || PRED_BONUS_MULT,
                    wallet: holderInfo.wallet, serverTime: Date.now(),
                    stakeMin: PRED_GEMS_STAKE_MIN, stakeMax: PRED_GEMS_STAKE_MAX,
                    holderStakeMin: PRED_STAKE_MIN,
                    holderStakeMax: PRED_AEGIS_STAKE_MAX,
                    betCurrency: "gems", holderBonusCurrency: "gems",
                    feePct: PRED_FEE_PCT });
    }

    if (route === "pred/bet" && method === "POST") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      await ensureEconomy(db, user);
      const rateKey = `predlive|${ip}|${user.id}`;
      if (await rateLimited(db, rateKey))
        return json({ error: "Too many predictions. Try again in a few minutes." }, 429);
      const body = await request.json().catch(() => ({}));
      const marketId = String(body.marketId || "");
      const pick = body.pick === "no" ? "no" : body.pick === "yes" ? "yes" : null;
      const stake = clampInt(body.stake, 0, PRED_GEMS_STAKE_MAX);
      if (!marketId || !pick || stake < PRED_STAKE_MIN)
        return json({ error: "Invalid prediction stake." }, 400);
      await resolveExpiredMarkets(db);
      const market = await db.prepare("SELECT * FROM pred_markets WHERE id = ?")
        .bind(marketId).first();
      if (!market) return json({ error: "Market not found." }, 404);
      if (market.status !== "open" || Date.now() >= market.close_at)
        return json({ error: "This market is locked." }, 409);
      const existing = await db.prepare(
        "SELECT id FROM pred_positions WHERE user_id = ? AND market_id = ?")
        .bind(user.id, marketId).first();
      if (existing) return json({ error: "You already have a position on this market." }, 409);
      const holderInfo = await isNftHolderOnChain(db, user.id);
      const holder = holderInfo.holder;
      const wantCur = String(body.currency || "").toLowerCase();
      if (!holder && wantCur && wantCur !== "gems")
        return json({ error: "Free players stake Gems only." }, 400);
      if (holder && wantCur && wantCur !== "aegis")
        return json({ error: "NFT holders stake $AEGIS." }, 400);
      if (!holder && (stake < PRED_GEMS_STAKE_MIN || stake > PRED_GEMS_STAKE_MAX))
        return json({ error: `Gems stake must be ${PRED_GEMS_STAKE_MIN}-${PRED_GEMS_STAKE_MAX}.` }, 400);
      if (holder) {
        if (!(await adjustBalance(db, user.id, "token_tenths", -stake * 10)))
          return json({ error: "Not enough $AEGIS." }, 400);
        await aegisReturn(db, stake * 10, "prediction"); // escrow in pool
      } else if (!(await adjustBalance(db, user.id, "gems", -stake))) {
        return json({ error: "Not enough Gems." }, 400);
      }
      let ins;
      try {
        ins = await db.prepare(`INSERT INTO pred_positions
          (user_id, market_id, pick, stake, holder, currency, bonus_currency,
           bonus_mult, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, 'gems', ?, 'open', ?)`)
          .bind(user.id, marketId, pick, stake, holder ? 1 : 0,
            holder ? "aegis" : "gems",
            holder ? (holderInfo.bonusMult || PRED_BONUS_MULT) : PRED_BONUS_MULT,
            Date.now()).run();
      } catch (e) {
        // Refund escrow if the insert lost a race.
        if (holder) {
          if (await aegisIssue(db, stake * 10, "prediction"))
            await adjustBalance(db, user.id, "token_tenths", stake * 10);
        } else await adjustBalance(db, user.id, "gems", stake);
        return json({ error: "You already have a position on this market." }, 409);
      }
      await ledger(db, user.id, "pred_live_bet",
        { positionId: ins.meta.last_row_id, marketId, pick, stake,
          currency: holder ? "aegis" : "gems", holder,
          fusion: !!holderInfo.fusion,
          bonusMult: holder ? (holderInfo.bonusMult || PRED_BONUS_MULT) : PRED_BONUS_MULT,
          strike: market.strike, closeAt: market.close_at });
      const pool = await marketPools(db, marketId);
      const yesPool = pool.gemsYes + pool.aegisYes * 10 + pool.coinYes;
      const noPool = pool.gemsNo + pool.aegisNo * 10 + pool.coinNo;
      const yesPct = yesPool + noPool > 0 ? Math.round(yesPool / (yesPool + noPool) * 100) : 50;
      return json({ ok: true, positionId: ins.meta.last_row_id, holder,
                    fusion: !!holderInfo.fusion,
                    bonusMult: holder ? (holderInfo.bonusMult || PRED_BONUS_MULT) : PRED_BONUS_MULT,
                    currency: holder ? "aegis" : "gems", stake, pick, pool, yesPct,
                    state: await syncMirror(db, user) });
    }

    /* ---------- PLAYER-DUEL PREDICTION (real ranked PvP) ---------- */
    if (route === "pred/player-duels" && method === "GET") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      // Settle any finished human ranked duel whose market is still
      // open (e.g. finished before this feature deployed).
      const finished = await db.prepare(`SELECT m.* FROM pvp_matches m
        JOIN pred_markets pm ON pm.id = 'pvpduel-' || m.id
        WHERE m.status = 'finished' AND pm.status != 'resolved'
        ORDER BY m.finished_at DESC LIMIT 20`).all();
      for (const m of finished.results || [])
        await settlePvpDuelMarket(db, m).catch(() => {});
      const active = await db.prepare(`SELECT * FROM pvp_matches
        WHERE status = 'active' AND p1 > 0 AND p2 > 0
        ORDER BY created_at DESC LIMIT 20`).all();
      const duels = [];
      for (const m0 of active.results || []) {
        const m = await pvpApplyTimeout(db, m0);
        const pub = await pvpDuelPublic(db, m, user.id);
        if (pub) duels.push(pub);
      }
      const recentRows = await db.prepare(`SELECT m.* FROM pvp_matches m
        JOIN pred_markets pm ON pm.id = 'pvpduel-' || m.id
        WHERE m.status = 'finished' AND pm.status = 'resolved'
        ORDER BY m.finished_at DESC LIMIT 6`).all();
      const recent = [];
      for (const m of recentRows.results || []) {
        const pub = await pvpDuelPublic(db, m, user.id);
        if (pub) recent.push(pub);
      }
      const queueRow = await db.prepare(
        "SELECT COUNT(*) AS n FROM pvp_queue WHERE last_seen > ?")
        .bind(Date.now() - PVP_QUEUE_FRESH_MS).first();
      const holderInfo = await isNftHolderOnChain(db, user.id);
      return json({ ok: true, duels, recent,
        queueCount: queueRow ? queueRow.n : 0, holder: holderInfo.holder,
        holderFusion: !!holderInfo.fusion,
        bonusMult: holderInfo.bonusMult || PRED_BONUS_MULT,
        stakeMin: PRED_GEMS_STAKE_MIN, stakeMax: PRED_GEMS_STAKE_MAX,
        holderStakeMin: PRED_STAKE_MIN, holderStakeMax: PRED_AEGIS_STAKE_MAX,
        betCurrency: "gems", holderBonusCurrency: "gems",
        feePct: PRED_FEE_PCT, serverTime: Date.now() });
    }

    if (route === "pred/player-duel-bet" && method === "POST") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      await ensureEconomy(db, user);
      const rateKey = `predpvp|${ip}|${user.id}`;
      if (await rateLimited(db, rateKey))
        return json({ error: "Too many predictions. Try again in a few minutes." }, 429);
      const body = await request.json().catch(() => ({}));
      const matchId = String(body.matchId || "");
      const pickSide = body.pick === "p2" ? "p2" : body.pick === "p1" ? "p1" : null;
      const stake = clampInt(body.stake, 0, PRED_GEMS_STAKE_MAX);
      if (!matchId || !pickSide || stake < PRED_STAKE_MIN)
        return json({ error: "Invalid prediction stake." }, 400);
      let match = await db.prepare("SELECT * FROM pvp_matches WHERE id = ?")
        .bind(matchId).first();
      if (!match) return json({ error: "Duel not found." }, 404);
      match = await pvpApplyTimeout(db, match);
      const state = JSON.parse(match.state);
      if (match.p1 <= 0 || match.p2 <= 0 || (state.mode || "ranked") !== "ranked")
        return json({ error: "Only ranked duels between two real players can be predicted. Bot duels are not listed." }, 400);
      if (user.id === match.p1 || user.id === match.p2)
        return json({ error: "You cannot bet on your own duel." }, 403);
      const betting = pvpDuelBettingState(match, state);
      if (!betting.open)
        return json({ error: betting.reason === "finished"
          ? "This duel already finished."
          : "Betting is closed — this duel is already underway." }, 409);
      const market = await ensurePvpDuelMarket(db, match, state);
      const existing = await db.prepare(
        "SELECT id FROM pred_positions WHERE user_id = ? AND market_id = ?")
        .bind(user.id, market.id).first();
      if (existing)
        return json({ error: "You already have a position on this duel." }, 409);
      const holderInfo = await isNftHolderOnChain(db, user.id);
      const holder = holderInfo.holder;
      const wantCur = String(body.currency || "").toLowerCase();
      if (!holder && wantCur && wantCur !== "gems")
        return json({ error: "Free players stake Gems only." }, 400);
      if (holder && wantCur && wantCur !== "aegis")
        return json({ error: "NFT holders stake $AEGIS." }, 400);
      if (!holder && (stake < PRED_GEMS_STAKE_MIN || stake > PRED_GEMS_STAKE_MAX))
        return json({ error: `Gems stake must be ${PRED_GEMS_STAKE_MIN}-${PRED_GEMS_STAKE_MAX}.` }, 400);
      if (holder) {
        if (!(await adjustBalance(db, user.id, "token_tenths", -stake * 10)))
          return json({ error: "Not enough $AEGIS." }, 400);
        await aegisReturn(db, stake * 10, "prediction"); // escrow in pool
      } else if (!(await adjustBalance(db, user.id, "gems", -stake))) {
        return json({ error: "Not enough Gems." }, 400);
      }
      let ins;
      try {
        ins = await db.prepare(`INSERT INTO pred_positions
          (user_id, market_id, pick, stake, holder, currency, bonus_currency,
           bonus_mult, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, 'gems', ?, 'open', ?)`)
          .bind(user.id, market.id, pickSide === "p1" ? "yes" : "no",
            stake, holder ? 1 : 0, holder ? "aegis" : "gems",
            holder ? (holderInfo.bonusMult || PRED_BONUS_MULT) : PRED_BONUS_MULT,
            Date.now()).run();
      } catch (e) {
        if (holder) {
          if (await aegisIssue(db, stake * 10, "prediction"))
            await adjustBalance(db, user.id, "token_tenths", stake * 10);
        } else await adjustBalance(db, user.id, "gems", stake); // refund race
        return json({ error: "You already have a position on this duel." }, 409);
      }
      await ledger(db, user.id, "pred_pvp_bet",
        { positionId: ins.meta.last_row_id, marketId: market.id,
          matchId: match.id, pick: pickSide,
          pickName: pickSide === "p1" ? state.names[match.p1] : state.names[match.p2],
          stake, holder, fusion: !!holderInfo.fusion,
          bonusMult: holder ? (holderInfo.bonusMult || PRED_BONUS_MULT) : PRED_BONUS_MULT,
          currency: holder ? "aegis" : "gems",
          feePct: PRED_FEE_PCT });
      return json({ ok: true, positionId: ins.meta.last_row_id, holder,
        fusion: !!holderInfo.fusion,
        bonusMult: holder ? (holderInfo.bonusMult || PRED_BONUS_MULT) : PRED_BONUS_MULT,
        currency: holder ? "aegis" : "gems", stake,
        duel: await pvpDuelPublic(db, match, user.id),
        state: await syncMirror(db, user) });
    }

    if (route === "pred/positions" && method === "GET") {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      await resolveExpiredMarkets(db);
      const rows = await db.prepare(`SELECT p.*, m.question, m.asset, m.status AS market_status,
          m.result, m.close_price, m.source, m.close_at, m.resolved_at
        FROM pred_positions p JOIN pred_markets m ON m.id = p.market_id
        WHERE p.user_id = ? ORDER BY p.created_at DESC LIMIT 50`).bind(user.id).all();
      return json({ positions: (rows.results || []).map((r) => ({
        id: r.id, marketId: r.market_id, question: r.question, asset: r.asset,
        pick: r.pick, stake: r.stake, holder: !!r.holder, currency: r.currency,
        bonusMult: r.bonus_mult || PRED_BONUS_MULT,
        status: r.status, marketStatus: r.market_status, result: r.result,
        closePrice: r.close_price, source: r.source, closeAt: r.close_at,
        resolvedAt: r.resolved_at, payoutGems: r.payout_gems,
        payoutCoin: r.payout_coin || 0,
        payoutToken: r.payout_token_tenths / 10, createdAt: r.created_at })) });
    }

    /* ---------- NFT MARKETPLACE (testnet escrow, see config notes) ---------- */
    if (route.startsWith("nft-market/")) {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Login to your game account first." }, 401);
      await ensureEconomy(db, user);
      const body = method === "POST" ? await request.json().catch(() => ({})) : {};
      const rateKey = `nftmarket|${ip}|${user.id}`;
      await expireStaleNftListings(db);
      const esc = await escrowWallet(db);
      const withSeller = `SELECT l.*, u.username AS seller_name
        FROM nft_market_listings l JOIN users u ON u.id = l.seller_id`;

      if (route === "nft-market/listings" && method === "GET") {
        const rows = await db.prepare(`${withSeller}
          WHERE l.status = 'open' ORDER BY l.created_at DESC LIMIT 200`).all();
        return json({ ok: true, feePct: NFT_MARKET_FEE_PCT,
          escrow: esc ? esc.address : null, custody: "testnet escrow",
          listings: (rows.results || []).map((r) => nftMarketPublic(r, user.id)) });
      }
      if (route === "nft-market/history" && method === "GET") {
        const rows = await db.prepare(`${withSeller}
          WHERE l.seller_id = ? OR l.buyer_id = ?
          ORDER BY l.created_at DESC LIMIT 60`).bind(user.id, user.id).all();
        return json({ ok: true, feePct: NFT_MARKET_FEE_PCT,
          escrow: esc ? esc.address : null,
          history: (rows.results || []).map((r) => ({
            ...nftMarketPublic(r, user.id),
            role: r.seller_id === user.id ? "seller" : "buyer" })) });
      }

      if (route === "nft-market/list-intent" && method === "POST") {
        if (await rateLimited(db, rateKey))
          return json({ error: "Too many failed attempts. Try again in a few minutes." }, 429);
        if (!esc) return json({ error: "Marketplace escrow is not configured yet." }, 503);
        const contract = canonicalNftContract(body.contractAddress);
        const tokenId = Number(body.tokenId);
        const currency = String(body.currency || "");
        if (!contract) return json({ error: "Unknown NFT contract." }, 400);
        if (!Number.isInteger(tokenId) || tokenId <= 0)
          return json({ error: "Invalid token id." }, 400);
        if (currency !== "aegis" && currency !== "zkltc")
          return json({ error: "Pick a price currency: AEGIS or zkLTC." }, 400);
        let priceTenths = null, priceWei = null;
        if (currency === "aegis") {
          const scaled = parseScaledPrice(body.price, 1);
          if (scaled === null || scaled < BigInt(NFT_MARKET_AEGIS_MIN_TENTHS) ||
              scaled > BigInt(NFT_MARKET_AEGIS_MAX_TENTHS))
            return json({ error: "AEGIS price must be between " +
              (NFT_MARKET_AEGIS_MIN_TENTHS / 10) + " and " +
              (NFT_MARKET_AEGIS_MAX_TENTHS / 10).toLocaleString() + " AEGIS." }, 400);
          priceTenths = Number(scaled);
        } else {
          const scaled = parseScaledPrice(body.price, 18);
          if (scaled === null || scaled < NFT_MARKET_ZKLTC_MIN_WEI ||
              scaled > NFT_MARKET_ZKLTC_MAX_WEI)
            return json({ error: "zkLTC price must be between 0.001 and 10 zkLTC." }, 400);
          priceWei = scaled.toString();
        }
        const wallet = await linkedWallet(db, user.id);
        if (!wallet) return json({ error: "Connect and link your wallet first." }, 400);
        const sellerWallet = wallet.address.toLowerCase();
        if (sellerWallet === esc.address)
          return json({ error: "The escrow wallet cannot list NFTs." }, 400);
        let owner, cardId;
        try {
          owner = await nftOwnerOf(contract, tokenId);
          cardId = owner ? await nftCardOf(contract, tokenId) : null;
        } catch (e) {
          return json({ error: "Could not reach the LiteForge RPC. Try again." }, 502);
        }
        if (!owner) { await recordFail(db, rateKey);
          return json({ error: "That NFT does not exist on-chain." }, 400); }
        if (owner !== sellerWallet) { await recordFail(db, rateKey);
          return json({ error: "Only the on-chain owner can list this NFT. " +
            "ownerOf is not your linked wallet." }, 403); }
        if ((!ALL_UR_CARDS.includes(cardId) && !FUSION_CARDS.includes(cardId)) ||
            contractForCard(cardId) !== contract) {
          await recordFail(db, rateKey);
          return json({ error: "That token is not a LiteForge NFT card." }, 400);
        }
        const fusionReserved = await db.prepare(
          `SELECT r.order_id FROM fusion_material_reservations r
           JOIN fusion_combine_orders o ON o.id = r.order_id
           WHERE r.contract_address = ? AND r.token_id = ?
             AND o.status IN ('awaiting_burns','voucher_issued')`)
          .bind(contract, tokenId).first().catch(() => null);
        if (fusionReserved)
          return json({ error: "That NFT is reserved by a Fusion order. Finish or cancel that order first." }, 409);
        const burned = await db.prepare(`SELECT status FROM nft_burn_claims_v2
          WHERE contract_address = ? AND token_id = ?`).bind(contract, tokenId).first();
        if (burned) return json({ error: "That NFT was already burned." }, 409);
        if (await activeNftListing(db, contract, tokenId))
          return json({ error: "That NFT already has an active listing." }, 409);
        const id = "n" + randomHex(10), now = Date.now();
        try {
          await db.prepare(`INSERT INTO nft_market_listings
            (id, seller_id, seller_wallet, contract_address, token_id, card_id,
             currency, price_tenths, price_wei, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_escrow', ?, ?)`)
            .bind(id, user.id, sellerWallet, contract, tokenId, cardId,
              currency, priceTenths, priceWei, now, now).run();
        } catch (e) {
          return json({ error: "That NFT already has an active listing." }, 409);
        }
        await ledger(db, user.id, "nft_market_list_intent",
          { listingId: id, cardId, tokenId, contract, currency,
            price: currency === "aegis" ? priceTenths / 10 : fmtScaled(priceWei, 18),
            escrow: esc.address });
        const listing = await db.prepare(
          "SELECT * FROM nft_market_listings WHERE id = ?").bind(id).first();
        return json({ ok: true, listing: nftMarketPublic(listing, user.id),
          escrow: esc.address, feePct: NFT_MARKET_FEE_PCT,
          deposit: { to: contract, valueHex: "0x0",
            data: transferFromData(sellerWallet, esc.address, tokenId),
            from: sellerWallet, chainId: CHAIN_ID } }, 201);
      }

      if (route === "nft-market/confirm-escrow" && method === "POST") {
        const listing = await db.prepare(
          "SELECT * FROM nft_market_listings WHERE id = ? AND seller_id = ?")
          .bind(String(body.listingId || ""), user.id).first();
        if (!listing) return json({ error: "Listing not found for this account." }, 404);
        const txHash = String(body.txHash || "").toLowerCase();
        if (!/^0x[0-9a-f]{64}$/.test(txHash))
          return json({ error: "Invalid transaction hash." }, 400);
        if (listing.status === "open" && listing.escrow_tx_hash === txHash)
          return json({ ok: true, already: true,
            listing: nftMarketPublic(listing, user.id),
            state: await syncMirror(db, user) });
        if (!["awaiting_escrow", "expired"].includes(listing.status))
          return json({ error: "This listing is not awaiting an escrow deposit." }, 409);
        if (!esc) return json({ error: "Marketplace escrow is not configured yet." }, 503);
        if (listing.status === "expired" &&
            await activeNftListing(db, listing.contract_address, listing.token_id))
          return json({ error: "A newer listing is active for this NFT. Cancel to get it back from escrow." }, 409);
        const used = await db.prepare(`SELECT id FROM nft_market_listings
          WHERE escrow_tx_hash = ? OR pay_tx_hash = ?`).bind(txHash, txHash).first();
        if (used) return json({ error: "That transaction was already used." }, 409);
        let tx, receipt, block, owner;
        try {
          tx = await rpcCall("eth_getTransactionByHash", [txHash]);
          receipt = await rpcCall("eth_getTransactionReceipt", [txHash]);
          if (receipt && receipt.blockNumber)
            block = await rpcCall("eth_getBlockByNumber", [receipt.blockNumber, false]);
          owner = await nftOwnerOf(listing.contract_address, listing.token_id);
        } catch (e) {
          return json({ error: "Could not reach the LiteForge RPC. Your NFT is safe — tap Verify again, do not send it again." }, 502);
        }
        if (!tx || !receipt)
          return json({ error: "Deposit not mined yet. Wait a few seconds and tap Verify again — do not send the NFT again." }, 409);
        const reject = async (msg) => { await recordFail(db, rateKey);
          return json({ error: msg }, 400); };
        if (receipt.status !== "0x1") return reject("Escrow deposit failed on-chain. The NFT is still yours.");
        if ((tx.from || "").toLowerCase() !== listing.seller_wallet)
          return reject("Deposit must be sent from your linked wallet.");
        if ((tx.to || "").toLowerCase() !== listing.contract_address.toLowerCase())
          return reject("Deposit was not sent to the NFT contract.");
        if (BigInt(tx.value || "0x0") !== 0n)
          return reject("Deposit must carry 0 zkLTC value (gas only).");
        let transferOk = false;
        for (const log of receipt.logs || []) {
          if ((log.address || "").toLowerCase() !== listing.contract_address.toLowerCase()) continue;
          if (!log.topics || log.topics.length < 4 || log.topics[0] !== TRANSFER_TOPIC) continue;
          if (topicAddress(log.topics[1]) === listing.seller_wallet &&
              topicAddress(log.topics[2]) === esc.address &&
              Number(BigInt(log.topics[3])) === listing.token_id) transferOk = true;
        }
        if (!transferOk)
          return reject("No transfer of this NFT from your wallet to escrow in that transaction.");
        const blockTimeMs = block && block.timestamp ? Number(BigInt(block.timestamp)) * 1000 : 0;
        if (blockTimeMs && blockTimeMs < listing.created_at - 120000)
          return reject("That deposit was made before this listing was created.");
        if (owner !== esc.address)
          return reject("Escrow does not hold this NFT on-chain right now.");
        const upd = await db.prepare(`UPDATE nft_market_listings
          SET status = 'open', escrow_tx_hash = ?, error = NULL, updated_at = ?
          WHERE id = ? AND status IN ('awaiting_escrow','expired')`)
          .bind(txHash, Date.now(), listing.id).run();
        if (!upd.meta || upd.meta.changes !== 1)
          return json({ error: "Listing state changed. Refresh the marketplace." }, 409);
        await clearFails(db, rateKey);
        await ledger(db, user.id, "nft_market_listed",
          { listingId: listing.id, cardId: listing.card_id,
            tokenId: listing.token_id, contract: listing.contract_address,
            currency: listing.currency, escrowTxHash: txHash, escrow: esc.address });
        const fresh = await db.prepare(
          "SELECT * FROM nft_market_listings WHERE id = ?").bind(listing.id).first();
        return json({ ok: true, listing: nftMarketPublic(fresh, user.id),
          state: await syncMirror(db, user) });
      }

      if (route === "nft-market/cancel" && method === "POST") {
        let listing = await db.prepare(
          "SELECT * FROM nft_market_listings WHERE id = ? AND seller_id = ?")
          .bind(String(body.listingId || ""), user.id).first();
        if (!listing) return json({ error: "Listing not found for this account." }, 404);
        if (listing.status === "cancelled")
          return json({ ok: true, already: true,
            listing: nftMarketPublic(listing, user.id),
            state: await syncMirror(db, user) });
        if (["sold", "sold_pending_release"].includes(listing.status))
          return json({ error: "This NFT already sold — it cannot be cancelled." }, 409);
        if (!esc) return json({ error: "Marketplace escrow is not configured yet." }, 503);
        let owner;
        try { owner = await nftOwnerOf(listing.contract_address, listing.token_id); }
        catch (e) { return json({ error: "Could not reach the LiteForge RPC. Try again." }, 502); }
        if (owner !== esc.address) {
          // NFT never reached escrow (or already back): just close it.
          if (["awaiting_escrow", "expired"].includes(listing.status)) {
            await db.prepare(`UPDATE nft_market_listings SET status = 'cancelled',
              cancelled_at = ?, updated_at = ? WHERE id = ?`)
              .bind(Date.now(), Date.now(), listing.id).run();
            await ledger(db, user.id, "nft_market_cancel",
              { listingId: listing.id, cardId: listing.card_id,
                tokenId: listing.token_id, returned: false });
            listing = await db.prepare(
              "SELECT * FROM nft_market_listings WHERE id = ?").bind(listing.id).first();
            return json({ ok: true, listing: nftMarketPublic(listing, user.id),
              state: await syncMirror(db, user) });
          }
          return json({ error: "Escrow does not hold this NFT — listing cannot be returned. Contact support with the listing id." }, 409);
        }
        // Escrow holds it: claim the return, then send it back.
        const claim = await db.prepare(`UPDATE nft_market_listings
          SET status = 'returning', updated_at = ?
          WHERE id = ? AND status IN ('awaiting_escrow','expired','open','reserved','returning')`)
          .bind(Date.now(), listing.id).run();
        if (!claim.meta || claim.meta.changes !== 1)
          return json({ error: "Listing state changed. Refresh the marketplace." }, 409);
        listing.status = "returning";
        let step;
        try {
          step = await escrowStep(db, listing, "return_tx_hash", {
            to: listing.contract_address, valueWei: 0n, gasLimit: 200000,
            data: transferFromData(esc.address, listing.seller_wallet, listing.token_id) });
        } catch (e) {
          return json({ error: "Return could not reach the chain — tap Cancel again shortly. Your NFT stays in escrow until it is back." }, 502);
        }
        if (step.pending)
          return json({ ok: false, pending: true,
            error: "NFT return is mining — tap Cancel again in a few seconds.",
            listing: nftMarketPublic(listing, user.id) }, 202);
        if (step.failed)
          return json({ error: "NFT return failed on-chain — tap Cancel again to retry." }, 502);
        await db.prepare(`UPDATE nft_market_listings SET status = 'cancelled',
          cancelled_at = ?, error = NULL, updated_at = ? WHERE id = ?`)
          .bind(Date.now(), Date.now(), listing.id).run();
        await ledger(db, user.id, "nft_market_cancel",
          { listingId: listing.id, cardId: listing.card_id,
            tokenId: listing.token_id, returned: true,
            returnTxHash: listing.return_tx_hash });
        listing = await db.prepare(
          "SELECT * FROM nft_market_listings WHERE id = ?").bind(listing.id).first();
        return json({ ok: true, listing: nftMarketPublic(listing, user.id),
          state: await syncMirror(db, user) });
      }

      if (route === "nft-market/buy" && method === "POST") {
        let listing = await db.prepare(`${withSeller} WHERE l.id = ?`)
          .bind(String(body.listingId || "")).first();
        if (!listing) return json({ error: "That listing is gone." }, 404);
        if (listing.seller_id === user.id)
          return json({ error: "You cannot buy your own listing." }, 400);
        if (!esc) return json({ error: "Marketplace escrow is not configured yet." }, 503);
        // Retry settlement of my own paid purchase (never pays twice).
        if (listing.status === "sold_pending_release" && listing.buyer_id === user.id) {
          const done = await settleNftSale(db, listing);
          if (done.pending) return json({ ok: false, pending: true, error: done.error,
            listing: nftMarketPublic(done.listing, user.id) }, 202);
          if (done.error) return json({ error: done.error }, done.status || 409);
          return json({ ok: true, already: !!done.already,
            listing: nftMarketPublic(done.listing, user.id),
            state: await syncMirror(db, user) });
        }
        if (listing.status === "reserved" && listing.buyer_id === user.id &&
            listing.currency === "zkltc")
          return json({ ok: true, reserved: true,
            listing: nftMarketPublic(listing, user.id),
            pay: { to: esc.address, valueWei: listing.price_wei,
              valueHex: "0x" + BigInt(listing.price_wei).toString(16),
              chainId: CHAIN_ID } });
        if (listing.status !== "open")
          return json({ error: listing.status === "reserved"
            ? "Another buyer reserved this NFT — check back in a few minutes."
            : "That NFT was just sold." }, 409);
        const wallet = await linkedWallet(db, user.id);
        if (!wallet) return json({ error: "Connect and link your wallet first — the NFT is delivered there." }, 400);
        const buyerWallet = wallet.address.toLowerCase();
        if (buyerWallet === listing.seller_wallet)
          return json({ error: "You cannot buy your own listing." }, 400);
        let owner;
        try { owner = await nftOwnerOf(listing.contract_address, listing.token_id); }
        catch (e) { return json({ error: "Could not reach the LiteForge RPC. Try again." }, 502); }
        if (owner !== esc.address) {
          await db.prepare(`UPDATE nft_market_listings SET status = 'expired',
            error = 'NFT no longer in escrow', updated_at = ? WHERE id = ?`)
            .bind(Date.now(), listing.id).run();
          return json({ error: "That NFT is no longer in escrow — listing cancelled." }, 409);
        }
        if (listing.currency === "zkltc") {
          const now = Date.now();
          const upd = await db.prepare(`UPDATE nft_market_listings
            SET status = 'reserved', buyer_id = ?, buyer_wallet = ?,
              reserved_at = ?, reserve_expires_at = ?, updated_at = ?
            WHERE id = ? AND status = 'open'`)
            .bind(user.id, buyerWallet, now, now + NFT_MARKET_RESERVE_MS,
              now, listing.id).run();
          if (!upd.meta || upd.meta.changes !== 1)
            return json({ error: "Another buyer just reserved this NFT." }, 409);
          listing = await db.prepare(`${withSeller} WHERE l.id = ?`)
            .bind(listing.id).first();
          return json({ ok: true, reserved: true,
            listing: nftMarketPublic(listing, user.id),
            pay: { to: esc.address, valueWei: listing.price_wei,
              valueHex: "0x" + BigInt(listing.price_wei).toString(16),
              chainId: CHAIN_ID } });
        }
        // AEGIS ledger sale: claim first (double-buy loses), then debit.
        const econ = await ensureEconomy(db, user);
        if (econ.token_tenths < listing.price_tenths)
          return json({ error: "Not enough AEGIS — you have " +
            (econ.token_tenths / 10) + ", price is " +
            (listing.price_tenths / 10) + " AEGIS (in-game balance)." }, 400);
        const feeTenths = Math.floor(listing.price_tenths * NFT_MARKET_FEE_PCT / 100);
        const netTenths = listing.price_tenths - feeTenths;
        const claim = await db.prepare(`UPDATE nft_market_listings
          SET status = 'sold_pending_release', buyer_id = ?, buyer_wallet = ?,
            fee_tenths = ?, seller_net_tenths = ?, updated_at = ?
          WHERE id = ? AND status = 'open'`)
          .bind(user.id, buyerWallet, feeTenths, netTenths, Date.now(), listing.id).run();
        if (!claim.meta || claim.meta.changes !== 1)
          return json({ error: "That NFT was just sold." }, 409);
        if (!(await adjustBalance(db, user.id, "token_tenths", -listing.price_tenths))) {
          await db.prepare(`UPDATE nft_market_listings SET status = 'open',
            buyer_id = NULL, buyer_wallet = NULL, fee_tenths = NULL,
            seller_net_tenths = NULL, updated_at = ? WHERE id = ?`)
            .bind(Date.now(), listing.id).run();
          return json({ error: "Not enough AEGIS." }, 400);
        }
        await ledger(db, user.id, "nft_market_buy_hold",
          { listingId: listing.id, cardId: listing.card_id,
            tokenId: listing.token_id, aegis: listing.price_tenths / 10,
            fee: feeTenths / 10, sellerNet: netTenths / 10 });
        listing = await db.prepare("SELECT * FROM nft_market_listings WHERE id = ?")
          .bind(listing.id).first();
        const done = await settleNftSale(db, listing);
        if (done.pending) return json({ ok: false, pending: true, error: done.error,
          listing: nftMarketPublic(done.listing, user.id),
          state: await syncMirror(db, user) }, 202);
        if (done.error) return json({ error: done.error,
          listing: nftMarketPublic(listing, user.id),
          state: await syncMirror(db, user) }, done.status || 502);
        return json({ ok: true, listing: nftMarketPublic(done.listing, user.id),
          state: await syncMirror(db, user) });
      }

      if (route === "nft-market/buy-verify" && method === "POST") {
        let listing = await db.prepare(
          "SELECT * FROM nft_market_listings WHERE id = ?")
          .bind(String(body.listingId || "")).first();
        if (!listing) return json({ error: "That listing is gone." }, 404);
        if (listing.seller_id === user.id)
          return json({ error: "You cannot buy your own listing." }, 400);
        const txHash = String(body.txHash || "").toLowerCase();
        if (listing.status === "sold" && listing.buyer_id === user.id &&
            listing.pay_tx_hash === txHash)
          return json({ ok: true, already: true,
            listing: nftMarketPublic(listing, user.id),
            state: await syncMirror(db, user) });
        if (listing.status === "sold_pending_release" && listing.buyer_id === user.id) {
          const done = await settleNftSale(db, listing);
          if (done.pending) return json({ ok: false, pending: true, error: done.error,
            listing: nftMarketPublic(done.listing, user.id) }, 202);
          if (done.error) return json({ error: done.error }, done.status || 409);
          return json({ ok: true, listing: nftMarketPublic(done.listing, user.id),
            state: await syncMirror(db, user) });
        }
        if (listing.status !== "reserved" || listing.buyer_id !== user.id)
          return json({ error: "Reserve this NFT first, then pay the exact price." }, 409);
        if (!esc) return json({ error: "Marketplace escrow is not configured yet." }, 503);
        if (!/^0x[0-9a-f]{64}$/.test(txHash))
          return json({ error: "Invalid payment transaction hash." }, 400);
        const used = await db.prepare(`SELECT id FROM nft_market_listings
          WHERE pay_tx_hash = ? OR escrow_tx_hash = ?`).bind(txHash, txHash).first();
        const usedGacha = await db.prepare(
          "SELECT id FROM nft_gacha_orders WHERE pay_tx_hash = ?").bind(txHash).first();
        if (used || usedGacha)
          return json({ error: "That payment transaction was already used." }, 409);
        let tx, receipt, block, chainIdHex;
        try {
          chainIdHex = await rpcCall("eth_chainId", []);
          tx = await rpcCall("eth_getTransactionByHash", [txHash]);
          receipt = await rpcCall("eth_getTransactionReceipt", [txHash]);
          if (receipt && receipt.blockNumber)
            block = await rpcCall("eth_getBlockByNumber", [receipt.blockNumber, false]);
        } catch (e) {
          return json({ error: "Could not reach the LiteForge RPC. Your payment is safe — tap Verify again, do not pay again." }, 502);
        }
        if (parseInt(chainIdHex, 16) !== CHAIN_ID)
          return json({ error: "RPC is on the wrong chain. Try again shortly." }, 502);
        if (!tx || !receipt)
          return json({ error: "Payment not mined yet. Wait a few seconds and tap Verify again — do not pay again." }, 409);
        const reject = async (msg) => { await recordFail(db, rateKey);
          return json({ error: msg }, 400); };
        if (receipt.status !== "0x1") return reject("Payment failed on-chain. The NFT was not sold.");
        if ((tx.from || "").toLowerCase() !== listing.buyer_wallet)
          return reject("Payment must come from your linked wallet " + listing.buyer_wallet + ".");
        if ((tx.to || "").toLowerCase() !== esc.address)
          return reject("Payment recipient is not the marketplace escrow.");
        if (BigInt(tx.value || "0x0") !== BigInt(listing.price_wei))
          return reject("Payment must be exactly " + fmtScaled(listing.price_wei, 18) +
            " zkLTC. The NFT was not sold; your reservation is still active.");
        if (tx.input && tx.input !== "0x")
          return reject("Payment must be a plain zkLTC transfer.");
        const blockTimeMs = block && block.timestamp ? Number(BigInt(block.timestamp)) * 1000 : 0;
        if (!blockTimeMs)
          return json({ error: "Could not read the payment block time. Tap Verify again." }, 502);
        if (blockTimeMs < listing.reserved_at - 120000)
          return reject("That payment was made before this reservation.");
        const priceWei = BigInt(listing.price_wei);
        const feeWei = priceWei * BigInt(NFT_MARKET_FEE_PCT) / 100n;
        const netWei = priceWei - feeWei;
        let claim;
        try {
          claim = await db.prepare(`UPDATE nft_market_listings
            SET status = 'sold_pending_release', pay_tx_hash = ?,
              fee_wei = ?, seller_net_wei = ?, updated_at = ?
            WHERE id = ? AND status = 'reserved' AND buyer_id = ?`)
            .bind(txHash, feeWei.toString(), netWei.toString(),
              Date.now(), listing.id, user.id).run();
        } catch (e) {
          return json({ error: "That payment transaction was already used." }, 409);
        }
        if (!claim.meta || claim.meta.changes !== 1)
          return json({ error: "Reservation state changed. Refresh the marketplace." }, 409);
        await clearFails(db, rateKey);
        await ledger(db, user.id, "nft_market_paid",
          { listingId: listing.id, cardId: listing.card_id,
            tokenId: listing.token_id, price: fmtScaled(priceWei, 18) + " zkLTC",
            fee: fmtScaled(feeWei, 18), sellerNet: fmtScaled(netWei, 18),
            payTxHash: txHash, escrow: esc.address });
        listing = await db.prepare("SELECT * FROM nft_market_listings WHERE id = ?")
          .bind(listing.id).first();
        const done = await settleNftSale(db, listing);
        if (done.pending) return json({ ok: false, pending: true, error: done.error,
          listing: nftMarketPublic(done.listing, user.id),
          state: await syncMirror(db, user) }, 202);
        if (done.error) return json({ error: done.error,
          listing: nftMarketPublic(listing, user.id),
          state: await syncMirror(db, user) }, done.status || 502);
        return json({ ok: true, listing: nftMarketPublic(done.listing, user.id),
          state: await syncMirror(db, user) });
      }

      if (route === "nft-market/settle" && method === "POST") {
        const listing = await db.prepare(
          "SELECT * FROM nft_market_listings WHERE id = ?")
          .bind(String(body.listingId || "")).first();
        if (!listing) return json({ error: "That listing is gone." }, 404);
        if (listing.buyer_id !== user.id && listing.seller_id !== user.id)
          return json({ error: "Only the buyer or seller can settle this sale." }, 403);
        const done = await settleNftSale(db, listing);
        if (done.pending) return json({ ok: false, pending: true, error: done.error,
          listing: nftMarketPublic(done.listing, user.id) }, 202);
        if (done.error) return json({ error: done.error }, done.status || 409);
        return json({ ok: true, already: !!done.already,
          listing: nftMarketPublic(done.listing, user.id),
          state: await syncMirror(db, user) });
      }
      return json({ error: "Unknown NFT marketplace route." }, 404);
    }

    /* ---------- SERVER-AUTHORITATIVE ECONOMY ENDPOINTS ---------- */
    if (route.startsWith("econ/") || route.startsWith("market/")) {
      const user = await currentUser(db, request);
      if (!user) return json({ error: "Not logged in." }, 401);
      await ensureEconomy(db, user);
      const body = method === "POST" ? await request.json().catch(() => ({})) : {};
      const econRate = async (bucket, max) => {
        const key = `econ|${bucket}|${user.id}`;
        const row = await db.prepare(
          "SELECT fails, window_start FROM auth_attempts WHERE key = ?").bind(key).first();
        if (row && Date.now() - row.window_start <= RATE_WINDOW_MS && row.fails >= max)
          return true;
        await recordFail(db, key);
        return false;
      };

      if (route === "econ/playmats" && method === "GET") {
        return json({ ok: true, prices: PLAYMATS,
          playmats: await playmatState(db, user.id) });
      }
      if (route === "econ/playmat-buy" && method === "POST") {
        if (await econRate("playmat", 30))
          return json({ error: "Too many shop actions. Try again in a few minutes." }, 429);
        const mat = String(body.mat || "");
        if (!Object.hasOwn(PLAYMATS, mat)) return json({ error: "Unknown arena theme." }, 400);
        const price = PLAYMATS[mat];
        const before = await playmatState(db, user.id);
        if (before.owned.includes(mat))
          return json({ error: "You already own this arena theme." }, 409);
        if (!(await adjustBalance(db, user.id, "coin", -price)))
          return json({ error: `Not enough Coin — this theme costs ${price} Coin.` }, 400);
        try {
          await db.prepare(`INSERT INTO playmats_owned (user_id, mat_id, equipped, bought_at)
            VALUES (?, ?, 1, ?)`).bind(user.id, mat, Date.now()).run();
        } catch (e) { // lost a race: refund, never double-charge
          await adjustBalance(db, user.id, "coin", price);
          return json({ error: "You already own this arena theme." }, 409);
        }
        await db.prepare("UPDATE playmats_owned SET equipped = 0 WHERE user_id = ? AND mat_id != ?")
          .bind(user.id, mat).run();
        await ledger(db, user.id, "playmat_buy", { mat, price, currency: "coin" });
        return json({ ok: true, mat, price, state: await syncMirror(db, user) });
      }
      if (route === "econ/playmat-equip" && method === "POST") {
        if (await econRate("playmat", 30))
          return json({ error: "Too many shop actions. Try again in a few minutes." }, 429);
        const mat = body.mat === null ? null : String(body.mat || "");
        if (mat !== null && !Object.hasOwn(PLAYMATS, mat))
          return json({ error: "Unknown arena theme." }, 400);
        const st = await playmatState(db, user.id);
        if (mat !== null && !st.owned.includes(mat))
          return json({ error: "Buy this arena theme in the Shop first." }, 403);
        await db.prepare("UPDATE playmats_owned SET equipped = 0 WHERE user_id = ?")
          .bind(user.id).run();
        if (mat !== null)
          await db.prepare("UPDATE playmats_owned SET equipped = 1 WHERE user_id = ? AND mat_id = ?")
            .bind(user.id, mat).run();
        return json({ ok: true, equipped: mat, state: await syncMirror(db, user) });
      }

      if (route === "econ/pack" && method === "POST") {
        if (await econRate("pack", 60))
          return json({ error: "Too many pack openings. Try again in a few minutes." }, 429);
        const pack = String(body.pack || "");
        const n = body.n === 10 ? 10 : body.n === 1 ? 1 : 0;
        const premium = !!body.premium;
        if (!["myth", "gods", "dragon", "mecha"].includes(pack) || !n)
          return json({ error: "Invalid pack." }, 400);
        const cost = premium ? PACK_COST.premium[n] : PACK_COST.normal[n];
        const field = "coin";
        if (!(await adjustBalance(db, user.id, field, -cost)))
          return json({ error: "Not enough Coin." }, 400);
        // PITY (Coin gacha only): a box counts as 10 packs. Claim a due
        // pity atomically so two simultaneous opens cannot both take it.
        await db.prepare(`INSERT OR IGNORE INTO gacha_pity
          (user_id, counter, updated_at) VALUES (?, 0, ?)`)
          .bind(user.id, Date.now()).run();
        const pityBeforeRow = await db.prepare(
          "SELECT counter FROM gacha_pity WHERE user_id = ?").bind(user.id).first();
        const pityBefore = Math.min(PITY_LIMIT,
          Math.max(0, pityBeforeRow ? pityBeforeRow.counter : 0));
        let pityTriggered = false;
        if (pityBefore >= PITY_LIMIT) {
          const claim = await db.prepare(`UPDATE gacha_pity
            SET counter = 0, updated_at = ?
            WHERE user_id = ? AND counter >= ?`)
            .bind(Date.now(), user.id, PITY_LIMIT).run();
          pityTriggered = !!(claim.meta && claim.meta.changes === 1);
        }
        const cards = [];
        const totalCards = n === 10 ? (premium ? 30 : 15) : 3; // Bos 18 Des: normal box 15 kartu
        for (let i = 0; i < totalCards; i++) {
          const guarantee = i === totalCards - 1 &&
              (pityTriggered || (n === 10 && premium)) ? "UR"
            : n === 10 && i === totalCards - 1 ? true : false;
          cards.push(rollCardServer(pack, guarantee, cards, premium,
            !guarantee));
        }
        const gotUR = cards.some((id) => CARD_INFO[id] && CARD_INFO[id].rar === "UR");
        if (gotUR) {
          await db.prepare(`UPDATE gacha_pity SET counter = 0, updated_at = ?
            WHERE user_id = ?`).bind(Date.now(), user.id).run();
        } else {
          await db.prepare(`UPDATE gacha_pity
            SET counter = MIN(?, counter + ?), updated_at = ?
            WHERE user_id = ?`).bind(PITY_LIMIT, n, Date.now(), user.id).run();
        }
        const pityAfterRow = await db.prepare(
          "SELECT counter FROM gacha_pity WHERE user_id = ?").bind(user.id).first();
        const pityAfter = Math.min(PITY_LIMIT,
          Math.max(0, pityAfterRow ? pityAfterRow.counter : 0));
        const pity = { counter: pityAfter, limit: PITY_LIMIT,
          remaining: Math.max(0, PITY_LIMIT - pityAfter),
          due: pityAfter >= PITY_LIMIT, triggered: pityTriggered, before: pityBefore };
        const fusionCards = cards.filter((id) => FUSION_CARDS.includes(id));
        for (const cardId of cards) {
          if (FUSION_CARDS.includes(cardId))
            await adjustFusionCards(db, user.id, cardId, 1);
          else await adjustCards(db, user.id, cardId, 1);
        }
        await missionProgress(db, user.id, "pack", n);
        await ledger(db, user.id, "pack_open",
          { pack, n, premium, cost, currency: field, cards, fusionCards,
            pityBefore, pityAfter, pityTriggered });
        // history comes from the ledger via syncMirror — no manual
        // prepend (that duplicated the newest entry).
        const state = await syncMirror(db, user);
        await db.prepare("UPDATE users SET state = ? WHERE id = ?")
          .bind(JSON.stringify(state), user.id).run();
        user.state = JSON.stringify(state);
        return json({ ok: true, cards, fusionCards, cost,
          currency: field, pity, state });
      }

      if (route === "econ/burn-duplicates" && method === "POST") {
        if (await econRate("dupe-burn", 60))
          return json({ error: "Too many burns. Try again in a few minutes." }, 429);
        if (body.currency && body.currency !== "gems")
          return json({ error: "Duplicate burn pays Gems only." }, 400);
        const currency = "gems";
        const onlyCard = body.cardId ? String(body.cardId) : null;
        if (onlyCard && !Object.hasOwn(CARD_INFO, onlyCard) &&
            !FUSION_CARDS.includes(onlyCard))
          return json({ error: "Invalid card." }, 400);
        /* Batas burn duplikat 500 Gems/hari WIB (Bos 19 Des): payout
           direservasi atomik (CAS) SEBELUM kartu dibakar, jadi request
           bersamaan tidak bisa menembus cap. Burn parsial: hanya
           salinan yang muat sisa kuota hari itu yang dibakar, sisanya
           tetap di koleksi untuk besok. Urutan R -> SR -> UR supaya
           salinan UR (bahan Combine) paling akhir ikut terbakar. */
        const capKey = `dupe_burn_gems|${serverDay()}`;
        for (let attempt = 0; attempt < 3; attempt++) {
          const usedToday = await claimCounterUsed(db, user.id, capKey);
          const remaining = DUPE_BURN_DAILY_CAP - usedToday;
          if (remaining <= 0)
            return json({ error: `Daily duplicate burn cap reached (${DUPE_BURN_DAILY_CAP} Gems/day). Burn again tomorrow.`,
              dailyCap: DUPE_BURN_DAILY_CAP, burnedToday: usedToday,
              remainingToday: 0 }, 429);
          const ownedMap = await loadOwned(db, user.id);
          const fusionOwnedMap = await loadFusionOwned(db, user.id);
          const targetInfo = (id) => FUSION_CARDS.includes(id)
            ? { id, rar: "FUSION", rate: FUSION_DUPE_BURN_GEMS, keep: 1,
                have: fusionOwnedMap[id] || 0, fusion: true }
            : { id, rar: CARD_INFO[id].rar,
                rate: DUPE_BURN_RATES[CARD_INFO[id].rar],
                keep: DUPE_KEEP,
                have: ownedMap[id] || 0, fusion: false };
          const targets = (onlyCard ? [onlyCard]
              : [...Object.keys(ownedMap), ...Object.keys(fusionOwnedMap)])
            .filter((id) => CARD_INFO[id] || FUSION_CARDS.includes(id))
            .map(targetInfo)
            .filter((t) => t.have > t.keep)
            .sort((a, b) => a.rate - b.rate);
          if (!targets.length)
            return json({ error: onlyCard
              ? `No excess copies to burn — you keep your first ${targetInfo(onlyCard).keep}.`
              : `No duplicate copies above the keep limit to burn.` }, 400);
          // Rencana burn sebatas sisa kuota (salinan utuh saja).
          const plan = [];
          let planPayout = 0;
          for (const t of targets) {
            const excess = t.have - t.keep;
            const copies = Math.min(excess,
              Math.floor((remaining - planPayout) / t.rate));
            if (copies > 0) {
              plan.push({ cardId: t.id, rar: t.rar, qty: copies,
                rate: t.rate, keep: t.keep, fusion: t.fusion,
                payout: copies * t.rate });
              planPayout += copies * t.rate;
            }
          }
          if (!planPayout)
            return json({ error: `Daily duplicate burn cap almost reached — only ${remaining} Gems left today, not enough for these copies. Burn again tomorrow.`,
              dailyCap: DUPE_BURN_DAILY_CAP, burnedToday: usedToday,
              remainingToday: remaining }, 429);
          const reservedTotal = await claimCounterReserve(db, user.id,
            capKey, planPayout, DUPE_BURN_DAILY_CAP);
          if (reservedTotal < 0) continue; // kalah race: hitung ulang sisa kuota
          const details = [];
          let totalBurned = 0, payout = 0;
          for (const step of plan) {
            // Guarded: qty can never drop below the keep limit
            // (3 normal cards, 1 ordinary Fusion), even racing.
            const upd = step.fusion
              ? await db.prepare(
                  `UPDATE fusion_cards_owned
                   SET qty = qty - ?, updated_at = ?
                   WHERE user_id = ? AND card_id = ? AND qty - ? >= ?`)
                  .bind(step.qty, Date.now(), user.id, step.cardId,
                    step.qty, step.keep).run()
              : await db.prepare(
                  "UPDATE cards_owned SET qty = qty - ? WHERE user_id = ? AND card_id = ? AND qty - ? >= ?")
                  .bind(step.qty, user.id, step.cardId, step.qty,
                    step.keep).run();
            if (!upd.meta || upd.meta.changes !== 1) continue;
            details.push(step);
            totalBurned += step.qty;
            payout += step.payout;
          }
          if (payout < planPayout)
            await claimCounterRelease(db, user.id, capKey, planPayout - payout);
          if (!totalBurned)
            return json({ error: onlyCard
              ? `No excess copies to burn — you keep your first ${DUPE_KEEP}.`
              : `No duplicate copies above ${DUPE_KEEP} to burn.` }, 400);
          await adjustBalance(db, user.id, currency, payout);
          const burnedToday = reservedTotal - (planPayout - payout);
          await ledger(db, user.id, "dupe_burn",
            { currency, totalBurned, payout, keep: DUPE_KEEP, details,
              dailyCap: DUPE_BURN_DAILY_CAP, burnedToday });
          return json({ ok: true, currency, totalBurned, payout, details,
            dailyCap: DUPE_BURN_DAILY_CAP, burnedToday,
            remainingToday: DUPE_BURN_DAILY_CAP - burnedToday,
            state: await syncMirror(db, user) });
        }
        return json({ error: `Daily duplicate burn cap reached (${DUPE_BURN_DAILY_CAP} Gems/day). Burn again tomorrow.`,
          dailyCap: DUPE_BURN_DAILY_CAP, remainingToday: 0 }, 429);
      }

      if (route === "econ/exchange" && method === "POST") {
        if (await econRate("exchange", 60))
          return json({ error: "Too many exchanges. Try again in a few minutes." }, 429);
        if (body.kind === "gems") {
          const day = serverDay();
          const capKey = `exchange_gems|${day}`;
          const usedToday = await claimCounterReserve(db, user.id, capKey,
            EXCHANGE_GEMS_COST, EXCHANGE_GEMS_DAILY_CAP);
          if (usedToday < 0)
            return json({ error: `Daily exchange cap reached (${EXCHANGE_GEMS_DAILY_CAP} Gems/day).` }, 429);
          const coinAllowed = await freeCoinCapped(db, user.id, EXCHANGE_GEMS_COIN);
          if (coinAllowed < EXCHANGE_GEMS_COIN) {
            await freeCoinRelease(db, user.id, coinAllowed);
            await claimCounterRelease(db, user.id, capKey, EXCHANGE_GEMS_COST);
            return json({ error: `Daily free Coin cap reached (${FREE_COIN_DAILY_CAP} Coin/day from all free sources). Exchange again tomorrow.` }, 429);
          }
          if (!(await adjustBalance(db, user.id, "gems", -EXCHANGE_GEMS_COST))) {
            await freeCoinRelease(db, user.id, coinAllowed);
            await claimCounterRelease(db, user.id, capKey, EXCHANGE_GEMS_COST);
            return json({ error: `Need ${EXCHANGE_GEMS_COST} Gems to exchange.` }, 400);
          }
          await adjustBalance(db, user.id, "coin", EXCHANGE_GEMS_COIN);
          await ledger(db, user.id, "exchange", { from: "gems",
            amount: EXCHANGE_GEMS_COST, coin: EXCHANGE_GEMS_COIN,
            feeBurned: EXCHANGE_GEMS_COST * EXCHANGE_GEMS_FEE_PCT / 100,
            usedToday });
        } else if (body.kind === "aegis") {
          if (!(await adjustBalance(db, user.id, "token_tenths", -EXCHANGE_AEGIS_COST_TENTHS)))
            return json({ error: "Need 10 $AEGIS to exchange." }, 400);
          await aegisReturn(db, EXCHANGE_AEGIS_COST_TENTHS); // back to ecosystem pool
          await adjustBalance(db, user.id, "coin", EXCHANGE_AEGIS_COIN);
          await ledger(db, user.id, "exchange",
            { from: "aegis", amount: 10, coin: EXCHANGE_AEGIS_COIN });
        } else if (body.kind === "buy-aegis") {
          const day = serverDay();
          const capKey = `buy_aegis|${day}`;
          const usedToday = await claimCounterReserve(db, user.id, capKey,
            BUY_AEGIS_TENTHS, BUY_AEGIS_DAILY_CAP_TENTHS);
          if (usedToday < 0)
            return json({ error: `Daily AEGIS buy cap reached (${BUY_AEGIS_DAILY_CAP_TENTHS / 10} $AEGIS/day).` }, 429);
          if (!(await adjustBalance(db, user.id, "coin", -BUY_AEGIS_COIN_COST))) {
            await claimCounterRelease(db, user.id, capKey, BUY_AEGIS_TENTHS);
            return json({ error: `Need ${BUY_AEGIS_COIN_COST} Coin to buy $AEGIS.` }, 400);
          }
          if (!(await aegisIssue(db, BUY_AEGIS_TENTHS))) {
            await adjustBalance(db, user.id, "coin", BUY_AEGIS_COIN_COST);
            await claimCounterRelease(db, user.id, capKey, BUY_AEGIS_TENTHS);
            return json({ error: "AEGIS ecosystem pool cannot cover this buy." }, 409);
          }
          await adjustBalance(db, user.id, "token_tenths", BUY_AEGIS_TENTHS);
          await ledger(db, user.id, "buy_aegis",
            { coin: BUY_AEGIS_COIN_COST, aegis: BUY_AEGIS_TENTHS / 10,
              source: "ecosystem_pool",
              usedToday: usedToday / 10 });
        } else return json({ error: "Invalid exchange." }, 400);
        return json({ ok: true, state: await syncMirror(db, user) });
      }

      if (route === "econ/duel-result" && method === "POST") {
        // Duel gameplay is client-side (no PvP server yet), so the result
        // claim is bounded: fixed rewards, min interval, daily cap.
        const win = !!body.win;
        const storyIdx = Number.isInteger(body.storyIdx) ? body.storyIdx : null;
        const storyRow = await db.prepare(
          "SELECT story FROM economy WHERE user_id = ?").bind(user.id).first();
        const storyCompleteReplay = storyIdx !== null && storyIdx >= 0 &&
          storyIdx < CHAPTER_REWARDS.length &&
          Number(storyRow && storyRow.story || 0) >= CHAPTER_REWARDS.length;
        const day = serverDay();
        const lastKey = `duel_last|${day}`;
        // First-clear claim is atomic: exactly one request may advance
        // story past this chapter, so replay/double/concurrent claims
        // can never grant the chapter bonus + reward card twice.
        let isFirstClear = false;
        if (win && storyIdx !== null && storyIdx >= 0 && storyIdx < CHAPTER_REWARDS.length) {
          const adv = await db.prepare(
            "UPDATE economy SET story = story + 1, updated_at = ? WHERE user_id = ? AND story = ?")
            .bind(Date.now(), user.id, storyIdx).run();
          isFirstClear = !!(adv.meta && adv.meta.changes === 1);
        }
        /* Cooldown + cap harian atomik: klaim slot cooldown hanya bila
           slot lama sudah lewat interval (CAS), lalu reservasi counter
           cap 15 — request bersamaan tidak bisa panen Gems dobel. */
        const countKey = `duel_count|${day}`;
        let capped = false, todayCount = 0;
        if (!storyCompleteReplay) {
          const nowMs = Date.now();
          await db.prepare(`INSERT OR IGNORE INTO claims (user_id, claim_key, created_at)
            VALUES (?, ?, 0)`).bind(user.id, lastKey).run();
          const slot = await db.prepare(`UPDATE claims SET created_at = ?
            WHERE user_id = ? AND claim_key = ? AND created_at <= ?`)
            .bind(nowMs, user.id, lastKey,
              isFirstClear ? nowMs : nowMs - DUEL_REWARD_MIN_INTERVAL_MS).run();
          if (!isFirstClear && !(slot.meta && slot.meta.changes === 1))
            return json({ ok: true, cooldown: true,
              capNote: "Reward cooldown — wait a few seconds between duels.",
              reward: { gems: 0, coin: 0, rp: 0 }, storyBonus: 0, storyCard: null,
              firstClear: false, state: await syncMirror(db, user) });
          const reserved = await claimCounterReserve(db, user.id, countKey, 1,
            isFirstClear ? Number.MAX_SAFE_INTEGER : DUEL_REWARD_DAILY_CAP);
          if (reserved < 0) { capped = true; todayCount = DUEL_REWARD_DAILY_CAP; }
          else todayCount = reserved - 1;
        }
        const base = win ? DUEL_REWARD.win : DUEL_REWARD.lose;
        const reward = capped || storyCompleteReplay
          ? { gems: 0, coin: 0, rp: base.rp } : { ...base };
        reward.coin = await freeCoinCapped(db, user.id, reward.coin);
        if (reward.gems) await adjustBalance(db, user.id, "gems", reward.gems);
        if (reward.coin) await adjustBalance(db, user.id, "coin", reward.coin);
        await db.prepare(`UPDATE economy SET wins = wins + ?, losses = losses + ?,
          rp = rp + ?, updated_at = ? WHERE user_id = ?`)
          .bind(win ? 1 : 0, win ? 0 : 1, reward.rp, Date.now(), user.id).run();
        if (!storyCompleteReplay) {
          await missionProgress(db, user.id, "duel", 1);
          if (win) await missionProgress(db, user.id, "win", 1);
        }
        let storyBonus = 0, storyCard = null;
        const firstClear = isFirstClear;
        if (isFirstClear) {
          storyBonus = CHAPTER_REWARDS[storyIdx];
          await adjustBalance(db, user.id, "gems", storyBonus);
          if (CHAPTER_CARDS[storyIdx]) {
            storyCard = CHAPTER_CARDS[storyIdx];
            await adjustCards(db, user.id, storyCard, 1);
          }
        }
        await ledger(db, user.id, "duel_reward",
          { win, gems: reward.gems, coin: reward.coin, rp: reward.rp,
            storyIdx, storyBonus, storyCard, storyCompleteReplay });
        return json({ ok: true, reward, storyBonus, storyCard, firstClear,
                      capped, storyCompleteReplay,
                      cap: DUEL_REWARD_DAILY_CAP, usedToday: todayCount,
                      capNote: storyCompleteReplay
                        ? "Story complete — replay duels pay no Gems or Coin."
                        : capped ? `Daily duel reward cap reached (${todayCount}/${DUEL_REWARD_DAILY_CAP}) — no Gems/Coin for this duel. Rewards resume tomorrow 00:00 WIB.` : null,
                      state: await syncMirror(db, user) });
      }

      if (route === "econ/mission-progress" && method === "POST") {
        // Only in-duel action missions are client-reported; duel/win/pack
        // progress is generated by server endpoints above. Bounded + daily.
        const id = String(body.id || "");
        if (!["summon", "attack", "spell"].includes(id))
          return json({ error: "Invalid mission." }, 400);
        if (await econRate("mission-progress", 120))
          return json({ error: "Too many mission updates." }, 429);
        await missionProgress(db, user.id, id, clampInt(body.n, 1, 3));
        return json({ ok: true, missions: await missionsMirror(db, user.id) });
      }

      if (route === "econ/mission-claim" && method === "POST") {
        if (await econRate("mission-claim", 30))
          return json({ error: "Too many claims. Try again in a few minutes." }, 429);
        const day = serverDay();
        const claimOne = async (def) => {
          const row = await db.prepare(`SELECT prog, claimed FROM mission_progress
            WHERE user_id = ? AND day = ? AND mission_id = ?`)
            .bind(user.id, day, def.id).first();
          if (!row || row.prog < def.goal || row.claimed) return 0;
          const upd = await db.prepare(`UPDATE mission_progress SET claimed = 1
            WHERE user_id = ? AND day = ? AND mission_id = ? AND claimed = 0`)
            .bind(user.id, day, def.id).run();
          if (!upd.meta || upd.meta.changes !== 1) return 0;
          await adjustBalance(db, user.id, "gems", def.reward);
          await ledger(db, user.id, "mission_claim",
            { mission: def.id, gems: def.reward, coin: 0 });
          return def.reward;
        };
        let gems = 0, coin = 0;
        if (body.id === "bonus") {
          const rows = await db.prepare(`SELECT mission_id, claimed FROM mission_progress
            WHERE user_id = ? AND day = ?`).bind(user.id, day).all();
          const claimedIds = new Set((rows.results || [])
            .filter((r) => r.claimed).map((r) => r.mission_id));
          if (!MISSIONS_DEF.every((d) => claimedIds.has(d.id)) || claimedIds.has("__bonus"))
            return json({ error: "Daily bonus is not ready yet." }, 400);
          const bonusIns = await db.prepare(`INSERT OR IGNORE INTO mission_progress
            (user_id, day, mission_id, prog, claimed) VALUES (?, ?, '__bonus', 1, 1)`)
            .bind(user.id, day).run();
          if (!bonusIns.meta || bonusIns.meta.changes !== 1)
            return json({ error: "Daily bonus is not ready yet." }, 400);
          gems = MISSION_BONUS_GEMS;
          coin = await freeCoinCapped(db, user.id, MISSION_BONUS_COIN);
          await adjustBalance(db, user.id, "gems", gems);
          if (coin) await adjustBalance(db, user.id, "coin", coin);
          await ledger(db, user.id, "mission_bonus", { gems, coin });
        } else {
          const def = MISSIONS_DEF.find((d) => d.id === body.id);
          if (!def) return json({ error: "Invalid mission." }, 400);
          gems = await claimOne(def);
          if (!gems) return json({ error: "Mission is not ready or already claimed." }, 400);
          coin = 0;
        }
        return json({ ok: true, gems, coin, state: await syncMirror(db, user) });
      }

      if (route === "econ/pred-bet" && method === "POST") {
        if (await econRate("pred-bet", 30))
          return json({ error: "Too many predictions. Try again in a few minutes." }, 429);
        if (body.kind === "market")
          return json({ error: "Simulated markets are closed. Use the live markets." }, 410);
        const kind = body.kind === "duel" ? "duel" : null;
        const stake = clampInt(body.stake, 0, PRED_AEGIS_STAKE_MAX);
        if (!kind || stake < 10) return json({ error: "Invalid prediction stake." }, 400);
        const holderInfo = await isNftHolderOnChain(db, user.id);
        const holder = holderInfo.holder;
        const wantCur = String(body.currency || "").toLowerCase();
        if (!holder && wantCur && wantCur !== "gems")
          return json({ error: "Free players stake Gems only." }, 400);
        if (holder && wantCur && wantCur !== "aegis")
          return json({ error: "NFT holders stake $AEGIS." }, 400);
        if (!holder && (stake < PRED_GEMS_STAKE_MIN || stake > PRED_AI_GEMS_STAKE_MAX))
          return json({ error: `AI Duel Gems stake must be ${PRED_GEMS_STAKE_MIN}-${PRED_AI_GEMS_STAKE_MAX}.` }, 400);
        let eventIdx = 0, pick = "", chance = 50, mult = 1, settleAfter = 0;
        if (kind === "market") {
          eventIdx = clampInt(body.eventIdx, 0, PRED_EVENTS_DEF.length - 1);
          pick = body.dir === "down" ? "down" : "up";
          const ev = PRED_EVENTS_DEF[eventIdx];
          chance = pick === "up" ? ev.chance : 100 - ev.chance;
          const cents = Math.max(5, chance);
          // Fair odds only: the 5% prediction fee is charged once,
          // on profit at settle (Bos 18 Des), never inside the odds.
          mult = Math.max(1.05, Math.round((100 / cents) * 100) / 100);
          settleAfter = predEndsServer(ev.horizon);
        } else {
          const a = clampInt(body.a, 0, PRED_FIGHTER_ODDS.length - 1);
          const b = clampInt(body.b, 0, PRED_FIGHTER_ODDS.length - 1);
          pick = body.side === "b" ? "b" : "a";
          eventIdx = a * 10 + b;
          mult = PRED_FIGHTER_ODDS[pick === "a" ? a : b];
          chance = Math.round(100 / mult);
          settleAfter = Date.now() + 15000;
        }
        const open = await db.prepare(`SELECT id FROM pred_bets WHERE user_id = ?
          AND kind = ? AND event_idx = ? AND status = 'open'`)
          .bind(user.id, kind, eventIdx).first();
        if (open) return json({ error: "You already have an open position here." }, 409);
        // Holder profit is paid from the finite AEGIS treasury pool:
        // refuse bets the pool could not pay out.
        if (holder) {
          const profitTenths = Math.floor(Math.round(stake * (mult - 1)) * (100 - PRED_FEE_PCT) / 100) * 10;
          const pool = await db.prepare(
            "SELECT issued_tenths, cap_tenths FROM aegis_pools WHERE pool = 'prediction'").first();
          if (!pool || pool.issued_tenths + profitTenths > pool.cap_tenths)
            return json({ error: "AEGIS treasury pool cannot cover this prediction." }, 409);
          if (!(await adjustBalance(db, user.id, "token_tenths", -stake * 10)))
            return json({ error: "Not enough $AEGIS." }, 400);
          await aegisReturn(db, stake * 10, "prediction"); // stake escrowed in pool
        } else if (!(await adjustBalance(db, user.id, "gems", -stake))) {
          return json({ error: "Not enough Gems." }, 400);
        }
        // AI-duel simulation outcome is decided NOW by the server and
        // stored, so the client animation can play toward the exact
        // winner that settlement will pay (no animation/result split).
        const simWon = kind === "duel" ? (rand01() * 100 < chance) : null;
        const ins = await db.prepare(`INSERT INTO pred_bets
          (user_id, kind, event_idx, pick, stake, holder, mult, chance, status,
           settle_after, created_at, currency, bonus_currency, bonus_mult, result)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, 'gems', ?, ?)`)
          .bind(user.id, kind, eventIdx, pick, stake, holder ? 1 : 0, mult,
            chance, settleAfter, Date.now(), holder ? "aegis" : "gems",
            holder ? (holderInfo.bonusMult || PRED_BONUS_MULT) : PRED_BONUS_MULT,
            simWon === null ? null : (simWon ? "win" : "lose")).run();
        /* Race guard: concurrent bets on same event all passed the
           open-position check; earliest row wins, later rows refund. */
        const earlier = await db.prepare(`SELECT id FROM pred_bets
          WHERE user_id = ? AND kind = ? AND event_idx = ? AND status = 'open'
          AND id < ? LIMIT 1`)
          .bind(user.id, kind, eventIdx, ins.meta.last_row_id).first();
        if (earlier) {
          await db.prepare("DELETE FROM pred_bets WHERE id = ? AND status = 'open'")
            .bind(ins.meta.last_row_id).run();
          if (holder) {
            await aegisIssue(db, stake * 10, "prediction");
            await adjustBalance(db, user.id, "token_tenths", stake * 10);
          } else {
            await adjustBalance(db, user.id, "gems", stake);
          }
          return json({ error: "You already have an open position here." }, 409);
        }
        await ledger(db, user.id, "pred_bet",
          { betId: ins.meta.last_row_id, kind, eventIdx, pick, stake, holder, mult,
            fusion: !!holderInfo.fusion,
            bonusMult: holder ? (holderInfo.bonusMult || PRED_BONUS_MULT) : PRED_BONUS_MULT,
            currency: holder ? "aegis" : "gems" });
        return json({ ok: true, betId: ins.meta.last_row_id, holder,
                      fusion: !!holderInfo.fusion,
                      bonusMult: holder ? (holderInfo.bonusMult || PRED_BONUS_MULT) : PRED_BONUS_MULT,
                      stake, mult,
                      currency: holder ? "aegis" : "gems",
                      winnerSide: simWon === null ? null
                        : (simWon ? pick : (pick === "a" ? "b" : "a")),
                      settleAfter, state: await syncMirror(db, user) });
      }

      if (route === "econ/pred-settle" && method === "POST") {
        const betId = Number(body.betId);
        if (!Number.isInteger(betId) || betId <= 0)
          return json({ error: "Invalid prediction." }, 400);
        const bet = await db.prepare(
          "SELECT * FROM pred_bets WHERE id = ? AND user_id = ?")
          .bind(betId, user.id).first();
        if (!bet) return json({ error: "Prediction not found." }, 404);
        if (bet.status !== "open") {
          let payout = { gems: 0, coin: bet.payout_coin || 0, token: 0 };
          try {
            const tx = await db.prepare(
              `SELECT detail FROM transactions WHERE user_id = ?
               AND kind = 'pred_settle' ORDER BY id DESC LIMIT 20`)
              .bind(user.id).all();
            for (const r of tx.results || []) {
              const d = JSON.parse(r.detail || "{}");
              if (d.betId === betId && d.payout) { payout = d.payout; break; }
            }
          } catch (e) { /* payout display only */ }
          return json({ ok: true, already: true, result: bet.result,
                        won: bet.result === "win", payout,
                        state: await syncMirror(db, user) });
        }
        if (Date.now() < bet.settle_after)
          return json({ error: "Prediction has not ended yet.", settleAfter: bet.settle_after }, 409);
        // Outcome was decided by the server at bet time and stored in
        // bet.result (AI-duel simulation); legacy open bets without a
        // stored result roll here exactly as before.
        const won = bet.result === "win" ? true
          : bet.result === "lose" ? false
          : rand01() * 100 < bet.chance;
        const upd = await db.prepare(`UPDATE pred_bets SET status = 'settled',
          settled_at = ?, result = ? WHERE id = ? AND status = 'open'`)
          .bind(Date.now(), won ? "win" : "lose", betId).run();
        if (!upd.meta || upd.meta.changes !== 1) {
          const again = await db.prepare(
            "SELECT * FROM pred_bets WHERE id = ?").bind(betId).first();
          return json({ ok: true, already: true,
                        result: again ? again.result : null,
                        won: !!(again && again.result === "win"),
                        payout: { gems: 0, coin: (again && again.payout_coin) || 0, token: 0 },
                        state: await syncMirror(db, user) });
        }
        let payout = { gems: 0, coin: 0, token: 0 };
        if (won && bet.holder) {
          const grossProfit = Math.round(bet.stake * (bet.mult - 1));
          const profit = Math.floor(grossProfit * (100 - PRED_FEE_PCT) / 100);
          // Stake returns from escrow; net profit is issued from the
          // finite prediction pool (5% fee stays in the pool);
          // holder bonus = multiplier recorded at bet time (Fusion
          // NFT 4x, ordinary NFT 2x, old rows 2x) in the currency
          // recorded at bet time (Gems new, Coin older positions).
          if (await aegisIssue(db, (bet.stake + profit) * 10, "prediction")) {
            await adjustBalance(db, user.id, "token_tenths", (bet.stake + profit) * 10);
            payout.token = bet.stake + profit;
          } else if (await aegisIssue(db, bet.stake * 10, "prediction")) {
            await adjustBalance(db, user.id, "token_tenths", bet.stake * 10);
            payout.token = bet.stake;
          }
          const bonusMult = bet.bonus_mult === FUSION_BONUS_MULT
            ? FUSION_BONUS_MULT : PRED_BONUS_MULT;
          if ((bet.bonus_currency || "gems") === "coin") {
            payout.coin = await freeCoinCapped(db, user.id, bet.stake * bonusMult);
            if (payout.coin) await adjustBalance(db, user.id, "coin", payout.coin);
          } else {
            payout.gems = await holderBonusGemsCapped(db, user.id, bet.stake * bonusMult);
            if (payout.gems) await adjustBalance(db, user.id, "gems", payout.gems);
          }
        } else if (won) {
          const grossProfit = Math.round(bet.stake * (bet.mult - 1));
          const amount = bet.stake + Math.floor(grossProfit * (100 - PRED_FEE_PCT) / 100);
          if ((bet.currency || "gems") === "coin") {
            payout.coin = amount;
            await adjustBalance(db, user.id, "coin", payout.coin);
          } else {
            payout.gems = amount;
            await adjustBalance(db, user.id, "gems", payout.gems);
          }
        } // lost holder stake already sits in the prediction pool (escrow)
        await db.prepare("UPDATE pred_bets SET payout_coin = ? WHERE id = ?")
          .bind(payout.coin, betId).run();
        await ledger(db, user.id, "pred_settle",
          { betId, kind: bet.kind, won, stake: bet.stake, holder: !!bet.holder,
            bonusMult: bet.bonus_mult || PRED_BONUS_MULT, payout });
        const state = await syncMirror(db, user);
        state.predHist = [{ betId, kind: bet.kind === "duel" ? "⚔ AI Duel" : "◆ Event",
          pick: bet.kind === "duel"
            ? (PRED_FIGHTER_NAMES[bet.pick === "a" ? Math.floor(bet.event_idx / 10) : bet.event_idx % 10] || "AI Duel")
            : (bet.pick === "up" ? "Yes" : "No"),
          stake: bet.stake,
          unit: bet.holder ? "aegis" : (bet.currency === "coin" ? "coin" : "gems"),
          win: won, res: won ? "Prediction won" : "Prediction lost" },
          ...(state.predHist || []).filter((h) => h.betId !== betId)].slice(0, 60);
        await db.prepare("UPDATE users SET state = ? WHERE id = ?")
          .bind(JSON.stringify(state), user.id).run();
        user.state = JSON.stringify(state);
        return json({ ok: true, won, payout, state });
      }

      if (route === "econ/nft-gacha" && method === "POST") {
        // Superseded by /api/nft-gacha/order + /verify (real zkLTC
        // payment verified on-chain). This legacy route grants nothing.
        return json({ error: "Use the NFT Gacha buy buttons — payment is verified on-chain." }, 410);
      }

      /* ----- server marketplace (escrow; replaces public MQTT) ----- */
      if (route === "market/listings" && method === "GET") {
        const rows = await db.prepare(`SELECT m.id, m.card_id, m.price, m.seller_id,
          u.username AS seller, m.created_at FROM market_listings m
          JOIN users u ON u.id = m.seller_id WHERE m.status = 'open'
          ORDER BY m.created_at DESC LIMIT 200`).all();
        return json({ listings: (rows.results || []).map((r) => ({
          id: r.id, card: r.card_id, price: r.price, seller: r.seller,
          mine: r.seller_id === user.id, createdAt: r.created_at })) });
      }
      if (route === "market/history" && method === "GET") {
        const rows = await db.prepare(`SELECT m.id, m.card_id, m.price,
          m.status, m.created_at, m.sold_at, u.username AS buyer
          FROM market_listings m LEFT JOIN users u ON u.id = m.buyer_id
          WHERE m.seller_id = ? ORDER BY COALESCE(m.sold_at, m.created_at) DESC
          LIMIT 50`).bind(user.id).all();
        return json({ history: (rows.results || []).map((r) => ({
          id: r.id, card: r.card_id, price: r.price, status: r.status,
          buyer: r.buyer, createdAt: r.created_at, soldAt: r.sold_at })) });
      }
      if (route === "market/list" && method === "POST") {
        if (await econRate("market", 60))
          return json({ error: "Too many market actions." }, 429);
        const cardId = String(body.cardId || "");
        if (!Object.hasOwn(CARD_INFO, cardId)) return json({ error: "Invalid card." }, 400);
        const price = SELL_PRICE[CARD_INFO[cardId].rar];
        if (!(await adjustCards(db, user.id, cardId, -1)))
          return json({ error: "You do not own that card on the server." }, 400);
        const id = "m" + randomHex(8);
        await db.prepare(`INSERT INTO market_listings
          (id, seller_id, card_id, price, status, created_at)
          VALUES (?, ?, ?, ?, 'open', ?)`)
          .bind(id, user.id, cardId, price, Date.now()).run();
        await ledger(db, user.id, "market_list", { listingId: id, cardId, price });
        return json({ ok: true, listingId: id, price, state: await syncMirror(db, user) });
      }
      if (route === "market/buy" && method === "POST") {
        if (await econRate("market", 60))
          return json({ error: "Too many market actions." }, 429);
        const listing = await db.prepare(
          "SELECT * FROM market_listings WHERE id = ? AND status = 'open'")
          .bind(String(body.listingId || "")).first();
        if (!listing) return json({ error: "That card was just sold." }, 404);
        if (listing.seller_id === user.id)
          return json({ error: "You cannot buy your own listing." }, 400);
        if (!(await adjustBalance(db, user.id, "gems", -listing.price)))
          return json({ error: "Not enough Gems." }, 400);
        const upd = await db.prepare(`UPDATE market_listings SET status = 'sold',
          buyer_id = ?, sold_at = ? WHERE id = ? AND status = 'open'`)
          .bind(user.id, Date.now(), listing.id).run();
        if (!upd.meta || upd.meta.changes !== 1) {
          await adjustBalance(db, user.id, "gems", listing.price); // refund
          return json({ error: "That card was just sold." }, 409);
        }
        await adjustCards(db, user.id, listing.card_id, 1);
        await db.prepare(`INSERT OR IGNORE INTO economy
          (user_id, gems, coin, token_tenths, wins, losses, rp, story, snapshot_at, updated_at)
          SELECT id, 0, 0, 0, 0, 0, 0, 0, ?, ? FROM users WHERE id = ?`)
          .bind(Date.now(), Date.now(), listing.seller_id).run();
        await adjustBalance(db, listing.seller_id, "gems", listing.price);
        await ledger(db, user.id, "market_buy",
          { listingId: listing.id, cardId: listing.card_id, price: listing.price,
            sellerId: listing.seller_id });
        await ledger(db, listing.seller_id, "market_sold",
          { listingId: listing.id, cardId: listing.card_id, price: listing.price,
            buyerId: user.id });
        return json({ ok: true, card: listing.card_id, price: listing.price,
                      state: await syncMirror(db, user) });
      }
      if (route === "market/cancel" && method === "POST") {
        const upd = await db.prepare(`UPDATE market_listings SET status = 'cancelled'
          WHERE id = ? AND seller_id = ? AND status = 'open'`)
          .bind(String(body.listingId || ""), user.id).run();
        if (!upd.meta || upd.meta.changes !== 1)
          return json({ error: "Listing not found." }, 404);
        const listing = await db.prepare(
          "SELECT card_id FROM market_listings WHERE id = ?")
          .bind(String(body.listingId || "")).first();
        await adjustCards(db, user.id, listing.card_id, 1);
        await ledger(db, user.id, "market_cancel",
          { listingId: String(body.listingId || ""), cardId: listing.card_id });
        return json({ ok: true, state: await syncMirror(db, user) });
      }
      return json({ error: "Not found." }, 404);
    }

    return json({ error: "Not found." }, 404);
  } catch (e) {
    return json({ error: "Server error. Please try again." }, 500);
  }
}
