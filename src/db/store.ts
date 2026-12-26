import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { scoreTradeConviction } from "../core/conviction";
import type {
  AutoApprovePolicy,
  Candle,
  ExitReason,
  HumanDecision,
  Instrument,
  SignalPhysicsAudit,
  TradeDossier,
  TradeOutcome,
} from "../core/types";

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

export class ThinDeskStore {
  private db: Database.Database;

  constructor(dbFile: string) {
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
    this.db = new Database(dbFile);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("busy_timeout = 5000");
    this.migrate();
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
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO candles_cache (instrument, time, open, high, low, close, volume)
      VALUES (@instrument, @time, @open, @high, @low, @close, @volume)
    `);
    const tx = this.db.transaction((rows: readonly Candle[]) => {
      let maxTime = rows[0].time;
      for (const c of rows) {
        if (c.time > maxTime) maxTime = c.time;
        stmt.run({ instrument, ...c });
      }
      // Keep rolling 105 days (~151,200 1m bars) so 90d analyses + 6-10d warmup never prune cached bars
      const cutoff = maxTime - 105 * 86_400_000;
      this.db
        .prepare("DELETE FROM candles_cache WHERE instrument = ? AND time < ?")
        .run(instrument, cutoff);
    });
    tx(candles);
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
    return this.db
      .prepare(
        `SELECT time, open, high, low, close, volume
         FROM candles_cache
         WHERE instrument = ? AND time >= ? AND time <= ?
         ORDER BY time ASC`
      )
      .all(instrument, fromMs, toMsInclusive) as Candle[];
  }

  getCachedSummary(instrument: Instrument): {
    barCount: number;
    firstIso: string | null;
    lastIso: string | null;
    maxTimeMs: number | null;
  } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count, MIN(time) AS minTime, MAX(time) AS maxTime
         FROM candles_cache
         WHERE instrument = ?`
      )
      .get(instrument) as {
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
    this.db
      .prepare(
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
      )
      .run({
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

  updateDecision(id: string, decision: HumanDecision, note?: string): TradeDossier | null {
    const existing = this.getDossierById(id);
    if (!existing) return null;
    // Never clobber an already settled trade back to OPEN/SKIPPED
    if (SETTLED_OUTCOMES.has(existing.outcome)) {
      return existing;
    }

    const now = Date.now();
    const outcome: TradeOutcome = decision === "VETOED" ? "SKIPPED" : "OPEN";
    this.db
      .prepare(
        `UPDATE dossiers
         SET decision = ?, decision_note = ?, decided_at = ?, outcome = ?
         WHERE id = ?`
      )
      .run(decision, note ?? null, now, outcome, id);
    return this.getDossierById(id);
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
      (policy === "AUTO_A_PLUS_A" || (policy === "AUTO_A_PLUS_ONLY" && grade === "A+" && (score ?? 0) >= 80));

    if (canAutoApprove) {
      const note = `Auto-Approved (Grade ${grade} • Score ${score}/100)`;
      if (existing.decision === "APPROVED" && existing.decisionNote === note) {
        return { dossier: existing, changed: false };
      }
      return { dossier: this.updateDecision(id, "APPROVED", note), changed: true };
    }

    if (rec === "AUTO_VETO") {
      const note = `Auto-Vetoed (Grade ${grade} / Low Conviction)`;
      if (existing.decision === "VETOED" && existing.decisionNote === note) {
        return { dossier: existing, changed: false };
      }
      return { dossier: this.updateDecision(id, "VETOED", note), changed: true };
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
    this.db
      .prepare(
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
      )
      .run(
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
    const r = this.db
      .prepare(
        `SELECT decision, decision_note, decided_at, outcome, realized_r, payload_json
         FROM dossiers WHERE id = ?`
      )
      .get(id) as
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
    };
  }
}

const globalForStore = globalThis as unknown as { __finageDeskStore?: ThinDeskStore };

export function getDeskStore(): ThinDeskStore {
  if (!globalForStore.__finageDeskStore) {
    globalForStore.__finageDeskStore = new ThinDeskStore(resolveDefaultDbPath());
  }
  return globalForStore.__finageDeskStore;
}
