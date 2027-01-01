"""Validate Phase 10C/11 ledgers and paired-day uncertainty. Run: python3 data/audit/phase10c-11/validate.py"""
import csv, json, random, hashlib
from collections import Counter, defaultdict
from pathlib import Path

ROOT=Path(__file__).resolve().parent
summary=json.loads((ROOT/'runner-summary.json').read_text())
rows=list(csv.DictReader((ROOT/'19_COMPLETE_TRADE_LEDGERS.csv').open()))
days=list(csv.DictReader((ROOT/'12_DAILY_SIGNAL_COMPARISON.csv').open()))
monthly=list(csv.DictReader((ROOT/'11_MONTHLY_COMPARISON.csv').open()))
arms=[x['experimentId'] for x in summary['comparisons']]
assert len(rows)==sum(x['trades'] for x in summary['comparisons'])
assert len(days)==170*len(arms)
assert len(monthly)==8*len(arms)
assert len({(x['experimentId'],x['tradeId']) for x in rows})==len(rows)
for arm in arms:
    tr=[x for x in rows if x['experimentId']==arm]
    dr=[x for x in days if x['experimentId']==arm]
    mr=[x for x in monthly if x['experimentId']==arm]
    s=next(x for x in summary['comparisons'] if x['experimentId']==arm)
    assert len(tr)==s['trades']
    assert sum(int(x['executedTrades']) for x in dr)==len(tr)
    assert sum(int(x['trades']) for x in mr)==len(tr)
    assert abs(sum(float(x['netR']) for x in tr)-s['netR'])<0.02
    assert abs(sum(float(x['netR']) for x in dr)-s['netR'])<0.02
    assert abs(sum(float(x['netR']) for x in mr)-s['netR'])<0.10
    assert max(int(x['executedTrades']) for x in dr)<=4
    for t in tr:
        assert t['decisionTimeIso']<=t['fillTimeIso']<=t['exitTimeIso']
        assert t['fillTimeIso']<'2026-12-30'
    # one active position, except same-minute exit/fill; canonical engine still serializes
    for a,b in zip(sorted(tr,key=lambda x:x['fillTimeIso']),sorted(tr,key=lambda x:x['fillTimeIso'])[1:]):
        assert a['exitTimeIso']<=b['fillTimeIso'], (arm,a['tradeId'],b['tradeId'])
assert summary['rawBars']==332703 and summary['eligibleDays']==170
assert hashlib.sha256(Path('data/audit/eight-month-diagnosis/02_RAW_1M_CANDLES.csv').read_bytes()).hexdigest()==summary['sha']
base={x['day']:float(x['netR']) for x in days if x['experimentId']=='E00'}
random.seed(101127)
results=[]
for arm in arms:
    dmap={x['day']:float(x['netR']) for x in days if x['experimentId']==arm}
    dvec=[dmap[d]-base[d] for d in sorted(base)]
    obs=sum(dvec)
    boot=[]
    for _ in range(4000):
        boot.append(sum(random.choices(dvec,k=len(dvec))))
    boot.sort()
    lo,hi=boot[100],boot[3899]
    p=min(1,2*min(sum(x>=0 for x in boot)/len(boot),sum(x<=0 for x in boot)/len(boot)))
    s=next(x for x in summary['comparisons'] if x['experimentId']==arm)
    n=s['trades']; z=1.9599639845; phat=s['wins']/n if n else 0
    mid=(phat+z*z/(2*n))/(1+z*z/n) if n else 0
    rad=z*((phat*(1-phat)/n+z*z/(4*n*n))**0.5)/(1+z*z/n) if n else 0
    loo=[]
    for mo in sorted(set(k[:7] for k in base)):
        loo.append((mo,round(sum(dmap[k] for k in dmap if not k.startswith(mo)),2)))
    results.append({'experimentId':arm,'deltaR':round(obs,2),'bootstrap95Low':round(lo,2),'bootstrap95High':round(hi,2),'pairedP':round(p,4),'winRateWilsonLowPct':round((mid-rad)*100,2),'winRateWilsonHighPct':round((mid+rad)*100,2),'leaveOneMonthOutMinR':min(x[1] for x in loo),'leaveOneMonthOutMaxR':max(x[1] for x in loo),'leaveOutFeb25R':dict(loo)['2025-02'],'leaveOutApr26R':dict(loo)['2026-04'],'leaveOutDec26R':dict(loo)['2026-12']})
ordered=sorted([x for x in results if x['experimentId']!='E00'],key=lambda x:x['pairedP'])
q=1.0
for rank in range(len(ordered),0,-1):
    row=ordered[rank-1]
    q=min(q,row['pairedP']*len(ordered)/rank)
    row['bhAdjustedP']=round(q,4)
for x in results:
    x.setdefault('bhAdjustedP',1.0)
with (ROOT/'statistical-results.csv').open('w',newline='') as f:
    w=csv.DictWriter(f,fieldnames=list(results[0]));w.writeheader();w.writerows(results)
with (ROOT/'17_STATISTICAL_VALIDATION.md').open('w') as f:
    f.write('# Statistical validation\n\nEight previously inspected development months; 170 paired eligible trading days. 4,000 paired day bootstrap replicates, fixed seed 101127. Benjamini–Hochberg adjustment across the tested nonbaseline arms. Confidence intervals are percentile bootstrap for total Net R difference and Wilson for win rate. These intervals do not establish unseen validation.\n\n')
    f.write('| Arm | ΔR vs B0 | 95% paired CI | p | BH p | WR 95% CI | Ex Dec R |\n|---|---:|---:|---:|---:|---:|---:|\n')
    for x in results:
        f.write(f"| {x['experimentId']} | {x['deltaR']:+.2f} | [{x['bootstrap95Low']:+.2f}, {x['bootstrap95High']:+.2f}] | {x['pairedP']:.4f} | {x['bhAdjustedP']:.4f} | [{x['winRateWilsonLowPct']:.2f}%, {x['winRateWilsonHighPct']:.2f}%] | {x['leaveOutDec26R']:+.2f} |\n")
    f.write('\nMonth leave-one-out values are in `statistical-results.csv`. Adjustment controls the current tested family only; earlier Phase 10B experiments and repeated researcher inspection make all p values exploratory.\n')
print('validated',len(arms),'arms,',len(rows),'trades; statistical-results.csv written')
