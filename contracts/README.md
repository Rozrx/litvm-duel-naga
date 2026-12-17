# LiteForge Duel Arena UR NFT — LitVM LiteForge testnet

- Contract: `LiteForgeDuelNFT.sol` (ERC-721, 6 UR cards, free voucher mint,
  no owner drain/pause/burn; owner can only rotate signer + base URI).
- Chain: LitVM LiteForge testnet, chain ID 4441, gas zkLTC.
  RPC `https://rpc.testnet.liteforge.zeeve.net/`,
  explorer `https://explorer.testnet.liteforge.zeeve.net`,
  faucet `https://faucet.testnet.liteforge.zeeve.net/` (0.05 zkLTC / 24h).
- Metadata: `../metadata/<cardId>.json`, served at
  `https://liteforge-duel-arena.pages.dev/metadata/<cardId>.json`.
- Server config single source of truth: top of `functions/api/[[route]].js`
  (`COMBINE_REQUIRED`, `COMBINE_COST`, `COMBINE_ODDS`, `CONTRACT_ADDRESS`).
  Frontend reads it from `GET /api/config`. Changing combine 10 -> 50 is
  the one `COMBINE_REQUIRED` value.
- Voucher signer private key lives ONLY in D1 table `secrets`
  (key `voucher_signer_key`); public address under `voucher_signer_address`.
  For mainnet, move it to a Cloudflare Pages secret env var.
- Tests (tooling installed outside the repo):
  `NODE_PATH=~/workspace/litvm-tools/node_modules node test/contract-test.js`
  `NODE_PATH=~/workspace/litvm-tools/node_modules node test/server-e2e.js`
- Deploy: constructor(signerAddress, "https://liteforge-duel-arena.pages.dev/metadata/"),
  then set `CONTRACT_ADDRESS` in the API file and push (push = Pages deploy).
  Do not push the frontend before the contract is deployed.
