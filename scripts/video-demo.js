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
 * Video demo run (11/12/2026): three live cases on Base Sepolia for the
 * submission video — ALLOW (clean, full evidence), REVIEW (thin evidence
 * -> owner approves -> executes), BLOCK (stale price evidence, deviation).
 * Venue reprices to fresh live NAV first. Writes docs/VIDEO_DEMO_RUN.json
 * with every value the video overlays need, and appends a section to
 * docs/DEMO_EVIDENCE.md.
 */
async function main() {
  const [owner, agentSigner] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  const dep = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployments", `${net.chainId}.json`), "utf8"));
  const gate = await ethers.getContractAt("StockGate", dep.gate);
  const amm = await ethers.getContractAt("MockStockAMM", dep.amm);
  const usdc = await ethers.getContractAt("MockUSD", dep.usdc);
  const agent = agentSigner && agentSigner.address === dep.agent ? agentSigner : owner;
  const agentGate = gate.connect(agent);
  await usdc.connect(agent).approve(dep.gate, ethers.MaxUint256);

  const tokens = await listTokens();
  const feeds = await navFeeds();
  const policy = { perTradeCap: 500, symbolCap: 800, dailyCap: 1000, approvalThreshold: 300 };
  const out = { runAt: new Date().toISOString(), chainId: Number(net.chainId), gate: dep.gate, cases: [] };
  let nonce = 0;

  async function evidenceFor(symbol, notionalUsd) {
    const rec = tokens.find((t) => t.symbol === symbol) || { symbol, contract_address: dep.stocks[symbol].realToken, nav_price: dep.stocks[symbol].nav, multiplier: 1 };
    const mock = dep.stocks[symbol].mock;
    const liveNav = rec.nav_price ?? dep.stocks[symbol].nav;
    const priceTx = await amm.connect(owner).setPrice(mock, U(Number(liveNav).toFixed(6)));
    await priceTx.wait();
    const venuePrice = Number(await amm.price(mock)) / 1e6;
    const quoteOut = Number(await amm.quote(mock, U(notionalUsd))) / 1e18;
    let feedPriceUsd = null, feedAddr = null;
    const fa = rec.contract_address && feeds.get(rec.contract_address.toLowerCase());
    if (fa) { feedAddr = fa; try { feedPriceUsd = (await readFeed(fa)).price; } catch { /* optional */ } }
    const bundle = await buildBundle(rec, { notionalUsd, quoteOut, venuePriceUsd: venuePrice, feedPriceUsd, policy });
    bundle.evidenceIds = bundle.evidenceIds.map((id, i) => evId(`${id}:video${Date.now()}:${nonce}:${i}`));
    bundle.digest = digestOf(bundle.evidenceIds);
    nonce++;
    return { rec, mock, liveNav, venuePrice, quoteOut, feedPriceUsd, feedAddr, bundle, repriceTx: priceTx.hash };
  }

  async function submitCase(label, symbol, notionalUsd, tweak) {
    const e = await evidenceFor(symbol, notionalUsd);
    const b = e.bundle;
    if (tweak.dropItems) { b.evidenceIds = b.evidenceIds.slice(0, tweak.dropItems); b.digest = digestOf(b.evidenceIds); }
    if (tweak.refPriceUsd) b.refPrice = Math.round(tweak.refPriceUsd * 1e6);
    const tx = await agentGate.submitIntent(e.mock, b.notional, b.refPrice, b.evidenceIds, b.digest);
    const rc = await tx.wait();
    const id = (await gate.nextIntentId()) - 1n;
    let it = await gate.getIntent(id);
    const c = {
      label, intentId: Number(id), symbol, notionalUsd,
      apiNav: e.liveNav, chainlinkNav: e.feedPriceUsd, feed: e.feedAddr,
      venuePrice: e.venuePrice, refPrice: Number(b.refPrice) / 1e6,
      evidenceCount: b.evidenceIds.length, evidenceKinds: b.items.map((i) => i.kind),
      decision: DECISIONS[Number(it.decision)], reason: REASONS[Number(it.reason)],
      filled: Number(it.filledOut) / 1e18, tx: rc.hash, block: rc.blockNumber,
      receiptHash: it.receiptHash, repriceTx: e.repriceTx,
    };
    if (c.decision === "REVIEW" && tweak.approve) {
      const atx = await gate.connect(owner).approveIntent(id, { gasLimit: 300000 });
      const arc = await atx.wait();
      it = await gate.getIntent(id);
      c.approveTx = arc.hash;
      c.finalDecision = DECISIONS[Number(it.decision)];
      c.finalReason = REASONS[Number(it.reason)];
      c.filled = Number(it.filledOut) / 1e18;
      c.receiptHash = it.receiptHash;
    }
    out.cases.push(c);
    console.log(`#${c.intentId} ${label}: ${c.decision}/${c.reason}${c.finalDecision ? ` -> ${c.finalDecision}/${c.finalReason}` : ""} filled=${c.filled} tx=${c.tx.slice(0, 14)}...`);
    return c;
  }

  await submitCase("ALLOW — clean buy, full evidence", "CRCLc", 50, {});
  await submitCase("REVIEW — thin evidence, owner approves", "TSLAc", 80, { dropItems: 2, approve: true });
  const antVenue = Number(await amm.price(dep.stocks.ANTc.mock)) / 1e6;
  await submitCase("BLOCK — stale price evidence", "ANTc", 50, { refPriceUsd: antVenue * 0.9 });

  out.receiptHead = await gate.lastReceiptHash();
  out.nextIntentId = Number(await gate.nextIntentId());
  const docsDir = path.join(__dirname, "..", "docs");
  fs.writeFileSync(path.join(docsDir, "VIDEO_DEMO_RUN.json"), JSON.stringify(out, null, 2));
  const md = [
    "", "## Video demo run (11/12/2026, live for submission video)", "",
    `Run: ${out.runAt} · gate ${dep.gate} · receipt head after run: ${out.receiptHead}`, "",
    "| Intent | Case | Symbol | Notional | Decision | Reason | Filled | Tx |",
    "|---:|---|---|---:|---|---|---:|---|",
    ...out.cases.map((c) => `| ${c.intentId} | ${c.label} | ${c.symbol} | ${c.notionalUsd} | ${c.finalDecision || c.decision} | ${c.finalReason || c.reason} | ${c.filled} | ${c.tx} |`),
    "",
  ].join("\n");
  fs.appendFileSync(path.join(docsDir, "DEMO_EVIDENCE.md"), md);
  console.log("Wrote docs/VIDEO_DEMO_RUN.json + DEMO_EVIDENCE.md section");
}

main().catch((e) => { console.error(e); process.exit(1); });
