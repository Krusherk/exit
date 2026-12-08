/** Draws the Exit Receipt as a 1200x675 PNG on a canvas, in the style of
 * the ticket reference: royal-blue background, white ticket card with
 * glossy blob art at the top, dashed perforation lines, side notches, the
 * verdict + numbers, a barcode strip and the payment id. Pure client-side
 * — no server round trip, no data leaves the browser. */

import { fmtPct, fmtUsd } from "./exitMath";

export interface ReceiptData {
  symbol: string;
  name: string;
  verdict: "EXIT" | "OK";
  tradeSizeUsd: number;
  entryImpact: number;
  entryPriceUsd: number;
  displayedPriceUsd: number;
  exitProceedsUsd: number;
  exitLossUsd: number;
  exitLoss: number;
  safeSize5Usd?: number;
  safeSize2Usd?: number;
  poolReserveUsd: number;
  dex: string;
  date: string;
  reference?: string | null;
  /** Swap-fee line for this pool's DEX (e.g. "about 1% per swap (bonding
   * curve)") — never a blanket figure, fees differ by venue. */
  feeNote?: string;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function dashedLine(ctx: CanvasRenderingContext2D, x1: number, x2: number, y: number) {
  ctx.save();
  ctx.setLineDash([7, 7]);
  ctx.strokeStyle = "#2f6bff";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x1, y);
  ctx.lineTo(x2, y);
  ctx.stroke();
  ctx.restore();
}

/** Deterministic barcode bars from a string — same string, same bars. */
function barcodeBars(seed: string, count: number): number[] {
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

export async function downloadReceipt(d: ReceiptData) {
  const W = 1200;
  const H = 675;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const isExit = d.verdict === "EXIT";
  const accent = isExit ? "#ff5a5a" : "#2f6bff";
  const ref = (d.reference ?? "exitline").slice(0, 24);

  // Royal-blue background, like the ticket phone's app screen. Flat, so
  // the side-notch circles punched out of the ticket match exactly.
  ctx.fillStyle = "#2f6bff";
  ctx.fillRect(0, 0, W, H);

  // White ticket card.
  const TX = 70;
  const TW = W - 140;
  const TY = 36;
  const TH = H - 72;
  ctx.fillStyle = "#ffffff";
  roundRect(ctx, TX, TY, TW, TH, 28);
  ctx.fill();

  // Blob art band at the top of the ticket.
  const artH = 110;
  try {
    const img = new Image();
    img.src = "/assets/ticket-blobs.png";
    await img.decode();
    ctx.save();
    roundRect(ctx, TX + 22, TY + 22, TW - 44, artH, 18);
    ctx.clip();
    const scale = Math.max((TW - 44) / img.naturalWidth, artH / img.naturalHeight);
    const dw = img.naturalWidth * scale;
    const dh = img.naturalHeight * scale;
    ctx.drawImage(img, TX + 22 + (TW - 44 - dw) / 2, TY + 22 + (artH - dh) / 2, dw, dh);
    ctx.restore();
  } catch {
    const g = ctx.createLinearGradient(TX, TY, TX + TW, TY + artH);
    g.addColorStop(0, "#ff4da6");
    g.addColorStop(0.5, "#2f6bff");
    g.addColorStop(1, "#c8f542");
    ctx.fillStyle = g;
    roundRect(ctx, TX + 22, TY + 22, TW - 44, artH, 18);
    ctx.fill();
  }

  // Title + verdict.
  ctx.fillStyle = "#000000";
  ctx.font = "900 42px system-ui, sans-serif";
  ctx.fillText("Exit Receipt", TX + 40, TY + artH + 64);
  ctx.font = "800 28px system-ui, sans-serif";
  ctx.fillStyle = accent;
  ctx.fillText(isExit ? "YOU ARE THE EXIT." : "YOU CAN EXIT.", TX + 40, TY + artH + 102);
  ctx.fillStyle = "#5a5a75";
  ctx.font = "500 22px system-ui, sans-serif";
  ctx.fillText(
    `${d.name} ($${d.symbol})  ·  ${d.date}  ·  ${d.dex}`,
    TX + 40,
    TY + artH + 134,
  );
  if (d.safeSize5Usd !== undefined) {
    ctx.fillStyle = "#000000";
    ctx.font = "800 24px system-ui, sans-serif";
    ctx.fillText(
      `Safe size: up to $${fmtUsd(Math.floor(d.safeSize5Usd * 100) / 100)} keeps exit loss under 5%`,
      TX + 40,
      TY + artH + 168,
    );
  }

  // Dashed perforation + side notches.
  const dashY = TY + artH + 192;
  dashedLine(ctx, TX + 40, TX + TW - 40, dashY);
  ctx.fillStyle = "#2f6bff";
  ctx.beginPath();
  ctx.arc(TX, dashY, 16, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(TX + TW, dashY, 16, 0, Math.PI * 2);
  ctx.fill();

  // Numbers grid — two columns, label grey, value bold black.
  const rows: [string, string, string, string][] = [
    ["Trade size", `$${fmtUsd(d.tradeSizeUsd)}`, "Entry price", `$${d.entryPriceUsd.toFixed(6)}`],
    ["Displayed price", `$${d.displayedPriceUsd.toFixed(6)}`, "Entry impact", `${fmtPct(d.entryImpact)} above display`],
    ["You get back", `$${fmtUsd(d.exitProceedsUsd)}`, "You lose", `$${fmtUsd(d.exitLossUsd)} (${fmtPct(d.exitLoss)})`],
  ];
  let y = dashY + 40;
  rows.forEach(([l1, v1, l2, v2]) => {
    ctx.fillStyle = "#8a8a9e";
    ctx.font = "500 20px system-ui, sans-serif";
    ctx.fillText(l1, TX + 40, y);
    ctx.fillText(l2, TX + 560, y);
    ctx.fillStyle = "#000000";
    ctx.font = "800 24px system-ui, sans-serif";
    ctx.fillText(v1, TX + 40, y + 30);
    ctx.fillText(v2, TX + 560, y + 30);
    y += 64;
  });

  // Barcode + payment id.
  const barY = y + 4;
  const bars = barcodeBars(ref, 64);
  let bx = TX + 40;
  ctx.fillStyle = "#000000";
  for (const w of bars) {
    ctx.fillRect(bx, barY, w, 40);
    bx += w + 3;
  }
  ctx.fillStyle = "#8a8a9e";
  ctx.font = "500 22px ui-monospace, monospace";
  ctx.fillText(`ref ${ref}…`, TX + 560, barY + 34);

  // Footer.
  ctx.fillStyle = "#8a8a9e";
  ctx.font = "500 20px system-ui, sans-serif";
  ctx.fillText(
    `exitline  ·  Data: CoinGecko API  ·  Before pool swap fees (${d.feeNote ?? "about 0.25% per swap"} on ${d.dex}). Liquidity math, not financial advice.`,
    TX + 40,
    TY + TH - 24,
  );

  const a = document.createElement("a");
  a.download = `exitline-receipt-${d.symbol.toLowerCase()}.png`;
  a.href = canvas.toDataURL("image/png");
  a.click();
}
