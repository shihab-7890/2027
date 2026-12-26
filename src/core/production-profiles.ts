import type { Instrument, ScalpModel, StrategyExperimentConfig, TradingMode } from "./types";

export type ProductionProfileStatus =
  | "V4_VALIDATED"
  | "HIGH_WR_ACTIVE"
  | "ACTIVE_SWING"
  | "CAUTIOUS_PAPER"
  | "SCALP_V2_PAPER"
  | "EXPERIMENTAL_PAPER"
  | "RETIRED_RESEARCH_ONLY";

export type ProfileKey = `${Instrument}:${TradingMode}`;

export interface ProductionProfileEntry {
  key: ProfileKey;
  instrument: Instrument;
  mode: TradingMode;
  status: ProductionProfileStatus;
  badgeLabel: string;
  holdoutVerified: boolean;
  summary: string;
  overrides: StrategyExperimentConfig;
}

/**
 * Legacy Phase 4 locked SWING candidates preserved for walk-forward regression parity checks.
 */
export const PHASE4_LOCKED_SWING_OVERRIDES: Record<Instrument, StrategyExperimentConfig> = {
  XAUUSD: {
    blockNeutralRange: true,
    requireHtfAlignedUtcHours: [13, 14],
    entryModel: "LIMIT_BODY_MIDPOINT",
    limitExpiryTriggerBars: 3,
  },
  BTCUSD: {
    entryModel: "LIMIT_BODY_MIDPOINT",
    limitExpiryTriggerBars: 3,
    tightShiftAnchor: true,
    minBarCompleteness: 0.8,
  },
};

/**
 * Pure production strategy profile registry derived from Architecture v4 multi-playbook
 * real Finage 35.7d cache validation + Desk Psychology guardrails.
 * Zero Node, Next.js, React, SQLite, or environment dependencies.
 */
export const PRODUCTION_PROFILES: Record<ProfileKey, ProductionProfileEntry> = {
  "XAUUSD:SCALP": {
    key: "XAUUSD:SCALP",
    instrument: "XAUUSD",
    mode: "SCALP",
    status: "V4_VALIDATED",
    badgeLabel: "V4 HIGH-WR",
    holdoutVerified: false,
    summary:
      "v4 Pruned Multi-Playbook (15m→5m): P1 Trend Value Pullback + P3 Range Sweep Reversion, MARKET next-open, 1.25R target, minBarCompleteness 0.80, soft magnet warning & Desk Psychology v4. Verified on real Finage cache: DEV 32t 65.6% WR +0.507R (PF 2.47) / OOS 11t 72.7% WR +0.632R (PF 3.32) at 1.0x & 1.5x.",
    overrides: {
      scalpModel: "V4_MULTI_PLAYBOOK_5M",
      enabledPlaybooks: ["TREND_VALUE_PULLBACK", "RANGE_SWEEP_REVERSION"],
      entryModel: "MARKET_NEXT_OPEN",
      targetNetRR: 1.25,
      minBarCompleteness: 0.8,
      softOpposingMagnetHandling: true,
      enablePsychologyGuards: true,
      allowMagnetFrontRun: true,
      fridayCutoffUtcHour: 17,
    },
  },
  "XAUUSD:SWING": {
    key: "XAUUSD:SWING",
    instrument: "XAUUSD",
    mode: "SWING",
    status: "CAUTIOUS_PAPER",
    badgeLabel: "V4 PAPER",
    holdoutVerified: false,
    summary:
      "v4 Pruned Multi-Playbook (1h→15m): P3 Range Sweep Reversion, HYBRID_CHASE_CAP (35% limit on >1.5 ATR impulse), 1.60R target, minBarCompleteness 0.80 & Desk Psychology v4. DEV 9t 66.7% WR +0.738R (PF 3.21); marked V4 PAPER due to 1-trade OOS holiday sample (100% WR +1.689R).",
    overrides: {
      scalpModel: "V4_MULTI_PLAYBOOK_15M",
      enabledPlaybooks: ["RANGE_SWEEP_REVERSION"],
      entryModel: "HYBRID_CHASE_CAP",
      hybridImpulseAtrThreshold: 1.5,
      limitExpiryTriggerBars: 2,
      targetNetRR: 1.6,
      minBarCompleteness: 0.8,
      softOpposingMagnetHandling: true,
      enablePsychologyGuards: true,
      allowMagnetFrontRun: true,
      fridayCutoffUtcHour: 17,
    },
  },
  "BTCUSD:SCALP": {
    key: "BTCUSD:SCALP",
    instrument: "BTCUSD",
    mode: "SCALP",
    status: "EXPERIMENTAL_PAPER",
    badgeLabel: "V4 LAB",
    holdoutVerified: false,
    summary:
      "v4 Pruned Multi-Playbook (15m→5m): P1 Trend Pullback + P2 Session BOS (P3 Range Sweep pruned: 33.3% WR -1.30R), HYBRID_CHASE_CAP, 1.35R target, minBarCompleteness 0.80 & Desk Psychology v4. Real Finage 23.8d cache: DEV 13t 46.1% WR +0.086R (1.0x) / 5t 80.0% WR (1.5x); OOS failed 0W/3L (-3.00R) — kept in V4 LAB pending deeper 90d BTC history.",
    overrides: {
      scalpModel: "V4_MULTI_PLAYBOOK_5M",
      enabledPlaybooks: ["TREND_VALUE_PULLBACK", "SESSION_BOS_CONTINUATION"],
      entryModel: "HYBRID_CHASE_CAP",
      hybridImpulseAtrThreshold: 1.5,
      limitExpiryTriggerBars: 2,
      targetNetRR: 1.35,
      minBarCompleteness: 0.8,
      softOpposingMagnetHandling: true,
      enablePsychologyGuards: true,
      allowMagnetFrontRun: true,
      fridayCutoffUtcHour: 17,
    },
  },
  "BTCUSD:SWING": {
    key: "BTCUSD:SWING",
    instrument: "BTCUSD",
    mode: "SWING",
    status: "EXPERIMENTAL_PAPER",
    badgeLabel: "V4 LAB",
    holdoutVerified: false,
    summary:
      "v4 Pruned Multi-Playbook (1h→15m): P2 Session BOS Continuation (P1/P3 pruned for <35% WR in DEV), MARKET next-open, 1.50R target, minBarCompleteness 0.80 & Desk Psychology v4. Real Finage 23.8d cache: DEV 3t 66.7% WR +0.618R (PF 2.85); 0 OOS trades due to short 23.8d window — kept in V4 LAB.",
    overrides: {
      scalpModel: "V4_MULTI_PLAYBOOK_15M",
      enabledPlaybooks: ["SESSION_BOS_CONTINUATION"],
      entryModel: "MARKET_NEXT_OPEN",
      limitExpiryTriggerBars: 2,
      targetNetRR: 1.5,
      minBarCompleteness: 0.8,
      softOpposingMagnetHandling: true,
      enablePsychologyGuards: true,
      allowMagnetFrontRun: true,
      fridayCutoffUtcHour: 17,
    },
  },
};

export function getProductionProfile(
  instrument: Instrument,
  mode: TradingMode
): ProductionProfileEntry {
  return PRODUCTION_PROFILES[`${instrument}:${mode}`];
}

export function resolveScalpProfile(
  instrument: Instrument,
  scalpVariant: ScalpModel = "V4_MULTI_PLAYBOOK_5M"
): ProductionProfileEntry {
  if (scalpVariant === "EXTERNAL_SWEEP_V1") {
    return {
      key: `${instrument}:SCALP`,
      instrument,
      mode: "SCALP",
      status: "RETIRED_RESEARCH_ONLY",
      badgeLabel: "V1 RETIRED",
      holdoutVerified: true,
      summary:
        "V1 External Sweep Baseline (retired): rare session-extreme fades with wide targets.",
      overrides: {},
    };
  }

  if (scalpVariant === "HIGH_WR_15M_PULLBACK") {
    return {
      key: `${instrument}:SCALP`,
      instrument,
      mode: "SCALP",
      status: "HIGH_WR_ACTIVE",
      badgeLabel: "HIGH-WR 15M v3",
      holdoutVerified: false,
      summary:
        "Legacy v3 (15m Value Pullback): 1H+15m EMA20/50 pullbacks, 1.50R target. Retained for side-by-side comparison against v4 Multi-Playbook 5m.",
      overrides: {
        scalpModel: "HIGH_WR_15M_PULLBACK",
        targetNetRR: 1.5,
        entryModel: instrument === "XAUUSD" ? "LIMIT_BODY_MIDPOINT" : "MARKET_NEXT_OPEN",
        ...(instrument === "XAUUSD" ? { limitExpiryTriggerBars: 2 } : {}),
        enablePsychologyGuards: true,
        allowMagnetFrontRun: true,
        fridayCutoffUtcHour: 17,
      },
    };
  }

  if (scalpVariant === "HIGH_WR_15M_DUAL") {
    return {
      key: `${instrument}:SCALP`,
      instrument,
      mode: "SCALP",
      status: "EXPERIMENTAL_PAPER",
      badgeLabel: "HIGH-WR DUAL LAB",
      holdoutVerified: false,
      summary:
        "Legacy v3 Dual Lab (H6): 15m Value Pullback + BE@0.80R + 8h Time-Stop.",
      overrides: {
        scalpModel: "HIGH_WR_15M_DUAL",
        targetNetRR: 1.5,
        breakevenAtR: 0.8,
        maxHoldMinutes: 480,
        entryModel: "MARKET_NEXT_OPEN",
        enablePsychologyGuards: true,
        allowMagnetFrontRun: true,
        fridayCutoffUtcHour: 17,
      },
    };
  }

  if (scalpVariant === "HYBRID_DUAL_SCALP") {
    return {
      key: `${instrument}:SCALP`,
      instrument,
      mode: "SCALP",
      status: "EXPERIMENTAL_PAPER",
      badgeLabel: "SCALP V2 LEGACY",
      holdoutVerified: false,
      summary:
        "Legacy Scalp v2 (5m FVG + Tight Reversal, 1.8R LIMIT): Retained for comparison.",
      overrides: {
        scalpModel: "HYBRID_DUAL_SCALP",
        scalpTargetR: 1.8,
        entryModel: "LIMIT_BODY_MIDPOINT",
        limitExpiryTriggerBars: 2,
        minBarCompleteness: 0.8,
      },
    };
  }

  if (scalpVariant === "TREND_PULLBACK_FVG") {
    return {
      key: `${instrument}:SCALP`,
      instrument,
      mode: "SCALP",
      status: "EXPERIMENTAL_PAPER",
      badgeLabel: "SCALP V2 LEGACY",
      holdoutVerified: false,
      summary:
        "Legacy Scalp v2 Trend FVG (5m pullback, 1.6R LIMIT): Retained for research comparison.",
      overrides: {
        scalpModel: "TREND_PULLBACK_FVG",
        scalpTargetR: 1.6,
        entryModel: "LIMIT_BODY_MIDPOINT",
        limitExpiryTriggerBars: 2,
        minBarCompleteness: 0.8,
      },
    };
  }

  if (scalpVariant === "REVERSAL_TIGHT_15R") {
    return {
      key: `${instrument}:SCALP`,
      instrument,
      mode: "SCALP",
      status: "EXPERIMENTAL_PAPER",
      badgeLabel: "SCALP V2 LEGACY",
      holdoutVerified: false,
      summary:
        "Legacy Scalp v2 Tight Reversal (1.4R-2.0R LIMIT): Retained for research comparison.",
      overrides: {
        scalpModel: "REVERSAL_TIGHT_15R",
        entryModel: "LIMIT_BODY_MIDPOINT",
        limitExpiryTriggerBars: 2,
        minBarCompleteness: 0.8,
      },
    };
  }

  if (scalpVariant === "V4_1_MULTI_PLAYBOOK_5M") {
    return {
      key: `${instrument}:SCALP`,
      instrument,
      mode: "SCALP",
      status: "EXPERIMENTAL_PAPER",
      badgeLabel: "V4.1 PAPER 5M",
      holdoutVerified: false,
      summary:
        "v4.1 Multi-Playbook 5m: Causal VWAP/TWAP + ADX/CHOP + RVOL climax guard + Trend body>=0.35 & wrong-side range fade guard + Adaptive Burst Filter (15m win / 45m loss / 60m same-zone, 2/hr cap) + NY_LATE A+ P1_SWEEP.",
      overrides: {
        scalpModel: "V4_1_MULTI_PLAYBOOK_5M",
        enabledPlaybooks: ["TREND_VALUE_PULLBACK", "RANGE_SWEEP_REVERSION"],
        entryModel: "MARKET_NEXT_OPEN",
        targetMode: "FIXED_1_25",
        targetNetRR: 1.25,
        minBarCompleteness: 0.8,
        softOpposingMagnetHandling: true,
        hardBlockOpposingWallR: 0.25,
        requireRegimePlaybookMatch: true,
        trendDealingRangeMaxChasing: 0.85,
        trendMinBodyRatio: 0.35,
        blockWrongSideRangeFade: true,
        nyLateMode: "A_PLUS_P1_SWEEP_ONLY",
        burstFilterEnabled: true,
        maxVisiblePerHour: 2,
        burstWindowMinutes: 60,
        sameZoneAtrMult: 0.5,
        sameZonePostLossCooldownMinutes: 60,
        disableP1Wick: true,
        adrFomoLimitPct: 0.85,
        enablePsychologyGuards: true,
        enableNewsBlackout: true,
        newsBufferMinutes: 15,
        fridayCutoffUtcHour: 17,
        dailyRolloverFlatUtcHour: 20,
        dailyRolloverFlatUtcMinute: 30,
        fridayWeekendFlatUtcHour: 19,
        fridayWeekendFlatUtcMinute: 30,
      },
    };
  }

  if (scalpVariant === "V5_MICRO_SCALP_1M") {
    return {
      key: `${instrument}:SCALP`,
      instrument,
      mode: "SCALP",
      status: "EXPERIMENTAL_PAPER",
      badgeLabel: "V5 1M LAB",
      holdoutVerified: false,
      summary:
        "v5 1m Micro-Scalp (1:2–1:3 R:R): 1H/15m/5m POI + causal 1m micro-sweep & displacement BOS + cost-aware SL bounds ($2.50–$5.00), 30m time-stop, daily rollover flat-out & short-scalp cooldowns.",
      overrides: {
        scalpModel: "V5_MICRO_SCALP_1M",
        enabledPlaybooks: ["M1_TREND_MICRO_PULLBACK", "M1_RANGE_SWEEP_RECLAIM"],
        v5EntryModel: "LIMIT_50_DISPLACEMENT",
        v5ExitMode: "SPLIT_1_25_AND_3_0",
        v5TimeStopMinutes: 30,
        maxHoldMinutes: 30,
        v5TiltLossLock: 3,
        v5PostWinCooldownMin: 5,
        v5PostLossCooldownMin: 15,
        v5DailyLossLimitR: 2.5,
        v5MaxDailyTrades: 6,
        minNetRROverride: 1.5,
        minBarCompleteness: 0.8,
        enablePsychologyGuards: true,
        enableNewsBlackout: true,
        newsBufferMinutes: 15,
        fridayCutoffUtcHour: 17,
        dailyRolloverFlatUtcHour: 20,
        dailyRolloverFlatUtcMinute: 30,
        fridayWeekendFlatUtcHour: 19,
        fridayWeekendFlatUtcMinute: 30,
      },
    };
  }

  if (scalpVariant === "V4_MULTI_PLAYBOOK_15M") {
    return PRODUCTION_PROFILES[`${instrument}:SWING`];
  }

  return PRODUCTION_PROFILES[`${instrument}:SCALP`];
}

export function resolveActiveProfile(
  instrument: Instrument,
  mode: TradingMode,
  scalpVariant?: ScalpModel,
  useBaseline = false
): ProductionProfileEntry {
  if (mode === "SCALP") {
    if (useBaseline) {
      return resolveScalpProfile(instrument, "EXTERNAL_SWEEP_V1");
    }
    return resolveScalpProfile(instrument, scalpVariant ?? "V4_MULTI_PLAYBOOK_5M");
  }
  const prod = getProductionProfile(instrument, "SWING");
  if (useBaseline || scalpVariant === "EXTERNAL_SWEEP_V1") {
    return { ...prod, status: "RETIRED_RESEARCH_ONLY", badgeLabel: "V1 BASELINE", overrides: {} };
  }
  return prod;
}
