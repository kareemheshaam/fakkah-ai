[CmdletBinding()]
param(
    [string]$SourceDir = (Join-Path $PSScriptRoot '..\.local\manual-source'),
    [string]$Image = 'fakkah/new-api-manual:v1.0.0-rc.52-fakkah-manual',
    [string]$Docker = 'docker',
    [ValidateSet('linux/amd64', 'linux/arm64')]
    [string]$Platform = 'linux/amd64'
)
$ErrorActionPreference = 'Stop'
$commit = '04dfcbb7128982d78b63a2ecb15f6d20c7305f44'
$SourceDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($SourceDir)
$patch = Join-Path $PSScriptRoot 'new-api.patch'
$dockerfile = Join-Path $PSScriptRoot 'Dockerfile'
function Check-Exit($Step) {
    if ($LASTEXITCODE -ne 0) { throw "$Step failed (exit $LASTEXITCODE)" }
}
if (!(Test-Path -LiteralPath $SourceDir)) { throw 'Run build.ps1 first to create the pinned source checkout.' }
$sha = & git -C $SourceDir rev-parse HEAD
Check-Exit 'Verify pinned source checkout'
if ($sha -ne $commit) { throw "Source checkout is not pinned to $commit." }
& git -C $SourceDir apply --reverse --check $patch 2>$null
$alreadyApplied = $LASTEXITCODE -eq 0
if (!$alreadyApplied) {
    $changes = & git -C $SourceDir status --porcelain
    Check-Exit 'Check source checkout status'
    if ($changes) { throw 'Use a clean pinned checkout or apply the exact patch first.' }
    & git -C $SourceDir apply --check $patch
    Check-Exit 'Check Fakkah patch'
    & git -C $SourceDir apply $patch
    Check-Exit 'Apply Fakkah patch'
}
$dockerInfo = & $Docker info --format '{{.OSType}}'
Check-Exit 'Check Docker engine'
if ($dockerInfo -ne 'linux') { throw 'A Linux Docker engine is required.' }
$ignore = Join-Path $SourceDir '.dockerignore'
$hadIgnore = Test-Path -LiteralPath $ignore
$originalIgnore = if ($hadIgnore) { [IO.File]::ReadAllText($ignore) } else { $null }
$extraIgnoreRules = @('.git', '.local', 'web/node_modules', 'web/dist', 'web/.turbo', '*.db', '*.log')
if ($hadIgnore) {
    $ignoreRules = $originalIgnore.TrimEnd("`r", "`n") + "`n" +
        ($extraIgnoreRules -join "`n")
} else {
    $ignoreRules = $extraIgnoreRules -join "`n"
}
try {
    [IO.File]::WriteAllText($ignore, $ignoreRules + "`n", [Text.Encoding]::ASCII)
    & $Docker build --platform $Platform --file $dockerfile --build-arg 'FAKKAH_VERSION=v1.0.0-rc.52-fakkah-manual' --tag $Image $SourceDir
    Check-Exit 'Build patched Linux image'
    Write-Host "Built $Image"
} finally {
    if ($hadIgnore) {
        [IO.File]::WriteAllText($ignore, $originalIgnore, [Text.Encoding]::ASCII)
    } else {
        Remove-Item -LiteralPath $ignore -Force -ErrorAction SilentlyContinue
    }
}
