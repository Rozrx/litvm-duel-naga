/* Local contract test: compile with solc, deploy to in-process ganache,
   exercise voucher mint paths. Run with NODE_PATH pointing at a folder
   that has ethers+solc+ganache installed (kept OUT of this repo):
     NODE_PATH=~/workspace/litvm-tools/node_modules node test/contract-test.js
*/
const fs = require("fs");
const path = require("path");
const solc = require("solc");
const ganache = require("ganache");
const { ethers } = require("ethers");

const SRC = fs.readFileSync(path.join(__dirname, "..", "contracts", "LiteForgeDuelNFT.sol"), "utf8");

function compile() {
  const input = {
    language: "Solidity",
    sources: { "LiteForgeDuelNFT.sol": { content: SRC } },
    settings: {
      evmVersion: "shanghai",
      optimizer: { enabled: true, runs: 200 },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } },
    },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((e) => e.severity === "error");
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join("\n"));
  const c = out.contracts["LiteForgeDuelNFT.sol"].LiteForgeDuelNFT;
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
  console.log("compile ok, creation bytecode bytes:", (bytecode.length - 2) / 2,
              "runtime bytes:", (deployed.length - 2) / 2);
  check("no drain/withdraw/pause/burn in ABI",
    !abi.some((x) => /drain|withdraw|pause|burn|rescue|sweep/i.test(x.name || "")));

  const provider = new ethers.BrowserProvider(ganache.provider({ logging: { quiet: true } }));
  const deployer = await provider.getSigner(0);
  const player = await provider.getSigner(1);
  const other = await provider.getSigner(2);
  const signerWallet = ethers.Wallet.createRandom(); // server voucher signer (test only)
  const chainId = Number((await provider.getNetwork()).chainId);

  const factory = new ethers.ContractFactory(abi, bytecode, deployer);
  const nft = await factory.deploy(signerWallet.address,
    "https://liteforge-duel-arena.pages.dev/metadata/");
  await nft.waitForDeployment();
  const addr = await nft.getAddress();
  console.log("local deploy:", addr, "chainId:", chainId);
  check("name/symbol", (await nft.name()) === "LiteForge Duel Arena UR" && (await nft.symbol()) === "LFDUEL");
  check("supports ERC721+Metadata+165",
    await nft.supportsInterface("0x80ac58cd") && await nft.supportsInterface("0x5b5e139f") &&
    await nft.supportsInterface("0x01ffc9a7") && !(await nft.supportsInterface("0xdeadbeef")));

  async function voucher(to, cardId, nonce, expiry, wallet = signerWallet) {
    const digest = ethers.solidityPackedKeccak256(
      ["address", "uint256", "address", "bytes32", "uint256", "uint256"],
      [addr, chainId, to, ethers.keccak256(ethers.toUtf8Bytes(cardId)), nonce, expiry]);
    const sig = await wallet.signMessage(ethers.getBytes(digest));
    return sig;
  }
  const now = Math.floor(Date.now() / 1000);
  const playerAddr = await player.getAddress();
  const otherAddr = await other.getAddress();

  // 1. valid voucher mints, value 0
  const sig1 = await voucher(playerAddr, "hydra", 111n, now + 3600);
  const tx1 = await nft.connect(player).mintWithVoucher(playerAddr, "hydra", 111n, now + 3600, sig1, { value: 0 });
  const rc1 = await tx1.wait();
  check("valid voucher mint tx success", rc1.status === 1);
  console.log("mint gasUsed:", rc1.gasUsed.toString());
  check("ownerOf(1)=player", (await nft.ownerOf(1)) === playerAddr);
  check("balanceOf(player)=1", (await nft.balanceOf(playerAddr)) === 1n);
  check("cardOf(1)=hydra", (await nft.cardOf(1)) === "hydra");
  check("tokenURI(1)", (await nft.tokenURI(1)) ===
    "https://liteforge-duel-arena.pages.dev/metadata/hydra.json");

  // 2. replay same voucher/nonce reverts
  await expectRevert("replay nonce",
    nft.connect(player).mintWithVoucher(playerAddr, "hydra", 111n, now + 3600, sig1));

  // 3. wrong wallet: voucher bound to player, submitted for other
  await expectRevert("voucher for other wallet",
    nft.connect(other).mintWithVoucher(otherAddr, "hydra", 222n, now + 3600,
      await voucher(playerAddr, "hydra", 222n, now + 3600)));

  // 4. expired voucher
  await expectRevert("expired voucher",
    nft.connect(player).mintWithVoucher(playerAddr, "zeus", 333n, now - 10,
      await voucher(playerAddr, "zeus", 333n, now - 10)));

  // 5. wrong signer
  const impostor = ethers.Wallet.createRandom();
  await expectRevert("wrong signer",
    nft.connect(player).mintWithVoucher(playerAddr, "zeus", 444n, now + 3600,
      await voucher(playerAddr, "zeus", 444n, now + 3600, impostor)));

  // 6. tampered cardId (sig for hydra, mint zeus)
  await expectRevert("tampered cardId",
    nft.connect(player).mintWithVoucher(playerAddr, "zeus", 555n, now + 3600,
      await voucher(playerAddr, "hydra", 555n, now + 3600)));

  // 7. unknown card even with valid signer
  await expectRevert("unknown card",
    nft.connect(player).mintWithVoucher(playerAddr, "pegasus", 666n, now + 3600,
      await voucher(playerAddr, "pegasus", 666n, now + 3600)));

  // 8. second valid mint (different card/nonce), tokenId increments
  const sig2 = await voucher(playerAddr, "zeus", 777n, now + 3600);
  await (await nft.connect(other).mintWithVoucher(playerAddr, "zeus", 777n, now + 3600, sig2)).wait();
  check("second mint tokenId 2 owner player", (await nft.ownerOf(2)) === playerAddr);
  check("totalSupply=2", (await nft.totalSupply()) === 2n);

  // 9. transfer works, owner cannot seize
  await (await nft.connect(player).transferFrom(playerAddr, otherAddr, 2)).wait();
  check("transferFrom works", (await nft.ownerOf(2)) === otherAddr);
  await expectRevert("owner cannot transfer player token",
    nft.connect(deployer).transferFrom(playerAddr, await deployer.getAddress(), 1));
  await expectRevert("non-owner setSigner",
    nft.connect(player).setSigner(otherAddr));

  // deploy gas estimate for testnet budgeting
  const deployTx = await factory.getDeployTransaction(signerWallet.address,
    "https://liteforge-duel-arena.pages.dev/metadata/");
  const est = await provider.estimateGas({ ...deployTx, from: await deployer.getAddress() });
  console.log("deploy gas estimate:", est.toString());

  console.log(`\nRESULT: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
