"""Phase 12 diagnostic. Run from repository root: python3 data/audit/phase12/research.py"""
import csv, json, math, statistics, hashlib, datetime, zipfile
from pathlib import Path
from collections import defaultdict,Counter
import pytz
ROOT=Path('data/audit/phase12'); ROOT.mkdir(parents=True,exist_ok=True)
def source(original):
 p=Path(original)
 return p if p.exists() else ROOT/'source-data'/p.name
RAW=source('data/audit/eight-month-diagnosis/02_RAW_1M_CANDLES.csv')
BASE=source('data/audit/phase10c-11/19_COMPLETE_TRADE_LEDGERS.csv')
CTX=source('data/audit/phase10b/07_WINNER_VS_LOSER_ANALYSIS.csv')
STOP=source('data/audit/phase10b/09_SL_TP_DIAGNOSIS.csv')
DAY=source('data/audit/phase10c-11/12_DAILY_SIGNAL_COMPARISON.csv')
cut=datetime.datetime(2026,12,30,tzinfo=datetime.timezone.utc)
def rows(p):return list(csv.DictReader(p.open()))
def write(n,rr,keys=None):
 keys=keys or (list(rr[0]) if rr else [])
 with (ROOT/n).open('w',newline='') as f:w=csv.DictWriter(f,fieldnames=keys);w.writeheader();w.writerows(rr)
def num(x):
 try:return float(x)
 except:return None
def pct(w,n):return round(100*w/n,2) if n else None
def met(rr):
 n=len(rr); w=sum(float(x['netR'])>0 for x in rr);loss=sum(float(x['netR'])<0 for x in rr);net=sum(float(x['netR']) for x in rr);gp=sum(max(0,float(x['netR'])) for x in rr);gl=sum(max(0,-float(x['netR'])) for x in rr)
 return {'n':n,'wins':w,'losses':loss,'winRatePct':pct(w,n),'netR':round(net,2),'expectancyR':round(net/n,4) if n else None,'profitFactor':round(gp/gl,2) if gl else None}
base=[x for x in rows(BASE) if x['experimentId']=='E00']; assert len(base)==336
ctx={x['tradeId']:x for x in rows(CTX)};sl={x['tradeId']:x for x in rows(STOP)}
assert all(x['tradeId'] in ctx and x['tradeId'] in sl for x in base)
features=[]
for t in base:
 c=ctx[t['tradeId']];s=sl[t['tradeId']];z={**t}
 for k in ['executionRegime','htfBias','d1Struct','h4Struct','h1Struct','h1Align','m15Struct','m15Align','m5Struct','m5Align','pdh','pdl','asiaH','asiaL','lonH','lonL','eqHighs','eqLows','magnetKind','entryZone','dealingRangePos','ema20DistAtr','trigBodyRatio','trigRangeAtr','rejWickRatio','adrUsedPct','atrRatio','causeTag'] :z[k]=c.get(k,'')
 for k in ['slDistUsd','tpDistUsd','plannedRR']:z[k]=s.get(k,'')
 z['costToRiskRawEcnPct']=round(25/float(s['slDistUsd']),2) if num(s['slDistUsd']) and float(s['slDistUsd'])>0 else ''
 features.append(z)
write('03_MARKET_CONTEXT_FEATURES.csv',features)
months=sorted(set(x['month'] for x in features));groups=['TREND_VALUE_PULLBACK','RANGE_SWEEP_REVERSION']
comparison=[]
candidate_feats=['dealingRangePos','ema20DistAtr','trigBodyRatio','trigRangeAtr','rejWickRatio','adrUsedPct','atrRatio','slDistUsd','plannedRR','costToRiskRawEcnPct']
for pb in groups:
 for direction in ['LONG','SHORT']:
  subset=[x for x in features if x['playbookId']==pb and x['direction']==direction]
  for k in candidate_feats:
   present=[x for x in subset if num(x[k]) is not None];ww=[num(x[k]) for x in present if float(x['netR'])>0];ll=[num(x[k]) for x in present if float(x['netR'])<0]
   medw=statistics.median(ww) if ww else None;medl=statistics.median(ll) if ll else None
   mad=lambda a: statistics.median(abs(v-statistics.median(a)) for v in a) if a else None
   comparison.append({'population':pb+'_'+direction,'feature':k,'n':len(subset),'missing':len(subset)-len(present),'wins':len(ww),'losses':len(ll),'winnerMedian':round(medw,4) if medw is not None else '', 'loserMedian':round(medl,4) if medl is not None else '', 'winnerMAD':round(mad(ww),4) if ww else '', 'loserMAD':round(mad(ll),4) if ll else '', 'medianDifference':round(medw-medl,4) if medw is not None and medl is not None else '',**met(subset)})
write('04_WINNER_LOSER_COMPARISON.csv',comparison)
monthly=[]
for mo in months:
 a=[x for x in features if x['month']==mo];out={'month':mo,**met(a),'p1Trades':sum(x['playbookId']==groups[0] for x in a),'p3Trades':sum(x['playbookId']==groups[1] for x in a),'p3LongTrades':sum(x['playbookId']==groups[1] and x['direction']=='LONG' for x in a),'p1ShortTrades':sum(x['playbookId']==groups[0] and x['direction']=='SHORT' for x in a),'medianTriggerRangeAtr':statistics.median(num(x['trigRangeAtr']) for x in a if num(x['trigRangeAtr']) is not None),'medianBodyRatio':statistics.median(num(x['trigBodyRatio']) for x in a if num(x['trigBodyRatio']) is not None),'medianStopUsd':statistics.median(num(x['slDistUsd']) for x in a if num(x['slDistUsd']) is not None),'medianEmaDistanceAtr':statistics.median(num(x['ema20DistAtr']) for x in a if num(x['ema20DistAtr']) is not None)};monthly.append(out)
write('05_MONTHLY_MARKET_BEHAVIOUR.csv',monthly)
sessions=[]
for s in sorted(set(x['session'] for x in features)):
 a=[x for x in features if x['session']==s];sessions.append({'session':s,**met(a),'firstTrades':0})
write('06_SESSION_ANALYSIS.csv',sessions)
def categorical(filename,cols):
 out=[]
 for col in cols:
  for val in sorted(set(x[col] for x in features)):
   a=[x for x in features if x[col]==val];out.append({'feature':col,'value':val,**met(a)})
 write(filename,out)
categorical('07_ENTRY_LOCATION_ANALYSIS.csv',['entryZone','h1Align','m15Align'])
categorical('08_MOMENTUM_ANALYSIS.csv',['executionRegime'])
categorical('09_LIQUIDITY_STRUCTURE_ANALYSIS.csv',['magnetKind','h1Struct'])
categorical('11_STOP_TARGET_GEOMETRY.csv',['playbookId','direction'])
daily=[x for x in rows(DAY) if x['experimentId']=='E00'];assert len(daily)==170
seq=[];previous=None;prev_day=None;prev_dir=None;prev_pb=None
for t in sorted(features,key=lambda x:x['fillTimeIso']):
 same=previous is not None and previous['day']==t['day'];ordinal=1 if not same else previous['ordinal']+1
 elapsed=round((datetime.datetime.fromisoformat(t['fillTimeIso'].replace('Z','+00:00'))-datetime.datetime.fromisoformat(previous['exitTimeIso'].replace('Z','+00:00'))).total_seconds()/60,2) if previous else ''
 z={'tradeId':t['tradeId'],'day':t['day'],'ordinal':ordinal,'session':t['session'],'playbookId':t['playbookId'],'direction':t['direction'],'netR':t['netR'],'followingLoss':int(bool(previous and float(previous['netR'])<0)),'sameDayRepeatedPlaybookDirection':int(bool(same and previous['playbookId']==t['playbookId'] and previous['direction']==t['direction'])),'sameDayDirectionReversal':int(bool(same and previous['direction']!=t['direction'])),'minutesSincePriorExit':elapsed}
 seq.append(z);previous={**t,'ordinal':ordinal}
write('10_FORCED_SIGNAL_AUDIT.csv',seq)
for s in sessions:s['firstTrades']=sum(x['session']==s['session'] and x['ordinal']==1 for x in seq)
write('06_SESSION_ANALYSIS.csv',sessions)
raw={};sha=hashlib.sha256()
with RAW.open('rb') as f:
 for ln in f:
  sha.update(ln)
  if ln.startswith(b'timestampMs'):continue
  c=ln.decode().strip().split(',');ts=int(c[0]);raw[ts]=(float(c[2]),float(c[3]),float(c[4]),float(c[5]))
assert len(raw)==332703 and max(raw)<int(cut.timestamp()*1000)
def open_reconstruct(daystr,session,zone,hh,mm):
 day=datetime.date.fromisoformat(daystr);anchor=pytz.timezone(zone).localize(datetime.datetime(day.year,day.month,day.day,hh,mm)).astimezone(datetime.timezone.utc);t=int(anchor.timestamp()*1000)
 bars=[raw.get(t+i*60000) for i in range(15)]
 rec={'day':daystr,'session':session,'anchorUtc':anchor.isoformat(),'decisionUtc':datetime.datetime.fromtimestamp((t+900000)/1000,datetime.timezone.utc).isoformat(),'direction':'','status':'NO_TRADE','outcome':'','netR':'','netRAfterRawEcn':'','entryPrice':'','stopLoss':'','target':'','exitUtc':'','missingObserved':sum(x is None for x in bars),'missingActive':0}
 if any(x is None for x in bars):rec['status']='INCOMPLETE_OBSERVATION';return rec
 O=bars[0][0]; cs=[bars[i][3] for i in [4,9,14]]
 direction='LONG' if O<cs[0]<cs[1]<cs[2] else 'SHORT' if O>cs[0]>cs[1]>cs[2] else ''
 if not direction:return rec
 rec['direction']=direction;entry=raw.get(t+900000)
 if not entry:rec['status']='MISSING_ENTRY';return rec
 px=entry[0];stop=min(x[2] for x in bars[10:15]) if direction=='LONG' else max(x[1] for x in bars[10:15]);risk=px-stop if direction=='LONG' else stop-px
 if risk<=0:rec['status']='INVALID_RISK';return rec
 target=px+1.25*risk if direction=='LONG' else px-1.25*risk
 rec.update(entryPrice=round(px,5),stopLoss=round(stop,5),target=round(target,5))
 for j in range(15,75):
  b=raw.get(t+j*60000)
  if not b:rec['status']='UNKNOWN';rec['outcome']='UNKNOWN';rec['missingActive']+=1;return rec
  op,hi,lo,close=b
  hitstop=lo<=stop if direction=='LONG' else hi>=stop;hittp=hi>=target if direction=='LONG' else lo<=target
  if hitstop or hittp:
   exitpx=(min(op,stop) if direction=='LONG' else max(op,stop)) if hitstop else target
   net=(exitpx-px)/risk if direction=='LONG' else (px-exitpx)/risk
   rec.update(status='SCORED',outcome='WIN' if net>0 else 'LOSS' if net<0 else 'BE',netR=round(net,4),netRAfterRawEcn=round(net-0.25/risk,4),exitUtc=datetime.datetime.fromtimestamp((t+j*60000)/1000,datetime.timezone.utc).isoformat());return rec
 b=raw.get(t+75*60000)
 if b is None:rec.update(status='UNKNOWN',outcome='UNKNOWN',missingActive=1);return rec
 net=(b[0]-px)/risk if direction=='LONG' else (px-b[0])/risk
 rec.update(status='SCORED',outcome='WIN' if net>0 else 'LOSS' if net<0 else 'BE',netR=round(net,4),netRAfterRawEcn=round(net-0.25/risk,4),exitUtc=datetime.datetime.fromtimestamp((t+75*60000)/1000,datetime.timezone.utc).isoformat());return rec
opening=[]
for daystr in sorted(set(x['day'] for x in daily)):
 opening.extend([open_reconstruct(daystr,'LONDON','Europe/London',8,0),open_reconstruct(daystr,'NEW_YORK','America/New_York',8,30)])
write('12_OPENING_MOMENTUM_RECONSTRUCTION.csv',opening)
om=[x for x in opening if x['direction']];sc=[x for x in om if x['status']=='SCORED'];win=sum(x['outcome']=='WIN' for x in sc);loss=sum(x['outcome']=='LOSS' for x in sc);net=sum(float(x['netR']) for x in sc);netcost=sum(float(x['netRAfterRawEcn']) for x in sc)
manifest={'rawSha256':sha.hexdigest(),'baselineLedgerSha256':hashlib.sha256(BASE.read_bytes()).hexdigest(),'contextSha256':hashlib.sha256(CTX.read_bytes()).hexdigest(),'stopSha256':hashlib.sha256(STOP.read_bytes()).hexdigest(),'cutoffExclusive':cut.isoformat(),'rawBars':len(raw),'eligibleDays':len(daily),'baselineTrades':len(base),'opening':{'entries':len(om),'scored':len(sc),'wins':win,'losses':loss,'unknown':sum(x['outcome']=='UNKNOWN' for x in om),'wrPct':pct(win,len(sc)),'netR':round(net,2),'netRAfterRawEcn':round(netcost,2)},'files':{}}
(ROOT/'research-summary.json').write_text(json.dumps(manifest,indent=2)+'\n')
print(json.dumps(manifest['opening']))
