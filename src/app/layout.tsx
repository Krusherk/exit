import type { Metadata } from "next";
import "./globals.css";
import SolanaWalletProvider from "@/components/SolanaWalletProvider";

export const metadata: Metadata = {
  title: "ExitLine — Are you the exit?",
  description:
    "A one-tap exit reality check for long-tail Solana tokens. Before you buy, see exactly what you get back when you sell — and whether you are the exit liquidity.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <SolanaWalletProvider>{children}</SolanaWalletProvider>
      </body>
    </html>
  );
}
