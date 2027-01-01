import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { scoreTradeConviction } from "../core/conviction";
import {
  MtdDrawdownLadder,
  classifyTradeRiskTier,
} from "../core/portfolio-risk";
import {
  TF_MS,
  type AutoApprovePolicy,
  type Candle,
  type ExitReason,
  type HumanDecision,
  type Instrument,
  type SignalPhysicsAudit,
  type TradeDossier,
  type TradeOutcome,
} from "../core/types";
import type { Mt5ShadowFillRecord, ParsedShadowFillInput } from "../core/trade-thesis";
import {
  checkPreExitDecisionLock,
  computeHumanVetoScorecard,
  type HumanVetoEntry,
  type HumanVetoScorecard,
  type LiveFillRecord,
  type LiveFillStatus,
  type ParsedLiveFillInput,
} from "../core/phase4-reconciliation";

export interface StoredSignalOutcome {
  simStatus: SignalPhysicsAudit["simStatus"];
  exitReason?: ExitReason;
  netR: number | null;
  fillTime: number | null;
  exitTime: number | null;
  fillPrice: number | null;
  exitPrice: number | null;
  mfeR: number;
  maeR: number;
  barsHeld: number;
  overlapSkipped?: boolean;
  tp1Hit?: boolean;
  crossedDataGap?: boolean;
  note: string;
}

function resolveDefaultDbPath(): string {
  const configured = (process.env.DESK_SQLITE_PATH || "").trim();
  return configured || path.join(process.cwd(), "data", "finage-desk.sqlite");
}

const SETTLED_OUTCOMES = new Set<TradeOutcome>(["WIN", "LOSS", "BREAKEVEN", "EXPIRED"]);

const UPSERT_TX_CHUNK_SIZE = 5_000;

export class ThinDeskStore {
  private db: Database.Database;
  private stmtUpsertCandle!: Database.Statement;
  private stmtPruneOldCandles!: Database.Statement;
  private stmtRangeCandles!: Database.Statement;
  private stmtCountCandlesInRange!: Database.Statement;
  private stmtLatestCandleInRange!: Database.Statement;
  private stmtDayCountsInRange!: Database.Statement;
  private stmtGetSummary!: Database.Statement;
  private stmtGetDossierById!: Database.Statement;
  private stmtSaveDossier!: Database.Statement;
  private stmtSaveSimPhysics!: Database.Statement;

  constructor(dbFile: string) {
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
    this.db = new Database(dbFile);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("busy_timeout = 5000");
    this.migrate();
    this.prepareHotStatements();
  }

  private prepareHotStatements(): void {
    this.stmtUpsertCandle = this.db.prepare(`
      INSERT OR REPLACE INTO candles_cache (instrument, time, open, high, low, close, volume)
      VALUES (@instrument, @time, @open, @high, @low, @close, @volume)
    `);
    this.stmtPruneOldCandles = this.db.prepare(
      "DELETE FROM candles_cache WHERE instrument = ? AND time < ?"
    );
    this.stmtRangeCandles = this.db.prepare(
      `SELECT time, open, high, low, close, volume
       FROM candles_cache
       WHERE instrument = ? AND time >= ? AND time <= ?
       ORDER BY time ASC`
    );
    this.stmtCountCandlesInRange = this.db.prepare(
      `SELECT COUNT(*) AS count
       FROM candles_cache
       WHERE instrument = ? AND time >= ? AND time <= ?`
    );
    this.stmtLatestCandleInRange = this.db.prepare(
      `SELECT MAX(time) AS maxTime
       FROM candles_cache
       WHERE instrument = ? AND time >= ? AND time <= ?`
    );
    this.stmtDayCountsInRange = this.db.prepare(
      `SELECT strftime('%Y-%m-%d', time / 1000, 'unixepoch') AS dayIso, COUNT(*) AS count
       FROM candles_cache
       WHERE instrument = ? AND time >= ? AND time <= ?
       GROUP BY dayIso`
    );
    this.stmtGetSummary = this.db.prepare(
      `SELECT COUNT(*) AS count, MIN(time) AS minTime, MAX(time) AS maxTime
       FROM candles_cache
       WHERE instrument = ?`
    );
    this.stmtGetDossierById = this.db.prepare(
      `SELECT decision, decision_note, decided_at, outcome, realized_r, payload_json
       FROM dossiers WHERE id = ?`
    );
    this.stmtSaveDossier = this.db.prepare(
      `INSERT INTO dossiers
        (id, created_at, instrument, mode, direction, decision, decision_note, decided_at, outcome, realized_r, payload_json)
       VALUES
        (@id, @createdAt, @instrument, @mode, @direction, @decision, @decisionNote, @decidedAt, @outcome, @realizedR, @payloadJson)
       ON CONFLICT(id) DO UPDATE SET
        created_at = excluded.created_at,
        instrument = excluded.instrument,
        mode = excluded.mode,
        direction = excluded.direction,
        payload_json = excluded.payload_json`
    );
    this.stmtSaveSimPhysics = this.db.prepare(
      `UPDATE dossiers
       SET sim_status = ?,
           sim_net_r = ?,
           sim_fill_time = ?,
           sim_exit_time = ?,
           sim_fill_price = ?,
           sim_exit_price = ?,
           sim_mfe_r = ?,
           sim_mae_r = ?,
           sim_bars_held = ?,
           sim_overlap_skipped = ?,
           sim_note = ?
       WHERE id = ?`
    );
  }

  shrinkMemory(): void {
    try {
      this.db.pragma("shrink_memory");
    } catch {
      // Ignore pragma failures on closed handles
    }
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS candles_cache (
        instrument TEXT NOT NULL,
        time INTEGER NOT NULL,
        open REAL NOT NULL,
        high REAL NOT NULL,
        low REAL NOT NULL,
        close REAL NOT NULL,
        volume REAL NOT NULL,
        PRIMARY KEY (instrument, time)
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS dossiers (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        instrument TEXT NOT NULL,
        mode TEXT NOT NULL,
        direction TEXT NOT NULL,
        decision TEXT NOT NULL DEFAULT 'PENDING',
        decision_note TEXT,
        decided_at INTEGER,
        outcome TEXT NOT NULL DEFAULT 'OPEN',
        realized_r REAL,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_dossiers_created ON dossiers(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_dossiers_decision_outcome ON dossiers(decision, outcome);

      CREATE TABLE IF NOT EXISTS mt5_shadow_fills (
        id TEXT PRIMARY KEY,
        dossier_id TEXT,
        instrument TEXT NOT NULL,
        direction TEXT NOT NULL,
        fill_time INTEGER NOT NULL,
        exit_time INTEGER,
        fill_price REAL NOT NULL,
        exit_price REAL,
        spread REAL NOT NULL DEFAULT 0,
        commission REAL NOT NULL DEFAULT 0,
        slippage REAL NOT NULL DEFAULT 0,
        net_r REAL,
        lot_size REAL,
        notes TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_mt5_shadow_fill_time ON mt5_shadow_fills(fill_time DESC);

      CREATE TABLE IF NOT EXISTS live_fills (
        id TEXT PRIMARY KEY,
        dossier_id TEXT,
        instrument TEXT NOT NULL,
        direction TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'FILLED',
        fill_time INTEGER NOT NULL,
        exit_time INTEGER,
        broker_fill_price REAL,
        broker_exit_price REAL,
        broker_spread_usd REAL NOT NULL DEFAULT 0,
        broker_commission_usd REAL NOT NULL DEFAULT 0,
        broker_swap_usd REAL NOT NULL DEFAULT 0,
        broker_slippage_usd REAL NOT NULL DEFAULT 0,
        broker_net_r REAL,
        lot_size REAL,
        notes TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_live_fills_time ON live_fills(fill_time DESC);
    `);

    const cols = new Set(
      (
        this.db.prepare("PRAGMA table_info(dossiers)").all() as { name: string }[]
      ).map((c) => c.name)
    );
    const additions: [string, string][] = [
      ["sim_status", "TEXT"],
      ["sim_net_r", "REAL"],
      ["sim_fill_time", "INTEGER"],
      ["sim_exit_time", "INTEGER"],
      ["sim_fill_price", "REAL"],
      ["sim_exit_price", "REAL"],
      ["sim_mfe_r", "REAL"],
      ["sim_mae_r", "REAL"],
      ["sim_bars_held", "INTEGER"],
      ["sim_overlap_skipped", "INTEGER"],
      ["sim_note", "TEXT"],
    ];
    for (const [name, type] of additions) {
      if (!cols.has(name)) {
        this.db.exec(`ALTER TABLE dossiers ADD COLUMN ${name} ${type}`);
      }
    }
  }

  upsertCandles(instrument: Instrument, candles: readonly Candle[]): void {
    if (candles.length === 0) return;
    let maxTime = candles[0].time;
    const writeChunk = this.db.transaction((rows: readonly Candle[], startIdx: number, endIdx: number) => {
      for (let i = startIdx; i < endIdx; i++) {
        const c = rows[i];
        if (c.time > maxTime) maxTime = c.time;
        this.stmtUpsertCandle.run({ instrument, ...c });
      }
    });
    for (let offset = 0; offset < candles.length; offset += UPSERT_TX_CHUNK_SIZE) {
      const endIdx = Math.min(candles.length, offset + UPSERT_TX_CHUNK_SIZE);
      writeChunk(candles, offset, endIdx);
    }
    // Keep rolling 105 days (~151,200 1m bars) so 90d analyses + 6-10d warmup never prune cached bars
    const cutoff = maxTime - 105 * 86_400_000;
    this.stmtPruneOldCandles.run(instrument, cutoff);
  }

  getCachedCandles(instrument: Instrument, limit = 10_000): Candle[] {
    const rows = this.db
      .prepare(
        `SELECT time, open, high, low, close, volume
         FROM candles_cache
         WHERE instrument = ?
         ORDER BY time DESC
         LIMIT ?`
      )
      .all(instrument, limit) as Candle[];
    return rows.reverse();
  }

  getCachedCandlesInRange(instrument: Instrument, fromMs: number, toMsInclusive: number): Candle[] {
    return this.stmtRangeCandles.all(instrument, fromMs, toMsInclusive) as Candle[];
  }

  iterateCandlesInRange(
    instrument: Instrument,
    fromMs: number,
    toMsInclusive: number
  ): IterableIterator<Candle> {
    return this.stmtRangeCandles.iterate(instrument, fromMs, toMsInclusive) as IterableIterator<Candle>;
  }

  getCachedCandleCountInRange(instrument: Instrument, fromMs: number, toMsInclusive: number): number {
    const row = this.stmtCountCandlesInRange.get(instrument, fromMs, toMsInclusive) as
      | { count: number }
      | undefined;
    return row?.count ?? 0;
  }

  getLatestCandleTimeInRange(
    instrument: Instrument,
    fromMs: number,
    toMsInclusive: number
  ): number | null {
    const row = this.stmtLatestCandleInRange.get(instrument, fromMs, toMsInclusive) as
      | { maxTime: number | null }
      | undefined;
    return row?.maxTime ?? null;
  }

  getDayCountsInRange(
    instrument: Instrument,
    fromMs: number,
    toMsInclusive: number
  ): Map<string, number> {
    const rows = this.stmtDayCountsInRange.all(instrument, fromMs, toMsInclusive) as {
      dayIso: string;
      count: number;
    }[];
    const map = new Map<string, number>();
    for (const r of rows) {
      map.set(r.dayIso, r.count);
    }
    return map;
  }

  getCachedSummary(instrument: Instrument): {
    barCount: number;
    firstIso: string | null;
    lastIso: string | null;
    maxTimeMs: number | null;
  } {
    const row = this.stmtGetSummary.get(instrument) as {
      count: number;
      minTime: number | null;
      maxTime: number | null;
    };
    return {
      barCount: row?.count ?? 0,
      firstIso: row?.minTime ? new Date(row.minTime).toISOString().slice(0, 10) : null,
      lastIso: row?.maxTime ? new Date(row.maxTime).toISOString().slice(0, 10) : null,
      maxTimeMs: row?.maxTime ?? null,
    };
  }

  saveDossier(dossier: TradeDossier): void {
    this.stmtSaveDossier.run({
      id: dossier.id,
      createdAt: dossier.createdAt,
      instrument: dossier.instrument,
      mode: dossier.mode,
      direction: dossier.direction,
      decision: dossier.decision,
      decisionNote: dossier.decisionNote ?? null,
      decidedAt: dossier.decidedAt ?? null,
      outcome: dossier.outcome,
      realizedR: dossier.realizedR ?? null,
      payloadJson: JSON.stringify(dossier),
    });
  }

  /**
   * Prunes superseded/older-window unlogged dossiers for a single (instrument, mode) profile
   * outside the latest analyzed signal IDs while preserving manually logged paper outcomes.
   */
  pruneProfileDossiersOutsideRun(
    instrument: Instrument,
    mode: TradeDossier["mode"],
    keepIds: readonly string[],
    preserveManualOutcomes = true
  ): number {
    return this.cleanupDossiers({
      scope: "KEEP_IDS",
      keepIds,
      instrument,
      mode,
      preserveManualOutcomes,
    });
  }

  cleanupDossiers(params: {
    scope: "KEEP_IDS" | "CLEAR_ALL";
    keepIds?: readonly string[];
    instrument?: Instrument;
    mode?: TradeDossier["mode"];
    preserveManualOutcomes?: boolean;
  }): number {
    const clauses: string[] = [];
    const args: unknown[] = [];

    if (params.instrument) {
      clauses.push("instrument = ?");
      args.push(params.instrument);
    }
    if (params.mode) {
      clauses.push("mode = ?");
      args.push(params.mode);
    }
    if (params.preserveManualOutcomes) {
      clauses.push("outcome NOT IN ('WIN', 'LOSS', 'BREAKEVEN')");
    }
    if (params.scope === "KEEP_IDS") {
      const uniqueIds = Array.from(new Set(params.keepIds ?? []));
      if (uniqueIds.length > 0) {
        const placeholders = uniqueIds.map(() => "?").join(",");
        clauses.push(`id NOT IN (${placeholders})`);
        args.push(...uniqueIds);
      }
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const info = this.db.prepare(`DELETE FROM dossiers ${where}`).run(...args);
    return info.changes;
  }

  clearCandleCache(instrument?: Instrument): number {
    if (instrument) {
      return this.db.prepare("DELETE FROM candles_cache WHERE instrument = ?").run(instrument).changes;
    }
    return this.db.prepare("DELETE FROM candles_cache").run().changes;
  }

  listDossiers(limit = 50): TradeDossier[] {
    const rows = this.db
      .prepare(
        `SELECT decision, decision_note, decided_at, outcome, realized_r, payload_json
         FROM dossiers
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(limit) as {
      decision: HumanDecision;
      decision_note: string | null;
      decided_at: number | null;
      outcome: TradeOutcome;
      realized_r: number | null;
      payload_json: string;
    }[];

    return rows.map((r) => {
      const parsed = JSON.parse(r.payload_json) as TradeDossier;
      return {
        ...parsed,
        decision: r.decision,
        decisionNote: r.decision_note ?? undefined,
        decidedAt: r.decided_at ?? undefined,
        outcome: r.outcome,
        realizedR: r.realized_r ?? undefined,
      };
    });
  }

  updateDecision(
    id: string,
    decision: HumanDecision,
    note?: string,
    decidedAtMs?: number
  ): TradeDossier | null {
    const existing = this.getDossierById(id);
    if (!existing) return null;
    // Never clobber an already settled trade back to OPEN/SKIPPED
    if (SETTLED_OUTCOMES.has(existing.outcome)) {
      return existing;
    }

    const ts =
      typeof decidedAtMs === "number" && Number.isFinite(decidedAtMs) ? decidedAtMs : Date.now();
    const outcome: TradeOutcome = decision === "VETOED" ? "SKIPPED" : "OPEN";
    this.db
      .prepare(
        `UPDATE dossiers
         SET decision = ?, decision_note = ?, decided_at = ?, outcome = ?
         WHERE id = ?`
      )
      .run(decision, note ?? null, ts, outcome, id);
    return this.getDossierById(id);
  }

  /**
   * Strict Phase 4 human decision writer enforcing `decidedAt < exitTime` (prevents hindsight edits).
   */
  updateDecisionLocked(
    id: string,
    decision: HumanDecision,
    note?: string,
    nowMs = Date.now()
  ): {
    dossier: TradeDossier | null;
    locked: boolean;
    reason: string | null;
  } {
    const row = this.db
      .prepare(`SELECT outcome, sim_exit_time FROM dossiers WHERE id = ?`)
      .get(id) as { outcome: TradeOutcome; sim_exit_time: number | null } | undefined;
    if (!row) {
      return { dossier: null, locked: false, reason: null };
    }
    const lock = checkPreExitDecisionLock({
      outcome: row.outcome,
      simExitTime: row.sim_exit_time,
      nowMs,
    });
    if (lock.locked) {
      return { dossier: this.getDossierById(id), locked: true, reason: lock.reason };
    }
    const outcome: TradeOutcome = decision === "VETOED" ? "SKIPPED" : "OPEN";
    this.db
      .prepare(
        `UPDATE dossiers
         SET decision = ?, decision_note = ?, decided_at = ?, outcome = ?
         WHERE id = ?`
      )
      .run(decision, note ?? null, nowMs, outcome, id);
    return { dossier: this.getDossierById(id), locked: false, reason: null };
  }

  /**
   * Non-destructive auto-triage for a single dossier.
   * Never overwrites settled outcomes, OVERLAP_INFO signals, or manual human decisions.
   */
  applyAutoTriage(
    id: string,
    policy: AutoApprovePolicy = "AUTO_A_PLUS_A"
  ): { dossier: TradeDossier | null; changed: boolean } {
    if (policy === "MANUAL_ONLY") {
      return { dossier: this.getDossierById(id), changed: false };
    }
    const existing = this.getDossierById(id);
    if (!existing) return { dossier: null, changed: false };
    if (existing.deskStatus === "OVERLAP_INFO" || existing.alertSuppressed === true) {
      return { dossier: existing, changed: false };
    }
    if (SETTLED_OUTCOMES.has(existing.outcome)) {
      return { dossier: existing, changed: false };
    }
    const isAutoNote = (existing.decisionNote ?? "").startsWith("Auto-");
    if (existing.decision !== "PENDING" && !isAutoNote) {
      return { dossier: existing, changed: false };
    }

    let grade = existing.setupGrade;
    let score = existing.convictionScore;
    let rec = existing.deskRecommendation;

    if (!grade || score === undefined || !rec) {
      const computed = scoreTradeConviction({
        direction: existing.direction,
        bias: existing.htfBias,
        session: existing.session,
        bodyRatio: 0.65,
        netRR: existing.netRR,
        atrRatio: existing.atrRatio,
        isExternalSweep: !existing.magnetSwept.startsWith("5M_") && !existing.magnetSwept.startsWith("15M_"),
        entryType: existing.entryType ?? "MARKET",
        setupArchetype: existing.setupArchetype,
        playbookId: existing.playbookId,
        executionRegime: existing.executionRegime,
        fairValueSigma: existing.fairValueSigma,
        rsiDivergenceBonus: Boolean(existing.rsiDivergence),
        ema20DistAtr: existing.psychologyContext?.ema20DistAtr,
        dealingRangePos: existing.psychologyContext?.dealingRangePos,
        adrUsedPct: existing.psychologyContext?.adrUsedPct,
        mentalState: existing.psychologyContext?.mentalState,
        autoApprovePolicy: policy,
      });
      rec = computed.deskRecommendation;
      grade = grade ?? computed.setupGrade;
      score = score ?? computed.convictionScore;
    }

    const canAutoApprove =
      rec === "AUTO_APPROVE" &&
      (policy === "AUTO_A_PLUS_A" ||
        (policy === "AUTO_A_PLUS_ONLY" && grade === "A+" && (score ?? 0) >= 80) ||
        (policy === "AUTO_A_PLUS_PLUS_HIGH_ATR" &&
          (existing.riskTier === "A_PLUS" ||
            existing.riskTier === "HIGH_VOL_A_PLUS" ||
            (grade === "A+" && (score ?? 0) >= 80))));

    const causalDecisionMs =
      Number.isFinite(existing.triggerCandleTime) && existing.triggerTimeframe in TF_MS
        ? existing.triggerCandleTime + TF_MS[existing.triggerTimeframe]
        : Date.now();

    if (canAutoApprove) {
      const note = `Auto-Approved (Grade ${grade} • Score ${score}/100)`;
      if (existing.decision === "APPROVED" && existing.decisionNote === note) {
        return { dossier: existing, changed: false };
      }
      return {
        dossier: this.updateDecision(id, "APPROVED", note, causalDecisionMs),
        changed: true,
      };
    }

    if (rec === "AUTO_VETO") {
      const note = `Auto-Vetoed (Grade ${grade} / Low Conviction)`;
      if (existing.decision === "VETOED" && existing.decisionNote === note) {
        return { dossier: existing, changed: false };
      }
      return {
        dossier: this.updateDecision(id, "VETOED", note, causalDecisionMs),
        changed: true,
      };
    }

    return { dossier: existing, changed: false };
  }

  /**
   * Auto-triages all currently PENDING (or unscored) dossiers in SQLite without touching manual overrides or settled trades.
   */
  autoTriagePending(policy: AutoApprovePolicy = "AUTO_A_PLUS_A"): {
    approved: number;
    vetoed: number;
    leftPending: number;
    updatedIds: string[];
  } {
    if (policy === "MANUAL_ONLY") {
      const pending = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM dossiers WHERE decision = 'PENDING'")
        .get() as { cnt: number };
      return { approved: 0, vetoed: 0, leftPending: pending.cnt, updatedIds: [] };
    }

    const rows = this.db
      .prepare(
        `SELECT id FROM dossiers
         WHERE decision = 'PENDING'
           AND COALESCE(sim_overlap_skipped, 0) = 0
           AND payload_json NOT LIKE '%"deskStatus":"OVERLAP_INFO"%'
           AND payload_json NOT LIKE '%"alertSuppressed":true%'`
      )
      .all() as { id: string }[];

    let approved = 0;
    let vetoed = 0;
    let leftPending = 0;
    const updatedIds: string[] = [];

    for (const r of rows) {
      const res = this.applyAutoTriage(r.id, policy);
      if (!res.dossier) continue;
      if (res.changed) {
        updatedIds.push(r.id);
        if (res.dossier.decision === "APPROVED") approved += 1;
        else if (res.dossier.decision === "VETOED") vetoed += 1;
      } else if (res.dossier.decision === "PENDING") {
        leftPending += 1;
      }
    }

    return { approved, vetoed, leftPending, updatedIds };
  }

  updateOutcome(id: string, outcome: TradeOutcome, realizedR: number): TradeDossier | null {
    const info = this.db
      .prepare(`UPDATE dossiers SET outcome = ?, realized_r = ? WHERE id = ?`)
      .run(outcome, Number(realizedR.toFixed(3)), id);
    if (info.changes === 0) return null;
    return this.getDossierById(id);
  }

  /**
   * Persists forward 1m simulated physics separately from manual human outcome/decision columns
   * so Approved Win Rate updates automatically while Override -> Veto / Approve remain unlocked.
   */
  saveSimulatedPhysics(physics: SignalPhysicsAudit): void {
    this.stmtSaveSimPhysics.run(
      physics.simStatus,
      physics.netR !== null ? Number(physics.netR.toFixed(4)) : null,
      physics.fillTime,
      physics.exitTime,
      physics.fillPrice,
      physics.exitPrice,
      Number(physics.mfeR.toFixed(3)),
      Number(physics.maeR.toFixed(3)),
      physics.barsHeld,
      physics.overlapSkipped ? 1 : 0,
      physics.note,
      physics.dossierId
    );
  }

  getSignalOutcomesMap(ids?: readonly string[]): Record<string, StoredSignalOutcome> {
    const baseSql = `SELECT id, sim_status, sim_net_r, sim_fill_time, sim_exit_time,
                            sim_fill_price, sim_exit_price, sim_mfe_r, sim_mae_r,
                            sim_bars_held, sim_overlap_skipped, sim_note
                     FROM dossiers
                     WHERE sim_status IS NOT NULL`;
    let rows: {
      id: string;
      sim_status: SignalPhysicsAudit["simStatus"];
      sim_net_r: number | null;
      sim_fill_time: number | null;
      sim_exit_time: number | null;
      sim_fill_price: number | null;
      sim_exit_price: number | null;
      sim_mfe_r: number | null;
      sim_mae_r: number | null;
      sim_bars_held: number | null;
      sim_overlap_skipped: number | null;
      sim_note: string | null;
    }[];

    if (ids && ids.length > 0) {
      const placeholders = ids.map(() => "?").join(",");
      rows = this.db.prepare(`${baseSql} AND id IN (${placeholders})`).all(...ids) as typeof rows;
    } else {
      rows = this.db.prepare(baseSql).all() as typeof rows;
    }

    const out: Record<string, StoredSignalOutcome> = {};
    for (const r of rows) {
      out[r.id] = {
        simStatus: r.sim_status,
        netR: r.sim_net_r,
        fillTime: r.sim_fill_time,
        exitTime: r.sim_exit_time,
        fillPrice: r.sim_fill_price,
        exitPrice: r.sim_exit_price,
        mfeR: r.sim_mfe_r ?? 0,
        maeR: r.sim_mae_r ?? 0,
        barsHeld: r.sim_bars_held ?? 0,
        overlapSkipped: Boolean(r.sim_overlap_skipped),
        note: r.sim_note ?? "",
      };
    }
    return out;
  }

  getDossierById(id: string): TradeDossier | null {
    const r = this.stmtGetDossierById.get(id) as
      | {
          decision: HumanDecision;
          decision_note: string | null;
          decided_at: number | null;
          outcome: TradeOutcome;
          realized_r: number | null;
          payload_json: string;
        }
      | undefined;
    if (!r) return null;
    const parsed = JSON.parse(r.payload_json) as TradeDossier;
    return {
      ...parsed,
      decision: r.decision,
      decisionNote: r.decision_note ?? undefined,
      decidedAt: r.decided_at ?? undefined,
      outcome: r.outcome,
      realizedR: r.realized_r ?? undefined,
    };
  }

  /**
   * Unbounded full-table SQLite aggregation (never truncates at 500 rows).
   * Manual logged outcome takes precedence; falls back to verified forward sim_status/sim_net_r
   * so Approved Win Rate & Net R calculate automatically right after Fetch & Analyze.
   */
  getJournalStats() {
    const effStatus = `CASE
      WHEN outcome IN ('WIN','LOSS','BREAKEVEN') THEN outcome
      WHEN sim_status IN ('WIN','LOSS','BREAKEVEN') AND COALESCE(sim_overlap_skipped, 0) = 0 THEN sim_status
      ELSE NULL
    END`;
    const effR = `CASE
      WHEN outcome IN ('WIN','LOSS','BREAKEVEN') THEN COALESCE(realized_r, 0)
      WHEN sim_status IN ('WIN','LOSS','BREAKEVEN') AND COALESCE(sim_overlap_skipped, 0) = 0 THEN COALESCE(sim_net_r, 0)
      ELSE NULL
    END`;

    const row = this.db
      .prepare(
        `WITH resolved AS (
          SELECT
            decision,
            outcome,
            sim_status,
            sim_overlap_skipped,
            payload_json,
            CASE WHEN outcome IN ('WIN','LOSS','BREAKEVEN') THEN 1 ELSE 0 END AS isManualClosed,
            CASE WHEN outcome NOT IN ('WIN','LOSS','BREAKEVEN') AND sim_status IN ('WIN','LOSS','BREAKEVEN') AND COALESCE(sim_overlap_skipped, 0) = 0 THEN 1 ELSE 0 END AS isSimClosed,
            ${effStatus} AS effStatus,
            ${effR} AS effR
          FROM dossiers
        )
        SELECT
          COUNT(*) AS totalDossiers,
          SUM(CASE WHEN decision = 'PENDING' AND COALESCE(sim_overlap_skipped, 0) = 0 AND payload_json NOT LIKE '%"deskStatus":"OVERLAP_INFO"%' AND payload_json NOT LIKE '%"alertSuppressed":true%' THEN 1 ELSE 0 END) AS pendingCount,
          SUM(CASE WHEN decision = 'APPROVED' THEN 1 ELSE 0 END) AS approvedCount,
          SUM(CASE WHEN decision = 'VETOED' THEN 1 ELSE 0 END) AS vetoedCount,

          SUM(CASE WHEN effStatus IS NOT NULL THEN 1 ELSE 0 END) AS allClosedTotal,
          SUM(CASE WHEN effStatus = 'WIN' THEN 1 ELSE 0 END) AS allClosedWins,
          SUM(CASE WHEN effStatus = 'LOSS' THEN 1 ELSE 0 END) AS allClosedLosses,
          SUM(CASE WHEN effStatus = 'BREAKEVEN' THEN 1 ELSE 0 END) AS allClosedBe,
          COALESCE(SUM(CASE WHEN effStatus IS NOT NULL THEN effR ELSE 0 END), 0) AS allClosedR,
          COALESCE(SUM(CASE WHEN effStatus IS NOT NULL AND effR > 0 THEN effR ELSE 0 END), 0) AS allGrossWinR,
          COALESCE(SUM(CASE WHEN effStatus IS NOT NULL AND effR < 0 THEN ABS(effR) ELSE 0 END), 0) AS allGrossLossR,

          SUM(CASE WHEN decision = 'APPROVED' AND effStatus IS NOT NULL THEN 1 ELSE 0 END) AS appTotal,
          SUM(CASE WHEN decision = 'APPROVED' AND effStatus = 'WIN' THEN 1 ELSE 0 END) AS appWins,
          SUM(CASE WHEN decision = 'APPROVED' AND effStatus = 'LOSS' THEN 1 ELSE 0 END) AS appLosses,
          SUM(CASE WHEN decision = 'APPROVED' AND effStatus = 'BREAKEVEN' THEN 1 ELSE 0 END) AS appBe,
          SUM(CASE WHEN decision = 'APPROVED' AND isManualClosed = 1 THEN 1 ELSE 0 END) AS appManualClosed,
          SUM(CASE WHEN decision = 'APPROVED' AND isSimClosed = 1 THEN 1 ELSE 0 END) AS appSimClosed,
          SUM(CASE WHEN decision = 'APPROVED' AND sim_status = 'UNFILLED' THEN 1 ELSE 0 END) AS appUnfilled,
          COALESCE(SUM(CASE WHEN decision = 'APPROVED' AND effStatus IS NOT NULL THEN effR ELSE 0 END), 0) AS appR,
          COALESCE(SUM(CASE WHEN decision = 'APPROVED' AND effStatus IS NOT NULL AND effR > 0 THEN effR ELSE 0 END), 0) AS appGrossWinR,
          COALESCE(SUM(CASE WHEN decision = 'APPROVED' AND effStatus IS NOT NULL AND effR < 0 THEN ABS(effR) ELSE 0 END), 0) AS appGrossLossR
        FROM resolved`
      )
      .get() as Record<string, number | null>;

    const num = (k: string) => Number(row[k] ?? 0);
    const buildSummary = (
      total: number,
      wins: number,
      losses: number,
      breakevens: number,
      totalR: number,
      grossWinR: number,
      grossLossR: number
    ) => ({
      total,
      wins,
      losses,
      breakevens,
      winRatePct: total > 0 ? Number(((wins / total) * 100).toFixed(1)) : 0,
      totalR: Number(totalR.toFixed(2)),
      expectancyR: total > 0 ? Number((totalR / total).toFixed(3)) : 0,
      profitFactor:
        grossLossR > 0 ? Number((grossWinR / grossLossR).toFixed(2)) : grossWinR > 0 ? 99 : 0,
    });

    const humanVetoScorecard = this.getHumanVetoScorecard();
    const mtdStats = this.getMtdPnlSummary();

    return {
      totalDossiers: num("totalDossiers"),
      pendingCount: num("pendingCount"),
      approvedCount: num("approvedCount"),
      vetoedCount: num("vetoedCount"),
      allClosed: buildSummary(
        num("allClosedTotal"),
        num("allClosedWins"),
        num("allClosedLosses"),
        num("allClosedBe"),
        num("allClosedR"),
        num("allGrossWinR"),
        num("allGrossLossR")
      ),
      humanApprovedClosed: {
        ...buildSummary(
          num("appTotal"),
          num("appWins"),
          num("appLosses"),
          num("appBe"),
          num("appR"),
          num("appGrossWinR"),
          num("appGrossLossR")
        ),
        manualClosed: num("appManualClosed"),
        simClosed: num("appSimClosed"),
        unfilled: num("appUnfilled"),
      },
      humanVetoScorecard,
      mtdPnlR: mtdStats.mtdPnlR,
      mtdLadderMult: mtdStats.mtdLadderMult,
      mtdLadderTier: mtdStats.mtdLadderTier,
    };
  }

  getHumanVetoScorecard(): HumanVetoScorecard {
    const rows = this.db
      .prepare(
        `SELECT decision, outcome, realized_r, sim_status, sim_net_r, sim_overlap_skipped, payload_json
         FROM dossiers`
      )
      .all() as {
      decision: HumanDecision;
      outcome: TradeOutcome;
      realized_r: number | null;
      sim_status: string | null;
      sim_net_r: number | null;
      sim_overlap_skipped: number | null;
      payload_json: string;
    }[];

    const entries: HumanVetoEntry[] = rows.map((r) => {
      const isSuppressed =
        r.payload_json.includes('"deskStatus":"OVERLAP_INFO"') ||
        r.payload_json.includes('"alertSuppressed":true') ||
        r.payload_json.includes('"visibleOnChart":false');
      return {
        decision: r.decision,
        outcome: r.outcome,
        realizedR: r.realized_r,
        simStatus: r.sim_status,
        simNetR: r.sim_net_r,
        overlapSkipped: Boolean(r.sim_overlap_skipped),
        isSuppressed,
      };
    });
    return computeHumanVetoScorecard(entries);
  }

  getMtdPnlSummary(
    refMs = Date.now(),
    options?: { highVolAtrRiskMult?: number; liveOnly?: boolean }
  ): {
    mtdPnlR: number;
    rawMtdPnlR: number;
    mtdMonthUtc: string;
    mtdLadderMult: 1 | 0.75 | 0.5 | 0.25;
    mtdLadderTier: string;
    closedTradesCount: number;
    basis: "LIVE_MANUAL_ONLY" | "COMBINED_APPROVED_UTC_EXIT";
  } {
    const mtdMonthUtc = new Date(refMs).toISOString().slice(0, 7);
    const highVolMult = options?.highVolAtrRiskMult ?? 0.75;
    const liveOnly = options?.liveOnly === true;

    const rows = this.db
      .prepare(
        liveOnly
          ? `SELECT created_at, decided_at, sim_exit_time, decision, outcome, realized_r, sim_status, sim_net_r, sim_overlap_skipped, payload_json
             FROM dossiers
             WHERE decision = 'APPROVED'
               AND outcome IN ('WIN','LOSS','BREAKEVEN')`
          : `SELECT created_at, decided_at, sim_exit_time, decision, outcome, realized_r, sim_status, sim_net_r, sim_overlap_skipped, payload_json
             FROM dossiers
             WHERE decision = 'APPROVED'
               AND (outcome IN ('WIN','LOSS','BREAKEVEN') OR (sim_status IN ('WIN','LOSS','BREAKEVEN') AND COALESCE(sim_overlap_skipped, 0) = 0))`
      )
      .all() as {
      created_at: number;
      decided_at: number | null;
      sim_exit_time: number | null;
      decision: HumanDecision;
      outcome: TradeOutcome;
      realized_r: number | null;
      sim_status: string | null;
      sim_net_r: number | null;
      sim_overlap_skipped: number | null;
      payload_json: string;
    }[];

    const exitEvents: { exitMs: number; rawR: number; weight: number }[] = [];
    for (const r of rows) {
      const exitMs = r.sim_exit_time ?? r.decided_at ?? r.created_at;
      const exitMonthUtc = new Date(exitMs).toISOString().slice(0, 7);
      if (exitMonthUtc !== mtdMonthUtc) continue;
      const isManual =
        r.outcome === "WIN" || r.outcome === "LOSS" || r.outcome === "BREAKEVEN";
      const rawR = isManual ? r.realized_r ?? 0 : r.sim_net_r ?? 0;

      let weight = 1;
      try {
        const parsed = JSON.parse(r.payload_json) as TradeDossier;
        const tier =
          parsed && typeof parsed.magnetSwept === "string"
            ? classifyTradeRiskTier(parsed)
            : parsed?.riskTier;
        if (tier === "HIGH_VOL_A_PLUS" || (parsed?.atrRatio ?? 1) > 1.65) {
          weight = highVolMult;
        }
      } catch {
        // Ignore malformed legacy payload_json; default to 1.0x weight
      }
      exitEvents.push({ exitMs, rawR, weight });
    }

    exitEvents.sort((a, b) => a.exitMs - b.exitMs);
    const ladder = new MtdDrawdownLadder();
    let rawSum = 0;
    for (const ev of exitEvents) {
      rawSum += ev.rawR;
      const weightedR = ev.rawR * ev.weight;
      ladder.recordClosedTrade(ev.exitMs, weightedR);
    }
    const snapshot = ladder.getRiskMultiplier(refMs);
    const mult: 1 | 0.75 | 0.5 | 0.25 =
      snapshot.mult >= 1
        ? 1
        : snapshot.mult >= 0.75
          ? 0.75
          : snapshot.mult >= 0.5
            ? 0.5
            : 0.25;
    const tier =
      mult === 1
        ? "FULL_1_00X"
        : mult === 0.75
          ? "SOFT_0_75X"
          : mult === 0.5
            ? "HALF_0_50X"
            : "FLOOR_0_25X";

    return {
      mtdPnlR: Number(snapshot.mtdR.toFixed(2)),
      rawMtdPnlR: Number(rawSum.toFixed(2)),
      mtdMonthUtc,
      mtdLadderMult: mult,
      mtdLadderTier: tier,
      closedTradesCount: exitEvents.length,
      basis: liveOnly ? "LIVE_MANUAL_ONLY" : "COMBINED_APPROVED_UTC_EXIT",
    };
  }

  listMt5ShadowFills(limit = 500): Mt5ShadowFillRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, dossier_id, instrument, direction, fill_time, exit_time,
                fill_price, exit_price, spread, commission, slippage, net_r,
                lot_size, notes, created_at
         FROM mt5_shadow_fills
         ORDER BY fill_time DESC
         LIMIT ?`
      )
      .all(limit) as {
      id: string;
      dossier_id: string | null;
      instrument: Instrument;
      direction: "LONG" | "SHORT";
      fill_time: number;
      exit_time: number | null;
      fill_price: number;
      exit_price: number | null;
      spread: number;
      commission: number;
      slippage: number;
      net_r: number | null;
      lot_size: number | null;
      notes: string;
      created_at: number;
    }[];

    return rows.map((r) => ({
      id: r.id,
      dossierId: r.dossier_id,
      instrument: r.instrument,
      direction: r.direction,
      fillTime: r.fill_time,
      exitTime: r.exit_time,
      fillPrice: r.fill_price,
      exitPrice: r.exit_price,
      spread: r.spread,
      commission: r.commission,
      slippage: r.slippage,
      netR: r.net_r,
      lotSize: r.lot_size,
      notes: r.notes,
      createdAt: r.created_at,
    }));
  }

  insertMt5ShadowFills(fills: readonly ParsedShadowFillInput[]): Mt5ShadowFillRecord[] {
    if (fills.length === 0) return [];
    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT INTO mt5_shadow_fills (
        id, dossier_id, instrument, direction, fill_time, exit_time,
        fill_price, exit_price, spread, commission, slippage, net_r,
        lot_size, notes, created_at
      ) VALUES (
        @id, @dossierId, @instrument, @direction, @fillTime, @exitTime,
        @fillPrice, @exitPrice, @spread, @commission, @slippage, @netR,
        @lotSize, @notes, @createdAt
      )
    `);
    const created: Mt5ShadowFillRecord[] = [];
    const tx = this.db.transaction((rows: readonly ParsedShadowFillInput[]) => {
      rows.forEach((f, idx) => {
        const id = `mt5-${f.fillTime}-${now}-${idx}-${Math.random().toString(36).slice(2, 7)}`;
        const rec: Mt5ShadowFillRecord = {
          id,
          dossierId: f.dossierId,
          instrument: f.instrument,
          direction: f.direction,
          fillTime: f.fillTime,
          exitTime: f.exitTime,
          fillPrice: f.fillPrice,
          exitPrice: f.exitPrice,
          spread: f.spread,
          commission: f.commission,
          slippage: f.slippage,
          netR: f.netR,
          lotSize: f.lotSize,
          notes: f.notes,
          createdAt: now,
        };
        stmt.run(rec);
        created.push(rec);
      });
    });
    tx(fills);
    return created;
  }

  deleteMt5ShadowFill(id: string): boolean {
    const info = this.db.prepare("DELETE FROM mt5_shadow_fills WHERE id = ?").run(id);
    return info.changes > 0;
  }

  listLiveFills(limit = 500): LiveFillRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, dossier_id, instrument, direction, status, fill_time, exit_time,
                broker_fill_price, broker_exit_price, broker_spread_usd, broker_commission_usd,
                broker_swap_usd, broker_slippage_usd, broker_net_r, lot_size, notes, created_at
         FROM live_fills
         ORDER BY fill_time DESC
         LIMIT ?`
      )
      .all(limit) as {
      id: string;
      dossier_id: string | null;
      instrument: Instrument;
      direction: "LONG" | "SHORT";
      status: LiveFillStatus;
      fill_time: number;
      exit_time: number | null;
      broker_fill_price: number | null;
      broker_exit_price: number | null;
      broker_spread_usd: number;
      broker_commission_usd: number;
      broker_swap_usd: number;
      broker_slippage_usd: number;
      broker_net_r: number | null;
      lot_size: number | null;
      notes: string;
      created_at: number;
    }[];

    return rows.map((r) => ({
      id: r.id,
      dossierId: r.dossier_id,
      instrument: r.instrument,
      direction: r.direction,
      status: r.status,
      fillTime: r.fill_time,
      exitTime: r.exit_time,
      brokerFillPrice: r.broker_fill_price,
      brokerExitPrice: r.broker_exit_price,
      brokerSpreadUsd: r.broker_spread_usd,
      brokerCommissionUsd: r.broker_commission_usd,
      brokerSwapUsd: r.broker_swap_usd,
      brokerSlippageUsd: r.broker_slippage_usd,
      brokerNetR: r.broker_net_r,
      lotSize: r.lot_size,
      notes: r.notes,
      createdAt: r.created_at,
    }));
  }

  insertLiveFills(fills: readonly ParsedLiveFillInput[]): LiveFillRecord[] {
    if (fills.length === 0) return [];
    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT INTO live_fills (
        id, dossier_id, instrument, direction, status, fill_time, exit_time,
        broker_fill_price, broker_exit_price, broker_spread_usd, broker_commission_usd,
        broker_swap_usd, broker_slippage_usd, broker_net_r, lot_size, notes, created_at
      ) VALUES (
        @id, @dossierId, @instrument, @direction, @status, @fillTime, @exitTime,
        @brokerFillPrice, @brokerExitPrice, @brokerSpreadUsd, @brokerCommissionUsd,
        @brokerSwapUsd, @brokerSlippageUsd, @brokerNetR, @lotSize, @notes, @createdAt
      )
    `);
    const created: LiveFillRecord[] = [];
    const tx = this.db.transaction((rows: readonly ParsedLiveFillInput[]) => {
      rows.forEach((f, idx) => {
        const id = `lf-${f.fillTime}-${now}-${idx}-${Math.random().toString(36).slice(2, 7)}`;
        const rec: LiveFillRecord = {
          id,
          dossierId: f.dossierId,
          instrument: f.instrument,
          direction: f.direction,
          status: f.status,
          fillTime: f.fillTime,
          exitTime: f.exitTime,
          brokerFillPrice: f.brokerFillPrice,
          brokerExitPrice: f.brokerExitPrice,
          brokerSpreadUsd: f.brokerSpreadUsd,
          brokerCommissionUsd: f.brokerCommissionUsd,
          brokerSwapUsd: f.brokerSwapUsd,
          brokerSlippageUsd: f.brokerSlippageUsd,
          brokerNetR: f.brokerNetR,
          lotSize: f.lotSize,
          notes: f.notes,
          createdAt: now,
        };
        stmt.run(rec);
        created.push(rec);
      });
    });
    tx(fills);
    return created;
  }

  deleteLiveFill(id: string): boolean {
    const info = this.db.prepare("DELETE FROM live_fills WHERE id = ?").run(id);
    return info.changes > 0;
  }
}

const globalForStore = globalThis as unknown as { __finageDeskStore?: ThinDeskStore };

export function getDeskStore(): ThinDeskStore {
  if (!globalForStore.__finageDeskStore) {
    globalForStore.__finageDeskStore = new ThinDeskStore(resolveDefaultDbPath());
  }
  return globalForStore.__finageDeskStore;
}
