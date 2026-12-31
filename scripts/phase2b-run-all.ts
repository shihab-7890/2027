import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { resolveEffectiveDeskConfig } from "../src/core/config-resolver";
import { runDonchian20Breakout1h } from "../src/core/phase3-stats";
import { MtdDrawdownLadder, isDossierAdmittedByPolicy } from "../src/core/portfolio-risk";
import {
  OPT_IN_PHASE1_PROFILES,
  OPT_IN_PHASE3_PROFILES,
  PRODUCTION_PROFILES,
} from "../src/core/production-profiles";
import { analyzeMergedCandlesStartToEnd } from "../src/core/range-analyzer";
import { isXauMarketClosedUtc } from "../src/core/regime-gate";
import { computeMaxDrawdownR, computeWilson95 } from "../src/core/sim-helpers";
import {
  resolveCostModelForPreset,
  type AutoApprovePolicy,
  type Candle,
  type CostPreset,
  type Instrument,
  type SignalPhysicsAudit,
  type StrategyExperimentConfig,
  type TradeDossier,
} from "../src/core/types";

const DB_PATH = path.join(process.cwd(), "data", "phase02b-candles.sqlite");
const BEFORE_JSON = "/tmp/phase02b-before-out.json";
const WARMUP_DAYS = 24;
const RISK_PCT_PER_TRADE = 0.25; // 0.25% equity risk per R (MODE_PROFILES.SCALP.riskPct)

interface MonthWin {
  id: string;
  year: number;
  startIso: string;
  endIso: string;
  startMs: number;
  endMs: number;
}

function lastDay(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function buildMonths(year: number, mStart: number, mEnd: number, capLastDay?: string): MonthWin[] {
  const out: MonthWin[] = [];
  for (let m = mStart; m <= mEnd; m++) {
    const mm = String(m).padStart(2, "0");
    const startIso = `${year}-${mm}-01`;
    const endIso =
      capLastDay && m === mEnd ? capLastDay : `${year}-${mm}-${String(lastDay(year, m)).padStart(2, "0")}`;
    out.push({
      id: `${year}-${mm}`,
      year,
      startIso,
      endIso,
      startMs: Date.parse(`${startIso}T00:00:00Z`),
      endMs: Date.parse(`${endIso}T23:59:59.999Z`),
    });
  }
  return out;
}

function csvEsc(v: unknown): string {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function writeCsv(filePath: string, headers: string[], rows: unknown[][]): void {
  const lines = [headers.join(",")];
  for (const r of rows) lines.push(r.map(csvEsc).join(","));
  fs.writeFileSync(filePath, lines.join("\n") + "\n", "utf8");
}

function round(n: number, d = 2): number {
  const f = Math.pow(10, d);
  return Math.round(n * f) / f;
}

interface RichTrade {
  key: string;
  instrument: Instrument;
  strategyId: string;
  costPreset: CostPreset;
  year: number;
  monthId: string;
  dossierId: string;
  direction: "LONG" | "SHORT";
  playbookId: string;
  session: string;
  executionRegime: string;
  setupGrade: string;
  convictionScore: number | null;
  deskRecommendation: string;
  riskTier: string;
  atrRatio: number;
  emaDistApprox: string;
  magnetSwept: string;
  magnetPrice: number;
  opposingWallDistNetR: number | null;
  signalTime: number;
  fillTime: number;
  exitTime: number;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  exitPrice: number;
  stopDistUsd: number;
  execCostUsd: number;
  plannedRiskUsd: number;
  costR: number;
  grossR: number;
  netR: number;
  rawWeight: number;
  weight: number;
  weightedNetR: number;
  outcome: "WIN" | "LOSS" | "BREAKEVEN";
  exitReason: string;
  maeR: number;
  mfeR: number;
  barsHeld: number;
  holdMinutes: number;
  entryType: string;
  fillNetRR: number | null;
  gappedThroughStop: boolean;
  crossedDataGap: boolean;
  crossedOutage: boolean;
  // Post-stop diagnostics (strictly post-hoc for losing trades!)
  hitTpAfterSl: boolean | null;
  postStop5mR: number | null;
  postStop15mR: number | null;
  postStop30mR: number | null;
  postStop60mR: number | null;
  maxPostStopRecoveryR: number | null;
  maxContinuedAdverseR: number | null;
  sufficientFutureData: boolean | null;
}

interface RejectedRow {
  instrument: Instrument;
  strategyId: string;
  costPreset: CostPreset;
  monthId: string;
  dossierId: string;
  signalTimeUtc: string;
  direction: string;
  playbookId: string;
  session: string;
  setupGrade: string;
  convictionScore: number | null;
  deskRecommendation: string;
  rejectionCategory: string;
  rejectionReason: string;
  opposingWallDistNetR: number | null;
  counterfactualStatus: string;
  counterfactualNetR: number | null;
  counterfactualExitReason: string;
}

interface PipelineAgg {
  detectedCandidates: number;
  emittedSignals: number;
  approvedSignals: number;
  pendingReviewSignals: number;
  autoVetoedSignals: number;
  burstSuppressedSignals: number;
  overlapSkippedSignals: number;
  unfilledSignals: number;
  filledTrades: number;
  closedTrades: number;
}

interface RunResult {
  instrument: Instrument;
  strategyId: string;
  costPreset: CostPreset;
  evalLabel: string;
  configFingerprint: string;
  trades: RichTrade[];
  rejected: RejectedRow[];
  allSignals: Array<{
    key: string;
    monthId: string;
    dossierId: string;
    direction: "LONG" | "SHORT";
    signalTime: number;
    setupGrade: string;
    convictionScore: number | null;
    deskRecommendation: string;
    riskTier: string;
    playbookId: string;
    session: string;
    admitted: boolean;
    simStatus: string;
    overlapSkipped: boolean;
    netR: number | null;
    exitReason: string;
    crossedOutage: boolean;
  }>;
  pipeline: PipelineAgg;
  eligibleDaysByMonth: Map<string, string[]>;
  slFirstIntrabarHits: number;
}

function listEligibleDays(instrument: Instrument, startIso: string, endIso: string): string[] {
  const days: string[] = [];
  const s = Date.parse(`${startIso}T00:00:00Z`);
  const e = Date.parse(`${endIso}T00:00:00Z`);
  for (let ms = s; ms <= e; ms += 86_400_000) {
    const iso = new Date(ms).toISOString().slice(0, 10);
    if (instrument === "BTCUSD") {
      days.push(iso);
    } else {
      const dow = new Date(ms).getUTCDay();
      if (dow !== 6) days.push(iso); // Mon-Fri + Sun evening open for XAUUSD
    }
  }
  return days;
}

function computePostStopDiagnostics(
  instrument: Instrument,
  trade: {
    direction: "LONG" | "SHORT";
    exitTime: number;
    exitPrice: number;
    entryPrice: number;
    stopLoss: number;
    takeProfit: number;
    plannedRiskUsd: number;
  },
  stmtFutureBars: Database.Statement
): {
  hitTpAfterSl: boolean;
  postStop5mR: number | null;
  postStop15mR: number | null;
  postStop30mR: number | null;
  postStop60mR: number | null;
  maxPostStopRecoveryR: number;
  maxContinuedAdverseR: number;
  sufficientFutureData: boolean;
} {
  // Look forward 60 minutes (and up to 4 hours for hitTpAfterSl check)
  const bars = stmtFutureBars.all(
    instrument,
    trade.exitTime + 60_000,
    trade.exitTime + 240 * 60_000
  ) as Candle[];
  const dirMult = trade.direction === "LONG" ? 1 : -1;
  const risk = trade.plannedRiskUsd > 0 ? trade.plannedRiskUsd : Math.max(0.01, Math.abs(trade.entryPrice - trade.stopLoss));

  let hitTpAfterSl = false;
  let maxFav = 0;
  let maxAdv = 0;
  let p5: number | null = null;
  let p15: number | null = null;
  let p30: number | null = null;
  let p60: number | null = null;
  let seen60m = false;

  for (const b of bars) {
    const elapsedMin = Math.round((b.time - trade.exitTime) / 60_000);
    if (elapsedMin >= 60) seen60m = true;
    const hitTp = trade.direction === "LONG" ? b.high >= trade.takeProfit : b.low <= trade.takeProfit;
    if (hitTp) hitTpAfterSl = true;

    if (elapsedMin <= 60) {
      const favMove = trade.direction === "LONG" ? b.high - trade.exitPrice : trade.exitPrice - b.low;
      const advMove = trade.direction === "LONG" ? trade.exitPrice - b.low : b.high - trade.exitPrice;
      if (favMove / risk > maxFav) maxFav = favMove / risk;
      if (advMove / risk > maxAdv) maxAdv = advMove / risk;
    }

    const closeMoveR = ((b.close - trade.exitPrice) * dirMult) / risk;
    if (p5 === null && elapsedMin >= 5) p5 = round(closeMoveR, 3);
    if (p15 === null && elapsedMin >= 15) p15 = round(closeMoveR, 3);
    if (p30 === null && elapsedMin >= 30) p30 = round(closeMoveR, 3);
    if (p60 === null && elapsedMin >= 60) p60 = round(closeMoveR, 3);
  }

  return {
    hitTpAfterSl,
    postStop5mR: p5,
    postStop15mR: p15,
    postStop30mR: p30,
    postStop60mR: p60,
    maxPostStopRecoveryR: round(maxFav, 3),
    maxContinuedAdverseR: round(maxAdv, 3),
    sufficientFutureData: seen60m,
  };
}

function applyMtdLadder(trades: RichTrade[]): void {
  trades.sort((a, b) => a.fillTime - b.fillTime || a.signalTime - b.signalTime);
  const ladder = new MtdDrawdownLadder();
  const pendingCloses: { exitTime: number; weightedR: number }[] = [];
  for (const t of trades) {
    pendingCloses.sort((a, b) => a.exitTime - b.exitTime);
    while (pendingCloses.length > 0 && pendingCloses[0].exitTime <= t.fillTime) {
      const c = pendingCloses.shift()!;
      ladder.recordClosedTrade(c.exitTime, c.weightedR);
    }
    const { mult } = ladder.getRiskMultiplier(t.fillTime);
    t.weight = round(t.rawWeight * mult, 4);
    t.weightedNetR = round(t.netR * t.weight, 4);
    pendingCloses.push({ exitTime: t.exitTime, weightedR: t.weightedNetR });
  }
}

function runSuite(params: {
  db: Database.Database;
  stmtBars: Database.Statement;
  stmtFutureBars: Database.Statement;
  instrument: Instrument;
  strategyId: string;
  evalLabel: string;
  months: MonthWin[];
  costPreset: CostPreset;
  overrides: StrategyExperimentConfig;
  policy?: AutoApprovePolicy;
  useHighVolWeight?: boolean;
  useMtdLadder?: boolean;
  continuous?: boolean;
  computePostStop?: boolean;
  collectRejected?: boolean;
}): RunResult {
  const resolved = resolveEffectiveDeskConfig({
    instrument: params.instrument,
    mode: "SCALP",
    scalpVariant:
      params.strategyId === "V4_5_COMPOUNDER" ||
      params.strategyId === "V4_5_ALL_WEATHER" ||
      params.strategyId === "V4_5_PHASE1_A_PLUS_ONLY" ||
      params.strategyId === "V4_MULTI_PLAYBOOK_5M"
        ? (params.strategyId as "V4_5_COMPOUNDER")
        : undefined,
    costPreset: params.costPreset,
    autoApprovePolicy: params.policy ?? params.overrides.autoApprovePolicy,
    enableMacroNewsBlackout: false,
    maxDailyTrades: params.overrides.maxDailyTrades ?? 4,
    extraOverrides: params.overrides,
  });
  const configFingerprint = resolved.ok ? resolved.config.effectiveConfigFingerprint : "cfg-err";
  const costModel = resolveCostModelForPreset(params.instrument, params.costPreset);

  const trades: RichTrade[] = [];
  const rejected: RejectedRow[] = [];
  const allSignals: RunResult["allSignals"] = [];
  const eligibleDaysByMonth = new Map<string, string[]>();
  const pipeline: PipelineAgg = {
    detectedCandidates: 0,
    emittedSignals: 0,
    approvedSignals: 0,
    pendingReviewSignals: 0,
    autoVetoedSignals: 0,
    burstSuppressedSignals: 0,
    overlapSkippedSignals: 0,
    unfilledSignals: 0,
    filledTrades: 0,
    closedTrades: 0,
  };
  let slFirstIntrabarHits = 0;

  for (const m of params.months) {
    eligibleDaysByMonth.set(m.id, listEligibleDays(params.instrument, m.startIso, m.endIso));
  }

  const windows: Array<{ label: string; year: number; startMs: number; endMs: number }> = params.continuous
    ? [
        {
          label: params.months[0].id,
          year: params.months[0].year,
          startMs: params.months[0].startMs,
          endMs: params.months[params.months.length - 1].endMs,
        },
      ]
    : params.months.map((m) => ({ label: m.id, year: m.year, startMs: m.startMs, endMs: m.endMs }));

  for (const w of windows) {
    const warmupStartMs = w.startMs - WARMUP_DAYS * 86_400_000;
    const candles = params.stmtBars.all(params.instrument, warmupStartMs, w.endMs) as Candle[];
    const res = analyzeMergedCandlesStartToEnd({
      instrument: params.instrument,
      mode: "SCALP",
      candles1m: candles,
      analysisStartMs: w.startMs,
      analysisEndMs: w.endMs,
      costModel,
      autoApprovePolicy: params.policy,
      strategyOverrides: {
        ...params.overrides,
        costPreset: params.costPreset,
      },
    });

    if (res.analysisStats.pipelineCounts) {
      const pc = res.analysisStats.pipelineCounts;
      pipeline.detectedCandidates += pc.detectedCandidates;
      pipeline.emittedSignals += pc.emittedSignals;
      pipeline.approvedSignals += pc.approvedSignals;
      pipeline.pendingReviewSignals += pc.pendingReviewSignals;
      pipeline.autoVetoedSignals += pc.autoVetoedSignals;
      pipeline.burstSuppressedSignals += pc.burstSuppressedSignals;
      pipeline.overlapSkippedSignals += pc.overlapSkippedSignals;
      pipeline.unfilledSignals += pc.unfilledSignals;
      pipeline.filledTrades += pc.filledTrades;
      pipeline.closedTrades += pc.closedTrades;
    }

    const physById = new Map<string, SignalPhysicsAudit>(res.signalPhysics.map((p) => [p.dossierId, p]));

    for (const d of res.signals as TradeDossier[]) {
      const sigMonth = new Date(d.triggerCandleTime).toISOString().slice(0, 7);
      const sigYear = Number(sigMonth.slice(0, 4));
      const monthId = params.continuous ? sigMonth : w.label;
      const p = physById.get(d.id);
      const admitted = params.policy ? isDossierAdmittedByPolicy(d, params.policy) : true;
      const isExecuted =
        admitted &&
        Boolean(p) &&
        !p!.overlapSkipped &&
        (p!.simStatus === "WIN" || p!.simStatus === "LOSS" || p!.simStatus === "BREAKEVEN") &&
        p!.netR !== null &&
        p!.fillTime !== null &&
        p!.exitTime !== null;

      if (p?.note?.includes("SL+TP same bar") || p?.note?.includes("SL-first")) {
        slFirstIntrabarHits++;
      }

      allSignals.push({
        key: `${d.direction}|${d.triggerCandleTime}`,
        monthId,
        dossierId: d.id,
        direction: d.direction,
        signalTime: d.triggerCandleTime,
        setupGrade: d.setupGrade ?? "",
        convictionScore: d.convictionScore ?? null,
        deskRecommendation: d.deskRecommendation ?? "",
        riskTier: d.riskTier ?? "",
        playbookId: d.playbookId ?? "",
        session: d.session,
        admitted,
        simStatus: p?.simStatus ?? "MISSING",
        overlapSkipped: Boolean(p?.overlapSkipped),
        netR: p?.netR ?? null,
        exitReason: p?.exitReason ?? "",
        crossedOutage: Boolean(p?.crossedOutage),
      });

      if (!isExecuted) {
        if (params.collectRejected) {
          let category = "OTHER";
          let reason = p?.note ?? d.decisionNote ?? "";
          if (!admitted) {
            if (d.deskRecommendation === "AUTO_VETO") category = "AUTO_VETO";
            else category = "PENDING_NOT_AUTO_ADMITTED";
            reason = (d.gradeReasons ?? []).join("; ") || d.deskRecommendation || "POLICY_FILTER";
          } else if (p?.overlapSkipped) {
            category = "OVERLAP_SKIPPED";
          } else if (p?.simStatus === "UNFILLED") {
            category = "UNFILLED_LIMIT";
          } else if (p?.simStatus === "OPEN_AT_END") {
            category = "OPEN_AT_END";
          }
          rejected.push({
            instrument: params.instrument,
            strategyId: params.strategyId,
            costPreset: params.costPreset,
            monthId,
            dossierId: d.id,
            signalTimeUtc: new Date(d.triggerCandleTime).toISOString(),
            direction: d.direction,
            playbookId: d.playbookId ?? "",
            session: d.session,
            setupGrade: d.setupGrade ?? "",
            convictionScore: d.convictionScore ?? null,
            deskRecommendation: d.deskRecommendation ?? "",
            rejectionCategory: category,
            rejectionReason: reason.slice(0, 220),
            opposingWallDistNetR: d.opposingWallDistNetR ?? null,
            counterfactualStatus: p?.standaloneOutcome?.simStatus ?? p?.simStatus ?? "",
            counterfactualNetR: p?.standaloneOutcome?.netR ?? null,
            counterfactualExitReason: p?.standaloneOutcome?.exitReason ?? "",
          });
        }
        continue;
      }

      const ph = p!;
      const fillPx = ph.fillPrice ?? d.intendedEntry;
      const exitPx = ph.exitPrice ?? fillPx;
      const stopDistUsd = Math.abs(fillPx - d.stopLoss);
      const execCostUsd = d.estimatedRoundTripCost;
      const plannedRiskUsd = stopDistUsd + execCostUsd;
      const costR = plannedRiskUsd > 0 ? execCostUsd / plannedRiskUsd : 0;
      const grossMoveUsd = d.direction === "LONG" ? exitPx - fillPx : fillPx - exitPx;
      const grossR = plannedRiskUsd > 0 ? grossMoveUsd / plannedRiskUsd : ph.netR ?? 0;
      const netR = ph.netR!;
      const outcome: "WIN" | "LOSS" | "BREAKEVEN" =
        netR > 0.03 ? "WIN" : netR < -0.03 ? "LOSS" : "BREAKEVEN";
      const isHighVol = d.riskTier === "HIGH_VOL_A_PLUS" || (d.atrRatio ?? 1) > 1.65;
      const rawWeight = params.useHighVolWeight && isHighVol ? 0.75 : 1.0;

      const postStop =
        params.computePostStop && outcome === "LOSS"
          ? computePostStopDiagnostics(
              params.instrument,
              {
                direction: d.direction,
                exitTime: ph.exitTime!,
                exitPrice: exitPx,
                entryPrice: fillPx,
                stopLoss: d.stopLoss,
                takeProfit: d.takeProfit,
                plannedRiskUsd,
              },
              params.stmtFutureBars
            )
          : null;

      trades.push({
        key: `${d.direction}|${d.triggerCandleTime}`,
        instrument: params.instrument,
        strategyId: params.strategyId,
        costPreset: params.costPreset,
        year: params.continuous ? sigYear : w.year,
        monthId,
        dossierId: d.id,
        direction: d.direction,
        playbookId: d.playbookId ?? "",
        session: d.session,
        executionRegime: d.executionRegime ?? "",
        setupGrade: d.setupGrade ?? "",
        convictionScore: d.convictionScore ?? null,
        deskRecommendation: d.deskRecommendation ?? "",
        riskTier: d.riskTier ?? "",
        atrRatio: round(d.atrRatio ?? 1, 3),
        emaDistApprox: d.fairValueSigma !== undefined ? `fvSigma=${round(d.fairValueSigma, 2)}` : "",
        magnetSwept: d.magnetSwept ?? "",
        magnetPrice: d.magnetPrice ?? 0,
        opposingWallDistNetR:
          d.opposingWallDistNetR !== undefined && d.opposingWallDistNetR !== null
            ? round(d.opposingWallDistNetR, 3)
            : null,
        signalTime: d.triggerCandleTime,
        fillTime: ph.fillTime!,
        exitTime: ph.exitTime!,
        entryPrice: round(fillPx, 2),
        stopLoss: round(d.stopLoss, 2),
        takeProfit: round(d.takeProfit, 2),
        exitPrice: round(exitPx, 2),
        stopDistUsd: round(stopDistUsd, 2),
        execCostUsd: round(execCostUsd, 4),
        plannedRiskUsd: round(plannedRiskUsd, 4),
        costR: round(costR, 4),
        grossR: round(grossR, 4),
        netR: round(netR, 4),
        rawWeight,
        weight: rawWeight,
        weightedNetR: round(netR * rawWeight, 4),
        outcome,
        exitReason: ph.exitReason ?? "",
        maeR: round(ph.maeR, 3),
        mfeR: round(ph.mfeR, 3),
        barsHeld: ph.barsHeld,
        holdMinutes: Math.max(0, Math.round((ph.exitTime! - ph.fillTime!) / 60_000)),
        entryType: d.entryType ?? "MARKET",
        fillNetRR: ph.fillNetRR !== undefined ? round(ph.fillNetRR, 3) : null,
        gappedThroughStop: Boolean(ph.gappedThroughStop),
        crossedDataGap: Boolean(ph.crossedDataGap),
        crossedOutage: Boolean(ph.crossedOutage),
        hitTpAfterSl: postStop ? postStop.hitTpAfterSl : null,
        postStop5mR: postStop ? postStop.postStop5mR : null,
        postStop15mR: postStop ? postStop.postStop15mR : null,
        postStop30mR: postStop ? postStop.postStop30mR : null,
        postStop60mR: postStop ? postStop.postStop60mR : null,
        maxPostStopRecoveryR: postStop ? postStop.maxPostStopRecoveryR : null,
        maxContinuedAdverseR: postStop ? postStop.maxContinuedAdverseR : null,
        sufficientFutureData: postStop ? postStop.sufficientFutureData : null,
      });
    }
  }

  if (params.useMtdLadder) {
    applyMtdLadder(trades);
  } else {
    trades.sort((a, b) => a.fillTime - b.fillTime || a.signalTime - b.signalTime);
  }

  return {
    instrument: params.instrument,
    strategyId: params.strategyId,
    costPreset: params.costPreset,
    evalLabel: params.evalLabel,
    configFingerprint,
    trades,
    rejected,
    allSignals,
    pipeline,
    eligibleDaysByMonth,
    slFirstIntrabarHits,
  };
}

function summarizeTrades(trades: readonly RichTrade[], weighted: boolean) {
  let wins = 0;
  let losses = 0;
  let be = 0;
  let grossSumR = 0;
  let netSumR = 0;
  let winSum = 0;
  let lossSum = 0;
  let costRSum = 0;
  let costUsdSum = 0;
  let holdSum = 0;
  let maxConsecLoss = 0;
  let curLoss = 0;
  let gappedStops = 0;
  let limitFills = 0;
  const rSeries: number[] = [];
  const winRs: number[] = [];
  const lossRs: number[] = [];

  for (const t of trades) {
    const r = weighted ? t.weightedNetR : t.netR;
    rSeries.push(r);
    grossSumR += t.grossR;
    netSumR += r;
    costRSum += t.costR;
    costUsdSum += t.execCostUsd;
    holdSum += t.holdMinutes;
    if (t.gappedThroughStop) gappedStops++;
    if (t.entryType === "LIMIT") limitFills++;

    if (r >= 0) winSum += r;
    else lossSum += Math.abs(r);

    if (t.outcome === "WIN") {
      wins++;
      winRs.push(r);
      curLoss = 0;
    } else if (t.outcome === "LOSS") {
      losses++;
      lossRs.push(r);
      curLoss++;
      if (curLoss > maxConsecLoss) maxConsecLoss = curLoss;
    } else {
      be++;
      curLoss = 0;
    }
  }

  const n = trades.length;
  const wilson = computeWilson95(wins, n);
  const pf = lossSum > 0 ? winSum / lossSum : winSum > 0 ? 99.99 : 0;
  const maxDdR = computeMaxDrawdownR(rSeries);
  // Compounded equity DD % at RISK_PCT_PER_TRADE
  let eq = 100;
  let peak = 100;
  let maxEqDdPct = 0;
  for (const r of rSeries) {
    eq *= 1 + (r * RISK_PCT_PER_TRADE) / 100;
    if (eq > peak) peak = eq;
    const dd = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
    if (dd > maxEqDdPct) maxEqDdPct = dd;
  }

  const avgWin = winRs.length > 0 ? winRs.reduce((a, b) => a + b, 0) / winRs.length : 0;
  const avgLoss = lossRs.length > 0 ? Math.abs(lossRs.reduce((a, b) => a + b, 0) / lossRs.length) : 0;

  return {
    n,
    wins,
    losses,
    be,
    wrPct: n > 0 ? round((wins / n) * 100, 1) : 0,
    wilsonLow: wilson.lowPct,
    wilsonHigh: wilson.highPct,
    grossR: round(grossSumR, 2),
    netR: round(netSumR, 2),
    expR: n > 0 ? round(netSumR / n, 3) : 0,
    pf: round(pf, 2),
    maxDdR: round(maxDdR, 2),
    maxEqDdPct: round(maxEqDdPct, 2),
    maxConsecLoss,
    avgWinR: round(avgWin, 3),
    avgLossR: round(avgLoss, 3),
    avgRealizedRR: avgLoss > 0 ? round(avgWin / avgLoss, 2) : 0,
    avgHoldMin: n > 0 ? round(holdSum / n, 1) : 0,
    avgCostR: n > 0 ? round(costRSum / n, 4) : 0,
    totalCostUsd: round(costUsdSum, 2),
    gappedStops,
    limitFills,
  };
}

function tradeSeriesHash(trades: readonly RichTrade[]): string {
  const h = crypto.createHash("sha256");
  for (const t of trades) {
    h.update(`${t.dossierId}|${t.fillTime}|${t.exitTime}|${t.netR}|${t.weightedNetR}\n`);
  }
  return h.digest("hex").slice(0, 16);
}

const CKPT_DIR = "/tmp/p2b-ckpt";

function runSuiteCached(
  ckptKey: string,
  params: Parameters<typeof runSuite>[0]
): RunResult {
  fs.mkdirSync(CKPT_DIR, { recursive: true });
  const fp = path.join(CKPT_DIR, `${ckptKey}.json`);
  if (fs.existsSync(fp)) {
    const raw = JSON.parse(fs.readFileSync(fp, "utf8")) as Omit<RunResult, "eligibleDaysByMonth"> & {
      eligibleDaysByMonth: [string, string[]][];
    };
    console.log(`  [CACHE] ${ckptKey}: ${raw.trades.length}t`);
    return {
      ...raw,
      eligibleDaysByMonth: new Map(raw.eligibleDaysByMonth),
    };
  }
  const t0 = Date.now();
  const res = runSuite(params);
  console.log(`  [RUN]   ${ckptKey}: ${res.trades.length}t (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  fs.writeFileSync(
    fp,
    JSON.stringify({
      ...res,
      eligibleDaysByMonth: Array.from(res.eligibleDaysByMonth.entries()),
    }),
    "utf8"
  );
  return res;
}

function main(): void {
  const part = process.argv.find((a) => a.startsWith("--part="))?.split("=")[1] ?? "all";
  const tStart = Date.now();
  const db = new Database(DB_PATH, { readonly: true });
  const stmtBars = db.prepare(
    `SELECT time, open, high, low, close, volume
     FROM candles_cache
     WHERE instrument = ? AND time >= ? AND time <= ?
     ORDER BY time ASC`
  );
  const stmtFutureBars = db.prepare(
    `SELECT time, open, high, low, close, volume
     FROM candles_cache
     WHERE instrument = ? AND time >= ? AND time <= ?
     ORDER BY time ASC`
  );

  const months2026P1 = buildMonths(2026, 1, 12, "2026-12-26");
  const months2026Full = buildMonths(2026, 1, 12, "2026-12-29");
  const months2026Dev8 = [...buildMonths(2026, 1, 4), ...buildMonths(2026, 9, 12, "2026-12-26")];
  const months2025H1 = buildMonths(2025, 1, 6);
  const months2024 = buildMonths(2024, 1, 12);

  const compOverrides = OPT_IN_PHASE3_PROFILES.V4_5_COMPOUNDER.overrides;
  const awOverrides = OPT_IN_PHASE3_PROFILES.V4_5_ALL_WEATHER.overrides;
  const v4LegacyOverrides = PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides;
  const aPlusOverrides = OPT_IN_PHASE1_PROFILES.V4_5_PHASE1_A_PLUS_ONLY.overrides;
  const btcOverrides = PRODUCTION_PROFILES["BTCUSD:SCALP"].overrides;

  if (part === "1") {
    console.log("=== PART 1: XAUUSD 2026 V4_5_COMPOUNDER (RAW/MOD/STRESS) ===");
    runSuiteCached("xau26Raw", {
      db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_COMPOUNDER",
      evalLabel: "XAU_2026_P1_WINDOW", months: months2026P1, costPreset: "RAW_ECN",
      overrides: compOverrides, policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
      useHighVolWeight: true, useMtdLadder: true, computePostStop: true, collectRejected: true,
    });
    runSuiteCached("xau26Mod", {
      db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_COMPOUNDER",
      evalLabel: "XAU_2026_P1_WINDOW", months: months2026P1, costPreset: "MODERATE_LIVE",
      overrides: compOverrides, policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
      useHighVolWeight: true, useMtdLadder: true,
    });
    runSuiteCached("xau26Str", {
      db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_COMPOUNDER",
      evalLabel: "XAU_2026_P1_WINDOW", months: months2026P1, costPreset: "FINAGE_STRESS",
      overrides: compOverrides, policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
      useHighVolWeight: true, useMtdLadder: true,
    });
    db.close();
    console.log(`Part 1 done in ${((Date.now() - tStart) / 1000).toFixed(1)}s`);
    return;
  }

  if (part === "2") {
    console.log("=== PART 2: XAUUSD 2026 FULL-TO-1229, CONTINUOUS & DETERMINISM ===");
    runSuiteCached("xau26To29", {
      db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_COMPOUNDER",
      evalLabel: "XAU_2026_TO_1229", months: months2026Full, costPreset: "RAW_ECN",
      overrides: compOverrides, policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
      useHighVolWeight: true, useMtdLadder: true,
    });
    runSuiteCached("xau26Cont", {
      db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_COMPOUNDER",
      evalLabel: "XAU_2026_CONTINUOUS", months: months2026P1, costPreset: "RAW_ECN",
      overrides: compOverrides, policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
      useHighVolWeight: true, useMtdLadder: true, continuous: true,
    });
    runSuiteCached("xau26DetCheck", {
      db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_COMPOUNDER",
      evalLabel: "XAU_2026_DET_REPEAT", months: months2026P1, costPreset: "RAW_ECN",
      overrides: compOverrides, policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
      useHighVolWeight: true, useMtdLadder: true,
    });
    db.close();
    console.log(`Part 2 done in ${((Date.now() - tStart) / 1000).toFixed(1)}s`);
    return;
  }

  if (part === "3") {
    console.log("=== PART 3: COMPARISON PROFILES (V4_LEGACY, ALL_WEATHER, DEV_8M A+) ===");
    runSuiteCached("v4Leg26", {
      db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_MULTI_PLAYBOOK_5M",
      evalLabel: "XAU_2026_P1_WINDOW", months: months2026P1, costPreset: "RAW_ECN",
      overrides: v4LegacyOverrides, policy: "AUTO_A_PLUS_A",
    });
    runSuiteCached("aw26", {
      db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_ALL_WEATHER",
      evalLabel: "XAU_2026_P1_WINDOW", months: months2026P1, costPreset: "RAW_ECN",
      overrides: awOverrides, policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
      useHighVolWeight: true, useMtdLadder: true,
    });
    runSuiteCached("dev8Raw", {
      db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_PHASE1_A_PLUS_ONLY",
      evalLabel: "XAU_2026_DEV8M", months: months2026Dev8, costPreset: "RAW_ECN",
      overrides: aPlusOverrides, policy: "AUTO_A_PLUS_ONLY",
    });
    runSuiteCached("dev8Mod", {
      db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_PHASE1_A_PLUS_ONLY",
      evalLabel: "XAU_2026_DEV8M", months: months2026Dev8, costPreset: "MODERATE_LIVE",
      overrides: aPlusOverrides, policy: "AUTO_A_PLUS_ONLY",
    });
    runSuiteCached("dev8Str", {
      db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_PHASE1_A_PLUS_ONLY",
      evalLabel: "XAU_2026_DEV8M", months: months2026Dev8, costPreset: "FINAGE_STRESS",
      overrides: aPlusOverrides, policy: "AUTO_A_PLUS_ONLY",
    });
    db.close();
    console.log(`Part 3 done in ${((Date.now() - tStart) / 1000).toFixed(1)}s`);
    return;
  }

  if (part === "4") {
    console.log("=== PART 4: XAUUSD 2025 H1 & 2024 OOS REPLAYS ===");
    runSuiteCached("xau25Raw", {
      db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_COMPOUNDER",
      evalLabel: "XAU_2025_H1", months: months2025H1, costPreset: "RAW_ECN",
      overrides: compOverrides, policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
      useHighVolWeight: true, useMtdLadder: true, computePostStop: true,
    });
    runSuiteCached("xau25Str", {
      db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_COMPOUNDER",
      evalLabel: "XAU_2025_H1", months: months2025H1, costPreset: "FINAGE_STRESS",
      overrides: compOverrides, policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
      useHighVolWeight: true, useMtdLadder: true,
    });
    runSuiteCached("xau24Raw", {
      db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_COMPOUNDER",
      evalLabel: "XAU_2024_FULL", months: months2024, costPreset: "RAW_ECN",
      overrides: compOverrides, policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
      useHighVolWeight: true, useMtdLadder: true, computePostStop: true,
    });
    runSuiteCached("xau24Str", {
      db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_COMPOUNDER",
      evalLabel: "XAU_2024_FULL", months: months2024, costPreset: "FINAGE_STRESS",
      overrides: compOverrides, policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
      useHighVolWeight: true, useMtdLadder: true,
    });
    db.close();
    console.log(`Part 4 done in ${((Date.now() - tStart) / 1000).toFixed(1)}s`);
    return;
  }

  if (part === "5") {
    console.log("=== PART 5: BTCUSD 2026 REAL REPLAY ===");
    runSuiteCached("btc26Raw", {
      db, stmtBars, stmtFutureBars, instrument: "BTCUSD", strategyId: "BTC_V4_SCALP_LAB",
      evalLabel: "BTC_2026_FULL", months: months2026Full, costPreset: "RAW_ECN",
      overrides: btcOverrides, policy: "AUTO_A_PLUS_A",
      computePostStop: true, collectRejected: true,
    });
    runSuiteCached("btc26Mod", {
      db, stmtBars, stmtFutureBars, instrument: "BTCUSD", strategyId: "BTC_V4_SCALP_LAB",
      evalLabel: "BTC_2026_FULL", months: months2026Full, costPreset: "MODERATE_LIVE",
      overrides: btcOverrides, policy: "AUTO_A_PLUS_A",
    });
    runSuiteCached("btc26Str", {
      db, stmtBars, stmtFutureBars, instrument: "BTCUSD", strategyId: "BTC_V4_SCALP_LAB",
      evalLabel: "BTC_2026_FULL", months: months2026Full, costPreset: "FINAGE_STRESS",
      overrides: btcOverrides, policy: "AUTO_A_PLUS_A",
    });
    db.close();
    console.log(`Part 5 done in ${((Date.now() - tStart) / 1000).toFixed(1)}s`);
    return;
  }

  console.log("=== EXPORTING ALL PHASE 02B CSV & JSON DELIVERABLES ===");
  const xau26Raw = runSuiteCached("xau26Raw", {
    db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_COMPOUNDER",
    evalLabel: "XAU_2026_P1_WINDOW", months: months2026P1, costPreset: "RAW_ECN",
    overrides: compOverrides, policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
    useHighVolWeight: true, useMtdLadder: true, computePostStop: true, collectRejected: true,
  });
  const xau26Mod = runSuiteCached("xau26Mod", {
    db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_COMPOUNDER",
    evalLabel: "XAU_2026_P1_WINDOW", months: months2026P1, costPreset: "MODERATE_LIVE",
    overrides: compOverrides, policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
    useHighVolWeight: true, useMtdLadder: true,
  });
  const xau26Str = runSuiteCached("xau26Str", {
    db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_COMPOUNDER",
    evalLabel: "XAU_2026_P1_WINDOW", months: months2026P1, costPreset: "FINAGE_STRESS",
    overrides: compOverrides, policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
    useHighVolWeight: true, useMtdLadder: true,
  });
  const xau26To29 = runSuiteCached("xau26To29", {
    db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_COMPOUNDER",
    evalLabel: "XAU_2026_TO_1229", months: months2026Full, costPreset: "RAW_ECN",
    overrides: compOverrides, policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
    useHighVolWeight: true, useMtdLadder: true,
  });
  const xau26Cont = runSuiteCached("xau26Cont", {
    db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_COMPOUNDER",
    evalLabel: "XAU_2026_CONTINUOUS", months: months2026P1, costPreset: "RAW_ECN",
    overrides: compOverrides, policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
    useHighVolWeight: true, useMtdLadder: true, continuous: true,
  });
  const xau26DetCheck = runSuiteCached("xau26DetCheck", {
    db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_COMPOUNDER",
    evalLabel: "XAU_2026_DET_REPEAT", months: months2026P1, costPreset: "RAW_ECN",
    overrides: compOverrides, policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
    useHighVolWeight: true, useMtdLadder: true,
  });
  const hash1 = tradeSeriesHash(xau26Raw.trades);
  const hash2 = tradeSeriesHash(xau26DetCheck.trades);
  const deterministicBitExact = hash1 === hash2 && xau26Raw.trades.length === xau26DetCheck.trades.length;

  const v4Leg26 = runSuiteCached("v4Leg26", {
    db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_MULTI_PLAYBOOK_5M",
    evalLabel: "XAU_2026_P1_WINDOW", months: months2026P1, costPreset: "RAW_ECN",
    overrides: v4LegacyOverrides, policy: "AUTO_A_PLUS_A",
  });
  const aw26 = runSuiteCached("aw26", {
    db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_ALL_WEATHER",
    evalLabel: "XAU_2026_P1_WINDOW", months: months2026P1, costPreset: "RAW_ECN",
    overrides: awOverrides, policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
    useHighVolWeight: true, useMtdLadder: true,
  });
  const dev8Raw = runSuiteCached("dev8Raw", {
    db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_PHASE1_A_PLUS_ONLY",
    evalLabel: "XAU_2026_DEV8M", months: months2026Dev8, costPreset: "RAW_ECN",
    overrides: aPlusOverrides, policy: "AUTO_A_PLUS_ONLY",
  });
  const dev8Mod = runSuiteCached("dev8Mod", {
    db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_PHASE1_A_PLUS_ONLY",
    evalLabel: "XAU_2026_DEV8M", months: months2026Dev8, costPreset: "MODERATE_LIVE",
    overrides: aPlusOverrides, policy: "AUTO_A_PLUS_ONLY",
  });
  const dev8Str = runSuiteCached("dev8Str", {
    db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_PHASE1_A_PLUS_ONLY",
    evalLabel: "XAU_2026_DEV8M", months: months2026Dev8, costPreset: "FINAGE_STRESS",
    overrides: aPlusOverrides, policy: "AUTO_A_PLUS_ONLY",
  });
  const donchCost = resolveCostModelForPreset("XAUUSD", "RAW_ECN");
  let donchTrades = 0;
  let donchWins = 0;
  let donchNetR = 0;
  for (const m of months2026P1) {
    const bars = stmtBars.all("XAUUSD", m.startMs - WARMUP_DAYS * 86_400_000, m.endMs) as Candle[];
    const res = runDonchian20Breakout1h({
      instrument: "XAUUSD", bars1m: bars, costs: donchCost,
      evalStartMs: m.startMs, evalEndMs: m.endMs, lookback: 20, atrMult: 1.5, targetR: 2.0,
    });
    donchTrades += res.length;
    for (const t of res) {
      if (t.outcome === "WIN") donchWins++;
      donchNetR += t.netR;
    }
  }
  const xau25Raw = runSuiteCached("xau25Raw", {
    db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_COMPOUNDER",
    evalLabel: "XAU_2025_H1", months: months2025H1, costPreset: "RAW_ECN",
    overrides: compOverrides, policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
    useHighVolWeight: true, useMtdLadder: true, computePostStop: true,
  });
  const xau25Str = runSuiteCached("xau25Str", {
    db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_COMPOUNDER",
    evalLabel: "XAU_2025_H1", months: months2025H1, costPreset: "FINAGE_STRESS",
    overrides: compOverrides, policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
    useHighVolWeight: true, useMtdLadder: true,
  });
  const xau24Raw = runSuiteCached("xau24Raw", {
    db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_COMPOUNDER",
    evalLabel: "XAU_2024_FULL", months: months2024, costPreset: "RAW_ECN",
    overrides: compOverrides, policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
    useHighVolWeight: true, useMtdLadder: true, computePostStop: true,
  });
  const xau24Str = runSuiteCached("xau24Str", {
    db, stmtBars, stmtFutureBars, instrument: "XAUUSD", strategyId: "V4_5_COMPOUNDER",
    evalLabel: "XAU_2024_FULL", months: months2024, costPreset: "FINAGE_STRESS",
    overrides: compOverrides, policy: "AUTO_A_PLUS_PLUS_HIGH_ATR",
    useHighVolWeight: true, useMtdLadder: true,
  });
  const btc26Raw = runSuiteCached("btc26Raw", {
    db, stmtBars, stmtFutureBars, instrument: "BTCUSD", strategyId: "BTC_V4_SCALP_LAB",
    evalLabel: "BTC_2026_FULL", months: months2026Full, costPreset: "RAW_ECN",
    overrides: btcOverrides, policy: "AUTO_A_PLUS_A",
    computePostStop: true, collectRejected: true,
  });
  const btc26Mod = runSuiteCached("btc26Mod", {
    db, stmtBars, stmtFutureBars, instrument: "BTCUSD", strategyId: "BTC_V4_SCALP_LAB",
    evalLabel: "BTC_2026_FULL", months: months2026Full, costPreset: "MODERATE_LIVE",
    overrides: btcOverrides, policy: "AUTO_A_PLUS_A",
  });
  const btc26Str = runSuiteCached("btc26Str", {
    db, stmtBars, stmtFutureBars, instrument: "BTCUSD", strategyId: "BTC_V4_SCALP_LAB",
    evalLabel: "BTC_2026_FULL", months: months2026Full, costPreset: "FINAGE_STRESS",
    overrides: btcOverrides, policy: "AUTO_A_PLUS_A",
  });

  db.close();

  // =========================================================================
  // EXPORT 1: PHASE_02B_REAL_SIGNAL_DIFF.csv (Pre-Phase-02 Snapshot vs Phase 02)
  // =========================================================================
  const beforeJson = JSON.parse(fs.readFileSync(BEFORE_JSON, "utf8")) as {
    signals: Array<{
      key: string;
      monthId: string;
      dossierId: string;
      direction: "LONG" | "SHORT";
      signalTime: number;
      setupGrade?: string;
      convictionScore?: number;
      deskRecommendation?: string;
      riskTier?: string;
      playbookId?: string;
      session: string;
      admittedByPolicy: boolean;
      simStatus: string;
      overlapSkipped: boolean;
      netR: number | null;
      weightedMult: number;
      crossedOutage: boolean;
      exitReason?: string;
      outcome: string;
    }>;
  };
  const beforeByKey = new Map<string, (typeof beforeJson.signals)[number]>();
  for (const s of beforeJson.signals) {
    beforeByKey.set(`${s.direction}|${s.signalTime}`, s);
  }
  const afterByKey = new Map<string, (typeof xau26Raw.allSignals)[number]>();
  for (const s of xau26Raw.allSignals) {
    afterByKey.set(s.key, s);
  }
  const allKeys = Array.from(new Set([...beforeByKey.keys(), ...afterByKey.keys()])).sort((a, b) => {
    const ta = Number(a.split("|")[1]);
    const tb = Number(b.split("|")[1]);
    return ta - tb;
  });

  const diffRows: unknown[][] = [];
  const diffCounts: Record<string, number> = {};
  for (const k of allKeys) {
    const b = beforeByKey.get(k);
    const a = afterByKey.get(k);
    const bExec = Boolean(
      b && b.admittedByPolicy && !b.overlapSkipped && (b.simStatus === "WIN" || b.simStatus === "LOSS" || b.simStatus === "BREAKEVEN")
    );
    const aExec = Boolean(
      a && a.admitted && !a.overlapSkipped && (a.simStatus === "WIN" || a.simStatus === "LOSS" || a.simStatus === "BREAKEVEN")
    );

    let diffType = "UNCHANGED_NON_EXEC";
    if (bExec && aExec) {
      if (Math.abs((b!.netR ?? 0) - (a!.netR ?? 0)) < 0.001) diffType = "UNCHANGED_EXEC";
      else diffType = "EXEC_OUTCOME_SHIFT";
    } else if (!bExec && aExec) {
      diffType = b ? "NEWLY_EXEC_WAS_BLOCKED_OR_OVERLAP" : "NEWLY_GENERATED_AND_EXEC";
    } else if (bExec && !aExec) {
      diffType = a ? "REMOVED_FROM_EXEC_NOW_BLOCKED_OR_OVERLAP" : "REMOVED_BY_PENDING_CONTAMINATION_FIX";
    } else if (b && !a) {
      diffType = "ONLY_IN_BEFORE_NON_EXEC";
    } else if (!b && a) {
      diffType = "ONLY_IN_AFTER_NON_EXEC";
    }
    diffCounts[diffType] = (diffCounts[diffType] ?? 0) + 1;

    const sigTs = b?.signalTime ?? a!.signalTime;
    diffRows.push([
      k,
      new Date(sigTs).toISOString(),
      b?.monthId ?? a!.monthId,
      b?.direction ?? a!.direction,
      b?.playbookId ?? a!.playbookId,
      b?.session ?? a!.session,
      diffType,
      b?.setupGrade ?? "",
      a?.setupGrade ?? "",
      b?.deskRecommendation ?? "",
      a?.deskRecommendation ?? "",
      b ? b.admittedByPolicy : "",
      a ? a.admitted : "",
      b?.simStatus ?? "",
      a?.simStatus ?? "",
      b?.overlapSkipped ?? "",
      a?.overlapSkipped ?? "",
      b?.netR ?? "",
      a?.netR ?? "",
      b && a && b.netR !== null && a.netR !== null ? round(a.netR - b.netR, 4) : "",
    ]);
  }
  writeCsv(
    path.join(process.cwd(), "PHASE_02B_REAL_SIGNAL_DIFF.csv"),
    [
      "signal_key", "signal_time_utc", "month", "direction", "playbook", "session", "diff_type",
      "before_grade", "after_grade", "before_rec", "after_rec", "before_admitted", "after_admitted",
      "before_sim_status", "after_sim_status", "before_overlap", "after_overlap",
      "before_net_r", "after_net_r", "delta_net_r",
    ],
    diffRows
  );

  // Also compare Phase 01 checkpoint (p3_12m_compounder_RAW_ECN.json) directly against beforeSnapshot & after
  const p3Ckpt = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), "data/audit/phase3-ckpt/p3_12m_compounder_RAW_ECN.json"), "utf8")
  ) as Array<{ direction: string; signalTime: number; netR: number; riskWeight: number; monthId: string }>;
  const p3Keys = new Set(p3Ckpt.map((t) => `${t.direction}|${t.signalTime}`));
  const beforeExecList = beforeJson.signals.filter(
    (s) => s.admittedByPolicy && !s.overlapSkipped && (s.simStatus === "WIN" || s.simStatus === "LOSS" || s.simStatus === "BREAKEVEN")
  );
  const beforeExecKeys = new Set(beforeExecList.map((s) => `${s.direction}|${s.signalTime}`));
  const afterExecKeys = new Set(xau26Raw.trades.map((t) => t.key));
  const p3OverlapWithBefore = [...p3Keys].filter((k) => beforeExecKeys.has(k)).length;
  const p3OverlapWithAfter = [...p3Keys].filter((k) => afterExecKeys.has(k)).length;

  // =========================================================================
  // EXPORT 2: PHASE_02B_BEFORE_AFTER.csv
  // =========================================================================
  const sBeforeW = (() => {
    let wins = 0, losses = 0, be = 0, wSum = 0, lSum = 0, net = 0, unwt = 0;
    const rSer: number[] = [];
    for (const s of beforeExecList) {
      const r = (s.netR ?? 0) * s.weightedMult;
      rSer.push(r);
      net += r;
      unwt += s.netR ?? 0;
      if (r >= 0) wSum += r; else lSum += Math.abs(r);
      if (s.outcome === "WIN") wins++; else if (s.outcome === "LOSS") losses++; else be++;
    }
    return {
      n: beforeExecList.length, wins, losses, be,
      wr: round((wins / beforeExecList.length) * 100, 1),
      netW: round(net, 2), netU: round(unwt, 2),
      pf: round(lSum > 0 ? wSum / lSum : 99.99, 2),
      dd: round(computeMaxDrawdownR(rSer), 2),
    };
  })();

  const sum26Raw = summarizeTrades(xau26Raw.trades, true);
  const sum26RawU = summarizeTrades(xau26Raw.trades, false);
  const sum26To29 = summarizeTrades(xau26To29.trades, true);
  const sum26Cont = summarizeTrades(xau26Cont.trades, true);
  const sum25Raw = summarizeTrades(xau25Raw.trades, true);
  const sum24Raw = summarizeTrades(xau24Raw.trades, true);
  const sumBtcRaw = summarizeTrades(btc26Raw.trades, false);
  const sumBtcStr = summarizeTrades(btc26Str.trades, false);
  const sumV4Leg = summarizeTrades(v4Leg26.trades, false);
  const sumAw26 = summarizeTrades(aw26.trades, true);

  const baRows: unknown[][] = [
    ["V4_5_COMPOUNDER", "XAUUSD", "2026-01-01..2026-12-26", "RAW_ECN", "PHASE01_ORIGINAL_REPORTED", 430, 212, 217, 1, 49.3, 61.61, 64.10, 1.32, 15.65, "CORRECTED_REF", "Phase 01 verified baseline (PHASE_02_BEFORE_AFTER.csv:8 erroneously listed 313 Donchian)"],
    ["1H_DONCHIAN_20", "XAUUSD", "2026-01-01..2026-12-26", "RAW_ECN", "PHASE01_SEPARATED_REF", 313, 111, 202, 0, 35.5, 19.96, 19.96, 1.10, 19.00, "SEPARATED", "Separate benchmark strategy — previously misattributed to XAUUSD baseline row in Phase 02"],
    ["1H_DONCHIAN_20", "XAUUSD", "2026-01-01..2026-12-26", "RAW_ECN", "PHASE02B_REAL_REPLAY", donchTrades, donchWins, donchTrades - donchWins, 0, round((donchWins / Math.max(1, donchTrades)) * 100, 1), round(donchNetR, 2), round(donchNetR, 2), "", "", "VERIFIED", "Real Finage 2026 replay"],
    ["V4_5_COMPOUNDER", "XAUUSD", "2026-01-01..2026-12-26", "RAW_ECN", "PRE_PHASE02_SNAPSHOT_REAL", sBeforeW.n, sBeforeW.wins, sBeforeW.losses, sBeforeW.be, sBeforeW.wr, sBeforeW.netW, sBeforeW.netU, sBeforeW.pf, sBeforeW.dd, "VERIFIED", `Isolated .phase02-snapshot replay on fresh Finage 2026 (${p3OverlapWithBefore}/${p3Ckpt.length} Phase 01 trades matched)`],
    ["V4_5_COMPOUNDER", "XAUUSD", "2026-01-01..2026-12-26", "RAW_ECN", "PHASE02_CORRECTED_REAL", sum26Raw.n, sum26Raw.wins, sum26Raw.losses, sum26Raw.be, sum26Raw.wrPct, sum26Raw.netR, sum26RawU.netR, sum26Raw.pf, sum26Raw.maxDdR, "VERIFIED", `Causal autoApprovePolicy enforced; delta vs pre-Phase-02 snapshot = ${round(sum26Raw.netR - sBeforeW.netW, 2)}R (${sum26Raw.n - sBeforeW.n}t)`],
    ["V4_5_COMPOUNDER", "XAUUSD", "2026-01-01..2026-12-29", "RAW_ECN", "PHASE02_CORRECTED_FULL_TO_1229", sum26To29.n, sum26To29.wins, sum26To29.losses, sum26To29.be, sum26To29.wrPct, sum26To29.netR, summarizeTrades(xau26To29.trades, false).netR, sum26To29.pf, sum26To29.maxDdR, "VERIFIED", "Includes Dec 27-29 recovered full days"],
    ["V4_5_COMPOUNDER", "XAUUSD", "2026-01-01..2026-12-26", "RAW_ECN", "PHASE02_CONTINUOUS_12M", sum26Cont.n, sum26Cont.wins, sum26Cont.losses, sum26Cont.be, sum26Cont.wrPct, sum26Cont.netR, summarizeTrades(xau26Cont.trades, false).netR, sum26Cont.pf, sum26Cont.maxDdR, "VERIFIED", "Single continuous pass vs monthly slices"],
    ["V4_MULTI_PLAYBOOK_5M", "XAUUSD", "2026-01-01..2026-12-26", "RAW_ECN", "PHASE02_CORRECTED_REAL", sumV4Leg.n, sumV4Leg.wins, sumV4Leg.losses, sumV4Leg.be, sumV4Leg.wrPct, sumV4Leg.netR, sumV4Leg.netR, sumV4Leg.pf, sumV4Leg.maxDdR, "VERIFIED", "Legacy V4 baseline on real Finage 2026 (Phase 01 ref: 589t +51.90R)"],
    ["V4_5_ALL_WEATHER", "XAUUSD", "2026-01-01..2026-12-26", "RAW_ECN", "PHASE02_CORRECTED_REAL", sumAw26.n, sumAw26.wins, sumAw26.losses, sumAw26.be, sumAw26.wrPct, sumAw26.netR, summarizeTrades(aw26.trades, false).netR, sumAw26.pf, sumAw26.maxDdR, "VERIFIED", "Retired overfit variant (Phase 01 ref: 211t +27.65R)"],
    ["V4_5_COMPOUNDER", "XAUUSD", "2025-01-01..2025-06-30", "RAW_ECN", "PHASE02_OOS_2025H1", sum25Raw.n, sum25Raw.wins, sum25Raw.losses, sum25Raw.be, sum25Raw.wrPct, sum25Raw.netR, summarizeTrades(xau25Raw.trades, false).netR, sum25Raw.pf, sum25Raw.maxDdR, "VERIFIED", "True out-of-sample 2025 H1 historical replay"],
    ["V4_5_COMPOUNDER", "XAUUSD", "2024-01-01..2024-12-31", "RAW_ECN", "PHASE02_OOS_2024", sum24Raw.n, sum24Raw.wins, sum24Raw.losses, sum24Raw.be, sum24Raw.wrPct, sum24Raw.netR, summarizeTrades(xau24Raw.trades, false).netR, sum24Raw.pf, sum24Raw.maxDdR, "VERIFIED", "True out-of-sample 2024 full-year replay"],
    ["BTC_V4_SCALP_LAB", "BTCUSD", "2026-01-01..2026-12-29", "RAW_ECN", "PHASE02_BTC_REAL_2026", sumBtcRaw.n, sumBtcRaw.wins, sumBtcRaw.losses, sumBtcRaw.be, sumBtcRaw.wrPct, sumBtcRaw.netR, sumBtcRaw.netR, sumBtcRaw.pf, sumBtcRaw.maxDdR, "VERIFIED", "BTCUSD separate frozen profile (PRODUCTION_PROFILES['BTCUSD:SCALP'])"],
    ["BTC_V4_SCALP_LAB", "BTCUSD", "2026-01-01..2026-12-29", "FINAGE_STRESS", "PHASE02_BTC_REAL_2026", sumBtcStr.n, sumBtcStr.wins, sumBtcStr.losses, sumBtcStr.be, sumBtcStr.wrPct, sumBtcStr.netR, sumBtcStr.netR, sumBtcStr.pf, sumBtcStr.maxDdR, "VERIFIED", "BTCUSD stress cost (full DEFAULT_COSTS.BTCUSD)"],
  ];
  writeCsv(
    path.join(process.cwd(), "PHASE_02B_BEFORE_AFTER.csv"),
    [
      "strategy_id", "instrument", "eval_window", "cost_preset", "run_tag",
      "trades", "wins", "losses", "breakevens", "win_rate_pct",
      "net_r_weighted", "net_r_unweighted", "profit_factor", "max_dd_r", "status", "notes",
    ],
    baRows
  );

  // =========================================================================
  // EXPORT 3: PHASE_02B_COST_COMPARISON.csv
  // =========================================================================
  const costSuites: Array<{ run: RunResult; weighted: boolean; window: string }> = [
    { run: xau26Raw, weighted: true, window: "2026-01-01..2026-12-26" },
    { run: xau26Mod, weighted: true, window: "2026-01-01..2026-12-26" },
    { run: xau26Str, weighted: true, window: "2026-01-01..2026-12-26" },
    { run: dev8Raw, weighted: false, window: "2026_DEV_8M" },
    { run: dev8Mod, weighted: false, window: "2026_DEV_8M" },
    { run: dev8Str, weighted: false, window: "2026_DEV_8M" },
    { run: xau25Raw, weighted: true, window: "2025-01-01..2025-06-30" },
    { run: xau25Str, weighted: true, window: "2025-01-01..2025-06-30" },
    { run: xau24Raw, weighted: true, window: "2024-01-01..2024-12-31" },
    { run: xau24Str, weighted: true, window: "2024-01-01..2024-12-31" },
    { run: btc26Raw, weighted: false, window: "2026-01-01..2026-12-29" },
    { run: btc26Mod, weighted: false, window: "2026-01-01..2026-12-29" },
    { run: btc26Str, weighted: false, window: "2026-01-01..2026-12-29" },
  ];
  const costRows = costSuites.map(({ run, weighted, window }) => {
    const s = summarizeTrades(run.trades, weighted);
    const sU = summarizeTrades(run.trades, false);
    const cm = resolveCostModelForPreset(run.instrument, run.costPreset);
    return [
      run.instrument, run.strategyId, window, run.costPreset, run.configFingerprint,
      cm.spread, cm.commissionPerUnit, cm.slippagePerSide, cm.feePctPerSide ?? 0, cm.slippagePctPerSide ?? 0,
      s.n, s.wins, s.losses, s.be, run.pipeline.unfilledSignals,
      s.wrPct, s.wilsonLow, s.wilsonHigh,
      s.grossR, sU.netR, s.netR, s.pf, s.expR, s.maxDdR, s.maxEqDdPct,
      s.avgCostR, s.totalCostUsd, s.limitFills, s.gappedStops, run.slFirstIntrabarHits,
    ];
  });
  writeCsv(
    path.join(process.cwd(), "PHASE_02B_COST_COMPARISON.csv"),
    [
      "instrument", "strategy_id", "eval_window", "cost_preset", "config_fingerprint",
      "spread_usd", "commission_usd", "slippage_side_usd", "fee_pct_side", "slippage_pct_side",
      "executed_trades", "wins", "losses", "breakevens", "unfilled_signals",
      "win_rate_pct", "wilson95_low", "wilson95_high",
      "gross_r", "net_r_unweighted", "net_r_weighted", "profit_factor", "expectancy_r", "max_dd_r", "max_eq_dd_pct_025r",
      "avg_cost_r", "total_exec_cost_usd", "limit_fills", "gap_through_stops", "sl_first_intrabar_ties",
    ],
    costRows
  );

  // =========================================================================
  // EXPORT 4: PHASE_02B_MONTHLY_PERFORMANCE.csv
  // =========================================================================
  const monthlyRows: unknown[][] = [];
  const monthlySuites: Array<{ run: RunResult; months: MonthWin[]; weighted: boolean }> = [
    { run: xau26Raw, months: months2026P1, weighted: true },
    { run: xau26Str, months: months2026P1, weighted: true },
    { run: xau25Raw, months: months2025H1, weighted: true },
    { run: xau25Str, months: months2025H1, weighted: true },
    { run: xau24Raw, months: months2024, weighted: true },
    { run: xau24Str, months: months2024, weighted: true },
    { run: btc26Raw, months: months2026Full, weighted: false },
    { run: btc26Str, months: months2026Full, weighted: false },
  ];

  for (const { run, months, weighted } of monthlySuites) {
    for (const m of months) {
      const mTrades = run.trades.filter((t) => t.monthId === m.id);
      const mSigs = run.allSignals.filter((s) => s.monthId === m.id);
      const mApproved = mSigs.filter((s) => s.admitted).length;
      const mPending = mSigs.filter((s) => !s.admitted && s.deskRecommendation !== "AUTO_VETO").length;
      const mRejected = mSigs.filter((s) => !s.admitted && s.deskRecommendation === "AUTO_VETO").length;
      const mUnfilled = mSigs.filter((s) => s.simStatus === "UNFILLED").length;
      const eligibleDays = run.eligibleDaysByMonth.get(m.id) ?? [];
      const nDays = Math.max(1, eligibleDays.length);

      const dayCounts = new Map<string, number>();
      for (const day of eligibleDays) dayCounts.set(day, 0);
      for (const t of mTrades) {
        const d = new Date(t.fillTime).toISOString().slice(0, 10);
        dayCounts.set(d, (dayCounts.get(d) ?? 0) + 1);
      }
      let d0 = 0, d1 = 0, d2 = 0, d3 = 0, d4 = 0, d5p = 0;
      for (const c of dayCounts.values()) {
        if (c === 0) d0++;
        else if (c === 1) d1++;
        else if (c === 2) d2++;
        else if (c === 3) d3++;
        else if (c === 4) d4++;
        else d5p++;
      }

      const s = summarizeTrades(mTrades, weighted);
      const sU = summarizeTrades(mTrades, false);
      monthlyRows.push([
        run.instrument, run.strategyId, m.year, m.id, run.costPreset,
        eligibleDays.length, mSigs.length, mApproved, mPending, mRejected,
        s.n, s.wins, s.losses, s.be, mUnfilled,
        s.wrPct, s.wilsonLow, s.wilsonHigh,
        s.grossR, sU.netR, s.netR, s.pf, s.expR, s.maxDdR, s.maxEqDdPct, s.maxConsecLoss,
        s.avgWinR, s.avgLossR, s.avgRealizedRR, s.avgHoldMin, s.totalCostUsd,
        round(mSigs.length / nDays, 2), round(s.n / nDays, 2),
        d0, d1, d2, d3, d4, d5p,
      ]);
    }
  }
  writeCsv(
    path.join(process.cwd(), "PHASE_02B_MONTHLY_PERFORMANCE.csv"),
    [
      "instrument", "strategy_id", "year", "month", "cost_preset",
      "eligible_days", "generated_signals", "approved_signals", "pending_signals", "rejected_veto_signals",
      "executed_trades", "wins", "losses", "breakevens", "unfilled_signals",
      "win_rate_pct", "wilson95_low", "wilson95_high",
      "gross_r", "net_r_unweighted", "net_r_weighted", "profit_factor", "expectancy_r", "max_dd_r", "max_eq_dd_pct_025r", "max_consec_losses",
      "avg_win_r", "avg_loss_r", "avg_realized_rr", "avg_hold_min", "trading_costs_usd",
      "signals_per_eligible_day", "executed_per_eligible_day",
      "days_0_trades", "days_1_trade", "days_2_trades", "days_3_trades", "days_4_trades", "days_5plus_trades",
    ],
    monthlyRows
  );

  // =========================================================================
  // EXPORT 5: PHASE_02B_TRADE_FORENSICS.csv
  // =========================================================================
  const allForensicTrades = [
    ...xau26Raw.trades,
    ...xau25Raw.trades,
    ...xau24Raw.trades,
    ...btc26Raw.trades,
  ];
  writeCsv(
    path.join(process.cwd(), "PHASE_02B_TRADE_FORENSICS.csv"),
    [
      "dossier_id", "instrument", "strategy_id", "cost_preset", "year", "month",
      "signal_time_utc", "fill_time_utc", "exit_time_utc", "direction", "playbook", "session",
      "execution_regime", "setup_grade", "conviction_score", "desk_recommendation", "risk_tier",
      "atr_ratio", "fair_value_sigma", "liquidity_magnet", "magnet_price", "opposing_wall_dist_net_r",
      "entry_type", "entry_price", "stop_loss", "take_profit", "exit_price",
      "stop_dist_usd", "exec_cost_usd", "planned_risk_usd", "cost_r",
      "gross_r", "net_r", "weight", "weighted_net_r", "outcome", "exit_reason",
      "mae_r", "mfe_r", "hold_minutes", "bars_held", "fill_net_rr",
      "gapped_through_stop", "crossed_data_gap", "crossed_outage",
      "loss_hit_tp_after_sl", "loss_post_stop_5m_r", "loss_post_stop_15m_r",
      "loss_post_stop_30m_r", "loss_post_stop_60m_r", "loss_max_recovery_60m_r",
      "loss_max_continued_adverse_60m_r", "loss_sufficient_future_data",
    ],
    allForensicTrades.map((t) => [
      t.dossierId, t.instrument, t.strategyId, t.costPreset, t.year, t.monthId,
      new Date(t.signalTime).toISOString(), new Date(t.fillTime).toISOString(), new Date(t.exitTime).toISOString(),
      t.direction, t.playbookId, t.session, t.executionRegime, t.setupGrade, t.convictionScore ?? "",
      t.deskRecommendation, t.riskTier, t.atrRatio, t.emaDistApprox, t.magnetSwept, t.magnetPrice,
      t.opposingWallDistNetR ?? "", t.entryType, t.entryPrice, t.stopLoss, t.takeProfit, t.exitPrice,
      t.stopDistUsd, t.execCostUsd, t.plannedRiskUsd, t.costR,
      t.grossR, t.netR, t.weight, t.weightedNetR, t.outcome, t.exitReason,
      t.maeR, t.mfeR, t.holdMinutes, t.barsHeld, t.fillNetRR ?? "",
      t.gappedThroughStop, t.crossedDataGap, t.crossedOutage,
      t.hitTpAfterSl ?? "", t.postStop5mR ?? "", t.postStop15mR ?? "",
      t.postStop30mR ?? "", t.postStop60mR ?? "", t.maxPostStopRecoveryR ?? "",
      t.maxContinuedAdverseR ?? "", t.sufficientFutureData ?? "",
    ])
  );

  // =========================================================================
  // EXPORT 6: PHASE_02B_REJECTION_FORENSICS.csv
  // =========================================================================
  const allRejected = [...xau26Raw.rejected, ...btc26Raw.rejected];
  writeCsv(
    path.join(process.cwd(), "PHASE_02B_REJECTION_FORENSICS.csv"),
    [
      "instrument", "strategy_id", "cost_preset", "month", "dossier_id", "signal_time_utc",
      "direction", "playbook", "session", "setup_grade", "conviction_score", "desk_recommendation",
      "rejection_category", "rejection_reason", "opposing_wall_dist_net_r",
      "counterfactual_status", "counterfactual_net_r", "counterfactual_exit_reason",
    ],
    allRejected.map((r) => [
      r.instrument, r.strategyId, r.costPreset, r.monthId, r.dossierId, r.signalTimeUtc,
      r.direction, r.playbookId, r.session, r.setupGrade, r.convictionScore ?? "", r.deskRecommendation,
      r.rejectionCategory, r.rejectionReason, r.opposingWallDistNetR ?? "",
      r.counterfactualStatus, r.counterfactualNetR ?? "", r.counterfactualExitReason,
    ])
  );

  // =========================================================================
  // EXPORT 7: PHASE_02B_CORRECTED_BASELINE.json
  // =========================================================================
  const loss26 = xau26Raw.trades.filter((t) => t.outcome === "LOSS");
  const loss26HitTpAfterSl = loss26.filter((t) => t.hitTpAfterSl === true).length;
  const btcLoss26 = btc26Raw.trades.filter((t) => t.outcome === "LOSS");
  const btcLossHitTpAfterSl = btcLoss26.filter((t) => t.hitTpAfterSl === true).length;

  const correctedBaseline = {
    phase: "PHASE_02B_REAL_DATA_RECOVERY_AND_VALIDATION",
    generatedAtIso: new Date().toISOString(),
    dataSource: "FINAGE_REST_1M (data/phase02b-candles.sqlite, zero fabrication, zero pruning)",
    baselineReferenceCorrection: {
      erroneousPhase02CsvCell: "PHASE_02_BEFORE_AFTER.csv:8 listed 313_trades_phase01_ref",
      actualPhase01V45Compounder: {
        strategyId: "V4_5_COMPOUNDER",
        costPreset: "RAW_ECN",
        evalWindow: "2026-01-01..2026-12-26",
        trades: 430, wins: 212, losses: 217, breakevens: 1,
        winRatePct: 49.3, netRWeighted: 61.61, netRUnweighted: 64.10, profitFactor: 1.32, maxDdR: 15.65,
      },
      misattributedStrategy: {
        strategyId: "1H_DONCHIAN_20",
        trades: 313, wins: 111, losses: 202, breakevens: 0,
        winRatePct: 35.5, netR: 19.96, profitFactor: 1.10, maxDdR: 19.00,
      },
    },
    determinismCheck: {
      bitExact: deterministicBitExact,
      run1Hash: hash1,
      run2Hash: hash2,
      trades: xau26Raw.trades.length,
    },
    diffSummaryBeforeVsAfterXau2026: {
      phase01CkptOverlapWithBefore: `${p3OverlapWithBefore}/${p3Ckpt.length}`,
      phase01CkptOverlapWithAfter: `${p3OverlapWithAfter}/${p3Ckpt.length}`,
      signalDiffCounts: diffCounts,
      beforeSnapshot: sBeforeW,
      afterCorrected: { ...sum26Raw, netRUnweighted: sum26RawU.netR },
      deltaWeightedR: round(sum26Raw.netR - sBeforeW.netW, 2),
      deltaTrades: sum26Raw.n - sBeforeW.n,
    },
    costDecouplingDev8mCheck: {
      strategyId: "V4_5_PHASE1_A_PLUS_ONLY",
      stressCount: dev8Str.trades.length,
      moderateCount: dev8Mod.trades.length,
      rawEcnCount: dev8Raw.trades.length,
      stressNetR: summarizeTrades(dev8Str.trades, false).netR,
      moderateNetR: summarizeTrades(dev8Mod.trades, false).netR,
      rawEcnNetR: summarizeTrades(dev8Raw.trades, false).netR,
    },
    correctedBaselines: {
      XAUUSD_V4_5_COMPOUNDER_2026_P1_RAW_ECN: { ...sum26Raw, netRUnweighted: sum26RawU.netR, configFingerprint: xau26Raw.configFingerprint, pipeline: xau26Raw.pipeline },
      XAUUSD_V4_5_COMPOUNDER_2026_P1_MODERATE_LIVE: { ...summarizeTrades(xau26Mod.trades, true), configFingerprint: xau26Mod.configFingerprint },
      XAUUSD_V4_5_COMPOUNDER_2026_P1_FINAGE_STRESS: { ...summarizeTrades(xau26Str.trades, true), configFingerprint: xau26Str.configFingerprint },
      XAUUSD_V4_5_COMPOUNDER_2026_TO_1229_RAW_ECN: { ...sum26To29, configFingerprint: xau26To29.configFingerprint },
      XAUUSD_V4_5_COMPOUNDER_2026_CONTINUOUS_RAW_ECN: { ...sum26Cont, configFingerprint: xau26Cont.configFingerprint },
      XAUUSD_V4_5_COMPOUNDER_2025_H1_RAW_ECN: { ...sum25Raw, configFingerprint: xau25Raw.configFingerprint },
      XAUUSD_V4_5_COMPOUNDER_2025_H1_FINAGE_STRESS: { ...summarizeTrades(xau25Str.trades, true) },
      XAUUSD_V4_5_COMPOUNDER_2024_FULL_RAW_ECN: { ...sum24Raw, configFingerprint: xau24Raw.configFingerprint },
      XAUUSD_V4_5_COMPOUNDER_2024_FULL_FINAGE_STRESS: { ...summarizeTrades(xau24Str.trades, true) },
      BTCUSD_V4_SCALP_LAB_2026_RAW_ECN: { ...sumBtcRaw, configFingerprint: btc26Raw.configFingerprint, pipeline: btc26Raw.pipeline },
      BTCUSD_V4_SCALP_LAB_2026_MODERATE_LIVE: { ...summarizeTrades(btc26Mod.trades, false) },
      BTCUSD_V4_SCALP_LAB_2026_FINAGE_STRESS: { ...sumBtcStr, configFingerprint: btc26Str.configFingerprint },
    },
    postStopDiagnosticSummary: {
      XAUUSD_2026_RAW_ECN: {
        losses: loss26.length,
        hitTpAfterSlWithin4h: loss26HitTpAfterSl,
        hitTpAfterSlPct: loss26.length > 0 ? round((loss26HitTpAfterSl / loss26.length) * 100, 1) : 0,
      },
      BTCUSD_2026_RAW_ECN: {
        losses: btcLoss26.length,
        hitTpAfterSlWithin4h: btcLossHitTpAfterSl,
        hitTpAfterSlPct: btcLoss26.length > 0 ? round((btcLossHitTpAfterSl / btcLoss26.length) * 100, 1) : 0,
      },
    },
    runtimeMs: Date.now() - tStart,
  };

  fs.writeFileSync(
    path.join(process.cwd(), "PHASE_02B_CORRECTED_BASELINE.json"),
    JSON.stringify(correctedBaseline, null, 2),
    "utf8"
  );
  console.log(`\n=== ALL PHASE 02B REPLAYS & EXPORTS COMPLETE in ${((Date.now() - tStart) / 1000).toFixed(1)}s ===`);
  console.log("XAUUSD 2026 P1 (RAW_ECN):", JSON.stringify(sum26Raw));
  console.log("XAUUSD 2026 P1 (STRESS):", JSON.stringify(summarizeTrades(xau26Str.trades, true)));
  console.log("XAUUSD 2025 H1 (RAW_ECN):", JSON.stringify(sum25Raw));
  console.log("XAUUSD 2024    (RAW_ECN):", JSON.stringify(sum24Raw));
  console.log("BTCUSD 2026    (RAW_ECN):", JSON.stringify(sumBtcRaw));
  console.log("BTCUSD 2026    (STRESS):", JSON.stringify(sumBtcStr));
  console.log("Diff counts:", JSON.stringify(diffCounts));
  console.log("Post-stop XAU26:", loss26HitTpAfterSl, "/", loss26.length);
  console.log("Post-stop BTC26:", btcLossHitTpAfterSl, "/", btcLoss26.length);
}

main();
