/* Full local E2E: real API handler (functions/api/[[route]].js) +
   in-memory D1 stand-in (node:sqlite) + ganache chain 4441 with the
   real contract deployed. The handler copy is patched ONLY for
   CONTRACT_ADDRESS + RPC_URL to point at the local chain.
     NODE_PATH=~/workspace/litvm-tools/node_modules node test/server-e2e.js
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
  // local chain 4441
  const server = ganache.server({ chain: { chainId: 4441 }, logging: { quiet: true } });
  await server.listen(0);
  const port = server.address().port;
  const rpcUrl = `http://127.0.0.1:${port}`;
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const deployer = await provider.getSigner(0);
  const playerWallet = ethers.Wallet.createRandom().connect(provider);
  await (await deployer.sendTransaction({ to: playerWallet.address, value: ethers.parseEther("1") })).wait();
  const signerWallet = ethers.Wallet.createRandom(); // server voucher signer (test)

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
  console.log("local contract:", contractAddress);

  // patched handler copy
  let handlerSrc = fs.readFileSync(path.join(__dirname, "..", "functions", "api", "[[route]].js"), "utf8");
  handlerSrc = handlerSrc
    .replace(/const CONTRACT_ADDRESS = "[^"]+";/, `const CONTRACT_ADDRESS = "${contractAddress}";`)
    .replace('const RPC_URL = "https://rpc.testnet.liteforge.zeeve.net/";', `const RPC_URL = "${rpcUrl}";`);
  const tmpFile = path.join(os.tmpdir(), "lf-route-test.mjs");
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

  // config
  let r = await call("config", "GET", undefined, false);
  ck("GET /api/config combineRequired=10 chain 4441",
    r.status === 200 && r.data.combineRequired === 10 && r.data.chainId === 4441 &&
    r.data.contractAddress === contractAddress);

  // register test account
  r = await call("register", "POST", { username: "ujiryu_local", password: "testpass123" }, false);
  ck("register ujiryu_local", r.status === 201);
  const state0 = r.data.state;

  // seed signer secret (as production D1 insert would)
  db._sqlite.prepare("INSERT INTO secrets (key, value, created_at) VALUES (?, ?, ?)")
    .run("voucher_signer_key", signerWallet.privateKey, Date.now());

  // wallet link: wrong signature rejected, right one accepted
  r = await call("wallet/nonce", "POST", { address: playerWallet.address });
  ck("wallet nonce issued", r.status === 200 && typeof r.data.message === "string");
  const badSig = await ethers.Wallet.createRandom().signMessage(r.data.message);
  const rBad = await call("wallet/link", "POST", { address: playerWallet.address, signature: badSig });
  ck("link with wrong signer rejected 401", rBad.status === 401);
  r = await call("wallet/nonce", "POST", { address: playerWallet.address });
  const goodSig = await playerWallet.signMessage(r.data.message);
  r = await call("wallet/link", "POST", { address: playerWallet.address, signature: goodSig });
  ck("link with correct signature", r.status === 200 && r.data.wallet.address === playerWallet.address.toLowerCase());
  r = await call("wallet", "GET");
  ck("GET /api/wallet shows linked", r.data.wallet.address === playerWallet.address.toLowerCase());

  // Server-authoritative economy: forged PUT state must NOT grant cards.
  const st = { ...state0, coin: 100000, owned: { hydra: 500 }, deck: {}, nfts: [] };
  r = await call("state", "PUT", { state: st });
  ck("PUT state palsu 500 hydra diabaikan server",
    r.status === 200 && r.data.economyIgnored === true && !r.data.state.owned.hydra);
  // Seed UR copies + coin directly in server tables (measured test path,
  // simulating cards legitimately earned through server endpoints).
  const uid = db._sqlite.prepare("SELECT id FROM users WHERE username='ujiryu_local'").get().id;
  db._sqlite.prepare("UPDATE economy SET coin = 100000 WHERE user_id = ?").run(uid);
  db._sqlite.prepare("INSERT INTO cards_owned (user_id, card_id, qty) VALUES (?, 'hydra', 500)").run(uid);
  r = await call("me", "GET");
  ck("seed server hydra=500 coin=100000", r.data.state.owned.hydra === 500 && r.data.state.coin === 100000);

  // combine until success (25% odds, production odds unchanged)
  let voucher = null, attempts = 0, lastState = null;
  while (!voucher && attempts < 40) {
    attempts++;
    r = await call("combine", "POST", { cardId: "hydra" });
    if (r.status !== 200) { console.log("combine error", r); break; }
    lastState = r.data.state;
    if (r.data.success) voucher = r.data.voucher;
  }
  console.log("combine attempts until success:", attempts);
  ck("combine eventually issued voucher", !!voucher);
  ck("cards burned server-side", lastState.owned.hydra === 500 - 10 * attempts);
  ck("coin burned server-side", lastState.coin === 100000 - 100 * attempts);

  // mint on-chain with voucher (value 0)
  const tx = await nft.connect(playerWallet).mintWithVoucher(
    voucher.to, voucher.cardId, BigInt(voucher.nonce), voucher.expiry, voucher.signature, { value: 0 });
  const receipt = await tx.wait();
  ck("mint tx success on local chain 4441", receipt.status === 1);
  console.log("mint tx:", tx.hash, "gasUsed:", receipt.gasUsed.toString());
  ck("ownerOf(1)=player wallet", (await nft.ownerOf(1)) === playerWallet.address);
  ck("tokenURI", (await nft.tokenURI(1)) === "https://liteforge-duel-arena.pages.dev/metadata/hydra.json");

  // confirm via API
  r = await call("mint/confirm", "POST", { voucherId: voucher.id, txHash: tx.hash });
  ck("mint/confirm ok tokenId 1", r.status === 200 && r.data.tokenId === 1);
  ck("state.nfts has onchain NFT", r.data.state.nfts.some((n) => n.onchain && n.token === 1 && n.tx === tx.hash));
  const rAgain = await call("mint/confirm", "POST", { voucherId: voucher.id, txHash: tx.hash });
  ck("mint/confirm idempotent", rAgain.status === 200 && rAgain.data.already === true);

  // client cannot delete or forge on-chain NFT via PUT state
  const tampered = { ...r.data.state, nfts: [{ id: "zeus", token: 999, onchain: true, tx: "0x" + "0".repeat(64) }] };
  await call("state", "PUT", { state: tampered });
  r = await call("me", "GET");
  ck("PUT cannot delete onchain NFT", r.data.state.nfts.some((n) => n.onchain && n.token === 1));
  ck("PUT cannot forge onchain NFT", !r.data.state.nfts.some((n) => n.token === 999));

  // ledger rows
  const kinds = db._sqlite.prepare("SELECT kind, COUNT(*) n FROM transactions GROUP BY kind").all();
  console.log("ledger:", JSON.stringify(kinds));
  ck("ledger has combine + mint rows",
    kinds.some((k) => k.kind === "mint_confirmed") &&
    kinds.some((k) => k.kind.startsWith("combine_")));

  // second login context: data intact
  cookie = "";
  r = await call("login", "POST", { username: "ujiryu_local", password: "testpass123" }, false);
  ck("re-login ok, NFT intact", r.status === 200 && r.data.state.nfts.some((n) => n.onchain && n.token === 1));
  r = await call("wallet", "GET");
  ck("wallet link intact after re-login", r.data.wallet.address === playerWallet.address.toLowerCase());

  // combine guards
  r = await call("combine", "POST", { cardId: "pegasus" });
  ck("combine non-UR rejected", r.status === 400);

  await server.close();
  console.log(`\nRESULT: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
