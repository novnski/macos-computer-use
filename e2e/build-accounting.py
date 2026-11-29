"""Failure contract: deleted compiler children must not abort actual CLI accounting.
Unknown I/O failures still fail closed. Real Git, filesystem churn and project CLI;
no mocks, compiler admission changes or unit tests. Runs in the reusable guest only.
"""
import json,os,shutil,subprocess,tempfile,time
from pathlib import Path
assert os.environ.get('MACOS_COMPUTER_USE_E2E_VM')=='1','guest-only'
project=Path(__file__).resolve().parent.parent
artifact=project/'artifacts/build-accounting';artifact.mkdir(parents=True,exist_ok=True)
root=Path(tempfile.mkdtemp(prefix='mcu-accounting-'))
records=[];child=None;outcome='failed'
try:
 (root/'scripts').mkdir();shutil.copy2(project/'scripts/cargo.py',root/'scripts/cargo.py')
 subprocess.run(['git','init','-q',str(root)],check=True,capture_output=True)
 churn_root=root/'target/churn';churn_root.mkdir(parents=True)
 child=subprocess.Popen(['python3','-c',"import pathlib,shutil,sys\nr=pathlib.Path(sys.argv[1])\nwhile True:\n for n in range(256):\n  p=r/('rmeta-'+str(n));p.mkdir(exist_ok=True);(p/'object').write_bytes(b'x'*1024)\n for p in r.iterdir(): shutil.rmtree(p)",str(churn_root)],stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
 for i in range(20):
  p=subprocess.run([str(project/'dist/mcu-dev'),'cargo','--source-checkout',str(root),'--','--status'],cwd=root,env=dict(os.environ,MCU_BUILD_CACHE='0'),capture_output=True,text=True,timeout=30)
  records.append({'sample':i,'exit':p.returncode,'stdout':p.stdout,'stderr':p.stderr})
  assert p.returncode==0,p.stderr
  status=json.loads(p.stdout);assert status['totalBytes']>=0
  assert child.poll() is None,'churn owner failed'
 outcome='passed'
finally:
 if child is not None:
  child.terminate();child.wait(timeout=10)
 (artifact/'result.json').write_text(json.dumps({'outcome':outcome,'samples':records,'churnStderr':child.stderr.read().decode() if child and child.stderr else ''},indent=2))
 shutil.rmtree(root)
 print(json.dumps({'outcome':outcome,'samples':len(records),'artifact':str(artifact)}))
