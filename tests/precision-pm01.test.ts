import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { PRODUCTION_PROFILES, resolveScalpProfile } from "../src/core/production-profiles";
import { createPrecisionResearchEngine } from "../src/core/precision/engine";
import { recordPrecisionResearchTrade, setPrecisionCooldown } from "../src/core/precision/state";
import type { PrecisionRuntimeState } from "../src/core/precision/types";

const root = process.cwd();
const context = (observedAtMs: number) => ({ instrument: "XAUUSD" as const, observedAtMs, availableClosedBars: 0 });

describe("Precision PM-01 independent research namespace", () => {
  it("leaves the current Classic production default and V4.5 profile resolution unchanged", () => {
    assert.equal(PRODUCTION_PROFILES["XAUUSD:SCALP"].overrides.scalpModel, "V4_MULTI_PLAYBOOK_5M");
    assert.equal(resolveScalpProfile("XAUUSD").overrides.scalpModel, "V4_MULTI_PLAYBOOK_5M");
    assert.equal(resolveScalpProfile("XAUUSD", "V4_5_COMPOUNDER").overrides.scalpModel, "V4_5_COMPOUNDER");
  });

  it("initializes independently and safely returns NO_TRADE without a signal", () => {
    const engine = createPrecisionResearchEngine();
    const state = engine.initialize("unit");
    assert.equal(state.mode, "PRECISION");
    assert.notEqual(state, engine.initialize("unit"));
    assert.notEqual(state.positions, engine.initialize("unit").positions);
  });

  it("returns the explicit no-strategy decision and creates no signal or execution request", () => {
    const engine = createPrecisionResearchEngine();
    const result = engine.evaluate(context(Date.UTC(2026, 11, 29, 12)), engine.initialize("unit"));
    assert.equal(result.decision.action, "NO_TRADE");
    assert.equal(result.decision.reason, "PRECISION_STRATEGY_NOT_CONFIGURED");
    assert.equal(result.decision.signalId, null);
    assert.equal(result.setup, null);
    assert.equal(result.executionRequest, null);
    assert.equal(result.risk.allowed, false);
    assert.equal(result.state.metrics.signals, 0);
    assert.equal(result.state.metrics.trades, 0);
  });

  it("has no dependency path from Precision into Classic engine, runtime or persistence", () => {
    const dir = path.join(root, "src/core/precision");
    const sources = fs.readdirSync(dir).filter((name) => name.endsWith(".ts")).map((name) => fs.readFileSync(path.join(dir, name), "utf8")).join("\n");
    assert.doesNotMatch(sources, /from ["'][^"']*(?:core\/engine|server\/runtime|db\/store|portfolio-risk|psychology-guard)["']/);
  });

  it("rejects a Classic-shaped state passed across the Precision boundary", () => {
    const engine = createPrecisionResearchEngine();
    const classicState = { mode: "SCALP", namespaceId: "classic", nextSequence: 1 } as unknown as PrecisionRuntimeState;
    assert.throws(() => engine.evaluate(context(1000), classicState), /PRECISION_STATE_NAMESPACE_MISMATCH/);
  });

  it("keeps Classic-like state unchanged when Precision state advances", () => {
    const precision = createPrecisionResearchEngine().initialize("isolated");
    const classicLike = Object.freeze({ dailyTradeCount: 2, dailyLossR: -1, cooldownUntilMs: null, positions: Object.freeze({ classic: "open" }) });
    const next = recordPrecisionResearchTrade(precision, {
      openedAtMs: Date.UTC(2026, 11, 29, 12), closedAtMs: Date.UTC(2026, 11, 29, 12, 5),
      direction: "LONG", initialRiskR: 1, netR: -1,
    });
    assert.deepEqual(classicLike, { dailyTradeCount: 2, dailyLossR: -1, cooldownUntilMs: null, positions: { classic: "open" } });
    assert.notEqual(next.positions, classicLike.positions);
    assert.equal(precision.metrics.trades, 0);
  });

  it("keeps daily trade and loss counters local to the Precision state", () => {
    const a = createPrecisionResearchEngine().initialize("daily");
    const b = createPrecisionResearchEngine().initialize("other");
    const nextA = recordPrecisionResearchTrade(a, { openedAtMs: 1000, closedAtMs: 2000, direction: "LONG", initialRiskR: 1, netR: -1 });
    assert.equal(nextA.dailyTradeCount, 1);
    assert.equal(nextA.dailyLossR, -1);
    assert.equal(b.dailyTradeCount, 0);
    assert.equal(b.dailyLossR, 0);
  });

  it("keeps cooldowns local to the Precision state", () => {
    const a = createPrecisionResearchEngine().initialize("cooldown");
    const b = createPrecisionResearchEngine().initialize("other");
    const nextA = setPrecisionCooldown(a, 2000);
    assert.equal(nextA.cooldownUntilMs, 2000);
    assert.equal(a.cooldownUntilMs, null);
    assert.equal(b.cooldownUntilMs, null);
  });

  it("keeps positions and trade history local to the Precision state", () => {
    const a = createPrecisionResearchEngine().initialize("positions");
    const b = createPrecisionResearchEngine().initialize("other");
    const nextA = recordPrecisionResearchTrade(a, { openedAtMs: 1000, closedAtMs: 2000, direction: "SHORT", initialRiskR: 1, netR: 0.5 });
    assert.equal(Object.keys(nextA.positions).length, 1);
    assert.equal(nextA.tradeHistory.length, 1);
    assert.equal(Object.keys(b.positions).length, 0);
    assert.equal(b.tradeHistory.length, 0);
  });

  it("namespaces identifiers away from historical Classic IDs", () => {
    const state = createPrecisionResearchEngine().initialize("ids");
    const result = createPrecisionResearchEngine().evaluate(context(1000), state);
    assert.match(result.decision.id, /^PRECISION:ids:DECISION:/);
    assert.doesNotMatch(result.decision.id, /^DOS_/);
    const tradeState = recordPrecisionResearchTrade(state, { openedAtMs: 1000, closedAtMs: 2000, direction: "LONG", initialRiskR: 1, netR: 1 });
    assert.match(tradeState.tradeHistory[0].id, /^PRECISION:ids:TRADE:/);
    assert.match(tradeState.tradeHistory[0].positionId, /^PRECISION:ids:POSITION:/);
  });

  it("isolates two Precision instances in either execution order", () => {
    const engine = createPrecisionResearchEngine();
    const run = (order: readonly ("A" | "B")[]) => {
      const states = { A: engine.initialize("A"), B: engine.initialize("B") };
      const output: Record<"A" | "B", string[]> = { A: [], B: [] };
      for (const key of order) {
        const result = engine.evaluate(context(Date.UTC(2026, 11, 29, key === "A" ? 8 : 9)), states[key]);
        states[key] = result.state;
        output[key].push(`${result.decision.id}|${result.decision.action}|${result.state.metrics.decisions}`);
      }
      return output;
    };
    const first = run(["A", "B", "A", "B"]);
    const reversed = run(["B", "A", "B", "A"]);
    assert.deepEqual(first, reversed);
    assert.match(first.A[1], /^PRECISION:A:DECISION:2\|NO_TRADE\|2$/);
    assert.match(first.B[1], /^PRECISION:B:DECISION:2\|NO_TRADE\|2$/);
    assert.equal(first.A.some((x) => x.startsWith("DOS_")), false);
  });

  it("keeps B0 historical cache identities, outcomes and R totals intact", () => {
    const zero = JSON.parse(fs.readFileSync(path.join(root, "data/audit/auto-loop/cache/canonical_B0_ZERO_COST.json"), "utf8")) as { trades: { outcome: string; netR: number }[] };
    const stress = JSON.parse(fs.readFileSync(path.join(root, "data/audit/auto-loop/cache/canonical_B0_STRESS_COST.json"), "utf8")) as { trades: { netR: number }[] };
    assert.equal(zero.trades.length, 336);
    assert.equal(zero.trades.filter((x) => x.outcome === "WIN").length, 166);
    assert.equal(zero.trades.filter((x) => x.outcome === "LOSS").length, 169);
    assert.equal(zero.trades.filter((x) => x.outcome === "BREAKEVEN").length, 1);
    assert.equal(Number(zero.trades.reduce((sum, x) => sum + x.netR, 0).toFixed(2)), 36.84);
    assert.equal(stress.trades.length, 318);
    assert.equal(Number(stress.trades.reduce((sum, x) => sum + x.netR, 0).toFixed(2)), 10.57);
  });
});
