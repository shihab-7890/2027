import fs from "node:fs";
import path from "node:path";
import Link from "next/link";
import { ArrowLeft, Download, FileArchive, ShieldCheck } from "lucide-react";

export const dynamic = "force-dynamic";

const ZIP_FILENAME = "FINAGE_8_MONTH_EVIDENCE.zip";
const ZIP_RELATIVE_PATH = path.join(
  "data",
  "audit",
  "eight-month-diagnosis",
  ZIP_FILENAME
);
const EXPECTED_SHA256 =
  "7c6cdf62df719545dffa0a191c893dd733e30adc21b7e4cc3bf3ae6c2cb5e6ed";

const ARCHIVE_FILES = [
  "01_MONTHLY_PERFORMANCE.csv",
  "02_RAW_1M_CANDLES.csv",
  "03_ALL_EXECUTED_TRADES.csv",
  "04_PRE_ENTRY_MARKET_CONTEXT.csv",
  "05_LOSING_TRADES_ANALYSIS.csv",
  "06_WINNING_TRADES_ANALYSIS.csv",
  "07_REJECTED_OPPORTUNITIES.csv",
  "08_PRICE_MOVEMENT_ANALYSIS.csv",
  "09_INDICATOR_ANALYSIS.csv",
  "10_MARKET_REGIME_ANALYSIS.csv",
  "11_LOW_VS_HIGH_MONTH_COMPARISON.csv",
  "12_RESEARCH_MANIFEST.json",
  "13_FINAL_TRADER_DIAGNOSIS.md",
];

export default function DownloadEvidencePage() {
  const filePath = path.resolve(process.cwd(), ZIP_RELATIVE_PATH);
  const exists = fs.existsSync(filePath);
  const sizeBytes = exists ? fs.statSync(filePath).size : 0;
  const sizeMb = (sizeBytes / 1024 / 1024).toFixed(2);

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-xl flex-col justify-center px-4 py-10">
      <div className="rounded-2xl border border-zinc-800 bg-zinc-950/90 p-6 shadow-2xl">
        <div className="mb-5 flex items-center justify-between">
          <Link
            href="/"
            className="inline-flex items-center gap-1.5 text-xs text-zinc-400 transition hover:text-zinc-200"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to Desk
          </Link>
          <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-300">
            <ShieldCheck className="h-3 w-3" />
            Private Route
          </span>
        </div>

        <div className="flex items-start gap-3.5">
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
            <FileArchive className="h-6 w-6" />
          </div>
          <div className="min-w-0">
            <h1 className="break-all text-base font-bold text-zinc-100">
              {ZIP_FILENAME}
            </h1>
            <p className="mt-1 text-xs text-zinc-400">
              {exists
                ? `${sizeMb} MB (${sizeBytes.toLocaleString()} bytes) • 13 verified files`
                : "Archive file not found on server."}
            </p>
          </div>
        </div>

        {exists ? (
          <a
            href="/api/evidence-zip"
            download={ZIP_FILENAME}
            className="mt-6 flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-500 px-5 py-3.5 text-sm font-bold text-zinc-950 transition hover:bg-emerald-400 active:scale-[0.99]"
          >
            <Download className="h-4 w-4" />
            Download ZIP ({sizeMb} MB)
          </a>
        ) : (
          <div className="mt-6 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
            The existing ZIP file could not be located.
          </div>
        )}

        <div className="mt-5 rounded-xl border border-zinc-800/80 bg-zinc-900/60 p-3.5">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-zinc-400">
            SHA-256 Checksum
          </div>
          <div className="mt-1 break-all font-mono text-[11px] text-zinc-300">
            {EXPECTED_SHA256}
          </div>
        </div>

        <details className="mt-4 rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-3.5">
          <summary className="cursor-pointer text-xs font-medium text-zinc-300">
            Archive contents ({ARCHIVE_FILES.length} files)
          </summary>
          <ul className="mt-2.5 space-y-1 font-mono text-[11px] text-zinc-400">
            {ARCHIVE_FILES.map((name) => (
              <li key={name}>{name}</li>
            ))}
          </ul>
        </details>
      </div>
    </main>
  );
}
