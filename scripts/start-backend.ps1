param([string]$Python = 'python', [int]$Port = 8000)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
# Use the current Anaconda interpreter. No activation or new environment required.
Push-Location (Join-Path $projectRoot 'backend')
try {
    & $Python -m uvicorn app.main:app --app-dir src --reload --host 127.0.0.1 --port $Port
    $result = $LASTEXITCODE
} finally {
    Pop-Location
}
exit $result
