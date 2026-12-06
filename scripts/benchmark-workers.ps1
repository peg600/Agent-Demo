param([switch]$SkipBuild, [switch]$CompareConcurrency, [switch]$Reverse)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$project = 'gard-load-' + [Guid]::NewGuid().ToString('N').Substring(0, 10)
$compose = @('compose', '-p', $project, '-f', (Join-Path $root 'tests/load/compose.yaml'))
$output = Join-Path $root ".local/benchmarks/$project"
$failedSamples = @()
$groups = if ($CompareConcurrency) { '1x2', '2x1', '2x2', '4x1' } else { '1x1', '2x1', '4x1' }
if ($Reverse) { [array]::Reverse($groups) }
$originalConcurrency = $env:GARD_LOAD_WORKER_CONCURRENCY
Push-Location $root
try {
  if (!$SkipBuild) {
    docker build -t gard-agent:local .
    if ($LASTEXITCODE -ne 0) { throw 'Application image build failed.' }
  }
  New-Item -ItemType Directory -Path $output -Force | Out-Null
  docker @compose up -d --wait api
  if ($LASTEXITCODE -ne 0) { throw 'Load-test API failed to start.' }
  $postgres = docker @compose ps -q --status running postgres
  if ($LASTEXITCODE -ne 0 -or !$postgres) { throw 'Missing load-test database.' }
  foreach ($group in $groups) {
    $replicas, $concurrency = ($group -split 'x') -as [int[]]
    $env:GARD_LOAD_WORKER_CONCURRENCY = "$concurrency"
    docker @compose up -d --wait --force-recreate --no-deps --scale "worker=$replicas" worker
    if ($LASTEXITCODE -ne 0) { throw 'Load-test workers failed to start.' }
    $workers = @(docker @compose ps -q --status running worker)
    if ($LASTEXITCODE -ne 0 -or $workers.Count -ne $replicas) { throw 'Unexpected running worker count.' }
    foreach ($worker in $workers) {
      $actual = docker exec $worker printenv WORKER_CONCURRENCY
      if ($LASTEXITCODE -ne 0 -or $actual -ne "$concurrency") { throw "Unexpected concurrency for worker $worker." }
    }
    $name = if ($CompareConcurrency) { $group } else { "$replicas" }
    $report = Join-Path $output "$name.json"
    Write-Host "Measuring $replicas worker(s) with concurrency $concurrency per process"
    node tests/load/mixed.mjs --api http://127.0.0.1:53101 --workers $replicas --concurrency $concurrency --worker-ids ($workers -join ',') --postgres-id $postgres --out $report
    if ($LASTEXITCODE -ne 0) {
      if (!(Test-Path -LiteralPath $report -PathType Leaf)) { throw "No complete report for $group." }
      $failedSamples += $group
    }
  }
  Write-Host "Benchmark reports: $output"
  if ($failedSamples.Count) { throw "Unsuccessful samples in these worker groups: $failedSamples. See the completed reports." }
} finally {
  try {
    docker @compose down
    if ($LASTEXITCODE -ne 0) { Write-Warning "Check the disposable Compose project $project." }
  } finally {
    $env:GARD_LOAD_WORKER_CONCURRENCY = $originalConcurrency
    Pop-Location
  }
}
