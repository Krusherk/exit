import { NextResponse } from "next/server";
import { cgGet, dexDisplayName, type CgPool } from "@/lib/coingecko";

/** GET /api/trending — trending Solana pools from CoinGecko Onchain.
 * Returns a small, UI-ready list: the hottest Solana pools right now. */
export async function GET() {
  try {
    const data = await cgGet<{
      data: CgPool[];
      included?: { id: string; type: string; attributes: { name: string; symbol: string; image_url: string | null; address: string } }[];
    }>("/onchain/networks/solana/trending_pools?include=base_token%2Cdex&page=1", 60);

    const items = data.data.slice(0, 12).map((pool) => {
      const a = pool.attributes;
      const baseId = pool.relationships?.base_token?.data?.id ?? "";
      const base = data.included?.find((t) => t.id === baseId);
      const dexId = pool.relationships?.dex?.data?.id ?? "";
      // Resolve the human DEX name from `included` — the raw id ("raydium")
      // is what the UI used to show. Falls back to the display-name map.
      const dexName =
        data.included?.find((t) => t.id === dexId && t.type === "dex")?.attributes?.name ??
        dexDisplayName(dexId);
      return {
        poolAddress: a.address,
        mint: base?.attributes.address ?? baseId.replace(/^solana_/, ""),
        name: base?.attributes.name ?? a.name,
        symbol: base?.attributes.symbol ?? "",
        image: base?.attributes.image_url ?? null,
        dex: dexName,
        priceUsd: Number(a.base_token_price_usd || 0),
        priceChange24h: Number.isFinite(Number(a.price_change_percentage?.h24))
          ? Number(a.price_change_percentage.h24)
          : null,
        reserveUsd: Number(a.reserve_in_usd || 0),
        volume24hUsd: Number(a.volume_usd?.h24 || 0),
        createdAt: a.pool_created_at,
        buys24h: a.transactions?.h24?.buys ?? 0,
        sells24h: a.transactions?.h24?.sells ?? 0,
      };
    });

    return NextResponse.json({ items });
  } catch (err) {
    console.error("trending error", err);
    return NextResponse.json({ error: "Could not load trending pools." }, { status: 502 });
  }
}
