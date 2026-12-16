#requires -Version 7.4
param([switch]$ReplaceOriginal)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot/..").Path
$web = Join-Path $root 'apps/web'
$vite = Join-Path $web 'node_modules/vite/bin/vite.js'
if (!(Test-Path -LiteralPath $vite)) { throw 'Build the Python checkout frontend first' }
$old = Get-NetTCPConnection -State Listen -LocalPort 5173 -ErrorAction SilentlyContinue
if ($old) {
    $process = Get-CimInstance Win32_Process -Filter "ProcessId=$($old.OwningProcess)"
    if ($process.Name -ne 'node.exe') { throw 'Unexpected port owner' }
    if ($process.CommandLine.Contains($vite)) { Write-Output 'Daily Vite already running'; return }
    if (!$ReplaceOriginal -or !$process.CommandLine.Contains('G:\Agent-Demo\apps\web\node_modules\vite\bin\vite.js')) {
        throw 'Expected the original local Vite process only'
    }
    if ((Get-NetTCPConnection -State Listen -LocalPort 5173).OwningProcess -ne $process.ProcessId) { throw 'Port changed' }
    Stop-Process -Id $process.ProcessId -ErrorAction Stop
}
$p = Start-Process -FilePath (Get-Command node.exe).Source -ArgumentList @("`"$vite`"",'--host','127.0.0.1','--port','5173','--strictPort') -WorkingDirectory $web -WindowStyle Hidden -PassThru -Environment @{API_HOST='127.0.0.1';API_PORT='3001';WEB_PORT='5173'}
for ($i=0;$i -lt 40;$i++) {
    if ($p.HasExited) {throw 'Vite exited'}
    try { if ((Invoke-WebRequest http://127.0.0.1:5173/chat -TimeoutSec 3).StatusCode -eq 200) {
        Write-Output "Daily Vite ready, pid $($p.Id)"; return
    }} catch {}
    Start-Sleep -Milliseconds 500
}
throw 'Vite not ready'
