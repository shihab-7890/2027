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
export type TradeOutcome = "OPEN" | "WIN" | "LOSS" | "BREAKEVEN" | "EXPIRED" | "SKIPPED";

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
  decisionNote?: string;
  decidedAt?: number;
  outcome: TradeOutcome;
  realizedR?: number;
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

export interface EngineSnapshot {
  instrument: Instrument;
  mode: TradingMode;
  lastPrice: number | null;
  lastCandleTime: number | null;
  bias: MarketBias;
  regime: RegimeStatus;
  magnets: MagnetLevel[];
  pendingSweep: PendingSweep | null;
}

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
  outcome: "WIN" | "LOSS";
  riskPct: number;
  netR: number;
  pnlUsd: number;
  gappedThroughStop?: boolean;
  session: SessionTag;
  entryHourUtc: number;
  magnetSwept: string;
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
  | "CANCELLED_NEWS_BLACKOUT"
  | "BLOCKED_BY_LAYER1_REGIME";

export interface CandidateAuditMetrics {
  triggerClose?: number;
  bodyRatio?: number;
  grossRisk?: number;
  minStopDist?: number;
  maxStopDist?: number;
  bestNetRR?: number;
  roundTripCost?: number;
  opposingMagnetCount?: number;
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
  metrics?: CandidateAuditMetrics;
  dossierId?: string;
}

export interface SignalPhysicsAudit {
  dossierId: string;
  simStatus: "WIN" | "LOSS" | "OPEN_AT_END" | "UNFILLED" | "SKIPPED_WHILE_BUSY";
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
    slippagePctPerSide: 0.0003, // 0.03% slippage per side
    tickSize: 0.01,
    minStep: 0.0001,
  },
};
