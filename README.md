# StockGate — Evidence-Gated Tokenized-Stock Trading for AI Agents

**Base Stocks Maxxing Season · Agentic Stock Finance track**

An AI agent with a wallet can buy tokenized stocks on Base. StockGate makes
sure it only buys when the trade is backed by verifiable evidence, priced
sanely, inside the owner's budgets, and approved when it is large.

Every trade intent passes a pre-trade verification gate that records one of
three decisions onchain:

- **ALLOW** — evidence bundle intact, venue price within tolerance of the
  evidence reference price, budgets respected → the trade executes.
- **REVIEW** — thin evidence, a large notional, or the daily cap → USDC
  stays in escrow until the owner approves or rejects.
- **BLOCK** — missing/duplicate/reused evidence, cap breaches, price
  deviation, or a non-allowlisted token → USDC refunds immediately.

Each decision writes a receipt whose hash chains to the previous one, so the
audit trail cannot be quietly rewritten.

## How it works

1. **Evidence (offchain agent).** For each intent the agent builds an
   evidence bundle from live, verifiable sources (see the table below).
   Each item is hashed into an evidence ID; the bundle digest is submitted
   with the intent. If API NAV and Chainlink disagree beyond tolerance the
   bundle is marked contradictory and a verifier can flag it onchain.

   | Kind | What it records | Required |
   |---|---|---|
   | `api-nav` | Coinbase Tokenized Stocks API record (`nav_price`, multiplier, supply, pause state) — public, read-only, no key: `https://api.coinbase.com/v1/tokenized-stocks` | yes |
   | `chainlink-feed` | Chainlink NAV feed answer read onchain from Base mainnet (read-only `eth_call`) | when a feed is listed for the token |
   | `quote-check` | Venue quote vs evidence reference price (deviation in bps) | yes |
   | `risk-check` | Notional vs the agent's policy caps (per-trade, per-symbol, daily, approval threshold) | yes |
   | `navigator-verdict` | Optional read-only [NAVigator](https://github.com/DeepFriedDog/NAVigator) Ed25519-signed swap-guard verdict for the token/notional (`GET /api/guard?token=&side=buy&sizeUsd=&signed=1`). Stores a normalized summary (verdict, `sig`, `keyId`) **and** the complete signed response payload so a verifier can recompute `sha256` and check the Ed25519 signature. Public key: `https://navigator-stocks.up.railway.app/.well-known/navigator-report-key.json`. Off unless `NAVIGATOR_EVIDENCE_ENABLED=true`; unreachable/timeout **fails open** with a warning so existing runs never break. | no |
2. **Gate (onchain).** `StockGate` escrows the USDC, checks evidence
   integrity (count, digest, duplicates, reuse), hard caps (per-trade,
   per-symbol cumulative — split orders still add up), price sanity (AMM
   quote vs evidence reference price within policy bps), then soft rules
   (minimum evidence, owner-approval threshold, rolling 24h daily cap).
3. **Execution.** ALLOW intents fill immediately through the venue; fills go
   straight to the agent wallet. The gate never custodies stock tokens and
   has no withdrawal function: escrowed USDC can only become the agent's
   trade or return to the agent.

## What is real, what is testnet

- **Real data:** evidence bundles use live Coinbase-issued tokenized stock
  records (236 live tokens at last run) and live Chainlink NAV feeds on Base
  mainnet, read-only.
- **Testnet execution:** Base Sepolia runs mock B20-style stock tokens seeded
  at the live NAV prices plus a constant-price venue. The contest rules
  state testnet submissions are not judged less favorably, and no purchase,
  wallet funding or token holding is required to enter. The gate logic is
  venue-agnostic: point `IStockAMM` at a real Base venue and the same policy
  engine governs mainnet flow.
- **Lineage:** StockGate adapts SpendGate (evidence-gated stablecoin
  payments, Aevum Builder Challenge #1) from payments to stock trades:
  payee allowlist → token allowlist, purchase cap → per-symbol cap, plus a
  new price-deviation rule that payments never needed.

## Live on Base Sepolia (2026-12-09)

- **StockGate:** [`0xD982083ea3ae470DEF884f74DcccAFd48Be39497`](https://sepolia.basescan.org/address/0xD982083ea3ae470DEF884f74DcccAFd48Be39497)
- **Dashboard:** https://bearbaba.github.io/base-stocks-maxxing/dashboard/ (reads the contract directly; "Verify a decision" recomputes any intent's receipt hash in the browser and checks the chain — try `?intent=5`, the split order the gate BLOCKed). Paid-evidence design sketch: `dashboard/x402.html` with a live sample bundle in `dashboard/evidence-sample.json`.
- **Evidence:** `docs/DEMO_EVIDENCE.md` — 9-scenario demo loop on Sepolia (11 decision rows) with tx hashes; `docs/TRACTION.md` — scheduled agent intents with fresh live-NAV evidence.
- Mock venue + stock tokens are seeded at live NAV (ANTc $115.345, CRCLc $46.30, TSLAc $361.815, GOOGLc $283.83, SNDKc $707.99 at deploy). Full addresses in `deployments/84532.json`.

## Built during Stocks Maxxing vs reused

- **New in this contest (05/11–12/12/2026 window):** `StockGate.sol` (stock-trade policy engine with the price-deviation rule, per-symbol cumulative cap and receipt chain), `MockStockToken`/`MockStockAMM`, the Coinbase Tokenized Stocks + Chainlink NAV evidence agent (`agent/evidence.js`), deploy/demo/traction scripts, the Sepolia deployment and the dashboard.
- **Reused from the author's prior work:** the evidence-gating pattern (distinct evidence IDs, digest integrity, ALLOW/REVIEW/BLOCK with owner approval and escrow) from SpendGate/SpendProof, adapted from stablecoin payments to stock trades. No third-party code is copied; OpenZeppelin-style interfaces are minimal local definitions.

## Run it

```bash
npm test                                   # 27 contract tests + evidence-builder coverage
node agent/evidence.js                     # live evidence demo vs Coinbase API + Chainlink
# optional 5th evidence kind (fail-open if NAVigator is unreachable):
# NAVIGATOR_EVIDENCE_ENABLED=true node agent/evidence.js
npx hardhat node                           # local chain (separate terminal)
npx hardhat run scripts/deploy.js --network localhost
npx hardhat run scripts/demo-loop.js --network localhost   # writes docs/DEMO_EVIDENCE.md
npx hardhat run scripts/deploy.js --network baseSepolia    # needs faucet ETH on the testnet wallets
```

## Layout

- `contracts/StockGate.sol` — the gate (policy engine, escrow, receipt chain)
- `contracts/MockStockToken.sol` — B20-style mock stock token (ERC-8056 multiplier surface)
- `contracts/MockStockAMM.sol` — constant-price testnet venue
- `contracts/MockUSD.sol` — 6-decimal test USDC
- `agent/evidence.js` — evidence bundle builder (Coinbase API + Chainlink + optional NAVigator signed verdict)
- `scripts/deploy.js`, `scripts/demo-loop.js` — deploy + 9-scenario demo
- `test/stockgate.test.js` — 27 contract tests covering every decision path plus edge cases, and evidence-builder tests for the optional `navigator-verdict` kind (enabled/mocked and disabled/fail-open)
- `docs/DEMO_EVIDENCE.md` — latest demo run with tx hashes

## Safety notes

- Testnet only in this repo state; no mainnet transactions are sent.
- StockGate is a verification layer, not a broker: it does not offer
  securities, enable US-user trading, or promise returns. Tokenized stocks
  referenced are Coinbase-issued certificates; holding a token is not
  direct share ownership and carries no voting rights.
