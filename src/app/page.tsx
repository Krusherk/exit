"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { computeExit, fmtPct, fmtUsd, poolAge, shallowWarning, poolFeeNote, dexModelWarning, type ExitResult } from "@/lib/exitMath";
import { buildExitPaymentTx, newReference, checkPayerFunds, isBlockhashError, EXIT_TEST_PRICE_USDC } from "@/lib/payment";
import { downloadReceipt } from "@/lib/receipt";

interface TrendingItem {
  poolAddress: string;
  mint: string;
  name: string;
  symbol: string;
  image: string | null;
  dex: string;
  priceUsd: number;
  priceChange24h: number | null;
  reserveUsd: number;
  volume24hUsd: number;
  createdAt: string | null;
  buys24h: number;
  sells24h: number;
}

interface PoolData {
  mint: string;
  name: string;
  symbol: string;
  image: string | null;
  priceUsd: number;
  volume24hUsd: number;
  marketCapUsd: number;
  pool: {
    address: string;
    name: string;
    dex: string;
    reserveUsd: number;
    priceUsd: number;
    createdAt: string | null;
    volume24hUsd: number;
    buys24h: number;
    sells24h: number;
    fdvUsd: number;
    priceChange24h: number | null;
  };
  otherPools: { address: string; dex: string; reserveUsd: number }[];
  concentration: { topHolderPct: number | null; topHolderAddress: string | null; flagged: boolean };
}

interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

type Phase = "idle" | "loading" | "shallow" | "paying" | "verifying" | "verify-failed" | "unlocked" | "error";
type DetailTab = "overview" | "pool" | "holders" | "receipt";

/** Generated coin tiles (black square, white logo) for the four canonical
 * coins. Any other token keeps its live CoinGecko image over a black tile
 * with initials fallback. */
const COIN_TILES: Record<string, string> = {
  BTC: "/assets/coin-btc.webp",
  ETH: "/assets/coin-eth.webp",
  USDT: "/assets/coin-usdt.webp",
  LTC: "/assets/coin-ltc.webp",
};

function coinTile(symbol: string): string | null {
  return COIN_TILES[symbol.toUpperCase()] ?? null;
}

/** Compact price for chart axis labels (tiny long-tail prices need 6dp). */
function fmtPrice(p: number): string {
  if (p >= 1) return p.toFixed(2);
  if (p >= 0.01) return p.toFixed(4);
  return p.toFixed(6);
}

/** Deterministic barcode bar widths from a string — same string, same bars. */
function ticketBars(seed: string, count: number): number[] {
  const bars: number[] = [];
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  for (let i = 0; i < count; i++) {
    h = Math.imul(h ^ (h >>> 13), 0x5bd1e995);
    h ^= h >>> 15;
    bars.push(2 + (Math.abs(h) % 4));
  }
  return bars;
}

/** Group candles into at most maxBuckets buckets (first open, max high,
 * min low, last close) so a 7d series still draws as readable candles. */
function aggregateCandles(candles: Candle[], maxBuckets: number): Candle[] {
  if (candles.length <= maxBuckets) return candles;
  const size = Math.ceil(candles.length / maxBuckets);
  const out: Candle[] = [];
  for (let i = 0; i < candles.length; i += size) {
    const chunk = candles.slice(i, i + size);
    out.push({
      t: chunk[0].t,
      o: chunk[0].o,
      h: Math.max(...chunk.map((c) => c.h)),
      l: Math.min(...chunk.map((c) => c.l)),
      c: chunk[chunk.length - 1].c,
    });
  }
  return out;
}

export default function Home() {
  const { connection } = useConnection();
  const { publicKey, sendTransaction, connected } = useWallet();

  const [mintInput, setMintInput] = useState("");
  const [trending, setTrending] = useState<TrendingItem[]>([]);
  const [trendingError, setTrendingError] = useState<string | null>(null);
  const [showAllTrending, setShowAllTrending] = useState(false);
  const [gridMode, setGridMode] = useState(false);
  const [pool, setPool] = useState<PoolData | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [tradeSize, setTradeSize] = useState("500");
  const [exitResult, setExitResult] = useState<ExitResult | null>(null);
  const [receiptRef, setReceiptRef] = useState<string | null>(null);
  const [showExplainer, setShowExplainer] = useState(false);
  const [copied, setCopied] = useState(false);
  const [detailTab, setDetailTab] = useState<DetailTab>("overview");
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [showProfile, setShowProfile] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  // Saved tokens persist on this device — the star must mean something
  // after a reload, and the profile sheet lists them.
  const [savedTokens, setSavedTokens] = useState<{ mint: string; symbol: string; name: string }[]>([]);
  useEffect(() => {
    try {
      const raw = localStorage.getItem("exitline:saved");
      if (raw) setSavedTokens(JSON.parse(raw));
    } catch { /* ignore corrupt storage */ }
  }, []);
  const persistSaved = useCallback((next: { mint: string; symbol: string; name: string }[]) => {
    setSavedTokens(next);
    try { localStorage.setItem("exitline:saved", JSON.stringify(next)); } catch { /* ignore */ }
  }, []);
  const saved = pool ? savedTokens.some((t) => t.mint === pool.mint) : false;
  const toggleSaved = useCallback(() => {
    if (!pool) return;
    if (savedTokens.some((t) => t.mint === pool.mint)) {
      persistSaved(savedTokens.filter((t) => t.mint !== pool.mint));
    } else {
      persistSaved([{ mint: pool.mint, symbol: pool.symbol, name: pool.name }, ...savedTokens]);
    }
  }, [pool, savedTokens, persistSaved]);
  const [nav, setNav] = useState<"home" | "trending" | "search" | "receipt">("home");
  // A signed-but-not-yet-verified payment. Kept in state AND sessionStorage
  // so a refresh (or a dropped RPC call) during verification does not force
  // the user to pay a second 0.50 USDC for the same test — the retry path
  // reuses this signature instead of building a new payment.
  const [pendingPayment, setPendingPayment] = useState<{ signature: string; reference: string; mint: string } | null>(null);
  const storePendingPayment = useCallback((p: { signature: string; reference: string; mint: string } | null) => {
    setPendingPayment(p);
    try {
      if (p) sessionStorage.setItem("exitline:pending-payment", JSON.stringify(p));
      else sessionStorage.removeItem("exitline:pending-payment");
    } catch {
      // storage unavailable — the in-memory copy still works for this page.
    }
  }, []);
  // ?ticket=preview shows the receipt ticket with the REAL computed exit
  // math for the live pool, without paying — for local design review only.
  // It is OFF unless the build sets NEXT_PUBLIC_TICKET_PREVIEW=1: in
  // production the paywall must not have a one-click bypass in the URL.
  const ticketPreviewEnabled = process.env.NEXT_PUBLIC_TICKET_PREVIEW === "1";
  const [ticketPreview, setTicketPreview] = useState(false);
  useEffect(() => {
    if (
      ticketPreviewEnabled &&
      new URLSearchParams(window.location.search).get("ticket") === "preview"
    ) {
      setTicketPreview(true);
    }
  }, [ticketPreviewEnabled]);

  // Price history — real CoinGecko OHLCV candles per range, fetched when a
  // token is checked. A range only appears if it actually returned >= 2
  // candles; if neither did, the UI says so instead of drawing a line.
  const [ohlcv, setOhlcv] = useState<Record<string, { t: number; close: number }[]>>({});
  const [candles, setCandles] = useState<Record<string, Candle[]>>({});
  const [ohlcvRange, setOhlcvRange] = useState<"24h" | "7d">("24h");
  const [ohlcvLoading, setOhlcvLoading] = useState(false);
  const [ohlcvEmpty, setOhlcvEmpty] = useState(false);

  // Top-trending token's price history, for the thin black line chart on
  // the lime trending panel — real closes, same source as the detail chart.
  const [topOhlcv, setTopOhlcv] = useState<Record<string, { t: number; close: number }[]>>({});
  const [topRange, setTopRange] = useState<"24h" | "7d">("24h");

  const poolAddress = pool?.pool.address;
  useEffect(() => {
    if (!poolAddress) return;
    let cancelled = false;
    setOhlcv({});
    setCandles({});
    setOhlcvEmpty(false);
    setOhlcvLoading(true);
    setOhlcvRange("24h");
    Promise.all(
      (["24h", "7d"] as const).map(async (range) => {
        try {
          const res = await fetch(
            `/api/ohlcv?pool=${encodeURIComponent(poolAddress)}&range=${range}`,
          );
          const data = await res.json();
          const pts = res.ok && Array.isArray(data.points) ? data.points : [];
          const cdl = res.ok && Array.isArray(data.candles) ? data.candles : [];
          return {
            range,
            points: pts as { t: number; close: number }[],
            candles: cdl as Candle[],
          };
        } catch {
          return { range, points: [] as { t: number; close: number }[], candles: [] as Candle[] };
        }
      }),
    ).then((results) => {
      if (cancelled) return;
      const next: Record<string, { t: number; close: number }[]> = {};
      const nextC: Record<string, Candle[]> = {};
      for (const r of results) {
        if (r.points.length >= 2) next[r.range] = r.points;
        if (r.candles.length >= 2) nextC[r.range] = r.candles;
      }
      setOhlcv(next);
      setCandles(nextC);
      if (!next["24h"] && next["7d"]) setOhlcvRange("7d");
      if (Object.keys(next).length === 0) setOhlcvEmpty(true);
      setOhlcvLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [poolAddress]);

  const chartPoints = ohlcv[ohlcvRange] ?? [];
  const chartMin = chartPoints.length ? Math.min(...chartPoints.map((p) => p.close)) : 0;
  const chartMax = chartPoints.length ? Math.max(...chartPoints.map((p) => p.close)) : 0;
  const rangeCandles = useMemo(
    () => aggregateCandles(candles[ohlcvRange] ?? [], 42),
    [candles, ohlcvRange],
  );
  const candleMin = rangeCandles.length ? Math.min(...rangeCandles.map((c) => c.l)) : 0;
  const candleMax = rangeCandles.length ? Math.max(...rangeCandles.map((c) => c.h)) : 0;

  // 24h / 7d change from the real candles (last close vs first open).
  const rangeChange = useMemo(() => {
    const list = candles[ohlcvRange];
    if (!list || list.length < 2) return null;
    const first = list[0].o;
    const last = list[list.length - 1].c;
    if (!first || first <= 0) return null;
    return (last - first) / first;
  }, [candles, ohlcvRange]);

  // Live data: trending pools refresh every 30 seconds. The numbers are
  // fetched from CoinGecko on every refresh — nothing is hardcoded. The
  // API routes cache for 30–60s, so a refresh can return the same figures
  // until that cache rolls over.
  useEffect(() => {
    const loadTrending = () => {
      if (document.hidden) return;
      fetch("/api/trending")
        .then((r) => r.json())
        .then((d) => {
          if (d.items) {
            setTrending(d.items);
            setTrendingError(null);
            setLastUpdated(new Date());
          } else setTrendingError(d.error ?? "Could not load trending pools.");
        })
        .catch(() => setTrendingError("Could not load trending pools."));
    };
    loadTrending();
    const id = setInterval(loadTrending, 30_000);
    return () => clearInterval(id);
  }, []);

  // Price history for the hottest trending token, for the lime panel chart.
  const topPoolAddress = trending[0]?.poolAddress;
  useEffect(() => {
    if (!topPoolAddress) return;
    const top = { poolAddress: topPoolAddress };
    let cancelled = false;
    Promise.all(
      (["24h", "7d"] as const).map(async (range) => {
        try {
          const res = await fetch(
            `/api/ohlcv?pool=${encodeURIComponent(top.poolAddress)}&range=${range}`,
          );
          const data = await res.json();
          const pts = res.ok && Array.isArray(data.points) ? data.points : [];
          return { range, points: pts as { t: number; close: number }[] };
        } catch {
          return { range, points: [] as { t: number; close: number }[] };
        }
      }),
    ).then((results) => {
      if (cancelled) return;
      const next: Record<string, { t: number; close: number }[]> = {};
      for (const r of results) if (r.points.length >= 2) next[r.range] = r.points;
      setTopOhlcv(next);
      if (!next["24h"] && next["7d"]) setTopRange("7d");
    });
    return () => {
      cancelled = true;
    };
  }, [topPoolAddress]);

  const topToken = trending[0] ?? null;
  const topPoints = topOhlcv[topRange] ?? [];
  const topMin = topPoints.length ? Math.min(...topPoints.map((p) => p.close)) : 0;
  const topMax = topPoints.length ? Math.max(...topPoints.map((p) => p.close)) : 0;

  // Scroll the detail section into view once it mounts — the scroll in
  // checkToken runs before #detail exists, so it cannot work there.
  const poolMint = pool?.mint;
  useEffect(() => {
    if (poolMint) document.getElementById("detail")?.scrollIntoView({ behavior: "smooth" });
  }, [poolMint]);

  // Keep the selected pool live: silent refresh every 30 seconds, without
  // resetting the tab, phase or receipt. Paused while a payment is being
  // signed or verified, so the numbers the user paid on cannot move
  // mid-payment. The paid receipt itself is a snapshot and never changes.
  useEffect(() => {
    if (!poolMint || phase === "paying" || phase === "verifying" || phase === "loading") return;
    const id = setInterval(() => {
      if (document.hidden) return;
      fetch(`/api/pool?mint=${encodeURIComponent(poolMint)}`)
        .then((r) => r.json())
        .then((data) => {
          if (data && data.pool) {
            setPool(data);
            setLastUpdated(new Date());
          }
        })
        .catch(() => {
          // Keep showing the last good figures; the next refresh retries.
        });
    }, 30_000);
    return () => clearInterval(id);
  }, [poolMint, phase]);

  const tradeSizeNum = useMemo(() => {
    const n = Number(tradeSize);
    return Number.isFinite(n) && n > 0 ? n : 500;
  }, [tradeSize]);

  const checkToken = useCallback(async (mint: string) => {
    const m = mint.trim();
    if (!m) {
      setError("Paste a token mint address first — or pick one from Trending below.");
      return;
    }
    setPhase("loading");
    setError(null);
    setPool(null);
    setExitResult(null);
    setReceiptRef(null);
    setDetailTab("overview");
    // A pending payment belongs to the token it was made for — checking a
    // different token voids it (the user can still retry it by going back).
    setPendingPayment((prev) => {
      if (prev && prev.mint.toLowerCase() !== m.toLowerCase()) {
        try { sessionStorage.removeItem("exitline:pending-payment"); } catch { /* ignore */ }
        return null;
      }
      return prev;
    });
    try {
      const res = await fetch(`/api/pool?mint=${encodeURIComponent(m)}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Lookup failed.");
      setPool(data);
      setPhase("shallow");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Lookup failed.");
      setPhase("error");
    }
  }, []);

  // Manual refresh: update the pool figures in place. It must NOT go
  // through checkToken, which resets the phase and wipes a paid receipt.
  const refreshPoolNow = useCallback(async () => {
    if (!pool || refreshing) return;
    setRefreshing(true);
    try {
      const res = await fetch(`/api/pool?mint=${encodeURIComponent(pool.mint)}`);
      const data = await res.json();
      if (res.ok && data.pool) {
        setPool(data);
        setLastUpdated(new Date());
      } else {
        setError(data.error ?? "Refresh failed — showing the last good figures.");
      }
    } catch {
      setError("Refresh failed — showing the last good figures.");
    } finally {
      setRefreshing(false);
    }
  }, [pool, refreshing]);

  // Errors render above Trending; bring them into view so a failed tap
  // never looks like a dead button.
  useEffect(() => {
    if (error) document.getElementById("app-error")?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [error]);

  // Resume a payment that was signed but not yet verified when the page
  // reloaded (or the RPC dropped mid-verification): re-open its token and
  // offer the no-charge retry instead of a fresh payment.
  const pendingRestored = useRef(false);
  useEffect(() => {
    if (pendingRestored.current) return;
    pendingRestored.current = true;
    try {
      const raw = sessionStorage.getItem("exitline:pending-payment");
      if (!raw) return;
      const p = JSON.parse(raw) as { signature: string; reference: string; mint: string };
      if (!p?.signature || !p?.reference || !p?.mint) return;
      setPendingPayment(p);
      setMintInput(p.mint);
      void checkToken(p.mint).then(() => setPhase("verify-failed"));
    } catch {
      // Corrupt stored payment — ignore it; the user can pay fresh.
    }
  }, [checkToken]);

  const backToTrending = useCallback(() => {
    setPool(null);
    setExitResult(null);
    setReceiptRef(null);
    setPhase("idle");
    setError(null);
    setNav("trending");
    document.getElementById("trending")?.scrollIntoView({ behavior: "smooth" });
  }, []);

  const exitPreview = useMemo(() => {
    if (!pool) return null;
    return computeExit(
      { reserveUsd: pool.pool.reserveUsd, priceUsd: pool.pool.priceUsd, poolAddress: pool.pool.address, dex: pool.pool.dex, createdAt: pool.pool.createdAt },
      tradeSizeNum,
    );
  }, [pool, tradeSizeNum]);

  // What the receipt UI shows: the paid result, or the live computed
  // preview when ?ticket=preview is on.
  const shownExit = exitResult ?? (ticketPreview ? exitPreview : null);
  const shownRef = receiptRef ?? (ticketPreview ? "preview-no-payment" : null);
  const unlockedForCurrent =
    (phase === "unlocked" && exitResult !== null) || (ticketPreview && exitPreview !== null);

  /** Verify one signed payment against the server. Retries a few times
   * because the RPC needs a moment to index the transaction; returns the
   * server's error message when it never verifies. */
  const verifyPayment = useCallback(async (signature: string, reference: string, payer: string) => {
    let lastErr = "";
    for (let attempt = 0; attempt < 4; attempt++) {
      const res = await fetch("/api/verify-payment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ signature, reference, payer }),
      });
      const data = await res.json();
      if (res.ok && data.ok) return { ok: true as const, error: "" };
      lastErr = data.error ?? "Verification failed.";
      await new Promise((r) => setTimeout(r, 5000));
    }
    return { ok: false as const, error: lastErr || "Payment could not be verified on-chain." };
  }, []);

  /** Retry verification for a payment that was already signed — no new
   * charge, same signature and reference. */
  const retryVerification = useCallback(async () => {
    if (!pool || !exitPreview || !pendingPayment || !publicKey) return;
    setPhase("verifying");
    setError(null);
    const { ok, error } = await verifyPayment(
      pendingPayment.signature,
      pendingPayment.reference,
      publicKey.toBase58(),
    );
    if (ok) {
      setExitResult(exitPreview);
      setReceiptRef(pendingPayment.reference);
      storePendingPayment(null);
      setPhase("unlocked");
      setDetailTab("receipt");
    } else {
      setError(`${error} Your payment is still on-chain — retry verification, or check it in your wallet before paying again.`);
      setPhase("verify-failed");
    }
  }, [pool, exitPreview, pendingPayment, publicKey, verifyPayment, storePendingPayment]);

  const runExitTest = useCallback(async () => {
    if (!pool || !exitPreview) return;
    if (!connected || !publicKey) {
      setError("Connect Phantom first — the 0.50 USDC payment is signed in your own wallet.");
      return;
    }
    setPhase("paying");
    setError(null);
    // Local copy of the signed payment: the state update from
    // storePendingPayment is async, so the closure's pendingPayment would
    // still be stale if verification fails on this same run.
    let signed: { signature: string; reference: string } | null = null;
    try {
      // Preflight: fail fast with a clear message instead of signing a
      // transaction that cannot land (no USDC, or no SOL for fees/rent).
      const fundsError = await checkPayerFunds(connection, publicKey);
      if (fundsError) throw new Error(fundsError);

      const reference = newReference();
      let signature: string;
      try {
        const tx = await buildExitPaymentTx(connection, publicKey, reference);
        signature = await sendTransaction(tx, connection);
      } catch (e) {
        // The blockhash lives only ~30s now — if the user took longer than
        // that to approve in Phantom, preflight rejects with BlockhashNotFound
        // and nothing was sent, so rebuilding with a fresh blockhash and
        // asking the user to sign again is safe. Any other send error is
        // NOT retried automatically: the transaction may already be on its
        // way, and signing a second payment would double-charge.
        if (!isBlockhashError(e)) throw e;
        const tx2 = await buildExitPaymentTx(connection, publicKey, reference);
        signature = await sendTransaction(tx2, connection);
      }
      signed = { signature, reference };
      // Persist the signed payment immediately: if verification fails, the
      // page reloads, or the RPC drops, the user retries verification for
      // free instead of paying a second 0.50 USDC.
      storePendingPayment({ signature, reference, mint: pool.mint });
      setPhase("verifying");
      // Give the RPC a moment to index the transaction.
      await new Promise((r) => setTimeout(r, 4000));
      const { ok, error } = await verifyPayment(signature, reference, publicKey.toBase58());
      if (!ok) throw new Error(error);
      setExitResult(exitPreview);
      setReceiptRef(reference);
      storePendingPayment(null);
      setPhase("unlocked");
      setDetailTab("receipt");
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Payment failed.";
      // A signed-but-unverified payment keeps its retry path; anything
      // earlier (rejected in Phantom, no funds, expired blockhash on the
      // second try) goes back to the free check with a clear message.
      if (signed) {
        setError(`${msg} Your payment is still on-chain — retry verification below, or check it in your wallet before paying again.`);
        setPhase("verify-failed");
      } else {
        setError(msg);
        setPhase("shallow");
      }
    }
  }, [pool, exitPreview, connected, publicKey, connection, sendTransaction, verifyPayment, storePendingPayment]);

  const shareOnX = useCallback(() => {
    if (!pool || !shownExit) return;
    const text =
      shownExit.verdict === "EXIT"
        ? `I ran ${pool.symbol} through @ExitLine: buying $${fmtUsd(
            shownExit.tradeSizeUsd,
          )} and selling it back loses ${fmtPct(shownExit.exitLoss)}. I am the exit. Safe size here is $${fmtUsd(Math.floor(shownExit.safeSize5Usd))}.`
        : `I ran ${pool.symbol} through @ExitLine: buying $${fmtUsd(
            shownExit.tradeSizeUsd,
          )} and selling it back loses only ${fmtPct(shownExit.exitLoss)}. I can exit. Safe size here is $${fmtUsd(Math.floor(shownExit.safeSize5Usd))}.`;
    window.open(`https://twitter.com/intent/tweet?text=${encodeURIComponent(text)}`, "_blank");
  }, [pool, shownExit]);

  const download = useCallback(() => {
    if (!pool || !shownExit) return;
    void downloadReceipt({
      symbol: pool.symbol,
      name: pool.name,
      verdict: shownExit.verdict,
      tradeSizeUsd: shownExit.tradeSizeUsd,
      entryImpact: shownExit.entryImpact,
      entryPriceUsd: shownExit.entryPriceUsd,
      displayedPriceUsd: shownExit.displayedPriceUsd,
      exitProceedsUsd: shownExit.exitProceedsUsd,
      exitLossUsd: shownExit.exitLossUsd,
      exitLoss: shownExit.exitLoss,
      safeSize5Usd: shownExit.safeSize5Usd,
      safeSize2Usd: shownExit.safeSize2Usd,
      poolReserveUsd: pool.pool.reserveUsd,
      dex: pool.pool.dex,
      date: new Date().toISOString().slice(0, 10),
      reference: shownRef,
      feeNote: poolFeeNote(pool.pool.dex),
    });
  }, [pool, shownExit, shownRef]);

  const copyMint = useCallback(async () => {
    if (!pool) return;
    try {
      await navigator.clipboard.writeText(pool.mint);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("Could not copy the mint address.");
    }
  }, [pool]);

  const visibleTrending = showAllTrending ? trending : trending.slice(0, 4);

  return (
    <main className="mx-auto w-full max-w-2xl px-4 pb-28 pt-6">
      {/* Header — avatar left, bell + grid right, wallet as the blue pill. */}
      <header className="flex items-center justify-between gap-2">
        <button
          onClick={() => setShowProfile(true)}
          aria-label="Open profile"
          className="shrink-0 rounded-full active:scale-95"
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/assets/avatar.webp" alt="" className="h-10 w-10 rounded-full object-cover" />
        </button>
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => document.getElementById("evidence")?.scrollIntoView({ behavior: "smooth" })}
            aria-label="Why this exists"
            className="flex h-10 w-10 items-center justify-center rounded-full text-white/80 active:scale-95"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="10" />
              <path d="M12 16v-4M12 8h.01" />
            </svg>
          </button>
          <button
            onClick={() => {
              setGridMode(!gridMode);
              document.getElementById("trending")?.scrollIntoView({ behavior: "smooth" });
            }}
            aria-label={gridMode ? "Show trending as a list" : "Show trending as a grid"}
            className={`flex h-10 w-10 items-center justify-center rounded-full active:scale-95 ${gridMode ? "bg-white text-black" : "text-white/80"}`}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
              <rect x="3" y="3" width="8" height="8" rx="2" />
              <rect x="13" y="3" width="8" height="8" rx="2" />
              <rect x="3" y="13" width="8" height="8" rx="2" />
              <rect x="13" y="13" width="8" height="8" rx="2" />
            </svg>
          </button>
          <WalletMultiButton style={{ background: "#2f6bff", color: "#ffffff", borderRadius: 999, height: 40, fontSize: 14, fontWeight: 700 }} />
        </div>
      </header>

      {/* Sticky section nav — plain words, real anchors, so a first-time
          visitor can see what this page does and jump straight to it. */}
      <nav
        aria-label="On this page"
        className="sticky top-3 z-40 mt-4 flex flex-wrap justify-center gap-1 rounded-[24px] bg-black/90 p-1.5 shadow-2xl ring-1 ring-white/15 backdrop-blur sm:rounded-full"
      >
        {[
          ["Check a token", "#token-input"],
          ["How it works", "#how-it-works"],
          ["The problem", "#problem"],
          ["Free vs paid", "#free-vs-paid"],
          ["Evidence", "#evidence"],
        ].map(([label, href]) => (
          <a
            key={href}
            href={href}
            className="shrink-0 rounded-full px-3.5 py-2 text-[13px] font-bold text-white/80 transition hover:bg-white/10 hover:text-white active:scale-95"
          >
            {label}
          </a>
        ))}
      </nav>

      {/* Hero — FinSync "New Era Begins" style: lime panel, big glossy blue
          3D shapes, huge bold black headline, blue button. The generated
          image keeps its cubes in the upper right and plain lime at the
          bottom left, where the headline sits. */}
      <section className="relative mt-4 overflow-hidden rounded-[28px]">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/assets/hero-shapes.png"
          alt=""
          className="absolute inset-0 h-full w-full object-cover object-[72%_12%]"
        />
        {/* Lime scrim over the lower part of the image, so the headline and
            subtext always sit on clean lime — like the FinSync reference,
            where the headline never crosses a blue shape. */}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-[70%] bg-gradient-to-t from-[#86e400] via-[#86e400]/85 to-transparent" />
        <div className="relative px-5 pb-6 pt-44 sm:pt-56">
          <p className="text-xs font-black uppercase tracking-[0.2em] text-black/60">
            ExitLine · Solana
          </p>
          <h2 className="mt-2 text-[42px] font-black leading-[0.95] tracking-tight text-black sm:text-[52px]">
            Know the exit.
            <br />
            Before you buy.
          </h2>
          <p className="mt-3 max-w-md text-[15px] font-medium leading-relaxed text-black/70">
            The part that wrecks people on memecoins usually isn&apos;t the entry —
            it&apos;s finding out your position is bigger than the exit. ExitLine
            shows what you get back when you sell, and the most you can buy and
            still get out, before you tap buy.
          </p>
          <div className="mt-5 flex gap-2">
            <button
              onClick={() => document.getElementById("token-input")?.scrollIntoView({ behavior: "smooth" })}
              className="flex-1 rounded-full bg-[var(--blue)] py-4 text-base font-bold text-white active:scale-[0.98]"
            >
              Check a token
            </button>
            <a
              href="#how-it-works"
              className="flex items-center rounded-full bg-black px-5 py-4 text-base font-bold text-white active:scale-[0.98]"
            >
              How it works
            </a>
          </div>
          <p className="mt-3 text-[13px] font-semibold text-black/60">
            Free check first — no wallet needed. You only connect a wallet if
            you want the paid exit test.
          </p>
        </div>
      </section>

      {/* How it works — the whole product in three steps, before the tool,
          so nobody has to guess what the check below actually does. */}
      <section id="how-it-works" className="mt-6 scroll-mt-36 rounded-[28px] bg-[var(--panel)] p-5">
        <h3 className="text-lg font-black text-white">How it works</h3>
        <p className="mt-1 text-sm leading-relaxed text-[var(--muted)]">
          Before you size in, ask how much you can sell without shoving the
          price through the floor. ExitLine answers that in three steps:
        </p>
        <ol className="mt-4 space-y-3">
          {[
            [
              "1",
              "Pick a token",
              "Tap one from Trending below, or paste any Solana token mint address into the check box.",
            ],
            [
              "2",
              "Free check — know your size",
              "See how much real money is in the pool, and the most you can buy and still get out losing under 5%. No wallet, no payment.",
            ],
            [
              "3",
              "Paid test — your exact number (optional)",
              "Pay 0.50 USDC, enter your trade size, and get the exact dollars you would get back selling, a plain verdict — “You can exit.” or “You are the exit.” — and a shareable Exit Receipt.",
            ],
          ].map(([n, title, body]) => (
            <li key={n} className="flex gap-3 rounded-2xl bg-black p-4">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--lime)] text-sm font-black text-black">
                {n}
              </span>
              <span>
                <span className="block text-sm font-bold text-white">{title}</span>
                <span className="mt-0.5 block text-sm leading-relaxed text-[var(--muted)]">{body}</span>
              </span>
            </li>
          ))}
        </ol>
        <a
          href="#example"
          className="mt-4 inline-block text-sm font-bold text-[var(--blue-pale)] underline active:opacity-80"
        >
          See a worked example with real numbers →
        </a>
      </section>

      {/* Token input */}
      <section id="token-input" className="mt-6 scroll-mt-36 rounded-[28px] bg-[var(--panel)] p-5">
        <label className="text-xs font-semibold uppercase tracking-wider text-[var(--muted)]">
          Token mint address
        </label>
        <div className="mt-2 flex gap-2">
          <input
            id="mint-field"
            value={mintInput}
            onChange={(e) => setMintInput(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && checkToken(mintInput)}
            placeholder="Paste a Solana mint, e.g. 35i6ZR8NEtRDLZwsBJ3UvfzwvZaJpoPRDxqufB5Rpump"
            className="min-w-0 flex-1 rounded-full border border-[var(--line)] bg-black px-4 py-3 text-sm text-white outline-none placeholder:text-[#5a5a75] focus:border-[var(--blue)]"
          />
          <button
            onClick={() => checkToken(mintInput)}
            disabled={phase === "loading"}
            className="shrink-0 rounded-full bg-[var(--blue)] px-5 py-3 text-sm font-bold text-white disabled:opacity-50 active:scale-[0.98]"
          >
            {phase === "loading" ? "Checking…" : "Check"}
          </button>
        </div>
      </section>

      {error && (
        <section id="app-error" className="mt-4 scroll-mt-24 rounded-2xl border border-[#5a2323] bg-[#2a1212] p-4 text-sm text-[#ffb3b3]">
          {error}
        </section>
      )}

      {/* Trending — "My Meme Coins" lime panel: lime background, huge black
          figure, change pill, thin black line chart on gridlines, time
          pills, then a black panel with asset rows. */}
      <section id="trending" className="mt-6 scroll-mt-36 overflow-hidden rounded-[28px]">
        <div className="relative">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/assets/lime-panel.png"
            alt=""
            className="absolute inset-0 h-full w-full object-cover object-right-top"
          />
          <div className="relative px-5 pb-8 pt-5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <button onClick={() => setShowProfile(true)} aria-label="Open profile" className="shrink-0 rounded-full active:scale-95">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src="/assets/avatar.webp" alt="" className="h-9 w-9 rounded-full object-cover" />
                </button>
                <button
                  onClick={() => setShowAllTrending(!showAllTrending)}
                  className="truncate text-[15px] font-bold text-black active:scale-[0.98]"
                >
                  Trending on Solana ▾
                </button>
              </div>
              <button
                onClick={() => document.getElementById("token-input")?.scrollIntoView({ behavior: "smooth" })}
                aria-label="Check a token"
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--blue)] text-2xl font-bold text-white active:scale-95"
              >
                +
              </button>
            </div>

            {topToken && (
              <>
                <p className="mt-5 text-center text-xs font-semibold uppercase tracking-wider text-black/50">
                  Hottest pool · ${topToken.symbol}
                </p>
                <p className="mt-1 text-center text-[40px] font-black leading-none tracking-tight text-black">
                  ${fmtUsd(topToken.reserveUsd)}
                </p>
                <div className="mt-2 flex justify-center">
                  {topToken.priceChange24h !== null && Number.isFinite(topToken.priceChange24h) ? (
                    <span
                      className={`rounded-full px-3 py-1 text-xs font-bold ${
                        topToken.priceChange24h >= 0 ? "bg-black text-[var(--lime)]" : "bg-black text-[var(--red)]"
                      }`}
                    >
                      {topToken.priceChange24h >= 0 ? "+" : ""}
                      {topToken.priceChange24h.toFixed(2)}% (24h)
                    </span>
                  ) : (
                    <span className="rounded-full bg-black px-3 py-1 text-xs font-bold text-white">
                      24h vol ${fmtUsd(topToken.volume24hUsd)}
                    </span>
                  )}
                </div>

                {/* Thin black line chart on gridlines — real closes for the
                    hottest token. Nothing drawn when there is no history. */}
                {topPoints.length >= 2 ? (
                  <div className="mt-4">
                    <svg viewBox="0 0 320 120" className="h-auto w-full" role="img" aria-label={`Price chart for ${topToken.symbol}`}>
                      {(() => {
                        const W = 320, H = 120, PL = 4, PR = 62, PT = 8, PB = 6;
                        const span = topMax - topMin || topMax || 1;
                        const x = (i: number) => PL + (i / (topPoints.length - 1)) * (W - PL - PR);
                        const y = (v: number) => PT + (1 - (v - topMin) / span) * (H - PT - PB);
                        const pts = topPoints.map((p, i) => `${x(i).toFixed(1)},${y(p.close).toFixed(1)}`).join(" ");
                        const ticks = [topMax, topMin + span * 0.5, topMin];
                        return (
                          <>
                            {ticks.map((t) => (
                              <g key={t}>
                                <line x1={PL} x2={W - PR} y1={y(t)} y2={y(t)} stroke="rgba(0,0,0,0.14)" strokeWidth="1" strokeDasharray="3 3" />
                                <text x={W - PR + 6} y={y(t) + 4} fill="rgba(0,0,0,0.55)" fontSize="10" fontWeight="600">
                                  {fmtPrice(t)}
                                </text>
                              </g>
                            ))}
                            <polyline points={pts} fill="none" stroke="#000000" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" />
                          </>
                        );
                      })()}
                    </svg>
                    <div className="mt-2 flex justify-center gap-2">
                      {(["24h", "7d"] as const).map(
                        (range) =>
                          topOhlcv[range] && (
                            <button
                              key={range}
                              onClick={() => setTopRange(range)}
                              className={`rounded-full px-4 py-1.5 text-xs font-bold active:scale-95 ${
                                topRange === range ? "bg-[var(--blue)] text-white" : "text-black/60"
                              }`}
                            >
                              {range === "24h" ? "1D" : "1W"}
                            </button>
                          ),
                      )}
                    </div>
                  </div>
                ) : (
                  <p className="mt-4 text-center text-xs font-semibold text-black/50">
                    No price history for this pool yet.
                  </p>
                )}
              </>
            )}
            {!topToken && !trendingError && (
              <p className="mt-6 text-center text-sm font-semibold text-black/60">Loading trending pools…</p>
            )}
            {trendingError && <p className="mt-6 text-center text-sm font-semibold text-black">{trendingError}</p>}
          </div>
        </div>

        {/* Black asset panel, overlapping the lime like the reference. */}
        <div className="relative -mt-5 rounded-t-[28px] bg-black px-5 pb-5 pt-5">
          <div className="grid grid-cols-[1fr_auto_auto] gap-3 text-[11px] font-semibold uppercase tracking-wider text-white/40">
            <span>Asset</span>
            <span className="text-right">Price</span>
            <span className="text-right">Pool</span>
          </div>
          {trendingError ? null : gridMode ? (
            <div className="mt-3 grid grid-cols-2 gap-2">
              {visibleTrending.map((t) => {
                const tile = coinTile(t.symbol);
                return (
                  <button
                    key={t.poolAddress}
                    onClick={() => {
                      setMintInput(t.mint);
                      checkToken(t.mint);
                    }}
                    className="rounded-2xl border border-white/10 bg-white/[0.04] p-3 text-left active:scale-[0.99]"
                  >
                    <span className="relative flex h-9 w-9 items-center justify-center overflow-hidden rounded-xl bg-black text-xs font-black text-white ring-1 ring-white/15">
                      {tile ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={tile} alt="" className="absolute inset-0 h-full w-full object-cover" />
                      ) : (
                        <>
                          {t.symbol.slice(0, 2)}
                          {t.image ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={t.image} alt="" className="absolute inset-0 h-full w-full object-cover" onError={(e) => { e.currentTarget.style.display = "none"; }} />
                          ) : null}
                        </>
                      )}
                    </span>
                    <span className="mt-2 block truncate text-sm font-bold text-white">{t.name}</span>
                    <span className="block text-xs text-white/50">${t.symbol} · {t.dex}</span>
                    <span className="mt-1 block text-sm font-bold text-white">${fmtUsd(t.reserveUsd)}</span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div>
              {visibleTrending.map((t) => {
                const tile = coinTile(t.symbol);
                const chg = t.priceChange24h;
                return (
                  <button
                    key={t.poolAddress}
                    onClick={() => {
                      setMintInput(t.mint);
                      checkToken(t.mint);
                    }}
                    className="grid w-full grid-cols-[1fr_auto_auto] items-center gap-3 border-b border-white/[0.06] py-3 text-left active:opacity-80"
                  >
                    <span className="flex min-w-0 items-center gap-3">
                      <span className="relative flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-full bg-black text-sm font-black text-white ring-1 ring-white/15">
                        {tile ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={tile} alt="" className="absolute inset-0 h-full w-full object-cover" />
                        ) : (
                          <>
                            {t.symbol.slice(0, 2)}
                            {t.image ? (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img src={t.image} alt="" className="absolute inset-0 h-full w-full object-cover" onError={(e) => { e.currentTarget.style.display = "none"; }} />
                            ) : null}
                          </>
                        )}
                      </span>
                      <span className="min-w-0">
                        <span className="block truncate text-[15px] font-bold text-white">{t.name}</span>
                        <span className="block text-xs text-white/50">${t.symbol}</span>
                      </span>
                    </span>
                    <span className="text-right">
                      <span className="block text-sm font-bold text-white">${fmtPrice(t.priceUsd)}</span>
                      {chg !== null && Number.isFinite(chg) && (
                        <span className={`block text-xs font-bold ${chg >= 0 ? "text-[var(--green)]" : "text-[var(--red)]"}`}>
                          {chg >= 0 ? "+" : ""}{chg.toFixed(2)}%
                        </span>
                      )}
                    </span>
                    <span className="text-right">
                      <span className="block text-sm font-bold text-white">${fmtUsd(t.reserveUsd)}</span>
                      <span className="block text-xs text-white/50">{t.dex}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {trending.length > 4 && (
            <button onClick={() => setShowAllTrending(!showAllTrending)} className="mt-3 w-full text-center text-xs font-bold text-[var(--blue-pale)]">
              {showAllTrending ? "show less" : `see all ${trending.length} trending pools`}
            </button>
          )}
          {trending.length === 0 && !trendingError && (
            <p className="mt-3 text-sm text-white/50">Loading trending pools…</p>
          )}
        </div>
      </section>

      {/* Detail — BONK dark screen: tabs (Overview blue pill / Pool /
          Holders / Receipt), huge price figure, red/green 24h pill, real
          candlestick chart, stats, Statistics section. */}
      {pool && exitPreview && (
        <section id="detail" className="mt-6 scroll-mt-36 rounded-[28px] bg-[var(--panel)] p-5">
          <div className="flex items-center">
            <button onClick={backToTrending} aria-label="Back to trending" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/10 text-white active:scale-95">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M15 18l-6-6 6-6" />
              </svg>
            </button>
            <h3 className="min-w-0 flex-1 truncate text-center text-[15px] font-bold text-white">
              {pool.symbol}
              <span className="ml-2 rounded-full bg-white/10 px-2 py-0.5 text-[11px] font-semibold text-white/60">
                {pool.pool.dex}
              </span>
            </h3>
            <button
              onClick={toggleSaved}
              aria-label={saved ? "Remove from saved" : "Save this token"}
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full active:scale-95 ${saved ? "bg-[var(--amber)] text-black" : "bg-white/10 text-white/80"}`}
            >
              <svg width="17" height="17" viewBox="0 0 24 24" fill={saved ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
                <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
              </svg>
            </button>
          </div>

          {/* Tabs */}
          <div className="mt-4 flex gap-1 overflow-x-auto">
            {(["overview", "pool", "holders", "receipt"] as const).map((tab) => (
              <button
                key={tab}
                onClick={() => setDetailTab(tab)}
                className={`shrink-0 rounded-full px-3 py-2 text-[13px] font-bold capitalize active:scale-95 sm:px-4 sm:text-sm ${
                  detailTab === tab ? "bg-[var(--blue)] text-white" : "text-white/50"
                }`}
              >
                {tab}
                {tab === "receipt" && unlockedForCurrent ? " ✓" : ""}
              </button>
            ))}
          </div>

          {detailTab === "overview" && (
            <>
              {/* Huge price + 24h pill */}
              <div className="mt-4">
                <p className="text-center text-[40px] font-black leading-none tracking-tight text-white">
                  {fmtPrice(pool.priceUsd)} $
                </p>
                <div className="mt-2 flex justify-center">
                  {pool.pool.priceChange24h !== null && Number.isFinite(pool.pool.priceChange24h) ? (
                    <span
                      className={`rounded-full px-3 py-1 text-xs font-bold ${
                        pool.pool.priceChange24h >= 0
                          ? "bg-[#0d2b18] text-[var(--green)]"
                          : "bg-[#3a0d0d] text-[var(--red)]"
                      }`}
                    >
                      {pool.pool.priceChange24h >= 0 ? "+" : ""}
                      {pool.pool.priceChange24h.toFixed(2)}% (24h)
                    </span>
                  ) : (
                    <span className="rounded-full bg-white/10 px-3 py-1 text-xs font-bold text-white/60">
                      24h change unavailable
                    </span>
                  )}
                </div>
              </div>

              {/* Real candlestick chart — every candle is a CoinGecko OHLCV
                  candle for this pool. Nothing drawn when there is no
                  history. */}
              <div className="mt-4">
                <div className="flex items-center gap-2">
                  {(["24h", "7d"] as const).map(
                    (range) =>
                      candles[range] && (
                        <button
                          key={range}
                          onClick={() => setOhlcvRange(range)}
                          className={`rounded-full px-4 py-2 text-sm font-bold active:scale-95 ${
                            ohlcvRange === range ? "bg-[var(--blue)] text-white" : "text-[var(--muted)]"
                          }`}
                        >
                          {range}
                        </button>
                      ),
                  )}
                  <span className="ml-auto text-[11px] text-[var(--muted)]">Price · CoinGecko</span>
                </div>
                {ohlcvLoading ? (
                  <p className="mt-3 rounded-2xl bg-black p-4 text-sm text-[var(--muted)]">Loading price history…</p>
                ) : ohlcvEmpty ? (
                  <p className="mt-3 rounded-2xl bg-black p-4 text-sm text-[var(--muted)]">
                    No price history available for this pool.
                  </p>
                ) : rangeCandles.length >= 2 ? (
                  <div className="mt-3 rounded-2xl bg-black p-3">
                    <svg viewBox="0 0 320 170" className="h-auto w-full" role="img" aria-label={`Candlestick chart, last ${ohlcvRange}`}>
                      {(() => {
                        const W = 320, H = 170, PL = 6, PR = 66, PT = 14, PB = 10;
                        const span = candleMax - candleMin || candleMax || 1;
                        const n = rangeCandles.length;
                        const slot = (W - PL - PR) / n;
                        const bw = Math.max(2, Math.min(9, slot * 0.62));
                        const x = (i: number) => PL + i * slot + slot / 2;
                        const y = (v: number) => PT + (1 - (v - candleMin) / span) * (H - PT - PB);
                        const ticks = [candleMax, candleMin + span * 0.66, candleMin + span * 0.33, candleMin];
                        const last = rangeCandles[n - 1];
                        return (
                          <>
                            {ticks.map((t) => (
                              <g key={t}>
                                <line x1={PL} x2={W - PR} y1={y(t)} y2={y(t)} stroke="#23233a" strokeWidth="1" />
                                <text x={W - PR + 8} y={y(t) + 4} fill="#9b9bb5" fontSize="11">
                                  {fmtPrice(t)}
                                </text>
                              </g>
                            ))}
                            {rangeCandles.map((c, i) => {
                              const up = c.c >= c.o;
                              const col = up ? "#2fd673" : "#ff5a5a";
                              const top = y(Math.max(c.o, c.c));
                              const hgt = Math.max(1.5, Math.abs(y(c.o) - y(c.c)));
                              return (
                                <g key={c.t}>
                                  <line x1={x(i)} x2={x(i)} y1={y(c.h)} y2={y(c.l)} stroke={col} strokeWidth="1.4" />
                                  <rect x={x(i) - bw / 2} y={top} width={bw} height={hgt} rx="1" fill={col} />
                                </g>
                              );
                            })}
                            <g>
                              <rect x={Math.min(Math.max(x(n - 1) - 34, PL), W - PR - 68)} y={Math.max(y(last.c) - 26, 0)} width="68" height="20" rx="10" fill="#ffffff" />
                              <text x={Math.min(Math.max(x(n - 1), PL + 34), W - PR - 34)} y={Math.max(y(last.c) - 12, 14)} fill="#000000" fontSize="11" fontWeight="700" textAnchor="middle">
                                {fmtPrice(last.c)}
                              </text>
                            </g>
                          </>
                        );
                      })()}
                    </svg>
                    <p className="mt-1 text-center text-[11px] text-[var(--muted)]">
                      ${fmtPrice(candleMin)} low · ${fmtPrice(candleMax)} high · last {ohlcvRange} · {rangeCandles.length} candles
                    </p>
                  </div>
                ) : null}
              </div>

              {/* 24h / 7d change stats, like the BONK screen's Week/Month row */}
              <div className="mt-4 grid grid-cols-3 gap-2 text-center">
                <div>
                  <p className="text-[11px] uppercase tracking-wider text-[var(--muted)]">24h</p>
                  <p className={`mt-1 text-lg font-bold ${pool.pool.priceChange24h !== null && pool.pool.priceChange24h < 0 ? "text-[var(--red)]" : "text-[var(--green)]"}`}>
                    {pool.pool.priceChange24h !== null ? `${pool.pool.priceChange24h >= 0 ? "+" : ""}${pool.pool.priceChange24h.toFixed(2)}%` : "—"}
                  </p>
                </div>
                <div>
                  <p className="text-[11px] uppercase tracking-wider text-[var(--muted)]">7 days</p>
                  <p className={`mt-1 text-lg font-bold ${rangeChange !== null && rangeChange < 0 ? "text-[var(--red)]" : "text-[var(--green)]"}`}>
                    {rangeChange !== null ? `${rangeChange >= 0 ? "+" : ""}${(rangeChange * 100).toFixed(2)}%` : "—"}
                  </p>
                </div>
                <div>
                  <p className="text-[11px] uppercase tracking-wider text-[var(--muted)]">Pool age</p>
                  <p className="mt-1 text-lg font-bold text-white">{poolAge(pool.pool.createdAt)}</p>
                </div>
              </div>

              {/* Circular white action buttons */}
              <div className="mt-5 flex gap-6">
                <button onClick={copyMint} className="flex flex-col items-center gap-1.5 active:scale-95" aria-label="Copy mint address">
                  <span className="flex h-12 w-12 items-center justify-center rounded-full bg-white">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#1d4ed8" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="9" y="9" width="12" height="12" rx="2" />
                      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                    </svg>
                  </span>
                  <span className="text-[11px] font-semibold text-[var(--muted)]">{copied ? "Copied!" : "Copy mint"}</span>
                </button>
                <a href={`https://dexscreener.com/solana/${pool.pool.address}`} target="_blank" rel="noreferrer" className="flex flex-col items-center gap-1.5 active:scale-95" aria-label="Open pool on DexScreener">
                  <span className="flex h-12 w-12 items-center justify-center rounded-full bg-white">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#1d4ed8" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M7 17 17 7" />
                      <path d="M8 7h9v9" />
                    </svg>
                  </span>
                  <span className="text-[11px] font-semibold text-[var(--muted)]">DexScreener</span>
                </a>
                <button onClick={refreshPoolNow} disabled={refreshing} className="flex flex-col items-center gap-1.5 active:scale-95 disabled:opacity-50" aria-label="Refresh pool data">
                  <span className="flex h-12 w-12 items-center justify-center rounded-full bg-white">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#1d4ed8" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                      <path d="M21 3v6h-6" />
                    </svg>
                  </span>
                  <span className="text-[11px] font-semibold text-[var(--muted)]">{refreshing ? "Refreshing…" : "Refresh"}</span>
                </button>
              </div>

              {/* Statistics */}
              <div className="mt-5">
                <p className="text-sm font-bold text-white">Statistics</p>
                <dl className="mt-2 divide-y divide-white/[0.06] text-sm">
                  <div className="flex justify-between py-2.5"><dt className="text-[var(--muted)]">Market cap</dt><dd className="font-bold text-white">{pool.marketCapUsd > 0 ? `$${fmtUsd(pool.marketCapUsd)}` : "—"}</dd></div>
                  <div className="flex justify-between py-2.5"><dt className="text-[var(--muted)]">Volume 24h</dt><dd className="font-bold text-white">${fmtUsd(pool.pool.volume24hUsd)}</dd></div>
                  <div className="flex justify-between py-2.5"><dt className="text-[var(--muted)]">Pool depth</dt><dd className="font-bold text-white">${fmtUsd(pool.pool.reserveUsd)}</dd></div>
                  <div className="flex justify-between py-2.5"><dt className="text-[var(--muted)]">24h trades</dt><dd className="font-bold text-white">{pool.pool.buys24h + pool.pool.sells24h} ({pool.pool.buys24h} buys / {pool.pool.sells24h} sells)</dd></div>
                  <div className="flex justify-between py-2.5"><dt className="text-[var(--muted)]">Deepest pool</dt><dd className="font-bold text-white">{pool.pool.dex}</dd></div>
                </dl>
              </div>

              {/* Trade size + pay */}
              <div className="mt-5">
                <label className="text-xs font-semibold uppercase tracking-wider text-[var(--muted)]">
                  Your trade size (USD)
                </label>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {[100, 500, 1000].map((v) => (
                    <button
                      key={v}
                      onClick={() => setTradeSize(String(v))}
                      className={`rounded-full px-4 py-2 text-sm font-bold active:scale-95 ${
                        tradeSizeNum === v ? "bg-white text-black" : "text-[var(--muted)]"
                      }`}
                    >
                      ${v}
                    </button>
                  ))}
                  <input
                    value={tradeSize}
                    onChange={(e) => setTradeSize(e.target.value.replace(/[^0-9.]/g, ""))}
                    // If the field is left empty, zero or invalid, snap it
                    // back to 500 — the math uses 500 for those values, so
                    // the box must show 500 too, or the receipt would say
                    // $500 while the box says 0.
                    onBlur={() => {
                      const n = Number(tradeSize);
                      if (!Number.isFinite(n) || n <= 0) setTradeSize("500");
                    }}
                    inputMode="decimal"
                    className="w-24 rounded-full border border-[var(--line)] bg-black px-3 py-2 text-sm text-white outline-none focus:border-[var(--blue)]"
                    aria-label="Custom trade size in USD"
                  />
                </div>
              </div>

              {/* Safe Size — the largest buy this pool can actually pay
                  back. Free, because it is the one number that changes
                  what the user does next; the paid test proves the exact
                  loss at their chosen size. */}
              {exitPreview && (
                <div className="mt-5 rounded-[24px] bg-[var(--lime)] p-4 text-black">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p className="text-[11px] font-black uppercase tracking-wider">Most you can buy and still get out</p>
                      <p className="mt-1 text-[34px] font-black leading-none">
                        ${fmtUsd(Math.floor(exitPreview.safeSize5Usd * 100) / 100)}
                      </p>
                      <p className="mt-1 text-sm font-semibold">
                        Buy up to this and selling straight back loses under 5%. That&apos;s the Safe Size.
                      </p>
                      <p className="mt-1 text-xs font-semibold text-black/60">
                        Under 2%: ${fmtUsd(Math.floor(exitPreview.safeSize2Usd * 100) / 100)}
                        {tradeSizeNum > exitPreview.safeSize5Usd
                          ? ` · your $${fmtUsd(tradeSizeNum)} is over that`
                          : ` · your $${fmtUsd(tradeSizeNum)} is inside it`}
                      </p>
                      <p className="mt-1 text-[11px] font-semibold text-black/50">
                        Live pool data · updates every 30s
                        {lastUpdated ? ` · updated ${lastUpdated.toLocaleTimeString()}` : ""}
                      </p>
                    </div>
                    <button
                      onClick={() =>
                        setTradeSize(
                          exitPreview.safeSize5Usd >= 10
                            ? String(Math.floor(exitPreview.safeSize5Usd))
                            : (Math.floor(exitPreview.safeSize5Usd * 100) / 100).toFixed(2),
                        )
                      }
                      className="shrink-0 rounded-full bg-black px-4 py-2.5 text-sm font-black text-white active:scale-95"
                    >
                      Use this amount
                    </button>
                  </div>
                </div>
              )}

              {!unlockedForCurrent && (
                <>
                  {phase === "verify-failed" && pendingPayment ? (
                    <>
                      <div className="mt-5 rounded-2xl border border-[#5a4a1a] bg-[#2a2210] p-4 text-sm leading-relaxed text-white">
                        <span className="font-bold text-[var(--amber)]">Payment signed, not yet verified. </span>
                        Your 0.50 USDC is on-chain — do not pay again unless
                        verification keeps failing after a few tries.
                      </div>
                      <button
                        onClick={retryVerification}
                        className="mt-3 w-full rounded-full bg-[var(--lime)] py-4 text-base font-black text-black disabled:opacity-60 active:scale-[0.99]"
                      >
                        Retry verification — no charge
                      </button>
                      <button
                        onClick={() => {
                          storePendingPayment(null);
                          setError(null);
                          setPhase("shallow");
                        }}
                        className="mt-2 w-full rounded-full bg-white/10 py-3 text-sm font-bold text-white active:scale-[0.99]"
                      >
                        Discard this payment and pay again (0.50 USDC)
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        onClick={runExitTest}
                        disabled={phase === "paying" || phase === "verifying"}
                        className="mt-5 w-full rounded-full bg-[var(--blue)] py-4 text-base font-bold text-white disabled:opacity-60 active:scale-[0.99]"
                      >
                        {phase === "paying"
                          ? "Sign the 0.50 USDC payment in Phantom…"
                          : phase === "verifying"
                            ? "Verifying payment on-chain…"
                            : `Run exit test — ${EXIT_TEST_PRICE_USDC} USDC`}
                      </button>
                      <p className="mt-2 text-center text-xs text-[var(--muted)]">
                        One-time payment, no subscription. You sign in your own wallet — ExitLine never
                        touches your funds. The test runs the real buy-and-sell math on this pool&apos;s curve.
                        If this is the first payment ever, it also creates the treasury&apos;s token
                        account (about 0.002 SOL, one time only).
                      </p>
                    </>
                  )}
                </>
              )}
              {unlockedForCurrent && (
                <button
                  onClick={() => setDetailTab("receipt")}
                  className="mt-5 w-full rounded-full bg-[var(--lime)] py-4 text-base font-black text-black active:scale-[0.99]"
                >
                  View your Exit Receipt →
                </button>
              )}

              <button onClick={() => setShowExplainer(!showExplainer)} className="mt-4 w-full text-left text-sm font-semibold text-[var(--blue-pale)]">
                {showExplainer ? "▾" : "▸"} What does this mean?
              </button>
              {showExplainer && (
                <div className="mt-2 space-y-2 text-sm leading-relaxed text-[var(--muted)]">
                  <p>
                    The price you see on a chart is the price of the <em>last</em> tiny trade,
                    not the price you get for your size. A pool is two piles of tokens. When
                    you buy, you take tokens out of one pile and add dollars to the other —
                    and the price moves against you as you buy. When you sell, the same
                    thing happens in reverse.
                  </p>
                  <p>
                    If the pool is deep (lots of dollars on the other side), your trade barely
                    moves it and you get almost all your money back. If the pool is thin,
                    your own buy pushes the price up and your own sell pushes it down — so
                    the dollars you get back are much less than the dollars you put in.
                    That gap is the exit cost. ExitLine measures it before you buy.
                  </p>
                  <p>
                    This is liquidity math, not financial advice. It does not say whether a
                    token will go up or down — only what the pool can actually pay you if
                    you try to leave.
                  </p>
                </div>
              )}
            </>
          )}

          {detailTab === "pool" && (
            <>
              <div className="mt-5 grid grid-cols-3 gap-2 text-center">
                <div className="rounded-2xl bg-black p-3">
                  <p className="text-[11px] uppercase tracking-wider text-[var(--muted)]">Pool age</p>
                  <p className="mt-1 text-lg font-bold text-white">{poolAge(pool.pool.createdAt)}</p>
                </div>
                <div className="rounded-2xl bg-black p-3">
                  <p className="text-[11px] uppercase tracking-wider text-[var(--muted)]">24h trades</p>
                  <p className="mt-1 text-lg font-bold text-white">{pool.pool.buys24h + pool.pool.sells24h}</p>
                  <p className="text-[11px] text-[var(--muted)]">{pool.pool.buys24h} buys / {pool.pool.sells24h} sells</p>
                </div>
                <div className="rounded-2xl bg-black p-3">
                  <p className="text-[11px] uppercase tracking-wider text-[var(--muted)]">24h volume</p>
                  <p className="mt-1 text-lg font-bold text-white">${fmtUsd(pool.pool.volume24hUsd)}</p>
                  <p className="text-[11px] text-[var(--muted)]">{pool.pool.dex}</p>
                </div>
              </div>

              <div className="card-blue mt-4 rounded-2xl p-4 text-sm leading-relaxed text-white">
                <span className="font-bold">Free check: </span>
                {shallowWarning(
                  { reserveUsd: pool.pool.reserveUsd, priceUsd: pool.pool.priceUsd, poolAddress: pool.pool.address, dex: pool.pool.dex, createdAt: pool.pool.createdAt },
                  tradeSizeNum,
                )}
              </div>

              {/* The exit math assumes a constant-product pool. For a
                  bonding curve or concentrated-liquidity pool that
                  assumption does not hold — say so, instead of showing a
                  precise-looking number with no caveat. */}
              {(() => {
                const modelWarning = dexModelWarning(pool.pool.dex);
                return modelWarning ? (
                  <div className="mt-3 rounded-2xl border border-[#5a4a1a] bg-[#2a2210] p-3 text-sm leading-relaxed text-white">
                    <span className="font-bold text-[var(--amber)]">Model note: </span>
                    {modelWarning}
                  </div>
                ) : null;
              })()}

              {pool.concentration.flagged && pool.concentration.topHolderPct !== null && (
                <div className="mt-3 rounded-2xl border border-[#5a2323] bg-[#2a1212] p-3 text-sm text-white">
                  <span className="font-bold text-[var(--red)]">Concentration flag: </span>
                  one wallet holds {pool.concentration.topHolderPct.toFixed(1)}% of the supply
                  (excluding the pool itself). If it sells, you are the exit.
                </div>
              )}

              {pool.otherPools.length > 0 && (
                <div className="mt-5">
                  <p className="text-sm font-bold text-white">Other pools for this token</p>
                  <div className="mt-2 divide-y divide-white/[0.06] text-sm">
                    {pool.otherPools.map((p) => (
                      <div key={p.address} className="flex justify-between py-2.5">
                        <span className="text-[var(--muted)]">{p.dex}</span>
                        <span className="font-bold text-white">${fmtUsd(p.reserveUsd)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="mt-5 rounded-2xl bg-black p-4 text-sm leading-relaxed text-[var(--muted)]">
                <p className="font-bold text-white">Pool address</p>
                <p className="mt-1 break-all font-mono text-xs">{pool.pool.address}</p>
                <p className="mt-2 font-bold text-white">Token mint</p>
                <p className="mt-1 break-all font-mono text-xs">{pool.mint}</p>
              </div>
            </>
          )}

          {detailTab === "holders" && (
            <>
              <div className="mt-5 rounded-2xl bg-black p-4">
                <p className="text-sm font-bold text-white">Top holder</p>
                {pool.concentration.topHolderPct !== null ? (
                  <>
                    <p className="mt-2 text-[40px] font-black leading-none text-white">
                      {pool.concentration.topHolderPct.toFixed(1)}%
                    </p>
                    <p className="mt-1 text-xs text-[var(--muted)]">of the supply held by one wallet (pool vault excluded)</p>
                    {pool.concentration.topHolderAddress && (
                      <p className="mt-2 break-all font-mono text-xs text-[var(--muted)]">{pool.concentration.topHolderAddress}</p>
                    )}
                  </>
                ) : (
                  <p className="mt-2 text-sm text-[var(--muted)]">
                    Top-holder data is unavailable for this pool right now.
                  </p>
                )}
              </div>
              {pool.concentration.flagged ? (
                <div className="mt-3 rounded-2xl border border-[#5a2323] bg-[#2a1212] p-4 text-sm leading-relaxed text-white">
                  <span className="font-bold text-[var(--red)]">Flagged: </span>
                  one wallet holds more than half the supply. If that wallet sells into
                  this pool, the price collapses and your exit is worth far less than the
                  number on the chart. This is the wallet the exit test is really about.
                </div>
              ) : (
                <p className="mt-3 rounded-2xl bg-black p-4 text-sm leading-relaxed text-[var(--muted)]">
                  No single wallet holds more than half the supply. That does not make the
                  token safe — it only means the exit is not obviously owned by one seller.
                  The pool depth above is still what decides what you get back.
                </p>
              )}
            </>
          )}

          {detailTab === "receipt" && (
            <>
              {unlockedForCurrent && shownExit ? (
                <div className="mt-5 overflow-hidden rounded-[28px] bg-[var(--blue)] p-3 sm:p-4">
                  <p className="pb-2 pt-1 text-center text-sm font-bold text-white/90">Ticket</p>
                  <div className="relative rounded-[24px] bg-white px-4 pb-4 pt-4">
                    <div className="overflow-hidden rounded-[18px]">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src="/assets/ticket-blobs.png" alt="" className="h-36 w-full object-cover" />
                    </div>
                    <h3 className="mt-4 text-center text-[26px] font-black leading-tight text-black">
                      Exit Receipt
                    </h3>
                    <p className={`mt-1 text-center text-sm font-black ${shownExit.verdict === "EXIT" ? "text-[var(--red)]" : "text-[var(--blue)]"}`}>
                      {shownExit.verdict === "EXIT" ? "YOU ARE THE EXIT." : "YOU CAN EXIT."}
                    </p>
                    <p className="mt-1 text-center text-xs text-gray-500">
                      {pool.name} (${pool.symbol}) · {new Date().toISOString().slice(0, 10)} · {pool.pool.dex}
                    </p>

                    {/* Dashed perforation + side notches */}
                    <div className="relative mt-4">
                      <div className="border-t-2 border-dashed border-[var(--blue)]" />
                      <span className="absolute -left-[29px] -top-[13px] h-6 w-6 rounded-full bg-[var(--blue)]" />
                      <span className="absolute -right-[29px] -top-[13px] h-6 w-6 rounded-full bg-[var(--blue)]" />
                    </div>

                    <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-4 text-sm">
                      <div>
                        <dt className="text-xs text-gray-400">Trade size</dt>
                        <dd className="mt-0.5 font-bold text-black">${fmtUsd(shownExit.tradeSizeUsd)}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-gray-400">Entry price</dt>
                        <dd className="mt-0.5 font-bold text-black">${shownExit.entryPriceUsd.toFixed(6)}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-gray-400">Displayed price</dt>
                        <dd className="mt-0.5 font-bold text-black">${shownExit.displayedPriceUsd.toFixed(6)}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-gray-400">Entry impact</dt>
                        <dd className="mt-0.5 font-bold text-black">{fmtPct(shownExit.entryImpact)} above display</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-gray-400">You get back</dt>
                        <dd className="mt-0.5 font-bold text-black">${fmtUsd(shownExit.exitProceedsUsd)}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-gray-400">You lose</dt>
                        <dd className="mt-0.5 font-bold text-black">
                          ${fmtUsd(shownExit.exitLossUsd)} ({fmtPct(shownExit.exitLoss)})
                        </dd>
                      </div>
                      <div>
                        <dt className="text-xs text-gray-400">Safe size (under 5% loss)</dt>
                        <dd className="mt-0.5 font-bold text-black">
                          ${fmtUsd(Math.floor(shownExit.safeSize5Usd * 100) / 100)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-xs text-gray-400">Safe size (under 2% loss)</dt>
                        <dd className="mt-0.5 font-bold text-black">
                          ${fmtUsd(Math.floor(shownExit.safeSize2Usd * 100) / 100)}
                        </dd>
                      </div>
                    </dl>

                    <div className="relative mt-4">
                      <div className="border-t-2 border-dashed border-[var(--blue)]" />
                      <span className="absolute -left-[29px] -top-[13px] h-6 w-6 rounded-full bg-[var(--blue)]" />
                      <span className="absolute -right-[29px] -top-[13px] h-6 w-6 rounded-full bg-[var(--blue)]" />
                    </div>

                    {/* Barcode + payment id — centered, like the ticket
                        reference (the wallet id sits under the barcode). */}
                    <div className="mt-4">
                      <div className="flex h-12 items-stretch justify-center gap-[2px]" aria-hidden="true">
                        {ticketBars(shownRef ?? "exitline", 40).map((w, i) => (
                          <span key={i} style={{ width: w }} className="bg-black" />
                        ))}
                      </div>
                      <p className="mt-2 text-center font-mono text-[11px] text-gray-400">
                        ref {(shownRef ?? "exitline").slice(0, 18)}…
                      </p>
                    </div>

                    <p className="mt-3 text-center text-[11px] leading-relaxed text-gray-400">
                      Figures are before pool swap fees ({poolFeeNote(pool.pool.dex)} on{" "}
                      {pool.pool.dex}), which make the real exit slightly worse. Liquidity math,
                      not financial advice.
                    </p>
                  </div>

                  {/* Bottom row — black download button + lime share row, like the ticket's "Show QR Code" row */}
                  <div className="mt-3 flex items-center gap-3">
                    <button onClick={download} aria-label="Download receipt PNG" className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-black text-white active:scale-95">
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                        <path d="M7 10l5 5 5-5" />
                        <path d="M12 15V3" />
                      </svg>
                    </button>
                    <button onClick={shareOnX} className="flex flex-1 items-center gap-3 rounded-full bg-[var(--lime)] px-4 py-3 text-left active:scale-[0.99]">
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-black">
                        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#c8f542" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <rect x="3" y="3" width="7" height="7" rx="1" />
                          <rect x="14" y="3" width="7" height="7" rx="1" />
                          <rect x="3" y="14" width="7" height="7" rx="1" />
                          <path d="M14 14h3v3h-3zM21 14v.01M14 21v.01M21 21v.01" />
                        </svg>
                      </span>
                      <span className="min-w-0 flex-1 truncate text-sm font-black text-black">Share receipt</span>
                      <span className="shrink-0 text-sm font-black text-black/50">›››</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="mt-5 rounded-2xl bg-black p-5 text-center">
                  <p className="text-base font-bold text-white">No receipt yet</p>
                  <p className="mt-2 text-sm leading-relaxed text-[var(--muted)]">
                    Run the exit test on the Overview tab — 0.50 USDC, one-time — and your
                    Exit Receipt ticket appears here.
                  </p>
                  <button
                    onClick={() => setDetailTab("overview")}
                    className="mt-4 rounded-full bg-[var(--blue)] px-5 py-3 text-sm font-bold text-white active:scale-[0.98]"
                  >
                    Go to Overview
                  </button>
                </div>
              )}
            </>
          )}
        </section>
      )}

      {/* Pitch — what ExitLine is, in plain words. Framing adapted from a
          Solana trader's Reddit post (linked in Why this exists below):
          the entry is rarely what wrecks people; sizing bigger than the
          exit is. */}
      <section id="problem" className="mt-8 scroll-mt-36 rounded-[28px] bg-[var(--panel)] p-5">
        <h3 className="text-lg font-black text-white">The problem: bigger than the exit</h3>
        <div className="mt-3 space-y-3 text-sm leading-relaxed text-[var(--muted)]">
          <p>
            People spend all their energy picking the right memecoin, then size
            the trade like they are buying something actually liquid. The chart
            looks fine. You buy. It even goes your way for a minute. Then it
            turns, you hit sell, and the fill is a lot worse than the price you
            were staring at — not because you froze, but because there was not
            enough real liquidity for the size you put on. You only find that
            out when you need to get out.
          </p>
          <p>
            Market cap will lie to you here. A token can look decent on market
            cap and still have a thin pool. What decides your exit is the pool
            depth — the dollars actually sitting there to pay you back.
          </p>
          <p>
            So the question before sizing in is not “is this coin going up?”
            It is “how much can I sell without shoving the price through the
            floor?” That is the number ExitLine shows you — free, from the
            live pool, before you tap buy.{" "}
            <a href="#how-it-works" className="font-bold text-[var(--blue-pale)] underline active:opacity-80">
              See how it works ↑
            </a>
          </p>
        </div>
      </section>

      {/* Worked example — illustrative numbers only, labelled as such.
          Maths matches the app: pool $20,000 total, so $10,000 on the side
          you sell into; a $1,000 position sells back for
          10,000 x 1,000 / 11,000 = $909. Safe Size at 5% = $526. */}
      <section id="example" className="mt-8 scroll-mt-36 overflow-hidden rounded-[28px]">
        <div className="bg-[var(--lime)] p-5">
          <p className="text-xs font-black uppercase tracking-[0.18em] text-black/60">
            Worked example · illustrative numbers, not a live token
          </p>
          <h3 className="mt-1 text-lg font-black text-black">
            The trap, in dollars
          </h3>
          <p className="mt-2 text-sm font-medium leading-relaxed text-black/70">
            Say a token looks fine on the chart, but its pool only holds
            $20,000 in total — $10,000 of it on the side that pays you when
            you sell. You buy $1,000 worth. The price does not even move
            against you. You sell straight back:
          </p>
          <div className="mt-4 grid grid-cols-3 gap-2 text-center">
            <div className="rounded-2xl bg-black p-3">
              <p className="text-[11px] font-bold uppercase tracking-wide text-white/60">You put in</p>
              <p className="mt-1 text-xl font-black text-white">$1,000</p>
            </div>
            <div className="rounded-2xl bg-black p-3">
              <p className="text-[11px] font-bold uppercase tracking-wide text-white/60">You get back</p>
              <p className="mt-1 text-xl font-black text-[var(--lime)]">$909</p>
            </div>
            <div className="rounded-2xl bg-black p-3">
              <p className="text-[11px] font-bold uppercase tracking-wide text-white/60">Lost exiting</p>
              <p className="mt-1 text-xl font-black text-[var(--red)]">−$91 · 9.1%</p>
            </div>
          </div>
          <p className="mt-4 text-sm font-medium leading-relaxed text-black/70">
            You lost $91 just getting out — your own sell was too big for the
            pool. ExitLine&apos;s free check would have told you first: in a
            pool this size, the most you can buy and still get out losing
            under 5% is about <span className="font-black text-black">$526</span>.
            Size at $526, not $1,000, and the exit stops eating you.
          </p>
          <p className="mt-2 text-xs font-medium text-black/50">
            Example only, before pool swap fees. Your real check uses the live
            pool of the token you pick, refreshed every 30 seconds.
          </p>
          <a
            href="#token-input"
            className="mt-4 block rounded-full bg-[var(--blue)] py-3.5 text-center text-sm font-bold text-white active:scale-[0.98]"
          >
            Check a real token — free
          </a>
        </div>
      </section>

      {/* Free vs paid — why 0.50 USDC exists when the Safe Size is free. */}
      <section id="free-vs-paid" className="mt-8 scroll-mt-36 rounded-[28px] bg-[var(--panel)] p-5">
        <h3 className="text-lg font-black text-white">Free vs paid</h3>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <div className="rounded-2xl bg-black p-4">
            <p className="text-xs font-black uppercase tracking-wider text-[var(--lime)]">Free check</p>
            <ul className="mt-2 space-y-1.5 text-sm leading-relaxed text-[var(--muted)]">
              <li>· How much real money is in the pool</li>
              <li>· Pool age and a plain warning line</li>
              <li>· <span className="font-semibold text-white">Most you can buy and still get out</span> (under 5% exit loss)</li>
              <li>· No wallet needed</li>
            </ul>
          </div>
          <div className="rounded-2xl bg-black p-4 ring-1 ring-[var(--blue)]">
            <p className="text-xs font-black uppercase tracking-wider text-[var(--blue-pale)]">Paid exit test · 0.50 USDC</p>
            <ul className="mt-2 space-y-1.5 text-sm leading-relaxed text-[var(--muted)]">
              <li>· Exact dollars back at <span className="font-semibold text-white">your</span> trade size</li>
              <li>· Plain verdict: “You can exit.” or “You are the exit.”</li>
              <li>· Shareable Exit Receipt as proof</li>
              <li>· Paid from your own wallet, one-time per test</li>
            </ul>
          </div>
        </div>
        <p className="mt-4 text-sm leading-relaxed text-[var(--muted)]">
          Why pay if the free number already helps? The free check tells you
          the safe size. The paid test proves what happens at the size you
          were actually going to trade — the exact dollars, on a receipt you
          can share. If the free number already changed your mind, you never
          need to pay.
        </p>
      </section>

      {/* Evidence */}
      <section id="evidence" className="mt-8 scroll-mt-36">
        <h3 className="text-lg font-bold text-white">Evidence — why this exists</h3>
        <div className="mt-3 space-y-3 text-sm leading-relaxed text-[var(--muted)]">
          <p>
            <span className="font-semibold text-white">77.3% of new DEX tokens bought in their first 6 hours lost half their value within a day.</span>{" "}
            Dexpion Research studied 11,932 new token entries (15–28 Nov 2026) and found age is the
            strongest single signal — the youngest entries crashed 50%+ in 24 hours, with a median
            24-hour change of about −90%.{" "}
            <a className="text-[var(--blue-pale)] underline" href="https://dexpion.com/en/research/" target="_blank" rel="noreferrer">
              Dexpion, “The First 24 Hours”, 28 Nov 2026
            </a>
          </p>
          <p>
            <span className="font-semibold text-white">The $ANSEM exit, 24 Nov 2026.</span>{" "}
            A wallet tied to trader Ansem sold 70.78 million ANSEM. At the pre-crash quote those
            tokens were worth about $2.6 million — the seller walked away with about $1.2 million,
            a 53% haircut on the way out, while the token&apos;s fully diluted value fell from
            $36.6M to $20.6M. One dollar out the door cost other holders about $13 of
            mark-to-market value.{" "}
            <a className="text-[var(--blue-pale)] underline" href="https://www.ainvest.com/news/ansem-60-crash-measured-exit-hack-2611/" target="_blank" rel="noreferrer">
              AInvest, “ANSEM&apos;s 60% Crash Measured the Exit, Not the Hack”
            </a>
          </p>
          <p>
            <span className="font-semibold text-white">Traders say it plainly.</span>{" "}
            “The chart can be green and your sell quote can still be ugly,” wrote
            one commenter on r/pumpfun, under a post arguing the entry is not
            what wrecks people — sizing bigger than the exit is.{" "}
            <a className="text-[var(--blue-pale)] underline" href="https://www.reddit.com/r/pumpfun/comments/1yah4j1/the_part_that_wrecks_people_on_solana_memecoins/" target="_blank" rel="noreferrer">
              r/pumpfun, 1 Dec 2026
            </a>
          </p>
          <p>
            The numbers in ExitLine are always computed live from the pool you are looking at —
            never from a headline. The articles above are the reason to check, not the check
            itself.
          </p>
        </div>
      </section>

      <footer className="mt-10 border-t border-[var(--line)] pt-4 text-xs leading-relaxed text-[var(--muted)]">
        <p>
          Data powered by the CoinGecko API. Prices and pool data are live on-chain figures;
          they move every second. ExitLine shows liquidity math, not financial advice.
        </p>
        <p className="mt-2">
          Built for the CoinGecko Long Tail hackathon, Consumer Apps track. No token, no
          custody, no trading engine — the only on-chain action is your own 0.50 USDC
          payment for an exit test.
        </p>
      </footer>

      {/* Profile sheet — opened by the avatar. Wallet status, saved
          tokens (persisted on this device), and how ExitLine works.
          No accounts: the wallet address is the only identity. */}
      {showProfile && (
        <div className="fixed inset-0 z-[60] flex items-end justify-center bg-black/70" role="dialog" aria-label="Profile">
          <button aria-label="Close profile" className="absolute inset-0" onClick={() => setShowProfile(false)} />
          <div className="relative max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-t-[28px] bg-[var(--panel)] p-5 pb-8">
            <div className="flex items-center gap-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/assets/avatar.webp" alt="" className="h-12 w-12 rounded-full object-cover" />
              <div className="min-w-0 flex-1">
                <p className="text-base font-black text-white">Your ExitLine</p>
                <p className="truncate text-xs text-[var(--muted)]">
                  {connected && publicKey
                    ? `Wallet ${publicKey.toBase58().slice(0, 4)}…${publicKey.toBase58().slice(-4)} connected`
                    : "No wallet connected — connect Phantom to run a paid exit test"}
                </p>
              </div>
              <button
                onClick={() => setShowProfile(false)}
                aria-label="Close"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/10 text-white active:scale-95"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
                  <path d="M18 6 6 18M6 6l12 12" />
                </svg>
              </button>
            </div>

            <p className="mt-5 text-xs font-black uppercase tracking-wider text-[var(--muted)]">Saved tokens</p>
            {savedTokens.length === 0 ? (
              <p className="mt-2 text-sm leading-relaxed text-[var(--muted)]">
                Nothing saved yet. Open a token and tap the star — it will live here.
              </p>
            ) : (
              <div className="mt-2 divide-y divide-white/[0.06]">
                {savedTokens.map((t) => (
                  <div key={t.mint} className="flex items-center gap-2 py-2.5">
                    <button
                      onClick={() => {
                        setShowProfile(false);
                        setMintInput(t.mint);
                        checkToken(t.mint);
                      }}
                      className="min-w-0 flex-1 text-left active:opacity-80"
                    >
                      <span className="block truncate text-sm font-bold text-white">{t.name}</span>
                      <span className="block text-xs text-[var(--muted)]">${t.symbol}</span>
                    </button>
                    <button
                      onClick={() => persistSaved(savedTokens.filter((s) => s.mint !== t.mint))}
                      aria-label={`Remove ${t.symbol} from saved`}
                      className="shrink-0 rounded-full bg-white/10 px-3 py-1.5 text-xs font-bold text-white active:scale-95"
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            )}

            <p className="mt-5 text-xs font-black uppercase tracking-wider text-[var(--muted)]">How it works</p>
            <div className="mt-2 space-y-2 text-sm leading-relaxed text-[var(--muted)]">
              <p>1. Pick a trending token or paste a mint. The free check shows pool depth and the most you can buy and still get out (the Safe Size).</p>
              <p>2. Pay 0.50 USDC in your own wallet for the full exit test and receipt.</p>
              <p>3. Figures are live CoinGecko pool data, refreshed every 30 seconds. Liquidity maths, not financial advice.</p>
            </div>
            <button
              onClick={() => {
                setShowProfile(false);
                document.getElementById("evidence")?.scrollIntoView({ behavior: "smooth" });
              }}
              className="mt-5 w-full rounded-full bg-[var(--blue)] py-3.5 text-sm font-bold text-white active:scale-[0.99]"
            >
              Why this exists
            </button>
          </div>
        </div>
      )}

      {/* Floating bottom nav — like the meme-coins phone: black pill, four
          icons, the active one in a blue circle. */}
      <nav className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2" aria-label="Sections">
        <div className="flex items-center gap-1 rounded-full bg-black/90 p-1.5 shadow-2xl ring-1 ring-white/15 backdrop-blur">
          <button
            onClick={() => {
              setNav("home");
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
            aria-label="Home"
            className={`flex h-11 w-11 items-center justify-center rounded-full active:scale-95 ${nav === "home" ? "bg-[var(--blue)] text-white" : "text-white/70"}`}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 3l9 8h-3v9h-5v-6h-2v6H6v-9H3l9-8z" />
            </svg>
          </button>
          <button
            onClick={() => {
              setNav("trending");
              document.getElementById("trending")?.scrollIntoView({ behavior: "smooth" });
            }}
            aria-label="Trending"
            className={`flex h-11 w-11 items-center justify-center rounded-full active:scale-95 ${nav === "trending" ? "bg-[var(--blue)] text-white" : "text-white/70"}`}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M4 6h16M4 12h16M4 18h10" />
            </svg>
          </button>
          <button
            onClick={() => {
              setNav("search");
              document.getElementById("token-input")?.scrollIntoView({ behavior: "smooth" });
              setTimeout(() => document.getElementById("mint-field")?.focus(), 450);
            }}
            aria-label="Search a token"
            className={`flex h-11 w-11 items-center justify-center rounded-full active:scale-95 ${nav === "search" ? "bg-[var(--blue)] text-white" : "text-white/70"}`}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <circle cx="11" cy="11" r="7" />
              <path d="M21 21l-4.3-4.3" />
            </svg>
          </button>
          <button
            onClick={() => {
              setNav("receipt");
              if (pool) {
                setDetailTab("receipt");
                document.getElementById("detail")?.scrollIntoView({ behavior: "smooth" });
              } else {
                setError("No receipt yet — pick a trending token or paste a mint, then run the exit test.");
              }
            }}
            aria-label="Exit receipt"
            className={`flex h-11 w-11 items-center justify-center rounded-full active:scale-95 ${nav === "receipt" ? "bg-[var(--blue)] text-white" : "text-white/70"}`}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 9V7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v2a2.5 2.5 0 0 0 0 5v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2a2.5 2.5 0 0 0 0-5z" />
              <path d="M13 5v2M13 11v2M13 17v2" strokeDasharray="1 3" />
            </svg>
          </button>
        </div>
      </nav>
    </main>
  );
}
