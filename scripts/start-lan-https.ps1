<#
.SYNOPSIS
  用局域网 HTTPS 启动完整本地栈，供手机真机测试（麦克风只在 HTTPS 下可用）。

.DESCRIPTION
  1. 复用 start-infra.ps1 启动/迁移本地 Supabase（不重置数据）；
  2. 复用 configure-compose.py 生成 .tools/compose.env；
  3. 启动 deploy/compose.lan.yaml（api + 同域认证构建的 web + Caddy 本地 CA 网关）；
  4. 导出 Caddy 根证书到 .tools/lan-https/，打印手机访问地址和证书指纹。
  -Tunnel 额外启动 Cloudflare 临时隧道（可选后备，只用虚构数据）。-Down 停止此栈（保留证书卷）。
  详见 docs/真机测试/局域网HTTPS与证书.md。
#>
param(
    [string]$Python = 'python',
    # 不指定时自动选择有默认网关且已连接网卡的 IPv4 地址。
    [string]$LanIp,
    [switch]$Tunnel,
    [switch]$SkipInfra,
    [switch]$Down
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$composeArgs = @('compose', '--env-file', '.tools/compose.env', '-f', 'deploy/compose.lan.yaml')

function Test-PrivateIPv4([string]$Address) {
    $ip = $null
    if (-not [System.Net.IPAddress]::TryParse($Address, [ref]$ip)) { return $false }
    if ($ip.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) { return $false }
    $b = $ip.GetAddressBytes()
    return ($b[0] -eq 10) -or ($b[0] -eq 172 -and $b[1] -ge 16 -and $b[1] -le 31) -or ($b[0] -eq 192 -and $b[1] -eq 168)
}

function Find-LanIp {
    # 有默认网关的已连接网卡通常就是 Wi-Fi/有线局域网；排除 WSL/Hyper-V 虚拟网卡。
    $candidates = Get-NetIPConfiguration |
        Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter.Status -eq 'Up' } |
        ForEach-Object { $_.IPv4Address.IPAddress } |
        Where-Object { Test-PrivateIPv4 $_ }
    $first = @($candidates) | Select-Object -First 1
    if (-not $first) { throw 'Cannot detect a private LAN IPv4 address. Pass -LanIp 192.168.x.x.' }
    if (@($candidates).Count -gt 1) { Write-Warning "Several LAN addresses found ($($candidates -join ', ')); using $first. Pass -LanIp to choose." }
    return $first
}

Push-Location $root
try {
    if (-not $LanIp) { $LanIp = Find-LanIp }
    if (-not (Test-PrivateIPv4 $LanIp)) { throw "LAN IP must be a private IPv4 address: $LanIp" }
    # Compose 读取进程环境变量做插值（优先于 env 文件）。
    $env:LAN_IP = $LanIp

    if ($Down) {
        # 不传 -v：保留 caddy_lan_data，手机已安装的根证书继续有效。
        & docker @composeArgs --profile tunnel down
        if ($LASTEXITCODE -ne 0) { throw 'Compose down failed.' }
        return
    }

    if (-not $SkipInfra) {
        & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'start-infra.ps1') -Python $Python
        if ($LASTEXITCODE -ne 0) { throw 'Infrastructure initialization failed.' }
    }
    & $Python scripts/configure-compose.py
    if ($LASTEXITCODE -ne 0) { throw 'Compose configuration failed.' }

    $profileArgs = @()
    if ($Tunnel) { $profileArgs = @('--profile', 'tunnel') }
    & docker @composeArgs @profileArgs up -d --build --wait
    if ($LASTEXITCODE -ne 0) { throw 'LAN compose startup failed. Check container logs and that port 8443/8081 is free.' }

    # 导出公开根证书（不导出私钥），并打印 SHA-256 指纹供手机上核对。
    $caDir = Join-Path $root '.tools/lan-https'
    New-Item -ItemType Directory -Force -Path $caDir | Out-Null
    $caFile = Join-Path $caDir 'caddy-root.crt'
    & docker @composeArgs cp gateway:/data/caddy/pki/authorities/local/root.crt $caFile
    if ($LASTEXITCODE -ne 0) { throw 'Root certificate export failed.' }
    $cert = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($caFile)
    # 手动计算，兼容 Windows PowerShell 5.1（.NET Framework）。
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $fingerprint = ($sha.ComputeHash($cert.RawData) | ForEach-Object { $_.ToString('X2') }) -join ':'

    Write-Host ''
    Write-Host "App (HTTPS):        https://${LanIp}:8443"
    Write-Host "Root CA download:   http://${LanIp}:8081/caddy-root.crt  (also saved to $caFile)"
    Write-Host "Root CA subject:    $($cert.Subject)"
    Write-Host "Root CA SHA-256:    $fingerprint"
    Write-Host 'Phone and PC must be on the same Wi-Fi; see docs/真机测试/局域网HTTPS与证书.md'

    if ($Tunnel) {
        # 临时隧道地址只出现在 cloudflared 日志里，每次启动都不同。
        $url = $null
        for ($i = 0; $i -lt 30 -and -not $url; $i++) {
            Start-Sleep -Seconds 2
            $logs = (& docker @composeArgs logs tunnel 2>&1) -join "`n"
            if ($logs -match 'https://[a-z0-9-]+\.trycloudflare\.com') { $url = $Matches[0] }
        }
        if ($url) {
            Write-Host "Quick tunnel (FICTIONAL DATA ONLY): $url"
        } else {
            Write-Warning "Tunnel URL not found yet; run: docker compose --env-file .tools/compose.env -f deploy/compose.lan.yaml logs tunnel"
        }
    }
} finally { Pop-Location }
