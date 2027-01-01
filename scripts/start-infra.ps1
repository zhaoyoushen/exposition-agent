param([string]$Python = 'python', [switch]$Restart)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'use-local-node.ps1')
# Use existing Docker Desktop; never reset volumes during normal startup.
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA 'Programs/DockerDesktop/resources/bin'),
        'C:/Program Files/Docker/Docker/resources/bin'
    )
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath (Join-Path $candidate 'docker.exe')) {
            $env:PATH = $candidate + [IO.Path]::PathSeparator + $env:PATH
            break
        }
    }
}
Push-Location $projectRoot
try {
    if (-not $env:SUPABASE_WORKDIR) {
        # 真机测试的目录漏写 -DeviceTest 时，会改到日常开发的数据库：在启动任何东西之前拒绝。
        & $Python scripts/device_stack.py refuse-default
        if ($LASTEXITCODE -ne 0) { throw 'Refusing to use the default local stack from this directory (reason above).' }
    }
    & docker info --format '{{.ServerVersion}}'
    if ($LASTEXITCODE -ne 0) { throw 'Start Docker Desktop first.' }
    New-Item -ItemType Directory -Force -Path .tools | Out-Null
    if ($Restart) {
        # 普通 stop 保留数据卷；用于变更启用的服务列表，绝不传 --no-backup。
        & npm.cmd run infra:stop
        if ($LASTEXITCODE -ne 0) { throw 'Local Supabase stop failed.' }
    }
    # Supabase startup output may contain local credentials; keep it out of shared console logs.
    $infraProcess = Start-Process -FilePath (Get-Command npm.cmd).Source `
        -ArgumentList @('run', 'infra:start') -WindowStyle Hidden -Wait -PassThru `
        -RedirectStandardOutput (Join-Path $projectRoot '.tools/infra-start.log') `
        -RedirectStandardError (Join-Path $projectRoot '.tools/infra-start-error.log')
    if ($infraProcess.ExitCode -ne 0) { throw 'Local Supabase startup failed. See .tools/infra-start-error.log.' }
    & $Python scripts/configure-local.py
    if ($LASTEXITCODE -ne 0) { throw 'Local configuration or migration failed.' }
    # 用别的配置目录时（start-lan-https.ps1 -DeviceTest）端口不同，由调用方打印。
    if (-not $env:SUPABASE_WORKDIR) { Write-Host 'Auth: http://127.0.0.1:54321; Mail: http://127.0.0.1:54324' }
} finally { Pop-Location }
