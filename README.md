# ExitLine — Are you the exit?

**Know the exit. Before you buy.**

ExitLine is a one-tap exit reality check for long-tail Solana tokens.
Before you buy a trending token, it tells you, in dollars, what you get
back when you sell — the most you can buy and still get out — and whether
you are the exit liquidity.

Live: <https://exitline-six.vercel.app>

Built for the **CoinGecko Long Tail hackathon, Consumer Apps track**
(build window 1–15 Dec 2026, submissions close 15 Dec 2026 23:59 UTC).

## The pitch

The part that wrecks people on memecoins usually isn't the entry.

People spend all their energy picking the right token, then size the
trade like they are buying something actually liquid. The chart looks
fine. You buy. It even goes your way for a minute. Then it turns, you
hit sell, and the fill is a lot worse than the price you were staring
at — not because you froze, but because there was not enough real
liquidity for the size you put on. You only find that out when you need
to get out.

You can be decent at reading a move and still get wrecked if your
position is bigger than the exit. Market cap will lie to you here: a
token can look decent on market cap and still have a thin pool, and a
lot of early "volume" is the same wallets passing size around. What
decides your exit is pool depth — the dollars actually sitting there to
pay you back.

ExitLine checks the exit before you size in. The free check shows the
pool depth and the **Safe Size**: the most you can buy and still sell
straight back losing under 5%. The paid exit test (0.50 USDC) proves
the exact dollars at your trade size and gives you a shareable Exit
Receipt.

That framing comes from traders themselves — see the r/pumpfun thread
below, where one commenter put it plainly: "The chart can be green and
your sell quote can still be ugly."

## The problem

A trending token's price is a quote, not a promise. The pool that looks like
a market can be a one-way door: your own buy pushes the price up and your
own sell pushes it down, so the dollars you get back are much less than the
dollars you put in.

- **Dexpion Research, "The First 24 Hours", 28 Nov 2026** — of 11,932 new
  DEX token entries (15–28 Nov 2026), **77.3% of entries younger than 6 hours
  lost half their value within 24 hours**, with a median 24-hour change of
  about −90%. Age is the strongest single signal.
  <https://dexpion.com/en/research/>
- **AInvest, "ANSEM's 60% Crash Measured the Exit, Not the Hack", 24 Nov
  2026** — a wallet tied to trader Ansem sold 70.78M ANSEM. At the pre-crash
  quote those tokens were worth about $2.6M; the seller walked away with
  about $1.2M — a **53% haircut on the way out** — while the token's fully
  diluted value fell from $36.6M to $20.6M.
  <https://www.ainvest.com/news/ansem-60-crash-measured-exit-hack-2611/>

- **r/pumpfun, "The part that wrecks people on Solana memecoins usually
  isn't the entry", 1 Dec 2026** — a trader describes sizing like the
  token is liquid, then discovering at sell time that the pool cannot
  take their size; their fix is asking how much they can sell without
  shoving the price through the floor before sizing in.
  <https://www.reddit.com/r/pumpfun/comments/1yah4j1/the_part_that_wrecks_people_on_solana_memecoins/>

ExitLine turns that from a post-mortem into a pre-mortem, at the moment of
the tap. Every number it shows is computed live from the pool you are
looking at — never from a headline.

## Why pay 0.50 USDC?

The free check is the hook: pool depth, warnings, and the Safe Size —
the most you can buy and still get out. That number is free on purpose;
it is the one that changes what you do next.

The paid test is the proof: the exact exit maths at *your* trade size,
verified on-chain, with a shareable Exit Receipt you can post. 0.50
USDC is cheap next to losing $50+ discovering the exit was never there.
It also covers the live CoinGecko API costs behind every check, so the
free tier can stay free. No subscription, no account — you sign in your
own wallet and ExitLine never touches your funds.

## What it does

1. **Paste a token mint, or pick from CoinGecko's trending Solana pools.**
2. **Free shallow check** — the deepest Solana DEX pool for the token, with
   pool age, pool depth, 24h trades, and one plain-English warning line
   (e.g. "This pool holds $16,800 in total. A $500 buy moves the price
   about 6%."). A concentration flag fires when one wallet holds >50% of
   the supply (excluding the pool vault itself).
   - **Safe Size** — the most you can buy and still get out: buy up to
     $X and selling straight back loses under 5% (the under-2% size is
     shown too). One tap sets your trade size to that amount. It is the
     exact inverse of the exit-loss maths, so a trade at the Safe Size
     lands exactly on the cap, never above it.
3. **Paid exit test — 0.50 USDC, one time.** Connect Phantom, enter your
   trade size, sign a 0.50 USDC transfer in your own wallet. ExitLine
   verifies the payment on-chain, then unlocks the full exit math:
   - tokens you receive and your real entry price vs the displayed price,
   - what you get back selling the position, in dollars and percent,
   - the verdict: **"You are the exit."** (exit loss > 5%) or **"You can
     exit."**, plus the Safe Size for this pool (under 5% and under 2%),
   - a downloadable **Exit Receipt PNG (1200×675)** and a Share on X button.
4. **"What does this mean?"** — a plain-English explainer for slippage.

Trending pools and the selected pool refresh live every 30 seconds
(API responses are cached 30–60s, so figures roll over on that cadence,
not tick by tick). Nothing is hardcoded — every number comes from the
live pool. A paid receipt is a snapshot of the moment you paid and does
not change afterwards.

No accounts, no database — your wallet address is the only identity. No
token, no custody, no trading engine, no swap execution.

## How the exit math works

All figures come from the deepest pool's live state via CoinGecko Onchain:
`reserve_in_usd` (total liquidity, both sides) and the displayed price. For
a 50/50 constant-product pool, the quote side — the dollars you sell into —
is worth about half of `reserve_in_usd`:

```
Q = reserve_in_usd / 2        (quote-side depth, USD)
P = displayed price           (USD per token)
S = your trade size           (USD)
```

- **Entry:** tokens received = (S/P) × Q/(Q+S); effective entry price =
  P × (Q+S)/Q; entry impact = S/Q.
- **Exit:** selling a position worth $S at the displayed price returns
  Q×S/(Q+S). Exit loss = S²/(Q+S), i.e. S/(Q+S) as a percentage.

An honest note on the math: in a pure constant-product pool, buying and then
immediately selling the *same tokens* back reverses the trade exactly
(before fees). The exit loss above is the real number for the position you
hold — you hold $S worth of the token at the quoted price, and the pool can
only pay you Q×S/(Q+S) for it. That is what a retail buyer actually
experiences when they try to get out. Figures are shown **before pool swap
fees**, which make the real exit slightly worse — and fees differ by venue:

| Pool / DEX | Fee per swap |
|---|---|
| Raydium AMM (standard pools) | ~0.25% (memecoin pools often 1%) |
| PumpSwap | 0.25–1.25%, by market cap |
| pump.fun bonding curve | ~1% |
| Orca Whirlpools (concentrated) | 0.01–2% |
| Meteora (dynamic fees) | 0.1–2% |

The app shows the fee for the pool's own DEX on the receipt — never a
blanket number.

The constant-product assumption itself is exact for CPMM pools (Raydium AMM,
PumpSwap). For concentrated-liquidity pools (Orca Whirlpools, Meteora DLMM)
the depth near the current price can be far less than the pool's total
value, and for a pump.fun bonding curve the price follows the curve, not
x·y=k — so the exit can be worse than the number shown. The app says so on
the pool tab when the DEX is one of those.

## Setup

```bash
git clone https://github.com/Krusherk/exit.git
cd exit
npm install
cp .env.example .env
# fill in .env (see below), then:
npm run dev
```

### Environment variables

| Variable | Where it is used |
|---|---|
| `COINGECKO_API_KEY` | Server only. CoinGecko Pro API key (Analyst plan). Never exposed to the browser. |
| `SOLANA_RPC_URL` | Server only. Solana RPC for payment verification. Defaults to the public mainnet endpoint. |
| `NEXT_PUBLIC_TREASURY_WALLET` | Public address that receives the 0.50 USDC exit-test payments. Safe to expose — it is a public address. |
| `TREASURY_PRIVATE_KEY` | **The app never reads this.** It exists only so the treasury owner can move funds out later. Keep it in `.env` only — never commit it, never share it. |

`.env.example` contains placeholders only. **Never commit a real `.env`** —
leaked API keys disqualify a Long Tail entry.

## How CoinGecko API is used

All CoinGecko calls are server-side (Next.js route handlers), so the API key
never reaches the browser. Data: CoinGecko API.

- **Trending discovery** — `GET /onchain/networks/solana/trending_pools`
  powers the "Trending on Solana right now" picker.
- **Deepest pool** — `GET /onchain/networks/solana/tokens/{address}?include=top_pools`
  returns the token and its pools; ExitLine picks the pool with the largest
  `reserve_in_usd` and reads its price, depth, age, volume and trade counts.
- **Token identity** — `GET /onchain/networks/solana/tokens/{address}/info`
  for name, symbol, image and description.
- **Concentration** — `GET /onchain/networks/solana/tokens/{address}/top_holders`
  (Analyst plan) for the largest non-LP wallet's share of supply.

Responses are cached server-side for 30–120 seconds; one verdict costs a
handful of API calls, well inside the Analyst plan (500k calls/month).

## How Solana is used

- **Phantom connect** — `@solana/wallet-adapter` (Phantom only). The wallet
  is read-only until the user chooses to pay; ExitLine never holds keys and
  never touches user funds.
- **USDC payment** — the exit test costs **0.50 USDC**, paid as a one-time
  SPL transfer to the treasury wallet. The transaction also carries a memo
  (`exitline:<reference>`) binding the payment to that one test. If the
  treasury's USDC account does not exist yet, the payer's transaction
  creates it (standard Solana behaviour — the payer funds the rent).
- **On-chain verification** — after signing, the server fetches the
  transaction from Solana RPC and checks that it succeeded, that it carries
  the matching memo, and that the payer's USDC fell by exactly 0.50 while
  the treasury's rose by exactly 0.50. Only then does the exit math unlock.

## Money model

Free shallow check for everyone (distribution). The exit test is 0.50 USDC
per test — cheaper than the round-trip fee on the trade it checks (fomo
charges 0.50% per side, ~1% round trip; on a $500 trade that is $5 in fees,
10× the cost of the test). No subscription in v1.

## What was cut (deliberately)

Historical backtesting of exit liquidity over time (needs stored pool
snapshots); multi-chain support (Solana only); user accounts and database;
subscription/monthly pass; swap execution (ExitLine shows the math, it does
not trade for you).

## Known limitations

- Pool depth is estimated from CoinGecko's `reserve_in_usd` (both sides
  ≈ equal value in a 50/50 constant-product pool). That assumption is exact
  for CPMM pools but optimistic for concentrated-liquidity pools (Orca,
  Meteora) and pump.fun bonding-curve tokens — the app flags those on the
  pool tab. If CoinGecko has no pool data for a very new token, the check
  says so instead of guessing.
- Payment verification is stateless: a signature is bound to one reference
  via its memo, so it cannot unlock a *different* test, but the same
  signature+reference pair is not tracked server-side (no database). A
  signed payment is kept in the browser (sessionStorage) until it verifies,
  so a dropped connection or a page refresh during verification does not
  force a second 0.50 USDC payment — the app offers a free retry instead.
  A blockhash lives only ~30 seconds now, so if approval in Phantom takes
  longer the app rebuilds the payment with a fresh blockhash and asks you
  to sign again (nothing was sent on the first try).
- The receipt ticket preview (`?ticket=preview`) only works in local
  builds with `NEXT_PUBLIC_TICKET_PREVIEW=1` — it is off in production, so
  the paywall has no URL bypass.
- The demo video shows the free check and the payment screen on live data;
  the paid test itself requires a funded Phantom wallet.

## License

MIT. Not financial advice — ExitLine shows liquidity math, not a
recommendation to buy or sell anything.
