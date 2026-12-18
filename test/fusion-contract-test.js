/* Local test for LiteForgeFusionNFT: compile with solc, deploy to
   in-process ganache, exercise voucher mint + owner-only burn paths.
   Run: NODE_PATH=~/workspace/litvm-tools/node_modules node test/fusion-contract-test.js
*/
const fs = require("fs");
const path = require("path");
const solc = require("solc");
const ganache = require("ganache");
const { ethers } = require("ethers");

const SRC = fs.readFileSync(path.join(__dirname, "..", "contracts", "LiteForgeFusionNFT.sol"), "utf8");

function compile() {
  const input = {
    language: "Solidity",
    sources: { "LiteForgeFusionNFT.sol": { content: SRC } },
    settings: {
      evmVersion: "shanghai",
      optimizer: { enabled: true, runs: 200 },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } },
    },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((e) => e.severity === "error");
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join("\n"));
  const c = out.contracts["LiteForgeFusionNFT.sol"].LiteForgeFusionNFT;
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
  check("name/symbol", (await nft.name()) === "LiteForge Fusion" && (await nft.symbol()) === "LFFUSION");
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

  // valid mints: all 4 Fusions
  const FUSIONS = ["typhon", "allfather", "eclipsedragon", "omegaforge"];
  for (const [i, card] of FUSIONS.entries()) {
    const nonce = BigInt(100 + i);
    const sig = await voucher(playerAddr, card, nonce, now + 3600);
    const rc = await (await nft.connect(player).mintWithVoucher(playerAddr, card, nonce, now + 3600, sig, { value: 0 })).wait();
    check(`valid voucher mint ${card} tokenId ${i + 1}`, rc.status === 1 &&
      (await nft.ownerOf(i + 1)) === playerAddr && (await nft.cardOf(i + 1)) === card);
    if (i === 0) console.log("mint gasUsed:", rc.gasUsed.toString());
  }
  check("tokenURI(3) eclipsedragon", (await nft.tokenURI(3)) ===
    "https://liteforge-duel-arena.pages.dev/metadata/eclipsedragon.json");
  check("balance=4 totalSupply=4 totalMinted=4 burned=0",
    (await nft.balanceOf(playerAddr)) === 4n && (await nft.totalSupply()) === 4n &&
    (await nft.totalMinted()) === 4n && (await nft.burnedCount()) === 0n);

  // voucher attacks
  await expectRevert("replay nonce",
    nft.connect(player).mintWithVoucher(playerAddr, "typhon", 100n, now + 3600,
      await voucher(playerAddr, "typhon", 100n, now + 3600)));
  await expectRevert("expired voucher",
    nft.connect(player).mintWithVoucher(playerAddr, "typhon", 201n, now - 10,
      await voucher(playerAddr, "typhon", 201n, now - 10)));
  const impostor = ethers.Wallet.createRandom();
  await expectRevert("wrong signer",
    nft.connect(player).mintWithVoucher(playerAddr, "typhon", 202n, now + 3600,
      await voucher(playerAddr, "typhon", 202n, now + 3600, impostor)));
  await expectRevert("material card hydra even with valid signer",
    nft.connect(player).mintWithVoucher(playerAddr, "hydra", 203n, now + 3600,
      await voucher(playerAddr, "hydra", 203n, now + 3600)));
  await expectRevert("voucher bound to other wallet",
    nft.connect(other).mintWithVoucher(otherAddr, "typhon", 204n, now + 3600,
      await voucher(playerAddr, "typhon", 204n, now + 3600)));
  await expectRevert("mint with value>0 (non-payable)",
    nft.connect(player).mintWithVoucher(playerAddr, "typhon", 205n, now + 3600,
      await voucher(playerAddr, "typhon", 205n, now + 3600), { value: 1n }));

  // burn authorization
  await expectRevert("burn by stranger", nft.connect(other).burn(1));
  await (await nft.connect(player).approve(otherAddr, 1)).wait();
  await expectRevert("burn by approved address", nft.connect(other).burn(1));
  await (await nft.connect(player).setApprovalForAll(otherAddr, true)).wait();
  await expectRevert("burn by operator", nft.connect(other).burn(2));
  await expectRevert("burn by contract owner (not token owner)", nft.connect(deployer).burn(1));
  await expectRevert("burn nonexistent token", nft.connect(player).burn(999));
  check("tokens intact after failed burns", (await nft.totalSupply()) === 4n &&
    (await nft.ownerOf(1)) === playerAddr);

  // transfer (marketplace escrow path), then new owner can burn
  await (await nft.connect(player).transferFrom(playerAddr, otherAddr, 4)).wait();
  check("transferFrom works", (await nft.ownerOf(4)) === otherAddr);
  await expectRevert("old owner cannot burn after transfer", nft.connect(player).burn(4));

  // owner burn + events + cleared state
  const burnRc = await (await nft.connect(player).burn(1)).wait();
  console.log("burn gasUsed:", burnRc.gasUsed.toString());
  const evs = burnRc.logs.map((l) => { try { return nft.interface.parseLog(l); } catch { return null; } }).filter(Boolean);
  const transferEv = evs.find((e) => e.name === "Transfer");
  const burnedEv = evs.find((e) => e.name === "Burned");
  check("burn tx success + Transfer(owner,0,1)",
    burnRc.status === 1 && transferEv && transferEv.args.from === playerAddr &&
    transferEv.args.to === ethers.ZeroAddress && transferEv.args.tokenId === 1n);
  check("Burned(owner,1,typhon) event",
    !!burnedEv && burnedEv.args.owner === playerAddr && burnedEv.args.tokenId === 1n &&
    burnedEv.args.cardId === "typhon");
  await expectRevert("ownerOf(1) reverts after burn", nft.ownerOf(1));
  await expectRevert("double burn reverts", nft.connect(player).burn(1));
  check("balance/supply after burn: player=2 supply=3 minted=4 burned=1",
    (await nft.balanceOf(playerAddr)) === 2n && (await nft.totalSupply()) === 3n &&
    (await nft.totalMinted()) === 4n && (await nft.burnedCount()) === 1n);

  // tokenId never reused
  const sig5 = await voucher(playerAddr, "omegaforge", 300n, now + 3600);
  await (await nft.connect(player).mintWithVoucher(playerAddr, "omegaforge", 300n, now + 3600, sig5)).wait();
  check("next mint tokenId 5 (burned 1 not reused)", (await nft.ownerOf(5)) === playerAddr &&
    (await nft.totalMinted()) === 5n && (await nft.totalSupply()) === 4n);

  await expectRevert("non-owner setSigner", nft.connect(player).setSigner(otherAddr));
  await expectRevert("non-owner setBaseURI", nft.connect(player).setBaseURI("https://evil.example/"));

  console.log(`\nRESULT: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
