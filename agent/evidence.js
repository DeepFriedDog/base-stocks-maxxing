"use strict";
/**
 * Evidence builder for StockGate intents.
 *
 * For every trade intent the agent assembles a bundle of evidence items,
 * each hashed into an evidence ID the StockGate contract can count,
 * deduplicate and burn:
 *
 *   1. api-nav             — Coinbase Tokenized Stocks API record for the token
 *                            (nav_price, multiplier, total_supply, paused state)
 *   2. chainlink-feed      — Chainlink NAV feed address + latest answer read
 *                            onchain from Base mainnet (read-only eth_call)
 *   3. quote-check         — venue quote vs reference price deviation computed
 *                            offchain before submission
 *   4. risk-check          — notional vs the agent's policy caps snapshot
 *   5. navigator-verdict   — optional, off by default. When
 *                            NAVIGATOR_EVIDENCE_ENABLED=true, a read-only
 *                            Ed25519-signed NAVigator swap-guard verdict for
 *                            the token/notional. Fail-open on timeout/error.
 *
 * If the API NAV and the Chainlink answer disagree beyond tolerance, the
 * bundle is marked contradictory: the agent still submits (the gate will
 * REVIEW), and a verifier can flag the intent onchain.
 *
 * The API is public and read-only (no key):
 *   GET https://api.coinbase.com/v1/tokenized-stocks
 *   GET https://api.coinbase.com/v1/tokenized-stocks/nav-feeds
 * Docs: https://docs.base.org/sdks/tokenized-stocks/overview
 *
 * Optional NAVigator signed verdict (NAVIGATOR_EVIDENCE_ENABLED=true):
 *   GET https://navigator-stocks.up.railway.app/api/guard?token=&side=buy&sizeUsd=&signed=1
 *   Public Ed25519 key: https://navigator-stocks.up.railway.app/.well-known/navigator-report-key.json
 */
const { ethers } = require("ethers");

const API_BASE = "https://api.coinbase.com/v1/tokenized-stocks";
const BASE_RPC = process.env.BASE_RPC_URL || "https://mainnet.base.org";
const NAVIGATOR_BASE = process.env.NAVIGATOR_BASE_URL || "https://navigator-stocks.up.railway.app";
const NAVIGATOR_KEY_PATH = "/.well-known/navigator-report-key.json";
const NAVIGATOR_TIMEOUT_MS = Number(process.env.NAVIGATOR_TIMEOUT_MS || 2500);

const AGGREGATOR_ABI = [
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function decimals() view returns (uint8)",
];

async function fetchJson(url) {
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url, { headers: { accept: "application/json" } });
      if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
      return res.json();
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  throw lastErr;
}

/** All live tokenized-stock records (paged), zero-supply excluded. */
async function listTokens() {
  const tokens = [];
  let pageToken;
  do {
    const url = `${API_BASE}?page_size=500&include_zero_supply=false` + (pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : "");
    const page = await fetchJson(url);
    tokens.push(...(page.tokens || []));
    pageToken = page.next_page_token;
  } while (pageToken);
  return tokens;
}

/** Map of token contract address (lowercase) -> Chainlink NAV feed address. */
async function navFeeds() {
  const data = await fetchJson(`${API_BASE}/nav-feeds`);
  const map = new Map();
  for (const f of data.feeds || data.nav_feeds || []) {
    const token = (f.token_address || f.contract_address || "").toLowerCase();
    const feed = f.feed_address || f.nav_feed_address || f.address;
    if (token && feed) map.set(token, feed);
  }
  return map;
}

/** Read a Chainlink NAV feed on Base mainnet (read-only). */
async function readFeed(feedAddress) {
  const provider = new ethers.JsonRpcProvider(BASE_RPC);
  const feed = new ethers.Contract(feedAddress, AGGREGATOR_ABI, provider);
  const [decimals, round] = await Promise.all([feed.decimals(), feed.latestRoundData()]);
  const price = Number(round.answer) / 10 ** Number(decimals);
  return { feed: feedAddress, price, updatedAt: Number(round.updatedAt), roundId: round.roundId.toString() };
}

const evId = (label) => ethers.keccak256(ethers.toUtf8Bytes(label));
const digestOf = (ids) => ethers.keccak256(ethers.solidityPacked(ids.map(() => "bytes32"), ids));

function navigatorEvidenceEnabled(opts = {}) {
  if (typeof opts.navigatorEnabled === "boolean") return opts.navigatorEnabled;
  const v = String(process.env.NAVIGATOR_EVIDENCE_ENABLED || "").trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes";
}

/**
 * Normalized summary plus the complete signed response.
 *
 * NAVigator signs the canonical JSON of the full result with
 * `report = { keyId, signedAt, alg }` (sha256 and sig stripped). A verifier
 * therefore needs the original body, not a projected subset, to recompute
 * sha256 and check the Ed25519 signature. `source` is a StockGate annotation
 * and is not part of the signed document.
 */
function navigatorVerdictDetail(body, source) {
  const report = body && body.report;
  if (!body || body.verdict == null || !report || !report.sig || !report.keyId) return null;
  const payload = JSON.parse(JSON.stringify(body));
  return {
    source,
    symbol: payload.symbol ?? null,
    side: payload.side ?? "buy",
    sizeUsd: payload.sizeUsd ?? null,
    verdict: payload.verdict,
    keyId: report.keyId,
    alg: report.alg ?? "Ed25519",
    sig: report.sig,
    sha256: report.sha256 ?? null,
    signedAt: report.signedAt ?? null,
    payload,
  };
}

/**
 * Read-only GET of NAVigator's signed swap-guard verdict.
 * Fail-open: network errors, HTTP errors, timeouts, and unsigned bodies
 * log a warning and return null so existing runs never throw.
 */
async function fetchNavigatorVerdict(symbol, sizeUsd, opts = {}) {
  const fetchFn = opts.fetch || globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? NAVIGATOR_TIMEOUT_MS;
  const base = String(opts.navigatorBaseUrl || NAVIGATOR_BASE).replace(/\/$/, "");
  const side = opts.side || "buy";
  const source = `${base}/api/guard`;
  const url = `${source}?token=${encodeURIComponent(symbol)}&side=${encodeURIComponent(side)}&sizeUsd=${encodeURIComponent(sizeUsd)}&signed=1`;
  if (typeof fetchFn !== "function") {
    console.warn("[stockgate] navigator-verdict skipped: fetch is not available");
    return null;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { headers: { accept: "application/json" }, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    const detail = navigatorVerdictDetail(body, source);
    if (!detail) throw new Error("unsigned or incomplete signed verdict");
    return detail;
  } catch (err) {
    const timedOut = err && (err.name === "AbortError" || err.code === "ABORT_ERR");
    const msg = timedOut ? `timed out after ${timeoutMs}ms` : (err && err.message) || String(err);
    console.warn(`[stockgate] navigator-verdict skipped: NAVigator unreachable (${msg})`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Build an evidence bundle for one trade intent.
 * @param {object} token  API record for the tokenized stock
 * @param {object} opts   { notionalUsd, quoteOut (shares), venuePriceUsd, policy, feedPriceUsd?, toleranceBps,
 *                          navigatorEnabled?, navigatorVerdict?, fetch?, timeoutMs? }
 * @returns bundle with evidenceIds, digest, refPrice (USDC 6dp), items, contradictory flag
 */
async function buildBundle(token, opts) {
  const items = [];
  const refPriceUsd = token.nav_price ?? opts.venuePriceUsd;
  if (!refPriceUsd) throw new Error(`No reference price for ${token.symbol}`);

  items.push({
    kind: "api-nav",
    detail: {
      symbol: token.symbol,
      contract: token.contract_address,
      navPrice: token.nav_price ?? null,
      multiplier: token.multiplier ?? 1,
      totalSupply: token.total_supply ?? null,
      paused: token.paused_features ?? [],
      fetchedAt: new Date().toISOString(),
    },
  });

  let contradictory = false;
  if (opts.feedPriceUsd != null && token.nav_price != null) {
    const devBps = Math.abs(opts.feedPriceUsd - token.nav_price) / token.nav_price * 10_000;
    contradictory = devBps > (opts.toleranceBps ?? 200);
    items.push({
      kind: "chainlink-feed",
      detail: { feedPrice: opts.feedPriceUsd, apiNav: token.nav_price, deviationBps: Math.round(devBps), contradictory },
    });
  }

  const implied = opts.quoteOut > 0 ? opts.notionalUsd / opts.quoteOut : null;
  items.push({
    kind: "quote-check",
    detail: {
      notionalUsd: opts.notionalUsd,
      quoteOutShares: opts.quoteOut,
      impliedPrice: implied,
      refPrice: refPriceUsd,
      deviationBps: implied ? Math.round(Math.abs(implied - refPriceUsd) / refPriceUsd * 10_000) : null,
    },
  });

  items.push({
    kind: "risk-check",
    detail: {
      notionalUsd: opts.notionalUsd,
      perTradeCap: opts.policy.perTradeCap,
      symbolCap: opts.policy.symbolCap,
      dailyCap: opts.policy.dailyCap,
      approvalThreshold: opts.policy.approvalThreshold,
    },
  });

  if (opts.navigatorVerdict) {
    items.push({ kind: "navigator-verdict", detail: opts.navigatorVerdict });
  } else if (navigatorEvidenceEnabled(opts)) {
    const detail = await fetchNavigatorVerdict(token.symbol, opts.notionalUsd, opts);
    if (detail) items.push({ kind: "navigator-verdict", detail });
  }

  const evidenceIds = items.map((it) => evId(`${it.kind}:${token.symbol}:${JSON.stringify(it.detail)}`));
  return {
    symbol: token.symbol,
    token: token.contract_address,
    refPriceUsd,
    refPrice: Math.round(refPriceUsd * 1e6), // USDC 6dp per share
    notional: Math.round(opts.notionalUsd * 1e6),
    items,
    evidenceIds,
    digest: digestOf(evidenceIds),
    contradictory,
  };
}

module.exports = {
  listTokens, navFeeds, readFeed, buildBundle, evId, digestOf, API_BASE,
  NAVIGATOR_BASE, NAVIGATOR_KEY_PATH, navigatorEvidenceEnabled, fetchNavigatorVerdict, navigatorVerdictDetail,
};

if (require.main === module) {
  (async () => {
    const tokens = await listTokens();
    console.log(`Live tokenized stocks from Coinbase API: ${tokens.length}`);
    const withNav = tokens.filter((t) => t.nav_price != null);
    console.log(`With NAV price: ${withNav.length}`);
    const sample = withNav.slice(0, 5);
    for (const t of sample) {
      console.log(`- ${t.symbol} ${t.name} nav=$${t.nav_price} mult=${t.multiplier ?? 1} supply=${t.total_supply ?? "?"} ${t.contract_address}`);
    }
    const feeds = await navFeeds();
    console.log(`Chainlink NAV feeds listed: ${feeds.size}`);
    const first = sample.find((t) => feeds.has(t.contract_address.toLowerCase()));
    if (first) {
      const feed = await readFeed(feeds.get(first.contract_address.toLowerCase()));
      console.log(`Feed read ${first.symbol}: $${feed.price} updatedAt=${feed.updatedAt} round=${feed.roundId}`);
    }
    if (sample[0]) {
      const bundle = await buildBundle(sample[0], {
        notionalUsd: 100,
        quoteOut: 100 / sample[0].nav_price,
        venuePriceUsd: sample[0].nav_price,
        policy: { perTradeCap: 500, symbolCap: 800, dailyCap: 1000, approvalThreshold: 300 },
      });
      console.log(`Bundle ${bundle.symbol}: ${bundle.evidenceIds.length} evidence IDs, digest=${bundle.digest.slice(0, 18)}..., refPrice=${bundle.refPrice}, contradictory=${bundle.contradictory}`);
    }
  })().catch((e) => {
    console.error("evidence demo failed:", e.message);
    process.exit(1);
  });
}
