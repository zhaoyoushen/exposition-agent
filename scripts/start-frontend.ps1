param([int]$Port = 3000)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'use-local-node.ps1')
Push-Location (Join-Path $projectRoot 'apps/web')
try {
    & npm.cmd run dev -- --port $Port
    $result = $LASTEXITCODE
} finally {
    Pop-Location
}
exit $result
