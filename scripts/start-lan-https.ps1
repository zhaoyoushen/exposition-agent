<#
.SYNOPSIS
  用局域网 HTTPS 启动完整本地栈，供手机真机测试（麦克风只在 HTTPS 下可用）。

.DESCRIPTION
  1. 复用 start-infra.ps1 启动/迁移本地 Supabase（不重置数据）；
  2. 复用 configure-compose.py 生成 .tools/compose.env；
  3. 启动 deploy/compose.lan.yaml（api + 同域认证构建的 web + Caddy 本地 CA 网关）；
  4. 导出 Caddy 根证书到 .tools/lan-https/，打印手机访问地址和证书指纹。
  -Tunnel 额外启动 Cloudflare 临时隧道（可选后备，只用虚构数据）。-Down 停止此栈（保留证书卷）。
  启动前自检：本地 Supabase 的端口（数据库、Auth/REST 网关、邮件收件箱）若监听在所有地址上，
  且没有覆盖这些端口、对全部网络类型生效的 Windows 防火墙入站阻止规则，则拒绝启动；
  组策略规定不合并本地防火墙规则（规则存在但不生效）时同样拒绝——
  同一 Wi-Fi 上的人可以用 CLI 公开的默认密码/密钥读库、看邮件接管账号。
  -SkipExposureCheck 跳过自检（默认关闭，只在确知网络可信时使用）。
  -DeviceTest 换成真机测试启动方式（EA-DEVICE-01）：转写和 AI 返回固定的虚构结果、不联网，
  收到的录音原样写进环境变量 DEVICE_TEST_AUDIO_DIR 指定的目录（仓库之外）。只能录虚构内容。
  数据库用单独的项目名和端口（scripts/device_stack.py），不碰日常开发的那一套；-Down 时一起停止，数据保留。
  只有这种方式允许 -LanIp 127.0.0.1，用来在电脑上彩排。
  不写 -Python 时，有 backend/.venv 就用它，没有才用 PATH 里的 python。
  只能在可信 Wi-Fi 上使用，不能在展会现场或公共网络上使用。
  详见 docs/真机测试/局域网HTTPS与证书.md。
#>
param(
    [string]$Python = 'python',
    # 不指定时自动选择有默认网关且已连接网卡的 IPv4 地址。
    [string]$LanIp,
    [switch]$Tunnel,
    [switch]$SkipInfra,
    [switch]$Down,
    [switch]$SkipExposureCheck,
    [switch]$DeviceTest
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$venvPython = Join-Path $root 'backend/.venv/Scripts/python.exe'
if (-not $PSBoundParameters.ContainsKey('Python') -and (Test-Path -LiteralPath $venvPython)) { $Python = $venvPython }
$composeArgs = @('compose', '--env-file', '.tools/compose.env', '-f', 'deploy/compose.lan.yaml')

function Resolve-DeviceTestAudioDir {
    # 录音留底目录：必须是仓库之外的绝对路径；不存在就创建。返回规范化后的路径。
    $value = $env:DEVICE_TEST_AUDIO_DIR
    if ([string]::IsNullOrWhiteSpace($value)) { throw 'Set $env:DEVICE_TEST_AUDIO_DIR to a directory outside the repository before using -DeviceTest.' }
    if ($value -notmatch '^[A-Za-z]:[\\/]') { throw "DEVICE_TEST_AUDIO_DIR must be an absolute path such as C:\ea-device-audio: $value" }
    $path = [System.IO.Path]::GetFullPath($value).TrimEnd('\')
    $repo = [System.IO.Path]::GetFullPath($root).TrimEnd('\')
    if ("$path\".StartsWith("$repo\", [System.StringComparison]::OrdinalIgnoreCase)) { throw "DEVICE_TEST_AUDIO_DIR must be outside the repository: $path" }
    New-Item -ItemType Directory -Force -Path $path | Out-Null
    return $path
}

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

# 文档（docs/真机测试/局域网HTTPS与证书.md 2.1 节）给出的防火墙规则名，自检按此名称识别。
$FirewallRuleName = 'EA-04 block local Supabase ports from LAN'

function Get-SupabaseProjectId {
    # 与 Supabase CLI 相同：环境变量 SUPABASE_PROJECT_ID 优先，否则读 supabase/config.toml。
    if ($env:SUPABASE_PROJECT_ID) { return $env:SUPABASE_PROJECT_ID }
    $line = Get-Content (Join-Path $root 'supabase/config.toml') | Where-Object { $_ -match '^\s*project_id\s*=' } | Select-Object -First 1
    if ($line -match '"([^"]+)"') { return $Matches[1] }
    throw 'Cannot read project_id from supabase/config.toml.'
}

# 规则必须覆盖的端口段：开发栈 54320-54329，加 scripts/test-integration.py 允许的 20 个测试栈端口段
# （端口基数 55300..57200、步长 100，只用末两位 20-29）。验证用的临时栈也必须使用这些段。
$CoveredRanges = @('54320-54329') + @(553..572 | ForEach-Object { '{0}20-{0}29' -f $_ })
$RangeArgs = ($CoveredRanges | ForEach-Object { "'$_'" }) -join ','
$AddRuleCommand = "if (-not (Get-NetFirewallRule -DisplayName '$FirewallRuleName' -ErrorAction SilentlyContinue)) { New-NetFirewallRule -DisplayName '$FirewallRuleName' -Group 'exposition-agent LAN test' -Direction Inbound -Action Block -Protocol TCP -Profile Any -LocalPort $RangeArgs }"
$ReplaceRuleCommand = "Remove-NetFirewallRule -DisplayName '$FirewallRuleName' -ErrorAction SilentlyContinue; $AddRuleCommand"

function Test-PortCovered([int]$Port) {
    foreach ($range in $CoveredRanges) {
        $lo, $hi = $range -split '-'
        if ($Port -ge [int]$lo -and $Port -le [int]$hi) { return $true }
    }
    return $false
}

function Get-SupabaseContainers {
    # 返回所有正在运行的 Supabase CLI 容器（任何项目）：名称、项目名、发布在所有网卡上的端口。
    $result = @()
    foreach ($line in (& docker ps --filter 'name=supabase_' --format '{{.Names}}|{{.Ports}}')) {
        $name, $published = $line -split '\|', 2
        $ports = @([regex]::Matches($published, '(?:0\.0\.0\.0|\[::\]):(\d+)->') | ForEach-Object { [int]$_.Groups[1].Value })
        $result += [pscustomobject]@{ Name = $name; Ports = $ports }
    }
    return $result
}

function Test-FirewallRuleValid($Rule) {
    # 方案 3 的通过条件（架构师/QA 定）：规则启用、入站、阻止、对 Domain/Private/Public 全部生效，
    # TCP 端口覆盖 $CoveredRanges 的全部 21 段；且没有任何附加限制（本地/远程地址、网卡、接口类型、程序、服务）——
    # 带限制的规则只挡一部分流量，不算有效。
    # 注意：这只证明规则存在且配置正确。本机访问自己的局域网 IP 不经过入站规则，
    # 无法在本机证明真的挡住了，需要用手机验证（真机探测清单进入条件 EC2）。
    if ([string]$Rule.Enabled -ne 'True' -or [string]$Rule.Direction -ne 'Inbound' -or [string]$Rule.Action -ne 'Block') { return $false }
    $ruleProfile = [string]$Rule.Profile
    if ($ruleProfile -ne 'Any' -and -not ($ruleProfile -match 'Domain' -and $ruleProfile -match 'Private' -and $ruleProfile -match 'Public')) { return $false }
    $port = $Rule | Get-NetFirewallPortFilter
    if ($port.Protocol -notin @('TCP', 'Any')) { return $false }
    if (@($port.RemotePort) -join ',' -ne 'Any') { return $false }
    $address = $Rule | Get-NetFirewallAddressFilter
    if (@($address.LocalAddress) -join ',' -ne 'Any' -or @($address.RemoteAddress) -join ',' -ne 'Any') { return $false }
    $iface = $Rule | Get-NetFirewallInterfaceFilter
    if (@($iface.InterfaceAlias) -join ',' -ne 'Any') { return $false }
    $ifType = $Rule | Get-NetFirewallInterfaceTypeFilter
    if ([string]$ifType.InterfaceType -ne 'Any') { return $false }
    $app = $Rule | Get-NetFirewallApplicationFilter
    if ([string]$app.Program -ne 'Any' -or [string]$app.Package -notin @('', 'Any')) { return $false }
    $svc = $Rule | Get-NetFirewallServiceFilter
    if ([string]$svc.Service -ne 'Any') { return $false }
    $entries = @($port.LocalPort)
    if ($entries -contains 'Any') { return $true }
    foreach ($range in $CoveredRanges) {
        $lo, $hi = [int[]]($range -split '-')
        $covered = $false
        foreach ($entry in $entries) {
            if ($entry -match '^(\d+)-(\d+)$' -and [int]$Matches[1] -le $lo -and [int]$Matches[2] -ge $hi) { $covered = $true; break }
        }
        if (-not $covered) { return $false }
    }
    return $true
}

function Get-DisabledActiveFirewallProfiles {
    # 当前连接所在网络类型对应的防火墙配置文件必须启用，否则规则不生效。
    $map = @{ 'Public' = 'Public'; 'Private' = 'Private'; 'DomainAuthenticated' = 'Domain' }
    $active = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue | ForEach-Object { $map[[string]$_.NetworkCategory] } | Where-Object { $_ } | Sort-Object -Unique)
    if ($active.Count -eq 0) { $active = @('Domain', 'Private', 'Public') }
    return @($active | Where-Object { [string](Get-NetFirewallProfile -Name $_ -PolicyStore ActiveStore).Enabled -ne 'True' })
}

function Get-ProfilesIgnoringLocalRules {
    # 组策略可以规定“不合并本地防火墙规则”（AllowLocalFirewallRules = False，公司电脑上常见）：
    # 这时本机创建的规则（包括上面那条阻止规则）照样能查到、显示为启用，但根本不生效。
    # 读 ActiveStore（组策略和本地设置合并后的实际结果）；只有明确的 False 才算，
    # NotConfigured 和 True 都表示本地规则生效。只看当前连接所在的网络类型。
    $map = @{ 'Public' = 'Public'; 'Private' = 'Private'; 'DomainAuthenticated' = 'Domain' }
    $active = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue | ForEach-Object { $map[[string]$_.NetworkCategory] } | Where-Object { $_ } | Sort-Object -Unique)
    if ($active.Count -eq 0) { $active = @('Domain', 'Private', 'Public') }
    return @($active | Where-Object { [string](Get-NetFirewallProfile -Name $_ -PolicyStore ActiveStore).AllowLocalFirewallRules -eq 'False' })
}

function Assert-SupabaseNotExposed {
    $projectId = Get-SupabaseProjectId
    $containers = @(Get-SupabaseContainers)
    # 项目名取自数据库容器 supabase_db_<project>（其他服务名里可能含下划线）。
    $projects = @($containers | Where-Object { $_.Name -like 'supabase_db_*' } | ForEach-Object { $_.Name.Substring(12) } | Sort-Object -Unique)
    # 不能静默通过：期望的 Supabase 项目没在运行（或运行的是另一个项目名），说明配置不对，后面也连不上。
    if ($projects -notcontains $projectId) {
        $running = if ($projects.Count) { $projects -join ', ' } else { 'none' }
        throw "Exposure check: local Supabase project '$projectId' is not running (running Supabase projects: $running). Start it with scripts/start-infra.ps1, or set SUPABASE_PROJECT_ID to the project you mean."
    }
    # 检查所有正在运行的 Supabase 栈（开发、集成测试、验证用），不只是当前项目——它们同样暴露在局域网上。
    $exposed = @($containers | ForEach-Object { $_.Ports } | Sort-Object -Unique)
    if ($exposed.Count -eq 0) {
        Write-Host "Exposure check: Supabase ports are not published on all interfaces."
        return
    }
    # 1) 防火墙本身：规则存在且有效、当前网络类型的防火墙已启用。
    $rules = @(Get-NetFirewallRule -DisplayName $FirewallRuleName -ErrorAction SilentlyContinue)
    $valid = @($rules | Where-Object { Test-FirewallRuleValid $_ })
    $disabledProfiles = @(Get-DisabledActiveFirewallProfiles)
    $problems = @()
    if ($rules.Count -eq 0) {
        $problems += "No firewall rule named '$FirewallRuleName' exists. In an elevated PowerShell run:`n    $AddRuleCommand"
    } elseif ($valid.Count -eq 0) {
        $problems += "Firewall rule '$FirewallRuleName' is not valid (must be enabled, inbound, block, all profiles, TCP $($CoveredRanges.Count) ranges $($CoveredRanges[0]) and 55320-55329 ... 57220-57229, no address/interface/program/service restrictions). In an elevated PowerShell replace it:`n    $ReplaceRuleCommand"
    }
    if ($disabledProfiles.Count -gt 0) {
        $problems += "Windows Firewall is turned off for the active network profile(s): $($disabledProfiles -join ', '). Turn it on (Windows Security > Firewall & network protection)."
    }
    $ignoringProfiles = @(Get-ProfilesIgnoringLocalRules)
    if ($ignoringProfiles.Count -gt 0) {
        $problems += "Group policy makes Windows Firewall ignore locally created rules for the active network profile(s): $($ignoringProfiles -join ', ') (AllowLocalFirewallRules = False). Rule '$FirewallRuleName' exists on this PC but does NOT take effect. Ask the administrator to deploy the block rule through group policy, or use a PC without this policy. Check with:`n    Get-NetFirewallProfile -PolicyStore ActiveStore | Select-Object Name, Enabled, AllowLocalFirewallRules"
    }
    # 2) 不在规则端口段内的 Supabase 栈：给出具体项目、端口和停止命令（这不是防火墙规则的问题）。
    foreach ($project in $projects) {
        $ports = @($containers | Where-Object { $_.Name.EndsWith("_$project") } | ForEach-Object { $_.Ports } | Sort-Object -Unique)
        $outside = @($ports | Where-Object { -not (Test-PortCovered $_) })
        if ($outside.Count -gt 0) {
            # 停止命令按项目名停，不管是哪个目录启动的：名字是 exhibition-leads-test-<哈希> 的栈
            # 可能是另一个工作目录里正在跑的集成测试，停掉它那次测试就失败了，所以先提醒。
            $stopWarning = if ($project -ne $projectId) { "`n  WARNING: '$project' is not this directory's dev stack. It may be an integration test (scripts/test-integration.py) or a verification stack that is running right now from ANOTHER working directory; stopping it makes that run fail. Check that nothing is using it first (docker ps --filter name=_$project shows how long it has been up)." } else { '' }
            $problems += "Supabase stack '$project' publishes ports $($outside -join ', ') on all interfaces, outside the firewall-covered ranges. Stop it (data volumes are kept):`n    npx supabase stop --project-id $project$stopWarning`n  or restart it on an allowed port block (see docs/真机测试/局域网HTTPS与证书.md section 2.1)."
        }
    }
    if ($problems.Count -eq 0) {
        Write-Warning "Supabase ports $($exposed -join ', ') listen on all interfaces; firewall rule '$FirewallRuleName' covers all of them and Windows Firewall is enabled for the active network. This PC cannot prove it blocks LAN access; verify from a phone on the same Wi-Fi (device checklist entry condition EC2)."
        return
    }
    throw @"
Refusing to start LAN mode: local Supabase ports listen on ALL network interfaces (anyone on the same Wi-Fi could use
the Supabase CLI's public default database password / secret key to read the database or open the mail inbox).
Fix the following first:
  - $($problems -join "`n  - ")
Only if you are certain the network is trusted and isolated, re-run with -SkipExposureCheck.
"@
}

Push-Location $root
$previousProject, $previousWorkdir = $env:SUPABASE_PROJECT_ID, $env:SUPABASE_WORKDIR
try {
    if (-not $LanIp) { $LanIp = Find-LanIp }
    $rehearsal = $DeviceTest -and $LanIp -eq '127.0.0.1'
    if (-not $rehearsal -and -not (Test-PrivateIPv4 $LanIp)) { throw "LAN IP must be a private IPv4 address: $LanIp" }
    $localIps = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | ForEach-Object { $_.IPAddress })
    if ($localIps -notcontains $LanIp) { throw "LAN IP $LanIp is not assigned to this PC (local: $($localIps -join ', '))." }
    # Compose 读取进程环境变量做插值（优先于 env 文件）。
    $env:LAN_IP = $LanIp

    if ($Down) {
        # 不传 -v：保留 caddy_lan_data，手机已安装的根证书继续有效。
        $composeDown = $true
        if ($DeviceTest -and -not (Test-Path -LiteralPath '.tools/compose.env')) {
            # 第一次启动在写 compose.env 之前就失败：这个目录还没有启动过容器，只剩数据库要停。
            Write-Host 'No app containers were started from this directory; stopping only the database.'
        } else {
            & docker @composeArgs --profile tunnel down
            $composeDown = $LASTEXITCODE -eq 0
        }
        if ($DeviceTest) {
            # 容器没停成也要停数据库，最后再报错。
            . (Join-Path $PSScriptRoot 'use-local-node.ps1')
            & $Python scripts/device_stack.py stop
            if ($LASTEXITCODE -ne 0) { throw 'Stopping the device-test database failed. Run: npx supabase stop --project-id exhibition-leads-phone' }
        }
        if (-not $composeDown) { throw 'Compose down failed.' }
        return
    }

    if ($DeviceTest) {
        # 叠加文件只换 api 的启动命令和挂载；-Down 不需要它。
        $env:DEVICE_TEST_AUDIO_DIR = Resolve-DeviceTestAudioDir
        $composeArgs += @('-f', 'deploy/compose.device-test.yaml')
    } else {
        # 真机测试的目录漏写 -DeviceTest 时，会改到日常开发的数据库：在启动任何东西之前拒绝。
        & $Python scripts/device_stack.py refuse-default
        if ($LASTEXITCODE -ne 0) { throw 'Refusing to use the default local stack from this directory (reason above).' }
    }

    & docker info --format '{{.ServerVersion}}' *> $null
    if ($LASTEXITCODE -ne 0) { throw 'Docker is not running. Start Docker Desktop first.' }

    if ($DeviceTest) {
        # 在启动或改动任何东西之前检查。后面的脚本和 Supabase CLI 都从这两个环境变量知道用哪一套。
        $prepared = & $Python scripts/device_stack.py prepare
        if ($LASTEXITCODE -ne 0) { throw 'The device-test database cannot be used (reason above). Nothing was started or changed.' }
        $deviceStack = $prepared | ConvertFrom-Json
        $env:SUPABASE_PROJECT_ID = $deviceStack.project
        $env:SUPABASE_WORKDIR = $deviceStack.workdir
    }

    if (-not $SkipInfra) {
        & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'start-infra.ps1') -Python $Python
        if ($LASTEXITCODE -ne 0) { throw 'Infrastructure initialization failed.' }
    }
    if ($SkipExposureCheck) {
        Write-Warning 'Exposure check skipped (-SkipExposureCheck). Use only on a trusted, isolated network.'
    } else {
        Assert-SupabaseNotExposed
    }
    & $Python scripts/configure-compose.py
    if ($LASTEXITCODE -ne 0) { throw 'Compose configuration failed.' }

    $profileArgs = @()
    if ($Tunnel) { $profileArgs = @('--profile', 'tunnel') }
    & docker @composeArgs @profileArgs up -d --build --wait
    if ($LASTEXITCODE -ne 0) {
        throw "LAN compose startup failed. Check container logs and that ${LanIp}:8443/8081 are free. Partly started containers may remain: run this script with $(if ($DeviceTest) { '-DeviceTest ' })-Down first, then retry."
    }

    # 导出公开根证书（不导出私钥），并打印 SHA-256 指纹供手机上核对。
    $caDir = Join-Path $root '.tools/lan-https'
    New-Item -ItemType Directory -Force -Path $caDir | Out-Null
    $caFile = Join-Path $caDir 'caddy-root.crt'
    & docker @composeArgs cp gateway:/data/caddy/pki/authorities/local/root.crt $caFile
    if ($LASTEXITCODE -ne 0) { throw 'Root certificate export failed.' }
    $cert = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($caFile)
    # 手动计算，兼容 Windows PowerShell 5.1（.NET Framework）。
    # 指纹是证书 DER 内容的哈希（与手机、openssl x509 -fingerprint、certutil -dump 的 Cert Hash 一致），
    # 不是 .crt 文件（PEM 文本）的哈希。
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $fingerprint = ($sha.ComputeHash($cert.RawData) | ForEach-Object { $_.ToString('X2') }) -join ':'
    $sha1 = [System.Security.Cryptography.SHA1]::Create()
    $fingerprint1 = ($sha1.ComputeHash($cert.RawData) | ForEach-Object { $_.ToString('X2') }) -join ':'

    Write-Host ''
    Write-Host "App (HTTPS):        https://${LanIp}:8443"
    Write-Host "Root CA download:   http://${LanIp}:8081/caddy-root.crt  (also saved to $caFile)"
    Write-Host "Root CA subject:    $($cert.Subject)"
    Write-Host "Root CA SHA-256:    $fingerprint"
    Write-Host "Root CA SHA-1:      $fingerprint1  (only if the phone shows SHA-1)"
    Write-Host 'Verify the fingerprint on the phone BEFORE trusting the certificate.'
    Write-Host 'Trusted Wi-Fi only - never at a trade show or on a public network. See docs/真机测试/局域网HTTPS与证书.md'

    if ($DeviceTest) {
        Write-Warning "DEVICE TEST MODE: every recording is SAVED to $env:DEVICE_TEST_AUDIO_DIR, although the app says recordings are not kept. Tell the testers; fictional speech only."
        Write-Warning 'Transcription and AI results are fixed fictional text. Delete the directory when QA is done.'
        Write-Host ''
        Write-Host '=== Device test ==='
        Write-Host "App:                https://${LanIp}:8443"
        Write-Host "Verification codes: $($deviceStack.mail)  (open on this PC)"
        Write-Host "Recordings:         $env:DEVICE_TEST_AUDIO_DIR"
        Write-Host "Database project:   $($deviceStack.project)"
        Write-Host "Stop (data kept):   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-lan-https.ps1 -DeviceTest -Down -LanIp $LanIp"
    }

    if ($Tunnel) {
        # 临时隧道地址只出现在 cloudflared 日志里，每次启动都不同。
        $url = $null
        for ($i = 0; $i -lt 30 -and -not $url; $i++) {
            Start-Sleep -Seconds 2
            $logs = (& docker @composeArgs logs tunnel 2>&1) -join "`n"
            if ($logs -match 'https://[a-z0-9-]+\.trycloudflare\.com') { $url = $Matches[0] }
        }
        Write-Warning 'TUNNEL IS PUBLIC: there is no access control at all; anyone who knows the address can open the app, sign up and call paid endpoints (no rate limiting). Fictional data only; run -Down as soon as testing ends.'
        if ($url) {
            Write-Host "Quick tunnel (FICTIONAL DATA ONLY): $url"
        } else {
            Write-Warning "Tunnel URL not found yet; run: docker logs exhibition-leads-lan-tunnel-1"
        }
    }
} finally {
    # 在同一个窗口里直接运行脚本时，不把真机测试的项目留给后面的命令。
    $env:SUPABASE_PROJECT_ID, $env:SUPABASE_WORKDIR = $previousProject, $previousWorkdir
    Pop-Location
}
