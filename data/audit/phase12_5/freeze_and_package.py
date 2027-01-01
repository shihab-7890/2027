"""Freeze hashes and package Phase 12.5. Run from repository root."""
import os,sys,json,hashlib,shutil,subprocess,zipfile,datetime,csv
from pathlib import Path
P=Path('data/audit/phase12_5');P.mkdir(parents=True,exist_ok=True); SNAP=P/'frozen-snapshot'
sources=['src/core/engine.ts','src/core/v4-playbook-engine.ts','src/core/range-analyzer.ts','src/core/sim-helpers.ts','src/core/portfolio-risk.ts','src/core/psychology-guard.ts','src/core/production-profiles.ts','src/core/config-resolver.ts','src/core/ring-buffer.ts','src/core/market-behaviour.ts','src/core/liquidity-trap.ts','src/core/vwap.ts','src/core/types.ts','src/components/DeskDashboard.tsx','src/data/finage-ws.ts','src/data/finage-rest.ts','package.json','tsconfig.json','.env.example','data/news-blackouts.json','data/audit/phase10c-11/research-runner.ts','data/audit/phase10c-11/02_RESEARCH_RULES_FROZEN.md','data/audit/phase10c-11/20_FINAL_TRADER_DECISION.md','data/audit/phase12/research.py','data/audit/phase12/test_research.py','data/audit/phase12/18_FINAL_DECISION.md','data/audit/phase12/12_OPENING_MOMENTUM_RECONSTRUCTION.csv','data/audit/phase12/03_MARKET_CONTEXT_FEATURES.csv','data/audit/phase12/source-data/02_RAW_1M_CANDLES.csv','data/audit/phase12/source-data/19_COMPLETE_TRADE_LEDGERS.csv','data/audit/phase12/source-data/12_DAILY_SIGNAL_COMPARISON.csv','data/audit/phase12/source-data/07_WINNER_VS_LOSER_ANALYSIS.csv','data/audit/phase12/source-data/09_SL_TP_DIAGNOSIS.csv']
if SNAP.exists():shutil.rmtree(SNAP)
SNAP.mkdir(parents=True)
files={}
for name in sources:
 src=Path(name)
 if not src.exists():raise FileNotFoundError(name)
 dst=SNAP/name;dst.parent.mkdir(parents=True,exist_ok=True);shutil.copyfile(src,dst)
 digest=hashlib.sha256(dst.read_bytes()).hexdigest();files[name]={'sha256':digest,'bytes':dst.stat().st_size}
commit=subprocess.check_output(['git','rev-parse','HEAD'],text=True).strip()
try:dirty=subprocess.check_output(['git','status','--porcelain'],text=True).splitlines()
except:dirty=[]
runtime={'node':subprocess.check_output(['node','--version'],text=True).strip(),'python':sys.version.split()[0],'platform':sys.platform,'npmLockPresent':Path('package-lock.json').exists(),'npmLockSha256':hashlib.sha256(Path('package-lock.json').read_bytes()).hexdigest() if Path('package-lock.json').exists() else None,'envExampleSha256':files['.env.example']['sha256'],'realEnvCopied':False}
versions={'B0':'B0_V4_5_COMPOUNDER_FROZEN','E02':'E02_P3_LONG_PENDING_FROZEN','OM':'OM_LONDON_NY_15M_FROZEN'}
parity=subprocess.run([sys.executable,'data/audit/phase12_5/run_checks.py'],capture_output=True,text=True,check=True)
freeze={'createdUtc':datetime.datetime.now(datetime.timezone.utc).isoformat(),'gitCommit':commit,'gitDirtyAtFreeze':dirty,'strategies':versions,'strategyChange':'NO','productionBehaviorChange':'NO','reservedDataAccessed':'NO','reserveExclusive':'2026-12-30T00:00:00Z','runtime':runtime,'baseline':{'trades':336,'wins':166,'losses':169,'breakevens':1,'winRatePct':49.4,'profitFactor':1.22,'netR':36.84},'E02':{'trades':366,'wins':185,'winRatePct':50.55,'profitFactor':1.27,'netR':48.88},'openingMomentum':{'entries':87,'scored':86,'wins':50,'losses':36,'unknown':1,'winRatePct':58.14,'grossR':25.77,'grossPF':1.72},'parityOutput':parity.stdout.strip(),'files':files}
(P/'01_SYSTEM_FREEZE_MANIFEST.json').write_text(json.dumps(freeze,indent=2)+'\n')
print('freeze files',len(files),'commit',commit)
