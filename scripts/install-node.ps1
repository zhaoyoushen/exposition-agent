# Install the official portable build without changing machine/user PATH.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$projectRoot = Split-Path -Parent $PSScriptRoot
$toolsDirectory = Join-Path $projectRoot '.tools'
$nodeVersion = 'v24.21.0'
$archiveName = "node-$nodeVersion-win-x64.zip"
$nodeDirectory = Join-Path $toolsDirectory "node-$nodeVersion-win-x64"
if (Test-Path -LiteralPath (Join-Path $nodeDirectory 'node.exe')) {
    & (Join-Path $nodeDirectory 'node.exe') --version
    exit $LASTEXITCODE
}
New-Item -ItemType Directory -Force -Path $toolsDirectory | Out-Null
$archivePath = Join-Path $toolsDirectory $archiveName
$releaseUrl = "https://nodejs.org/dist/$nodeVersion"
Invoke-WebRequest "$releaseUrl/$archiveName" -OutFile $archivePath -UseBasicParsing
$checksums = (Invoke-WebRequest "$releaseUrl/SHASUMS256.txt" -UseBasicParsing).Content
$expected = (($checksums -split "`n" | Where-Object { $_.Trim().EndsWith($archiveName) }) -split '\s+')[0]
$actual = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
if (-not $expected -or $actual -ne $expected) { throw 'Node archive checksum mismatch.' }
Expand-Archive -LiteralPath $archivePath -DestinationPath $toolsDirectory
& (Join-Path $nodeDirectory 'node.exe') --version
exit $LASTEXITCODE
