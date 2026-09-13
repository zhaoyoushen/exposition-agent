# Dot-source this file to add the project-local Node to this terminal only.
$projectRoot = Split-Path -Parent $PSScriptRoot
$projectNode = Join-Path $projectRoot '.tools/node-v24.21.0-win-x64'
if (Test-Path -LiteralPath (Join-Path $projectNode 'node.exe')) {
    $env:PATH = $projectNode + [IO.Path]::PathSeparator + $env:PATH
}
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    throw 'Node.js is missing. Run scripts/install-node.ps1 first.'
}
