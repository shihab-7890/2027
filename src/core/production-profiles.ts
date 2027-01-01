import type { Instrument, ScalpModel, StrategyExperimentConfig, TradingMode } from "./types";

export type ProductionProfileStatus =
  | "V4_VALIDATED"
  | "HIGH_WR_ACTIVE"
  | "ACTIVE_SWING"
  | "CAUTIOUS_PAPER"
  | "SCALP_V2_PAPER"
  | "EXPERIMENTAL_PAPER"
  | "RETIRED_RESEARCH_ONLY"
  | "RETIRED_OVERFIT_HOLDOUT";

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

  if (scalpVariant === "V4_5_ALL_WEATHER") {
    return {
      key: `${instrument}:SCALP`,
      instrument,
      mode: "SCALP",
      status: "RETIRED_OVERFIT_HOLDOUT",
      badgeLabel: "RETIRED OVERFIT",
      holdoutVerified: false,
      summary: OPT_IN_PHASE3_PROFILES.V4_5_ALL_WEATHER.description,
      overrides: {
        ...OPT_IN_PHASE3_PROFILES.V4_5_ALL_WEATHER.overrides,
        scalpModel: "V4_5_ALL_WEATHER",
      },
    };
  }

  if (scalpVariant === "V4_5_COMPOUNDER") {
    return {
      key: `${instrument}:SCALP`,
      instrument,
      mode: "SCALP",
      status: "V4_VALIDATED",
      badgeLabel: "V4.5 COMPOUNDER",
      holdoutVerified: false,
      summary: OPT_IN_PHASE3_PROFILES.V4_5_COMPOUNDER.description,
      overrides: {
        ...OPT_IN_PHASE3_PROFILES.V4_5_COMPOUNDER.overrides,
        scalpModel: "V4_5_COMPOUNDER",
      },
    };
  }

  if (scalpVariant === "V5_MARKET_INTELLIGENCE") {
    return {
      key: `${instrument}:SCALP`,
      instrument,
      mode: "SCALP",
      status: "EXPERIMENTAL_PAPER",
      badgeLabel: "V5 INTEL (EXP)",
      holdoutVerified: false,
      summary: OPT_IN_PHASE3_INTEL_PROFILES.V5_MARKET_INTELLIGENCE.description,
      overrides: {
        ...OPT_IN_PHASE3_INTEL_PROFILES.V5_MARKET_INTELLIGENCE.overrides,
        scalpModel: "V5_MARKET_INTELLIGENCE",
      },
    };
  }

  if (scalpVariant === "C1_SELECTIVE_LIQUIDITY") {
    return {
      key: `${instrument}:SCALP`,
      instrument,
      mode: "SCALP",
      status: "EXPERIMENTAL_PAPER",
      badgeLabel: "C1 SELECTIVE (EXP)",
      holdoutVerified: false,
      summary: OPT_IN_PHASE4_PROFILES.C1_SELECTIVE_LIQUIDITY.description,
      overrides: {
        ...OPT_IN_PHASE4_PROFILES.C1_SELECTIVE_LIQUIDITY.overrides,
        scalpModel: "C1_SELECTIVE_LIQUIDITY",
      },
    };
  }

  if (scalpVariant === "BREAKOUT_RETEST_CONTINUATION") {
    return {
      key: `${instrument}:SCALP`,
      instrument,
      mode: "SCALP",
      status: "EXPERIMENTAL_PAPER",
      badgeLabel: "C2 BRK-RETEST (EXP)",
      holdoutVerified: false,
      summary: OPT_IN_PHASE4_PROFILES.BREAKOUT_RETEST_CONTINUATION.description,
      overrides: {
        ...OPT_IN_PHASE4_PROFILES.BREAKOUT_RETEST_CONTINUATION.overrides,
        scalpModel: "BREAKOUT_RETEST_CONTINUATION",
      },
    };
  }

  if (scalpVariant === "V4_2_PRO_DESK") {
    return {
      key: `${instrument}:SCALP`,
      instrument,
      mode: "SCALP",
      status: "EXPERIMENTAL_PAPER",
      badgeLabel: "V4.2 PRO (EXP)",
      holdoutVerified: false,
      summary:
        "V4.2 Pro Desk (Frozen C3b_GATES_DR88 preset): surgical setup gates + rollover/weekend safety + data-gap shield. Experimental paper profile; production default unchanged.",
      overrides: {
        ...OPT_IN_V44_PROFILES.C3B_GATES_DR88.overrides,
        scalpModel: "V4_2_PRO_DESK",
      },
    };
  }

  if (scalpVariant === "BTC_STRUCTURE_MOMENTUM") {
    if (instrument !== "BTCUSD") {
      throw new Error(
        `Unsupported strategy/instrument combination: BTC_STRUCTURE_MOMENTUM is only supported for BTCUSD (received ${instrument}).`
      );
    }
    return {
      key: "BTCUSD:SCALP",
      instrument: "BTCUSD",
      mode: "SCALP",
      status: "EXPERIMENTAL_PAPER",
      badgeLabel: "C3 BTC MOM (EXP)",
      holdoutVerified: false,
      summary: OPT_IN_PHASE4_PROFILES.BTC_STRUCTURE_MOMENTUM.description,
      overrides: {
        ...OPT_IN_PHASE4_PROFILES.BTC_STRUCTURE_MOMENTUM.overrides,
        scalpModel: "BTC_STRUCTURE_MOMENTUM",
      },
    };
  }

  if (scalpVariant === "V6_ACCURACY_FIRST") {
    return {
      key: `${instrument}:SCALP`,
      instrument,
      mode: "SCALP",
      status: "EXPERIMENTAL_PAPER",
      badgeLabel: "V6 ACCURACY (EXP)",
      holdoutVerified: false,
      summary: OPT_IN_PHASE5_PROFILES.V6_ACCURACY_FIRST.description,
      overrides: {
        ...OPT_IN_PHASE5_PROFILES.V6_ACCURACY_FIRST.overrides,
        scalpModel: "V6_ACCURACY_FIRST",
      },
    };
  }

  if (scalpVariant === "V7_PRICE_ACTION_PRECISION") {
    if (instrument !== "XAUUSD") {
      throw new Error(
        `Unsupported strategy/instrument combination: V7_PRICE_ACTION_PRECISION is only supported for XAUUSD (received ${instrument}).`
      );
    }
    return {
      key: "XAUUSD:SCALP",
      instrument: "XAUUSD",
      mode: "SCALP",
      status: "EXPERIMENTAL_PAPER",
      badgeLabel: "V7 PRICE ACTION (EXP)",
      holdoutVerified: false,
      summary: OPT_IN_PHASE8_PROFILES.V7_PRICE_ACTION_PRECISION.description,
      overrides: {
        ...OPT_IN_PHASE8_PROFILES.V7_PRICE_ACTION_PRECISION.overrides,
        scalpModel: "V7_PRICE_ACTION_PRECISION",
      },
    };
  }

  if (scalpVariant === "V4_5_PHASE1_A_PLUS_ONLY") {
    return {
      key: `${instrument}:SCALP`,
      instrument,
      mode: "SCALP",
      status: "V4_VALIDATED",
      badgeLabel: "V4.5 A+ 7/8",
      holdoutVerified: false,
      summary: OPT_IN_PHASE1_PROFILES.V4_5_PHASE1_A_PLUS_ONLY.description,
      overrides: {
        ...OPT_IN_PHASE1_PROFILES.V4_5_PHASE1_A_PLUS_ONLY.overrides,
        scalpModel: "V4_5_PHASE1_A_PLUS_ONLY",
      },
    };
  }

  if (scalpVariant === "V4_5_PHASE1_ACCURACY") {
    return {
      key: `${instrument}:SCALP`,
      instrument,
      mode: "SCALP",
      status: "V4_VALIDATED",
      badgeLabel: "V4.5 WALL 0.25",
      holdoutVerified: false,
      summary: OPT_IN_PHASE1_PROFILES.V4_5_PHASE1_ACCURACY.description,
      overrides: {
        ...OPT_IN_PHASE1_PROFILES.V4_5_PHASE1_ACCURACY.overrides,
        scalpModel: "V4_5_PHASE1_ACCURACY",
      },
    };
  }

  if (scalpVariant === "V4_MULTI_PLAYBOOK_15M") {
    return PRODUCTION_PROFILES[`${instrument}:SWING`];
  }

  if (scalpVariant === "V4_MULTI_PLAYBOOK_5M") {
    return PRODUCTION_PROFILES[`${instrument}:SCALP`];
  }

  throw new Error(`Unsupported scalpVariant: ${String(scalpVariant)}`);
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

/**
 * Strictly opt-in V4.4 research/execution presets.
 * Never alters PRODUCTION_PROFILES["XAUUSD:SCALP"] (V4_MULTI_PLAYBOOK_5M).
 */
export const OPT_IN_V44_PROFILES: Record<
  "C3B_GATES_DR88" | "V44_STRICT_WF" | "COMBO_V44",
  { label: string; description: string; overrides: StrategyExperimentConfig }
> = {
  C3B_GATES_DR88: {
    label: "C3b_GATES_DR88 (Frozen Baseline)",
    description: "V4.2 surgical gates + rollover/weekend safety + data-gap shield (FINAGE_STRESS).",
    overrides: {
      scalpModel: "V4_MULTI_PLAYBOOK_5M",
      costPreset: "FINAGE_STRESS",
      enablePsychologyGuards: true,
      dailyRolloverFlatUtcHour: 20,
      dailyRolloverFlatUtcMinute: 30,
      fridayWeekendFlatUtcHour: 19,
      fridayWeekendFlatUtcMinute: 30,
      maxMissing1mInLast60m: 15,
      maxStopPctOfPrice: 0.007,
      trendLongMaxDrPos: 0.88,
      trendMinBodyRatio: 0.35,
      blockWrongSideRangeFade: true,
      htfTideMode: "OFF",
      burstFilterEnabled: false,
      autoApprovePolicy: "AUTO_A_PLUS_A",
    },
  },
  V44_STRICT_WF: {
    label: "V4.4 Strict Walk-Forward (WIDE_STOP_LIM_50)",
    description: "C3b_GATES_DR88 + WIDE_STOP_LIM_50 (sole lever passing H1 ΔR > 0 AND H2 ΔR > 0).",
    overrides: {
      scalpModel: "V4_MULTI_PLAYBOOK_5M",
      costPreset: "FINAGE_STRESS",
      enablePsychologyGuards: true,
      dailyRolloverFlatUtcHour: 20,
      dailyRolloverFlatUtcMinute: 30,
      fridayWeekendFlatUtcHour: 19,
      fridayWeekendFlatUtcMinute: 30,
      maxMissing1mInLast60m: 15,
      maxStopPctOfPrice: 0.007,
      trendLongMaxDrPos: 0.88,
      trendMinBodyRatio: 0.35,
      blockWrongSideRangeFade: true,
      htfTideMode: "OFF",
      burstFilterEnabled: false,
      autoApprovePolicy: "AUTO_A_PLUS_A",
      wideStopLimitRecovery: "LIMIT_50_PCT",
    },
  },
  COMBO_V44: {
    label: "COMBO_V44 (P2_RETEST_ADDED + WIDE_STOP_LIM_50)",
    description: "C3b_GATES_DR88 + P2_SESSION_BOS_RETEST (note: H2 -1.14R standalone) + WIDE_STOP_LIM_50.",
    overrides: {
      scalpModel: "V4_MULTI_PLAYBOOK_5M",
      costPreset: "FINAGE_STRESS",
      enablePsychologyGuards: true,
      dailyRolloverFlatUtcHour: 20,
      dailyRolloverFlatUtcMinute: 30,
      fridayWeekendFlatUtcHour: 19,
      fridayWeekendFlatUtcMinute: 30,
      maxMissing1mInLast60m: 15,
      maxStopPctOfPrice: 0.007,
      trendLongMaxDrPos: 0.88,
      trendMinBodyRatio: 0.35,
      blockWrongSideRangeFade: true,
      htfTideMode: "OFF",
      burstFilterEnabled: false,
      autoApprovePolicy: "AUTO_A_PLUS_A",
      enabledPlaybooks: [
        "TREND_VALUE_PULLBACK",
        "RANGE_SWEEP_REVERSION",
        "P2_SESSION_BOS_RETEST",
      ],
      wideStopLimitRecovery: "LIMIT_50_PCT",
    },
  },
};

/**
 * Strictly opt-in Phase 1 Accuracy Upgrade presets verified across 8 real 2026 months
 * (2026-01, 02, 03, 04, 09, 10, 11, 12; 285,956 Finage 1m bars).
 * PRODUCTION_PROFILES["XAUUSD:SCALP"] stays frozen on V4_MULTI_PLAYBOOK_5M for baseline parity.
 */
export const OPT_IN_PHASE1_PROFILES: Record<
  "V4_5_PHASE1_ACCURACY" | "V4_5_PHASE1_A_PLUS_ONLY",
  {
    label: string;
    description: string;
    promotionCriteriaPassed: boolean;
    overrides: StrategyExperimentConfig;
  }
> = {
  V4_5_PHASE1_ACCURACY: {
    label: "V4.5 Phase 1 Accuracy (Hard Opposing Wall 0.25R)",
    description:
      "V4_MULTI_PLAYBOOK_5M + hardOpposingWallDistNetR: 0.25 + signalGateReferenceCostPreset: FINAGE_STRESS. Passed all 5 statistical promotion criteria across 8 real 2026 months (FINAGE_STRESS: 363t, 50.4% WR, +47.20R, PF 1.26, MaxDD 15.42R, H1 +8.90R / H2 +38.30R, 6/8 pos mo).",
    promotionCriteriaPassed: true,
    overrides: {
      ...PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides,
      hardOpposingWallDistNetR: 0.25,
      signalGateReferenceCostPreset: "FINAGE_STRESS",
    },
  },
  V4_5_PHASE1_A_PLUS_ONLY: {
    label: "V4.5 Phase 1 Accuracy (A+ Only)",
    description:
      "V4_5_PHASE1_ACCURACY + AUTO_A_PLUS_ONLY policy + signalGateReferenceCostPreset: FINAGE_STRESS (FINAGE_STRESS: 272t, 51.8% WR, +43.96R, PF 1.34, MaxDD 12.52R, H1 +4.09R / H2 +39.87R, 7/8 pos mo).",
    promotionCriteriaPassed: true,
    overrides: {
      ...PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides,
      hardOpposingWallDistNetR: 0.25,
      signalGateReferenceCostPreset: "FINAGE_STRESS",
      autoApprovePolicy: "AUTO_A_PLUS_ONLY",
    },
  },
};

/**
 * Strictly opt-in Phase 2 horizontal expansion presets.
 * Preserves PRODUCTION_PROFILES["XAUUSD:SWING"] and ["XAUUSD:SCALP"] byte-identical.
 */
export const OPT_IN_PHASE2_PROFILES: Record<
  "SWING_V5_RECOVERED",
  {
    label: string;
    status: ProductionProfileStatus;
    description: string;
    overrides: StrategyExperimentConfig;
  }
> = {
  SWING_V5_RECOVERED: {
    label: "SWING V5 Recovered (1H → 15m) [RETIRED]",
    status: "RETIRED_RESEARCH_ONLY",
    description:
      "RETIRED_RESEARCH_ONLY — Retired after Phase 2 audit (30t, 16.7% WR, -12.81R, PF 0.49 @ $0.57+swap; -9.53R @ $0.25). Preserved for audit parity only.",
    overrides: {
      minBarCompleteness: 0.8,
      allowTwoBarShift: true,
      tightShiftAnchor: true,
      entryModel: "LIMIT_BODY_MIDPOINT",
      limitExpiryTriggerBars: 3,
      hardOpposingWallDistNetR: 0.25,
      minNetRROverride: 2.0,
      swingSessionWindowUtc: { startHour: 7, endHour: 17 },
      fridayCutoffUtcHour: 12,
      enablePsychologyGuards: true,
      overnightSwapPctPerDay: 0.00015,
    },
  },
};

/**
 * Strictly opt-in Phase 3 frozen production finalists.
 * Frozen BEFORE running the untouched blind May–Aug 2026 holdout.
 * PRODUCTION_PROFILES["XAUUSD:SCALP"] stays frozen on V4_MULTI_PLAYBOOK_5M for baseline parity.
 */
export const OPT_IN_PHASE3_PROFILES: Record<
  "V4_5_COMPOUNDER" | "V4_5_ALL_WEATHER",
  {
    label: string;
    status: ProductionProfileStatus;
    description: string;
    overrides: StrategyExperimentConfig;
  }
> = {
  V4_5_COMPOUNDER: {
    label: "V4.5 Compounder (A+ • DST ET • MTD Ladder • High-ATR 0.75x)",
    status: "V4_VALIDATED",
    description:
      "Higher-flow frozen V4.5 finalist (~34t/mo): Wall >= 0.25R @ fixed $0.57 reference cost, DST-exact 16:30 ET / Fri 15:30 ET rollover flat, entry-day risk attribution, MTD soft DD ladder (0.75x/0.50x/0.25x), and High-ATR A+ expansion (1.65x–2.20x @ 0.75x risk). Ex-Outage verified.",
    overrides: {
      ...PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides,
      scalpModel: "V4_5_COMPOUNDER",
      hardOpposingWallDistNetR: 0.25,
      signalGateReferenceCostPreset: "FINAGE_STRESS",
      autoApprovePolicy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
      dstRolloverFlatEt: true,
      useEntryDayKeyRisk: true,
      mtdSoftLadder: true,
      allowHighAtrExpansion: true,
      highVolAtrRiskMult: 0.75,
    },
  },
  V4_5_ALL_WEATHER: {
    label: "V4.5 All-Weather [RETIRED — Overfit Holdout]",
    status: "RETIRED_OVERFIT_HOLDOUT",
    description:
      "RETIRED_OVERFIT_HOLDOUT — Failed blind May–Aug 2026 holdout (62t, 38.7% WR, -8.20R, PF 0.75 @ $0.57; -6.96R, PF 0.79 @ $0.25). High-vol 0.18% stop floor fired on 94–100% of dev bars and over-filtered summer. Retained for audit history only.",
    overrides: {
      ...PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides,
      scalpModel: "V4_5_ALL_WEATHER",
      hardOpposingWallDistNetR: 0.25,
      signalGateReferenceCostPreset: "FINAGE_STRESS",
      autoApprovePolicy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
      dstRolloverFlatEt: true,
      useEntryDayKeyRisk: true,
      mtdSoftLadder: true,
      allowHighAtrExpansion: true,
      highVolAtrRiskMult: 0.75,
      highVolMinStopPctOfPrice: 0.0018,
      highVolMinStopCostRThreshold: 0.1,
      highVolMinStopAtrPctThreshold: 0.014,
    },
  },
};

/**
 * Strictly opt-in Phase 03 experimental Market Intelligence profile (default DISABLED).
 * Updated ONLY after running B0–B6 experiments and freezing B7.
 * V4_5_COMPOUNDER and PRODUCTION_PROFILES["XAUUSD:SCALP"] remain completely untouched.
 */
export const OPT_IN_PHASE3_INTEL_PROFILES: Record<
  "V5_MARKET_INTELLIGENCE",
  {
    label: string;
    status: ProductionProfileStatus;
    description: string;
    overrides: StrategyExperimentConfig;
  }
> = {
  V5_MARKET_INTELLIGENCE: {
    label: "V5 Market Intelligence [EXPERIMENTAL — Default Disabled]",
    status: "EXPERIMENTAL_PAPER",
    description:
      "Isolated Phase 03 experimental profile (B7 candidate: marketBehaviourMode SHADOW + liquidityTrapMode STRICT on V4_5_COMPOUNDER). Partial improvement found (+11.87R ex-Dec-2026, -37% 2026 MaxDD, beats B0 across all 3 cost presets), but remains negative in 2024 and FINAGE_STRESS (P<=0 = 14.7%). Disabled by default.",
    overrides: {
      ...OPT_IN_PHASE3_PROFILES.V4_5_COMPOUNDER.overrides,
      scalpModel: "V5_MARKET_INTELLIGENCE",
      marketBehaviourMode: "SHADOW",
      liquidityTrapMode: "STRICT",
      entryTimingMode: "LEGACY",
      structuralStopMode: "LEGACY",
      reentryControlMode: "OFF",
    },
  },
};

/**
 * Strictly opt-in Phase 04 experimental research profiles (default DISABLED).
 * B0 (V4_5_COMPOUNDER), B7 (V5_MARKET_INTELLIGENCE), and PRODUCTION_PROFILES remain untouched.
 */
export const OPT_IN_PHASE4_PROFILES: Record<
  "C1_SELECTIVE_LIQUIDITY" | "BREAKOUT_RETEST_CONTINUATION" | "BTC_STRUCTURE_MOMENTUM",
  {
    label: string;
    status: ProductionProfileStatus;
    description: string;
    overrides: StrategyExperimentConfig;
  }
> = {
  C1_SELECTIVE_LIQUIDITY: {
    label: "C1 Selective Liquidity [EXPERIMENTAL — Default Disabled]",
    status: "EXPERIMENTAL_PAPER",
    description:
      "Phase 04 C1: Applies strict liquidity-trap validation ONLY to RANGE_SWEEP_REVERSION; TREND_VALUE_PULLBACK stays identical to B0 (removes continuation 0.50R opposing-wall veto). Disabled by default.",
    overrides: {
      ...OPT_IN_PHASE3_PROFILES.V4_5_COMPOUNDER.overrides,
      scalpModel: "C1_SELECTIVE_LIQUIDITY",
      marketBehaviourMode: "SHADOW",
      liquidityTrapMode: "RANGE_ONLY_STRICT",
      entryTimingMode: "LEGACY",
      structuralStopMode: "LEGACY",
      reentryControlMode: "OFF",
    },
  },
  BREAKOUT_RETEST_CONTINUATION: {
    label: "C2 Breakout & Retest Continuation [EXPERIMENTAL — Default Disabled]",
    status: "EXPERIMENTAL_PAPER",
    description:
      "Phase 04 C2: Standalone causal breakout-and-retest continuation playbook (1H context, 15m setup, 5m confirm, 1m next-open exec). Disabled by default.",
    overrides: {
      scalpModel: "BREAKOUT_RETEST_CONTINUATION",
      enabledPlaybooks: ["BREAKOUT_RETEST_CONTINUATION"],
      entryModel: "MARKET_NEXT_OPEN",
      minBarCompleteness: 0.75,
      enablePsychologyGuards: true,
    },
  },
  BTC_STRUCTURE_MOMENTUM: {
    label: "C3 BTC Structure Momentum [EXPERIMENTAL — Default Disabled]",
    status: "EXPERIMENTAL_PAPER",
    description:
      "Phase 04 C3: Independent 24/7 BTCUSD structural momentum engine (4H context, 1H structure, 15m compression/pullback, 5m confirm, 1m exec, SPOT/PERP separation, modeled 8h funding). Disabled by default.",
    overrides: {
      scalpModel: "BTC_STRUCTURE_MOMENTUM",
      enabledPlaybooks: ["BTC_STRUCTURE_MOMENTUM"],
      entryModel: "MARKET_NEXT_OPEN",
      minBarCompleteness: 0.75,
      enableMacroNewsBlackout: false,
      enablePsychologyGuards: true,
    },
  },
};

/**
 * Strictly opt-in Phase 05 final experimental research profile (default DISABLED).
 * B0 (V4_5_COMPOUNDER), B7 (V5_MARKET_INTELLIGENCE), C1 (C1_SELECTIVE_LIQUIDITY),
 * and PRODUCTION_PROFILES remain completely untouched.
 */
export const OPT_IN_PHASE5_PROFILES: Record<
  "V6_ACCURACY_FIRST",
  {
    label: string;
    status: ProductionProfileStatus;
    description: string;
    overrides: StrategyExperimentConfig;
  }
> = {
  V6_ACCURACY_FIRST: {
    label: "V6 Accuracy-First [EXPERIMENTAL — Default Disabled]",
    status: "EXPERIMENTAL_PAPER",
    description:
      "Phase 05 V6: Built on C1_SELECTIVE_LIQUIDITY (strict liquidity-trap check on RANGE_SWEEP_REVERSION only) paired with 5-dimension pre-entry Signal Quality Intelligence and chronological Empirical-Bayes probability calibration. Strictly experimental and disabled by default.",
    overrides: {
      ...OPT_IN_PHASE4_PROFILES.C1_SELECTIVE_LIQUIDITY.overrides,
      scalpModel: "V6_ACCURACY_FIRST",
      marketBehaviourMode: "SHADOW",
      liquidityTrapMode: "RANGE_ONLY_STRICT",
      entryTimingMode: "LEGACY",
      structuralStopMode: "LEGACY",
      reentryControlMode: "OFF",
    },
  },
};

/**
 * Strictly opt-in Phase 08 independent experimental strategy profile (default DISABLED).
 * Existing production & experimental profiles (B0, B7, C1, C2, C3, V6) remain completely untouched.
 */
export const OPT_IN_PHASE8_PROFILES: Record<
  "V7_PRICE_ACTION_PRECISION",
  {
    label: string;
    status: ProductionProfileStatus;
    description: string;
    overrides: StrategyExperimentConfig;
  }
> = {
  V7_PRICE_ACTION_PRECISION: {
    label: "V7 Price Action Precision [EXPERIMENTAL — Default Disabled]",
    status: "EXPERIMENTAL_PAPER",
    description:
      "Phase 08 independent causal price-action strategy (XAUUSD SCALP only). Combines S1 (Tested-Level Trend Pullback) and S2 (Liquidity Sweep / Failed Breakout); S3 (Confirmed Breakout & Retest) is research-only and excluded. Strictly experimental and disabled by default.",
    overrides: {
      scalpModel: "V7_PRICE_ACTION_PRECISION",
      enabledPlaybooks: ["V7_TESTED_PULLBACK", "V7_LIQUIDITY_SWEEP"],
      entryModel: "MARKET_NEXT_OPEN",
      minBarCompleteness: 0.75,
      enablePsychologyGuards: true,
      dstRolloverFlatEt: true,
      maxDailyTrades: 4,
    },
  },
};
