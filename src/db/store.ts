import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import type {
  Candle,
  HumanDecision,
  Instrument,
  TradeDossier,
  TradeOutcome,
} from "../core/types";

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
      // Keep rolling 90 days (~129,600 1m bars) so multi-week re-analyses reuse cached chunks
      const cutoff = maxTime - 90 * 86_400_000;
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

  updateOutcome(id: string, outcome: TradeOutcome, realizedR: number): TradeDossier | null {
    const info = this.db
      .prepare(`UPDATE dossiers SET outcome = ?, realized_r = ? WHERE id = ?`)
      .run(outcome, Number(realizedR.toFixed(3)), id);
    if (info.changes === 0) return null;
    return this.getDossierById(id);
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
   */
  getJournalStats() {
    const row = this.db
      .prepare(
        `SELECT
          COUNT(*) AS totalDossiers,
          SUM(CASE WHEN decision = 'PENDING' THEN 1 ELSE 0 END) AS pendingCount,
          SUM(CASE WHEN decision = 'APPROVED' THEN 1 ELSE 0 END) AS approvedCount,
          SUM(CASE WHEN decision = 'VETOED' THEN 1 ELSE 0 END) AS vetoedCount,

          SUM(CASE WHEN outcome IN ('WIN','LOSS','BREAKEVEN') THEN 1 ELSE 0 END) AS allClosedTotal,
          SUM(CASE WHEN outcome = 'WIN' THEN 1 ELSE 0 END) AS allClosedWins,
          SUM(CASE WHEN outcome = 'LOSS' THEN 1 ELSE 0 END) AS allClosedLosses,
          COALESCE(SUM(CASE WHEN outcome IN ('WIN','LOSS','BREAKEVEN') THEN realized_r ELSE 0 END), 0) AS allClosedR,

          SUM(CASE WHEN decision = 'APPROVED' AND outcome IN ('WIN','LOSS','BREAKEVEN') THEN 1 ELSE 0 END) AS appTotal,
          SUM(CASE WHEN decision = 'APPROVED' AND outcome = 'WIN' THEN 1 ELSE 0 END) AS appWins,
          SUM(CASE WHEN decision = 'APPROVED' AND outcome = 'LOSS' THEN 1 ELSE 0 END) AS appLosses,
          COALESCE(SUM(CASE WHEN decision = 'APPROVED' AND outcome IN ('WIN','LOSS','BREAKEVEN') THEN realized_r ELSE 0 END), 0) AS appR
        FROM dossiers`
      )
      .get() as Record<string, number | null>;

    const num = (k: string) => Number(row[k] ?? 0);
    const buildSummary = (total: number, wins: number, losses: number, totalR: number) => ({
      total,
      wins,
      losses,
      winRatePct: total > 0 ? Number(((wins / total) * 100).toFixed(1)) : 0,
      totalR: Number(totalR.toFixed(2)),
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
        num("allClosedR")
      ),
      humanApprovedClosed: buildSummary(
        num("appTotal"),
        num("appWins"),
        num("appLosses"),
        num("appR")
      ),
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
