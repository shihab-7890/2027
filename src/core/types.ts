export type Instrument = "XAUUSD" | "BTCUSD";
export type TradingMode = "SCALP" | "SWING";
export type Timeframe = "1m" | "5m" | "15m" | "1h" | "4h" | "1d";
export type Direction = "LONG" | "SHORT";

export const TF_MS: Record<Timeframe, number> = {
  "1m": 60_000,
  "5m": 5 * 60_000,
  "15m": 15 * 60_000,
  "1h": 60 * 60_000,
  "4h": 4 * 60 * 60_000,
  "1d": 24 * 60 * 60_000,
};

export type SessionTag =
  | "ASIAN"
  | "LONDON_OPEN"
  | "LONDON_MID"
  | "NY_OPEN_OVERLAP"
  | "NY_LATE"
  | "OFF_HOURS";

export type MarketBias = "BULLISH_DRAW" | "BEARISH_DRAW" | "NEUTRAL_RANGE";

export type MagnetKind =
  | "PDH"
  | "PDL"
  | "ASIA_HIGH"
  | "ASIA_LOW"
  | "LONDON_HIGH"
  | "LONDON_LOW"
  | "H4_SWING_HIGH"
  | "H4_SWING_LOW";

export interface Candle {
  /** Bar open timestamp in Unix milliseconds (UTC) */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Indicative tick count (XAU) or aggregated volume (BTC) - informational only */
  volume: number;
  /** True if one or more expected constituent 1m bars were missing */
  hasGap?: boolean;
  /** Fraction (0..1] of expected constituent 1m bars present in this derived candle */
  completeness?: number;
  /** True if this bucket finalized late because its final constituent minute was missing */
  missingFinalMinute?: boolean;
}

export interface MagnetLevel {
  id: string;
  instrument: Instrument;
  kind: MagnetKind;
  side: "HIGH" | "LOW";
  price: number;
  createdAt: number;
  /** Once swept/resolved or decisively broken beyond 1 ATR, a magnet cannot re-arm */
  mitigated: boolean;
}

export interface RegimeStatus {
  allowed: boolean;
  reason: string;
  session: SessionTag;
  atr: number | null;
  atrRatio: number | null;
  inNewsBlackout: boolean;
}

export interface CostModel {
  spread: number;
  /** Fixed round-trip commission per unit (used for FX/Metals like XAUUSD) */
  commissionPerUnit: number;
  /** Fixed per-side slippage in price units (used for FX/Metals like XAUUSD) */
  slippagePerSide: number;
  /** Percentage taker fee per side as decimal, e.g. 0.0006 = 0.06% (used for Crypto like BTCUSD) */
  feePctPerSide?: number;
  /** Percentage maker fee per side as decimal for passive LIMIT entries, e.g. 0.0002 = 0.02% (used for Crypto like BTCUSD) */
  makerFeePctPerSide?: number;
  /** Percentage slippage per side as decimal, e.g. 0.0003 = 0.03% (used for Crypto like BTCUSD) */
  slippagePctPerSide?: number;
  tickSize: number;
  minStep: number;
}

export interface PendingSweep {
  id: string;
  instrument: Instrument;
  mode: TradingMode;
  direction: Direction;
  magnet: MagnetLevel;
  sweepExtreme: number;
  /** Pre-sweep micro-structure level that displacement must break */
  shiftLevel: number;
  /** Setup candle open time when sweep was detected */
  armedAt: number;
  /** Exact UTC ms when the arming setup candle closed (first valid confirmation slot starts here) */
  armedCloseTime: number;
  expiresAfterTriggerBars: number;
  triggerBarsElapsed: number;
  lastEvaluatedTriggerTime: number;
  setupAtr: number;
}

export type HumanDecision = "PENDING" | "APPROVED" | "VETOED";
export type DeskStatus = HumanDecision | "OVERLAP_INFO";
export type VisibilityReason =
  | "VISIBLE_EXECUTABLE"
  | "OVERLAP_INFO"
  | "SUPPRESSED_OPEN_POSITION"
  | "SUPPRESSED_RISK_LOCK"
  | "PENDING_HUMAN_REVIEW"
  | "HIDDEN_SAME_ZONE_REPEAT"
  | "HIDDEN_LOW_QUALITY_BURST"
  | "HIDDEN_BURST_CAP"
  | "HIDDEN_NY_LATE_QUALITY";
export type TradeOutcome = "OPEN" | "WIN" | "LOSS" | "BREAKEVEN" | "EXPIRED" | "SKIPPED";
export type SetupGrade = "A+" | "A" | "B" | "C";
export type DeskRecommendation = "AUTO_APPROVE" | "HUMAN_REVIEW" | "AUTO_VETO";
export type AutoApprovePolicy =
  | "AUTO_A_PLUS_A"
  | "AUTO_A_PLUS_ONLY"
  | "AUTO_A_PLUS_PLUS_HIGH_ATR"
  | "MANUAL_ONLY";

export type DeskMentalState =
  | "CALM"
  | "POST_WIN_COOLDOWN"
  | "POST_LOSS_COOLDOWN"
  | "PROFIT_PROTECTED"
  | "TILT_LOCKED"
  | "DAILY_DD_LOCKED"
  | "FRIDAY_CUTOFF";

export type PsychologyBlockReason =
  | "PSYCH_TILT_CONSECUTIVE_LOSS_LOCK"
  | "PSYCH_DAILY_DRAWDOWN_LOCK"
  | "PSYCH_MAX_DAILY_TRADES"
  | "PSYCH_DAILY_PROFIT_PROTECT"
  | "PSYCH_POST_LOSS_COOLDOWN"
  | "PSYCH_POST_WIN_COOLDOWN"
  | "PSYCH_FRIDAY_ROLLOVER_CUTOFF"
  | "PSYCH_ADR_EXHAUSTED_FOMO"
  | "PSYCH_OVEREXTENDED_CHASE"
  | "PSYCH_CLIMAX_CANDLE_TRAP"
  | "PSYCH_PREMIUM_DISCOUNT_VIOLATION"
  | "PSYCH_NONE";

export type PlaybookId =
  | "TREND_VALUE_PULLBACK"
  | "SESSION_BOS_CONTINUATION"
  | "RANGE_SWEEP_REVERSION"
  | "P2_SESSION_BOS_RETEST"
  | "M1_TREND_MICRO_PULLBACK"
  | "M1_RANGE_SWEEP_RECLAIM"
  | "BREAKOUT_RETEST_CONTINUATION"
  | "BTC_STRUCTURE_MOMENTUM"
  | "V7_TESTED_PULLBACK"
  | "V7_LIQUIDITY_SWEEP"
  | "V7_BREAKOUT_RETEST";

export type ExecutionRegime =
  | "TREND_BULL"
  | "TREND_BEAR"
  | "CLEAN_RANGE"
  | "TRANSITION_CHOP"
  | "UNTRADEABLE_NOISE";

export type SetupArchetype =
  | "VALUE_SWEEP_RECLAIM"
  | "FVG_TREND_CONTINUATION"
  | "EXTERNAL_SWEEP"
  | PlaybookId;

export interface DeskPsychologyConfig {
  maxConsecutiveLosses: number;
  dailyMaxLossR: number;
  maxDailyTrades: number;
  dailyProfitTargetStopR: number;
  postLossCooldownMinutes: number;
  postWinCooldownMinutes: number;
  maxAdrConsumptionBeforeEntry: number;
  maxDistanceFromEma20Atr: number;
  maxTriggerBarRangeAtr: number;
  fridayHardCutoffUtcHour: number;
  dealingRangeLookbackBars: number;
}

export interface TradePsychologyContext {
  trendStack: string;
  setupArchetype: SetupArchetype;
  adrUsedPct: number;
  ema20DistAtr: number;
  dealingRangePos: number;
  triggerBarRangeAtr: number;
  tradesTodayAtEntry: number;
  dailyPnlRAtEntry: number;
  consecutiveLossesAtEntry: number;
  mentalState: DeskMentalState;
  guardrailChecksPassed: string[];
}

export interface PsychologyGateResult {
  allowed: boolean;
  reason: PsychologyBlockReason;
  detail: string;
  mentalState: DeskMentalState;
  context: TradePsychologyContext;
}

export interface DeskPsychologyTelemetry {
  mentalState: DeskMentalState;
  tradesToday: number;
  dailyPnlR: number;
  consecutiveLosses: number;
  adrUsedPct: number;
  ema20DistAtr: number | null;
  trendStack: string;
  totalBlocked: number;
  blocksByReason: Partial<Record<PsychologyBlockReason, number>>;
}

export interface TradeDossier {
  id: string;
  createdAt: number;
  instrument: Instrument;
  mode: TradingMode;
  direction: Direction;
  setupTimeframe: Timeframe;
  triggerTimeframe: Timeframe;
  magnetSwept: string;
  magnetPrice: number;
  htfBias: MarketBias;
  session: SessionTag;
  atrRatio: number;
  intendedEntry: number;
  stopLoss: number;
  takeProfit: number;
  targetLabel: string;
  liveSpread: number;
  estimatedRoundTripCost: number;
  grossRR: number;
  netRR: number;
  riskPct: number;
  triggerCandleTime: number;
  notes: string[];
  decision: HumanDecision;
  deskStatus?: DeskStatus;
  decisionNote?: string;
  decidedAt?: number;
  outcome: TradeOutcome;
  realizedR?: number;
  entryType?: "MARKET" | "LIMIT";
  limitExpiryMinutes?: number;
  setupGrade?: SetupGrade;
  convictionScore?: number;
  deskRecommendation?: DeskRecommendation;
  gradeReasons?: string[];
  setupArchetype?: SetupArchetype;
  playbookId?: PlaybookId;
  executionRegime?: ExecutionRegime;
  softMagnetWarning?: string;
  convictionPenalty?: number;
  fairValueBasis?: "VWAP" | "TWAP_NO_VOLUME";
  fairValueSigma?: number;
  fairValueBand?: string;
  dealingRangePos?: number;
  dealingRangeBucket?: string;
  rsiDivergence?: "BULLISH" | "BEARISH" | null;
  tp1Price?: number;
  tp1Fraction?: number;
  runnerBeOffsetR?: number;
  v5ExitMode?: V5ExitMode;
  targetMode?: V4TargetMode;
  softMagnetWallR?: number;
  visibleOnChart?: boolean;
  alertSuppressed?: boolean;
  visibilityReason?: VisibilityReason;
  psychologyContext?: TradePsychologyContext;
  htfTideDirection?: HtfTideDirection;
  htfTideSource?: HtfTideSource;
  htfTideAdx?: number;
  htfTideSlope?: number;
  riskTier?: RiskTier;
  exitModel?: V4ExitModel;
  /** Causal entry-time diagnostics for V4.3 / V4.4 feature attribution */
  sweepDepthAtr?: number;
  rejectionWickRatio?: number;
  stopPctOfPrice?: number;
  opposingWallDistR?: number | null;
  /** Exact cost-adjusted front-run distance matching softMagnetWarning (0.1 * trigAtr buffer) */
  opposingWallDistNetR?: number | null;
  triggerBarRangeAtr?: number;
  wideStopRecovered?: boolean;
  bodyRatio?: number;
  missing1mLast60m?: number;
  /** --- Phase 03 Opt-In Market Intelligence Explanation (strictly optional; undefined on frozen profiles) --- */
  phase3Decision?: Phase3DecisionExplanation;
  /** --- Phase 04 Opt-In Signal Explanation (strictly optional; undefined on frozen profiles) --- */
  phase4Explanation?: Phase4SignalExplanation;
  /** --- Phase 05 Opt-In Accuracy & Calibration Metadata (strictly optional) --- */
  phase5Calibration?: {
    reliability: "RELIABLE" | "INSUFFICIENT_HISTORY";
    calibratedProbability: number | null;
    baseRate: number | null;
    expectedNetValueR: number | null;
    sampleSize: number;
    qualityIndex: number;
    note: string;
  };
  /** --- Phase 07 Shadow Market Context & Trading Location Intelligence (strictly informational) --- */
  marketContext?: TradeMarketContextAssessment;
  /** --- Phase 08 Experimental V7 Price Action Precision metadata (strictly optional) --- */
  v7Metadata?: V7SignalMetadata;
}

export type V7SetupId = "S1" | "S2" | "S3";

export interface V7SignalMetadata {
  experimentalStatus: "EXPERIMENTAL_PAPER";
  setupId: V7SetupId;
  setupName: string;
  direction: Direction;
  structuralLevelKind: MarketContextLevelKind;
  structuralLevelPrice: number;
  structuralLevelLifecycle: MarketContextLevelLifecycle;
  priorIndependentTests: number;
  entryReason: string;
  confirmationReason: string;
  invalidationPrice: number;
  invalidationReason: string;
  h4Alignment: "ALIGNED" | "CONFLICTING" | "NEUTRAL" | "INSUFFICIENT_DATA";
  h1Direction: MarketContextHtfDirection;
  m15Condition: MarketContextCondition;
  correctedNearestTargetKind: MarketContextLevelKind | null;
  correctedNearestTargetPrice: number | null;
  correctedAvailableSpaceR: number | null;
  correctedSpaceStatus: "MAPPED" | "UNMAPPED";
  sweepOrBreakoutBarTimeMs: number | null;
  retestOrReclaimBarTimeMs: number | null;
}

export type MarketContextLevelKind =
  | "PDH"
  | "PDL"
  | "PWH"
  | "PWL"
  | "H4_SWING_HIGH"
  | "H4_SWING_LOW"
  | "H1_SWING_HIGH"
  | "H1_SWING_LOW"
  | "ASIA_HIGH"
  | "ASIA_LOW"
  | "LONDON_HIGH"
  | "LONDON_LOW"
  | "EQH"
  | "EQL"
  | "CONSOL_HIGH"
  | "CONSOL_LOW"
  | "BROKEN_RES_AS_SUP"
  | "BROKEN_SUP_AS_RES";

export type MarketContextLevelLifecycle =
  | "FRESH"
  | "TESTED"
  | "SWEPT"
  | "RECLAIMED"
  | "BROKEN"
  | "RETESTED"
  | "CONSUMED"
  | "INVALIDATED";

export type MarketContextCondition =
  | "STRONG_BULLISH_TREND"
  | "STRONG_BEARISH_TREND"
  | "HEALTHY_PULLBACK"
  | "WEAKENING_TREND"
  | "CLEAN_RANGE"
  | "VOLATILITY_COMPRESSION"
  | "DIRECTIONAL_EXPANSION"
  | "POTENTIAL_REVERSAL"
  | "TRANSITIONAL_CONFLICT"
  | "INSUFFICIENT_DATA";

export type MarketContextLiquidityState =
  | "FRESH_LIQUIDITY"
  | "BUY_SIDE_LIQUIDITY"
  | "SELL_SIDE_LIQUIDITY"
  | "LIQUIDITY_SWEEP"
  | "SWEEP_RECLAIMED"
  | "FAILED_BREAKOUT"
  | "ACCEPTED_BREAKOUT"
  | "BREAKOUT_RETEST"
  | "FAILED_RETEST"
  | "CONSUMED_LIQUIDITY"
  | "UNCONFIRMED";

export type MarketContextLocationTag =
  | "NEAR_MAJOR_SUPPORT"
  | "NEAR_MAJOR_RESISTANCE"
  | "PREMIUM"
  | "DISCOUNT"
  | "EQUILIBRIUM"
  | "RANGE_BOUNDARY"
  | "TREND_PULLBACK"
  | "BREAKOUT_RETEST"
  | "LIQUIDITY_SWEEP_ZONE"
  | "OVEREXTENDED"
  | "MIDDLE_OF_RANGE"
  | "INSUFFICIENT_CONTEXT";

export type MarketContextWarningCode =
  | "CONFLICTING_HTF_STRUCTURE"
  | "UNCLEAR_DIRECTION"
  | "MIDDLE_OF_RANGE_ENTRY"
  | "LATE_OVEREXTENDED_ENTRY"
  | "INSUFFICIENT_ROOM_TO_OPPOSING"
  | "WEAK_REJECTION"
  | "UNCONFIRMED_BREAKOUT"
  | "CONSUMED_LIQUIDITY"
  | "EXCESSIVE_COST_TO_RISK"
  | "INSUFFICIENT_HISTORY";

export type MarketContextHtfDirection = "BULLISH" | "BEARISH" | "RANGE" | "UNCLEAR";

export interface StructuralLevelSummary {
  id: string;
  kind: MarketContextLevelKind;
  side: "SUPPORT" | "RESISTANCE";
  price: number;
  zoneLow: number;
  zoneHigh: number;
  originTf: Timeframe | "1w";
  lifecycle: MarketContextLevelLifecycle;
  createdAt: number;
  confirmedAt: number;
  independentTests: number;
  previousReactions: ("REJECTED" | "PENETRATED" | "CLOSED_BEYOND")[];
  distancePrice: number;
  distanceAtr: number | null;
  distanceR: number | null;
  actionable: boolean;
}

export interface MarketContextSnapshot {
  experimentalLabel: "SHADOW_EXPERIMENTAL_ONLY";
  asOfTimeMs: number;
  currentPrice: number | null;
  d1Context: {
    previousDayHigh: number | null;
    previousDayLow: number | null;
    previousDayRange: number | null;
    previousWeekHigh: number | null;
    previousWeekLow: number | null;
    direction: MarketContextHtfDirection;
    confirmedLevelsCount: number;
  };
  h4Structure: {
    direction: MarketContextHtfDirection;
    pattern: "HH_HL" | "LH_LL" | "MIXED" | "FLAT" | "INSUFFICIENT";
    lastConfirmedHigh: number | null;
    lastConfirmedLow: number | null;
    protectedLevel: number | null;
    invalidationLevel: number | null;
  };
  h1Structure: {
    direction: MarketContextHtfDirection;
    pattern: "HH_HL" | "LH_LL" | "MIXED" | "FLAT" | "INSUFFICIENT";
    event: "BOS_BULL" | "BOS_BEAR" | "CHOCH_BULL" | "CHOCH_BEAR" | "NONE";
    impulseOrCorrection: "IMPULSE" | "CORRECTION" | "RANGE" | "UNCLEAR";
    lastConfirmedHigh: number | null;
    lastConfirmedLow: number | null;
  };
  m15Context: {
    condition: MarketContextCondition;
    pullbackDepthRatio: number | null;
    consolidationHigh: number | null;
    consolidationLow: number | null;
    breakoutState: "NONE" | "UNCONFIRMED" | "FAILED_BREAKOUT" | "ACCEPTED_BREAKOUT" | "BREAKOUT_RETEST" | "FAILED_RETEST";
  };
  m5Reaction: {
    reactionStrength: "STRONG_REJECTION" | "NEUTRAL" | "WEAK_REJECTION" | "NO_DATA";
    displacementAtr: number | null;
    sweepAndReclaim: boolean;
    closingLocation: number | null;
    summary: string;
  };
  activeLevels: StructuralLevelSummary[];
  nearestSupport: StructuralLevelSummary | null;
  nearestResistance: StructuralLevelSummary | null;
}

export interface TradeMarketContextAssessment {
  experimentalLabel: "SHADOW_EXPERIMENTAL_ONLY";
  asOfTimeMs: number;
  marketDirection: MarketContextHtfDirection;
  htfAlignment: "ALIGNED" | "CONFLICTING" | "NEUTRAL" | "INSUFFICIENT_DATA";
  htfStructure: MarketContextSnapshot["h4Structure"];
  h1Structure: MarketContextSnapshot["h1Structure"];
  d1Context: MarketContextSnapshot["d1Context"];
  marketCondition: MarketContextCondition;
  m15Context: MarketContextSnapshot["m15Context"];
  m5Reaction: MarketContextSnapshot["m5Reaction"];
  keyTradingLevel: StructuralLevelSummary | null;
  nearestSupport: StructuralLevelSummary | null;
  nearestResistance: StructuralLevelSummary | null;
  liquidityStatus: MarketContextLiquidityState;
  penetrationDepthAtr: number;
  closingLocation: number | null;
  reclaimStrength: "STRONG" | "MODERATE" | "WEAK" | "NONE";
  followThroughAvailable: "AVAILABLE_FAVORABLE" | "AVAILABLE_ADVERSE" | "UNCONFIRMED";
  entryLocation: MarketContextLocationTag;
  secondaryLocationTags: MarketContextLocationTag[];
  structuralInvalidation: number | null;
  distanceToInvalidationAtr: number | null;
  nearestRealisticTarget: StructuralLevelSummary | null;
  availableTradingSpaceR: number | null;
  availableRewardToRiskNet: number | null;
  /** Phase 08 corrected opposing target space (preserves original Phase 07 fields above untouched) */
  correctedNearestTarget?: StructuralLevelSummary | null;
  correctedAvailableSpaceR?: number | null;
  correctedSpaceStatus?: "MAPPED" | "UNMAPPED";
  costToRiskRatio: number;
  chasingMove: boolean;
  warnings: MarketContextWarningCode[];
  supportingEvidence: string[];
  contradictingEvidence: string[];
  missingInformation: string[];
  explanation: string;
}

export interface ModeProfile {
  mode: TradingMode;
  contextPrimary: Timeframe;
  contextSecondary: Timeframe;
  setupTf: Timeframe;
  triggerTf: Timeframe;
  minNetRR: number;
  maxTargetRR: number;
  riskPct: number;
  entryExpiryMinutes: number;
}

export type EntryModel =
  | "MARKET_NEXT_OPEN"
  | "LIMIT_BODY_MIDPOINT"
  | "HYBRID_CHASE_CAP"
  | "LIMIT_MAGNET_RETEST";

export type ScalpModel =
  | "EXTERNAL_SWEEP_V1"
  | "REVERSAL_TIGHT_15R"
  | "TREND_PULLBACK_FVG"
  | "HYBRID_DUAL_SCALP"
  | "HIGH_WR_15M_PULLBACK"
  | "HIGH_WR_15M_DUAL"
  | "V4_MULTI_PLAYBOOK_5M"
  | "V4_MULTI_PLAYBOOK_15M"
  | "V4_1_MULTI_PLAYBOOK_5M"
  | "V4_2_PRO_DESK"
  | "V4_5_PHASE1_ACCURACY"
  | "V4_5_PHASE1_A_PLUS_ONLY"
  | "V4_5_COMPOUNDER"
  | "V4_5_ALL_WEATHER"
  | "V5_MICRO_SCALP_1M"
  | "V5_MARKET_INTELLIGENCE"
  | "C1_SELECTIVE_LIQUIDITY"
  | "BREAKOUT_RETEST_CONTINUATION"
  | "BTC_STRUCTURE_MOMENTUM"
  | "V6_ACCURACY_FIRST"
  | "V7_PRICE_ACTION_PRECISION";

export type HtfTideMode = "OFF" | "ASYMMETRIC_BEAR_ONLY" | "SYMMETRIC";
export type HtfTideDirection = "BULL_TIDE" | "BEAR_TIDE" | "NEUTRAL_TIDE";
export type HtfTideSource = "PRIMARY_4H_EMA50_ADX" | "FALLBACK_EMA20_24H";

export type V4ExitModel =
  | "FIXED_1_25"
  | "FIXED_1_15"
  | "BE_PROTECT_0_95R"
  | "BE_PROTECT_0_90R"
  | "BE_PROTECT_1_10R"
  | "SPLIT_50_1_0R_2_25R"
  | "SPLIT_60_0_90R_2_0R"
  | "HYBRID_TREND_FIX_RANGE_SPLIT60"
  | "SWING_HL_LH_TRAIL";

export type HybridEntryMode =
  | "MARKET"
  | "LIMIT_25_ON_WIDE_1_2"
  | "LIMIT_38_ON_WIDE_1_2";

export type LbmaFixGuardMode = "OFF" | "SKIP_AUCTION_10M" | "SKIP_PM_FIX_20M";

export type AdrPolicy = "LEGACY_CAP_85" | "SMART_TREND_150";

export type WideStopLimitRecoveryMode = "OFF" | "LIMIT_40_PCT" | "LIMIT_50_PCT";

export type PortfolioRiskSizingMode =
  | "FLAT_0_25"
  | "TIERED_0_50"
  | "TIERED_0_75"
  | "TIERED_1_00";

export type RiskTier =
  | "A_PLUS"
  | "HIGH_VOL_A_PLUS"
  | "ADR_EXPANSION_A_PLUS"
  | "GRADE_A"
  | "OTHER";

export type CostPreset = "RAW_ECN" | "MODERATE_LIVE" | "FINAGE_STRESS";
export type V4TargetMode =
  | "FIXED_1_25"
  | "FIXED_1_50"
  | "SPLIT_1_25_AND_2_25"
  | "DOL_MAGNET_ANCHORED";
export type V5EntryModel = "LIMIT_50_DISPLACEMENT" | "LIMIT_1M_FVG" | "MARKET_NEXT_1M_OPEN";
export type V5ExitMode =
  | "FIXED_2_0R"
  | "FIXED_2_5R"
  | "FIXED_3_0R"
  | "SPLIT_1_25_AND_3_0"
  | "SPLIT_1_5_AND_3_0";
export type NewsBlackoutCoverage = "FULL" | "PARTIAL" | "MISSING";

export type SessionProfile =
  | "LEGACY_0630_1730"
  | "DROP_ASIAN_AND_10Z"
  | "DROP_DEAD_AND_NY_LATE";

export type UsMacro0830GuardMode = "OFF" | "SKIP_0825_0845_ET";

export interface NewsBlackoutEventInput {
  name: string;
  utcMs: number;
  impact?: string;
}

export interface StrategyExperimentConfig {
  /** Opt-in strategy engine mode (default: "EXTERNAL_SWEEP_V1" = untouched Phase 2-5 baseline) */
  scalpModel?: ScalpModel;
  /** Optional opt-in Playbook allowlist for V4_MULTI_PLAYBOOK_* engines (default: all 3 playbooks) */
  enabledPlaybooks?: PlaybookId[];
  /** Soft opposing-magnet handling in v4: front-run >=1.05R/1.20R, hard-veto only PDH/PDL <0.65R, else -8pt soft penalty */
  softOpposingMagnetHandling?: boolean;
  /** Trigger-bar range/ATR threshold above which HYBRID_CHASE_CAP switches from MARKET_NEXT_OPEN to 35% LIMIT (default: 1.50) */
  hybridImpulseAtrThreshold?: number;
  /** Fixed Net R target for TREND_PULLBACK_FVG (default: 1.6) */
  scalpTargetR?: number;
  /** Target Net R:R for HIGH_WR_15M_* and V4_MULTI_PLAYBOOK_* engines */
  targetNetRR?: number;
  /** Enable anti-tilt & anti-FOMO human-psychology guardrails (default: false on legacy, true on v3/v4) */
  enablePsychologyGuards?: boolean;
  /** Optional threshold overrides for DeskPsychologyConfig */
  psychologyConfig?: Partial<DeskPsychologyConfig>;
  /** Move SL to cost-covered breakeven once MFE reaches this R at end of closed 1m bar (undefined = disabled) */
  breakevenAtR?: number;
  /** Force close open trade at market close if open >= N minutes (undefined = disabled) */
  maxHoldMinutes?: number;
  /** Allow front-running opposing magnet when >= 0.85 * requiredGrossReward and >= 1.15R */
  allowMagnetFrontRun?: boolean;
  /** Enforce Friday rollover cutoff at UTC hour >= value for XAUUSD (undefined = disabled unless v3 psychology ON) */
  fridayCutoffUtcHour?: number;
  /** Override profile.maxTargetRR (Phase 2 default: 4.0) */
  maxTargetRROverride?: number;
  /** Cap target at fixed R multiple when opposing magnet exceeds maxTargetRROverride (default: 2.5) */
  farTargetCapR?: number;
  /** Override profile.minNetRR (default: 1.8 scalp / 2.0 swing) */
  minNetRROverride?: number;
  /** Filter out NEUTRAL_RANGE bias (default: false) */
  blockNeutralRange?: boolean;
  /** Only allow HTF-aligned setups; blocks both NEUTRAL_RANGE and counter-HTF (default: false) */
  requireHtfAligned?: boolean;
  /** Exclude specific UTC hours on XAUUSD, e.g. [13, 14] for NY Open whipsaw (default: []) */
  excludeUtcHours?: number[];
  /** Require HTF alignment specifically during given UTC hours, e.g. [13, 14] (default: []) */
  requireHtfAlignedUtcHours?: number[];
  /** Minimum constituent-minute completeness ratio for setup/trigger bars (default: 1.0 = strict binary hasGap; e.g. 0.80 allows <=1 missing non-final min on 5m and <=3 on 15m) */
  minBarCompleteness?: number;
  /** Override minimum single-bar displacement bodyRatio (default: 0.55) */
  minBodyRatio?: number;
  /** Override minimum single-bar displacement body/ATR (default: 0.70) */
  minBodyAtrMult?: number;
  /** Entry execution model (default: "MARKET_NEXT_OPEN") */
  entryModel?: EntryModel;
  /** For HYBRID_CHASE_CAP: use MARKET if |triggerClose - magnetPrice| <= cap * setupAtr, else LIMIT_BODY_MIDPOINT (default: 0.8) */
  hybridChaseAtrCap?: number;
  /** Limit order expiry in trigger-TF bars (default: 3 -> 15m scalp / 45m swing) */
  limitExpiryTriggerBars?: number;
  /** Allow 2 consecutive same-direction trigger bars to confirm displacement when single-bar rule doesn't fire (default: false) */
  allowTwoBarShift?: boolean;
  /** Anchor pre-sweep shiftLevel strictly to peakIdx-1..peakIdx capped at <= 1.8 * setupAtr from sweepExtreme (default: false) */
  tightShiftAnchor?: boolean;
  /** Wick-noise tolerance on sweepExtreme invalidation before displacement: invalidate immediately on close beyond sweepExtreme OR wick beyond sweepExtreme +/- buffer * triggerAtr (default: 0) */
  sweepWickBufferAtr?: number;
  /** --- V4.1 & V5 Upgrade Toggles (strictly opt-in; defaults preserve legacy parity) --- */
  costPreset?: CostPreset;
  autoApprovePolicy?: AutoApprovePolicy;
  enableNewsBlackout?: boolean;
  newsBlackoutEvents?: NewsBlackoutEventInput[];
  newsBufferMinutes?: number;
  newsCalendarCoverage?: NewsBlackoutCoverage;
  entryCutoffUtcHour?: number;
  hardBlockOpposingWallR?: number;
  requireRegimePlaybookMatch?: boolean;
  trendDealingRangeMaxChasing?: number | null;
  disableP1Wick?: boolean;
  adrFomoLimitPct?: number;
  targetMode?: V4TargetMode;
  enableRsiDivergenceBonus?: boolean;
  v5EntryModel?: V5EntryModel;
  v5ExitMode?: V5ExitMode;
  v5TimeStopMinutes?: number;
  v5TiltLossLock?: number;
  v5PoiMaxBars?: number;
  v5MaxTradesPerPoi?: number;
  v5PostWinCooldownMin?: number;
  v5PostLossCooldownMin?: number;
  v5DailyLossLimitR?: number;
  v5MaxDailyTrades?: number;
  dailyRolloverFlatUtcHour?: number;
  dailyRolloverFlatUtcMinute?: number;
  fridayWeekendFlatUtcHour?: number;
  fridayWeekendFlatUtcMinute?: number;
  /** --- Adaptive Burst Filtering & V4.1 Verified Accuracy Gates --- */
  trendLongMaxDrPos?: number | null;
  trendShortMinDrPos?: number | null;
  trendMinBodyRatio?: number;
  blockWrongSideRangeFade?: boolean;
  nyLateMode?: "ALL" | "A_PLUS_P1_SWEEP_ONLY" | "HARD_CUTOFF_16";
  entryCutoffUtcMinute?: number;
  burstFilterEnabled?: boolean;
  /**
   * When true, signals arriving while a position/pending order is open or while daily risk/fill-cap
   * locks are active are NOT emitted into the actionable `signals` feed; they are logged separately
   * in `suppressedSignals` with `SUPPRESSED_OPEN_POSITION` or `SUPPRESSED_RISK_LOCK`.
   * Default undefined/false preserves frozen B0 replay parity.
   */
  suppressOverlappingSignals?: boolean;
  maxVisiblePerHour?: number;
  burstWindowMinutes?: number;
  sameZoneAtrMult?: number;
  sameZonePostLossCooldownMinutes?: number;
  /** --- V4.2_PRO_DESK Opt-In Structural Levers (defaults leave V4 untouched) --- */
  htfTideMode?: HtfTideMode;
  blockTrendAgainst4HTide?: boolean;
  exitModel?: V4ExitModel;
  beProtectStopOffsetR?: number;
  portfolioRiskSizingMode?: PortfolioRiskSizingMode;
  enableDrawdownBrake?: boolean;
  maxMissing1mInLast60m?: number;
  maxStopPctOfPrice?: number | null;
  v42BurstMode?: boolean;
  postWinCooldownMinOverride?: number;
  postLossCooldownMinOverride?: number;
  disableRangeBodyGate?: boolean;
  /** --- V4.3_PRECISION Opt-In Accuracy, Timing & Signal-Expansion Levers --- */
  hybridEntryMode?: HybridEntryMode;
  p3MinSweepDepthAtr?: number;
  p3MinRejectionWickRatio?: number;
  maxSweepsPerLevelPerSession?: number | null;
  lockMagnetAfterConsecutiveLosses?: number | null;
  lbmaFixGuard?: LbmaFixGuardMode;
  adrPolicy?: AdrPolicy;
  wideStopLimitRecovery?: WideStopLimitRecoveryMode;
  maxOpenPositions?: 1 | 2;
  gradeARiskMult?: number;
  usdImpulseVeto?: boolean;
  usdImpulseAtrMult?: number;
  /** --- V4.4_SCALP_MASTER Opt-In Precision Gates (defaults leave V4 & C3b untouched) --- */
  /** Hard-reject when opposing unmitigated magnet front-run net R distance < threshold (matching softMagnetWarning) */
  hardOpposingWallDistR?: number | null;
  /** TREND_VALUE_PULLBACK only: max |entry - EMA20| / triggerAtr */
  trendMaxEma20DistAtr?: number | null;
  /** TREND_VALUE_PULLBACK only: minimum sweepDepthAtr (0 = disabled) */
  p1MinSweepDepthAtr?: number;
  /** --- PHASE 1 In-Place Accuracy & Physics Hygiene Opt-In Flags (defaults keep V4 & C3b byte-identical) --- */
  /** Hard-reject point-blank opposing wall using exact cost-adjusted opposingWallDistNetR (alias/strict form) */
  hardOpposingWallDistNetR?: number | null;
  /** Volatility-scaled minimum raw structural stop floor as fraction of entry price (e.g. 0.0014 = 0.14%) */
  minStopPctOfPrice?: number | null;
  /** Pullback LIMIT retracement fraction inside closed trigger bar when triggerBarRangeAtr > 1.20 (e.g. 0.25 or 0.382) */
  wideBarLimitRetracePct?: number | null;
  /** Block P3_RANGE fades when closed 1H is in a strong opposing impulse (EMA20/50 aligned + |slope|>=0.25 + 2 closes outside 6-bar swing) */
  p3RequireNoH1ImpulseConflict?: boolean;
  /** Separately disable P3_RANGE_DR24_LOW reversion longs */
  disableDr24Low?: boolean;
  /** Block P3_RANGE reversions when dealingRangePos is in [0.35, 0.65] mid-range chop */
  blockMidRangeReversion?: boolean;
  /** Session window profile for XAUUSD V4 (undefined/"LEGACY_0630_1730" preserves exact legacy 06:30–17:30Z) */
  sessionProfile?: SessionProfile;
  /** DST-exact US Eastern 08:25–08:45 ET macro guard via Intl.DateTimeFormat */
  usMacro0830Guard?: UsMacro0830GuardMode;
  /** Remove arbitrary ATR > 1.65x -> Cap B demotion up to 2.2x ATR for otherwise A+ setups (sized at 0.75x risk) */
  allowHighAtrExpansion?: boolean;
  /** DST-exact CME rollover flat-out: daily 16:30 ET (before 17:00-18:00 ET break) & Friday 15:30 ET */
  dstRolloverFlatEt?: boolean;
  /** Attribute realized netR and consecutive losses to the trade's entry UTC day key instead of exit day */
  useEntryDayKeyRisk?: boolean;
  /** --- PHASE 2 Opt-In Conditional Volatility Stop Floor, SWING Window & Swap Accrual --- */
  /** Apply minStopPctOfPrice ONLY when rolling realized ATR% >= threshold OR estimated costR > costRThreshold */
  highVolMinStopPctOfPrice?: number | null;
  highVolMinStopCostRThreshold?: number;
  highVolMinStopAtrPctThreshold?: number;
  /** Opt-in UTC session window override for SWING mode (e.g. { startHour: 7, endHour: 17 }) */
  swingSessionWindowUtc?: { startHour: number; endHour: number };
  /** Opt-in explicit overnight swap cost per weekday 17:00 ET rollover as decimal of entry price (e.g. 0.00015 = 0.015%/day, 3x Wed) */
  overnightSwapPctPerDay?: number;
  /** --- PHASE 3 Opt-In Signal-Gate Cost Decoupling & Finalist Risk Controls --- */
  /** Fixed reference CostPreset used ONLY for signal-admission gating (wall veto, target/netRR checks, minStopDist, high-vol costR trigger) so switching to cheaper execution costs never changes admitted setups */
  signalGateReferenceCostPreset?: CostPreset;
  /** Enable causal Month-to-Date soft drawdown ladder (<= -3R: 0.75x, <= -5R: 0.50x, <= -7R: 0.25x) */
  mtdSoftLadder?: boolean;
  /** Risk weight multiplier for HIGH_VOL_A_PLUS setups admitted under allowHighAtrExpansion (default: 0.75) */
  highVolAtrRiskMult?: number;
  /** --- PHASE 5 Opt-In Deterministic Macro News Blackout & Daily Cadence Cap --- */
  /** Block entries around scheduled US high-impact catalysts (±20m NFP/CPI/GDP/PCE, -20m/+60m FOMC, 13:30–17:00 ET MLK early halt) */
  enableMacroNewsBlackout?: boolean;
  /** Override daily trade count cap for V4 / V4.5 profiles (2 | 3 | 4; default 4 on frozen baseline) */
  maxDailyTrades?: number;
  /** --- PHASE 03 Opt-In Trading Intelligence, Market Behaviour & Entry Precision (default OFF) --- */
  /** Shadow records market behaviour without blocking; ROUTING enforces playbook compatibility */
  marketBehaviourMode?: "OFF" | "SHADOW" | "ROUTING";
  /** Shadow records liquidity trap lifecycle; STRICT blocks all playbooks; RANGE_ONLY_STRICT blocks ONLY RANGE_SWEEP_REVERSION */
  liquidityTrapMode?: "OFF" | "SHADOW" | "STRICT" | "RANGE_ONLY_STRICT";
  /** Entry timing mode: LEGACY (unchanged), CONFIRMED_E1 (causal micro confirmation + 1-bar wait), RETEST_E2 (passive limit retest) */
  entryTimingMode?: "LEGACY" | "CONFIRMED_E1" | "RETEST_E2";
  /** Structural invalidation stop placement (beyond confirmed swing / sweep extreme + volatility buffer, TP never shrunk) */
  structuralStopMode?: "LEGACY" | "STRUCTURAL_S1";
  /** Structural repeated-entry control (opportunity ID ledger; pending/vetoed trades never mutate state) */
  reentryControlMode?: "OFF" | "STRUCTURAL";
}

export type MarketBehaviourState =
  | "FRESH_TREND"
  | "HEALTHY_CONTINUATION"
  | "MATURE_EXTENDED"
  | "WEAKENING_TREND"
  | "BALANCED_RANGE"
  | "VOLATILITY_COMPRESSION"
  | "DIRECTIONAL_EXPANSION"
  | "FAILED_BREAKOUT"
  | "TRANSITIONAL_CONFLICT";

export interface MarketBehaviourEvidence {
  swingStructure: "HH_HL" | "LH_LL" | "MIXED" | "FLAT";
  bosDirection: Direction | null;
  chochDirection: Direction | null;
  displacementAtr: number;
  atrNormalizedMove: number;
  bodyToWickRatio: number;
  consecutiveStrengthBars: number;
  barOverlapRatio: number;
  pullbackDepthRatio: number;
  structuralDistAtr: number;
  directionalEfficiency: number;
  impulseToPullbackRatio: number;
}

export interface MarketBehaviourReport {
  state: MarketBehaviourState;
  direction: Direction | null;
  reason: string;
  evidence: MarketBehaviourEvidence;
}

export type LiquidityEventState =
  | "FRESH_LEVEL"
  | "TESTED"
  | "PENETRATED"
  | "RECLAIMED_SWEEP"
  | "FAILED_BREAKOUT"
  | "ACCEPTED_BREAKOUT"
  | "CONSUMED"
  | "WEAK_REJECTION"
  | "STRONG_REJECTION";

export interface LiquidityTrapAssessment {
  levelLabel: string;
  levelPrice: number;
  levelState: LiquidityEventState;
  rejectionQuality: "STRONG_REJECTION" | "WEAK_REJECTION" | "NEUTRAL";
  priorTestsCount: number;
  closesBeyondCount: number;
  penetrationDepthAtr: number;
  reclaimedInside: boolean;
  opposingFreshWallNetR: number | null;
  allowed: boolean;
  reason: string;
}

export type ReentryClassification =
  | "GENUINE_NEW_OPPORTUNITY"
  | "DUPLICATE_SIGNAL"
  | "SAME_FAILED_THESIS"
  | "FRESH_CONTINUATION"
  | "NEW_CONFIRMED_REVERSAL"
  | "NEW_INDEPENDENT_LIQUIDITY_EVENT";

export interface Phase3DecisionExplanation {
  marketBehaviour: MarketBehaviourState;
  marketBehaviourReason: string;
  playbook: PlaybookId;
  liquidityEvent: string;
  liquidityState: LiquidityEventState;
  rejectionQuality: "STRONG_REJECTION" | "WEAK_REJECTION" | "NEUTRAL";
  entryConfirmation: string;
  structuralInvalidation: string;
  targetJustification: string;
  opposingWallDistNetR: number | null;
  executionCostUsd: number;
  netRR: number;
  reentryClassification: ReentryClassification;
  opportunityId?: string;
  outcome: "APPROVED" | "REJECTED";
  reason: string;
}

export interface Phase4SignalExplanation {
  instrument: Instrument;
  direction: Direction;
  playbook: PlaybookId;
  structuralContext: string;
  keyLevelLabel: string;
  keyLevelPrice: number;
  breakoutOrMomentumEvidence: string;
  retestEvidence: string | null;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  netRR: number;
  estimatedCostUsd: number;
  executionMode?: "SPOT" | "PERP" | "CFD_FX";
  fundingModeledBps8h?: number;
  invalidationReason: string | null;
  approvalStatus: "APPROVED" | "REJECTED" | "BLOCKED_PORTFOLIO" | "BLOCKED_DAILY_CAP" | "INVALIDATED" | "EXPIRED";
}

export interface EngineSnapshot {
  instrument: Instrument;
  mode: TradingMode;
  lastPrice: number | null;
  lastCandleTime: number | null;
  bias: MarketBias;
  regime: RegimeStatus;
  magnets: MagnetLevel[];
  pendingSweep: PendingSweep | null;
  psychology?: DeskPsychologyTelemetry;
}

export type ExitReason =
  | "TP"
  | "SL"
  | "BREAKEVEN_STOP"
  | "TP1_BE"
  | "TP1_TP2"
  | "TIME_STOP"
  | "TIME_STOP_WIN"
  | "TIME_STOP_LOSS"
  | "TIME_STOP_BE"
  | "ROLLOVER_FLAT"
  | "WEEKEND_FLAT";

export interface SimulatedTrade {
  dossierId: string;
  instrument: Instrument;
  mode: TradingMode;
  direction: Direction;
  signalTime: number;
  fillTime: number;
  exitTime: number;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  exitPrice: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  exitReason?: ExitReason;
  riskPct: number;
  netR: number;
  pnlUsd: number;
  gappedThroughStop?: boolean;
  crossedDataGap?: boolean;
  tp1Hit?: boolean;
  session: SessionTag;
  entryHourUtc: number;
  magnetSwept: string;
  setupGrade?: SetupGrade;
  setupArchetype?: SetupArchetype;
  playbookId?: PlaybookId;
  executionRegime?: ExecutionRegime;
  fairValueBand?: string;
  fairValueBasis?: "VWAP" | "TWAP_NO_VOLUME";
  dealingRangeBucket?: string;
  psychologyContext?: TradePsychologyContext;
  riskTier?: RiskTier;
  effectiveRiskPct?: number;
  drawdownBrakeActive?: boolean;
}

export interface HourlyBucket {
  hourUtc: number;
  trades: number;
  wins: number;
  winRatePct: number;
  netR: number;
}

export interface SplitMetrics {
  label: string;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  expectancyR: number;
  profitFactor: number;
  maxDrawdownPct: number;
  netReturnPct: number;
  finalEquityUsd: number;
}

export interface BacktestResult {
  instrument: Instrument;
  mode: TradingMode;
  barsProcessed: number;
  durationMs: number;
  dossiersGenerated: number;
  unfilledOrders: number;
  skippedWhileBusy: number;
  limitOrdersPlaced: number;
  limitOrdersFilled: number;
  openAtRangeEnd: boolean;
  overall: SplitMetrics;
  inSample: SplitMetrics;
  outOfSample: SplitMetrics;
  hourlyBreakdown: HourlyBucket[];
  equityCurve: { time: number; equity: number }[];
  recentTrades: SimulatedTrade[];
}

export type CandidateTerminalStatus =
  | "CONFIRMED_SIGNAL"
  | "INVALIDATED_SWEEP_EXTREME"
  | "EXPIRED_NO_DISPLACEMENT"
  | "REJECTED_STOP_TOO_TIGHT"
  | "REJECTED_STOP_TOO_WIDE"
  | "REJECTED_NO_OPPOSING_MAGNET"
  | "REJECTED_NET_RR_TOO_LOW"
  | "REJECTED_BLOCKED_BY_OPPOSING_MAGNET"
  | "CANCELLED_NEWS_BLACKOUT"
  | "BLOCKED_BY_LAYER1_REGIME"
  | "BLOCKED_BY_PSYCHOLOGY_GUARD"
  | "BLOCKED_BY_HTF_TIDE"
  | "BLOCKED_DATA_GAP"
  | "REJECTED_SETUP_QUALITY_GATE"
  | "BLOCKED_LBMA_FIX"
  | "BLOCKED_USD_IMPULSE"
  | "BLOCKED_LEVEL_EXHAUSTED"
  | "BLOCKED_MAGNET_STREAK_LOCK";

export interface CandidateAuditMetrics {
  triggerClose?: number;
  bodyRatio?: number;
  grossRisk?: number;
  minStopDist?: number;
  maxStopDist?: number;
  bestNetRR?: number;
  roundTripCost?: number;
  opposingMagnetCount?: number;
  psychBlockReason?: PsychologyBlockReason;
}

export interface CandidateAuditRecord {
  id: string;
  instrument: Instrument;
  mode: TradingMode;
  direction: Direction;
  armedAt: number;
  resolvedAt: number;
  magnetKind: string;
  magnetPrice: number;
  sweepExtreme: number;
  shiftLevel: number;
  session: SessionTag;
  htfBias: MarketBias;
  atrRatio: number | null;
  slotsElapsed: number;
  status: CandidateTerminalStatus;
  reasonDetail: string;
  playbookId?: PlaybookId;
  metrics?: CandidateAuditMetrics;
  dossierId?: string;
  phase3Decision?: Phase3DecisionExplanation;
  phase4Explanation?: Phase4SignalExplanation;
}

export interface SignalPhysicsAudit {
  dossierId: string;
  simStatus: "WIN" | "LOSS" | "BREAKEVEN" | "OPEN_AT_END" | "UNFILLED" | "SKIPPED_WHILE_BUSY";
  exitReason?: ExitReason;
  fillTime: number | null;
  exitTime: number | null;
  fillPrice: number | null;
  exitPrice: number | null;
  mfeR: number;
  maeR: number;
  barsHeld: number;
  netR: number | null;
  overlapSkipped?: boolean;
  skipReason?: "SKIPPED_WHILE_BUSY";
  adverseGap?: number;
  fillNetRR?: number;
  gappedThroughStop?: boolean;
  crossedDataGap?: boolean;
  crossedOutage?: boolean;
  tp1Price?: number;
  tp1Hit?: boolean;
  tp1HitTime?: number | null;
  standaloneOutcome?: {
    simStatus: "WIN" | "LOSS" | "BREAKEVEN" | "OPEN_AT_END" | "UNFILLED";
    netR: number | null;
    exitReason?: ExitReason;
  };
  note: string;
}

export interface DataQualityAudit {
  evalBars1m: number;
  eligibleMinutes?: number;
  gapEvents: number;
  missingMinutes: number;
  largestGapMinutes: number;
  gapped5m: number;
  gapped15m: number;
  gapped1h: number;
  gapped4h: number;
}

export const MODE_PROFILES: Record<TradingMode, ModeProfile> = {
  SCALP: {
    mode: "SCALP",
    contextPrimary: "4h",
    contextSecondary: "1h",
    setupTf: "15m",
    triggerTf: "5m",
    minNetRR: 1.8,
    maxTargetRR: 4.0,
    riskPct: 0.25,
    entryExpiryMinutes: 15,
  },
  SWING: {
    mode: "SWING",
    contextPrimary: "1d",
    contextSecondary: "4h",
    setupTf: "1h",
    triggerTf: "15m",
    minNetRR: 2.0,
    maxTargetRR: 4.0,
    riskPct: 0.5,
    entryExpiryMinutes: 60,
  },
};

export const DEFAULT_COSTS: Record<Instrument, CostModel> = {
  XAUUSD: {
    spread: 0.30, // $0.30 / oz modeled default; overridden by live Finage bid/ask when available
    commissionPerUnit: 0.07, // $7/lot round-trip / 100 oz
    slippagePerSide: 0.10,
    tickSize: 0.01,
    minStep: 1,
  },
  BTCUSD: {
    spread: 12.0, // Modeled spread in USD; overridden when live quote is available
    commissionPerUnit: 0, // Uses dynamic feePctPerSide below
    slippagePerSide: 0, // Uses dynamic slippagePctPerSide below
    feePctPerSide: 0.0006, // 0.06% taker per side
    makerFeePctPerSide: 0.0002, // 0.02% maker per side for passive LIMIT entries
    slippagePctPerSide: 0.0003, // 0.03% slippage per side
    tickSize: 0.01,
    minStep: 0.0001,
  },
};

export const XAU_COST_PRESETS: Record<CostPreset, CostModel> = {
  RAW_ECN: {
    spread: 0.14,
    commissionPerUnit: 0.07,
    slippagePerSide: 0.02, // round-trip 0.14 + 0.07 + 0.04 = $0.25/oz
    tickSize: 0.01,
    minStep: 1,
  },
  MODERATE_LIVE: {
    spread: 0.23,
    commissionPerUnit: 0.07,
    slippagePerSide: 0.05, // round-trip 0.23 + 0.07 + 0.10 = $0.40/oz
    tickSize: 0.01,
    minStep: 1,
  },
  FINAGE_STRESS: {
    ...DEFAULT_COSTS.XAUUSD, // round-trip 0.30 + 0.07 + 0.20 = $0.57/oz
  },
};

export function resolveCostModelForPreset(
  instrument: Instrument,
  preset: CostPreset = "FINAGE_STRESS",
  override?: Partial<CostModel>
): CostModel {
  let base: CostModel;
  if (instrument === "XAUUSD") {
    base = { ...XAU_COST_PRESETS[preset] };
  } else {
    const mult = preset === "RAW_ECN" ? 0.5 : preset === "MODERATE_LIVE" ? 0.75 : 1.0;
    const btcBase = DEFAULT_COSTS.BTCUSD;
    base = {
      ...btcBase,
      spread: btcBase.spread * mult,
      feePctPerSide: btcBase.feePctPerSide !== undefined ? btcBase.feePctPerSide * mult : undefined,
      makerFeePctPerSide:
        btcBase.makerFeePctPerSide !== undefined ? btcBase.makerFeePctPerSide * mult : undefined,
      slippagePctPerSide:
        btcBase.slippagePctPerSide !== undefined ? btcBase.slippagePctPerSide * mult : undefined,
    };
  }
  return override ? { ...base, ...override } : base;
}
