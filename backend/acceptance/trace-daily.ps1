#requires -Version 7.4
# Only verify this synthetic browser run in the local Langfuse project.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
Push-Location "$PSScriptRoot/../.."
try {
    $logs = node backend/baseline/browser.mjs --daily
    $logs | Where-Object { $_ -notmatch 'Synthetic trace' }
    $trace = (($logs | Where-Object { $_ -match 'Synthetic trace' }) -split ' ')[-1]
    if ($trace -notmatch '^[a-f0-9]{32}$') {throw 'No synthetic trace'}
    $reader = @'
import sys,httpx,time
from pathlib import Path
k=lambda s:Path('/run/secrets/GARD_TRACE_'+s).read_text().strip()
for i in range(10):
    time.sleep(2)
    r=httpx.get('http://host.docker.internal:3000/api/public/v2/observations?fields=core,basic,metadata&traceId='+sys.argv[1],auth=(k('PUBLIC'),k('SECRET')),trust_env=False,timeout=5)
    if r.status_code==200:
        obs=[o for o in r.json().get('data',[]) if o['traceId']==sys.argv[1]]
        kinds=[o.get('metadata',{}).get('kind') for o in obs]
        roots=[o['id'] for o in obs if o.get('isRootObservation') and o['name']=='message']
        if len(roots)==1 and 'api' in kinds and 'tool' in kinds and all(o['id']==roots[0] or o.get('parentObservationId')==roots[0] for o in obs):break
else:
    print('Trace incomplete, HTTP',r.status_code)
    raise SystemExit(1)
print('Langfuse synthetic observations:',len(kinds),'API:',kinds.count('api'),'tools:',kinds.count('tool'),'model:',kinds.count('model'))
'@
    $reader | docker exec -i gard-daily-api-1 python -B - $trace
} finally {Pop-Location}
