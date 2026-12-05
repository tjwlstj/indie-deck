# Stage SHA256SUMS.txt for the four distribution files, then verify the five
# files as a set before the publishing job can create a GitHub release.
param([string]$Tag)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$version = (Get-Content -Raw -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json).version
if ($version -cnotmatch '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$') {
    throw 'Expected a stable package version.'
}
if (-not $PSBoundParameters.ContainsKey('Tag')) { $Tag = "v$version" }
if ($Tag -cne "v$version") { throw "Release tag does not match the checkout version $version." }

$releaseDir = Join-Path $root 'release'
$names = @("IndieDeck-Setup-$version-x64.exe", "IndieDeck-Setup-$version-x64.exe.blockmap",
    "IndieDeck-Portable-$version-x64.exe", 'latest.yml')
$lines = foreach ($name in ($names | Sort-Object)) {
    $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $releaseDir $name)).Hash.ToLowerInvariant()
    "$hash  $name"
}
# Replace the previous manifest only when all four files could be read.
$staged = Join-Path $releaseDir ('SHA256SUMS-' + [guid]::NewGuid().ToString('N') + '.tmp')
try {
    [IO.File]::WriteAllLines($staged, [string[]]$lines, [Text.UTF8Encoding]::new($false))
    [IO.File]::Move($staged, (Join-Path $releaseDir 'SHA256SUMS.txt'), $true)
} finally {
    if (Test-Path -LiteralPath $staged) { Remove-Item -LiteralPath $staged }
}
& node (Join-Path $PSScriptRoot 'check-release-assets.mjs') $Tag $releaseDir
if ($LASTEXITCODE -ne 0) { throw 'Release assets did not pass verification.' }
