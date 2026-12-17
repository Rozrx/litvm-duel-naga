/* Dragon NFT integration + burn -> 10,000 AEGIS E2E: real API handler +
   in-memory D1 + ganache 4441 with BOTH real NFT contracts (v1 + dragon).
   Handler patched ONLY for contract/RPC/treasury to point at local chain.
     NODE_PATH=~/workspace/litvm-tools/node_modules node test/dragon-burn-e2e.js
*/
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
  return out.contracts[file][name];
}

async function main() {
  const server = ganache.server({ chain: { chainId: 4441 }, logging: { quiet: true } });
  await server.listen(0);
  const rpcUrl = `http://127.0.0.1:${server.address().port}`;
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const deployer = await provider.getSigner(0);
  const playerRaw = ethers.Wallet.createRandom().connect(provider);
  const player = new ethers.NonceManager(playerRaw);
  player.address = playerRaw.address;
  player.signMessage = (m) => playerRaw.signMessage(m);
  const otherRaw = ethers.Wallet.createRandom().connect(provider);
  const treasury = ethers.Wallet.createRandom().connect(provider);
  await (await deployer.sendTransaction({ to: player.address, value: ethers.parseEther("5") })).wait();
  await (await deployer.sendTransaction({ to: otherRaw.address, value: ethers.parseEther("1") })).wait();
  const signerWallet = ethers.Wallet.createRandom();

  const v1c = compile("LiteForgeDuelNFT.sol", "LiteForgeDuelNFT");
  const v1 = await new ethers.ContractFactory(v1c.abi, "0x" + v1c.evm.bytecode.object, deployer)
    .deploy(signerWallet.address, "https://liteforge-duel-arena.pages.dev/metadata/");
  await v1.waitForDeployment();
  const dc = compile("LiteForgeDragonNFT.sol", "LiteForgeDragonNFT");
  const dragon = await new ethers.ContractFactory(dc.abi, "0x" + dc.evm.bytecode.object, deployer)
    .deploy(signerWallet.address, "https://liteforge-duel-arena.pages.dev/metadata/");
  await dragon.waitForDeployment();
  const v1Addr = await v1.getAddress(), dragonAddr = await dragon.getAddress();

  let handlerSrc = fs.readFileSync(path.join(__dirname, "..", "functions", "api", "[[route]].js"), "utf8");
  handlerSrc = handlerSrc
    .replace(/const CONTRACT_ADDRESS = "[^"]+";/, `const CONTRACT_ADDRESS = "${v1Addr}";`)
    .replace(/const DRAGON_CONTRACT_ADDRESS = "[^"]+";/, `const DRAGON_CONTRACT_ADDRESS = "${dragonAddr}";`)
    .replace('const RPC_URL = "https://rpc.testnet.liteforge.zeeve.net/";', `const RPC_URL = "${rpcUrl}";`)
    .replace(/const TREASURY_ADDRESS = "[^"]+";/, `const TREASURY_ADDRESS = "${treasury.address}";`);
  const tmpFile = path.join(os.tmpdir(), "lf-route-dragon-burn-test.mjs");
  fs.writeFileSync(tmpFile, handlerSrc);
  const { onRequest } = await import("file://" + tmpFile);

  const db = makeDb();
  let cookie = "";
  async function call(route, method, body, useCookie = true) {
    const req = new Request("https://game.test/api/" + route, {
      method,
      headers: { "content-type": "application/json",
        ...(useCookie && cookie ? { cookie } : {}), "cf-connecting-ip": "1.2.3.4" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const res = await onRequest({ request: req, env: { DB: db }, params: { route: route.split("/") } });
    const setCookie = res.headers.get("set-cookie");
    if (setCookie && setCookie.includes("lf_session=") && !setCookie.includes("Max-Age=0"))
      cookie = setCookie.split(";")[0];
    return { status: res.status, data: await res.json().catch(() => ({})) };
  }
  const poolIssued = () => db._sqlite.prepare(
    "SELECT issued_tenths FROM aegis_pools WHERE pool='ecosystem'").get().issued_tenths;

  let r = await call("config", "GET", undefined, false);
  ck("config: both contracts + dragon series + 9 UR + burn 10000",
    r.status === 200 && r.data.contractAddress === v1Addr &&
    r.data.dragonContractAddress === dragonAddr &&
    r.data.nftGacha.series.includes("dragon") && r.data.urCards.length === 9 &&
    r.data.urCards.includes("aurelion") && r.data.nftBurn.aegis === 10000 &&
    r.data.nftBurn.deadAddress === DEAD);

  r = await call("register", "POST", { username: "ujinaga_local", password: "testpass123" }, false);
  ck("register", r.status === 201);
  db._sqlite.prepare("INSERT INTO secrets (key, value, created_at) VALUES (?, ?, ?)")
    .run("voucher_signer_key", signerWallet.privateKey, Date.now());
  r = await call("wallet/nonce", "POST", { address: player.address });
  const sig = await player.signMessage(r.data.message);
  r = await call("wallet/link", "POST", { address: player.address, signature: sig });
  ck("wallet linked", r.status === 200);

  async function buyBox(series) {
    let o = await call("nft-gacha/order", "POST", { kind: "box", series });
    if (o.status !== 201) throw new Error("order " + series + " " + JSON.stringify(o.data));
    const pay = await (await player.sendTransaction(
      { to: treasury.address, value: BigInt(o.data.pay.valueWei) })).wait();
    const v = await call("nft-gacha/verify", "POST", { orderId: o.data.order.id, txHash: pay.hash });
    if (v.status !== 200 || !v.data.voucher) throw new Error("verify " + series + " " + JSON.stringify(v.data));
    return v.data;
  }
  async function mintAndConfirm(contract, voucher) {
    const tx = await contract.connect(player).mintWithVoucher(
      voucher.to, voucher.cardId, BigInt(voucher.nonce), voucher.expiry,
      voucher.signature, { value: 0 });
    await tx.wait();
    const c = await call("mint/confirm", "POST", { voucherId: voucher.id, txHash: tx.hash });
    return { tx, confirm: c };
  }

  // --- Dragon Box: voucher must target the DRAGON contract ---
  const dBox = await buyBox("dragon");
  ck("dragon box voucher -> dragon contract + dragon card",
    dBox.voucher.contractAddress === dragonAddr &&
    ["aurelion", "voidragon", "voltragon"].includes(dBox.order.resultCardId) &&
    dBox.order.resultCards.length === 30);
  const dMint = await mintAndConfirm(dragon, dBox.voucher);
  ck("dragon mint confirm token 1 + contract",
    dMint.confirm.status === 200 && dMint.confirm.data.tokenId === 1 &&
    dMint.confirm.data.contractAddress === dragonAddr &&
    (await dragon.ownerOf(1)) === player.address &&
    (await dragon.cardOf(1)) === dBox.order.resultCardId);
  ck("collection shows dragon NFT with contract+series",
    dMint.confirm.data.state.nfts.length === 1 &&
    dMint.confirm.data.state.nfts[0].contract === dragonAddr &&
    dMint.confirm.data.state.nfts[0].series === "dragon");

  // --- v1 Box: tokenId 1 again on the OTHER contract (collision) ---
  const vBox = await buyBox("gods");
  ck("v1 box voucher -> v1 contract", vBox.voucher.contractAddress === v1Addr);
  const vMint = await mintAndConfirm(v1, vBox.voucher);
  ck("v1 mint confirm token 1 (same id, other contract)",
    vMint.confirm.status === 200 && vMint.confirm.data.tokenId === 1 &&
    vMint.confirm.data.state.nfts.length === 2 &&
    vMint.confirm.data.state.nfts.filter(n => n.token === 1).length === 2);

  // --- Combine dragon UR (25%): voucher must target dragon contract ---
  const uid = db._sqlite.prepare("SELECT id FROM users WHERE username='ujinaga_local'").get().id;
  db._sqlite.prepare(`INSERT INTO cards_owned (user_id, card_id, qty) VALUES (?, 'aurelion', 1000)
    ON CONFLICT(user_id, card_id) DO UPDATE SET qty = 1000`).run(uid);
  db._sqlite.prepare("UPDATE economy SET coin = 100000 WHERE user_id = ?").run(uid);
  let combineVoucher = null, attempts = 0;
  while (!combineVoucher && attempts < 60) {
    attempts++;
    r = await call("combine", "POST", { cardId: "aurelion" });
    if (r.status !== 200) break;
    if (r.data.success) combineVoucher = r.data.voucher;
  }
  console.log("combine attempts until success:", attempts);
  ck("combine aurelion eventually succeeds, voucher -> dragon contract",
    !!combineVoucher && combineVoucher.contractAddress === dragonAddr &&
    combineVoucher.cardId === "aurelion");
  let combineToken = null;
  if (combineVoucher) {
    const cm = await mintAndConfirm(dragon, combineVoucher);
    combineToken = cm.confirm.data.tokenId;
    ck("combine dragon NFT minted+confirmed", cm.confirm.status === 200 && combineToken === 2);
  }

  // --- Burn dragon #1 -> exactly +10,000 AEGIS, pool -10,000 ---
  r = await call("me", "GET");
  const balBefore = r.data.state.token, poolBefore = poolIssued();
  const burnTx = await (await dragon.connect(player).burn(1)).wait();
  ck("dragon burn tx on-chain, balanceOf drops",
    Number(await dragon.balanceOf(player.address)) === 1); // combine #2 remains
  r = await call("nft-burn/claim", "POST",
    { contractAddress: dragonAddr, tokenId: 1, txHash: burnTx.hash });
  ck("burn claim pays exactly +10,000 AEGIS",
    r.status === 200 && r.data.aegis === 10000 &&
    r.data.state.token === balBefore + 10000);
  ck("ecosystem pool issued +10,000 (pool shrinks by 10,000)",
    poolIssued() === poolBefore + 100000);
  ck("burned dragon gone from collection, others remain",
    !r.data.state.nfts.some(n => n.contract === dragonAddr && n.token === 1) &&
    r.data.state.nfts.length === 2);
  const balAfterBurn = r.data.state.token;
  r = await call("nft-burn/claim", "POST",
    { contractAddress: dragonAddr, tokenId: 1, txHash: burnTx.hash });
  ck("burn claim retry idempotent, no double pay",
    r.status === 200 && r.data.already === true && r.data.state.token === balAfterBurn &&
    poolIssued() === poolBefore + 100000);
  r = await call("nft-burn/claim", "POST",
    { contractAddress: v1Addr, tokenId: 1, txHash: burnTx.hash });
  ck("same tx claimed against wrong contract rejected", r.status === 409);

  // --- Other account cannot claim someone else's NFT/burn ---
  const mainCookie = cookie; cookie = "";
  r = await call("register", "POST", { username: "ujilain_local", password: "testpass123" }, false);
  r = await call("wallet/nonce", "POST", { address: otherRaw.address });
  const sig2 = await otherRaw.signMessage(r.data.message);
  r = await call("wallet/link", "POST", { address: otherRaw.address, signature: sig2 });
  r = await call("nft-burn/claim", "POST",
    { contractAddress: dragonAddr, tokenId: 1, txHash: burnTx.hash });
  ck("other account claiming burned dragon rejected", r.status === 409);
  r = await call("nft-burn/claim", "POST",
    { contractAddress: v1Addr, tokenId: 1, txHash: burnTx.hash });
  ck("other account claiming v1 NFT not theirs rejected", r.status >= 400);
  cookie = mainCookie;

  // --- Burn v1 #1 via dead address -> +10,000 AEGIS ---
  r = await call("me", "GET");
  const balBeforeV1 = r.data.state.token, poolBeforeV1 = poolIssued();
  const deadTx = await (await v1.connect(player).transferFrom(player.address, DEAD, 1)).wait();
  ck("v1 NFT now held by dead address", (await v1.ownerOf(1)) === DEAD);
  r = await call("nft-burn/claim", "POST",
    { contractAddress: v1Addr, tokenId: 1, txHash: deadTx.hash });
  ck("v1 dead-address burn pays exactly +10,000 AEGIS",
    r.status === 200 && r.data.state.token === balBeforeV1 + 10000 &&
    poolIssued() === poolBeforeV1 + 100000);
  ck("v1 burned NFT gone from collection (combine dragon remains)",
    r.data.state.nfts.length === 1 && r.data.state.nfts[0].contract === dragonAddr);
  r = await call("nft-burn/claim", "POST",
    { contractAddress: v1Addr, tokenId: 1, txHash: deadTx.hash });
  ck("v1 burn retry idempotent", r.status === 200 && r.data.already === true &&
    r.data.state.token === balBeforeV1 + 10000);

  // fake burn tx (plain transfer) for remaining dragon #2 rejected
  const fakeTx = await (await player.sendTransaction(
    { to: treasury.address, value: 0 })).wait();
  r = await call("nft-burn/claim", "POST",
    { contractAddress: dragonAddr, tokenId: combineToken, txHash: fakeTx.hash });
  ck("fake burn tx rejected, NFT kept", r.status === 400 &&
    Number(await dragon.balanceOf(player.address)) === 1);

  // second-device login: balance + collection intact
  cookie = "";
  r = await call("login", "POST", { username: "ujinaga_local", password: "testpass123" }, false);
  ck("re-login: balance + collection intact",
    r.status === 200 && r.data.state.token === balBeforeV1 + 10000 &&
    r.data.state.nfts.length === 1);

  console.log(`\n${pass} pass, ${fail} fail`);
  await server.close();
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
