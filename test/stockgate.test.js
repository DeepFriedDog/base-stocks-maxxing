const { expect } = require("chai");
const { ethers } = require("hardhat");
async function increaseTime(seconds) {
  await ethers.provider.send("evm_increaseTime", [seconds]);
  await ethers.provider.send("evm_mine", []);
}

// Decision: NONE=0 ALLOW=1 REVIEW=2 BLOCK=3
// Status:   NONE=0 ESCROWED=1 EXECUTED=2 REFUNDED=3
// Reason:   NONE=0 OK=1 INSUFFICIENT_EVIDENCE=2 OWNER_APPROVAL_REQUIRED=3
//           DAILY_CAP_REVIEW=4 EVIDENCE_CONTRADICTION=5 NO_EVIDENCE=6
//           EVIDENCE_DIGEST_MISMATCH=7 DUPLICATE_EVIDENCE=8 EVIDENCE_REUSED=9
//           OVER_TRADE_CAP=10 OVER_SYMBOL_CAP=11 PRICE_DEVIATION=12
//           TOKEN_NOT_ALLOWLISTED=13 OWNER_APPROVED=14 OWNER_REJECTED=15
//           REVIEW_EXPIRED=16

const U = (n) => ethers.parseUnits(String(n), 6); // USDC 6dp
const S = (n) => ethers.parseUnits(String(n), 18); // stock 18dp
const ev = (label) => ethers.keccak256(ethers.toUtf8Bytes(label));
const digestOf = (ids) => ethers.keccak256(ethers.solidityPacked(ids.map(() => "bytes32"), ids));

describe("StockGate", function () {
  let owner, agent, stranger;
  let usdc, amm, gate, aapl, nvda;
  const AAPL_PRICE = U(250); // $250/share
  const NVDA_PRICE = U(180);

  beforeEach(async function () {
    [owner, agent, stranger] = await ethers.getSigners();

    usdc = await (await ethers.getContractFactory("MockUSD")).deploy();
    amm = await (await ethers.getContractFactory("MockStockAMM")).deploy(await usdc.getAddress());
    gate = await (await ethers.getContractFactory("StockGate")).deploy(
      await usdc.getAddress(),
      await amm.getAddress(),
      3600 // 1h review timeout
    );
    aapl = await (await ethers.getContractFactory("MockStockToken")).deploy("Apple Inc. (Coinbase Tokenized Stock)", "AAPLc");
    nvda = await (await ethers.getContractFactory("MockStockToken")).deploy("NVIDIA Corp (Coinbase Tokenized Stock)", "NVDAc");

    await amm.setPrice(await aapl.getAddress(), AAPL_PRICE);
    await amm.setPrice(await nvda.getAddress(), NVDA_PRICE);
    await aapl.mint(await amm.getAddress(), S(10000));
    await nvda.mint(await amm.getAddress(), S(10000));

    // Policy: per-trade 500, per-symbol 800, daily 1000, approval >= 300,
    // deviation <= 200bps, min 3 evidence, allowlist on.
    await gate.setPolicy(agent.address, U(500), U(800), U(1000), U(300), 200, 3, true);
    await gate.setTokenAllowlist(agent.address, await aapl.getAddress(), true);
    await gate.setTokenAllowlist(agent.address, await nvda.getAddress(), true);

    await usdc.mint(agent.address, U(100000));
    await usdc.connect(agent).approve(await gate.getAddress(), ethers.MaxUint256);
  });

  async function submit(token, notional, refPrice, labels) {
    const ids = labels.map(ev);
    const tx = await gate.connect(agent).submitIntent(await token.getAddress(), notional, refPrice, ids, digestOf(ids));
    const rc = await tx.wait();
    const id = await gate.nextIntentId() - 1n;
    return { id, rc };
  }

  it("ALLOW: clean intent executes and fills stock to the agent", async function () {
    const { id } = await submit(aapl, U(100), AAPL_PRICE, ["api-nav", "chainlink-feed", "quote-check"]);
    const it = await gate.getIntent(id);
    expect(it.decision).to.equal(1n); // ALLOW
    expect(it.reason).to.equal(1n); // OK
    expect(it.status).to.equal(2n); // EXECUTED
    expect(it.filledOut).to.equal(S("0.4")); // 100/250
    expect(await aapl.balanceOf(agent.address)).to.equal(S("0.4"));
    expect(await usdc.balanceOf(await gate.getAddress())).to.equal(0n);
  });

  it("BLOCK: no evidence refunds immediately", async function () {
    const before = await usdc.balanceOf(agent.address);
    const tx = await gate.connect(agent).submitIntent(await aapl.getAddress(), U(50), AAPL_PRICE, [], ethers.ZeroHash);
    await tx.wait();
    const it = await gate.getIntent(1n);
    expect(it.decision).to.equal(3n); // BLOCK
    expect(it.reason).to.equal(6n); // NO_EVIDENCE
    expect(it.status).to.equal(3n); // REFUNDED
    expect(await usdc.balanceOf(agent.address)).to.equal(before);
  });

  it("BLOCK: duplicate evidence IDs", async function () {
    const { id } = await submit(aapl, U(50), AAPL_PRICE, ["dup", "dup", "x"]);
    const it = await gate.getIntent(id);
    expect(it.decision).to.equal(3n);
    expect(it.reason).to.equal(8n); // DUPLICATE_EVIDENCE
  });

  it("BLOCK: digest mismatch", async function () {
    const ids = ["a", "b", "c"].map(ev);
    await gate.connect(agent).submitIntent(await aapl.getAddress(), U(50), AAPL_PRICE, ids, ev("wrong"));
    const it = await gate.getIntent(1n);
    expect(it.reason).to.equal(7n); // EVIDENCE_DIGEST_MISMATCH
  });

  it("BLOCK: evidence reuse across intents", async function () {
    await submit(aapl, U(50), AAPL_PRICE, ["e1", "e2", "e3"]);
    const { id } = await submit(aapl, U(50), AAPL_PRICE, ["e1", "e4", "e5"]);
    const it = await gate.getIntent(id);
    expect(it.reason).to.equal(9n); // EVIDENCE_REUSED
  });

  it("BLOCK: over per-trade cap", async function () {
    const { id } = await submit(aapl, U(501), AAPL_PRICE, ["a", "b", "c"]);
    expect((await gate.getIntent(id)).reason).to.equal(10n); // OVER_TRADE_CAP
  });

  it("BLOCK: split orders still hit the per-symbol cumulative cap", async function () {
    await submit(aapl, U(300), AAPL_PRICE, ["s1", "s2", "s3"]); // REVIEW (>=300) -> approve to execute
    await gate.approveIntent(1n);
    await submit(aapl, U(300), AAPL_PRICE, ["s4", "s5", "s6"]);
    await gate.approveIntent(2n);
    // 600 executed; next 300 would reach 900 > 800 symbol cap
    const { id } = await submit(aapl, U(300), AAPL_PRICE, ["s7", "s8", "s9"]);
    const it = await gate.getIntent(id);
    expect(it.decision).to.equal(3n);
    expect(it.reason).to.equal(11n); // OVER_SYMBOL_CAP
  });

  it("BLOCK: venue price deviates from evidence reference price", async function () {
    await amm.setPrice(await aapl.getAddress(), U(260)); // +4% vs evidence 250, tolerance 2%
    const { id } = await submit(aapl, U(100), AAPL_PRICE, ["a", "b", "c"]);
    const it = await gate.getIntent(id);
    expect(it.decision).to.equal(3n);
    expect(it.reason).to.equal(12n); // PRICE_DEVIATION
    expect(await aapl.balanceOf(agent.address)).to.equal(0n);
  });

  it("BLOCK: token not on allowlist", async function () {
    const tsla = await (await ethers.getContractFactory("MockStockToken")).deploy("Tesla Inc (Coinbase Tokenized Stock)", "TSLAc");
    await amm.setPrice(await tsla.getAddress(), U(400));
    await tsla.mint(await amm.getAddress(), S(1000));
    const { id } = await submit(tsla, U(100), U(400), ["a", "b", "c"]);
    expect((await gate.getIntent(id)).reason).to.equal(13n); // TOKEN_NOT_ALLOWLISTED
  });

  it("REVIEW: insufficient evidence escrows; owner approve executes", async function () {
    const { id } = await submit(aapl, U(100), AAPL_PRICE, ["only-one", "only-two"]);
    let it = await gate.getIntent(id);
    expect(it.decision).to.equal(2n); // REVIEW
    expect(it.reason).to.equal(2n); // INSUFFICIENT_EVIDENCE
    expect(it.status).to.equal(1n); // ESCROWED
    expect(await usdc.balanceOf(await gate.getAddress())).to.equal(U(100));

    await gate.approveIntent(id);
    it = await gate.getIntent(id);
    expect(it.status).to.equal(2n); // EXECUTED
    expect(it.reason).to.equal(14n); // OWNER_APPROVED
    expect(await aapl.balanceOf(agent.address)).to.equal(S("0.4"));
  });

  it("REVIEW: notional at approval threshold; owner reject refunds", async function () {
    const before = await usdc.balanceOf(agent.address);
    const { id } = await submit(nvda, U(300), NVDA_PRICE, ["a", "b", "c"]);
    let it = await gate.getIntent(id);
    expect(it.reason).to.equal(3n); // OWNER_APPROVAL_REQUIRED
    await gate.rejectIntent(id);
    it = await gate.getIntent(id);
    expect(it.status).to.equal(3n); // REFUNDED
    expect(it.reason).to.equal(15n); // OWNER_REJECTED
    expect(await usdc.balanceOf(agent.address)).to.equal(before);
  });

  it("REVIEW: daily cap reached", async function () {
    // Raise symbol caps out of the way by using two symbols.
    await submit(aapl, U(250), AAPL_PRICE, ["d1", "d2", "d3"]); // ALLOW, 250
    await submit(nvda, U(250), NVDA_PRICE, ["d4", "d5", "d6"]); // ALLOW, 500 total
    await submit(aapl, U(250), AAPL_PRICE, ["d7", "d8", "d9"]); // ALLOW, 750
    const { id } = await submit(nvda, U(250), NVDA_PRICE, ["d10", "d11", "d12"]); // 1000 = cap, not over
    expect((await gate.getIntent(id)).decision).to.equal(1n);
    const next = await submit(aapl, U(10), AAPL_PRICE, ["d13", "d14", "d15"]); // would pass 1000
    const it = await gate.getIntent(next.id);
    expect(it.decision).to.equal(2n);
    expect(it.reason).to.equal(4n); // DAILY_CAP_REVIEW
  });

  it("REVIEW expiry refunds after timeout", async function () {
    const { id } = await submit(aapl, U(100), AAPL_PRICE, ["only"]);
    await expect(gate.expireIntent(id)).to.be.revertedWithCustomError(gate, "NotExpired");
    await increaseTime(3601);
    await gate.connect(stranger).expireIntent(id);
    const it = await gate.getIntent(id);
    expect(it.status).to.equal(3n);
    expect(it.reason).to.equal(16n); // REVIEW_EXPIRED
  });

  it("contradiction flag sticks on escrowed intents only", async function () {
    const { id } = await submit(aapl, U(100), AAPL_PRICE, ["only"]);
    await gate.connect(stranger).flagContradiction(id);
    const it = await gate.getIntent(id);
    expect(it.contradictionFlagged).to.equal(true);
    expect(it.reason).to.equal(5n); // EVIDENCE_CONTRADICTION
    await gate.approveIntent(id);
    await expect(gate.flagContradiction(id)).to.be.revertedWithCustomError(gate, "NotEscrowed");
  });

  it("receipt hashes chain across decisions", async function () {
    await submit(aapl, U(50), AAPL_PRICE, ["r1", "r2", "r3"]);
    await submit(nvda, U(50), NVDA_PRICE, ["r4", "r5", "r6"]);
    const i1 = await gate.getIntent(1n);
    const i2 = await gate.getIntent(2n);
    expect(i1.prevReceiptHash).to.equal(ethers.ZeroHash);
    expect(i2.prevReceiptHash).to.equal(i1.receiptHash);
    expect(await gate.lastReceiptHash()).to.equal(i2.receiptHash);
  });

  it("unregistered agent cannot submit; paused gate rejects", async function () {
    await usdc.mint(stranger.address, U(1000));
    await usdc.connect(stranger).approve(await gate.getAddress(), U(1000));
    const ids = ["a", "b", "c"].map(ev);
    await expect(
      gate.connect(stranger).submitIntent(await aapl.getAddress(), U(10), AAPL_PRICE, ids, digestOf(ids))
    ).to.be.revertedWithCustomError(gate, "NotRegistered");

    await gate.setPaused(true);
    await expect(
      gate.connect(agent).submitIntent(await aapl.getAddress(), U(10), AAPL_PRICE, ids, digestOf(ids))
    ).to.be.revertedWithCustomError(gate, "Paused_");
  });

  it("owner cannot redirect escrow: approve fills the agent, reject refunds the agent", async function () {
    const { id } = await submit(aapl, U(100), AAPL_PRICE, ["only"]);
    const ownerUsdcBefore = await usdc.balanceOf(owner.address);
    await gate.approveIntent(id);
    expect(await usdc.balanceOf(owner.address)).to.equal(ownerUsdcBefore);
    expect(await aapl.balanceOf(owner.address)).to.equal(0n);
    expect(await aapl.balanceOf(agent.address)).to.equal(S("0.4"));
  });

  // ---------------------------------------------------------- day-2 edge cases

  it("price deviation exactly at tolerance passes; one tick beyond blocks (both sides)", async function () {
    // Tolerance 200bps on ref $250 → allowed implied price [$245, $255].
    await amm.setPrice(await aapl.getAddress(), U(255)); // exactly +200bps
    let r = await submit(aapl, U(100), AAPL_PRICE, ["b1", "b2", "b3"]);
    expect((await gate.getIntent(r.id)).decision).to.equal(1n); // ALLOW

    await amm.setPrice(await aapl.getAddress(), U("255.01")); // +200.4bps
    r = await submit(aapl, U(100), AAPL_PRICE, ["b4", "b5", "b6"]);
    expect((await gate.getIntent(r.id)).reason).to.equal(12n); // PRICE_DEVIATION

    await amm.setPrice(await aapl.getAddress(), U(245)); // exactly -200bps
    r = await submit(aapl, U(100), AAPL_PRICE, ["b7", "b8", "b9"]);
    expect((await gate.getIntent(r.id)).decision).to.equal(1n); // ALLOW

    await amm.setPrice(await aapl.getAddress(), U("244.99")); // -200.4bps
    r = await submit(aapl, U(100), AAPL_PRICE, ["b10", "b11", "b12"]);
    expect((await gate.getIntent(r.id)).reason).to.equal(12n); // PRICE_DEVIATION
  });

  it("many small split orders accumulate to the exact symbol cap, then block", async function () {
    // 8 x $100 = $800 = symbolCap exactly: every order still ALLOWs
    // (cap blocks only when cumulative would exceed it).
    for (let k = 0; k < 8; k++) {
      const { id } = await submit(aapl, U(100), AAPL_PRICE, [`sp${k}a`, `sp${k}b`, `sp${k}c`]);
      expect((await gate.getIntent(id)).decision).to.equal(1n);
    }
    expect(await gate.symbolSpent(agent.address, await aapl.getAddress())).to.equal(U(800));
    const { id } = await submit(aapl, U(1), AAPL_PRICE, ["sp9a", "sp9b", "sp9c"]);
    const it = await gate.getIntent(id);
    expect(it.decision).to.equal(3n); // BLOCK
    expect(it.reason).to.equal(11n); // OVER_SYMBOL_CAP
    // The other symbol is unaffected by AAPL's exhausted cap.
    const other = await submit(nvda, U(100), NVDA_PRICE, ["sp10a", "sp10b", "sp10c"]);
    expect((await gate.getIntent(other.id)).decision).to.equal(1n);
  });

  it("owner rejects a thin-evidence REVIEW: exact refund, evidence not burned", async function () {
    const before = await usdc.balanceOf(agent.address);
    const { id } = await submit(aapl, U(100), AAPL_PRICE, ["thin-1", "thin-2"]);
    expect((await gate.getIntent(id)).reason).to.equal(2n); // INSUFFICIENT_EVIDENCE
    await gate.rejectIntent(id);
    const it = await gate.getIntent(id);
    expect(it.status).to.equal(3n); // REFUNDED
    expect(it.reason).to.equal(15n); // OWNER_REJECTED
    expect(await usdc.balanceOf(agent.address)).to.equal(before);
    expect(await usdc.balanceOf(await gate.getAddress())).to.equal(0n);
    // REVIEW/REJECT never spends evidence: top the bundle up and resubmit.
    expect(await gate.evidenceSpent(ev("thin-1"))).to.equal(false);
    const again = await submit(aapl, U(100), AAPL_PRICE, ["thin-1", "thin-2", "thin-3"]);
    expect((await gate.getIntent(again.id)).decision).to.equal(1n); // ALLOW
  });

  it("blocked intent burns neither evidence nor symbol budget", async function () {
    await amm.setPrice(await aapl.getAddress(), U(300)); // stale evidence price
    const { id } = await submit(aapl, U(100), AAPL_PRICE, ["fix-1", "fix-2", "fix-3"]);
    expect((await gate.getIntent(id)).reason).to.equal(12n); // PRICE_DEVIATION
    expect(await gate.symbolSpent(agent.address, await aapl.getAddress())).to.equal(0n);
    expect(await gate.evidenceSpent(ev("fix-1"))).to.equal(false);
    // Agent refreshes its evidence price and resubmits the same bundle.
    await amm.setPrice(await aapl.getAddress(), AAPL_PRICE);
    const again = await submit(aapl, U(100), AAPL_PRICE, ["fix-1", "fix-2", "fix-3"]);
    expect((await gate.getIntent(again.id)).decision).to.equal(1n); // ALLOW
  });

  it("review expiry boundary: one second early reverts, at timeout it expires", async function () {
    const { id } = await submit(aapl, U(100), AAPL_PRICE, ["exp-1", "exp-2"]);
    const createdAt = (await gate.getIntent(id)).createdAt;
    await ethers.provider.send("evm_setNextBlockTimestamp", [Number(createdAt) + 3599]);
    await expect(gate.expireIntent(id)).to.be.revertedWithCustomError(gate, "NotExpired");
    await ethers.provider.send("evm_setNextBlockTimestamp", [Number(createdAt) + 3600]);
    await gate.connect(stranger).expireIntent(id);
    const it = await gate.getIntent(id);
    expect(it.status).to.equal(3n); // REFUNDED
    expect(it.reason).to.equal(16n); // REVIEW_EXPIRED
    // Expired review does not burn evidence either.
    const again = await submit(aapl, U(100), AAPL_PRICE, ["exp-1", "exp-2", "exp-3"]);
    expect((await gate.getIntent(again.id)).decision).to.equal(1n);
  });

  it("rolling 24h daily window resets after a day", async function () {
    await submit(aapl, U(250), AAPL_PRICE, ["w1", "w2", "w3"]);
    await submit(nvda, U(250), NVDA_PRICE, ["w4", "w5", "w6"]);
    await submit(aapl, U(250), AAPL_PRICE, ["w7", "w8", "w9"]);
    await submit(nvda, U(250), NVDA_PRICE, ["w10", "w11", "w12"]); // 1000 = daily cap
    const held = await submit(aapl, U(10), AAPL_PRICE, ["w13", "w14", "w15"]);
    expect((await gate.getIntent(held.id)).reason).to.equal(4n); // DAILY_CAP_REVIEW
    await increaseTime(86401);
    const fresh = await submit(aapl, U(10), AAPL_PRICE, ["w16", "w17", "w18"]);
    expect((await gate.getIntent(fresh.id)).decision).to.equal(1n); // ALLOW in new window
    expect(await gate.windowExecuted(agent.address)).to.equal(U(10));
  });

  it("receipt hash recomputes from stored fields (dashboard verification mirror)", async function () {
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const recompute = (it) =>
      ethers.keccak256(
        coder.encode(
          ["bytes32", "uint256", "address", "address", "uint256", "uint256", "bytes32", "uint8", "uint8", "uint256"],
          [it.prevReceiptHash, it.id, it.agent, it.token, it.notional, it.refPrice, it.evidenceDigest, it.decision, it.reason, it.decidedAt]
        )
      );
    const a = await submit(aapl, U(100), AAPL_PRICE, ["rc1", "rc2", "rc3"]); // ALLOW
    expect(recompute(await gate.getIntent(a.id))).to.equal((await gate.getIntent(a.id)).receiptHash);
    const b = await submit(aapl, U(100), AAPL_PRICE, ["rc4"]); // REVIEW, then owner approves
    await gate.approveIntent(b.id);
    const approved = await gate.getIntent(b.id);
    expect(recompute(approved)).to.equal(approved.receiptHash);
    expect(await gate.lastReceiptHash()).to.equal(approved.receiptHash);
  });

  it("evidence bundle limits: 16 IDs accepted, 17 revert; zero inputs revert", async function () {
    const labels16 = Array.from({ length: 16 }, (_, i) => `max-${i}`);
    const { id } = await submit(aapl, U(100), AAPL_PRICE, labels16);
    expect((await gate.getIntent(id)).decision).to.equal(1n);
    const ids17 = Array.from({ length: 17 }, (_, i) => ev(`over-${i}`));
    await expect(
      gate.connect(agent).submitIntent(await aapl.getAddress(), U(100), AAPL_PRICE, ids17, digestOf(ids17))
    ).to.be.revertedWithCustomError(gate, "BadInput");
    const ids = ["z1", "z2", "z3"].map(ev);
    await expect(
      gate.connect(agent).submitIntent(await aapl.getAddress(), 0n, AAPL_PRICE, ids, digestOf(ids))
    ).to.be.revertedWithCustomError(gate, "BadInput");
    await expect(
      gate.connect(agent).submitIntent(await aapl.getAddress(), U(100), 0n, ids, digestOf(ids))
    ).to.be.revertedWithCustomError(gate, "BadInput");
  });

  it("terminal intents reject further owner actions", async function () {
    const r = await submit(aapl, U(100), AAPL_PRICE, ["t1"]); // REVIEW
    await gate.rejectIntent(r.id);
    await expect(gate.approveIntent(r.id)).to.be.revertedWithCustomError(gate, "NotEscrowed");
    await expect(gate.rejectIntent(r.id)).to.be.revertedWithCustomError(gate, "NotEscrowed");
    const a = await submit(aapl, U(100), AAPL_PRICE, ["t2"]); // REVIEW
    await gate.approveIntent(a.id);
    await expect(gate.approveIntent(a.id)).to.be.revertedWithCustomError(gate, "NotEscrowed");
    await expect(gate.expireIntent(a.id)).to.be.revertedWithCustomError(gate, "NotEscrowed");
  });

  it("per-trade cap boundary: exactly $500 goes to owner approval, not BLOCK", async function () {
    const { id } = await submit(aapl, U(500), AAPL_PRICE, ["cap-1", "cap-2", "cap-3"]);
    let it = await gate.getIntent(id);
    expect(it.decision).to.equal(2n); // REVIEW
    expect(it.reason).to.equal(3n); // OWNER_APPROVAL_REQUIRED
    await gate.approveIntent(id);
    it = await gate.getIntent(id);
    expect(it.status).to.equal(2n); // EXECUTED
    expect(await gate.symbolSpent(agent.address, await aapl.getAddress())).to.equal(U(500));
  });
});

describe("evidence bundle (navigator-verdict)", function () {
  const {
    buildBundle, evId, digestOf, fetchNavigatorVerdict, navigatorVerdictDetail,
  } = require("../agent/evidence");
  const { createHash, generateKeyPairSync, sign, verify } = require("node:crypto");

  const token = {
    symbol: "ANTc",
    contract_address: "0xb20000000000000000000016e38FD364d271Ba28",
    nav_price: 119.405,
    multiplier: 1,
    total_supply: 13269.90071561,
    paused_features: [],
  };
  const policy = { perTradeCap: 500, symbolCap: 800, dailyCap: 1000, approvalThreshold: 300 };
  const baseOpts = {
    notionalUsd: 20,
    quoteOut: 20 / 119.405,
    venuePriceUsd: 119.405,
    feedPriceUsd: 119.405,
    policy,
  };
  // Extra fields beyond the 10-field summary: NAVigator signs the full body,
  // so stripping these would make sha256 / Ed25519 verification impossible.
  const signedBody = {
    verdict: "ok",
    symbol: "ANTc",
    side: "buy",
    sizeUsd: 20,
    token: "0xb20000000000000000000016e38FD364d271Ba28",
    reasons: [{ code: "PRICE_VS_FAIR", level: "info", text: "within ok band" }],
    fairValue: { price: 119.4, source: "HL_ORACLE", label: null, flags: [] },
    executable: { avgPx: 119.41, costVsFairBps: 0.8, canFill: true },
    disclaimer: "Price-quality check only. Not investment advice.",
    report: {
      sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      sig: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
      keyId: "nav-report-2026-12",
      signedAt: "2026-12-10T00:50:45.624Z",
      alg: "Ed25519",
    },
  };

  /** NAVigator canonical JSON: sorted keys, no whitespace, undefined dropped. */
  function canonicalJson(v) {
    if (v === null || v === undefined) return "null";
    if (typeof v === "number") return Number.isFinite(v) ? JSON.stringify(v) : "null";
    if (typeof v === "string" || typeof v === "boolean") return JSON.stringify(v);
    if (Array.isArray(v)) return "[" + v.map((x) => canonicalJson(x === undefined ? null : x)).join(",") + "]";
    if (typeof v === "object") {
      return "{" + Object.keys(v).filter((k) => v[k] !== undefined).sort()
        .map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
    }
    return "null";
  }

  const prevEnv = process.env.NAVIGATOR_EVIDENCE_ENABLED;
  afterEach(function () {
    if (prevEnv === undefined) delete process.env.NAVIGATOR_EVIDENCE_ENABLED;
    else process.env.NAVIGATOR_EVIDENCE_ENABLED = prevEnv;
  });

  function jsonFetch(body, status = 200) {
    return async () => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });
  }

  function hangFetch() {
    return (_url, init) => new Promise((_resolve, reject) => {
      if (init && init.signal) {
        init.signal.addEventListener("abort", () => {
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          reject(err);
        });
      }
    });
  }

  it("disabled by default: four evidence kinds, fetch never called", async function () {
    delete process.env.NAVIGATOR_EVIDENCE_ENABLED;
    let fetched = false;
    const bundle = await buildBundle(token, {
      ...baseOpts,
      fetch: async () => { fetched = true; return { ok: true, status: 200, json: async () => signedBody }; },
    });
    expect(fetched).to.equal(false);
    expect(bundle.items.map((i) => i.kind)).to.deep.equal([
      "api-nav", "chainlink-feed", "quote-check", "risk-check",
    ]);
    expect(bundle.evidenceIds).to.have.length(4);
    expect(bundle.digest).to.equal(digestOf(bundle.evidenceIds));
  });

  it("enabled with a mocked signed verdict: fifth kind hashes into the digest", async function () {
    process.env.NAVIGATOR_EVIDENCE_ENABLED = "true";
    let calledUrl = null;
    const bundle = await buildBundle(token, {
      ...baseOpts,
      fetch: async (url) => {
        calledUrl = url;
        return jsonFetch(signedBody)();
      },
    });
    expect(calledUrl).to.include("/api/guard");
    expect(calledUrl).to.include("signed=1");
    expect(calledUrl).to.include("token=ANTc");
    expect(calledUrl).to.include("sizeUsd=20");
    expect(calledUrl).to.include("side=buy");
    expect(bundle.items.map((i) => i.kind)).to.deep.equal([
      "api-nav", "chainlink-feed", "quote-check", "risk-check", "navigator-verdict",
    ]);
    const nav = bundle.items[4];
    expect(nav.detail.verdict).to.equal("ok");
    expect(nav.detail.sig).to.equal(signedBody.report.sig);
    expect(nav.detail.keyId).to.equal("nav-report-2026-12");
    expect(nav.detail.alg).to.equal("Ed25519");
    expect(nav.detail.payload).to.deep.equal(signedBody);
    expect(nav.detail.payload.reasons).to.deep.equal(signedBody.reasons);
    expect(nav.detail.payload.fairValue).to.deep.equal(signedBody.fairValue);
    expect(nav.detail.payload.executable).to.deep.equal(signedBody.executable);
    expect(bundle.evidenceIds).to.have.length(5);
    expect(bundle.evidenceIds[4]).to.equal(evId(`navigator-verdict:${token.symbol}:${JSON.stringify(nav.detail)}`));
    expect(bundle.digest).to.equal(digestOf(bundle.evidenceIds));
    expect(bundle.digest).to.not.equal(digestOf(bundle.evidenceIds.slice(0, 4)));
  });

  it("enabled but unreachable or unsigned: fail-open with a warning, four kinds", async function () {
    process.env.NAVIGATOR_EVIDENCE_ENABLED = "true";
    const warns = [];
    const orig = console.warn;
    console.warn = (...args) => warns.push(args.join(" "));
    try {
      const timedOut = await buildBundle(token, {
        ...baseOpts, timeoutMs: 25, fetch: hangFetch(),
      });
      expect(timedOut.items.map((i) => i.kind)).to.deep.equal([
        "api-nav", "chainlink-feed", "quote-check", "risk-check",
      ]);

      const geoBlocked = await buildBundle(token, {
        ...baseOpts, fetch: jsonFetch({ error: "unavailable" }, 451),
      });
      expect(geoBlocked.items).to.have.length(4);

      const unsigned = await fetchNavigatorVerdict("ANTc", 20, {
        fetch: jsonFetch({ verdict: "ok", report: null }),
      });
      expect(unsigned).to.equal(null);
      expect(navigatorVerdictDetail({ verdict: "ok", report: null }, "x")).to.equal(null);
    } finally {
      console.warn = orig;
    }
    expect(warns.some((w) => w.includes("navigator-verdict skipped"))).to.equal(true);
    expect(warns.some((w) => /timed out/i.test(w))).to.equal(true);
    expect(warns.some((w) => w.includes("HTTP 451"))).to.equal(true);
  });

  it("preserves the full signed payload so Ed25519 verification works", async function () {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const unsigned = {
      verdict: "ok",
      symbol: "ANTc",
      side: "buy",
      sizeUsd: 20,
      token: token.contract_address,
      reasons: [{ code: "PRICE_VS_FAIR", level: "info", text: "within ok band" }],
      fairValue: { price: 119.4, source: "HL_ORACLE", flags: ["NAV_HELD"] },
      executable: { avgPx: 119.41, costVsFairBps: 0.8, canFill: true, amountOut: 0.1675 },
      session: { phase: "closed", label: "US weekend", marketOpen: false },
      disclaimer: "Price-quality check only. Not investment advice.",
    };
    const meta = { keyId: "nav-report-2026-12", signedAt: "2026-12-10T00:50:45.624Z", alg: "Ed25519" };
    const digest = createHash("sha256").update(canonicalJson({ ...unsigned, report: meta })).digest();
    const liveBody = {
      ...unsigned,
      report: { ...meta, sha256: digest.toString("hex"), sig: sign(null, digest, privateKey).toString("base64") },
    };

    process.env.NAVIGATOR_EVIDENCE_ENABLED = "true";
    const bundle = await buildBundle(token, { ...baseOpts, fetch: jsonFetch(liveBody) });
    const stored = bundle.items.find((i) => i.kind === "navigator-verdict").detail.payload;
    expect(stored).to.deep.equal(liveBody);
    expect(stored.reasons).to.have.length(1);
    expect(stored.fairValue.flags).to.deep.equal(["NAV_HELD"]);
    expect(stored.session.phase).to.equal("closed");

    const { sha256, sig, ...storedMeta } = stored.report;
    const { report: _drop, ...storedBody } = stored;
    const recomputed = createHash("sha256").update(canonicalJson({ ...storedBody, report: storedMeta })).digest();
    expect(recomputed.toString("hex")).to.equal(sha256);
    expect(verify(null, recomputed, publicKey, Buffer.from(sig, "base64"))).to.equal(true);

    // A 10-field projection is not the signed document: its digest cannot match.
    const projected = {
      symbol: stored.symbol, side: stored.side, sizeUsd: stored.sizeUsd, verdict: stored.verdict, report: storedMeta,
    };
    const projectedDigest = createHash("sha256").update(canonicalJson(projected)).digest("hex");
    expect(projectedDigest).to.not.equal(sha256);
  });
});
