import { LAMPORTS_PER_SOL, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountInstruction,
  createTransferInstruction,
  getAccount,
  getAssociatedTokenAddress,
} from "@solana/spl-token";

export const USDC_MINT = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
export const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
export const EXIT_TEST_PRICE_USDC = 0.5;
export const EXIT_TEST_PRICE_BASE_UNITS = 500_000; // 0.50 USDC, 6 decimals

export function treasuryPubkey(): PublicKey {
  const t = process.env.NEXT_PUBLIC_TREASURY_WALLET;
  if (!t) throw new Error("NEXT_PUBLIC_TREASURY_WALLET is not set");
  return new PublicKey(t);
}

/** A fresh random reference key for one exit test. It goes in the memo so
 * the server can bind the payment to this test. */
export function newReference(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** True when an error means the transaction's blockhash expired before it
 * was sent — i.e. the user took too long to approve in Phantom. Since
 * SIMD-0525 (Oct 2026) a blockhash lives only ~30 seconds, so this is the
 * most likely send failure. A preflight BlockhashNotFound means nothing was
 * sent, so rebuilding with a fresh blockhash and signing again is safe. */
export function isBlockhashError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /blockhash not found|block height exceeded|expired/i.test(msg);
}

/** Preflight before building the payment: the payer must actually hold at
 * least 0.50 USDC, and enough SOL for the transaction fee — plus ~0.0021 SOL
 * of rent if the treasury's USDC account does not exist yet (the first
 * payment creates it). Without this check the wallet would sign a
 * transaction that fails on-chain and the user would pay a fee for nothing.
 * Returns a friendly error string, or null when the payer can pay. */
export async function checkPayerFunds(
  connection: import("@solana/web3.js").Connection,
  payer: PublicKey,
): Promise<string | null> {
  const payerAta = await getAssociatedTokenAddress(USDC_MINT, payer);
  let usdcBalance = BigInt(0);
  try {
    const acct = await getAccount(connection, payerAta);
    usdcBalance = acct.amount;
  } catch {
    return "Your wallet has no USDC account yet — add at least 0.50 USDC first, then try again.";
  }
  if (usdcBalance < BigInt(EXIT_TEST_PRICE_BASE_UNITS)) {
    return `You need at least 0.50 USDC in your wallet for the exit test (you have ${(Number(usdcBalance) / 1_000_000).toFixed(2)} USDC).`;
  }
  const treasuryAta = await getAssociatedTokenAddress(USDC_MINT, treasuryPubkey());
  const treasuryAtaInfo = await connection.getAccountInfo(treasuryAta);
  // 0.00001 SOL covers the signature fee; +0.0021 SOL rent only when the
  // treasury's token account still has to be created (first payment ever).
  const neededLamports = Math.ceil(
    (0.00001 + (treasuryAtaInfo ? 0 : 0.0021)) * LAMPORTS_PER_SOL,
  );
  const solBalance = await connection.getBalance(payer);
  if (solBalance < neededLamports) {
    return `You need a little SOL for network fees (about ${(neededLamports / LAMPORTS_PER_SOL).toFixed(4)} SOL).`;
  }
  return null;
}

/** Build the 0.50 USDC payment transaction for one exit test.
 * The payer funds the treasury's USDC account if it does not exist yet
 * (standard Solana behaviour — the payer pays the rent). */
export async function buildExitPaymentTx(
  connection: import("@solana/web3.js").Connection,
  payer: PublicKey,
  reference: string,
): Promise<Transaction> {
  const treasury = treasuryPubkey();
  const payerAta = await getAssociatedTokenAddress(USDC_MINT, payer);
  const treasuryAta = await getAssociatedTokenAddress(USDC_MINT, treasury);

  const tx = new Transaction();
  const treasuryAtaInfo = await connection.getAccountInfo(treasuryAta);
  if (!treasuryAtaInfo) {
    tx.add(
      createAssociatedTokenAccountInstruction(payer, treasuryAta, treasury, USDC_MINT),
    );
  }
  tx.add(
    createTransferInstruction(payerAta, treasuryAta, payer, EXIT_TEST_PRICE_BASE_UNITS),
  );
  tx.add(
    new TransactionInstruction({
      keys: [],
      programId: MEMO_PROGRAM_ID,
      data: Buffer.from(`exitline:${reference}`, "utf8"),
    }),
  );
  // Fetch the blockhash at "confirmed", as late as possible: a "finalized"
  // blockhash wastes ~32 slots of the ~150-block validity window, and since
  // SIMD-0525 that window is only ~30 seconds.
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = payer;
  return tx;
}
