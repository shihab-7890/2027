"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, FileUp, Loader2, Plus, Trash2 } from "lucide-react";
import type { Direction, Instrument } from "@/core/types";
import type {
  HumanVetoScorecard,
  LiveDriftSummary,
  LiveFillRecord,
  LiveFillStatus,
} from "@/core/phase4-reconciliation";

interface ReconcileApiPayload {
  fills: LiveFillRecord[];
  summary: LiveDriftSummary;
  humanVetoScorecard?: HumanVetoScorecard;
  insertedCount?: number;
  parseErrors?: string[];
  error?: string;
}

const SAMPLE_HEADER =
  "dossierId,instrument,direction,status,fillTime,exitTime,brokerFillPrice,brokerExitPrice,brokerSpreadUsd,brokerCommissionUsd,brokerSwapUsd,brokerSlippageUsd,brokerNetR,lotSize,notes";

export function ShadowReconcilePanel() {
  const [data, setData] = useState<ReconcileApiPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showImport, setShowImport] = useState<"NONE" | "MANUAL" | "CSV">("NONE");

  const [csvText, setCsvText] = useState("");
  const [form, setForm] = useState({
    dossierId: "",
    instrument: "XAUUSD" as Instrument,
    direction: "LONG" as Direction,
    status: "FILLED" as LiveFillStatus,
    fillTime: "",
    brokerFillPrice: "",
    brokerExitPrice: "",
    brokerSpreadUsd: "0.12",
    brokerCommissionUsd: "0.07",
    brokerSwapUsd: "0.00",
    brokerSlippageUsd: "0.00",
    brokerNetR: "",
    lotSize: "0.01",
    notes: "",
  });

  const loadFills = useCallback(async () => {
    try {
      const res = await fetch("/api/reconcile/fills");
      if (!res.ok) return;
      const json = (await res.json()) as ReconcileApiPayload;
      setData(json);
    } catch {
      // Quiet retry via manual action
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setForm((prev) => (prev.fillTime ? prev : { ...prev, fillTime: new Date().toISOString().slice(0, 16) }));
    void loadFills();
  }, [loadFills]);

  async function handleCsvSubmit() {
    if (!csvText.trim() || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/reconcile/fills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ csvText }),
      });
      const json = (await res.json()) as ReconcileApiPayload;
      if (!res.ok) {
        setError(json.error ?? "CSV import failed.");
        return;
      }
      setData(json);
      setCsvText("");
      setShowImport("NONE");
      const warnSuffix =
        json.parseErrors && json.parseErrors.length > 0
          ? ` (${json.parseErrors.length} skipped row(s))`
          : "";
      setNotice(`Imported ${json.insertedCount ?? 0} live fill record(s)${warnSuffix}.`);
    } catch {
      setError("Network error while importing CSV.");
    } finally {
      setBusy(false);
    }
  }

  async function handleFileUpload(file: File | null) {
    if (!file) return;
    const text = await file.text();
    setCsvText(text);
    setShowImport("CSV");
  }

  async function handleManualSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/reconcile/fills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fill: {
            dossierId: form.dossierId || undefined,
            instrument: form.instrument,
            direction: form.direction,
            status: form.status,
            fillTime: form.fillTime,
            brokerFillPrice:
              form.status === "FILLED" && form.brokerFillPrice
                ? Number(form.brokerFillPrice)
                : undefined,
            brokerExitPrice: form.brokerExitPrice ? Number(form.brokerExitPrice) : undefined,
            brokerSpreadUsd: Number(form.brokerSpreadUsd) || 0,
            brokerCommissionUsd: Number(form.brokerCommissionUsd) || 0,
            brokerSwapUsd: Number(form.brokerSwapUsd) || 0,
            brokerSlippageUsd: Number(form.brokerSlippageUsd) || 0,
            brokerNetR: form.brokerNetR !== "" ? Number(form.brokerNetR) : undefined,
            lotSize: form.lotSize !== "" ? Number(form.lotSize) : undefined,
            notes: form.notes,
          },
        }),
      });
      const json = (await res.json()) as ReconcileApiPayload;
      if (!res.ok) {
        setError(json.error ?? "Failed to save live fill.");
        return;
      }
      setData(json);
      setShowImport("NONE");
      setForm((prev) => ({
        ...prev,
        dossierId: "",
        brokerFillPrice: "",
        brokerExitPrice: "",
        brokerNetR: "",
        notes: "",
      }));
      setNotice("Saved broker fill record and updated rolling drift metrics.");
    } catch {
      setError("Network error while saving live fill.");
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(id: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/reconcile/fills?id=${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      const json = (await res.json()) as ReconcileApiPayload;
      if (!res.ok) {
        setError(json.error ?? "Failed to remove fill.");
        return;
      }
      setData(json);
    } catch {
      setError("Network error while removing fill.");
    } finally {
      setBusy(false);
    }
  }

  const summary = data?.summary;
  const verdictBadge =
    summary?.verdict === "ON_MODEL"
      ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
      : summary?.verdict === "WARN_DRIFT"
        ? "border-amber-500/60 bg-amber-500/20 text-amber-200"
        : summary?.verdict === "SAMPLE_SMALL"
          ? "border-sky-500/40 bg-sky-500/15 text-sky-200"
          : "border-zinc-700 bg-zinc-900 text-zinc-400";

  return (
    <section
      data-testid="shadow-reconcile-panel"
      className="scroll-mt-24 space-y-4 rounded-xl border border-zinc-800 bg-zinc-950/85 p-3.5 sm:p-4 md:p-5"
    >
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-zinc-100">
              Live Broker Reconciliation — Model vs. Broker Drift
            </h2>
            <span className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${verdictBadge}`}>
              {summary?.verdict ?? "EMPTY"}
            </span>
          </div>
          <p className="text-xs text-zinc-400">
            {summary?.verdictDetail ??
              "Match Raw ECN fills against simulated desk trades (±5m or Dossier ID) before stepping risk above 0.25%."}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowImport((prev) => (prev === "MANUAL" ? "NONE" : "MANUAL"))}
            className="flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-zinc-500"
          >
            <Plus className="h-3.5 w-3.5" />
            Log Fill
          </button>
          <button
            type="button"
            onClick={() => setShowImport((prev) => (prev === "CSV" ? "NONE" : "CSV"))}
            className="flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-semibold text-emerald-200 transition hover:bg-emerald-500/25"
          >
            <FileUp className="h-3.5 w-3.5" />
            Import CSV
          </button>
        </div>
      </div>

      {/* Automatic Amber Drift Warning (Rolling 20-Trade Cost > $0.35 or Missed > 15%) */}
      {summary?.amberWarning && (
        <div
          role="alert"
          data-testid="live-drift-amber-warning"
          className="flex items-start gap-2 rounded-lg border border-amber-500/55 bg-amber-500/15 px-3 py-2 text-xs text-amber-100"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <div className="space-y-0.5">
            <div className="font-semibold text-amber-200">Broker Drift Warning — Hold at Micro-Lot Risk</div>
            <p className="text-[11px] text-amber-100/90">{summary.warningReasons.join(" ")}</p>
          </div>
        </div>
      )}

      {/* Rolling Drift Metrics Strip */}
      <div className="grid grid-cols-2 gap-3 border-y border-zinc-800/80 py-3 font-mono text-xs tabular-nums sm:grid-cols-3 lg:grid-cols-5">
        <div>
          <div className="text-[10px] uppercase tracking-wider text-zinc-500">Matched Trades</div>
          <div className="mt-0.5 text-base font-bold text-zinc-100">
            {summary ? `${summary.matchedTrades}/${summary.totalLoggedFills}` : "—"}
          </div>
          <div className="text-[10px] text-zinc-500">
            {summary ? `${summary.filledCount} filled · ${summary.missedLoggedCount} miss` : "±5m / ID"}
          </div>
        </div>
        <div>
          <div className="text-[10px] uppercase tracking-wider text-zinc-500">Avg Entry Slip</div>
          <div
            className={`mt-0.5 text-base font-bold ${
              summary?.avgEntrySlippageUsd === null || summary?.avgEntrySlippageUsd === undefined
                ? "text-zinc-400"
                : summary.avgEntrySlippageUsd > 0.2
                  ? "text-rose-400"
                  : summary.avgEntrySlippageUsd > 0.08
                    ? "text-amber-300"
                    : "text-emerald-400"
            }`}
          >
            {summary?.avgEntrySlippageUsd !== null && summary?.avgEntrySlippageUsd !== undefined
              ? `${summary.avgEntrySlippageUsd >= 0 ? "+" : ""}$${summary.avgEntrySlippageUsd.toFixed(2)}/oz`
              : "—"}
          </div>
          <div className="text-[10px] text-zinc-500">
            {summary?.avgSpreadUsd !== null && summary?.avgSpreadUsd !== undefined
              ? `Spr $${summary.avgSpreadUsd.toFixed(2)} · Comm $${(summary.avgCommissionUsd ?? 0).toFixed(2)}`
              : "Broker vs Sim"}
          </div>
        </div>
        <div>
          <div className="text-[10px] uppercase tracking-wider text-zinc-500">All-In Cost ($/oz)</div>
          <div
            className={`mt-0.5 text-base font-bold ${
              summary?.avgAllInCostUsdPerOz === null || summary?.avgAllInCostUsdPerOz === undefined
                ? "text-zinc-400"
                : summary.avgAllInCostUsdPerOz > 0.35
                  ? "text-amber-300"
                  : "text-emerald-400"
            }`}
          >
            {summary?.avgAllInCostUsdPerOz !== null && summary?.avgAllInCostUsdPerOz !== undefined
              ? `$${summary.avgAllInCostUsdPerOz.toFixed(2)}/oz`
              : "—"}
          </div>
          <div className="text-[10px] text-zinc-500">
            Ref: $0.25 ECN · $0.57 Stress
          </div>
        </div>
        <div>
          <div className="text-[10px] uppercase tracking-wider text-zinc-500">Missed Signal %</div>
          <div
            className={`mt-0.5 text-base font-bold ${
              summary?.missedSignalPct === null || summary?.missedSignalPct === undefined
                ? "text-zinc-400"
                : summary.missedSignalPct > 15
                  ? "text-amber-300"
                  : "text-emerald-400"
            }`}
          >
            {summary?.missedSignalPct !== null && summary?.missedSignalPct !== undefined
              ? `${summary.missedSignalPct.toFixed(1)}%`
              : "—"}
          </div>
          <div className="text-[10px] text-zinc-500">Alert threshold &gt; 15%</div>
        </div>
        <div className="col-span-2 sm:col-span-1">
          <div className="text-[10px] uppercase tracking-wider text-zinc-500">Cumul. R Delta</div>
          <div
            className={`mt-0.5 text-base font-bold ${
              summary?.cumulativeRDelta === null || summary?.cumulativeRDelta === undefined
                ? "text-zinc-400"
                : summary.cumulativeRDelta >= -0.25
                  ? "text-emerald-400"
                  : "text-rose-400"
            }`}
          >
            {summary?.cumulativeRDelta !== null && summary?.cumulativeRDelta !== undefined
              ? `${summary.cumulativeRDelta >= 0 ? "+" : ""}${summary.cumulativeRDelta.toFixed(2)}R`
              : "—"}
          </div>
          <div className="text-[10px] text-zinc-500">Broker − Sim Net R</div>
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
          <span>{notice}</span>
        </div>
      )}

      {/* CSV Paste / File Import */}
      {showImport === "CSV" && (
        <div className="space-y-2.5 rounded-lg border border-zinc-800 bg-zinc-900/60 p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-zinc-200">Paste Broker Fill CSV or Choose File</span>
            <label className="cursor-pointer rounded border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-[11px] text-zinc-300 hover:border-zinc-500">
              Choose .csv
              <input
                type="file"
                accept=".csv,text/csv"
                className="hidden"
                onChange={(e) => void handleFileUpload(e.target.files?.[0] ?? null)}
              />
            </label>
          </div>
          <p className="break-all font-mono text-[10px] text-zinc-500">Header: {SAMPLE_HEADER}</p>
          <textarea
            value={csvText}
            onChange={(e) => setCsvText(e.target.value)}
            rows={5}
            placeholder={`${SAMPLE_HEADER}\n,XAUUSD,LONG,FILLED,2026-12-18T08:15:00Z,2026-12-18T09:10:00Z,4002.12,4008.90,0.12,0.07,0.00,0.04,1.19,0.01,Raw ECN fill`}
            className="w-full rounded-md border border-zinc-700 bg-zinc-950 p-2 font-mono text-[11px] text-zinc-100 placeholder:text-zinc-600 focus:border-emerald-500 focus:outline-none"
          />
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowImport("NONE")}
              className="rounded-md px-3 py-1.5 text-zinc-400 hover:text-zinc-200"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy || !csvText.trim()}
              onClick={() => void handleCsvSubmit()}
              className="flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Import &amp; Reconcile
            </button>
          </div>
        </div>
      )}

      {/* Manual Single Fill Form */}
      {showImport === "MANUAL" && (
        <form
          onSubmit={(e) => void handleManualSubmit(e)}
          className="grid grid-cols-2 gap-2.5 rounded-lg border border-zinc-800 bg-zinc-900/60 p-3 text-xs sm:grid-cols-4"
        >
          <label className="space-y-1">
            <span className="text-[10px] text-zinc-500">Status</span>
            <select
              value={form.status}
              onChange={(e) => setForm((p) => ({ ...p, status: e.target.value as LiveFillStatus }))}
              className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-zinc-100"
            >
              <option value="FILLED">FILLED</option>
              <option value="MISSED">MISSED</option>
              <option value="MANUAL_SKIP">MANUAL_SKIP</option>
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-[10px] text-zinc-500">Dossier ID (opt.)</span>
            <input
              type="text"
              value={form.dossierId}
              onChange={(e) => setForm((p) => ({ ...p, dossierId: e.target.value }))}
              placeholder="Auto ±5m"
              className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-zinc-100"
            />
          </label>
          <label className="space-y-1">
            <span className="text-[10px] text-zinc-500">Instrument</span>
            <select
              value={form.instrument}
              onChange={(e) => setForm((p) => ({ ...p, instrument: e.target.value as Instrument }))}
              className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-zinc-100"
            >
              <option value="XAUUSD">XAUUSD</option>
              <option value="BTCUSD">BTCUSD</option>
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-[10px] text-zinc-500">Direction</span>
            <select
              value={form.direction}
              onChange={(e) => setForm((p) => ({ ...p, direction: e.target.value as Direction }))}
              className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-zinc-100"
            >
              <option value="LONG">LONG</option>
              <option value="SHORT">SHORT</option>
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-[10px] text-zinc-500">Time (UTC)</span>
            <input
              type="datetime-local"
              required
              value={form.fillTime}
              onChange={(e) => setForm((p) => ({ ...p, fillTime: e.target.value }))}
              className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-zinc-100"
            />
          </label>
          <label className="space-y-1">
            <span className="text-[10px] text-zinc-500">
              Fill Price {form.status === "FILLED" ? "*" : "(n/a)"}
            </span>
            <input
              type="number"
              step="any"
              required={form.status === "FILLED"}
              disabled={form.status !== "FILLED"}
              value={form.brokerFillPrice}
              onChange={(e) => setForm((p) => ({ ...p, brokerFillPrice: e.target.value }))}
              className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-zinc-100 disabled:opacity-40"
            />
          </label>
          <label className="space-y-1">
            <span className="text-[10px] text-zinc-500">Spread ($/oz)</span>
            <input
              type="number"
              step="any"
              value={form.brokerSpreadUsd}
              onChange={(e) => setForm((p) => ({ ...p, brokerSpreadUsd: e.target.value }))}
              className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-zinc-100"
            />
          </label>
          <label className="space-y-1">
            <span className="text-[10px] text-zinc-500">Comm ($/oz)</span>
            <input
              type="number"
              step="any"
              value={form.brokerCommissionUsd}
              onChange={(e) => setForm((p) => ({ ...p, brokerCommissionUsd: e.target.value }))}
              className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-zinc-100"
            />
          </label>
          <label className="space-y-1">
            <span className="text-[10px] text-zinc-500">Swap ($/oz)</span>
            <input
              type="number"
              step="any"
              value={form.brokerSwapUsd}
              onChange={(e) => setForm((p) => ({ ...p, brokerSwapUsd: e.target.value }))}
              className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-zinc-100"
            />
          </label>
          <label className="space-y-1">
            <span className="text-[10px] text-zinc-500">Broker Net R</span>
            <input
              type="number"
              step="any"
              value={form.brokerNetR}
              onChange={(e) => setForm((p) => ({ ...p, brokerNetR: e.target.value }))}
              className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-zinc-100"
            />
          </label>
          <label className="col-span-2 space-y-1">
            <span className="text-[10px] text-zinc-500">Notes</span>
            <input
              type="text"
              value={form.notes}
              onChange={(e) => setForm((p) => ({ ...p, notes: e.target.value }))}
              placeholder="e.g. Raw ECN fill, requote, manual skip"
              className="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono text-zinc-100"
            />
          </label>
          <div className="col-span-2 flex items-center justify-end gap-2 sm:col-span-4">
            <button
              type="button"
              onClick={() => setShowImport("NONE")}
              className="rounded-md px-3 py-1.5 text-zinc-400 hover:text-zinc-200"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy}
              className="flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Save Fill
            </button>
          </div>
        </form>
      )}

      {/* Side-by-Side Comparison Table */}
      {loading ? (
        <div className="flex items-center gap-2 py-4 text-xs text-zinc-400">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading saved live fills…
        </div>
      ) : !summary || summary.rows.length === 0 ? (
        <div className="rounded-lg border border-dashed border-zinc-800 px-4 py-6 text-center text-xs text-zinc-500">
          No live broker fills logged yet. Use <strong className="text-zinc-300">Log Fill</strong> or{" "}
          <strong className="text-zinc-300">Import CSV</strong> to audit real Raw ECN execution vs. the{" "}
          <strong className="text-zinc-300">$0.25/oz</strong> model.
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[740px] border-collapse font-mono text-[11px] tabular-nums">
            <thead>
              <tr className="border-b border-zinc-800 text-left text-[10px] uppercase tracking-wider text-zinc-500">
                <th className="py-2 pr-3">Time UTC</th>
                <th className="py-2 pr-3">Status</th>
                <th className="py-2 pr-3">Side / Pair</th>
                <th className="py-2 pr-3 text-right">Broker</th>
                <th className="py-2 pr-3 text-right">Model</th>
                <th className="py-2 pr-3 text-right">All-In $/oz</th>
                <th className="py-2 pr-3 text-right">Broker R</th>
                <th className="py-2 pr-3 text-right">Sim R</th>
                <th className="py-2 pr-3 text-right">ΔR</th>
                <th className="py-2 pr-3">Match</th>
                <th className="py-2 text-right">Del</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/70">
              {summary.rows.map((row) => (
                <tr key={row.fill.id} className="hover:bg-zinc-900/50">
                  <td className="py-2 pr-3 text-zinc-300">
                    {new Date(row.fill.fillTime).toISOString().slice(5, 16).replace("T", " ")}Z
                  </td>
                  <td className="py-2 pr-3">
                    <span
                      className={`rounded border px-1.5 py-0.5 text-[9px] font-semibold ${
                        row.fill.status === "FILLED"
                          ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                          : row.fill.status === "MISSED"
                            ? "border-amber-500/40 bg-amber-500/10 text-amber-200"
                            : "border-zinc-700 bg-zinc-900 text-zinc-400"
                      }`}
                    >
                      {row.fill.status}
                    </span>
                  </td>
                  <td className="py-2 pr-3">
                    <span
                      className={
                        row.fill.direction === "LONG"
                          ? "font-semibold text-emerald-400"
                          : "font-semibold text-rose-400"
                      }
                    >
                      {row.fill.direction}
                    </span>{" "}
                    <span className="text-zinc-300">{row.fill.instrument}</span>
                  </td>
                  <td className="py-2 pr-3 text-right text-zinc-100">
                    {row.fill.brokerFillPrice !== null ? row.fill.brokerFillPrice.toFixed(2) : "—"}
                  </td>
                  <td className="py-2 pr-3 text-right text-zinc-400">
                    {row.matched ? row.matched.entryPrice.toFixed(2) : "—"}
                  </td>
                  <td
                    className={`py-2 pr-3 text-right ${
                      row.allInCostUsdPerOz === null
                        ? "text-zinc-500"
                        : row.allInCostUsdPerOz > 0.35
                          ? "text-amber-300"
                          : "text-emerald-400"
                    }`}
                  >
                    {row.allInCostUsdPerOz !== null ? `$${row.allInCostUsdPerOz.toFixed(2)}` : "—"}
                  </td>
                  <td className="py-2 pr-3 text-right text-zinc-100">
                    {row.fill.brokerNetR !== null
                      ? `${row.fill.brokerNetR >= 0 ? "+" : ""}${row.fill.brokerNetR.toFixed(2)}R`
                      : "—"}
                  </td>
                  <td className="py-2 pr-3 text-right text-zinc-400">
                    {row.matched?.netR !== null && row.matched?.netR !== undefined
                      ? `${row.matched.netR >= 0 ? "+" : ""}${row.matched.netR.toFixed(2)}R`
                      : "—"}
                  </td>
                  <td
                    className={`py-2 pr-3 text-right font-semibold ${
                      row.netRDelta === null
                        ? "text-zinc-500"
                        : row.netRDelta >= 0
                          ? "text-emerald-400"
                          : "text-rose-400"
                    }`}
                  >
                    {row.netRDelta !== null
                      ? `${row.netRDelta >= 0 ? "+" : ""}${row.netRDelta.toFixed(2)}R`
                      : "—"}
                  </td>
                  <td className="py-2 pr-3 text-[10px] text-zinc-400">
                    {row.matchType === "DOSSIER_ID"
                      ? "ID"
                      : row.matchType === "TIMESTAMP_WINDOW"
                        ? "±5m"
                        : "UNMATCHED"}
                  </td>
                  <td className="py-2 text-right">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleDelete(row.fill.id)}
                      aria-label="Delete live fill"
                      className="rounded p-1 text-zinc-500 transition hover:bg-zinc-800 hover:text-rose-300 disabled:opacity-40"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
