import { NextResponse } from "next/server";
import {
  cgGet,
  poolDex,
  poolBaseMint,
  type CgPool,
  type CgToken,
  type CgTokenInfoAttributes,
  type CgTopHolder,
  type CgTopHoldersResponse,
} from "@/lib/coingecko";

const SOL_MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** GET /api/pool?mint=<solana mint>
 * Free shallow check data: token identity + the deepest Solana DEX pool
 * (largest reserve_in_usd) + top-holder concentration. */
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const mint = (searchParams.get("mint") || "").trim();
  if (!SOL_MINT_RE.test(mint)) {
    return NextResponse.json({ error: "That does not look like a Solana mint address." }, { status: 400 });
  }

  try {
    const [tokenRes, infoRes, holdersRes] = await Promise.allSettled([
      // NOTE: this endpoint's `include` supports `top_pools` only — adding
      // `dex` makes CoinGecko reject the call, which used to surface as a
      // misleading "no pool found". DEX names come from dexDisplayName.
      cgGet<{
        data: CgToken;
        included?: CgPool[];
      }>(`/onchain/networks/solana/tokens/${mint}?include=top_pools`, 30),
      cgGet<{ data: { attributes: CgTokenInfoAttributes } }>(
        `/onchain/networks/solana/tokens/${mint}/info`,
        300,
      ),
      cgGet<CgTopHoldersResponse>(`/onchain/networks/solana/tokens/${mint}/top_holders`, 120),
    ]);

    if (tokenRes.status === "rejected") {
      const msg = String((tokenRes.reason as Error)?.message ?? tokenRes.reason ?? "");
      // A rate limit or CoinGecko outage is NOT "no pool found" — say so,
      // or the user thinks the token is dead when the API just throttled us.
      if (/429|5\d\d|rate/i.test(msg)) {
        return NextResponse.json(
          { error: "CoinGecko is busy right now (rate limit). Wait a few seconds and try again." },
          { status: 502 },
        );
      }
      // Only a real 404 from CoinGecko means "no pool". Any other failure
      // (e.g. a bad request from our side) must surface as a 502, or it
      // hides the real cause behind a misleading "not found".
      if (!/404/.test(msg)) {
        console.error("pool lookup failed (not a 404)", msg);
        return NextResponse.json(
          { error: "CoinGecko lookup failed. Try again in a moment." },
          { status: 502 },
        );
      }
      return NextResponse.json(
        { error: "No Solana pool found for that mint on CoinGecko. It may be too new, delisted, or the address is wrong." },
        { status: 404 },
      );
    }

    const token = tokenRes.value.data;
    const pools = (tokenRes.value.included ?? []).filter((p) => p.type === "pool");
    if (pools.length === 0) {
      return NextResponse.json({ error: "This token has no Solana pools on CoinGecko yet." }, { status: 404 });
    }

    // Deepest pool = largest reserve in USD.
    const dexes =
      (tokenRes.value as unknown as { included?: { id: string; type: string; attributes: { name: string } }[] }).included?.filter(
        (i) => i.type === "dex",
      ) ?? [];
    const sorted = [...pools].sort(
      (a, b) => Number(b.attributes.reserve_in_usd || 0) - Number(a.attributes.reserve_in_usd || 0),
    );
    const pool = sorted[0];
    const a = pool.attributes;
    const reserveUsd = Number(a.reserve_in_usd || 0);
    const priceUsd = Number(a.base_token_price_usd || token.attributes.price_usd || 0);
    if (!(reserveUsd > 0)) {
      return NextResponse.json(
        { error: "This pool has no measurable liquidity — there is nothing to sell into." },
        { status: 400 },
      );
    }
    if (!(priceUsd > 0)) {
      return NextResponse.json(
        { error: "No usable price for this pool — it may have no trades yet." },
        { status: 400 },
      );
    }

    // Concentration: largest holder that is NOT the pool itself.
    // CoinGecko labels the pool vault "LP" in the top-holders list.
    let topHolderPct: number | null = null;
    let topHolderAddress: string | null = null;
    if (holdersRes.status === "fulfilled") {
      const holders = holdersRes.value.data?.attributes?.holders ?? [];
      for (const h of holders) {
        if (h.label === "LP") continue; // the pool vault, not a wallet
        topHolderPct = Number(h.percentage);
        topHolderAddress = h.address;
        break;
      }
    }

    const info =
      infoRes.status === "fulfilled" ? infoRes.value.data.attributes : null;

    return NextResponse.json({
      mint,
      name: token.attributes.name,
      symbol: token.attributes.symbol,
      image: token.attributes.image_url ?? info?.image_url ?? null,
      decimals: token.attributes.decimals,
      totalSupply: token.attributes.total_supply,
      priceUsd,
      volume24hUsd: Number(token.attributes.volume_usd?.h24 || 0),
      marketCapUsd: Number(token.attributes.market_cap_usd || 0),
      description: info?.description ?? null,
      pool: {
        address: a.address,
        name: a.name,
        dex: poolDex(pool, dexes),
        reserveUsd,
        priceUsd,
        createdAt: a.pool_created_at,
        volume24hUsd: Number(a.volume_usd?.h24 || 0),
        buys24h: a.transactions?.h24?.buys ?? 0,
        sells24h: a.transactions?.h24?.sells ?? 0,
        priceChange24h: a.price_change_percentage?.h24 != null ? Number(a.price_change_percentage.h24) : null,
        baseMint: poolBaseMint(pool),
        fdvUsd: Number(a.fdv_usd || 0),
      },
      otherPools: sorted.slice(1, 3).map((p) => ({
        address: p.attributes.address,
        dex: poolDex(p, dexes),
        reserveUsd: Number(p.attributes.reserve_in_usd || 0),
      })),
      concentration: {
        topHolderPct,
        topHolderAddress,
        flagged: topHolderPct !== null && topHolderPct > 50,
      },
    });
  } catch (err) {
    console.error("pool error", err);
    return NextResponse.json({ error: "CoinGecko lookup failed. Try again in a moment." }, { status: 502 });
  }
}
