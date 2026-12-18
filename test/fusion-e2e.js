/* FUSION NFT ECONOMY E2E (Bos 19 Des): real API handler + in-memory D1
   + ganache 4441 with v1/dragon/mecha/fusion contracts. Handler patched
   ONLY for contract/RPC/treasury to point at the local chain.
     NODE_PATH=~/workspace/litvm-tools/node_modules node test/fusion-e2e.js
   Covers: order debit/idempotency/cancel-refund, reserved-material
   guards, v1 dead-address + dragon burn() material burns, zero-AEGIS
   material claim, one voucher + expiry reissue, Fusion mint/confirm,
   Prediction bonus 4x (Fusion) vs 2x (ordinary), marketplace sale. */
const fs = require("fs");
const path = require("path");
const os = require("os");
const { DatabaseSync } = require("node:sqlite");
const solc = require("solc");
const ganache = require("ganache");
const { ethers } = require("ethers");

let pass = 0, fail = 0;
const ck = (n, c) => { console.log((c ? "PASS " : "FAIL ") + n); c ? pass++ : fail++; };
const DEAD = "0x000000000000000000000000000000000000dEaD";

function makeDb() {
  const sqlite = new DatabaseSync(":memory:");
  const wrap = (sql, args) => ({
    bind(...a) { return wrap(sql, a); },
    async first() { return sqlite.prepare(sql).get(...args) || null; },
    async all() { return { results: sqlite.prepare(sql).all(...args) }; },
    async run() {
      const info = sqlite.prepare(sql).run(...args);
      return { meta: { last_row_id: Number(info.lastInsertRowid), changes: Number(info.changes) } };
    },
  });
  return { prepare: (sql) => wrap(sql, []), _sqlite: sqlite };
}
function compile(file, name) {
  const src = fs.readFileSync(path.join(__dirname, "..", "contracts", file), "utf8");
  const out = JSON.parse(solc.compile(JSON.stringify({
    language: "Solidity",
    sources: { [file]: { content: src } },
    settings: { evmVersion: "shanghai", optimizer: { enabled: true, runs: 200 },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
  })));
  const errs = (out.errors || []).filter(e => e.severity === "error");
  if (errs.length) throw new Error(errs.map(e => e.formattedMessage).join("\n"));
  return out.contracts[file][name];
}

async function main() {
  const server = ganache.server({ chain: { chainId: 4441 }, logging: { quiet: true } });
  await server.listen(0);
  const rpcUrl = `http://127.0.0.1:${server.address().port}`;
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const deployer = await provider.getSigner(0);
  const mkWallet = async (fund) => {
    const raw = ethers.Wallet.createRandom().connect(provider);
    const nm = new ethers.NonceManager(raw);
    nm.address = raw.address;
    nm.signMessage = (m) => raw.signMessage(m);
    await (await deployer.sendTransaction({ to: raw.address, value: ethers.parseEther(fund) })).wait();
    return nm;
  };
  const alice = await mkWallet("5");
  const bob = await mkWallet("5");
  const escrow = await mkWallet("1");
  const treasury = ethers.Wallet.createRandom().connect(provider);
  const signerWallet = ethers.Wallet.createRandom();

  async function deploy(file, name) {
    const c = compile(file, name);
    const nft = await new ethers.ContractFactory(c.abi, "0x" + c.evm.bytecode.object, deployer)
      .deploy(signerWallet.address, "https://liteforge-duel-arena.pages.dev/metadata/");
    await nft.waitForDeployment();
    return nft;
  }
  const v1 = await deploy("LiteForgeDuelNFT.sol", "LiteForgeDuelNFT");
  const dragon = await deploy("LiteForgeDragonNFT.sol", "LiteForgeDragonNFT");
  const mecha = await deploy("LiteForgeMechaNFT.sol", "LiteForgeMechaNFT");
  const fusion = await deploy("LiteForgeFusionNFT.sol", "LiteForgeFusionNFT");
  const [v1Addr, dragonAddr, mechaAddr, fusionAddr] =
    await Promise.all([v1.getAddress(), dragon.getAddress(), mecha.getAddress(), fusion.getAddress()]);

  let handlerSrc = fs.readFileSync(path.join(__dirname, "..", "functions", "api", "[[route]].js"), "utf8");
  handlerSrc = handlerSrc
    .replace(/const CONTRACT_ADDRESS = "[^"]+";/, `const CONTRACT_ADDRESS = "${v1Addr}";`)
    .replace(/const DRAGON_CONTRACT_ADDRESS = "[^"]+";/, `const DRAGON_CONTRACT_ADDRESS = "${dragonAddr}";`)
    .replace(/const MECHA_CONTRACT_ADDRESS = "[^"]+";/, `const MECHA_CONTRACT_ADDRESS = "${mechaAddr}";`)
    .replace(/const FUSION_CONTRACT_ADDRESS = "[^"]+";/, `const FUSION_CONTRACT_ADDRESS = "${fusionAddr}";`)
    .replace('const RPC_URL = "https://rpc.testnet.liteforge.zeeve.net/";', `const RPC_URL = "${rpcUrl}";`)
    .replace(/const TREASURY_ADDRESS = "[^"]+";/, `const TREASURY_ADDRESS = "${treasury.address}";`)
    .replace('return json({ error: "Server error. Please try again." }, 500);',
      'console.error("HANDLER ERROR", e && e.stack || e); return json({ error: "Server error. Please try again." }, 500);');
  const tmpFile = path.join(os.tmpdir(), "lf-route-fusion-test.mjs");
  fs.writeFileSync(tmpFile, handlerSrc);
  const { onRequest } = await import("file://" + tmpFile);

  const db = makeDb();
  const sql = db._sqlite;
  function client() {
    const jar = { cookie: "" };
    jar.call = async (route, method, body, useCookie = true) => {
      const req = new Request("https://game.test/api/" + route, {
        method,
        headers: { "content-type": "application/json",
          ...(useCookie && jar.cookie ? { cookie: jar.cookie } : {}),
          "cf-connecting-ip": "1.2.3.4" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const res = await onRequest({ request: req, env: { DB: db }, params: { route: route.split("/") } });
      const setCookie = res.headers.get("set-cookie");
      if (setCookie && setCookie.includes("lf_session=") && !setCookie.includes("Max-Age=0"))
        jar.cookie = setCookie.split(";")[0];
      return { status: res.status, data: await res.json().catch(() => ({})) };
    };
    return jar;
  }
  const A = client(), B = client();
  let r = await A.call("config", "GET", undefined, false);
  ck("config fusionCombine 1000 AEGIS 100% 4x/2x + contract",
    r.status === 200 && r.data.fusionCombine.cost === 1000 &&
    r.data.fusionCombine.currency === "aegis" &&
    r.data.fusionCombine.aegisCost === 1000 &&
    r.data.fusionCombine.odds === 100 && r.data.fusionCombine.bonusMult === 4 &&
    r.data.fusionCombine.holderBonusMult === 2 &&
    r.data.fusionContractAddress === fusionAddr &&
    r.data.fusionCombine.recipes.typhon.join() === "hydra,cerberus");

  async function setup(c, username, wallet) {
    let x = await c.call("register", "POST", { username, password: "testpass123" }, false);
    if (x.status !== 201) throw new Error("register " + username + " " + JSON.stringify(x.data));
    x = await c.call("wallet/nonce", "POST", { address: wallet.address });
    const sig = await wallet.signMessage(x.data.message);
    x = await c.call("wallet/link", "POST", { address: wallet.address, signature: sig });
    if (x.status !== 200) throw new Error("link " + username + " " + JSON.stringify(x.data));
    return sql.prepare("SELECT id FROM users WHERE username = ?").get(username).id;
  }
  const aliceId = await setup(A, "uji_fusion_alice", alice);
  sql.prepare("INSERT INTO secrets (key, value, created_at) VALUES (?, ?, ?)")
    .run("voucher_signer_key", signerWallet.privateKey, Date.now());
  sql.prepare("INSERT INTO secrets (key, value, created_at) VALUES (?, ?, ?)")
    .run("market_escrow_key", escrow.signer.privateKey, Date.now());
  const bobId = await setup(B, "uji_fusion_bob", bob);

  let nonceSeq = 5000;
  async function seedNft(userId, wallet, contract, contractAddr, cardId) {
    const nonce = BigInt(nonceSeq++);
    const expiry = Math.floor(Date.now() / 1000) + 3600;
    const digest = ethers.solidityPackedKeccak256(
      ["address", "uint256", "address", "bytes32", "uint256", "uint256"],
      [contractAddr, 4441, wallet.address, ethers.keccak256(ethers.toUtf8Bytes(cardId)), nonce, expiry]);
    const sig = await signerWallet.signMessage(ethers.getBytes(digest));
    const tx = await contract.connect(wallet).mintWithVoucher(
      wallet.address, cardId, nonce, expiry, sig, { value: 0 });
    const rc = await tx.wait();
    let tokenId = null;
    for (const log of rc.logs) {
      try { const p = contract.interface.parseLog(log);
        if (p && p.name === "Minted") tokenId = Number(p.args.tokenId); } catch (e) {}
    }
    sql.prepare(`INSERT INTO mint_vouchers
      (user_id, wallet, card_id, nonce, expiry, signature, status, tx_hash, token_id, created_at, confirmed_at, contract_address)
      VALUES (?, ?, ?, ?, ?, ?, 'confirmed', ?, ?, ?, ?, ?)`)
      .run(userId, wallet.address, cardId, nonce.toString(), expiry, sig,
        tx.hash, tokenId, Date.now(), Date.now(), contractAddr);
    return tokenId;
  }
  const hydra = await seedNft(aliceId, alice, v1, v1Addr, "hydra");
  const cerberus = await seedNft(aliceId, alice, v1, v1Addr, "cerberus");
  const aurelion = await seedNft(aliceId, alice, dragon, dragonAddr, "aurelion");
  const vexalith = await seedNft(aliceId, alice, dragon, dragonAddr, "voidragon");
  const zeus = await seedNft(aliceId, alice, v1, v1Addr, "zeus");
  const odin = await seedNft(aliceId, alice, v1, v1Addr, "odin");
  const bobZeus = await seedNft(bobId, bob, v1, v1Addr, "zeus");
  ck("seed materials minted", hydra > 0 && cerberus > 0 && aurelion > 0 && bobZeus > 0);

  await A.call("me", "GET"); await B.call("me", "GET");
  sql.prepare("UPDATE economy SET coin = 1000, token_tenths = 50000, gems = 1000 WHERE user_id IN (?, ?)")
    .run(aliceId, bobId);
  const coinOf = (id) => sql.prepare("SELECT coin FROM economy WHERE user_id = ?").get(id).coin;
  const tokenOf = (id) => sql.prepare("SELECT token_tenths FROM economy WHERE user_id = ?").get(id).token_tenths;
  const gemsOf = (id) => sql.prepare("SELECT gems FROM economy WHERE user_id = ?").get(id).gems;

  /* ---- wrong materials / order / idempotency / cancel ---- */
  r = await A.call("fusion-combine/order", "POST", { fusionCardId: "typhon", materials: [
    { contractAddress: v1Addr, tokenId: hydra },
    { contractAddress: v1Addr, tokenId: zeus }] });
  ck("wrong material pair rejected 400", r.status === 400);
  ck("no AEGIS/Coin debited on reject", tokenOf(aliceId) === 50000 && coinOf(aliceId) === 1000);

  r = await A.call("fusion-combine/order", "POST", { fusionCardId: "typhon", materials: [
    { contractAddress: v1Addr, tokenId: cerberus },
    { contractAddress: v1Addr, tokenId: hydra }] });
  ck("order created, slots sorted, 1000 AEGIS debited, Coin untouched",
    r.status === 201 && r.data.order.materials[0].cardId === "hydra" &&
    r.data.order.materials[1].cardId === "cerberus" &&
    r.data.order.costCurrency === "aegis" && r.data.order.cost === 1000 &&
    tokenOf(aliceId) === 40000 && coinOf(aliceId) === 1000);
  const typhonOrder = r.data.order.id;
  r = await A.call("fusion-combine/order", "POST", { fusionCardId: "typhon", materials: [
    { contractAddress: v1Addr, tokenId: hydra },
    { contractAddress: v1Addr, tokenId: cerberus }] });
  ck("idempotent retry same order, no double debit",
    r.status === 200 && r.data.already === true &&
    r.data.order.id === typhonOrder && tokenOf(aliceId) === 40000);
  r = await A.call("nft-burn/claim", "POST",
    { contractAddress: v1Addr, tokenId: hydra, txHash: "0x" + "11".repeat(32) });
  ck("ordinary burn of reserved material rejected 409", r.status === 409);
  r = await A.call("nft-market/list-intent", "POST",
    { contractAddress: v1Addr, tokenId: hydra, currency: "aegis", price: "100" });
  ck("listing reserved material rejected 409", r.status === 409);

  r = await A.call("fusion-combine/cancel", "POST", { orderId: typhonOrder });
  ck("cancel before burn refunds 1000 AEGIS", r.status === 200 && tokenOf(aliceId) === 50000 && coinOf(aliceId) === 1000);
  r = await A.call("fusion-combine/cancel", "POST", { orderId: typhonOrder });
  ck("cancel retry idempotent, no double refund", r.status === 200 && tokenOf(aliceId) === 50000);

  r = await A.call("fusion-combine/order", "POST", { fusionCardId: "typhon", materials: [
    { contractAddress: v1Addr, tokenId: hydra },
    { contractAddress: v1Addr, tokenId: cerberus }] });
  ck("reorder after cancel works (reservations released)",
    r.status === 201 && tokenOf(aliceId) === 40000);
  const order2 = r.data.order.id;

  /* ---- burn materials (v1 dead address) ---- */
  const burn1 = await (await v1.connect(alice).transferFrom(alice.address, DEAD, hydra)).wait();
  r = await A.call("fusion-combine/verify-burn", "POST",
    { orderId: order2, slot: 2, txHash: burn1.hash });
  ck("burn tx for wrong slot rejected", r.status === 400);
  r = await A.call("fusion-combine/verify-burn", "POST",
    { orderId: order2, slot: 1, txHash: burn1.hash });
  ck("material 1 burn verified", r.status === 200 &&
    r.data.order.materials[0].burned === true && !r.data.order.voucher);
  r = await A.call("fusion-combine/verify-burn", "POST",
    { orderId: order2, slot: 1, txHash: burn1.hash });
  ck("verify-burn retry idempotent", r.status === 200 && r.data.already === true);
  r = await A.call("nft-burn/claim", "POST",
    { contractAddress: v1Addr, tokenId: hydra, txHash: burn1.hash });
  ck("material burn cannot claim 10,000 AEGIS", r.status === 409);
  r = await A.call("fusion-combine/cancel", "POST", { orderId: order2 });
  ck("cancel after a burn rejected 409", r.status === 409);
  r = await A.call("fusion-combine/verify-burn", "POST",
    { orderId: order2, slot: 2, txHash: burn1.hash });
  ck("same burn tx reused for slot 2 rejected", r.status === 409);

  const burn2 = await (await v1.connect(alice).transferFrom(alice.address, DEAD, cerberus)).wait();
  r = await A.call("fusion-combine/verify-burn", "POST",
    { orderId: order2, slot: 2, txHash: burn2.hash });
  ck("material 2 burn verified + Fusion voucher issued",
    r.status === 200 && r.data.order.status === "voucher_issued" &&
    r.data.order.voucher && r.data.order.voucher.contractAddress === fusionAddr &&
    r.data.order.voucher.cardId === "typhon");
  const voucher = r.data.order.voucher;
  r = await A.call("fusion-combine/orders", "GET");
  const listed = r.data.orders.find(o => o.id === order2);
  ck("orders GET returns same voucher (resume)",
    !!listed && listed.voucher && listed.voucher.id === voucher.id);
  r = await A.call("me", "GET");
  ck("materials gone from collection state",
    !r.data.state.nfts.some(n => n.id === "hydra" || n.id === "cerberus"));

  /* ---- mint Fusion NFT ---- */
  const mintTx = await fusion.connect(alice).mintWithVoucher(
    voucher.to, voucher.cardId, BigInt(voucher.nonce), voucher.expiry, voucher.signature, { value: 0 });
  await mintTx.wait();
  r = await A.call("mint/confirm", "POST", { voucherId: voucher.id, txHash: mintTx.hash });
  ck("Fusion mint confirmed token 1", r.status === 200 && r.data.tokenId === 1 &&
    r.data.cardId === "typhon");
  ck("state has Fusion NFT flagged",
    r.data.state.nfts.some(n => n.id === "typhon" && n.fusion === true &&
      n.contract === fusionAddr));
  r = await A.call("mint/confirm", "POST", { voucherId: voucher.id, txHash: mintTx.hash });
  ck("mint confirm retry idempotent", r.status === 200 && r.data.already === true);
  r = await A.call("fusion-combine/orders", "GET");
  ck("order completed with token id",
    r.data.orders.find(o => o.id === order2).status === "completed" &&
    r.data.orders.find(o => o.id === order2).completedTokenId === 1);
  const ledgerKinds = sql.prepare(
    "SELECT kind FROM transactions WHERE user_id = ? AND kind LIKE 'fusion%' ORDER BY id")
    .all(aliceId).map(x => x.kind);
  ck("ledger has order/burns/voucher/completed",
    ["fusion_combine_order", "fusion_material_burned", "fusion_voucher_issued",
     "fusion_combine_completed"].every(k => ledgerKinds.includes(k)));

  /* ---- Prediction bonus: Fusion 4x vs ordinary 2x ---- */
  async function predBet(c, userId) {
    const gemsBefore = gemsOf(userId);
    let x = await c.call("econ/pred-bet", "POST",
      { kind: "duel", a: 0, b: 1, side: "a", stake: 10, currency: "aegis" });
    if (x.status !== 200) throw new Error("pred-bet " + JSON.stringify(x.data));
    sql.prepare("UPDATE pred_bets SET result = 'win', settle_after = 0 WHERE id = ?")
      .run(x.data.betId);
    const s = await c.call("econ/pred-settle", "POST", { betId: x.data.betId });
    return { bet: x.data, settle: s.data, gemsGain: gemsOf(userId) - gemsBefore };
  }
  const pa = await predBet(A, aliceId);
  ck("Fusion holder bet bonusMult 4, win pays 40 Gems bonus",
    pa.bet.bonusMult === 4 && pa.bet.fusion === true && pa.gemsGain === 40);
  const pb = await predBet(B, bobId);
  ck("ordinary holder bet bonusMult 2, win pays 20 Gems bonus",
    pb.bet.bonusMult === 2 && !pb.bet.fusion && pb.gemsGain === 20);

  /* ---- marketplace: sell Fusion NFT ---- */
  r = await A.call("nft-market/list-intent", "POST",
    { contractAddress: fusionAddr, tokenId: 1, currency: "aegis", price: "200" });
  ck("Fusion list intent created", r.status === 201 &&
    r.data.listing.cardId === "typhon" && r.data.listing.fusion === true);
  const listingId = r.data.listing.id;
  const dep = await (await fusion.connect(alice)
    .transferFrom(alice.address, escrow.address, 1)).wait();
  r = await A.call("nft-market/confirm-escrow", "POST",
    { listingId, txHash: dep.hash });
  ck("Fusion escrow confirmed open", r.status === 200 && r.data.listing.status === "open");
  const aliceTokenBefore = sql.prepare(
    "SELECT token_tenths FROM economy WHERE user_id = ?").get(aliceId).token_tenths;
  r = await B.call("nft-market/buy", "POST", { listingId });
  ck("Fusion AEGIS buy sold, fee 5% seller net 190",
    r.status === 200 && r.data.listing.status === "sold" &&
    r.data.listing.sellerNet === 190);
  ck("Fusion NFT now owned by buyer on-chain",
    (await fusion.ownerOf(1)) === bob.address);
  ck("seller credited 190 AEGIS",
    sql.prepare("SELECT token_tenths FROM economy WHERE user_id = ?")
      .get(aliceId).token_tenths === aliceTokenBefore + 1900);
  ck("buyer collection has Fusion NFT",
    r.data.state.nfts.some(n => n.id === "typhon" && n.fusion === true));

  /* ---- dragon burn() materials (Eclipse) ---- */
  r = await A.call("fusion-combine/order", "POST", { fusionCardId: "eclipsedragon", materials: [
    { contractAddress: dragonAddr, tokenId: aurelion },
    { contractAddress: dragonAddr, tokenId: vexalith }] });
  ck("eclipse order created", r.status === 201);
  const eclipseOrder = r.data.order.id;
  const dburn1 = await (await dragon.connect(alice).burn(aurelion)).wait();
  r = await A.call("fusion-combine/verify-burn", "POST",
    { orderId: eclipseOrder, slot: 1, txHash: dburn1.hash });
  ck("dragon burn() material verified", r.status === 200);
  const dburn2 = await (await dragon.connect(alice).burn(vexalith)).wait();
  r = await A.call("fusion-combine/verify-burn", "POST",
    { orderId: eclipseOrder, slot: 2, txHash: dburn2.hash });
  ck("eclipse voucher issued", r.status === 200 && r.data.order.voucher &&
    r.data.order.voucher.cardId === "eclipsedragon");
  const ev = r.data.order.voucher;
  const emint = await fusion.connect(alice).mintWithVoucher(
    ev.to, ev.cardId, BigInt(ev.nonce), ev.expiry, ev.signature, { value: 0 });
  await emint.wait();
  r = await A.call("mint/confirm", "POST", { voucherId: ev.id, txHash: emint.hash });
  ck("Eclipse Fusion NFT minted token 2", r.status === 200 && r.data.tokenId === 2);

  /* ---- voucher expiry reissue (Allfather) ---- */
  r = await A.call("fusion-combine/order", "POST", { fusionCardId: "allfather", materials: [
    { contractAddress: v1Addr, tokenId: zeus },
    { contractAddress: v1Addr, tokenId: odin }] });
  const afOrder = r.data.order.id;
  const zb = await (await v1.connect(alice).transferFrom(alice.address, DEAD, zeus)).wait();
  await A.call("fusion-combine/verify-burn", "POST", { orderId: afOrder, slot: 1, txHash: zb.hash });
  const ob = await (await v1.connect(alice).transferFrom(alice.address, DEAD, odin)).wait();
  r = await A.call("fusion-combine/verify-burn", "POST", { orderId: afOrder, slot: 2, txHash: ob.hash });
  const oldVoucher = r.data.order.voucher;
  ck("allfather voucher issued", !!oldVoucher);
  sql.prepare("UPDATE mint_vouchers SET expiry = ? WHERE id = ?")
    .run(Math.floor(Date.now() / 1000) - 10, oldVoucher.id);
  r = await A.call("fusion-combine/orders", "GET");
  const af = r.data.orders.find(o => o.id === afOrder);
  ck("expired voucher reissued exactly once, old marked expired",
    af.voucher && af.voucher.id !== oldVoucher.id &&
    sql.prepare("SELECT status FROM mint_vouchers WHERE id = ?").get(oldVoucher.id).status === "expired");
  r = await A.call("mint/confirm", "POST",
    { voucherId: oldVoucher.id, txHash: "0x" + "22".repeat(32) });
  ck("confirm with expired voucher rejected 409", r.status === 409);
  const afMint = await fusion.connect(alice).mintWithVoucher(
    af.voucher.to, af.voucher.cardId, BigInt(af.voucher.nonce),
    af.voucher.expiry, af.voucher.signature, { value: 0 });
  await afMint.wait();
  r = await A.call("mint/confirm", "POST", { voucherId: af.voucher.id, txHash: afMint.hash });
  ck("Allfather Fusion NFT minted token 3", r.status === 200 && r.data.tokenId === 3);

  /* ---- insufficient AEGIS (Coin rich does not help) ---- */
  sql.prepare("UPDATE economy SET coin = 99999, token_tenths = 5000 WHERE user_id = ?").run(bobId);
  const bobOdin = await seedNft(bobId, bob, v1, v1Addr, "odin");
  r = await B.call("fusion-combine/order", "POST", { fusionCardId: "allfather", materials: [
    { contractAddress: v1Addr, tokenId: bobZeus },
    { contractAddress: v1Addr, tokenId: bobOdin }] });
  ck("insufficient AEGIS rejected 400, nothing debited",
    r.status === 400 && /AEGIS/.test(r.data.error || "") &&
    tokenOf(bobId) === 5000 && coinOf(bobId) === 99999);

  console.log(`\nRESULT: ${pass} pass, ${fail} fail`);
  await server.close();
  process.exit(fail ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
