# Draft appeal — MetaMask / Blockaid false positive
# DO NOT SEND without Bos approval

Subject: False positive — liteforge-duel-arena.pages.dev flagged as dangerous site (LiteForge testnet game, chain 4441)

Hello MetaMask / Blockaid team,

I am requesting a manual review of a false-positive "dangerous site / high-risk request" warning shown by MetaMask Mobile for our site:

- Site: https://liteforge-duel-arena.pages.dev
- Project: LiteForge Duel Arena — an original browser trading-card game
- Network: LiteForge testnet (LitVM), chain ID 4441
- Official X: https://x.com/Playlitforge
- Source code: https://github.com/Rozrx/liteforge-duel-arena
- Contact: japanrozrx@gmail.com

What the site does:
- Free-to-play card game on a public testnet. No real funds are involved; the gas token (zkLTC) is a free testnet faucet token.
- Wallet linking uses a plain personal_sign message that states the account name, wallet address, chain ID and a nonce. It grants no token allowance and moves no assets.
- The optional NFT gacha asks for a plain native-token transfer of an exact, user-confirmed amount (0.01 / 0.05 / 0.10 zkLTC testnet) to the project treasury address shown in the confirmation screen. There are no unlimited approvals, no setApprovalForAll requests, no permit signatures, and the site never asks for a seed phrase or private key.

Contracts (source verified on the LiteForge explorer):
- NFT v1: 0x82867295C582e14AaE15e4dBc60BdE340B226B09
- Dragon NFT: 0x0b665C05d30d44ecD9346f211927557B610a69b0
- Mecha NFT: 0x70243FbEf21a3F756eB49d70171688478B7726ea
- AEGIS testnet token (fixed supply, no mint function): 0x211cA1aa9c5eB62CEC0561f9c4c7688B7320deD9
- Explorer: https://explorer.testnet.liteforge.zeeve.net

Why we believe this is a false positive:
- The warning appears even for the harmless personal_sign wallet-link message.
- We understand shared *.pages.dev subdomains are frequently abused by phishing kits, and a similar pages.dev project reported that MetaMask's dApp scan returned BLOCK even for pages.dev subdomains that do not exist, which suggests a namespace-level signal rather than behaviour of this specific site.
- This project does not impersonate any wallet, exchange or established brand.

Please review and remove the dangerous-site classification for liteforge-duel-arena.pages.dev, or tell us which specific signal triggered it so we can fix it. We are happy to provide screenshots, transaction hashes, or proof of site ownership.

Thank you for your time.
LiteForge Duel Arena team
