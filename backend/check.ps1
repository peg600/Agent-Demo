param(
    [ValidateSet("dispatch","api","forms","ingestion","qa","integration","rehearsal")][string]$Suite = "qa",
    [string[]]$Cases = @("tests")
)
$ErrorActionPreference="Stop"
$PSNativeCommandUseErrorActionPreference=$true
Push-Location "$PSScriptRoot/.."
try {
    docker run --rm --pull never --read-only --cap-drop ALL --security-opt no-new-privileges --user 65534:65534 --network gard-python_default --tmpfs /tmp:rw,nosuid,size=64m `
      --mount "type=bind,readonly,source=$PWD/backend,target=/project/backend" `
      --mount "type=bind,readonly,source=$PWD/.local/linux-packages,target=/opt/deps" `
      --mount "type=bind,readonly,source=$PWD/.local/migration.env,target=/project/.local/migration.env" `
      --mount "type=bind,readonly,source=$PWD/tests/fixtures,target=/project/tests/fixtures" `
      --mount "type=bind,readonly,source=$PWD/knowledge,target=/project/knowledge" `
      -w /project/backend --env GARD_SESSION_SECRET=fixture-only-000000000000000000000000000000000000000000000 --env GARD_WEB_ORIGIN=http://127.0.0.1:5174 --env GARD_MEASURE_REPLAY --env GARD_MIGRATION_CONTAINER=1 --env GARD_DATABASE="gard_python_$Suite" --env PYTHONPATH=/project/backend/src:/opt/deps `
      python:3.13.15-slim-bookworm@sha256:2325bb286ec344af3e5898cc224b5844e2707ac6e26b1632516fd3edc84a5e26 python -B -m pytest -p no:cacheprovider -q @Cases
} finally { Pop-Location }
