"""Unfitted, observational shadow score. Run after research-runner.ts."""
import bisect,csv,math,statistics
from collections import defaultdict
from pathlib import Path
ROOT=Path(__file__).resolve().parent
ctx={r['tradeId']:r for r in csv.DictReader(open('data/audit/phase10b/07_WINNER_VS_LOSER_ANALYSIS.csv'))}
trades=[r for r in csv.DictReader((ROOT/'19_COMPLETE_TRADE_LEDGERS.csv').open()) if r['experimentId']=='E00']
raw='data/audit/eight-month-diagnosis/02_RAW_1M_CANDLES.csv'
buckets={}
for r in csv.DictReader(open(raw)):
    t=int(r['timestampMs']); k=t//300000*300000
    if k not in buckets: buckets[k]=[float(r['open']),float(r['high']),float(r['low']),float(r['close'])]
    else:
        b=buckets[k]; b[1]=max(b[1],float(r['high']));b[2]=min(b[2],float(r['low']));b[3]=float(r['close'])
times=sorted(buckets)
def num(x):
    try:return float(x)
    except:return None
rows=[]
for t in trades:
    c=ctx[t['tradeId']]
    import datetime
    decision=int(datetime.datetime.fromisoformat(t['decisionTimeIso'].replace('Z','+00:00')).timestamp()*1000)
    i=bisect.bisect_right(times,decision-300000)-1
    rranges=[buckets[k][1]-buckets[k][2] for k in times[max(0,i-20):i+1]]
    atr=statistics.median(rranges) if rranges else 0
    entry=float(t['fillPrice']);stop=float(t['stopLoss']);target=float(t['takeProfit']);risk=abs(entry-stop)
    actual_rr=abs(target-entry)/risk if risk else 0
    p1=t['playbookId']=='TREND_VALUE_PULLBACK';direction=t['direction']
    regime=2 if (p1 and c['executionRegime'] in ('TREND_BULL','TREND_BEAR') and ((direction=='LONG')==(c['executionRegime']=='TREND_BULL'))) or (not p1 and c['executionRegime']=='CLEAN_RANGE') else 1 if c['executionRegime'] else 0
    struct= int(c['h1Align']=='WITH')+int(c['m15Align']=='WITH')
    magnet=c['magnetKind'];liq=2 if 'SWEEP' in magnet else 1 if magnet else 0
    body=num(c['trigBodyRatio']) or 0;accept=2 if body>=0.7 else 1 if body>=0.5 else 0
    ext=num(c['ema20DistAtr']);extension=2 if ext is not None and ext<=0.5 else 1 if ext is not None and ext<=1 else 0
    width=risk/atr if atr else 999;invalidation=2 if 0.5<=width<=1.5 else 1 if width<=2.4 else 0
    boundaries=[num(c[k]) for k in ('pdh','pdl','asiaH','asiaL','lonH','lonL')]
    opposing=[x for x in boundaries if x is not None and (x>entry if direction=='LONG' else x<entry)]
    if opposing:
        near=min(opposing) if direction=='LONG' else max(opposing)
        space=2 if (near>=target if direction=='LONG' else near<=target) else 0
    else:space=1
    reward=2 if actual_rr>=1.3 else 1 if actual_rr>=1.15 else 0
    comps=[regime,struct,liq,accept,extension,invalidation,space,reward]
    rows.append({'tradeId':t['tradeId'],'month':t['month'],'playbookId':t['playbookId'],'direction':direction,'score':sum(comps),'regime':regime,'structure':struct,'liquidity':liq,'acceptance':accept,'extension':extension,'invalidation':invalidation,'opposingSpace':space,'rewardRisk':reward,'baselineConviction':t['convictionScore'],'netR':t['netR'],'won':int(float(t['netR'])>0)})
assert len(rows)==336
with (ROOT/'09_CONVICTION_SCORE_EVALUATION.csv').open('w',newline='') as f:
    w=csv.DictWriter(f,fieldnames=list(rows[0]));w.writeheader();w.writerows(rows)
def auc(rs,key):
    wins=[float(x[key]) for x in rs if x['won']];losses=[float(x[key]) for x in rs if not x['won']]
    return sum((a>b)+0.5*(a==b) for a in wins for b in losses)/(len(wins)*len(losses))
groups=defaultdict(list)
for x in rows:groups[x['score']//4*4].append(x)
with (ROOT/'score-summary.md').open('w') as f:
    f.write('# Unfitted shadow score evaluation\n\nDevelopment data only. Every component was frozen in `02_RESEARCH_RULES_FROZEN.md`; no weights were fitted.\n\n')
    f.write(f"Winner mean score: {statistics.mean(x['score'] for x in rows if x['won']):.2f}; loser/BE mean: {statistics.mean(x['score'] for x in rows if not x['won']):.2f}. Pairwise AUC: {auc(rows,'score'):.3f}; old conviction AUC: {auc(rows,'baselineConviction'):.3f}.\n\n")
    f.write('| Score bin | Trades | Win rate | Net R |\n|---|---:|---:|---:|\n')
    for k,rs in sorted(groups.items()):f.write(f"| {k}–{k+3} | {len(rs)} | {sum(x['won'] for x in rs)/len(rs)*100:.1f}% | {sum(float(x['netR']) for x in rs):+.2f} |\n")
    f.write('\n| Month | AUC | N |\n|---|---:|---:|\n')
    for mo in sorted(set(x['month'] for x in rows)):
        rs=[x for x in rows if x['month']==mo]
        f.write(f"| {mo} | {auc(rs,'score'):.3f} | {len(rs)} |\n")
    f.write('\nScore bins are descriptive calibration only. AUC and month stability are evaluated on the same eight inspected months; no independent predictive claim.\n')
print('score rows',len(rows),'AUC',round(auc(rows,'score'),3))
