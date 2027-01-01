"""Automated parity, cutoff, and prefix checks. Run from repo root."""
import csv,json,hashlib,datetime
from pathlib import Path
P=Path('data/audit/phase12');M=json.loads((P/'research-summary.json').read_text())
R=Path('data/audit/eight-month-diagnosis/02_RAW_1M_CANDLES.csv')
if not R.exists():R=P/'source-data'/R.name
assert hashlib.sha256(R.read_bytes()).hexdigest()==M['rawSha256']
raw={int(x['timestampMs']):x for x in csv.DictReader(R.open())}
assert len(raw)==332703 and max(raw)<int(datetime.datetime(2026,12,30,tzinfo=datetime.timezone.utc).timestamp()*1000)
tr=list(csv.DictReader((P/'03_MARKET_CONTEXT_FEATURES.csv').open()))
assert len(tr)==336 and abs(sum(float(x['netR']) for x in tr)-36.84)<.001
assert len(set(x['tradeId'] for x in tr))==336
for x in tr:assert x['decisionTimeIso']<=x['fillTimeIso']<=x['exitTimeIso']<'2026-12-30'
o=list(csv.DictReader((P/'12_OPENING_MOMENTUM_RECONSTRUCTION.csv').open()))
entered=[x for x in o if x['direction']];sc=[x for x in entered if x['status']=='SCORED']
assert (len(entered),len(sc),sum(x['outcome']=='WIN' for x in sc),sum(x['outcome']=='LOSS' for x in sc),sum(x['outcome']=='UNKNOWN' for x in entered))==(87,86,50,36,1)
assert abs(sum(float(x['netR']) for x in sc)-25.77)<.01
for x in entered:
 t=int(datetime.datetime.fromisoformat(x['anchorUtc']).timestamp()*1000)
 first=[raw[t+i*60000] for i in range(15)]
 O=float(first[0]['open']);c=[float(first[j]['close']) for j in (4,9,14)]
 direction='LONG' if O<c[0]<c[1]<c[2] else 'SHORT' if O>c[0]>c[1]>c[2] else ''
 assert direction==x['direction']
 # A prefix of exactly 15 observed bars yields the same entry decision; later OHLC cannot change it.
 if x['status'] in ('SCORED','UNKNOWN'):
  assert t+15*60000 in raw
  assert abs(float(x['entryPrice'])-float(raw[t+15*60000]['open']))<1e-5
print('PASS raw hash, cutoff, B0 parity, OM parity, 87 prefix decisions, 87 canonical entry opens')
