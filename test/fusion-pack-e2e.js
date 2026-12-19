/* Ordinary Fusion from Coin packs (Bos 19 Des 22:48): locked by
   default, series pool, deterministic odds boundaries, guarantee
   slot exclusion, pity intact, forged ownership rejected, Fusion
   NFT unlock, duplicate burn, PvP forged summon rejected.
     node test/fusion-pack-e2e.js */
const fs = require("fs"); const path = require("path"); const os = require("os");
const { DatabaseSync } = require("node:sqlite");
let pass = 0, fail = 0;
const ck = (n, c) => { console.log((c ? "PASS " : "FAIL ") + n); c ? pass++ : fail++; };

/* Deterministic rand01: queue of fractions consumed only while set. */
const origCrypto = globalThis.crypto;
let randQueue = null;
Object.defineProperty(globalThis, "crypto", { configurable: true, value: {
  subtle: origCrypto.subtle,
  randomUUID: () => origCrypto.randomUUID(),
  getRandomValues(arr) {
    if (!randQueue) return origCrypto.getRandomValues(arr);
    const f = randQueue.length ? randQueue.shift() : 0.99;
    if (arr instanceof Uint32Array) arr[0] = Math.floor(f * 4294967296);
    else for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(f * 256);
    return arr;
  },
} });

function makeDb() {
  const sqlite = new DatabaseSync(":memory:");
  const wrap = (sql, args) => ({
    _sql: sql, _args: args,
    bind(...a) { return wrap(sql, a); },
    async first() { return sqlite.prepare(sql).get(...args) || null; },
    async all() { return { results: sqlite.prepare(sql).all(...args) }; },
    async run() {
      const i = sqlite.prepare(sql).run(...args);
      return { meta: { last_row_id: Number(i.lastInsertRowid), changes: Number(i.changes) } };
    },
  });
  const batch = async (stmts) => {
    sqlite.exec("BEGIN");
    try {
      const out = [];
      for (const st of stmts) out.push(await st.run());
      sqlite.exec("COMMIT");
      return out;
    } catch (e) { sqlite.exec("ROLLBACK"); throw e; }
  };
  return { prepare: (sql) => wrap(sql, []), batch, _sqlite: sqlite };
}

async function main() {
  const src = fs.readFileSync(path.join(__dirname, "..", "functions", "api", "[[route]].js"), "utf8");
  const tmp = path.join(os.tmpdir(), "lf-route-fusionpack-test.mjs");
  fs.writeFileSync(tmp, src);
  const { onRequest } = await import("file://" + tmp + "?t=" + Date.now());
  const db = makeDb(); const sq = db._sqlite;

  function client() {
    let cookie = "";
    return async (route, method, body) => {
      const req = new Request("https://game.test/api/" + route, { method,
        headers: { "content-type": "application/json", cookie },
        body: body ? JSON.stringify(body) : undefined });
      const res = await onRequest({ request: req, env: { DB: db }, params: { route: route.split("?")[0].split("/") } });
      const sc = res.headers.get("set-cookie");
      if (sc) cookie = sc.split(";")[0];
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
  }
  const A = client(), B = client(), C = client();
  const regA = await A("register", "POST", { username: "fusa", password: "testpass123" });
  await B("register", "POST", { username: "fusb", password: "testpass123" });
  await C("register", "POST", { username: "fusc", password: "testpass123" });
  const aId = sq.prepare("SELECT id FROM users WHERE username='fusa'").get().id;
  const bId = sq.prepare("SELECT id FROM users WHERE username='fusb'").get().id;
  const cId = sq.prepare("SELECT id FROM users WHERE username='fusc'").get().id;
  const giveCoin = (id, n) => sq.prepare("UPDATE economy SET coin = ? WHERE user_id = ?").run(n, id);
  giveCoin(aId, 100000); giveCoin(bId, 100000); giveCoin(cId, 100000);

  /* ---- config: odds jujur + seri ---- */
  const cfg = await A("config", "GET");
  const fp = cfg.data.config ? cfg.data.config.fusionPack : cfg.data.fusionPack;
  ck("config: fusionPack ada", !!fp);
  ck("config: odds normal 0.5 premium 2 per kartu",
    fp && fp.oddsPerCard.normal === 0.5 && fp.oddsPerCard.premium === 2);
  ck("config: chance single/box normal+premium",
    fp && fp.chance.normal.single === 1.49 && fp.chance.normal.box === 6.78 &&
    fp.chance.premium.single === 5.88 && fp.chance.premium.box === 44.34);
  ck("config: seri bahan benar",
    fp && fp.series.typhon === "myth" && fp.series.allfather === "gods" &&
    fp.series.eclipsedragon === "dragon" && fp.series.omegaforge === "mecha");
  ck("config: guarantee slot dikecualikan, dupe keep1 burn200, NFT unlock",
    fp && fp.guaranteeSlotExcluded === true && fp.duplicateKeep === 1 &&
    fp.duplicateBurnGems === 200 && fp.nftUnlocks === true);
  const mig = sq.prepare("SELECT version FROM schema_migrations WHERE version=18").get();
  ck("migrasi v18 tercatat + tabel fusion_cards_owned ada", !!mig &&
    !!sq.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='fusion_cards_owned'").get());

  /* ---- akun baru terkunci, palsu ditolak ---- */
  ck("akun baru: fusionUnlocked kosong (tidak goib)",
    regA.data.state && Array.isArray(regA.data.state.fusionUnlocked) &&
    regA.data.state.fusionUnlocked.length === 0 &&
    Object.keys(regA.data.state.fusionOwned || {}).length === 0);
  let r = await A("state", "PUT", { state: {
    fusionOwned: { typhon: 9, eclipsedragon: 9 },
    fusionUnlocked: ["typhon", "allfather", "eclipsedragon", "omegaforge"],
    owned: { typhon: 3 } } });
  ck("state palsu: fusionOwned/fusionUnlocked klien diabaikan",
    r.status === 200 && r.data.economyIgnored === true &&
    Object.keys(r.data.state.fusionOwned || {}).length === 0 &&
    (r.data.state.fusionUnlocked || []).length === 0 &&
    !r.data.state.owned.typhon);

  /* ---- pack normal: batas odds 0.5% ---- */
  randQueue = [0.0049, 0.0051, 0.99, 0, 0.99, 0.99, 0];
  r = await A("econ/pack", "POST", { pack: "myth", n: 1, premium: false });
  randQueue = null;
  ck("pack myth normal: roll 0.49% = Typhon, 0.51% bukan Fusion",
    r.status === 200 && r.data.cards[0] === "typhon" &&
    r.data.fusionCards.length === 1 && r.data.fusionCards[0] === "typhon");
  ck("pack: Typhon masuk fusion_cards_owned, bukan cards_owned",
    sq.prepare("SELECT qty FROM fusion_cards_owned WHERE user_id=? AND card_id='typhon'").get(aId).qty === 1 &&
    !sq.prepare("SELECT qty FROM cards_owned WHERE user_id=? AND card_id='typhon'").get(aId));
  ck("pack: state fusionOwned/unlocked terisi dari server",
    r.data.state.fusionOwned.typhon === 1 &&
    r.data.state.fusionUnlocked.includes("typhon") &&
    !r.data.state.fusionUnlocked.includes("eclipsedragon"));
  ck("pity: Fusion tidak reset pity (counter naik 1, bukan 0)",
    r.data.pity.counter === 1 && r.data.pity.triggered === false);

  /* ---- pack premium dragon: batas 2% ---- */
  randQueue = [0.019, 0.021, 0.5, 0, 0.99, 0.99, 0];
  r = await A("econ/pack", "POST", { pack: "dragon", n: 1, premium: true });
  randQueue = null;
  ck("pack dragon premium: roll 1.9% = Eclipse, 2.1% bukan",
    r.status === 200 && r.data.cards[0] === "eclipsedragon" &&
    r.data.fusionCards.length === 1);

  /* ---- seri lain hanya Fusion serinya ---- */
  randQueue = [0, 0.99, 0.99, 0, 0.99, 0.99, 0];
  r = await B("econ/pack", "POST", { pack: "gods", n: 1, premium: false });
  randQueue = null;
  ck("pack gods: Fusion-nya Allfather saja",
    r.data.fusionCards.length === 1 && r.data.fusionCards[0] === "allfather");
  randQueue = [0, 0.99, 0.99, 0, 0.99, 0.99, 0];
  r = await B("econ/pack", "POST", { pack: "mecha", n: 1, premium: false });
  randQueue = null;
  ck("pack mecha: Fusion-nya Omega saja",
    r.data.fusionCards.length === 1 && r.data.fusionCards[0] === "omegaforge");

  /* ---- guarantee slot box tidak pernah Fusion ---- */
  randQueue = [...Array(14).fill(0), 0.99, 0];
  r = await C("econ/pack", "POST", { pack: "myth", n: 10, premium: false });
  randQueue = null;
  const lastCard = r.data.cards[r.data.cards.length - 1];
  ck("box normal: 14 slot Fusion + slot guarantee SR/UR bukan Fusion",
    r.status === 200 && r.data.cards.length === 15 &&
    r.data.fusionCards.length === 14 && lastCard !== "typhon");
  ck("box: duplikat Typhon qty 14 di server",
    sq.prepare("SELECT qty FROM fusion_cards_owned WHERE user_id=? AND card_id='typhon'").get(cId).qty === 14);

  /* ---- pity UR tetap jalan, slot pity bukan Fusion ---- */
  sq.prepare("INSERT OR IGNORE INTO gacha_pity (user_id, counter, updated_at) VALUES (?, 30, ?)")
    .run(cId, Date.now());
  sq.prepare("UPDATE gacha_pity SET counter=30 WHERE user_id=?").run(cId);
  randQueue = [0, 0, 0.99, 0];
  r = await C("econ/pack", "POST", { pack: "dragon", n: 1, premium: false });
  randQueue = null;
  ck("pity triggered: 2 slot Fusion + slot terakhir UR terjamin",
    r.status === 200 && r.data.pity.triggered === true &&
    r.data.fusionCards.length === 2 &&
    r.data.cards[2] !== "eclipsedragon");

  /* ---- burn duplikat Fusion: keep 1, 200 Gems, cap harian ---- */
  const gemsBefore = sq.prepare("SELECT gems FROM economy WHERE user_id=?").get(cId).gems;
  r = await C("econ/burn-duplicates", "POST", { cardId: "typhon" });
  const qtyAfter = sq.prepare("SELECT qty FROM fusion_cards_owned WHERE user_id=? AND card_id='typhon'").get(cId).qty;
  const gemsAfter = sq.prepare("SELECT gems FROM economy WHERE user_id=?").get(cId).gems;
  ck("burn dupe Fusion: cap 500/hari membatasi (2 salinan=400), sisa tetap",
    r.status === 200 && r.data.payout === 400 && qtyAfter === 12 &&
    gemsAfter - gemsBefore === 400);
  r = await C("econ/burn-duplicates", "POST", { cardId: "typhon" });
  ck("burn dupe Fusion kedua: sisa cap 100 < 200 ditolak, qty utuh",
    r.status === 429 &&
    sq.prepare("SELECT qty FROM fusion_cards_owned WHERE user_id=? AND card_id='typhon'").get(cId).qty === 12);

  /* ---- NFT Fusion membuka kartu biasa; listed/burned tidak ---- */
  const fusionContract = sq.prepare(
    "SELECT contract_address FROM mint_vouchers LIMIT 1").get();
  // Ambil alamat kontrak Fusion dari config server bila ada, else seed dari kode.
  const FUSION_ADDR = "0x08f4FAe3a8588801eC6517e403Ff4fe7d3645Ece";
  const cols = sq.prepare("PRAGMA table_info(mint_vouchers)").all().map((c) => c.name);
  const insVoucher = (userId, cardId, tokenId, status) => {
    const vals = { user_id: userId, card_id: cardId, token_id: tokenId,
      status, contract_address: FUSION_ADDR, wallet: "0x0000000000000000000000000000000000000001",
      created_at: Date.now(), expiry: Date.now() + 86400000, tx_hash: "0xtest" + tokenId,
      nonce: tokenId, signature: "0xsig", price_tenths: 0, kind: "fusion" };
    const use = cols.filter((c) => c in vals);
    sq.prepare(`INSERT INTO mint_vouchers (${use.join(",")}) VALUES (${use.map(() => "?").join(",")})`)
      .run(...use.map((c) => vals[c]));
  };
  insVoucher(bId, "eclipsedragon", 9001, "confirmed");
  r = await B("state", "PUT", { state: {} });
  ck("NFT Fusion Eclipse membuka Eclipse biasa (kasus Bos)",
    (r.data.state.fusionUnlocked || []).includes("eclipsedragon") &&
    !(r.data.state.fusionOwned || {}).eclipsedragon);
  // Listed: escrow-held tidak membuka untuk penjual.
  const lcols = sq.prepare("PRAGMA table_info(nft_market_listings)").all().map((c) => c.name);
  if (lcols.length) {
    const vals = { id: "test-listing-9001", seller_id: bId,
      seller_wallet: "0x0000000000000000000000000000000000000001",
      currency: "aegis", card_id: "eclipsedragon", token_id: 9001,
      contract_address: FUSION_ADDR, status: "open", price_tenths: 100,
      created_at: Date.now(), updated_at: Date.now() };
    const use = lcols.filter((c) => c in vals);
    sq.prepare(`INSERT INTO nft_market_listings (${use.join(",")}) VALUES (${use.map(() => "?").join(",")})`)
      .run(...use.map((c) => vals[c]));
    r = await B("state", "PUT", { state: {} });
    ck("NFT Fusion sedang listed: tidak membuka untuk penjual",
      !(r.data.state.fusionUnlocked || []).includes("eclipsedragon"));
    sq.prepare("DELETE FROM nft_market_listings WHERE seller_id=? AND token_id=9001").run(bId);
  }

  /* ---- PvP: extra dari kepemilikan, palsu ditolak tanpa ubah state ---- */
  const inv = await A("pvp/invite/create", "POST", {});
  const joined = await B("pvp/invite/join", "POST", { code: inv.data.code });
  ck("PvP match terbentuk", joined.status === 200 && !!joined.data.view);
  const mid = joined.data.view.matchId;
  const row = () => sq.prepare("SELECT * FROM pvp_matches WHERE id=?").get(mid);
  const state = () => JSON.parse(row().state);
  const aExtra = state().players[aId].extra.slice().sort();
  const bExtra = state().players[bId].extra.slice().sort();
  ck("PvP Extra A = Typhon+Eclipse (pack), bukan 4 gratis",
    JSON.stringify(aExtra) === JSON.stringify(["eclipsedragon", "typhon"]));
  ck("PvP Extra B = Allfather+Omega+Eclipse(NFT)",
    JSON.stringify(bExtra) === JSON.stringify(["allfather", "eclipsedragon", "omegaforge"]));
  ck("PvP view extraOwned tampil", Array.isArray(joined.data.view.me.extraOwned));

  const mon = (id) => ({ id, pos: "atk", faceup: true, atkMod: 0,
    attacked: false, posTurn: 1, effTurn: -1 });
  function seed(turnUser, mut) {
    const st = state();
    for (const id of [aId, bId]) {
      const p = st.players[id];
      p.lp = 5000; p.hand = []; p.deck = Array(20).fill("pegasus");
      p.grave = 0; p.monsters = [null, null, null]; p.st = [null, null, null];
      p.extraUsed = false; p.timeouts = 0;
    }
    st.turnCount = 5; st.turn = 3; st.phase = "main";
    st.turnUser = turnUser; st.summonUsed = false; st.firstTurn = false;
    st.field = null; st.pending = null; st.winner = null; st.rewards = null;
    st.startedAt = Date.now() - 120000; st.deadline = Date.now() + 90000;
    st.events = []; st.eventSeq = 0; st.log = "";
    if (mut) mut(st);
    sq.prepare("UPDATE pvp_matches SET state=?, turn_user=?, turn_deadline=? WHERE id=?")
      .run(JSON.stringify(st), st.turnUser, st.deadline, mid);
  }
  const act = (c, action) => c("pvp/action", "POST",
    { matchId: mid, version: row().version, action });

  // A tidak punya Allfather: bahan Zeus+Odin di field, summon palsu.
  seed(aId, (st) => {
    st.players[aId].monsters = [mon("zeus"), mon("odin"), null];
  });
  const beforeJson = row().state, beforeVer = row().version;
  r = await act(A, { type: "fusionSummon", cardId: "allfather", materials: [0, 1] });
  ck("PvP Fusion goib ditolak + petunjuk pack Pantheon",
    r.status >= 400 && /Pantheon of Gods/.test(JSON.stringify(r.data)));
  ck("PvP penolakan tanpa perubahan state/version",
    row().state === beforeJson && row().version === beforeVer);

  // A punya Typhon: Hydra + 2 Lv.4 -> summon sah.
  seed(aId, (st) => {
    st.players[aId].extra = ["typhon", "eclipsedragon"];
    st.players[aId].extraOwned = ["typhon", "eclipsedragon"];
    st.players[aId].monsters = [mon("hydra"), mon("pegasus"), mon("griffin")];
  });
  r = await act(A, { type: "fusionSummon", cardId: "typhon", materials: [0, 1, 2], zone: 2 });
  const aMons = state().players[aId].monsters.map((m) => m && m.id);
  ck("PvP Fusion dimiliki bisa di-summon, 3 bahan ke Grave",
    r.status === 200 && aMons.includes("typhon") &&
    !aMons.includes("hydra") && state().players[aId].grave === 3 &&
    !state().players[aId].extra.includes("typhon"));

  // Match lama (extraOwnershipV hilang): dipangkas ke kepemilikan nyata.
  seed(aId, (st) => {
    delete st.extraOwnershipV;
    st.players[aId].extra = ["typhon", "allfather", "eclipsedragon", "omegaforge"];
    st.players[aId].extraOwned = ["typhon", "allfather", "eclipsedragon", "omegaforge"];
    st.players[bId].extra = ["typhon", "allfather", "eclipsedragon", "omegaforge"];
    st.players[bId].extraOwned = ["typhon", "allfather", "eclipsedragon", "omegaforge"];
  });
  r = await A("pvp/state?matchId=" + mid, "GET");
  const pruned = state();
  ck("match lama: Extra dipangkas ke kepemilikan nyata sekali",
    pruned.extraOwnershipV === 1 &&
    JSON.stringify(pruned.players[aId].extra.slice().sort()) ===
      JSON.stringify(["eclipsedragon", "typhon"]) &&
    !pruned.players[bId].extra.includes("typhon"));

  console.log(`\n${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
