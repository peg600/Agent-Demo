#requires -Version 7.4
# One-time local switch. The original checkout, containers and data are the rollback point.
[CmdletBinding()]
param([switch]$SwitchDaily)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$old = 'G:\Agent-Demo'
$legacy = @('gard-local-api-1','gard-local-worker-1','gard-local-worker-2')
$newApp = @('gard-daily-api-1','gard-daily-worker-1','gard-daily-worker-2')
function Assert-Drained([switch]$Disconnected) {
    $sql = @'
select (select count(*) from app.workflow_runs where status in ('queued','running','waiting_input'))
  + (select count(*) from app.workflow_tasks where status in ('queued','running','waiting_input'))
  + (select count(*) from app.ingestion_items where status in ('queued','processing','failed'))
  + (select count(*) from app.ingestion_steps where status='running'),
  (select count(*) from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid() and backend_type='client backend')
'@
    $counts = docker exec gard-local-postgres-1 psql -XAt -v ON_ERROR_STOP=1 -U gard_dev -d gard_agent -c $sql
    if ($counts -notmatch '^0\|\d+$' -or ($Disconnected -and $counts -ne '0|0')) { throw 'Old queue or client still active' }
}

function Wait-DailyProxy {
    for ($i=0;$i -lt 45;$i++) {
        try {
            if ((Invoke-RestMethod http://127.0.0.1:3001/health/ready -TimeoutSec 3).status -eq 'ready' -and
                (Invoke-RestMethod http://127.0.0.1:5173/health/ready -TimeoutSec 3).status -eq 'ready') {return}
        } catch {}
        Start-Sleep -Seconds 1
    }
    throw 'API or 5173 proxy failed readiness'
}

function Assert-DailyWorkers {
    $locks = docker exec gard-daily-db-postgres-1 psql -XAt -v ON_ERROR_STOP=1 -U gard_python_owner -d gard_python_daily -c "select count(distinct pid) from pg_locks where locktype='advisory' and database=(select oid from pg_database where datname=current_database()) and classid=193805 and objid=1 and objsubid=2 and mode='ShareLock' and granted"
    if ($locks -ne '2') { throw 'Expected two PostgreSQL Worker leases' }
}
function Test-DailyReader {
    $probe = @'
import httpx
from pathlib import Path
token=Path('/run/secrets/PYTHON_ES_API_KEY').read_text().strip()
r=httpx.post('http://gard-local-es01-1:9200/gard_python_daily_lots_read/_search',headers={'Authorization':'ApiKey '+token},json={'size':0},trust_env=False,timeout=5)
assert r.status_code == 200 and r.json()['hits']['total']['value']==0
print('New daily read alias verified, zero records')
'@
    $probe | docker exec -i gard-daily-worker-1 python -B -
}
Push-Location "$PSScriptRoot/.."
try {
    if ((git branch --show-current) -ne 'codex/python-backend') {throw 'Wrong checkout'}
    if ((git -C $old branch --show-current) -ne 'main') {throw 'Unexpected original checkout'}
    $expected = docker image inspect gard-agent:task036 --format '{{.Id}}'
    foreach ($container in $legacy) {
        if ((docker inspect $container --format '{{.State.Status}} {{.Image}}') -ne "running $expected") { throw 'Check original containers' }
    }
    docker image inspect gard-python:daily-040 --format '{{.Id}}'
    Wait-DailyProxy
    Assert-Drained
    node backend/run.mjs ready $old daily
    node backend/app.mjs status $old daily
    $empty = docker exec gard-daily-db-postgres-1 psql -XAt -v ON_ERROR_STOP=1 -U gard_python_owner -d gard_python_daily -c "select not exists(select from app.visitors) and not exists(select from app.ingestion_jobs) and not exists(select from app.workflow_runs)"
    if ($empty -ne 't') {throw 'Already used daily database'}
    if (!$SwitchDaily) {Write-Output 'Preflight only';return}
    node backend/ingest.mjs $old daily init-es
    try {
        docker stop --timeout 25 gard-local-api-1
        Assert-Drained
        docker stop --timeout 25 gard-local-worker-1 gard-local-worker-2
        Assert-Drained -Disconnected
        node backend/daily-backup.mjs
        node backend/run.mjs import $old daily
        node backend/run.mjs verify $old daily
        Assert-Drained -Disconnected
        node backend/app.mjs up $old daily
        Wait-DailyProxy
        Assert-DailyWorkers
        Test-DailyReader
        if ((Invoke-RestMethod http://127.0.0.1:3001/health/live).status -ne 'ok') {throw 'Liveness failed'}
        if ((Invoke-RestMethod http://127.0.0.1:5173/api/auction-sessions).total -ne 44) {throw 'Catalogue mismatch'}
        node backend/baseline/browser.mjs --daily
        $health = node backend/ingest.mjs $old daily health | ConvertFrom-Json
        if ($health.ready -ne $true) {throw 'Offline health failed'}
        Assert-DailyWorkers
        Wait-DailyProxy
        Write-Output 'Python daily verified'
    } catch {
        $failure = $_
        Write-Warning 'Cutover failed. Restoring the original services without changing their data.'
        # No Compose configuration or secrets required if the new deployment is only partly up.
        $deployed = @(docker ps -a --filter label=com.docker.compose.project=gard-daily --format '{{.Names}}' | Where-Object { $_ -in $newApp })
        if ($deployed.Count) {
            try { docker stop --timeout 25 @deployed }
            catch { Write-Warning 'Checking the remaining Python processes after a partial stop' }
            $active = @(docker ps --filter label=com.docker.compose.project=gard-daily --format '{{.Names}}' | Where-Object { $_ -in $newApp })
            if ($active.Count) { docker stop --timeout 45 @active }
            if (docker ps --filter label=com.docker.compose.project=gard-daily --format '{{.Names}}' | Where-Object { $_ -in $newApp }) {
                throw 'Python is still serving. Check the port and stop Python before restarting Node.'
            }
        }
        docker start gard-local-worker-1 gard-local-worker-2
        docker start gard-local-api-1
        Wait-DailyProxy
        Write-Output 'Original API, workers and 5173 proxy restored'
        throw $failure
    }
} finally { Pop-Location }
