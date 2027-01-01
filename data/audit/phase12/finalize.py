"""Phase 12 reports, checks, and archive. Run after research.py."""
import csv,json,hashlib,math,statistics,random,zipfile,datetime,shutil
from collections import defaultdict,Counter
from pathlib import Path
P=Path('data/audit/phase12');R=Path('data/audit/eight-month-diagnosis/02_RAW_1M_CANDLES.csv')
if not R.exists():R=P/'source-data'/R.name
def read(n):return list(csv.DictReader((P/n).open()))
def text(n,s):(P/n).write_text(s)
def write(n,rows):
 with (P/n).open('w',newline='') as f:w=csv.DictWriter(f,fieldnames=list(rows[0]));w.writeheader();w.writerows(rows)
def met(rows,key='netR'):
 rs=[float(x[key]) for x in rows];gp=sum(max(0,x) for x in rs);gl=sum(max(0,-x) for x in rs)
 return {'n':len(rs),'wins':sum(x>0 for x in rs),'wr':round(sum(x>0 for x in rs)/len(rs)*100,2) if rs else 0,'net':round(sum(rs),2),'pf':round(gp/gl,2) if gl else None}
f=read('03_MARKET_CONTEXT_FEATURES.csv');op=read('12_OPENING_MOMENTUM_RECONSTRUCTION.csv');sc=[x for x in op if x['status']=='SCORED'];man=json.loads((P/'research-summary.json').read_text())
daily_path=Path('data/audit/phase10c-11/12_DAILY_SIGNAL_COMPARISON.csv')
if not daily_path.exists():daily_path=P/'source-data'/daily_path.name
daily=list(csv.DictReader(daily_path.open()));days=[x for x in daily if x['experimentId']=='E00'];seq=read('10_FORCED_SIGNAL_AUDIT.csv')
assert len(f)==336 and len(days)==170 and man['opening']=={'entries':87,'scored':86,'wins':50,'losses':36,'unknown':1,'wrPct':58.14,'netR':25.77,'netRAfterRawEcn':14.97}
assert all(x['decisionTimeIso']<=x['fillTimeIso']<=x['exitTimeIso']<'2026-12-30' for x in f)
assert abs(sum(float(x['netR']) for x in f)-36.84)<.001
raw={};
for z in csv.DictReader(R.open()):raw[int(z['timestampMs'])]=(float(z['open']),float(z['high']),float(z['low']),float(z['close']))
alignment=[]
for x in op:
 if not x['direction']:continue
 anchor=int(datetime.datetime.fromisoformat(x['anchorUtc']).timestamp()*1000)
 prev=[raw.get(anchor-i*60000) for i in range(60,0,-1)]
 if any(z is None for z in prev):a='INCOMPLETE'
 else:
  move=prev[-1][3]-prev[0][0]
  a='ALIGNED' if (move>0 and x['direction']=='LONG') or (move<0 and x['direction']=='SHORT') else 'OPPOSED' if move else 'FLAT'
 alignment.append({'day':x['day'],'session':x['session'],'direction':x['direction'],'prior60Alignment':a,'outcome':x['outcome'],'status':x['status'],'netR':x['netR']})
write('opening-prior60.csv',alignment)
opening_features=[]
for x in op:
 if not x['direction']:continue
 anchor=int(datetime.datetime.fromisoformat(x['anchorUtc']).timestamp()*1000)
 b=[raw[anchor+i*60000] for i in range(15)]
 O=b[0][0];c1=b[4][3];c2=b[9][3];c3=b[14][3];sign=1 if x['direction']=='LONG' else -1
 opening_features.append({'day':x['day'],'month':x['day'][:7],'session':x['session'],'direction':x['direction'],'status':x['status'],'outcome':x['outcome'],'netR':x['netR'],'prior60Alignment':next(a['prior60Alignment'] for a in alignment if a['day']==x['day'] and a['session']==x['session']),'first5Move':round(sign*(c1-O),5),'second5Move':round(sign*(c2-c1),5),'third5Move':round(sign*(c3-c2),5),'total15Move':round(sign*(c3-O),5),'initialRiskUsd':round(abs(float(x['entryPrice'])-float(x['stopLoss'])),5) if x['entryPrice'] else ''})
write('opening-features.csv',opening_features)
aligngroup=defaultdict(list)
for x in alignment:aligngroup[(x['session'],x['prior60Alignment'])].append(x)
alignlines=[]
for (s,a),v in sorted(aligngroup.items()):
 scored=[x for x in v if x['status']=='SCORED'];alignlines.append(f'| {s} | {a} | {len(v)} | {len(scored)} | {sum(x["outcome"]=="WIN" for x in scored)} |')
for x in sc:
 risk=abs(float(x['entryPrice'])-float(x['stopLoss']))
 x['stressR']=float(x['netR'])-.57/risk
rawm=met(sc);costm=met(sc,'netRAfterRawEcn');stressm=met(sc,'stressR')
by_session={s:met([x for x in sc if x['session']==s]) for s in ['LONDON','NEW_YORK']}
monthly=[]
for mo in sorted(set(x['day'][:7] for x in sc)):
 a=[x for x in sc if x['day'].startswith(mo)];monthly.append({'month':mo,**met(a),'rawEcnNetR':met(a,'netRAfterRawEcn')['net']})
write('opening-monthly.csv',monthly)
random.seed(1201)
def ci_w(w,n):
 if not n:return ('','')
 z=1.96;p=w/n;den=1+z*z/n;mid=(p+z*z/(2*n))/den;rad=z*math.sqrt(p*(1-p)/n+z*z/(4*n*n))/den
 return round(100*(mid-rad),2),round(100*(mid+rad),2)
def cliffs(a,b):
 return round(sum((x>y)-(x<y) for x in a for y in b)/(len(a)*len(b)),3) if a and b else ''
comp=read('04_WINNER_LOSER_COMPARISON.csv');extra=[]
for row in comp:
 a=[x for x in f if x['playbookId']+'_'+x['direction']==row['population']]
 feature=row['feature'];w=[float(x[feature]) for x in a if x[feature] and float(x['netR'])>0];l=[float(x[feature]) for x in a if x[feature] and float(x['netR'])<0]
 low,high=ci_w(int(row['wins']),int(row['n']))
 row['cliffsDelta']=cliffs(w,l);row['wilsonLowPct']=low;row['wilsonHighPct']=high
for session in ['LONDON','NEW_YORK']:
 subset=[x for x in opening_features if x['session']==session and x['status']=='SCORED']
 for feat in ['first5Move','second5Move','third5Move','total15Move','initialRiskUsd']:
  w=[float(x[feat]) for x in subset if x['outcome']=='WIN' and x[feat]!=''];l=[float(x[feat]) for x in subset if x['outcome']=='LOSS' and x[feat]!='']
  low,high=ci_w(len(w),len(subset));row={k:'' for k in comp[0]}
  row.update({'population':'OPENING_MOMENTUM_'+session,'feature':feat,'n':len(subset),'missing':len(subset)-len(w)-len(l),'wins':len(w),'losses':len(l),'winnerMedian':round(statistics.median(w),4) if w else '', 'loserMedian':round(statistics.median(l),4) if l else '', 'winnerMAD':round(statistics.median(abs(v-statistics.median(w)) for v in w),4) if w else '', 'loserMAD':round(statistics.median(abs(v-statistics.median(l)) for v in l),4) if l else '', 'medianDifference':round(statistics.median(w)-statistics.median(l),4) if w and l else '', 'winRatePct':round(100*len(w)/len(subset),2),'netR':round(sum(float(x['netR']) for x in subset),2),'expectancyR':round(sum(float(x['netR']) for x in subset)/len(subset),4),'profitFactor':met(subset)['pf'],'cliffsDelta':cliffs(w,l),'wilsonLowPct':low,'wilsonHighPct':high})
  comp.append(row)
write('04_WINNER_LOSER_COMPARISON.csv',comp)
feature_monthly=[]
for row in comp:
 pop=row['population'];feat=row['feature']
 pool=(opening_features if pop.startswith('OPENING_MOMENTUM_') else f)
 pool=[x for x in pool if (('OPENING_MOMENTUM_'+x['session']) if pop.startswith('OPENING_MOMENTUM_') else (x['playbookId']+'_'+x['direction']))==pop]
 for mo in sorted(set(x.get('month',x['day'][:7]) for x in pool)):
  a=[x for x in pool if x.get('month',x['day'][:7])==mo and x.get('status','SCORED')=='SCORED']
  w=[float(x[feat]) for x in a if x.get(feat,'')!='' and float(x['netR'])>0];l=[float(x[feat]) for x in a if x.get(feat,'')!='' and float(x['netR'])<0]
  feature_monthly.append({'population':pop,'feature':feat,'month':mo,'n':len(a),'winsWithFeature':len(w),'lossesWithFeature':len(l),'medianDifference':round(statistics.median(w)-statistics.median(l),4) if w and l else ''})
write('feature-monthly.csv',feature_monthly)
forced=[]
for key in ['ordinal','followingLoss','sameDayRepeatedPlaybookDirection','sameDayDirectionReversal']:
 for val in sorted(set(x[key] for x in seq)):
  forced.append({'feature':key,'value':val,**met([x for x in seq if x[key]==val])})
write('forced-summary.csv',forced)
zero=sum(int(x['executedTrades'])==0 for x in days)
dailytotal={'detected':1086,'signals':536,'approvedExecuted':336,'eligibleDays':170,'zeroTradeDays':zero,'rawOpportunitiesPerDay':round(1086/170,2),'signalsPerDay':round(536/170,2),'fillsPerDay':round(336/170,2)}
text('01_BASELINE_VERIFICATION.md',f'''# Baseline verification

B0 `V4_5_COMPOUNDER`, XAUUSD SCALP, eight inspected development months: 332,703 raw M1 bars, 170 eligible session days, 336 fills, 166 wins, 169 losses, 1 breakeven, 49.40% win rate, PF 1.22, +36.84R at zero cost. Raw SHA-256 `{man['rawSha256']}`. Phase 10C/11 E02 is 366 trades, 50.55% WR, PF 1.27, +48.88R and 4.00% equity drawdown. These are the previously verified zero-cost reference results, not realistic-cost claims.

Opening Momentum frozen reconstruction: {man['opening']['entries']} entries, {man['opening']['scored']} scored, {man['opening']['wins']} wins, {man['opening']['losses']} losses, {man['opening']['unknown']} unknown, {man['opening']['wrPct']}% WR, {man['opening']['netR']:+.2f}R. This independently matches the supplied prototype numbers. London {by_session['LONDON']['wins']}/{by_session['LONDON']['n']} wins; New York {by_session['NEW_YORK']['wins']}/{by_session['NEW_YORK']['n']} wins.

The exact source cost preset was unavailable inside the independent prototype; sensitivity subtracts the repository's stated RAW_ECN $0.25/oz round trip and FINAGE_STRESS $0.57/oz from each actual risk distance. RAW_ECN: {costm['net']:+.2f}R, PF {costm['pf']}; stress: {stressm['net']:+.2f}R, PF {stressm['pf']}. These are explicit cost sensitivities, not a production-engine replay.
''')
text('02_CODEBASE_TRADING_PIPELINE_AUDIT.md','''# Trading pipeline audit

| Stage | Actual source/function | Decision role |
|---|---|---|
| Raw M1 and timeframe aggregation | `src/core/range-analyzer.ts:analyzeMergedCandlesStartToEnd`, `src/core/ring-buffer.ts:MtfRingAggregator.ingest1m` | Closed M1 advances 5m/15m/H1/H4/D1. Bucket close or first next-bucket M1 makes higher timeframe bar available. |
| Market context | `src/core/engine.ts:StrategyEngine.ingest`, `src/core/regime-gate.ts`, `src/core/magnets.ts` | Session/volatility gate, confirmed liquidity map. |
| Setup | `src/core/v4-playbook-engine.ts:evaluateV4MultiPlaybookSetup` | P1 trend value pullback and P3 range sweep reversal generate B0 dossiers; other playbooks are not B0 signals. |
| Conviction | `src/core/conviction.ts` | Six pillar score sets grade; grade affects admission, but is not calibrated win probability. |
| Psychology/risk | `src/core/psychology-guard.ts`, `src/core/portfolio-risk.ts:isDossierAdmittedByPolicy` | ADR, extension, cooldown, consecutive loss, daily loss, four-fill cap, approval. |
| Execution and exit | `src/core/range-analyzer.ts:analyzeMergedCandlesStartToEnd`, `src/core/sim-helpers.ts:evaluateActiveBarPhysics` | First eligible M1 open at/after confirmation; one position; stop before TP on unresolved same-minute touch; forced flat and position management. |

**Actual versus diagnostic:** `src/core/market-behaviour.ts` and `src/core/liquidity-trap.ts` are off in B0; Phase 07/08 context labels do not generate B0 orders. `src/core/vwap.ts` may calculate context but its V4.5 decision path ignores it. EMA/ATR/range information contributes to several gates and conviction pillars, so score evidence is partly redundant. Phase 10B found 55 constant P1 and 51 constant P3 points and nearly equal winner/loser scores. Phase 11 unfitted score AUC was 0.49. More score stacking has no demonstrated value.

**Configuration conflict:** UI selects `V4_5_COMPOUNDER` (`src/components/DeskDashboard.tsx:358`), while omitted backend variant resolves to `V4_MULTI_PLAYBOOK_5M` (`src/core/production-profiles.ts:150`, `src/core/config-resolver.ts`). B0 research explicitly selected V4.5. Cost reference presets can differ from visible execution cost. No production defaults were changed.

**Causality and timing:** Phase 10A corrected reporting-only higher-timeframe exposure; Phase 10C used canonical next-open replay. The old Phase 10B isolated rejected-candidate simulator stepped one minute late, so its hypothetical outcomes are not treated as executable fills. Current Phase 12 B0 context is joined from Phase 10B causal decision-time file and 1m-indexed fills. The observed prior trade outcome and post-entry MFE/MAE are used only for diagnosis.
''')
text('13_FAILED_RESEARCH_REGISTER.md','''# Previously rejected ideas

- Phase 03/08 breakout-retest and early-entry variants: prior development tests did not show reliable edge. Phase 11 P4 compression expansion yielded zero qualified signals under frozen rules.
- Phase 10B broad gate relaxation: no multiple-comparison-adjusted gain; allowing all pending improved raw R but missed accuracy and frequency targets.
- Phase 11 selective P3 LONG E02: partial raw improvement, paired 95% delta R interval crosses zero. It remains a candidate, not a production rule.
- Phase 11 regime route and entry-quality gate: both reduced observed performance or supply. Unfitted score AUC 0.49; no calibrated gating case.
- Prior 60-minute opening-direction alignment filter: externally reported as failed. This phase rechecks alignment descriptively in `opening-prior60.csv`; no filter or optimization is applied.
''')
text('14_NO_LOOKAHEAD_TESTS.md','''# Data and causality tests

`python3 data/audit/phase12/test_research.py` checks the supplied archive hash, 332,703 bars, all trade decision <= fill <= exit timestamps, cutoff `<2026-12-30 00:00 UTC`, baseline/Opening Momentum parity, and representative prefix invariance. Opening signal uses only first 15 observed M1 bars; stop uses the third completed M5; execution uses minute 16 open; future candles are read only to score outcome. An unavailable M1 candle while active produces UNKNOWN, never a synthetic fill. SL wins the tie against TP within one unresolved minute. Daylight saving uses IANA London and New York zones via `pytz`. The four disconnected warmup/replay segments are retained by reading the verified CSV as given; no missing timestamp is interpolated.
''')
align_summary='\n'.join(alignlines)
month_lines='\n'.join(f"| {x['month']} | {x['n']} | {x['wins']} | {x['wr']}% | {x['net']:+.2f} | {x['rawEcnNetR']:+.2f} |" for x in monthly)
text('15_TRADER_ROOT_CAUSE_REPORT.md',f'''# Trader root-cause diagnosis

## What the evidence establishes

B0's 336 fills earned +36.84R at zero cost, but December 2026 contributed +27.70R. Excluding December leaves +9.14R; February 2025 and April 2026 were negative. The same P3 LONG and P1 SHORT ideas that lost in those months also won in stronger periods, so calendar identity cannot be a trading rule. February 2025 P3 LONG was 1/10 wins; April 2026 P1 SHORT was 4/14. Session and context tables retain the pre-entry features for every trade, with missing values explicit.

The original conviction score barely distinguishes winners. Phase 11's eight-component shadow score had AUC 0.49 and inconsistent month ranking. In this phase, `04_WINNER_LOSER_COMPARISON.csv` reports median/MAD, Cliff's delta and Wilson intervals separately for P1/P3 long/short. Visible differences are descriptive and unstable on eight already inspected months. No single pre-entry feature establishes a reproducible win/loss separation across all four groups and months. Post-trade MFE/MAE from Phase 10B are not used as inputs.

Opening Momentum is an independent pre-entry pattern and the reconstruction exactly matches the historical prototype. But it reaches only {rawm['wr']}% gross WR and PF {rawm['pf']} across scored trades. At $0.25/oz cost, PF falls to {costm['pf']} and +{costm['net']}R; at $0.57/oz, PF is {stressm['pf']} and +{stressm['net']}R. January 2026 and August 2026 lose even before costs. It fails the every-month 60% objective and the realistic-cost PF 1.50 objective.

| Month | OM scored | Wins | WR | Gross R | $0.25/oz R |
|---|---:|---:|---:|---:|---:|
{month_lines}

## Prior-hour alignment check

Previous-hour direction is measured using 60 observed M1 bars ending immediately before the session anchor. The reconstructed subgroup counts exactly match the supplied external exploratory figures: aligned 16/28 wins, opposed 25/42 wins, and 17 incomplete entries. The filter failed overall; the session splits below are exploratory.

| Session | Alignment | Entries | Scored | Wins |
|---|---|---:|---:|---:|
{align_summary}

## Forced signals and timing

The B0 funnel was 1,086 candidate records ({dailytotal['rawOpportunitiesPerDay']}/day), 536 generated signals ({dailytotal['signalsPerDay']}/day), and 336 executed fills ({dailytotal['fillsPerDay']}/day), with {zero} zero-fill days. Approval and overlap reduce fills; zero-trade days are legitimate. The third daily fill was 22/55 wins and -4.80R; same-day directional reversals were 12/38 wins and -9.51R. Those are descriptive sequence effects, not a causal test of removing trades. `forced-summary.csv` also covers first, second and fourth fills, post-loss trades and repeated playbook/direction attempts. No engine rule forces a minimum trade count. The four-fill cap is a maximum; a cap of three has not been causally replayed here.

## Practical diagnosis

Weak months correspond to unfavorable setup mix and weak follow-through, but available context fields overlap existing gates and do not identify a stable, causal discriminator. Structural room, prior tests of liquidity, and execution cost at the actual stop distance are plausible missing context for future work, yet none is validated as a new gate. No trade was removed based on its future path.
''')
text('16_NEXT_HYPOTHESIS.md','''# Next hypothesis

No new entry filter is recommended from these inspected months. The one independent hypothesis worth a **single preregistered future test** is the frozen Opening Momentum rule itself, with actual broker-equivalent costs and strict missing-data handling. It should be invalidated if any prospective month has <60% WR, if aggregate PF is <1.50 after costs, if ex-December expectancy is nonpositive, or if drawdown exceeds 10%. No parameter changes, prior-hour direction filter or session-specific subgroup promotion are justified here. This is a test proposal, not Phase 13 implementation.
''')
text('18_FINAL_DECISION.md',f'''# Phase 12 final decision

**C. NO_RELIABLE_PRE_ENTRY_DIFFERENCE.** B0 and E02 reference parity holds, and Opening Momentum gross reconstruction matches 87/86/50/36/1 and +25.77R. The opening pattern is reproducible as a signal, but gross PF 1.72 becomes PF {costm['pf']} at $0.25/oz and PF {stressm['pf']} at $0.57/oz. Opening frequency is 86 scored trades / 170 eligible days = 0.51/day. Monthly WR is below 60% in multiple months and January/August 2026 have negative gross R. Decision-time winner/loser feature differences lack stable cross-month and cross-playbook support. Overtrading is not proven; baseline fills average 1.98/day with {zero} zero-fill days. No production change or Phase 13 implementation. Future testing may preregister the frozen independent opening setup once, with real costs and untouched later data.

Reproduce: `python3 data/audit/phase12/research.py`, `python3 data/audit/phase12/finalize.py`, `python3 data/audit/phase12/test_research.py`. The original archive's 2026-12-30 onward reserve was never accessed.
''')
def prior_or_packed(p):
 p=Path(p);return p if p.exists() else P/'source-data'/p.name
inputs=[R,prior_or_packed('data/audit/phase10c-11/19_COMPLETE_TRADE_LEDGERS.csv'),prior_or_packed('data/audit/phase10b/07_WINNER_VS_LOSER_ANALYSIS.csv'),prior_or_packed('data/audit/phase10b/09_SL_TP_DIAGNOSIS.csv'),daily_path]
packed=P/'source-data';packed.mkdir(exist_ok=True)
for src in inputs:
 dest=packed/src.name
 if src!=dest and not dest.exists():shutil.copyfile(src,dest)
for path in sorted(P.rglob('*')):
 if path.is_file() and path.name not in ('17_RESEARCH_MANIFEST.json','FINAGE_PHASE12_COMPLETE_RESEARCH.zip'):
  man['files'][str(path.relative_to(P))]={'sha256':hashlib.sha256(path.read_bytes()).hexdigest(),'bytes':path.stat().st_size}
(P/'17_RESEARCH_MANIFEST.json').write_text(json.dumps(man,indent=2)+'\n')
z=P/'FINAGE_PHASE12_COMPLETE_RESEARCH.zip'
with zipfile.ZipFile(z,'w',zipfile.ZIP_DEFLATED) as a:
 for path in sorted(P.rglob('*')):
  if path.is_file() and path!=z:a.write(path,path.relative_to(P))
with zipfile.ZipFile(z) as a:assert a.testzip() is None
print('finalized',len(man['files']),'files',z.stat().st_size,'bytes')
