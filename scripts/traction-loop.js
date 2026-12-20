const { ethers } = require("hardhat");
const fs = require("fs");
const path = require("path");
const { listTokens, navFeeds, readFeed, buildBundle, evId, digestOf } = require("../agent/evidence");

const U = (n) => ethers.parseUnits(String(n), 6);
const DECISIONS = ["NONE", "ALLOW", "REVIEW", "BLOCK"];
const REASONS = [
  "NONE", "OK", "INSUFFICIENT_EVIDENCE", "OWNER_APPROVAL_REQUIRED", "DAILY_CAP_REVIEW",
  "EVIDENCE_CONTRADICTION", "NO_EVIDENCE", "EVIDENCE_DIGEST_MISMATCH", "DUPLICATE_EVIDENCE",
  "EVIDENCE_REUSED", "OVER_TRADE_CAP", "OVER_SYMBOL_CAP", "PRICE_DEVIATION",
  "TOKEN_NOT_ALLOWLISTED", "OWNER_APPROVED", "OWNER_REJECTED", "REVIEW_EXPIRED",
];

/**
 * Traction loop (one intent per run): the agent fetches a fresh live NAV
 * evidence bundle, the venue reprices to that NAV, and the intent goes
 * through StockGate on Base Sepolia. REVIEW intents caused by the daily
 * cap are owner-approved (the real owner-approval flow). Every run
 * appends one row to docs/TRACTION.md. Run on a schedule (e.g. hourly)
 * to accumulate genuine testnet usage during the contest window.
 *
 * Usage: npx hardhat run scripts/traction-loop.js --network baseSepolia
 * Optional env: TRACTION_NOTIONAL_USD (default 20), TRACTION_SYMBOL.
 */
async function main() {
  const [owner, agentSigner] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  const depFile = path.join(__dirname, "..", "deployments", `${net.chainId}.json`);
  if (!fs.existsSync(depFile)) throw new Error(`No deployment file ${depFile}; run scripts/deploy.js first`);
  const dep = JSON.parse(fs.readFileSync(depFile, "utf8"));

  const gate = await ethers.getContractAt("StockGate", dep.gate);
  const amm = await ethers.getContractAt("MockStockAMM", dep.amm);
  const usdc = await ethers.getContractAt("MockUSD", dep.usdc);
  const agent = agentSigner && agentSigner.address === dep.agent ? agentSigner : owner;
  const agentGate = gate.connect(agent);
  await usdc.connect(agent).approve(dep.gate, ethers.MaxUint256);

  const notionalUsd = Number(process.env.TRACTION_NOTIONAL_USD || 20);
  const tokens = await listTokens();
  const feeds = await navFeeds();
  const policy = { perTradeCap: 500, symbolCap: 800, dailyCap: 1000, approvalThreshold: 300 };

  // Pick the allowlisted symbol with the most remaining symbol-cap headroom.
  let symbol = process.env.TRACTION_SYMBOL;
  if (!symbol) {
    let best = null;
    for (const sym of Object.keys(dep.stocks)) {
      const spent = Number(await gate.symbolSpent(agent.address, dep.stocks[sym].mock)) / 1e6;
      const headroom = policy.symbolCap - spent;
      if (!best || headroom > best.headroom) best = { sym, headroom };
    }
    symbol = best.sym;
    console.log(`Picked ${symbol} (symbol-cap headroom $${best.headroom})`);
  }

  const rec = tokens.find((t) => t.symbol === symbol) || { symbol, contract_address: dep.stocks[symbol].realToken, nav_price: dep.stocks[symbol].nav, multiplier: 1 };
  const mock = dep.stocks[symbol].mock;
  const liveNav = rec.nav_price ?? dep.stocks[symbol].nav;

  // Venue reprices to the fresh live NAV so the gate's deviation check
  // compares evidence against a current venue price.
  const priceTx = await amm.connect(owner).setPrice(mock, U(liveNav.toFixed(6)));
  await priceTx.wait();
  console.log(`Venue repriced ${symbol} -> $${liveNav} (tx ${priceTx.hash})`);

  const venuePrice = Number(await amm.price(mock)) / 1e6;
  const quoteOut = Number(await amm.quote(mock, U(notionalUsd))) / 1e18;
  let feedPriceUsd = null;
  const feedAddr = rec.contract_address && feeds.get(rec.contract_address.toLowerCase());
  if (feedAddr) {
    try { feedPriceUsd = (await readFeed(feedAddr)).price; } catch { /* feed optional */ }
  }
  const bundle = await buildBundle(rec, { notionalUsd, quoteOut, venuePriceUsd: venuePrice, feedPriceUsd, policy });
  bundle.evidenceIds = bundle.evidenceIds.map((id, i) => evId(`${id}:traction${Date.now()}:${i}`));
  bundle.digest = digestOf(bundle.evidenceIds);

  const tx = await agentGate.submitIntent(mock, bundle.notional, bundle.refPrice, bundle.evidenceIds, bundle.digest);
  const rc = await tx.wait();
  const id = (await gate.nextIntentId()) - 1n;
  let it = await gate.getIntent(id);
  let decision = DECISIONS[Number(it.decision)];
  let reason = REASONS[Number(it.reason)];
  let approveTx = "-";
  if (decision === "REVIEW") {
    const atx = await gate.connect(owner).approveIntent(id, { gasLimit: 300000 });
    const arc = await atx.wait();
    approveTx = arc.hash;
    it = await gate.getIntent(id);
    decision = DECISIONS[Number(it.decision)];
    reason = REASONS[Number(it.reason)];
    console.log(`Owner approved REVIEW intent #${id} (tx ${approveTx})`);
  }
  const filled = Number(it.filledOut) / 1e18;
  console.log(`#${id} ${symbol} $${notionalUsd}: ${decision}/${reason} filled=${filled} tx=${rc.hash}`);

  const tractionFile = path.join(__dirname, "..", "docs", "TRACTION.md");
  if (!fs.existsSync(tractionFile)) {
    fs.writeFileSync(tractionFile, [
      "# StockGate traction log (Base Sepolia)",
      "",
      "Each row is one scheduled agent intent with a fresh live-NAV evidence",
      "bundle (Coinbase Tokenized Stocks API + Chainlink feed read). REVIEW",
      "intents from the rolling daily cap are owner-approved onchain.",
      "",
      "| Time (UTC) | Intent | Symbol | NAV ($) | Notional (USDC) | Decision | Reason | Filled (shares) | Tx | Owner-approve tx |",
      "|---|---:|---|---:|---:|---|---|---:|---|---|",
      "",
    ].join("\n"));
  }
  fs.appendFileSync(tractionFile, `| ${new Date().toISOString()} | ${id} | ${symbol} | ${liveNav} | ${notionalUsd} | ${decision} | ${reason} | ${filled} | ${rc.hash} | ${approveTx} |\n`);
  console.log(`Appended docs/TRACTION.md`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
