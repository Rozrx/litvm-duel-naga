# LiteForge Duel Arena — Server Economy (owner decisions, 2026-12-17)

Security first. Balances (Gems/Coin/$AEGIS) and card ownership are
server-authoritative in D1 (`economy`, `cards_owned`, append-only
`transactions` ledger). The client state blob is a display mirror plus
non-economy progress (deck layout, settings, profile). `PUT /api/state`
ignores every economy field.

## AEGIS (fixed supply, closed loop)
- Total supply fixed: **10,000,000,000 AEGIS, no mint after deploy**.
  Token contract not deployed yet; game ledger is pool-based so it
  reconciles to that supply.
- Allocation: 40% ecosystem/reward pool, 25% prediction pool,
  15% locked liquidity, 10% treasury reserve, 10% team/dev vesting
  (locked). Pools are separate rows in `aegis_pools`, never negative,
  never over cap.
- Holder grant: 500 AEGIS once per account on first confirmed on-chain
  NFT, from ecosystem pool.
- NFT burn LIVE (2026-12-17): 1 NFT = 10,000 AEGIS from ecosystem pool
  into the in-game ledger balance (testnet; on-chain AEGIS withdrawal
  is a later stage). Dragon NFT burns via `burn(tokenId)` on LFDRAGON
  `0x0b665C05d30d44ecD9346f211927557B610a69b0`; v1 NFT (no burn fn) is
  transferred to the dead address `0x000000000000000000000000000000000000dEaD`.
  Server verifies the burn tx on-chain (chain, sender = linked wallet,
  contract, tokenId, cardId), once per (contract, tokenId) forever
  (`nft_burn_claims_v2`; tokenIds collide across the two contracts).
  Combine + NFT Gacha cover all 9 UR: 6 on v1, 3 dragons on LFDRAGON,
  vouchers issued/verified against the card's own contract.
- Prediction fee 5% stays in the pool. Lost holder stakes stay in the
  prediction pool.

## Exchange
- 100 Gems = 5 Coin, 10% fee burned, max 1,000 Gems/day/account. Owner decision 2026-12-19: Coin stays scarce for premium gacha.
- **Free Coin cap 50/day/account across ALL free sources** (owner 2026-12-19): duel/PvP/BOT rewards, daily mission chest, Gems exchange, legacy prediction Coin bonus. Exchange is rejected (no Gems burned) when the cap cannot pay the full 5 Coin. Not counted: one-time 50 welcome Coin, selling $AEGIS (an asset), pari-mutuel prediction payouts (player stakes), refunds.
- 10 AEGIS = 50 Coin (better than free exchange, by design).
- All rates are single server constants, exposed via `GET /api/config`.

## Duplicate burn -> Gems (Bos 18 Des)
- Dedicated Burn menu (Collection > Burn tab): NFT cards + duplicate
  normal cards in one place.
- Normal duplicates: copies ABOVE 3 burn for **Gems only**
  (R +10 / SR +50 / UR +200 per excess copy, owner-approved), server-authoritative
  (`POST /api/econ/burn-duplicates`, guarded update can never drop a
  card below 3, ledger kind `dupe_burn`). **Daily cap 500 Gems/day**
  (Bos 19 Des): payout reserved atomically (CAS) before cards burn, so
  concurrent requests cannot pierce it; burn is partial — only copies
  that fit today's remaining cap burn (R -> SR -> UR order, UR Combine
  material burns last), the rest stay for tomorrow. NFT burn is separate:
  still 10,000 AEGIS.

## Combine -> NFT
- 10 copies of the same UR card + 75 Coin, **25% success odds**
  (owner locked 2026-12-17; guaranteed-success proposal rejected).
- `COMBINE_REQUIRED` / `COMBINE_COST` / `COMBINE_ODDS` are single
  server constants; owner may change combine count to 50 later.

## Earn paths (all server-decided)
- Packs: server RNG, Coin only (Single 17, Booster Box 150, Premium
  Pack 30, Premium Box 400). Rates (owner 2026-12-19): normal
  UR 2% / SR 25% / R 73%; premium UR 15% / SR 45% / R 40%
  (Premium Box last card UR guaranteed, normal Box SR+ guaranteed).
- **UR pity (owner 2026-12-18):** per-account server counter of Coin
  packs opened without a UR (Single = 1, Box = 10). At 30, the next
  Coin pack/box guarantees a UR; any UR resets the counter to 0.
  NFT (zkLTC) gacha does not count and is unchanged.
- Duel (cut by owner 2026-12-19, Gems/Coin were too easy): Casual/Story
  win +100 Gems/+3 Coin, lose +30/+1, no RP, 30s cooldown, 15 rewarded
  duels/day cap. Ranked PvP same Gems/Coin + RP win +40/lose +10,
  15 rewarded matches/day; server BOT win +50/+2, lose +15/+0, no RP.
- Story: sequential first-clear only, rewards 200/250/300/400/500/800.
  Once all chapters are complete, Story replay duels pay **no Gems or
  Coin** (owner 2026-12-19), do not consume the rewarded-duel daily cap
  or cooldown, and do not advance duel/win missions.
- Daily missions (cut 2026-12-19): six missions pay 30/40/30/30/30/40
  = 200 Gems, all-claimed chest +100 Gems/+10 Coin — total max
  300 Gems + 10 Coin/day. Server progress/claims.
- Predictions: free players stake **Gems 50-500** on live markets and
  player duels, **Gems 50-100 on AI Duel** (cut 2026-12-19); NFT
  holders stake $AEGIS 10-500 and win token back + pool profit +
  **Gems bonus 2x stake (Fusion NFT 4x), capped at 500 bonus
  Gems/day/account** across all prediction types (cut 2026-12-19).
  Live markets + player duels are pari-mutuel server escrow, 5% fee
  on profit only, one position per market. Legacy positions settle
  exactly as placed (`currency`/`bonus_currency` recorded).
- Marketplace: server escrow listings (UR 350 / SR 140 / R 50 Gems).
  Public MQTT market removed.
- NFT Marketplace LIVE (2026-12-17, testnet escrow — custodial, NOT
  trustless; UI says so): players list v1/LFDRAGON UR NFTs for AEGIS
  (in-game ledger balance, consistent with burn payouts) or zkLTC
  (plain transfer to escrow, RPC-verified like the gacha). Why escrow
  and not a marketplace contract: a ledger-AEGIS price cannot settle
  atomically in a contract, so a contract would still need a server
  release key — same custody plus approval risk. This design uses NO
  approvals at all: seller plain-transferFrom's the NFT to the
  dedicated escrow wallet `0xccd5285CE6b72a5736CfDfbBBaD310D8FeEd5A1A`
  (key only in D1 `secrets.market_escrow_key`, separate from the
  voucher signer), server verifies ownerOf/cardOf/Transfer log, buyer
  pays, server releases the NFT to the buyer's linked wallet and pays
  the seller minus the **5% market fee** (`NFT_MARKET_FEE_PCT`, single
  server constant; AEGIS fee returns to the ecosystem pool, zkLTC fee
  stays in the escrow pool). While listed the NFT cannot be burned or
  double-sold (seller no longer owns it on-chain; one active listing
  per NFT enforced by partial unique index). zkLTC listings reserve
  for one buyer (15 min) so two buyers cannot both pay. Cancel returns
  the NFT from escrow. Every step is in `nft_market_listings` (v10
  additive) + the append-only ledger; settlement steps are recorded
  and idempotent (retry can never double-pay). Mainnet should move to
  a marketplace contract with exact-token approval.
- Paid NFT gacha LIVE (testnet): Box 0.10 zkLTC (100% NFT), Single
  0.01 (5%), Direct 0.05 (20%) — owner price cut 2026-12-17 20:38 WIB,
  all series incl. dragon, odds unchanged. Server order + exact-value
  zkLTC transfer to treasury verified by RPC before RNG/voucher; unpaid
  orders at an old price expire and cannot be paid. It must never grant
  cards/NFT/AEGIS for free.
- Welcome Gems: 1,000 (not yet owner-approved, unchanged).

## Migration
Pre-v4 accounts snapshot their existing balance/cards into the server
tables on first login — nothing lost or reduced. Legacy local-save
import is one-time and only for accounts created before the v4
migration, so forged local saves cannot farm new accounts.
