/* Paid NFT gacha E2E: real API handler + in-memory D1 + ganache 4441
   with the real NFT contract. Handler patched ONLY for contract/RPC/
   treasury to point at the local chain.
     NODE_PATH=~/workspace/litvm-tools/node_modules node test/nft-gacha-e2e.js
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
  const treasury = ethers.Wallet.createRandom().connect(provider);
  await (await deployer.sendTransaction({ to: player.address, value: ethers.parseEther("5") })).wait();
  const signerWallet = ethers.Wallet.createRandom();

  const src = fs.readFileSync(path.join(__dirname, "..", "contracts", "LiteForgeDuelNFT.sol"), "utf8");
  const out = JSON.parse(solc.compile(JSON.stringify({
    language: "Solidity",
    sources: { "LiteForgeDuelNFT.sol": { content: src } },
    settings: { evmVersion: "shanghai", optimizer: { enabled: true, runs: 200 },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } } },
  })));
  const c = out.contracts["LiteForgeDuelNFT.sol"].LiteForgeDuelNFT;
  const factory = new ethers.ContractFactory(c.abi, "0x" + c.evm.bytecode.object, deployer);
  const nft = await factory.deploy(signerWallet.address, "https://liteforge-duel-arena.pages.dev/metadata/");
  await nft.waitForDeployment();
  const contractAddress = await nft.getAddress();

  let handlerSrc = fs.readFileSync(path.join(__dirname, "..", "functions", "api", "[[route]].js"), "utf8");
  handlerSrc = handlerSrc
    .replace(/const CONTRACT_ADDRESS = "[^"]+";/, `const CONTRACT_ADDRESS = "${contractAddress}";`)
    .replace('const RPC_URL = "https://rpc.testnet.liteforge.zeeve.net/";', `const RPC_URL = "${rpcUrl}";`)
    .replace(/const TREASURY_ADDRESS = "[^"]+";/, `const TREASURY_ADDRESS = "${treasury.address}";`);
  const tmpFile = path.join(os.tmpdir(), "lf-route-gacha-test.mjs");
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

  let r = await call("config", "GET", undefined, false);
  ck("config nftGacha prices/odds/treasury", r.status === 200 &&
    r.data.nftGacha.box.price === "0.10" && r.data.nftGacha.box.odds === 100 &&
    r.data.nftGacha.single.price === "0.01" && r.data.nftGacha.single.odds === 5 &&
    r.data.nftGacha.direct.price === "0.05" && r.data.nftGacha.direct.odds === 20 &&
    r.data.nftGacha.treasury === treasury.address);

  r = await call("register", "POST", { username: "ujigacha_local", password: "testpass123" }, false);
  ck("register", r.status === 201);
  db._sqlite.prepare("INSERT INTO secrets (key, value, created_at) VALUES (?, ?, ?)")
    .run("voucher_signer_key", signerWallet.privateKey, Date.now());

  // order before wallet link -> rejected
  r = await call("nft-gacha/order", "POST", { kind: "single", series: "myth" });
  ck("order without linked wallet rejected", r.status === 400);

  r = await call("wallet/nonce", "POST", { address: player.address });
  const sig = await player.signMessage(r.data.message);
  r = await call("wallet/link", "POST", { address: player.address, signature: sig });
  ck("wallet linked", r.status === 200);

  // --- PRICE CUT 2026-12-17 20:38 WIB: unpaid OLD-price orders expire ---
  const uid = db._sqlite.prepare("SELECT id FROM users WHERE username = ?")
    .get("ujigacha_local").id;
  const insOld = db._sqlite.prepare(`INSERT INTO nft_gacha_orders
    (id, user_id, wallet, kind, series, card_id, price_wei, treasury,
     status, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 'awaiting_payment', ?, ?)`);
  insOld.run("goldbox", uid, player.address.toLowerCase(), "box", "myth",
    "500000000000000000", treasury.address.toLowerCase(),
    Date.now(), Date.now() + 1800000);
  insOld.run("goldsingle", uid, player.address.toLowerCase(), "single", "gods",
    "50000000000000000", treasury.address.toLowerCase(),
    Date.now(), Date.now() + 1800000);
  // verify on old-price order -> 409 honest expiry, never payable
  r = await call("nft-gacha/verify", "POST",
    { orderId: "goldsingle", txHash: "0x" + "ab".repeat(32) });
  ck("old-price order verify rejected 409 prices changed", r.status === 409 &&
    /prices changed/.test(r.data.error) && /0\.01/.test(r.data.error));
  ck("old-price order marked expired", db._sqlite.prepare(
    "SELECT status FROM nft_gacha_orders WHERE id = 'goldsingle'").get().status === "expired");
  // creating a box order does NOT reuse the old 0.50 box order
  r = await call("nft-gacha/order", "POST", { kind: "box", series: "myth" });
  ck("new box order at 0.10, old 0.50 order not reused", r.status === 201 &&
    r.data.order.id !== "goldbox" && r.data.order.price === "0.10" &&
    r.data.pay.valueWei === "100000000000000000");
  ck("old box order expired by new order creation", db._sqlite.prepare(
    "SELECT status FROM nft_gacha_orders WHERE id = 'goldbox'").get().status === "expired");

  // dragon series LIVE since LFDRAGON deploy (order only here; the
  // full dragon mint+burn flow is covered by dragon-burn-e2e.js)
  r = await call("nft-gacha/order", "POST", { kind: "box", series: "dragon" });
  ck("dragon gacha order created (LIVE)", r.status === 201 &&
    r.data.order.series === "dragon" && r.data.order.price === "0.10" &&
    r.data.pay.valueWei === "100000000000000000");

  // --- SINGLE: order, wrong-value + wrong-recipient rejected, then pay ---
  r = await call("nft-gacha/order", "POST", { kind: "single", series: "myth" });
  ck("single order created 0.01", r.status === 201 && r.data.order.price === "0.01" &&
    r.data.pay.to === treasury.address && r.data.pay.valueWei === "10000000000000000");
  const singleOrder = r.data.order.id;
  const rReuse = await call("nft-gacha/order", "POST", { kind: "single", series: "myth" });
  ck("identical open order reused", rReuse.data.order.id === singleOrder && rReuse.data.reused === true);

  const wrongVal = await (await player.sendTransaction(
    { to: treasury.address, value: ethers.parseEther("0.05") })).wait();
  r = await call("nft-gacha/verify", "POST", { orderId: singleOrder, txHash: wrongVal.hash });
  ck("OLD price 0.05 paid to new single order rejected", r.status === 400 &&
    /exactly 0\.01/.test(r.data.error));

  const wrongTo = await (await player.sendTransaction(
    { to: deployer.address, value: ethers.parseEther("0.01") })).wait();
  r = await call("nft-gacha/verify", "POST", { orderId: singleOrder, txHash: wrongTo.hash });
  ck("wrong recipient rejected", r.status === 400 && /treasury/.test(r.data.error));

  const ownedBefore = db._sqlite.prepare(
    "SELECT COALESCE(SUM(qty),0) n FROM cards_owned").get().n;
  const paySingle = await (await player.sendTransaction(
    { to: treasury.address, value: ethers.parseEther("0.01") })).wait();
  r = await call("nft-gacha/verify", "POST", { orderId: singleOrder, txHash: paySingle.hash });
  ck("single paid+fulfilled", r.status === 200 && r.data.order.status === "fulfilled" &&
    r.data.order.payTxHash === paySingle.hash.toLowerCase());
  ck("single granted 3 coin cards", Array.isArray(r.data.order.resultCards) &&
    r.data.order.resultCards.length === 3);
  const ownedAfter = db._sqlite.prepare(
    "SELECT COALESCE(SUM(qty),0) n FROM cards_owned").get().n;
  ck("cards in server collection +3", ownedAfter === ownedBefore + 3);
  console.log("single roll:", r.data.order.roll, "result:", r.data.order.resultCardId);

  // idempotent verify retry: no double grant
  const rRetry = await call("nft-gacha/verify", "POST", { orderId: singleOrder, txHash: paySingle.hash });
  const ownedRetry = db._sqlite.prepare(
    "SELECT COALESCE(SUM(qty),0) n FROM cards_owned").get().n;
  ck("verify retry idempotent, no double grant", rRetry.status === 200 &&
    rRetry.data.already === true && ownedRetry === ownedAfter);

  // replay same payment tx on a new order -> rejected
  r = await call("nft-gacha/order", "POST", { kind: "single", series: "gods" });
  const replayOrder = r.data.order.id;
  r = await call("nft-gacha/verify", "POST", { orderId: replayOrder, txHash: paySingle.hash });
  ck("payment tx replay rejected", r.status === 409 && /already used/.test(r.data.error));

  // --- BOX: 100% NFT voucher, mint it on-chain ---
  r = await call("nft-gacha/order", "POST", { kind: "box", series: "gods" });
  ck("box order 0.10", r.status === 201 && r.data.order.price === "0.10");
  const boxOrder = r.data.order.id;
  const payBox = await (await player.sendTransaction(
    { to: treasury.address, value: ethers.parseEther("0.10") })).wait();
  r = await call("nft-gacha/verify", "POST", { orderId: boxOrder, txHash: payBox.hash });
  ck("box fulfilled 100% NFT + 30 cards", r.status === 200 &&
    ["zeus", "odin", "poseidon"].includes(r.data.order.resultCardId) &&
    r.data.order.resultCards.length === 30 && !!r.data.voucher);
  const boxVoucher = r.data.voucher;
  const mintTx = await nft.connect(player).mintWithVoucher(
    boxVoucher.to, boxVoucher.cardId, BigInt(boxVoucher.nonce), boxVoucher.expiry,
    boxVoucher.signature, { value: 0 });
  await mintTx.wait();
  ck("box NFT minted ownerOf(1)=player", (await nft.ownerOf(1)) === player.address);
  r = await call("mint/confirm", "POST", { voucherId: boxVoucher.id, txHash: mintTx.hash });
  ck("mint confirm tokenId 1", r.status === 200 && r.data.tokenId === 1);

  // --- DIRECT: loop at real 20% odds until a win, then mint ---
  let directWin = null, directAttempts = 0;
  while (!directWin && directAttempts < 40) {
    directAttempts++;
    r = await call("nft-gacha/order", "POST", { kind: "direct", series: "myth", cardId: "hydra" });
    if (r.status !== 201 && !r.data.reused) { console.log("direct order err", r); break; }
    const oid = r.data.order.id;
    const pay = await (await player.sendTransaction(
      { to: treasury.address, value: ethers.parseEther("0.05") })).wait();
    r = await call("nft-gacha/verify", "POST", { orderId: oid, txHash: pay.hash });
    if (r.status !== 200) { console.log("direct verify err", r); break; }
    if (r.data.order.resultCardId === "hydra" && r.data.voucher) directWin = r.data;
  }
  console.log("direct attempts until win:", directAttempts);
  ck("direct eventually wins chosen hydra at 20%", !!directWin);
  if (directWin) {
    const v = directWin.voucher;
    const tx2 = await nft.connect(player).mintWithVoucher(
      v.to, v.cardId, BigInt(v.nonce), v.expiry, v.signature, { value: 0 });
    await tx2.wait();
    ck("direct NFT minted ownerOf(2)=player", (await nft.ownerOf(2)) === player.address);
    r = await call("mint/confirm", "POST", { voucherId: v.id, txHash: tx2.hash });
    ck("direct mint confirm tokenId 2", r.status === 200 && r.data.tokenId === 2);
  }

  // treasury received exact payments (single+box+directs, minus nothing)
  const treasBal = await provider.getBalance(treasury.address);
  const expected = ethers.parseEther("0.01") + ethers.parseEther("0.10") +
    ethers.parseEther("0.05") * BigInt(directAttempts) + ethers.parseEther("0.05");
  ck("treasury balance = all payments incl old-price attempt", treasBal === expected);

  // history + second login intact
  r = await call("nft-gacha/orders", "GET");
  ck("order history present", r.status === 200 && r.data.orders.length >= 3 &&
    r.data.orders.some((o) => o.status === "fulfilled" && o.mintStatus === "confirmed"));
  cookie = "";
  r = await call("login", "POST", { username: "ujigacha_local", password: "testpass123" }, false);
  ck("re-login NFT intact", r.status === 200 && r.data.state.nfts.length === 2);
  r = await call("nft-gacha/orders", "GET");
  ck("history intact after re-login", r.status === 200 && r.data.orders.length >= 3);

  const kinds = db._sqlite.prepare(
    "SELECT kind, COUNT(*) n FROM transactions WHERE kind LIKE 'nft_gacha%' GROUP BY kind").all();
  console.log("ledger:", JSON.stringify(kinds));
  ck("ledger order/paid/fulfilled rows", kinds.length === 3);

  await server.close();
  console.log(`\nRESULT: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
