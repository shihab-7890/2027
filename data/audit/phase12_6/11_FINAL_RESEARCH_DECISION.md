# Final research decision

## Decision

**B. NO_JUSTIFIED_NEW_RESEARCH_DIRECTION**

No genuinely unexplored mechanism passes all mandatory candidate gates. The research history covers trend pullbacks and continuation, liquidity sweep/reversal, breakout/retest and accepted expansion, session and opening behavior, pending/frequency policy, entry quality, and regime routing. The most distinct existing setup is the Phase 12 Opening Momentum reconstruction. It is already tested on development observations, misses the 60% gross WR target, falls to PF1.38 at $0.25/oz and PF1.03 at $0.57/oz, and cannot be independently validated while Phase 12.5 quote/cost/fill evidence blockers remain unresolved.

## Required owner report

| Item | Result |
|---|---|
| Original objectives verified | YES for core quality targets; daily-frequency history conflict documented in `01`. |
| Historical experiments inventoried | 126 registry records; one record groups a documented 96-configuration Phase 02 sweep. Repeated controls/cost arms are retained and identified. |
| Rejected / non-advanced directions identified | 18 grouped entries in `04`: 13 explicit reject/quarantine statuses and 5 inconclusive, no-impact, evidence-gap, or frozen-validation statuses. |
| Duplicate research directions identified | 11 mechanism families in `05`. |
| Genuinely independent new candidates | 0. |
| Candidates passing every gate | 0. |
| Recommended hypothesis | NONE. |
| Accuracy improved during this phase | NO — NOT TESTED. |
| New backtests executed | 0. |
| Parameter optimization performed | NO. |
| Strategy logic changed | NO. |
| Production behavior changed | NO. |
| Broker integration performed | NO. |
| Reserved data accessed | NO. |
| Phase 13 initiated | NO. |
| Phase 12.5 engineering blockers | DEFERRED, NOT RESOLVED. |
| Final decision | B. NO_JUSTIFIED_NEW_RESEARCH_DIRECTION. |

## Exact next action

Stop historical strategy research and wait for sufficient independent validation data. The Phase 12.5 decision prohibits beginning forward collection until its measurement blockers are resolved and reviewed. This Phase 12.6 package does not initiate that remediation, data collection, Phase 13, or another research phase.

## Evidence

The frozen B0/E02/Opening Momentum figures match the binding Phase 12.6 references. Phase 12 decided **C. NO_RELIABLE_PRE_ENTRY_DIFFERENCE**; Phase 12.5 decided **B. ENGINEERING_REMEDIATION_REQUIRED** and explicitly states the cost/fill evidence path is not end-to-end ready. Phase 10C/11's E02 paired interval crosses zero and BH-adjusted p=0.1439; Phase 11 regime and entry gates do not improve results; P4 had zero qualifying signals. Phase 12's Opening Momentum reconstruction is below the gross 60% WR goal and below cost-adjusted PF1.50 at both specified cost levels.

Reproduction and archive integrity commands are in `10_RESEARCH_INTEGRITY_CHECK.md`. Await explicit owner approval before any work beyond this audit.
