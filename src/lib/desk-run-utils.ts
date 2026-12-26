import type { Instrument, TradeDossier, TradingMode } from "@/core/types";

export type InboxScope = "CURRENT_RUN" | "ALL_HISTORY";

export function profileRunKey(instrument: Instrument, mode: TradingMode): string {
  return `${instrument}:${mode}`;
}

/**
 * Merges newly fetched dossiers ahead of existing SQLite dossiers without duplicates,
 * preserving newest versions of any matching dossier id.
 */
export function mergeDossiersById(
  incoming: readonly TradeDossier[],
  existing: readonly TradeDossier[]
): TradeDossier[] {
  const byId = new Map<string, TradeDossier>();
  for (const d of existing) {
    byId.set(d.id, d);
  }
  for (const d of incoming) {
    byId.set(d.id, d);
  }
  return Array.from(byId.values()).sort((a, b) => b.createdAt - a.createdAt);
}

const SETTLED_MANUAL = new Set(["WIN", "LOSS", "BREAKEVEN"]);

/**
 * Replaces stale unlogged dossiers for a single (instrument, mode) profile with the fresh
 * analyzed batch while preserving manually logged paper outcomes and all other profiles.
 */
export function replaceProfileDossiers(
  incoming: readonly TradeDossier[],
  existing: readonly TradeDossier[],
  instrument: Instrument,
  mode: TradingMode
): TradeDossier[] {
  const incomingIds = new Set(incoming.map((d) => d.id));
  const retained = existing.filter((d) => {
    if (d.instrument !== instrument || d.mode !== mode) return true;
    if (incomingIds.has(d.id)) return true;
    return SETTLED_MANUAL.has(d.outcome);
  });
  return mergeDossiersById(incoming, retained);
}

export function collectActiveRunKeepIds(
  runsMetaByKey: Record<string, { signalIds: ReadonlySet<string> }>
): string[] {
  const out = new Set<string>();
  for (const meta of Object.values(runsMetaByKey)) {
    for (const id of meta.signalIds) {
      out.add(id);
    }
  }
  return Array.from(out);
}

/**
 * Partitions persisted dossiers into all-history for (instrument, mode) vs strictly
 * the signals emitted in the active run (even when that run emitted 0 signals).
 */
export function partitionScopedDossiers(params: {
  dossiers: readonly TradeDossier[];
  instrument: Instrument;
  mode: TradingMode;
  activeRunSignalIds: ReadonlySet<string> | null;
}): {
  allHistory: TradeDossier[];
  currentRun: TradeDossier[];
} {
  const { dossiers, instrument, mode, activeRunSignalIds } = params;
  const allHistory = dossiers.filter(
    (d) => d.instrument === instrument && d.mode === mode
  );
  if (!activeRunSignalIds) {
    return { allHistory, currentRun: allHistory };
  }
  const currentRun = allHistory.filter((d) => activeRunSignalIds.has(d.id));
  return { allHistory, currentRun };
}

export function selectInboxDossiers(params: {
  dossiers: readonly TradeDossier[];
  instrument: Instrument;
  mode: TradingMode;
  activeRunSignalIds: ReadonlySet<string> | null;
  inboxScope: InboxScope;
}): {
  visibleBase: TradeDossier[];
  currentRunCount: number;
  allHistoryCount: number;
} {
  const { allHistory, currentRun } = partitionScopedDossiers({
    dossiers: params.dossiers,
    instrument: params.instrument,
    mode: params.mode,
    activeRunSignalIds: params.activeRunSignalIds,
  });
  const useCurrent = params.activeRunSignalIds !== null && params.inboxScope === "CURRENT_RUN";
  return {
    visibleBase: useCurrent ? currentRun : allHistory,
    currentRunCount: currentRun.length,
    allHistoryCount: allHistory.length,
  };
}
