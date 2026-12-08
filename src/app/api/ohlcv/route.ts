import { NextResponse } from "next/server";
import { cgGet } from "@/lib/coingecko";

const POOL_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** GET /api/ohlcv?pool=<solana pool address>&range=24h|7d
 * Real price history from CoinGecko Onchain OHLCV (hourly candles, base
 * token, USD). Returns closes sorted oldest-first. A pool too young to
 * have candles returns { points: [] } — the UI then says so honestly
 * instead of drawing a line. The API key never leaves the server. */
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const pool = (searchParams.get("pool") || "").trim();
  const range = searchParams.get("range") || "24h";
  if (!POOL_RE.test(pool)) {
    return NextResponse.json({ error: "That does not look like a Solana pool address." }, { status: 400 });
  }
  if (range !== "24h" && range !== "7d") {
    return NextResponse.json({ error: "range must be 24h or 7d." }, { status: 400 });
  }
  const limit = range === "24h" ? 24 : 168;

  try {
    const data = await cgGet<{
      data: { attributes: { ohlcv_list: [number, number, number, number, number, number][] } };
    }>(
      `/onchain/networks/solana/pools/${pool}/ohlcv/hour?aggregate=1&limit=${limit}&currency=usd&token=base`,
      60,
    );
    const list = data.data?.attributes?.ohlcv_list ?? [];
    // CoinGecko returns newest-first; sort oldest-first for the chart.
    // Keep full candles (t, open, high, low, close) so the UI can draw
    // real candlesticks, plus closes for the line chart.
    const candles = list
      .filter(
        (c) =>
          Array.isArray(c) &&
          Number.isFinite(c[0]) &&
          Number.isFinite(c[1]) &&
          Number.isFinite(c[2]) &&
          Number.isFinite(c[3]) &&
          Number.isFinite(c[4]) &&
          c[4] > 0,
      )
      .map((c) => ({ t: c[0], o: c[1], h: c[2], l: c[3], c: c[4] }))
      .sort((a, b) => a.t - b.t);
    const points = candles.map((c) => ({ t: c.t, close: c.c }));
    return NextResponse.json({ range, points, candles });
  } catch (err) {
    console.error("ohlcv error", err);
    return NextResponse.json({ error: "Price history is unavailable right now." }, { status: 502 });
  }
}
