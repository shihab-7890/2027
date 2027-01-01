"""Isolated append-only execution cost and paper ledger recorder. No broker/network integration."""
import hashlib,json,os,datetime
from pathlib import Path

RESERVE='2026-12-30T00:00:00+00:00'
STRATEGIES={'B0':'B0_V4_5_COMPOUNDER_FROZEN','E02':'E02_P3_LONG_PENDING_FROZEN','OM':'OM_LONDON_NY_15M_FROZEN'}
def utc(value):
    if not value: return None
    dt=datetime.datetime.fromisoformat(value.replace('Z','+00:00'))
    if dt.tzinfo is None: raise ValueError('timestamp must include timezone')
    return dt.astimezone(datetime.timezone.utc)
def normalize(event):
    x=dict(event); x['missingDataFlags']=list(x.get('missingDataFlags',[]))
    for k in ('decisionTimestamp','fillTimestamp','exitTimestamp','sessionTimestamp'):
        if x.get(k):
            dt=utc(x[k]);
            if dt.isoformat()>=RESERVE: raise ValueError('reserved timestamp blocked')
            x[k]=dt.isoformat()
    if x.get('decisionTimestamp') and x.get('fillTimestamp') and utc(x['fillTimestamp'])<utc(x['decisionTimestamp']): raise ValueError('fill precedes decision')
    for k in ('signalPrice','bid','ask','requestedEntry','actualFill','exitPrice','riskUsdPerOz','sizeOz','commissionUsd','financingUsd','latencyMs','entrySlippageUsdPerOz','exitSlippageUsdPerOz'):
        if x.get(k) is not None and (not isinstance(x[k],(int,float)) or x[k]<0 and k not in ('entrySlippageUsdPerOz','exitSlippageUsdPerOz')):raise ValueError('invalid numeric '+k)
    if x.get('bid') is not None and x.get('ask') is not None:
        if x['ask']<x['bid']:raise ValueError('ask below bid')
        x['observedSpreadUsdPerOz']=x['ask']-x['bid']
    elif x.get('observedSpreadUsdPerOz') is None:
        x['missingDataFlags'].append('SPREAD_UNAVAILABLE')
    x['estimatedCosts']={k:x.get(k) for k in ('estimatedSpreadUsdPerOz','estimatedCommissionUsd','estimatedSlippageUsdPerOz') if x.get(k) is not None}
    if x.get('commissionUsd') is None:x['missingDataFlags'].append('COMMISSION_UNAVAILABLE')
    if x.get('entrySlippageUsdPerOz') is None:x['missingDataFlags'].append('ENTRY_SLIPPAGE_UNAVAILABLE')
    if x.get('exitSlippageUsdPerOz') is None and x.get('exitTimestamp'):x['missingDataFlags'].append('EXIT_SLIPPAGE_UNAVAILABLE')
    gross=net=None
    if x.get('actualFill') is not None and x.get('exitPrice') is not None and x.get('sizeOz') is not None:
        sign=1 if x.get('direction')=='LONG' else -1
        gross=(x['exitPrice']-x['actualFill'])*sign*x['sizeOz']
        # Actual fill-to-exit price already embeds spread and slippage. Deduct only
        # separately billed commission and financing to avoid double counting.
        if x.get('commissionUsd') is not None and x.get('financingUsd') is not None:
            net=gross-x['commissionUsd']-x['financingUsd']
    x['grossPnlUsd']=gross;x['netPnlUsd']=net
    if x.get('riskUsdPerOz') and x.get('sizeOz'):
        denom=x['riskUsdPerOz']*x['sizeOz'];x['grossR']=gross/denom if gross is not None else None;x['netR']=net/denom if net is not None else None
    else:x['grossR']=x['netR']=None
    x['strategyVersion']=STRATEGIES.get(x.get('strategyId'))
    if not x['strategyVersion']:raise ValueError('unknown strategy ID')
    return x
class AppendOnlyLedger:
    def __init__(self,path):self.path=Path(path);self.path.parent.mkdir(parents=True,exist_ok=True)
    def append(self,event):
        x=normalize(event); prior=self.path.read_bytes() if self.path.exists() else b''
        if prior:
            lines=prior.decode().splitlines();prev=json.loads(lines[-1])
            if x.get('eventType')=='ORDER_REQUEST' and x.get('orderId') and any(json.loads(l).get('eventType')=='ORDER_REQUEST' and json.loads(l).get('orderId')==x['orderId'] for l in lines):raise ValueError('duplicate order request')
            if x.get('eventId') and any(json.loads(l).get('eventId')==x['eventId'] for l in lines):raise ValueError('duplicate event ID')
            x['prevHash']=prev['recordHash']
        else:x['prevHash']='GENESIS'
        canonical=json.dumps(x,sort_keys=True,separators=(',',':'));x['recordHash']=hashlib.sha256(canonical.encode()).hexdigest()
        with self.path.open('ab') as f:f.write((json.dumps(x,sort_keys=True)+'\n').encode());f.flush();os.fsync(f.fileno())
        return x
    def verify(self):
        prev='GENESIS';ids=set();orders=set()
        if not self.path.exists():return True
        for line in self.path.read_text().splitlines():
            x=json.loads(line);h=x.pop('recordHash');
            if x['prevHash']!=prev or hashlib.sha256(json.dumps(x,sort_keys=True,separators=(',',':')).encode()).hexdigest()!=h: return False
            if x.get('eventId') in ids:return False
            if x.get('eventType')=='ORDER_REQUEST' and x.get('orderId') in orders:return False
            ids.add(x.get('eventId'))
            if x.get('eventType')=='ORDER_REQUEST' and x.get('orderId'):orders.add(x['orderId'])
            prev=h
        return True
