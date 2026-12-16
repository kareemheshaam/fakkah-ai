[CmdletBinding()]
param(
    [string]$SourceDir = (Join-Path $PSScriptRoot '..\.local\manual-source'),
    [string]$OutputDir = (Join-Path $PSScriptRoot '..\..\.local\source-release')
)
$ErrorActionPreference = 'Stop'
$commit = '04dfcbb7128982d78b63a2ecb15f6d20c7305f44'
$version = 'v1.0.0-rc.52-fakkah-manual'
$patch = Join-Path $PSScriptRoot 'new-api.patch'
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$SourceDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($SourceDir)
$OutputDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDir)
$localRoot = [IO.Path]::GetFullPath((Join-Path $repo '.local'))
if (!$OutputDir.StartsWith($localRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Source archive output must stay inside the ignored .local directory.'
}
if (!(Test-Path -LiteralPath $SourceDir -PathType Container)) { throw 'Run build.ps1 first to create the pinned New API source checkout.' }
$sha = & git -C $SourceDir rev-parse HEAD
if ($LASTEXITCODE -ne 0 -or $sha -ne $commit) { throw 'Source checkout is not at the pinned New API commit.' }
& git -C $SourceDir apply --reverse --check $patch 2>$null
if ($LASTEXITCODE -ne 0) { throw 'The exact Fakkah patch is not applied to the source checkout.' }

$null = New-Item -ItemType Directory -Force -Path $OutputDir
$archive = Join-Path $OutputDir 'source.zip'
$temporaryArchive = Join-Path $localRoot ([guid]::NewGuid().ToString() + '.zip.tmp')

$secretPaths = @(
    (Join-Path $repo '.sidrune_models_keys'),
    (Join-Path $repo '.env.local'),
    (Join-Path $repo '.local\cloudflare-preview-code.txt'),
    (Join-Path $repo '.local\cloudflare-preview-secrets.json'),
    (Join-Path $repo '.local\staging-admin-credentials.txt'),
    (Join-Path $repo '.local\production-admin-credentials.txt'),
    (Join-Path $repo 'new-api-poc\manual\.env.production')
)
$secretValues = [Collections.Generic.List[string]]::new()
foreach ($secretPath in $secretPaths) {
    if (!(Test-Path -LiteralPath $secretPath -PathType Leaf)) { continue }
    $content = [IO.File]::ReadAllText($secretPath)
    foreach ($line in ($content -split '\r?\n')) {
        if ($line -match '^(?:GPT|CLAUDE|DEEPSEEK|GLM|KIMI|GEMINI|GROK|[A-Z_]*(?:SECRET|PASSWORD|API_KEY|TOKEN|DSN|DATABASE_URL(?:_UNPOOLED)?))=(.+)$') { $secretValues.Add($Matches[1].Trim().Trim('"', "'")) }
        elseif ($line -match '"(?:SQL_DSN|SESSION_SECRET|CRYPTO_SECRET|PREVIEW_TOKEN|password)"\s*:\s*"([^"]+)"') { $secretValues.Add($Matches[1]) }
        elseif ($secretPath.EndsWith('cloudflare-preview-code.txt')) { $secretValues.Add($content.Trim()) }
    }
}
$secretValues = @($secretValues | Where-Object { $_.Length -ge 12 } | Select-Object -Unique)

Add-Type -AssemblyName System.IO.Compression
$stream = [IO.File]::Open($temporaryArchive, [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
$zip = [IO.Compression.ZipArchive]::new($stream, [IO.Compression.ZipArchiveMode]::Create, $false)
function Add-SourceFile([string]$Path, [string]$EntryName) {
    $extension = [IO.Path]::GetExtension($Path).ToLowerInvariant()
    if (@('.go', '.ts', '.tsx', '.js', '.mjs', '.json', '.jsonc', '.md', '.yaml', '.yml', '.toml', '.html', '.css', '.txt', '.sh', '.ps1', '.sql', '.patch', '.lock', '') -contains $extension) {
        $text = [IO.File]::ReadAllText($Path)
        foreach ($secretValue in $secretValues) {
            if ($text.Contains($secretValue, [StringComparison]::Ordinal)) {
                throw ('A local credential was detected in archive entry: ' + $EntryName)
            }
        }
    }
    $bytes = [IO.File]::ReadAllBytes($Path)
    $entry = $zip.CreateEntry($EntryName, [IO.Compression.CompressionLevel]::Optimal)
    $destination = $entry.Open()
    try { $destination.Write($bytes, 0, $bytes.Length) } finally { $destination.Dispose() }
}
$complete = $false
try {
    # The pinned checkout contains ignored build outputs and can contain local files.
    # Only include files tracked by upstream or introduced by the published patch.
    $tracked = & git -C $SourceDir -c core.quotePath=false ls-tree --full-tree -r --name-only HEAD
    if ($LASTEXITCODE -ne 0) { throw 'Cannot enumerate the upstream tree.' }
    $changed = & git -C $SourceDir apply --numstat $patch
    if ($LASTEXITCODE -ne 0) { throw 'Cannot enumerate files in the Fakkah patch.' }
    $patched = $changed | ForEach-Object { ($_ -split "`t", 3)[2] }
    foreach ($relative in @($tracked + $patched | Sort-Object -Unique)) {
        if ($relative -match '(^|/)\.env(?!.*\.example$)([^/]*)(/|$)') { continue }
        $file = Join-Path $SourceDir $relative
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw 'An expected upstream source file is missing.' }
        Add-SourceFile $file ('new-api/' + $relative)
    }

    $extraFiles = @(
        @{ Path = (Join-Path $repo 'README.md'); Entry = 'fakkah/README.md' },
        @{ Path = (Join-Path $repo 'LICENSE'); Entry = 'fakkah/LICENSE' },
        @{ Path = (Join-Path $repo 'NOTICE'); Entry = 'fakkah/NOTICE' },
        @{ Path = (Join-Path $repo 'new-api-poc\manual\README.md'); Entry = 'fakkah/new-api-poc/manual/README.md' },
        @{ Path = (Join-Path $repo 'new-api-poc\manual\upstream-licenses\THIRD-PARTY-LICENSES.md'); Entry = 'fakkah/new-api-poc/manual/upstream-licenses/THIRD-PARTY-LICENSES.md' },
        @{ Path = (Join-Path $repo 'new-api-poc\manual\new-api.patch'); Entry = 'fakkah/new-api-poc/manual/new-api.patch' },
        @{ Path = (Join-Path $repo 'new-api-poc\manual\Dockerfile'); Entry = 'fakkah/new-api-poc/manual/Dockerfile' },
        @{ Path = (Join-Path $repo 'new-api-poc\manual\build.ps1'); Entry = 'fakkah/new-api-poc/manual/build.ps1' },
        @{ Path = (Join-Path $repo 'new-api-poc\manual\build-image.ps1'); Entry = 'fakkah/new-api-poc/manual/build-image.ps1' },
        @{ Path = (Join-Path $repo 'apps\newapi-staging\src\index.ts'); Entry = 'fakkah/apps/newapi-staging/src/index.ts' },
        @{ Path = (Join-Path $repo 'apps\newapi-staging\src\edge-address.ts'); Entry = 'fakkah/apps/newapi-staging/src/edge-address.ts' },
        @{ Path = (Join-Path $repo 'apps\newapi-staging\worker-configuration.d.ts'); Entry = 'fakkah/apps/newapi-staging/worker-configuration.d.ts' },
        @{ Path = (Join-Path $repo 'wrangler.newapi-staging.jsonc'); Entry = 'fakkah/wrangler.newapi-staging.jsonc' },
        @{ Path = (Join-Path $repo 'wrangler.newapi-production.jsonc'); Entry = 'fakkah/wrangler.newapi-production.jsonc' }
    )
    foreach ($item in $extraFiles) {
        if (!(Test-Path -LiteralPath $item.Path -PathType Leaf)) { throw ('Required source material is missing: ' + $item.Entry) }
        Add-SourceFile $item.Path $item.Entry
    }

    $instructions = @"
Fakkah AI corresponding source

Fakkah version: $version
Upstream New API commit: $commit
License: GNU Affero General Public License v3 or later.

The archive contains the modified New API source tree, its build materials, the exact Fakkah patch, and the Cloudflare Worker source. It contains no service credentials.

To rebuild the Linux container image, install Git, Go 1.26.10, Bun 1.4.4, Docker, and PowerShell 7. From the archive root, run pwsh -File .\fakkah\new-api-poc\manual\build.ps1, then pwsh -File .\fakkah\new-api-poc\manual\build-image.ps1 -Platform linux/amd64. The scripts fetch the pinned upstream commit and apply the included patch before building.

The complete license and third-party notices are included in the new-api source tree and in the fakkah directory.
"@
    $instructionsBytes = [Text.Encoding]::UTF8.GetBytes($instructions)
    $entry = $zip.CreateEntry('SOURCE-README.txt', [IO.Compression.CompressionLevel]::Optimal)
    $destination = $entry.Open()
    try { $destination.Write($instructionsBytes, 0, $instructionsBytes.Length) } finally { $destination.Dispose() }
    $complete = $true
} finally {
    $zip.Dispose()
    $stream.Dispose()
    if (!$complete) { Remove-Item -LiteralPath $temporaryArchive -Force }
}
[IO.File]::Move($temporaryArchive, $archive, $true)
$item = Get-Item -LiteralPath $archive
Write-Host ('Built corresponding source archive (' + $item.Length + ' bytes). Local credential scan passed.')
