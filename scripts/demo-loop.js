const { ethers } = require("hardhat");
const fs = require("fs");
const path = require("path");
const { listTokens, navFeeds, readFeed, buildBundle } = require("../agent/evidence");

const U = (n) => ethers.parseUnits(String(n), 6);
const DECISIONS = ["NONE", "ALLOW", "REVIEW", "BLOCK"];
const REASONS = [
  "NONE", "OK", "INSUFFICIENT_EVIDENCE", "OWNER_APPROVAL_REQUIRED", "DAILY_CAP_REVIEW",
  "EVIDENCE_CONTRADICTION", "NO_EVIDENCE", "EVIDENCE_DIGEST_MISMATCH", "DUPLICATE_EVIDENCE",
  "EVIDENCE_REUSED", "OVER_TRADE_CAP", "OVER_SYMBOL_CAP", "PRICE_DEVIATION",
  "TOKEN_NOT_ALLOWLISTED", "OWNER_APPROVED", "OWNER_REJECTED", "REVIEW_EXPIRED",
];

/**
 * Demo loop: the agent fetches live price evidence for real Coinbase
 * tokenized stocks, builds an evidence bundle per intent, and submits
 * intents to StockGate. Scenarios cover every decision path:
 *   1. clean ALLOW buy
 *   2. ALLOW buy on a second symbol
 *   3. split-order attack -> BLOCK OVER_SYMBOL_CAP
 *   4. stale price evidence -> BLOCK PRICE_DEVIATION
 *   5. thin evidence -> REVIEW -> owner approves -> executes
 *   6. large intent -> REVIEW OWNER_APPROVAL_REQUIRED -> owner rejects
 *   7. duplicate evidence -> BLOCK
 * Writes docs/DEMO_EVIDENCE.md with tx hashes and the receipt chain.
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

  const tokens = await listTokens();
  const feeds = await navFeeds();
  const policy = { perTradeCap: 500, symbolCap: 800, dailyCap: 1000, approvalThreshold: 300 };
  const symbols = Object.keys(dep.stocks).slice(0, 3);
  const rows = [];
  let nonce = 0;

  async function bundleFor(symbol, notionalUsd, tweak = {}) {
    const rec = tokens.find((t) => t.symbol === symbol) || { symbol, contract_address: dep.stocks[symbol].realToken, nav_price: dep.stocks[symbol].nav, multiplier: 1 };
    const mock = dep.stocks[symbol].mock;
    const venuePrice = Number(await amm.price(mock)) / 1e6;
    const quoteOut = Number(await amm.quote(mock, U(notionalUsd))) / 1e18;
    let feedPriceUsd = null;
    const feedAddr = rec.contract_address && feeds.get(rec.contract_address.toLowerCase());
    if (feedAddr) {
      try { feedPriceUsd = (await readFeed(feedAddr)).price; } catch { /* feed optional */ }
    }
    const bundle = await buildBundle(rec, {
      notionalUsd,
      quoteOut,
      venuePriceUsd: tweak.venuePriceUsd ?? venuePrice,
      feedPriceUsd,
      policy,
    });
    if (tweak.refPriceUsd) bundle.refPrice = Math.round(tweak.refPriceUsd * 1e6);
    if (tweak.dropItems) {
      bundle.evidenceIds = bundle.evidenceIds.slice(0, tweak.dropItems);
      const { digestOf } = require("../agent/evidence");
      bundle.digest = digestOf(bundle.evidenceIds);
    }
    if (tweak.duplicate) {
      bundle.evidenceIds = [bundle.evidenceIds[0], bundle.evidenceIds[0], bundle.evidenceIds[1]];
      const { digestOf } = require("../agent/evidence");
      bundle.digest = digestOf(bundle.evidenceIds);
    }
    // Make evidence unique per run so re-runs do not collide with spent IDs.
    if (!tweak.duplicate && !tweak.reuse) {
      const { evId, digestOf } = require("../agent/evidence");
      bundle.evidenceIds = bundle.evidenceIds.map((id, i) => evId(`${id}:run${Date.now()}:${nonce}:${i}`));
      bundle.digest = digestOf(bundle.evidenceIds);
    }
    nonce++;
    return bundle;
  }

  async function submit(symbol, notionalUsd, tweak, label) {
    const b = await bundleFor(symbol, notionalUsd, tweak);
    const tx = await agentGate.submitIntent(dep.stocks[symbol].mock, b.notional, b.refPrice, b.evidenceIds, b.digest);
    const rc = await tx.wait();
    const id = (await gate.nextIntentId()) - 1n;
    const it = await gate.getIntent(id);
    const row = {
      label, symbol, notionalUsd,
      decision: DECISIONS[Number(it.decision)],
      reason: REASONS[Number(it.reason)],
      filled: Number(it.filledOut) / 1e18,
      tx: rc.hash,
      receipt: it.receiptHash,
      evidence: b.items.map((i) => i.kind).join("+"),
      contradictory: b.contradictory,
    };
    rows.push(row);
    console.log(`#${id} ${label}: ${row.decision}/${row.reason} filled=${row.filled} tx=${rc.hash.slice(0, 14)}...`);
    return id;
  }

  const [s0, s1, s2] = symbols;
  await submit(s0, 100, {}, "Clean buy, full evidence");
  await submit(s1, 120, {}, "Clean buy, second symbol");
  // Split-order attack on s0: 100 already spent; two 300s (approve each), then one more 300 must BLOCK.
  const a = await submit(s0, 300, {}, "Split order 1/3 (REVIEW: approval)");
  await (await gate.approveIntent(a, { gasLimit: 300000 })).wait();
  const bId = await submit(s0, 300, {}, "Split order 2/3 (REVIEW: approval)");
  await (await gate.approveIntent(bId, { gasLimit: 300000 })).wait();
  await submit(s0, 300, {}, "Split order 3/3 (expect BLOCK symbol cap)");
  // Stale price evidence: agent claims a reference 10% below venue.
  const venue0 = Number(await amm.price(dep.stocks[s0].mock)) / 1e6;
  await submit(s0, 50, { refPriceUsd: venue0 * 0.9 }, "Stale price evidence (expect BLOCK deviation)");
  // Thin evidence -> REVIEW -> approve.
  const thin = await submit(s2, 80, { dropItems: 2 }, "Thin evidence (expect REVIEW)");
  await (await gate.approveIntent(thin, { gasLimit: 300000 })).wait();
  rows.push({ label: "Owner approved thin-evidence intent", symbol: s2, notionalUsd: 80, decision: "ALLOW", reason: "OWNER_APPROVED", filled: Number((await gate.getIntent(thin)).filledOut) / 1e18, tx: "-", receipt: (await gate.getIntent(thin)).receiptHash, evidence: "-", contradictory: false });
  // Large intent -> REVIEW -> reject.
  const big = await submit(s1, 400, {}, "Large intent (expect REVIEW approval)");
  const rejectRc = await (await gate.rejectIntent(big, { gasLimit: 300000 })).wait();
  rows.push({ label: "Owner rejected large intent", symbol: s1, notionalUsd: 400, decision: "BLOCK", reason: "OWNER_REJECTED", filled: 0, tx: rejectRc.hash, receipt: (await gate.getIntent(big)).receiptHash, evidence: "-", contradictory: false });
  // Duplicate evidence -> BLOCK.
  await submit(s2, 60, { duplicate: true }, "Duplicate evidence (expect BLOCK)");

  const head = await gate.lastReceiptHash();
  const md = [
    "# StockGate demo evidence",
    "",
    `Run: ${new Date().toISOString()} · chainId ${net.chainId} · gate ${dep.gate}`,
    "",
    "| # | Scenario | Symbol | Notional (USDC) | Decision | Reason | Filled (shares) | Tx |",
    "|---|----------|--------|----------------:|----------|--------|---------------:|----|",
    ...rows.map((r, i) => `| ${i + 1} | ${r.label} | ${r.symbol} | ${r.notionalUsd} | ${r.decision} | ${r.reason} | ${r.filled} | ${r.tx} |`),
    "",
    `Receipt chain head: ${head}`,
    "",
    "Evidence bundles are built from live Coinbase Tokenized Stocks API records",
    "plus Chainlink NAV feed reads on Base mainnet (read-only). Execution on",
    "Base Sepolia uses mock stock tokens seeded at the live NAV prices.",
    "",
  ].join("\n");
  const docsDir = path.join(__dirname, "..", "docs");
  fs.mkdirSync(docsDir, { recursive: true });
  fs.writeFileSync(path.join(docsDir, "DEMO_EVIDENCE.md"), md);
  console.log(`Wrote docs/DEMO_EVIDENCE.md (${rows.length} rows), receipt head ${head}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
