param([switch]$Refresh, [switch]$Daily)
$ErrorActionPreference='Stop'
$PSNativeCommandUseErrorActionPreference=$true
Push-Location "$PSScriptRoot/.."
try {
    if ($Refresh) {
        $env:UV_PYTHON_INSTALL_DIR="$PWD\.local\python"
        $env:UV_SYSTEM_CERTS='true'
        uv export --project backend --locked --no-emit-project -o .local/linux.txt --quiet
        uv pip install -r .local/linux.txt --require-hashes --target .local/linux-packages --python-version 3.13.15 --python-platform x86_64-manylinux_2_28 --only-binary :all: --no-compile-bytecode --link-mode copy
    }
    $image = if ($Daily) { 'gard-python:daily-040' } else { 'gard-python:039' }
    docker build --network none --pull=false --build-context packages=.local/linux-packages --tag $image -f backend/Dockerfile backend
} finally { Pop-Location }
