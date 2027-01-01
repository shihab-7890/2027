"""Create final Phase 12.5 checksummed manifest and ZIP."""
import json,hashlib,zipfile,subprocess,sys
from pathlib import Path
P=Path('data/audit/phase12_5');m=json.loads((P/'01_SYSTEM_FREEZE_MANIFEST.json').read_text())
files={}
for p in sorted(P.rglob('*')):
 if p.is_file() and p.name not in ('14_RESEARCH_MANIFEST.json','FINAGE_PHASE12_5_COMPLETE_RESEARCH.zip'):
  files[str(p.relative_to(P))]={'sha256':hashlib.sha256(p.read_bytes()).hexdigest(),'bytes':p.stat().st_size}
manifest={'phase':'12.5','freezeManifestSha256':hashlib.sha256((P/'01_SYSTEM_FREEZE_MANIFEST.json').read_bytes()).hexdigest(),'gitCommit':m['gitCommit'],'reserveExclusive':m['reserveExclusive'],'strategyLogicChanged':False,'productionBehaviorChanged':False,'reservedDataAccessed':False,'decision':'B. ENGINEERING_REMEDIATION_REQUIRED','files':files}
(P/'14_RESEARCH_MANIFEST.json').write_text(json.dumps(manifest,indent=2)+'\n')
z=P/'FINAGE_PHASE12_5_COMPLETE_RESEARCH.zip'
with zipfile.ZipFile(z,'w',zipfile.ZIP_DEFLATED,compresslevel=6) as a:
 for p in sorted(P.rglob('*')):
  if p.is_file() and p!=z:a.write(p,p.relative_to(P))
with zipfile.ZipFile(z) as a:
 assert a.testzip() is None
 for n,v in files.items():assert hashlib.sha256(a.read(n)).hexdigest()==v['sha256'],n
print('ZIP PASS',len(files),'checksummed files',z.stat().st_size,'bytes',hashlib.sha256(z.read_bytes()).hexdigest())
