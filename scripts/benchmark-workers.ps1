param([switch]$SkipBuild)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$project = 'gard-load-' + [Guid]::NewGuid().ToString('N').Substring(0, 10)
$compose = @('compose', '-p', $project, '-f', (Join-Path $root 'tests/load/compose.yaml'))
$output = Join-Path $root ".local/benchmarks/$project"
$failedSamples = @()
Push-Location $root
try {
  if (!$SkipBuild) {
    docker build -t gard-agent:local .
    if ($LASTEXITCODE -ne 0) { throw 'Application image build failed.' }
  }
  New-Item -ItemType Directory -Path $output -Force | Out-Null
  foreach ($replicas in 1, 2, 4) {
    docker @compose up -d --wait --scale "worker=$replicas"
    if ($LASTEXITCODE -ne 0) { throw 'Load-test stack failed to start.' }
    $workers = @(docker @compose ps -q --status running worker)
    if ($LASTEXITCODE -ne 0 -or $workers.Count -ne $replicas) { throw 'Unexpected running worker count.' }
    $report = Join-Path $output "$replicas.json"
    node tests/load/mixed.mjs --api http://127.0.0.1:53101 --workers $replicas --out $report
    if ($LASTEXITCODE -ne 0) {
      if (!(Test-Path -LiteralPath $report -PathType Leaf)) { throw "No complete report for $replicas workers." }
      $failedSamples += $replicas
    }
  }
  Write-Host "Benchmark reports: $output"
  if ($failedSamples.Count) { throw "Unsuccessful samples in these worker groups: $failedSamples. See the completed reports." }
} finally {
  try {
    docker @compose down
    if ($LASTEXITCODE -ne 0) { Write-Warning "Check the disposable Compose project $project." }
  } finally {
    Pop-Location
  }
}
