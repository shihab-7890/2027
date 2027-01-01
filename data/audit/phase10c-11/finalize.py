"""Build final reports and manifest after all replay/validation scripts complete."""
import csv,hashlib,json,shutil,zipfile
from collections import defaultdict
from pathlib import Path
ROOT=Path(__file__).resolve().parent
def read(name):return list(csv.DictReader((ROOT/name).open()))
def write(name,rows,fields=None):
    fields=fields or (list(rows[0]) if rows else [])
    with (ROOT/name).open('w',newline='') as f:
        w=csv.DictWriter(f,fieldnames=fields);w.writeheader();w.writerows(rows)
def md(name,text):(ROOT/name).write_text(text)
comparison=read('03_SELECTIVE_PENDING_RESULTS.csv');by={x['experimentId']:x for x in comparison}
monthly=read('11_MONTHLY_COMPARISON.csv');daily=read('12_DAILY_SIGNAL_COMPARISON.csv');trades=read('19_COMPLETE_TRADE_LEDGERS.csv');matched=read('14_MATCHED_TRADE_DIFFERENCES.csv');stats=read('statistical-results.csv');p4=json.loads((ROOT/'p4-summary.json').read_text())
baseline=by['E00'];best=by['E02'];r10=by['E01']
e04=by['E04'];e05=by['E05']
write('10_ALL_EXPERIMENT_COMPARISON.csv',comparison)
write('06_ENTRY_QUALITY_RESULTS.csv',[x for x in comparison if x['experimentId'] in ('E00','E05','E09','E10','E11')])
contrasts=[]
for challenger,reference in [('E02','E00'),('E01','E03'),('E01','E00'),('E02','E01')]:
    a,b=by[challenger],by[reference]
    contrasts.append({'challenger':challenger,'reference':reference,'deltaNetR':round(float(a['netR'])-float(b['netR']),2),'deltaWinRatePp':round(float(a['wrPct'])-float(b['wrPct']),2),'deltaFills':int(a['trades'])-int(b['trades']),'deltaRawSignals':int(a['generatedSignals'])-int(b['generatedSignals']),'deltaPending':int(a['pending'])-int(b['pending']),'deltaOverlaps':int(a['overlapping'])-int(b['overlapping'])})
write('selective-pending-contrasts.csv',contrasts)
counts=defaultdict(lambda:defaultdict(int))
for x in matched:counts[x['experimentId']][x['diffType']]+=1
ret=[]
for arm in by:
    x=by[arm];ret.append({'experimentId':arm,'originalWinners':baseline['wins'],'retainedWinners':x['originalWinnersRetained'],'displacedWinners':x['originalWinnersLost'],'originalLossesAvoided':x['originalLossesAvoided'],'newWinners':x['additionalWinners'],'newLosses':x['additionalLosses'],'retentionPct':round(int(x['originalWinnersRetained'])/int(baseline['wins'])*100,2)})
write('15_WINNER_RETENTION_ANALYSIS.csv',ret)
weak=[]
for arm in by:
    for mo in ('2025-02','2026-04','2026-12'):
        m=next(x for x in monthly if x['experimentId']==arm and x['month']==mo)
        base=next(x for x in monthly if x['experimentId']=='E00' and x['month']==mo)
        weak.append({'experimentId':arm,'month':mo,'executedTrades':m['trades'],'winRatePct':m['wrPct'],'netR':m['netR'],'baselineNetR':base['netR'],'deltaR':round(float(m['netR'])-float(base['netR']),2)})
write('16_LOSS_RECOVERY_ANALYSIS.csv',weak)
reg=read('05_MARKET_REGIME_ANALYSIS.csv');agg=defaultdict(list)
for x in reg:agg[(x['regime'],x['playbookId'],x['direction'])].append(x)
write('regime-summary.csv',[{'regime':k[0],'playbookId':k[1],'direction':k[2],'trades':len(v),'wins':sum(int(x['win']) for x in v),'winRatePct':round(sum(int(x['win']) for x in v)/len(v)*100,2),'netR':round(sum(float(x['netR']) for x in v),2)} for k,v in sorted(agg.items())])
session=defaultdict(list)
for x in trades:session[(x['experimentId'],x['session'])].append(x)
write('session-comparison.csv',[{'experimentId':k[0],'session':k[1],'trades':len(v),'wins':sum(float(x['netR'])>0 for x in v),'netR':round(sum(float(x['netR']) for x in v),2)} for k,v in sorted(session.items())])
third=[]
for arm in by:
    ts=sorted([x for x in trades if x['experimentId']==arm],key=lambda x:x['fillTimeIso']);n=defaultdict(int)
    for t in ts:
        n[t['day']]+=1
        if n[t['day']] in (3,4):third.append({'experimentId':arm,'dailyTradeNumber':n[t['day']],'tradeId':t['tradeId'],'day':t['day'],'netR':t['netR']})
write('third-fourth-trades.csv',third)
md('01_BASELINE_PARITY.md',f'''# Baseline parity

Eight mandatory months; 170 eligible days; raw archive SHA-256 `{json.loads((ROOT/'runner-summary.json').read_text())['sha']}`. The copied production core replays `V4_5_COMPOUNDER` with zero spread, commission, slippage, fees and signal-gate costs. B0 matches all Phase 10B headline counts: 1,086 detected, 550 rejected, 536 signals, 136 pending, 64 overlaps, 336 fills, 166 wins, 169 losses, 1 breakeven, 49.40% WR, PF 1.22, +36.84R, 4.05% equity drawdown and 1.98 fills per eligible day.

R10 parity also holds: 391 fills, 197 wins, 192 losses, 2 breakevens, 50.38% WR, PF 1.28, +52.76R. The baseline and R10 checkpoints include every trade ID. All 12 arms use independent chronological replay state, except E06 is P4 standalone with zero qualifying candidates and E07/E08/E10 are exact no-op P4 combinations, replayed independently. E00 was checked with strict assertions before reports were emitted.

The original SQLite archive for the optional 2024 and full 2025/2026 periods is absent. This package evaluates only the verified mandatory eight months. No post-2026-12-29 candle was loaded.
''')
md('07_P4_STRATEGY_SPECIFICATION.md',f'''# P4 specification and result

The complete frozen lifecycle is in `02_RESEARCH_RULES_FROZEN.md`; implementation is `p4-standalone.ts`. Six completed M15 bars form a frozen compression zone. Two completed M5 bars establish breakout and acceptance before the first eligible M1 open. Stop lies beyond the opposite zone edge with ATR buffer; target is 1.25R. H1 confirmed opposing structure, session, gap, risk, cooldown, daily guard, and one-position checks apply.

Earlier C2 and V7 S3 were breakout-retest systems. Phase 08 RAW_ECN C2 had 958 trades, 40.0% WR, -19.99R; V7 S3 had 1,333 trades, 41.0% WR, -106.28R. P4 tests immediate accepted expansion after compression instead of retest. It is a different trigger lifecycle, but the result is a supply failure.

Result: {p4['candidates']} qualified signals, {p4['executed']} fills, {p4['uniqueNewOpportunities']} new opportunities and {p4['overlapExistingSignals']} overlaps. Prequalification failures: {json.dumps(p4['rejects'],sort_keys=True)}. No thresholds were relaxed after seeing zero. All P4 combinations are therefore numerically identical to their corresponding non-P4 arms. The P4 trade ledger has a header and zero data rows.
''')
md('18_NO_LOOKAHEAD_TESTS.md','''# Causal tests

`npx tsx data/audit/phase10c-11/no-lookahead.test.ts` passed eight comparisons: four decision times, each with a prefix-truncated and a future-OHLC-mutated raw M1 stream. Regime label, direction, body ratio, efficiency and latest eligible M5 timestamp were identical. `validate.py` checked every trade's decision <= fill <= exit, all fill times before 2026-12-30, unique trade IDs per arm, daily cap <=4, no overlapping positions, total ledger counts, monthly and daily Net R reconciliation. `npm run typecheck` passed. These checks do not prove all strategy logic error-free; they cover the stated timing and accounting invariants.

The canonical M1 fill loop uses the open at or after confirmation close. M1 high/low/close can affect exit only after entry. P4 zone boundaries are frozen before breakout evaluation. No outcome appears in an admission callback. Baseline and R10 parity is an additional regression check.
''')
md('22_IMPLEMENTATION_CHANGELOG.md','''# Implementation changelog

- Copied `src/core` into isolated `research-core`; production code, frontend, API, configuration and database were untouched.
- Added one research-only `researchAdmission` callback in the copied `range-analyzer` to vary policy at decision close while preserving chronology, risk guards, fill physics and position mutex.
- Added `research-runner.ts` for 12 fixed arms with raw-input checksum, four original continuous replay segments, checkpoints, progress and memory reporting.
- Added `p4-standalone.ts`, causal context classifier, unfitted shadow score script, replay validator and prefix/future-mutation test.
- Corrected the Phase 10B isolated timing inconsistency in new research by relying on the canonical replay fill logic. Phase 10B files were not modified.
- Reproduction: `npx tsx data/audit/phase10c-11/p4-standalone.ts`; `npx tsx data/audit/phase10c-11/research-runner.ts`; `npx tsx data/audit/phase10c-11/context-analysis.ts`; `npx tsx data/audit/phase10c-11/no-lookahead.test.ts`; `python3 data/audit/phase10c-11/score-shadow.py`; `python3 data/audit/phase10c-11/validate.py`; `python3 data/audit/phase10c-11/finalize.py`.
''')
def verdict(x):
    return all([float(x['wrPct'])>=60,float(x['averageTradesPerDay'])>=3,float(x['profitFactor'])>=1.5,float(x['maxEquityDrawdownPct'])<=10,float(x['averageR'])>0,float(x['netRExDec'])>0])
assert not any(verdict(x) for x in comparison)
def row(x):return f"| {x['experimentId']} | {x['trades']} | {x['wrPct']}% | {x['profitFactor']} | {float(x['netR']):+.2f}R | {x['averageTradesPerDay']} | {x['maxEquityDrawdownPct']}% | {float(x['netRExDec']):+.2f}R |"
month=lambda arm,mo:next(x for x in monthly if x['experimentId']==arm and x['month']==mo)
thirdsum=defaultdict(list)
for x in third:thirdsum[(x['experimentId'],x['dailyTradeNumber'])].append(float(x['netR']))
thirdtext='; '.join(f"{arm} trade #{n}: {len(v)} fills, {sum(v):+.2f}R" for (arm,n),v in sorted(thirdsum.items()) if arm in ('E00','E01','E02'))
s02=next(x for x in stats if x['experimentId']=='E02')
md('20_FINAL_TRADER_DECISION.md',f'''# Final trader decision — development research

**Verdict: B. PARTIAL_IMPROVEMENT_TARGET_NOT_REACHED.** No arm meets the joint targets. The numerical closest usable challenger is E02, selective P3 LONG pending: +1.15 percentage points WR over B0, 2.15 vs 1.98 fills/day, PF 1.27 vs 1.22, +48.88R vs +36.84R, and 162/166 original winners retained. Its paired 95% Net R improvement interval is [{s02['bootstrap95Low']}, {s02['bootstrap95High']}]R with BH-adjusted p={s02['bhAdjustedP']}; the interval crosses zero. Classification: **PARTIAL_IMPROVEMENT**, development only. E01 has larger raw profit and frequency, but loses 16 original winners and is similarly uncertain.

The four required selective contrasts (E02 vs E00, E01 vs E03, E01 vs E00, E02 vs E01) are in `selective-pending-contrasts.csv`. Pending and overlap counts show state changes; the copied engine also enforces cooldown and daily guards chronologically. Individual cooldown causal attribution was not instrumented, so no precise cooldown-displacement count is claimed.

| Arm | Fills | WR | PF | Net R | Fills/day | Equity DD | Ex Dec R |
|---|---:|---:|---:|---:|---:|---:|---:|
{chr(10).join(row(x) for x in comparison)}

## Hinglish executive answers

1. Haan, E02 ki observed accuracy 49.40% se 50.55% hui (+1.15 points), lekin reliable proof nahin mila.
2. Best selective challenger ki accuracy 50.55%; E01 R10 50.38%.
3. Haan, E02 fills/day 1.98 se 2.15; E01 2.30. 3/day nahin.
4. 60% minimum achieve nahin hua.
5. 65% preferred achieve nahin hua.
6. P3 BUY selective approval exploratory useful lagta hai: +12.04R, 23 new wins, 19 new losses, 4 original wins displaced; paired CI crosses zero. Production mein retain nahin karna.
7. Regime route E04 {e04['trades']} fills, {e04['wrPct']}% WR, {float(e04['netR']):+.2f}R; frequency aur profit dono girte hain. Shadow observation rakhen, gate reject.
8. Entry-quality E05 {e05['trades']} fills, {e05['wrPct']}% WR, {float(e05['netR']):+.2f}R. Improvement nahin; challenger reject.
9. P4 ne zero qualified opportunities di; incremental profitability demonstrate nahin hui. Reject this fixed P4.
10. E02 ne 162 of 166 original winners preserve kiye; 4 displaced. E01 ne 150 preserve kiye.
11. Feb 2025 E02 -9.13R se -6.19R improve hua; April 2026 -7.65R se -9.84R worse hua. Dono weak months recover nahin hue.
12. Haan, E02 December ke bina +17.37R; B0 +9.14R. Positive, par evidence still uncertain.
13. E02 practical tradeoff mein sabse behtar exploratory arm hai; statistical reliability establish nahin hui.
14. Production B0 aur saare risk guards retain. E02 ko research lead rakhen; E01 broad pending, E04 regime gate, E05 entry gate, E06 P4, aur combined E09–E11 deploy/recommend nahin karne.
15. Phase 12 independent validation ke liye frozen E02 hypothesis candidate hai, production rollout ke liye ready nahin. Phase 12 yahan start nahin kiya.

## Specific recovery and opportunity supply

Feb 2025 E02: {month('E02','2025-02')['trades']} fills, {month('E02','2025-02')['wrPct']}% WR, {month('E02','2025-02')['netR']}R. P3 LONG improved from 1/10 wins, -7.81R to 6/17 wins, -3.52R; still negative. April 2026: {month('E02','2026-04')['trades']} fills, {month('E02','2026-04')['wrPct']}% WR, {month('E02','2026-04')['netR']}R. P1 SHORT remained 4/14 wins and -5.14R. December 2026: {month('E02','2026-12')['netR']}R vs B0 +27.70R, so profitable month survives. P4 new supply is zero. Third/fourth daily trade ledger: {thirdtext}. Session splits are in `session-comparison.csv`. These are descriptive, not a rule to force daily fills.

## Consolidated comparison

| Metric | Original B0 | R10 | Best challenger E02 | Target | Status |
|---|---:|---:|---:|---:|---|
| Win rate | 49.40% | 50.38% | 50.55% | >=60% (preferred >=65%) | Fail |
| Executable fills/day | 1.98 | 2.30 | 2.15 | >=3 | Fail |
| Profit factor | 1.22 | 1.28 | 1.27 | >=1.50 | Fail |
| Net R | +36.84 | +52.76 | +48.88 | Positive | Pass |
| Equity DD | 4.05% | 3.66% | 4.00% | <=10% | Pass |
| Ex Dec Net R | +9.14 | +25.55 | +17.37 | Positive | Pass |

The eight months were already inspected and are development data. The original SQLite archive was unavailable for optional wider-period tests. No unseen validation claim is made.
''')
admissions={'E00':'baseline','E01':'all_pending','E02':'p3_long_pending','E03':'other_pending','E04':'regime_route','E05':'entry_quality','E06':'p4_standalone','E07':'baseline_plus_p4','E08':'p3_long_pending_plus_p4','E09':'regime_route_plus_entry_quality','E10':'regime_route_plus_entry_quality_plus_p4','E11':'p3_long_pending_plus_regime_route_plus_entry_quality_plus_p4'}
manifest={'phase':'PHASE_10C_11_DEVELOPMENT','rawCsvSha256':json.loads((ROOT/'runner-summary.json').read_text())['sha'],'rawBars':332703,'eligibleDays':170,'cutoffExclusive':'2026-12-30T00:00:00Z','costs':{'spread':0,'commission':0,'slippage':0,'fees':0,'signalGateReferenceCost':0},'risk':{'riskPctOverride':0.25,'dailyFillCap':4,'positionMutex':1,'baselinePsychologyGuards':'unchanged'},'experimentConfiguration':{x['experimentId']:{'admission':admissions[x['experimentId']],'result':x} for x in comparison},'p4':p4,'files':{}}
source=ROOT/'source-data'/'02_RAW_1M_CANDLES.csv'
source.parent.mkdir(exist_ok=True)
if not source.exists():shutil.copyfile('data/audit/eight-month-diagnosis/02_RAW_1M_CANDLES.csv',source)
assert hashlib.sha256(source.read_bytes()).hexdigest()==manifest['rawCsvSha256']
for p in sorted(ROOT.rglob('*')):
    if p.is_file() and p.name not in ('21_RESEARCH_MANIFEST.json','FINAGE_PHASE10C_11_COMPLETE_RESEARCH.zip'):
        manifest['files'][str(p.relative_to(ROOT))]={'sha256':hashlib.sha256(p.read_bytes()).hexdigest(),'bytes':p.stat().st_size}
(ROOT/'21_RESEARCH_MANIFEST.json').write_text(json.dumps(manifest,indent=2)+'\n')
archive=ROOT/'FINAGE_PHASE10C_11_COMPLETE_RESEARCH.zip'
with zipfile.ZipFile(archive,'w',compression=zipfile.ZIP_DEFLATED,compresslevel=6) as z:
    for p in sorted(ROOT.rglob('*')):
        if p.is_file() and p!=archive:z.write(p,p.relative_to(ROOT))
with zipfile.ZipFile(archive) as z:
    assert z.testzip() is None
    for name,meta in manifest['files'].items():assert hashlib.sha256(z.read(name)).hexdigest()==meta['sha256']
print('finalized',len(manifest['files']),'checksummed files; zip bytes',archive.stat().st_size)
