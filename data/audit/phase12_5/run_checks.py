"""Reference parity + reserve checks using already-authorized Phase 12 artifacts."""
import csv,json,hashlib,datetime
from pathlib import Path
ROOT=Path(__file__).resolve().parent;P12=ROOT.parent/'phase12'
def read(p):return list(csv.DictReader(p.open()))
opening=read(P12/'12_OPENING_MOMENTUM_RECONSTRUCTION.csv');entered=[x for x in opening if x['direction']];scored=[x for x in entered if x['status']=='SCORED']
w=sum(x['outcome']=='WIN' for x in scored);l=sum(x['outcome']=='LOSS' for x in scored);gross=sum(float(x['netR']) for x in scored);gp=sum(max(0,float(x['netR'])) for x in scored);gl=sum(max(0,-float(x['netR'])) for x in scored)
assert (len(entered),len(scored),w,l,len(entered)-len(scored))==(87,86,50,36,1)
assert abs(gross-25.77)<.01 and round(gp/gl,2)==1.72
summary=json.loads((P12/'research-summary.json').read_text());assert summary['rawBars']==332703
raw=read(P12/'source-data/02_RAW_1M_CANDLES.csv');cut=int(datetime.datetime(2026,12,30,tzinfo=datetime.timezone.utc).timestamp()*1000)
assert len(raw)==332703 and max(int(x['timestampMs']) for x in raw)<cut
led=read(P12/'source-data/19_COMPLETE_TRADE_LEDGERS.csv')
b0=[x for x in led if x['experimentId']=='E00'];e02=[x for x in led if x['experimentId']=='E02']
assert len(b0)==336 and sum(float(x['netR'])>0 for x in b0)==166 and abs(sum(float(x['netR']) for x in b0)-36.84)<.01
assert len(e02)==366 and sum(float(x['netR'])>0 for x in e02)==185 and abs(sum(float(x['netR']) for x in e02)-48.88)<.01
print(json.dumps({'B0':'PASS 336 / 166W / +36.84R','E02':'PASS 366 / 185W / +48.88R','OpeningMomentum':'PASS 87 / 86 / 50W / 36L / 1 unknown / +25.77R / PF 1.72','reserve':'PASS no CSV timestamp at or after cutoff','rawBars':len(raw)}))
