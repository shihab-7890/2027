import sys,unittest,tempfile,json,hashlib
from pathlib import Path
sys.path.insert(0,str(Path(__file__).parent))
from execution_recorder import AppendOnlyLedger,normalize
class FreezeTests(unittest.TestCase):
 def event(self,**kw):
  x={'eventId':'e1','eventType':'TRADE_CLOSED','strategyId':'B0','decisionTimestamp':'2026-01-01T10:00:00Z','fillTimestamp':'2026-01-01T10:01:00Z','exitTimestamp':'2026-01-01T10:05:00Z','direction':'LONG','actualFill':2000.0,'exitPrice':2002.0,'riskUsdPerOz':2.0,'sizeOz':1.0,'bid':2001.9,'ask':2002.1,'commissionUsd':1.0,'financingUsd':0.2,'entrySlippageUsdPerOz':0.05,'exitSlippageUsdPerOz':0.03};x.update(kw);return x
 def test_cost_reconciliation_and_r(self):
  x=normalize(self.event());self.assertAlmostEqual(x['grossPnlUsd'],2);self.assertAlmostEqual(x['netPnlUsd'],0.8);self.assertAlmostEqual(x['grossR'],1);self.assertAlmostEqual(x['netR'],0.4)
 def test_missing_costs_never_assumed_zero(self):
  x=normalize(self.event(commissionUsd=None,bid=None,ask=None));self.assertIsNone(x['netPnlUsd']);self.assertIn('COMMISSION_UNAVAILABLE',x['missingDataFlags']);self.assertIn('SPREAD_UNAVAILABLE',x['missingDataFlags'])
 def test_reserved_and_timezone(self):
  with self.assertRaises(ValueError):normalize(self.event(decisionTimestamp='2026-12-30T00:00:00Z'))
  with self.assertRaises(ValueError):normalize(self.event(decisionTimestamp='2026-01-01T10:00:00'))
 def test_duplicate_order_request_and_append_only_hash_chain(self):
  with tempfile.TemporaryDirectory() as d:
   l=AppendOnlyLedger(Path(d)/'ledger.jsonl');l.append(self.event(eventId='a',eventType='ORDER_REQUEST',orderId='o1'));l.append(self.event(eventId='b',eventType='FILL',orderId='o1'))
   with self.assertRaises(ValueError):l.append(self.event(eventId='c',eventType='ORDER_REQUEST',orderId='o1'))
   self.assertTrue(l.verify());before=(Path(d)/'ledger.jsonl').read_bytes()
   with self.assertRaises(ValueError):l.append(self.event(eventId='a'))
   self.assertEqual(before,(Path(d)/'ledger.jsonl').read_bytes())
 def test_tamper_detected(self):
  with tempfile.TemporaryDirectory() as d:
   p=Path(d)/'x.jsonl';l=AppendOnlyLedger(p);l.append(self.event());x=json.loads(p.read_text());x['grossPnlUsd']=999;p.write_text(json.dumps(x)+'\n');self.assertFalse(l.verify())
 def test_paper_isolation(self):
  x=normalize(self.event());self.assertIsNone(x.get('liveOrderId'));self.assertEqual(x['strategyVersion'],'B0_V4_5_COMPOUNDER_FROZEN')
if __name__=='__main__':unittest.main(verbosity=2)
