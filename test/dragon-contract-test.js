/* Local test for LiteForgeDragonNFT: compile with solc, deploy to
   in-process ganache, exercise voucher mint + owner-only burn paths.
   Run: NODE_PATH=~/workspace/litvm-tools/node_modules node test/dragon-contract-test.js
*/
const fs = require("fs");
const path = require("path");
const solc = require("solc");
const ganache = require("ganache");
const { ethers } = require("ethers");

const SRC = fs.readFileSync(path.join(__dirname, "..", "contracts", "LiteForgeDragonNFT.sol"), "utf8");

function compile() {
  const input = {
    language: "Solidity",
    sources: { "LiteForgeDragonNFT.sol": { content: SRC } },
    settings: {
      evmVersion: "shanghai",
      optimizer: { enabled: true, runs: 200 },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } },
    },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((e) => e.severity === "error");
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join("\n"));
  const c = out.contracts["LiteForgeDragonNFT.sol"].LiteForgeDragonNFT;
  return { abi: c.abi, bytecode: "0x" + c.evm.bytecode.object, deployed: "0x" + c.evm.deployedBytecode.object };
}

let pass = 0, fail = 0;
function check(name, cond) {
  console.log((cond ? "PASS " : "FAIL ") + name);
  cond ? pass++ : fail++;
}
async function expectRevert(name, promise) {
  try { const tx = await promise; if (tx && tx.wait) await tx.wait(); check(name, false); }
  catch (e) { check(name + " (reverted)", true); }
}

async function main() {
  const { abi, bytecode, deployed } = compile();
  console.log("compile ok, solc:", solc.version(), "creation bytes:", (bytecode.length - 2) / 2,
              "runtime bytes:", (deployed.length - 2) / 2);
  check("no drain/withdraw/pause/rescue/sweep in ABI",
    !abi.some((x) => /drain|withdraw|pause|rescue|sweep/i.test(x.name || "")));
  check("burn(uint256) present, mintWithVoucher non-payable",
    abi.some((x) => x.name === "burn" && x.stateMutability === "nonpayable") &&
    abi.some((x) => x.name === "mintWithVoucher" && x.stateMutability === "nonpayable"));

  const provider = new ethers.BrowserProvider(ganache.provider({ logging: { quiet: true } }));
  const deployer = await provider.getSigner(0);
  const player = await provider.getSigner(1);
  const other = await provider.getSigner(2);
  const signerWallet = ethers.Wallet.createRandom();
  const chainId = Number((await provider.getNetwork()).chainId);

  const factory = new ethers.ContractFactory(abi, bytecode, deployer);
  const nft = await factory.deploy(signerWallet.address,
    "https://liteforge-duel-arena.pages.dev/metadata/");
  const deployRc = await nft.deploymentTransaction().wait();
  await nft.waitForDeployment();
  const addr = await nft.getAddress();
  console.log("local deploy:", addr, "chainId:", chainId, "deploy gasUsed:", deployRc.gasUsed.toString());
  check("name/symbol", (await nft.name()) === "LiteForge Dragon UR" && (await nft.symbol()) === "LFDRAGON");
  check("supports ERC721+Metadata+165",
    await nft.supportsInterface("0x80ac58cd") && await nft.supportsInterface("0x5b5e139f") &&
    await nft.supportsInterface("0x01ffc9a7") && !(await nft.supportsInterface("0xdeadbeef")));

  async function voucher(to, cardId, nonce, expiry, wallet = signerWallet) {
    const digest = ethers.solidityPackedKeccak256(
      ["address", "uint256", "address", "bytes32", "uint256", "uint256"],
      [addr, chainId, to, ethers.keccak256(ethers.toUtf8Bytes(cardId)), nonce, expiry]);
    return wallet.signMessage(ethers.getBytes(digest));
  }
  const now = Math.floor(Date.now() / 1000);
  const playerAddr = await player.getAddress();
  const otherAddr = await other.getAddress();

  // valid mints: all 3 dragons
  for (const [i, card] of ["aurelion", "voidragon", "voltragon"].entries()) {
    const nonce = BigInt(100 + i);
    const sig = await voucher(playerAddr, card, nonce, now + 3600);
    const rc = await (await nft.connect(player).mintWithVoucher(playerAddr, card, nonce, now + 3600, sig, { value: 0 })).wait();
    check(`valid voucher mint ${card} tokenId ${i + 1}`, rc.status === 1 &&
      (await nft.ownerOf(i + 1)) === playerAddr && (await nft.cardOf(i + 1)) === card);
    if (i === 0) console.log("mint gasUsed:", rc.gasUsed.toString());
  }
  check("tokenURI(1) aurelion", (await nft.tokenURI(1)) ===
    "https://liteforge-duel-arena.pages.dev/metadata/aurelion.json");
  check("tokenURI(2) voidragon", (await nft.tokenURI(2)) ===
    "https://liteforge-duel-arena.pages.dev/metadata/voidragon.json");
  check("balance=3 totalSupply=3 totalMinted=3 burned=0",
    (await nft.balanceOf(playerAddr)) === 3n && (await nft.totalSupply()) === 3n &&
    (await nft.totalMinted()) === 3n && (await nft.burnedCount()) === 0n);

  // voucher attacks
  await expectRevert("replay nonce",
    nft.connect(player).mintWithVoucher(playerAddr, "aurelion", 100n, now + 3600,
      await voucher(playerAddr, "aurelion", 100n, now + 3600)));
  await expectRevert("expired voucher",
    nft.connect(player).mintWithVoucher(playerAddr, "aurelion", 201n, now - 10,
      await voucher(playerAddr, "aurelion", 201n, now - 10)));
  const impostor = ethers.Wallet.createRandom();
  await expectRevert("wrong signer",
    nft.connect(player).mintWithVoucher(playerAddr, "aurelion", 202n, now + 3600,
      await voucher(playerAddr, "aurelion", 202n, now + 3600, impostor)));
  await expectRevert("foreign card zeus (v1 card) even with valid signer",
    nft.connect(player).mintWithVoucher(playerAddr, "zeus", 203n, now + 3600,
      await voucher(playerAddr, "zeus", 203n, now + 3600)));
  await expectRevert("voucher bound to other wallet",
    nft.connect(other).mintWithVoucher(otherAddr, "aurelion", 204n, now + 3600,
      await voucher(playerAddr, "aurelion", 204n, now + 3600)));
  await expectRevert("mint with value>0 (non-payable)",
    nft.connect(player).mintWithVoucher(playerAddr, "aurelion", 205n, now + 3600,
      await voucher(playerAddr, "aurelion", 205n, now + 3600), { value: 1n }));

  // burn authorization: stranger, approved, operator, contract owner all rejected
  await expectRevert("burn by stranger", nft.connect(other).burn(1));
  await (await nft.connect(player).approve(otherAddr, 1)).wait();
  await expectRevert("burn by approved address", nft.connect(other).burn(1));
  await (await nft.connect(player).setApprovalForAll(otherAddr, true)).wait();
  await expectRevert("burn by operator", nft.connect(other).burn(2));
  await expectRevert("burn by contract owner (not token owner)", nft.connect(deployer).burn(1));
  await expectRevert("burn nonexistent token", nft.connect(player).burn(999));
  check("tokens intact after failed burns", (await nft.totalSupply()) === 3n &&
    (await nft.ownerOf(1)) === playerAddr);

  // transfer still works (token 3 to other), then new owner can burn it
  await (await nft.connect(player).transferFrom(playerAddr, otherAddr, 3)).wait();
  check("transferFrom works", (await nft.ownerOf(3)) === otherAddr);
  await expectRevert("old owner cannot burn after transfer", nft.connect(player).burn(3));

  // owner burn succeeds + events + state cleared
  const burnRc = await (await nft.connect(player).burn(1)).wait();
  console.log("burn gasUsed:", burnRc.gasUsed.toString());
  const evs = burnRc.logs.map((l) => { try { return nft.interface.parseLog(l); } catch { return null; } }).filter(Boolean);
  const transferEv = evs.find((e) => e.name === "Transfer");
  const burnedEv = evs.find((e) => e.name === "Burned");
  check("burn tx success + Transfer(owner,0,1)",
    burnRc.status === 1 && transferEv && transferEv.args.from === playerAddr &&
    transferEv.args.to === ethers.ZeroAddress && transferEv.args.tokenId === 1n);
  check("Burned(owner,1,aurelion) event",
    !!burnedEv && burnedEv.args.owner === playerAddr && burnedEv.args.tokenId === 1n &&
    burnedEv.args.cardId === "aurelion");
  await expectRevert("ownerOf(1) reverts after burn", nft.ownerOf(1));
  await expectRevert("cardOf(1) reverts after burn", nft.cardOf(1));
  await expectRevert("tokenURI(1) reverts after burn", nft.tokenURI(1));
  await expectRevert("getApproved(1) reverts after burn", nft.getApproved(1));
  await expectRevert("double burn reverts", nft.connect(player).burn(1));
  check("balance/supply after burn: player=1 supply=2 minted=3 burned=1",
    (await nft.balanceOf(playerAddr)) === 1n && (await nft.totalSupply()) === 2n &&
    (await nft.totalMinted()) === 3n && (await nft.burnedCount()) === 1n);

  // tokenId never reused after burn
  const sig4 = await voucher(playerAddr, "voltragon", 300n, now + 3600);
  await (await nft.connect(player).mintWithVoucher(playerAddr, "voltragon", 300n, now + 3600, sig4)).wait();
  check("next mint tokenId 4 (burned 1 not reused)", (await nft.ownerOf(4)) === playerAddr &&
    (await nft.totalMinted()) === 4n && (await nft.totalSupply()) === 3n);

  // new owner burns transferred token
  await (await nft.connect(other).burn(3)).wait();
  check("new owner burn ok, burned=2 supply=2",
    (await nft.burnedCount()) === 2n && (await nft.totalSupply()) === 2n);

  await expectRevert("non-owner setSigner", nft.connect(player).setSigner(otherAddr));
  await expectRevert("non-owner setBaseURI", nft.connect(player).setBaseURI("https://evil.example/"));

  const deployTx = await factory.getDeployTransaction(signerWallet.address,
    "https://liteforge-duel-arena.pages.dev/metadata/");
  const est = await provider.estimateGas({ ...deployTx, from: await deployer.getAddress() });
  console.log("deploy gas estimate:", est.toString());

  console.log(`\nRESULT: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
