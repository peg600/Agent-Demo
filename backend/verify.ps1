# PowerShell 7.3+. All databases and dependencies must already be prepared.
# No package installation, daily environment, or live service is needed by default.
[CmdletBinding()]
param(
    [ValidateSet('style','contracts','m1','qa','dispatch','forms','api','ingestion')]
    [string[]]$Suite = @('style','contracts','m1','qa','dispatch','forms','api','ingestion'),
    [switch]$NodeReplay,
    [switch]$Docling,
    [switch]$Live
)
#requires -Version 7.3
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

function Test-GardPythonStyle {
    $image = 'python:3.13.15-slim-bookworm@sha256:2325bb286ec344af3e5898cc224b5844e2707ac6e26b1632516fd3edc84a5e26'
    $options = @(
        'run','--rm','--pull=never','--network=none','--read-only','--cap-drop=ALL',
        '--security-opt=no-new-privileges','--user=65534:65534','--env','RUFF_NO_CACHE=true',
        '--mount',"type=bind,readonly,source=$PWD/backend,target=/project/backend",
        '--mount',"type=bind,readonly,source=$PWD/.local/linux-packages,target=/opt/deps",
        '--workdir','/project/backend',$image,'/opt/deps/bin/ruff'
    )
    # Windows bind mounts report all files as executable.
    docker @options check --output-format concise --extend-ignore EXE002 src tests alembic acceptance
    docker @options format --check src tests alembic acceptance
}

function Invoke-GardSuite {
    param([string]$Group,[string[]]$Files)
    if (-not $Files.Count) { throw "No test files registered for $Group" }
    if ($Group -eq 'm1') {
        # The M1 runner mounts no application database and owns exactly these two files.
        node backend/run.mjs test | Tee-Object -Variable log
    } else {
        & "$PSScriptRoot/check.ps1" -Suite $Group -Cases ($Files + @('-rs','--tb=short')) |
            Tee-Object -Variable log
    }
    if ($LASTEXITCODE -ne 0) { throw "$Group failed with exit code $LASTEXITCODE" }
    if ($log -match '\d+ skipped\b') { throw "Unexpected skipped tests in $Group" }
}

Push-Location "$PSScriptRoot/.."
try {
    $groups = @{}
    foreach ($file in Get-ChildItem -LiteralPath "$PSScriptRoot/tests" -Recurse -File -Filter 'test_*.py') {
        # Each file belongs to exactly one suite. Requiring a mapping prevents silent omissions.
        $group = switch -Regex ($file.BaseName) {
            '^test_(compatibility|database)$' { 'm1'; break }
            '^test_(api|catalogue|evaluate)(_|$)' { 'api'; break }
            '^test_dispatch(_|$)' { 'dispatch'; break }
            '^test_forms(_|$)' { 'forms'; break }
            '^test_ingestion(_|$)' { 'ingestion'; break }
            '^test_(boundaries|contracts|coordination|observe|policy|runtime|supervisor|targets)(_|$)' { 'qa'; break }
            default { throw "Assign a dedicated suite for $($file.Name) in backend/verify.ps1" }
        }
        $path = [IO.Path]::GetRelativePath($PSScriptRoot,$file.FullName).Replace('\','/')
        if (-not $groups.ContainsKey($group)) { $groups[$group] = @() }
        $groups[$group] += $path
    }
    foreach ($selected in $Suite) {
        Write-Output "Running $selected"
        switch ($selected) {
            'style' { Test-GardPythonStyle }
            'contracts' {
                node node_modules/typescript/bin/tsc --noEmit --project packages/contracts/tsconfig.json
                node backend/baseline/check-contracts.mjs
            }
            default { Invoke-GardSuite -Group $selected -Files $groups[$selected] }
        }
    }
    if ($NodeReplay) { node backend/baseline/replay/capture.mjs }
    if ($Docling) {
        $previous = $env:GARD_TEST_DOCLING
        try {
            $env:GARD_TEST_DOCLING = '1'
            node --test backend/docling/bridge.test.mjs
        } finally { $env:GARD_TEST_DOCLING = $previous }
    }
    if ($Live) { node backend/baseline/browser.mjs }
} finally { Pop-Location }
