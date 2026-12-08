/** Exit math for ExitLine.
 *
 * All figures are derived from the deepest pool's on-chain state as reported
 * by CoinGecko Onchain: `reserve_in_usd` (total liquidity, both sides) and the
 * displayed token price. For a 50/50 constant-product pool the quote side of
 * the pool is worth about half of `reserve_in_usd`, so:
 *
 *   Q = reserve_in_usd / 2   (USD value of the SOL/USDC side you sell into)
 *   P = displayed price      (USD per token)
 *
 * Buying $S of the token:
 *   tokens received  dT = (S/P) * Q / (Q + S)
 *   effective entry price  P_eff = P * (Q + S) / Q
 *   entry impact     = S / Q
 *
 * Selling a position worth $S at the displayed price (S/P tokens) back
 * through the same pool:
 *   proceeds  = Q * S / (Q + S)
 *   exit loss  = S - proceeds = S^2 / (Q + S)
 *   exit loss% = S / (Q + S)
 *
 * Note: in a pure constant-product pool, buying and then immediately selling
 * the *same tokens* back reverses the trade exactly (before fees). The exit
 * loss above is the honest number for the position you hold: you hold $S
 * worth of the token at the quoted price, and the pool can only pay you
 * Q*S/(Q+S) for it. That is the number a retail buyer actually experiences
 * when they try to get out. Figures are shown BEFORE pool swap fees
 * (typically ~0.25% per swap), which make the real exit slightly worse.
 */

export interface PoolSnapshot {
  /** Total liquidity of the pool in USD (both sides), from CoinGecko. */
  reserveUsd: number;
  /** Displayed token price in USD. */
  priceUsd: number;
  /** Pool address on Solana. */
  poolAddress: string;
  /** DEX name, e.g. "Raydium". */
  dex: string;
  /** Pool creation time (ISO string), if known. */
  createdAt?: string | null;
}

export interface ExitResult {
  /** USD trade size the user entered. */
  tradeSizeUsd: number;
  /** Tokens the user would receive for the buy. */
  tokensReceived: number;
  /** Effective entry price in USD (what you actually pay per token). */
  entryPriceUsd: number;
  /** Displayed price in USD. */
  displayedPriceUsd: number;
  /** Entry price impact, as a fraction (0.08 = 8%). */
  entryImpact: number;
  /** USD the user gets back selling a position worth tradeSizeUsd. */
  exitProceedsUsd: number;
  /** USD lost on the exit. */
  exitLossUsd: number;
  /** Exit loss as a fraction (0.08 = 8%). */
  exitLoss: number;
  /** Quote-side depth in USD (what you sell into). */
  quoteDepthUsd: number;
  /** Largest trade size that keeps exit loss at or under 2%. */
  safeSize2Usd: number;
  /** Largest trade size that keeps exit loss at or under 5%. */
  safeSize5Usd: number;
  /** "You are the exit." when exit loss > 5%, else "You can exit." */
  verdict: "EXIT" | "OK";
}

export const EXIT_LOSS_THRESHOLD = 0.05; // 5%

export function computeExit(pool: PoolSnapshot, tradeSizeUsd: number): ExitResult {
  const p = pool.priceUsd;
  const s = tradeSizeUsd;
  if (!Number.isFinite(p) || p <= 0) {
    throw new Error("No usable price for this pool — it may have no trades yet.");
  }
  if (!Number.isFinite(pool.reserveUsd) || pool.reserveUsd <= 0) {
    throw new Error("This pool has no measurable liquidity.");
  }
  if (!Number.isFinite(s) || s <= 0) {
    throw new Error("Trade size must be a positive number.");
  }
  const q = Math.max(pool.reserveUsd / 2, 0.01); // quote-side depth, USD

  const tokensReceived = (s / p) * (q / (q + s));
  const entryPriceUsd = p * ((q + s) / q);
  const entryImpact = s / q;
  const exitProceedsUsd = (q * s) / (q + s);
  const exitLossUsd = s - exitProceedsUsd;
  const exitLoss = s / (q + s);

  return {
    tradeSizeUsd: s,
    tokensReceived,
    entryPriceUsd,
    displayedPriceUsd: p,
    entryImpact,
    exitProceedsUsd,
    exitLossUsd,
    exitLoss,
    quoteDepthUsd: q,
    safeSize2Usd: safeTradeSize(pool, 0.02),
    safeSize5Usd: safeTradeSize(pool, EXIT_LOSS_THRESHOLD),
    verdict: exitLoss > EXIT_LOSS_THRESHOLD ? "EXIT" : "OK",
  };
}

/** Safe Size: the largest trade that keeps exit loss at or under a cap.
 *
 * Exit loss is S / (Q + S). Solving S / (Q + S) = L for S gives
 * S = Q * L / (1 - L). This is the inverse of computeExit, so a trade at
 * exactly the safe size lands exactly on the cap — never above it. */
export function safeTradeSize(pool: PoolSnapshot, maxExitLoss: number): number {
  if (!Number.isFinite(pool.reserveUsd) || pool.reserveUsd <= 0) {
    throw new Error("This pool has no measurable liquidity.");
  }
  if (!Number.isFinite(maxExitLoss) || maxExitLoss <= 0 || maxExitLoss >= 1) {
    throw new Error("Exit-loss cap must be between 0 and 1.");
  }
  const q = Math.max(pool.reserveUsd / 2, 0.01);
  return (q * maxExitLoss) / (1 - maxExitLoss);
}

/** One plain-English warning line for the free shallow check. */
export function shallowWarning(pool: PoolSnapshot, tradeSizeUsd: number): string {
  const q = Math.max(pool.reserveUsd / 2, 0.01);
  const impactPct = (tradeSizeUsd / q) * 100;
  const poolUsd = pool.reserveUsd;
  if (impactPct >= 20) {
    return `This pool holds only $${fmtUsd(poolUsd)} in total. A $${fmtUsd(
      tradeSizeUsd,
    )} buy moves the price about ${impactPct.toFixed(0)}% — and selling it back costs you even more.`;
  }
  if (impactPct >= 5) {
    return `This pool holds $${fmtUsd(
      poolUsd,
    )} in total. A $${fmtUsd(tradeSizeUsd)} buy moves the price about ${impactPct.toFixed(
      1,
    )}%. Check the exit before you buy.`;
  }
  return `This pool holds $${fmtUsd(
    poolUsd,
  )} in total. A $${fmtUsd(tradeSizeUsd)} buy moves the price about ${impactPct.toFixed(
    1,
  )}%. The exit looks fine at this size.`;
}

/** Swap fee for one trade on this pool's DEX, as a short honest line.
 * Fees differ a lot by venue — the old blanket "~0.25% per swap" was wrong
 * for pump.fun's bonding curve (1%) and for concentrated-liquidity tiers
 * that run to 2%. Sources: Raydium / Orca / PumpSwap / Meteora docs as of
 * Dec 2026 (see README). */
export function poolFeeNote(dex: string): string {
  const d = dex.toLowerCase();
  if (d.includes("pump.fun") || d.includes("pumpfun")) {
    return "about 1% per swap (bonding curve)";
  }
  if (d.includes("pumpswap")) {
    return "0.25–1.25% per swap, by market cap";
  }
  if (d.includes("raydium")) {
    return "about 0.25% per swap on standard pools (memecoin pools often 1%)";
  }
  if (d.includes("orca")) {
    return "0.01–2% per swap (concentrated liquidity)";
  }
  if (d.includes("meteora")) {
    return "0.1–2% per swap (dynamic fees)";
  }
  if (d.includes("jupiter")) {
    return "routing fee 0.02–0.5% plus each pool's own swap fee";
  }
  return "about 0.25% per swap";
}

/** Warning when the exit math's constant-product assumption does not hold
 * for this pool type. For CPMM pools (Raydium AMM, PumpSwap) the math is
 * exact; for concentrated-liquidity pools (Orca Whirlpools, Meteora DLMM)
 * the depth near the current price can be far less than total pool value,
 * and for a pump.fun bonding curve the price follows the curve, not x*y=k —
 * so the exit can be worse than the number shown. Returns null when the
 * assumption holds. */
export function dexModelWarning(dex: string): string | null {
  const d = dex.toLowerCase();
  if (d.includes("pump.fun") || d.includes("pumpfun")) {
    return "This token is still on the pump.fun bonding curve, not a constant-product pool — the exit math is an estimate, and the real exit can be worse.";
  }
  if (d.includes("orca") || d.includes("meteora")) {
    return `This is a concentrated-liquidity pool (${dex}) — the depth near the current price can be much less than the pool's total value, so the real exit can be worse than the number shown.`;
  }
  return null;
}

export function fmtUsd(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${Math.round(n).toLocaleString("en-US")}`;
  if (n >= 100) return n.toFixed(0);
  if (n >= 1) return n.toFixed(2);
  return n.toFixed(4);
}

export function fmtPct(frac: number): string {
  return `${(frac * 100).toFixed(1)}%`;
}

/** Pool age in a short human form, e.g. "3h", "2d", "5mo". */
export function poolAge(createdAt?: string | null): string {
  if (!createdAt) return "unknown";
  const ms = Date.now() - new Date(createdAt).getTime();
  if (Number.isNaN(ms) || ms < 0) return "unknown";
  const hours = ms / 3_600_000;
  if (hours < 1) return `${Math.max(1, Math.round(ms / 60_000))}m`;
  if (hours < 24) return `${Math.round(hours)}h`;
  const days = hours / 24;
  if (days < 30) return `${Math.round(days)}d`;
  return `${Math.round(days / 30)}mo`;
}
