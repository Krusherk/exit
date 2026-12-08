// Unit tests for src/lib/exitMath.ts — the money math of ExitLine.
// Run with `npm test`. The test script compiles exitMath.ts to
// .test-build/ (gitignored) and runs this file against that output, so the
// tests exercise the real code, not a copy.
// Every expected value below was computed by hand from x*y=k:
//   Q = reserveUsd/2 (quote-side depth), P = displayed price, S = trade size
//   tokens = (S/P) * Q/(Q+S); entry price = P*(Q+S)/Q; entry impact = S/Q
//   exit proceeds = Q*S/(Q+S); exit loss = S - proceeds; loss% = S/(Q+S)
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeExit,
  safeTradeSize,
  shallowWarning,
  poolAge,
  fmtUsd,
  fmtPct,
  poolFeeNote,
  dexModelWarning,
} from "../.test-build/exitMath.js";

const EPS = 1e-9;
function near(a, b, eps = 1e-6) {
  assert.ok(Math.abs(a - b) < eps, `expected ${a} ≈ ${b}`);
}

function pool(reserveUsd, priceUsd, dex = "Raydium") {
  return { reserveUsd, priceUsd, poolAddress: "TestPool11111111111111111111111111111111", dex };
}

test("standard case: $20k pool, $0.01 price, $500 trade", () => {
  const r = computeExit(pool(20000, 0.01), 500);
  near(r.tokensReceived, 47619.047619, 1e-4);
  near(r.entryPriceUsd, 0.0105);
  near(r.entryImpact, 0.05);
  near(r.exitProceedsUsd, 476.190476, 1e-4);
  near(r.exitLossUsd, 23.809524, 1e-4);
  near(r.exitLoss, 0.0476190476, 1e-9);
  assert.equal(r.quoteDepthUsd, 10000);
  assert.equal(r.verdict, "OK");
});

test("$22k pool, $500 trade — the thin-pool case", () => {
  const r = computeExit(pool(22000, 0.0001), 500);
  near(r.exitLoss, 500 / 11500, 1e-12);
  assert.equal(r.verdict, "OK");
});

test("thin pool: $200 reserve, $500 trade loses 83%", () => {
  const r = computeExit(pool(200, 0.01), 500);
  near(r.exitLoss, 500 / 600, 1e-12);
  near(r.exitProceedsUsd, 100 * 500 / 600, 1e-9);
  assert.equal(r.verdict, "EXIT");
});

test("verdict threshold is strictly greater than 5%", () => {
  // S/(Q+S) = 0.05 exactly at Q=1900, S=100.
  assert.equal(computeExit(pool(3800, 0.01), 100).verdict, "OK");
  assert.equal(computeExit(pool(3800, 0.01), 101).verdict, "EXIT");
});

test("internal consistency: proceeds + loss = trade size; tokens x entry price = trade size", () => {
  for (const [reserve, price, size] of [
    [20000, 0.01, 500],
    [22000, 0.0001, 500],
    [200, 0.01, 500],
    [1000000, 2.5, 10000],
    [5000, 0.0000001, 100],
  ]) {
    const r = computeExit(pool(reserve, price), size);
    near(r.exitProceedsUsd + r.exitLossUsd, size, 1e-6);
    near(r.tokensReceived * r.entryPriceUsd, size, 1e-6);
    assert.ok(Number.isFinite(r.tokensReceived));
    assert.ok(Number.isFinite(r.exitProceedsUsd));
  }
});

test("zero price throws — never show Infinity tokens", () => {
  assert.throws(() => computeExit(pool(20000, 0), 500), /price/);
  assert.throws(() => computeExit(pool(20000, NaN), 500), /price/);
});

test("zero reserve throws — never show a $0.01 phantom depth", () => {
  assert.throws(() => computeExit(pool(0, 0.01), 500), /liquidity/);
  assert.throws(() => computeExit(pool(-5, 0.01), 500), /liquidity/);
});

test("bad trade size throws", () => {
  assert.throws(() => computeExit(pool(20000, 0.01), 0), /Trade size/);
  assert.throws(() => computeExit(pool(20000, 0.01), -100), /Trade size/);
  assert.throws(() => computeExit(pool(20000, 0.01), NaN), /Trade size/);
});

test("tiny reserve and huge trade stay finite", () => {
  const r = computeExit(pool(0.001, 0.01), 500);
  assert.ok(Number.isFinite(r.exitProceedsUsd));
  near(r.exitLoss, 1, 1e-3);
  assert.equal(r.verdict, "EXIT");
  const big = computeExit(pool(20000, 0.01), 1e12);
  assert.ok(Number.isFinite(big.exitProceedsUsd));
  near(big.exitLoss, 1, 1e-6);
  assert.equal(big.verdict, "EXIT");
});

test("safe size is the exact inverse of exit loss", () => {
  // Q = 10000. Safe size for 5% = 10000 * 0.05 / 0.95 = 526.315...
  const p = pool(20000, 0.01);
  near(safeTradeSize(p, 0.05), 526.315789, 1e-6);
  near(safeTradeSize(p, 0.02), 204.081633, 1e-6);
  // A trade at exactly the safe size lands exactly on the cap.
  near(computeExit(p, safeTradeSize(p, 0.05)).exitLoss, 0.05, 1e-12);
  near(computeExit(p, safeTradeSize(p, 0.02)).exitLoss, 0.02, 1e-12);
  // Anything above the safe size breaks the cap.
  assert.ok(computeExit(p, safeTradeSize(p, 0.05) + 1).exitLoss > 0.05);
  // computeExit carries both safe sizes.
  const r = computeExit(p, 500);
  near(r.safeSize5Usd, 526.315789, 1e-6);
  near(r.safeSize2Usd, 204.081633, 1e-6);
});

test("safe size rejects bad caps and empty pools", () => {
  assert.throws(() => safeTradeSize(pool(20000, 0.01), 0), /cap/);
  assert.throws(() => safeTradeSize(pool(20000, 0.01), 1), /cap/);
  assert.throws(() => safeTradeSize(pool(0, 0.01), 0.05), /liquidity/);
});

test("shallowWarning bands", () => {
  const p = pool(20000, 0.01);
  assert.match(shallowWarning(p, 5000), /only \$/); // 50% impact
  assert.match(shallowWarning(p, 1000), /Check the exit/); // 10% impact
  assert.match(shallowWarning(p, 100), /looks fine/); // 1% impact
});

test("poolAge", () => {
  assert.equal(poolAge(null), "unknown");
  assert.equal(poolAge(undefined), "unknown");
  assert.equal(poolAge(new Date(Date.now() + 60000).toISOString()), "unknown");
  assert.equal(poolAge(new Date(Date.now() - 30 * 60000).toISOString()), "30m");
  assert.equal(poolAge(new Date(Date.now() - 5 * 3600000).toISOString()), "5h");
  assert.equal(poolAge(new Date(Date.now() - 3 * 86400000).toISOString()), "3d");
  assert.equal(poolAge(new Date(Date.now() - 60 * 86400000).toISOString()), "2mo");
});

test("fmtUsd / fmtPct", () => {
  assert.equal(fmtUsd(1500000), "1.50M");
  assert.equal(fmtUsd(25000), "25,000");
  assert.equal(fmtUsd(500), "500");
  assert.equal(fmtUsd(50), "50.00");
  assert.equal(fmtUsd(0.5), "0.5000");
  assert.equal(fmtPct(0.0476), "4.8%");
});

test("per-DEX fee notes never claim a blanket 0.25%", () => {
  assert.match(poolFeeNote("pump.fun"), /1%/);
  assert.match(poolFeeNote("PumpSwap"), /0\.25–1\.25%/);
  assert.match(poolFeeNote("Raydium"), /0\.25%/);
  assert.match(poolFeeNote("Orca"), /0\.01–2%/);
  assert.match(poolFeeNote("Meteora"), /0\.1–2%/);
  assert.match(poolFeeNote("SomeNewDex"), /0\.25%/);
});

test("model warnings only where the CPMM assumption fails", () => {
  assert.ok(dexModelWarning("pump.fun"));
  assert.ok(dexModelWarning("Orca"));
  assert.ok(dexModelWarning("Meteora"));
  assert.equal(dexModelWarning("Raydium"), null);
  assert.equal(dexModelWarning("PumpSwap"), null);
});
