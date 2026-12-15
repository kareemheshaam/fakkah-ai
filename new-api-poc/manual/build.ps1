# Build only from an isolated, pinned upstream checkout.
[CmdletBinding()]
param(
    [string]$SourceDir = (Join-Path $PSScriptRoot '..\.local\manual-source'),
    [string]$Bun = 'bun'
)
$ErrorActionPreference = 'Stop'
$commit = '04dfcbb7128982d78b63a2ecb15f6d20c7305f44'
$version = 'v1.0.0-rc.52-fakkah-manual'
$patch = Join-Path $PSScriptRoot 'new-api.patch'
$local = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\.local'))
$binary = Join-Path $local 'fakkah-manual.exe'
$null = New-Item -ItemType Directory -Force -Path $local
$SourceDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($SourceDir)
function Check-Exit($Step) {
    if ($LASTEXITCODE -ne 0) { throw "$Step failed (exit $LASTEXITCODE)" }
}
$bunVersion = & $Bun --version
Check-Exit 'Bun version check'
if ($bunVersion -ne '1.4.4') { throw 'Bun 1.4.4 is required (same version as the upstream Dockerfile).' }
if (!(Test-Path -LiteralPath $SourceDir)) {
    & git clone --depth 1 --branch v1.0.0-rc.52 https://github.com/QuantumNous/new-api.git $SourceDir
    Check-Exit 'Pinned upstream clone'
}
$sha = & git -C $SourceDir rev-parse HEAD
Check-Exit 'Verify upstream checkout'
if ($sha -ne $commit) { throw "The source checkout must be pinned to $commit." }
& git -C $SourceDir apply --reverse --check $patch 2>$null
$alreadyApplied = $LASTEXITCODE -eq 0
if (!$alreadyApplied) {
    $changes = & git -C $SourceDir status --porcelain
    Check-Exit 'Check that the source checkout is clean'
    if ($changes) { throw 'Use a clean isolated checkout at the pinned commit.' }
    & git -C $SourceDir apply --check $patch
    Check-Exit 'Check Fakkah patch'
    & git -C $SourceDir apply $patch
    Check-Exit 'Apply Fakkah patch'
}
$oldVersion = $env:VITE_REACT_APP_VERSION
$oldCgo = $env:CGO_ENABLED
$oldWork = $env:GOWORK
Push-Location $SourceDir
try {
    $env:VITE_REACT_APP_VERSION = $version
    $env:CGO_ENABLED = '0'
    $env:GOWORK = 'off'
    Push-Location web
    try {
        & $Bun install --frozen-lockfile
        Check-Exit 'Frozen web dependencies'
        & $Bun run build *> (Join-Path $local 'manual-web-build.log')
        Check-Exit 'Web build; see .local/manual-web-build.log'
    } finally { Pop-Location }
    & go build -ldflags "-X github.com/QuantumNous/new-api/common.Version=$version" -o $binary .
    Check-Exit 'New API build'
    $licenses = Join-Path $local 'manual-licenses'
    $null = New-Item -ItemType Directory -Force -Path $licenses
    Copy-Item -LiteralPath 'LICENSE','NOTICE','THIRD-PARTY-LICENSES.md' -Destination $licenses
    Write-Host "Built $binary"
} finally {
    Pop-Location
    $env:VITE_REACT_APP_VERSION = $oldVersion
    $env:CGO_ENABLED = $oldCgo
    $env:GOWORK = $oldWork
}

