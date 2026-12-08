import { NextResponse } from "next/server";
import { Connection, PublicKey } from "@solana/web3.js";

/** USDC mint on Solana mainnet. */
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
/** Price of one exit test, in USDC base units (6 decimals). */
const PRICE_BASE_UNITS = 500_000; // 0.50 USDC
const MEMO_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";

function rpcUrl(): string {
  return process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
}

function treasury(): PublicKey {
  const t = process.env.TREASURY_WALLET || process.env.NEXT_PUBLIC_TREASURY_WALLET;
  if (!t) throw new Error("TREASURY_WALLET is not set");
  return new PublicKey(t);
}

/** POST /api/verify-payment { signature, reference, payer }
 * Verifies a 0.50 USDC payment to the ExitLine treasury for one exit test.
 * Checks, on-chain:
 *  1. the transaction succeeded (no error),
 *  2. it carries a memo `exitline:<reference>` (binds payment to this test),
 *  3. the payer's USDC balance fell by exactly 0.50 and the treasury's rose
 *     by exactly 0.50.
 * No database: the reference is single-use per payment because the memo is
 * part of the signed transaction — reusing the same signature with a
 * different reference fails check 2. */
export async function POST(req: Request) {
  try {
    const { signature, reference, payer } = (await req.json()) as {
      signature?: string;
      reference?: string;
      payer?: string;
    };
    if (!signature || !reference || !payer) {
      return NextResponse.json({ ok: false, error: "Missing signature, reference or payer." }, { status: 400 });
    }
    if (!/^[A-Za-z0-9]{32,44}$/.test(reference)) {
      return NextResponse.json({ ok: false, error: "Bad reference." }, { status: 400 });
    }

    const connection = new Connection(rpcUrl(), "confirmed");
    const tx = await connection.getParsedTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    if (!tx) {
      return NextResponse.json({ ok: false, error: "Transaction not found yet. Wait a few seconds and retry." }, { status: 404 });
    }
    if (tx.meta?.err) {
      return NextResponse.json({ ok: false, error: "That transaction failed on-chain." }, { status: 400 });
    }

    // 1. Memo check.
    const memoOk = (tx.transaction.message.instructions ?? []).some((ix) => {
      const prog = (ix as { programId?: { toBase58?: () => string } }).programId?.toBase58?.();
      if (prog !== MEMO_PROGRAM_ID) return false;
      const parsed = (ix as { parsed?: string }).parsed;
      return typeof parsed === "string" && parsed.trim() === `exitline:${reference}`;
    });
    if (!memoOk) {
      return NextResponse.json(
        { ok: false, error: "No matching payment memo found in that transaction." },
        { status: 400 },
      );
    }

    // 2. USDC balance changes.
    const payerKey = new PublicKey(payer);
    const treasuryKey = treasury();
    const pre = tx.meta?.preTokenBalances ?? [];
    const post = tx.meta?.postTokenBalances ?? [];

    function delta(owner: PublicKey): number {
      let d = 0;
      for (const b of post) {
        if (b.mint === USDC_MINT && b.owner === owner.toBase58()) {
          d += Number(b.uiTokenAmount.amount);
        }
      }
      for (const b of pre) {
        if (b.mint === USDC_MINT && b.owner === owner.toBase58()) {
          d -= Number(b.uiTokenAmount.amount);
        }
      }
      return d;
    }

    const payerDelta = delta(payerKey);
    const treasuryDelta = delta(treasuryKey);

    if (payerDelta !== -PRICE_BASE_UNITS || treasuryDelta !== PRICE_BASE_UNITS) {
      return NextResponse.json(
        {
          ok: false,
          error: `Payment amount mismatch (payer ${payerDelta}, treasury ${treasuryDelta}). Expected exactly 0.50 USDC to the ExitLine treasury.`,
        },
        { status: 400 },
      );
    }

    return NextResponse.json({ ok: true, reference, signature });
  } catch (err) {
    console.error("verify-payment error", err);
    return NextResponse.json({ ok: false, error: "Verification failed. Try again in a moment." }, { status: 502 });
  }
}
