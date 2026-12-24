import fs from "node:fs";
import path from "node:path";

let envLoaded = false;

/**
 * Loads `.env.local` and `.env` for standalone CLI scripts (tsx) without external dependencies.
 * Existing process.env values always take precedence.
 */
export function loadLocalEnv(cwd = process.cwd()): void {
  if (envLoaded) return;
  envLoaded = true;

  for (const filename of [".env.local", ".env"]) {
      const filePath = path.join(/*turbopackIgnore: true*/ cwd, filename);
      if (!fs.existsSync(/*turbopackIgnore: true*/ filePath)) continue;

      const lines = fs.readFileSync(/*turbopackIgnore: true*/ filePath, "utf-8").split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eqIdx = line.indexOf("=");
      if (eqIdx <= 0) continue;

      const key = line.slice(0, eqIdx).trim();
      let val = line.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  }
}

function parsePositiveNumber(raw: string | undefined, fallback: number, min: number, max: number): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < min || n > max) return fallback;
  return n;
}

export interface RiskEnvConfig {
  accountEquityUsd: number;
  scalpRiskPct: number;
  swingRiskPct: number;
}

export function getRiskEnvConfig(): RiskEnvConfig {
  return {
    accountEquityUsd: parsePositiveNumber(process.env.ACCOUNT_EQUITY_USD, 10_000, 100, 100_000_000),
    scalpRiskPct: parsePositiveNumber(process.env.SCALP_RISK_PCT, 0.25, 0.05, 5.0),
    swingRiskPct: parsePositiveNumber(process.env.SWING_RISK_PCT, 0.5, 0.05, 5.0),
  };
}
