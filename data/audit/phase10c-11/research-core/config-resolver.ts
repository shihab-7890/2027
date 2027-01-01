import { resolveActiveProfile } from "./production-profiles";
import {
  DEFAULT_COSTS,
  MODE_PROFILES,
  resolveCostModelForPreset,
  type AutoApprovePolicy,
  type CostModel,
  type CostPreset,
  type Instrument,
  type ScalpModel,
  type StrategyExperimentConfig,
  type TradingMode,
} from "./types";

export const VALID_INSTRUMENTS: readonly Instrument[] = ["XAUUSD", "BTCUSD"] as const;
export const VALID_MODES: readonly TradingMode[] = ["SCALP", "SWING"] as const;
export const VALID_COST_PRESETS: readonly CostPreset[] = [
  "RAW_ECN",
  "MODERATE_LIVE",
  "FINAGE_STRESS",
] as const;
export const VALID_AUTO_APPROVE_POLICIES: readonly AutoApprovePolicy[] = [
  "AUTO_A_PLUS_A",
  "AUTO_A_PLUS_ONLY",
  "AUTO_A_PLUS_PLUS_HIGH_ATR",
  "MANUAL_ONLY",
] as const;

export const VALID_SCALP_VARIANTS: readonly ScalpModel[] = [
  "V4_MULTI_PLAYBOOK_5M",
  "V4_5_COMPOUNDER",
  "V4_5_ALL_WEATHER",
  "V4_5_PHASE1_A_PLUS_ONLY",
  "V4_5_PHASE1_ACCURACY",
  "V4_2_PRO_DESK",
  "V4_1_MULTI_PLAYBOOK_5M",
  "V5_MICRO_SCALP_1M",
  "V5_MARKET_INTELLIGENCE",
  "C1_SELECTIVE_LIQUIDITY",
  "BREAKOUT_RETEST_CONTINUATION",
  "BTC_STRUCTURE_MOMENTUM",
  "V6_ACCURACY_FIRST",
  "V4_MULTI_PLAYBOOK_15M",
  "HIGH_WR_15M_PULLBACK",
  "HIGH_WR_15M_DUAL",
  "HYBRID_DUAL_SCALP",
  "TREND_PULLBACK_FVG",
  "REVERSAL_TIGHT_15R",
  "EXTERNAL_SWEEP_V1",
] as const;

export interface RawDeskConfigInput {
  instrument?: unknown;
  mode?: unknown;
  scalpVariant?: unknown;
  costPreset?: unknown;
  signalGateReferenceCostPreset?: unknown;
  enableMacroNewsBlackout?: unknown;
  maxDailyTrades?: unknown;
  autoApprovePolicy?: unknown;
  riskPct?: unknown;
  useBaseline?: unknown;
  costMultiplier?: unknown;
  days?: unknown;
  fromIso?: unknown;
  toIso?: unknown;
  warmupDays?: unknown;
  extraOverrides?: Partial<StrategyExperimentConfig>;
}

export interface ConfigResolutionError {
  ok: false;
  field: string;
  error: string;
}

export interface ResolvedDeskConfig {
  instrument: Instrument;
  mode: TradingMode;
  scalpVariant: ScalpModel | undefined;
  costPreset: CostPreset;
  signalGateReferenceCostPreset: CostPreset | undefined;
  enableMacroNewsBlackout: boolean;
  maxDailyTrades: number;
  autoApprovePolicy: AutoApprovePolicy;
  useBaseline: boolean;
  costMultiplier: number;
  riskPctOverride: number | undefined;
  costModel: CostModel;
  gateCostModel: CostModel | null;
  strategyOverrides: StrategyExperimentConfig;
  profileKey: string;
  profileLabel: string;
  profileStatus: string;
  executedStrategyId: string;
  warnings: string[];
  canonicalConfigJson: string;
  effectiveConfigFingerprint: string;
}

export type ConfigResolutionResult =
  | { ok: true; config: ResolvedDeskConfig }
  | ConfigResolutionError;

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(parsed);
}

/**
 * Pure deterministic canonical JSON serializer (sorted keys recursively, omits undefined).
 * Zero Node/crypto dependencies so src/core/ stays 100% pure TypeScript.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : "null";
  }
  if (typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(record[k])}`).join(",")}}`;
  }
  return "null";
}

/**
 * Pure deterministic 64-bit FNV-1a hex fingerprint (paired 32-bit halves) for canonical configs.
 */
export function computeDeterministicConfigHash(canonicalJson: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < canonicalJson.length; i += 1) {
    const c = canonicalJson.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const part1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const part2 = (h2 >>> 0).toString(16).padStart(8, "0");
  return `cfg-${part1}${part2}`;
}

export function scaleCostModelForMultiplier(base: CostModel, multiplier: number): CostModel {
  if (multiplier === 1) return { ...base };
  return {
    ...base,
    spread: base.spread * multiplier,
    commissionPerUnit: base.commissionPerUnit * multiplier,
    slippagePerSide: base.slippagePerSide * multiplier,
    feePctPerSide: base.feePctPerSide !== undefined ? base.feePctPerSide * multiplier : undefined,
    makerFeePctPerSide:
      base.makerFeePctPerSide !== undefined ? base.makerFeePctPerSide * multiplier : undefined,
    slippagePctPerSide:
      base.slippagePctPerSide !== undefined ? base.slippagePctPerSide * multiplier : undefined,
  };
}

export function estimateModeledRoundTripSummary(costModel: CostModel, referencePrice: number): number {
  const pctCost =
    referencePrice > 0
      ? 2 * ((costModel.feePctPerSide ?? 0) + (costModel.slippagePctPerSide ?? 0)) * referencePrice
      : 0;
  return Number(
    (
      costModel.spread +
      costModel.commissionPerUnit +
      2 * costModel.slippagePerSide +
      pctCost
    ).toFixed(4)
  );
}

/**
 * Single shared, pure configuration resolver for Analyze, Desk-Scan, Backtest, CLI, and Reports.
 * - Preserves frozen production defaults when optional fields are omitted (XAUUSD:SCALP -> V4_MULTI_PLAYBOOK_5M).
 * - Never silently drops explicit overrides (scalpVariant, costPreset, enableMacroNewsBlackout, maxDailyTrades, autoApprovePolicy).
 * - Enforces strict validation and instrument-specific semantics (BTCUSD never silently inherits XAUUSD macro news blackout).
 */
export function resolveEffectiveDeskConfig(input: RawDeskConfigInput): ConfigResolutionResult {
  const warnings: string[] = [];

  // 1. Instrument
  const rawInst =
    input.instrument === undefined || input.instrument === null || input.instrument === ""
      ? "XAUUSD"
      : input.instrument;
  if (typeof rawInst !== "string") {
    return { ok: false, field: "instrument", error: "instrument must be a string" };
  }
  const instUpper = rawInst.trim().toUpperCase();
  if (!VALID_INSTRUMENTS.includes(instUpper as Instrument)) {
    return {
      ok: false,
      field: "instrument",
      error: `instrument must be one of ${VALID_INSTRUMENTS.join(", ")}`,
    };
  }
  const instrument = instUpper as Instrument;

  // 2. Mode
  const rawMode =
    input.mode === undefined || input.mode === null || input.mode === "" ? "SCALP" : input.mode;
  if (typeof rawMode !== "string") {
    return { ok: false, field: "mode", error: "mode must be a string" };
  }
  const modeUpper = rawMode.trim().toUpperCase();
  if (!VALID_MODES.includes(modeUpper as TradingMode)) {
    return {
      ok: false,
      field: "mode",
      error: `mode must be one of ${VALID_MODES.join(", ")}`,
    };
  }
  const mode = modeUpper as TradingMode;

  // 3. Baseline flag
  const useBaseline = input.useBaseline === true;

  // 4. Scalp variant (only meaningful when mode === "SCALP"; defaults to frozen V4_MULTI_PLAYBOOK_5M)
  let scalpVariant: ScalpModel | undefined;
  if (input.scalpVariant !== undefined && input.scalpVariant !== null && input.scalpVariant !== "") {
    if (typeof input.scalpVariant !== "string") {
      return { ok: false, field: "scalpVariant", error: "scalpVariant must be a string" };
    }
    const v = input.scalpVariant.trim().toUpperCase();
    if (!VALID_SCALP_VARIANTS.includes(v as ScalpModel)) {
      return {
        ok: false,
        field: "scalpVariant",
        error: `scalpVariant must be one of ${VALID_SCALP_VARIANTS.join(", ")}`,
      };
    }
    if (mode === "SCALP") {
      scalpVariant = v as ScalpModel;
    } else {
      warnings.push(`Ignored scalpVariant=${v} because mode=${mode}`);
    }
  } else if (mode === "SCALP") {
    scalpVariant = useBaseline ? "EXTERNAL_SWEEP_V1" : "V4_MULTI_PLAYBOOK_5M";
  }

  if (mode === "SCALP" && scalpVariant === "BTC_STRUCTURE_MOMENTUM" && instrument !== "BTCUSD") {
    return {
      ok: false,
      field: "scalpVariant",
      error: `BTC_STRUCTURE_MOMENTUM is only supported for BTCUSD (received ${instrument}).`,
    };
  }

  // 5. Cost preset
  let costPreset: CostPreset = "FINAGE_STRESS";
  if (input.costPreset !== undefined && input.costPreset !== null && input.costPreset !== "") {
    if (typeof input.costPreset !== "string") {
      return { ok: false, field: "costPreset", error: "costPreset must be a string" };
    }
    const c = input.costPreset.trim().toUpperCase();
    if (!VALID_COST_PRESETS.includes(c as CostPreset)) {
      return {
        ok: false,
        field: "costPreset",
        error: `costPreset must be one of ${VALID_COST_PRESETS.join(", ")}`,
      };
    }
    costPreset = c as CostPreset;
  }

  // 6. Optional signal-gate reference cost preset (cost decoupling)
  let signalGateReferenceCostPreset: CostPreset | undefined;
  if (
    input.signalGateReferenceCostPreset !== undefined &&
    input.signalGateReferenceCostPreset !== null &&
    input.signalGateReferenceCostPreset !== ""
  ) {
    if (typeof input.signalGateReferenceCostPreset !== "string") {
      return {
        ok: false,
        field: "signalGateReferenceCostPreset",
        error: "signalGateReferenceCostPreset must be a string",
      };
    }
    const g = input.signalGateReferenceCostPreset.trim().toUpperCase();
    if (!VALID_COST_PRESETS.includes(g as CostPreset)) {
      return {
        ok: false,
        field: "signalGateReferenceCostPreset",
        error: `signalGateReferenceCostPreset must be one of ${VALID_COST_PRESETS.join(", ")}`,
      };
    }
    signalGateReferenceCostPreset = g as CostPreset;
  }

  // 7. Cost multiplier
  let costMultiplier = 1;
  if (input.costMultiplier !== undefined && input.costMultiplier !== null && input.costMultiplier !== "") {
    const cm = Number(input.costMultiplier);
    if (!Number.isFinite(cm) || cm <= 0 || cm > 10) {
      return {
        ok: false,
        field: "costMultiplier",
        error: "costMultiplier must be a finite number in (0, 10]",
      };
    }
    costMultiplier = cm;
  }

  // 8. Risk override
  let riskPctOverride: number | undefined;
  if (input.riskPct !== undefined && input.riskPct !== null && input.riskPct !== "") {
    const r = Number(input.riskPct);
    if (!Number.isFinite(r) || r <= 0 || r > 5) {
      return { ok: false, field: "riskPct", error: "riskPct must be a finite number in (0, 5]" };
    }
    riskPctOverride = r;
  }

  // 9. Auto-approve policy
  const activeProfile = resolveActiveProfile(instrument, mode, scalpVariant, useBaseline);
  let autoApprovePolicy: AutoApprovePolicy =
    activeProfile.overrides.autoApprovePolicy ?? "AUTO_A_PLUS_A";
  if (
    input.autoApprovePolicy !== undefined &&
    input.autoApprovePolicy !== null &&
    input.autoApprovePolicy !== ""
  ) {
    if (typeof input.autoApprovePolicy !== "string") {
      return {
        ok: false,
        field: "autoApprovePolicy",
        error: "autoApprovePolicy must be a string",
      };
    }
    const p = input.autoApprovePolicy.trim().toUpperCase();
    if (!VALID_AUTO_APPROVE_POLICIES.includes(p as AutoApprovePolicy)) {
      return {
        ok: false,
        field: "autoApprovePolicy",
        error: `autoApprovePolicy must be one of ${VALID_AUTO_APPROVE_POLICIES.join(", ")}`,
      };
    }
    autoApprovePolicy = p as AutoApprovePolicy;
  }

  // 10. Macro news blackout (instrument-scoped: XAUUSD only)
  const requestedNews =
    typeof input.enableMacroNewsBlackout === "boolean"
      ? input.enableMacroNewsBlackout
      : Boolean(activeProfile.overrides.enableMacroNewsBlackout);
  let enableMacroNewsBlackout = requestedNews;
  if (instrument === "BTCUSD" && requestedNews) {
    enableMacroNewsBlackout = false;
    warnings.push(
      "BTCUSD ignores XAUUSD US macro news blackout (24/7 crypto market separation enforced)."
    );
  }

  // 11. Max daily trades
  let maxDailyTrades = activeProfile.overrides.maxDailyTrades ?? 4;
  if (
    input.maxDailyTrades !== undefined &&
    input.maxDailyTrades !== null &&
    input.maxDailyTrades !== ""
  ) {
    const m = Number(input.maxDailyTrades);
    if (!Number.isInteger(m) || m < 1 || m > 20) {
      return {
        ok: false,
        field: "maxDailyTrades",
        error: "maxDailyTrades must be an integer between 1 and 20",
      };
    }
    maxDailyTrades = m;
  }

  // 12. Optional date range sanity check
  if (input.fromIso !== undefined && input.fromIso !== null && input.fromIso !== "") {
    if (typeof input.fromIso !== "string" || !isIsoDate(input.fromIso.trim())) {
      return { ok: false, field: "fromIso", error: "fromIso must be YYYY-MM-DD" };
    }
  }
  if (input.toIso !== undefined && input.toIso !== null && input.toIso !== "") {
    if (typeof input.toIso !== "string" || !isIsoDate(input.toIso.trim())) {
      return { ok: false, field: "toIso", error: "toIso must be YYYY-MM-DD" };
    }
  }
  if (
    typeof input.fromIso === "string" &&
    typeof input.toIso === "string" &&
    input.fromIso.trim() &&
    input.toIso.trim() &&
    input.fromIso.trim() > input.toIso.trim()
  ) {
    return { ok: false, field: "dateRange", error: "fromIso must be <= toIso" };
  }

  // 13. Build effective cost models & strategy overrides
  const baseCostModel =
    costPreset === "FINAGE_STRESS" && costMultiplier === 1 && !input.costPreset
      ? { ...DEFAULT_COSTS[instrument] }
      : resolveCostModelForPreset(instrument, costPreset);
  const costModel = scaleCostModelForMultiplier(baseCostModel, costMultiplier);

  const effectiveGatePreset =
    signalGateReferenceCostPreset ?? activeProfile.overrides.signalGateReferenceCostPreset;
  const gateCostModel = effectiveGatePreset
    ? resolveCostModelForPreset(instrument, effectiveGatePreset)
    : null;

  const strategyOverrides: StrategyExperimentConfig = {
    ...activeProfile.overrides,
    ...(input.extraOverrides ?? {}),
    costPreset,
    ...(effectiveGatePreset ? { signalGateReferenceCostPreset: effectiveGatePreset } : {}),
    autoApprovePolicy,
    enableMacroNewsBlackout,
    maxDailyTrades,
  };

  const canonicalObj = {
    instrument,
    mode,
    profileKey: activeProfile.key,
    scalpVariant: mode === "SCALP" ? scalpVariant : undefined,
    useBaseline,
    costPreset,
    signalGateReferenceCostPreset: effectiveGatePreset,
    costMultiplier,
    riskPct: riskPctOverride ?? MODE_PROFILES[mode].riskPct,
    enableMacroNewsBlackout,
    maxDailyTrades,
    autoApprovePolicy,
    entryModel: strategyOverrides.entryModel,
    targetNetRR: strategyOverrides.targetNetRR ?? MODE_PROFILES[mode].minNetRR,
    minBarCompleteness: strategyOverrides.minBarCompleteness,
    hardOpposingWallDistNetR: strategyOverrides.hardOpposingWallDistNetR,
    enabledPlaybooks: strategyOverrides.enabledPlaybooks,
    enablePsychologyGuards: strategyOverrides.enablePsychologyGuards,
    fridayCutoffUtcHour: strategyOverrides.fridayCutoffUtcHour,
    highVolAtrRiskMult: strategyOverrides.highVolAtrRiskMult,
    wideStopLimitRecovery: strategyOverrides.wideStopLimitRecovery,
  };

  const canonicalConfigJson = canonicalizeJson(canonicalObj);
  const effectiveConfigFingerprint = computeDeterministicConfigHash(canonicalConfigJson);

  const executedStrategyId =
    mode === "SCALP"
      ? strategyOverrides.scalpModel ?? "EXTERNAL_SWEEP_V1"
      : activeProfile.overrides.scalpModel ?? "EXTERNAL_SWEEP_V1";

  return {
    ok: true,
    config: {
      instrument,
      mode,
      scalpVariant,
      costPreset,
      signalGateReferenceCostPreset: effectiveGatePreset,
      enableMacroNewsBlackout,
      maxDailyTrades,
      autoApprovePolicy,
      useBaseline,
      costMultiplier,
      riskPctOverride,
      costModel,
      gateCostModel,
      strategyOverrides,
      profileKey: activeProfile.key,
      profileLabel: activeProfile.badgeLabel,
      profileStatus: activeProfile.status,
      executedStrategyId,
      warnings,
      canonicalConfigJson,
      effectiveConfigFingerprint,
    },
  };
}
