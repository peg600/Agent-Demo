#requires -Version 7.3
# Build the shared browser contract only. No dependency on apps/api/dist.
$ErrorActionPreference='Stop'
$PSNativeCommandUseErrorActionPreference=$true
Push-Location "$PSScriptRoot/.."
$previous = $env:API_HOST,$env:API_PORT,$env:WEB_PORT
try {
    $env:API_HOST='127.0.0.1'
    $env:API_PORT='3002'
    $env:WEB_PORT='5174'
    pnpm --filter @gard/contracts build
    pnpm --dir apps/web dev --host 127.0.0.1 --strictPort
} finally {
    $env:API_HOST,$env:API_PORT,$env:WEB_PORT = $previous
    Pop-Location
}
