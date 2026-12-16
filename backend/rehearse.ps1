#requires -Version 7.3
# A closed drill. The Node comparison and Python image use distinct queues, cookies and ports.
[CmdletBinding()]
param([string]$Original = 'G:\Agent-Demo', [switch]$ReuseDrill)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$prior = $env:GARD_USE_IMAGE
$encoding = $env:PYTHONUTF8
$env:PYTHONUTF8 = '1'
$env:GARD_USE_IMAGE = '1'
$python = "$PSScriptRoot\..\.local\python\cpython-3.13.15-windows-x86_64-none\python.exe"

function Get-GardDrillState {
    $sql = @'
SELECT current_database()='gard_python_rehearsal' AND current_user='gard_python_owner'
 AND to_regnamespace('drizzle') IS NULL
 AND EXISTS (SELECT FROM app.auctions)
 AND NOT EXISTS (SELECT FROM app.workflow_runs WHERE status IN ('running','queued','waiting_input'))
 AND NOT EXISTS (SELECT FROM app.ingestion_jobs),
 NOT EXISTS (SELECT FROM app.conversations)
 AND NOT EXISTS (SELECT FROM app.workflow_runs)
 AND NOT EXISTS (SELECT FROM workflow.checkpoints)
'@
    docker exec gard-python-postgres-1 psql -XAt -v ON_ERROR_STOP=1 -U gard_python_owner -d gard_python_rehearsal -c $sql
}

function Test-GardDrillService([int]$Port) {
    if($Port -notin 3002,3003){ throw 'Unsupported port' }
    foreach ($endpoint in 'live','ready') {
        $data = Invoke-RestMethod "http://127.0.0.1:$Port/health/$endpoint" -TimeoutSec 5
        if ($data.status -ne @{live='ok';ready='ready'}[$endpoint]) { throw "Health failed on $Port" }
    }
    # First request after startup and two further requests to the same catalogue.
    1..3 | ForEach-Object { & $python -B backend/acceptance/live.py lot --port $Port }
}
Push-Location "$PSScriptRoot/.."
try {
    if (!(Test-Path -LiteralPath $python)) { throw 'Install worktree Python first' }
    if ((Invoke-WebRequest 'http://127.0.0.1:5174/chat' -TimeoutSec 5).StatusCode -ne 200) { throw 'Start isolated Web first' }
    $state = Get-GardDrillState
    if ($state -ne 't|t' -and !($ReuseDrill -and $state -eq 't|f')) { throw 'Need an empty rehearsal DB or explicit reuse of an idle drill' }
    # Hash normalized whitelisted rows on both isolated databases. Compare more than counts.
    $digest = foreach ($name in "gard_python", "gard_python_rehearsal") {
        $parts = foreach ($table in "auction_events","auctions","release_heads","release_versions") {
            "SELECT '$table', count(*), sha256(convert_to(string_agg(to_jsonb(t)::text,E'\n' ORDER BY to_jsonb(t)::text),'UTF8')) FROM app.$table t"
        }
        $query = ($parts -join ' UNION ALL ') + ' ORDER BY 1'
        (docker exec gard-python-postgres-1 psql -XAt -v ON_ERROR_STOP=1 -U gard_python_owner -d $name -c $query) -join ','
    }
    if ($digest.Count -ne 2 -or !$digest[0] -or $digest[0] -cne $digest[1]) { throw 'Rehearsal snapshot drift' }
    Write-Output "Rehearsal preflight (idle, empty) $state"
    node backend/run.mjs verify $Original
    node backend/acceptance/node.mjs up $Original
    Test-GardDrillService 3003
    try {
        node backend/app.mjs stop $Original
        node backend/acceptance/node.mjs stop $Original
        node backend/run.mjs verify $Original
        node backend/app.mjs up $Original rehearsal
        Test-GardDrillService 3002
        node backend/baseline/browser.mjs
        & $python -B backend/acceptance/live.py rule sessions
        node backend/acceptance/recovery.mjs --restart
        node backend/ingest.mjs $Original rehearsal health
        Write-Output "Rehearsal after restart $(Get-GardDrillState)"
    } finally {
        try {
            node backend/app.mjs stop $Original rehearsal
            node backend/acceptance/node.mjs up $Original
            Test-GardDrillService 3003
            Write-Output 'Node comparison rollback verified'
        } finally {
            try { node backend/acceptance/node.mjs stop $Original }
            finally { node backend/app.mjs up $Original integration }
        }
    }
    node backend/baseline/browser.mjs
    Write-Output 'Python integration restored'
} finally {
    $env:GARD_USE_IMAGE = $prior
    $env:PYTHONUTF8 = $encoding
    Pop-Location
}
