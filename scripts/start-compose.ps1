param([string]$Python = 'python')
$ErrorActionPreference = 'Stop'
# 先切到仓库根目录再用 $Python：相对路径一律从根目录算，从哪里运行都一样。
Push-Location (Split-Path $PSScriptRoot -Parent)
try {
    # 真机测试的目录不能用平时的方式启动：在启动任何东西之前拒绝。
    & $Python scripts/device_stack.py refuse-default
    if ($LASTEXITCODE -ne 0) { throw 'Refusing to use the default local stack from this directory (reason above).' }
    # Initialize existing infrastructure without resetting data.
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'start-infra.ps1') -Python $Python
    if ($LASTEXITCODE -ne 0) { throw 'Infrastructure initialization failed.' }
    & $Python scripts/configure-compose.py
    if ($LASTEXITCODE -ne 0) { throw 'Compose configuration failed.' }
    & docker compose --env-file .tools/compose.env up -d --build --wait
    if ($LASTEXITCODE -ne 0) { throw 'Compose startup failed. Check port 3000/8000 and container logs.' }
    $webPort = '3000'
    $portLine = Get-Content '.tools/compose.env' | Where-Object { $_ -match '^WEB_PORT=' } | Select-Object -First 1
    if ($portLine -match '^WEB_PORT=[\x27\x22]?([0-9]+)') { $webPort = $Matches[1] }
    Write-Host "Web: http://127.0.0.1:$webPort; API docs: http://127.0.0.1:8000/docs"
} finally { Pop-Location }
