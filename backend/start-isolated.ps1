# PowerShell 7. Never inherit the Node checkout's project, paths, credentials or ports.
param([switch]$NodeBaseline, [string]$Suffix = '')
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if ($Suffix -notmatch '^[a-z0-9_]{0,20}$') { throw 'Invalid database suffix' }
Push-Location "$PSScriptRoot/.."
try {
    if (Test-Path .env) { throw 'Use a separate worktree without the daily .env' }
    if ($env:GARD_MIGRATION_PASSWORD) { throw 'Unset the external migration password' }
    New-Item -ItemType Directory .local -Force | Out-Null
    if (!(Test-Path .local/migration.env)) {
        $secret = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
        Set-Content -Encoding ascii -LiteralPath .local/migration.env -Value "GARD_MIGRATION_PASSWORD=$secret"
    }
    docker compose -p gard-python --env-file .local/migration.env -f backend/compose.migration.yaml up -d --pull never --wait postgres
    if ($NodeBaseline) {
        foreach ($name in @('replay', "baseline$Suffix", "dispatch$Suffix", "queue$Suffix", "checkpoint$Suffix")) {
            $db = "gard_e2e_$name"
            $found = docker exec gard-python-postgres-1 psql -XAt -U gard_python_owner -d gard_python -c "SELECT 1 FROM pg_database WHERE datname='$db'"
            if (!$found) { docker exec gard-python-postgres-1 createdb -U gard_python_owner $db }
        }
    }
} finally {
    Pop-Location
}
