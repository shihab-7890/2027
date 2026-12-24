import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Finage Desk — 4-Layer Trading Co-Pilot",
  description: "Lean event-driven Liquidity Sweep + Displacement co-pilot for XAUUSD & BTCUSD",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen antialiased selection:bg-emerald-500/30">
        {children}
      </body>
    </html>
  );
}
