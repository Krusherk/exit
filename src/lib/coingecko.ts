/** Server-side CoinGecko client. The API key lives in process.env (Vercel env
 * var in production, .env locally) and is NEVER sent to the browser. */

const BASE = "https://pro-api.coingecko.com/api/v3";

function headers(): Record<string, string> {
  const key = process.env.COINGECKO_API_KEY;
  if (!key) throw new Error("COINGECKO_API_KEY is not set");
  return { "x-cg-pro-api-key": key, accept: "application/json" };
}

export async function cgGet<T>(path: string, revalidateSeconds = 30): Promise<T> {
  // One retry on rate-limit (429) or a CoinGecko 5xx, after a short pause:
  // a burst of trending + pool + OHLCV calls can trip the per-minute cap,
  // and a single retry almost always lands. Anything else fails fast.
  let lastErr: Error | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(`${BASE}${path}`, {
      headers: headers(),
      next: { revalidate: revalidateSeconds },
    });
    if (res.ok) return (await res.json()) as T;
    const body = await res.text().catch(() => "");
    lastErr = new Error(`CoinGecko ${path} failed: ${res.status} ${body.slice(0, 200)}`);
    if ((res.status === 429 || res.status >= 500) && attempt === 0) {
      await new Promise((r) => setTimeout(r, 1200));
      continue;
    }
    throw lastErr;
  }
  throw lastErr ?? new Error(`CoinGecko ${path} failed`);
}

/* ---------- Types (subset of what CoinGecko Onchain returns) ---------- */

export interface CgPoolAttributes {
  address: string;
  name: string;
  base_token_price_usd: string;
  quote_token_price_usd: string;
  base_token_price_native_currency: string;
  quote_token_price_native_currency: string;
  pool_created_at: string | null;
  fdv_usd: string | null;
  market_cap_usd: string | null;
  price_change_percentage: { h24: string | null };
  transactions: { h24: { buys: number; sells: number; buyers: number; sellers: number } };
  volume_usd: { h24: string };
  reserve_in_usd: string;
}

export interface CgPool {
  id: string;
  type: "pool";
  attributes: CgPoolAttributes;
  relationships?: {
    base_token?: { data: { id: string; type: string } };
    quote_token?: { data: { id: string; type: string } };
    dex?: { data: { id: string; type: string } };
  };
}

export interface CgTokenAttributes {
  address: string;
  name: string;
  symbol: string;
  image_url: string | null;
  decimals: number;
  total_supply: string;
  price_usd: string;
  fdv_usd: string | null;
  market_cap_usd: string | null;
  total_reserve_in_usd: string;
  volume_usd: { h24: string };
  coingecko_coin_id: string | null;
}

export interface CgToken {
  id: string;
  type: "token";
  attributes: CgTokenAttributes;
  relationships?: { top_pools?: { data: { id: string; type: string }[] } };
}

export interface CgTokenInfoAttributes {
  name: string;
  symbol: string;
  image_url: string | null;
  description: string | null;
  websites: string[];
  gt_score: number | null;
}

export interface CgTopHolder {
  rank: number;
  address: string;
  /** "LP" for the pool's own vault, null for a normal wallet. */
  label: string | null;
  amount: string;
  percentage: string;
  value: string;
}

export interface CgTopHoldersResponse {
  data: {
    id: string;
    type: string;
    attributes: { last_updated_at: string; holders: CgTopHolder[] };
  };
}

export function poolDex(pool: CgPool, includedDexes: { id: string; attributes: { name: string } }[]): string {
  const dexId = pool.relationships?.dex?.data?.id;
  const found = includedDexes.find((d) => d.id === dexId);
  if (found) return found.attributes.name;
  return dexDisplayName(dexId);
}

/** Human display name for a CoinGecko/GeckoTerminal dex id. The token
 * endpoint's `include` only supports `top_pools` (not `dex`), so the pool
 * route cannot resolve names from `included` — this map is the fallback.
 * Unknown ids get a title-cased version of the id, never the raw slug. */
const DEX_DISPLAY_NAMES: Record<string, string> = {
  raydium: "Raydium",
  orca: "Orca",
  meteora: "Meteora",
  pumpswap: "PumpSwap",
  pumpfun: "pump.fun",
  "pump.fun": "pump.fun",
  jupiter: "Jupiter",
  lifinity: "Lifinity",
  aldrin: "Aldrin",
  saber: "Saber",
  saros: "Saros",
  dexlab: "Dexlab",
  bonfida: "Bonfida",
  creama: "Cream",
  mercurial: "Mercurial",
  solana: "Solana",
};

export function dexDisplayName(dexId?: string | null): string {
  if (!dexId) return "DEX";
  const lower = dexId.toLowerCase();
  if (DEX_DISPLAY_NAMES[lower]) return DEX_DISPLAY_NAMES[lower];
  // Unknown id: "some-dex" -> "Some Dex", never the raw slug.
  return dexId
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function poolQuoteMint(pool: CgPool): string | null {
  const id = pool.relationships?.quote_token?.data?.id;
  if (!id) return null;
  return id.replace(/^solana_/, "");
}

export function poolBaseMint(pool: CgPool): string | null {
  const id = pool.relationships?.base_token?.data?.id;
  if (!id) return null;
  return id.replace(/^solana_/, "");
}
