# Run after the tag and the local release set have passed the release gates.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Tag,
    [Parameter(Mandatory)][string]$Sha
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$repo = $env:GITHUB_REPOSITORY
if ($repo -cne 'tjwlstj/indie-deck') { throw 'Unexpected release repository.' }
if ($Sha -cnotmatch '\A[0-9a-f]{40}\z' -or $Sha -cne $env:GITHUB_SHA) {
    throw 'The release commit must match GITHUB_SHA.'
}
$version = (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
if ($version -cnotmatch '\A(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\z' -or $Tag -cne "v$version") {
    throw 'Release tag does not match the stable package version.'
}

$releaseDir = Join-Path $root 'release'
$names = @("IndieDeck-Setup-$version-x64.exe", "IndieDeck-Setup-$version-x64.exe.blockmap",
    "IndieDeck-Portable-$version-x64.exe", 'latest.yml', 'SHA256SUMS.txt')
$assets = foreach ($name in $names) {
    $file = Get-Item -LiteralPath (Join-Path $releaseDir $name)
    if ($file.PSIsContainer -or $file.LinkType -or $file.Name -cne $name -or $file.Length -le 0) {
        throw "Expected a regular, nonempty release file named $name."
    }
    [pscustomobject]@{
        Name = $name
        Path = $file.FullName
        Size = $file.Length
        Digest = 'sha256:' + (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    }
}

function Assert-ReleaseAssets($Release) {
    if ($Release.assets -isnot [array] -or $Release.assets.Count -ne $assets.Count) {
        throw 'Release must contain exactly the five expected assets.'
    }
    foreach ($asset in $assets) {
        $matching = @($Release.assets | Where-Object { $_.name -ceq $asset.Name })
        if ($matching.Count -ne 1) { throw "Missing or duplicate release asset $($asset.Name)." }
        $remote = $matching[0]
        if ($remote.state -cne 'uploaded' -or $remote.size -isnot [long] -or
            $remote.size -ne $asset.Size -or $remote.digest -cne $asset.Digest) {
            throw "Upload state, size or SHA-256 mismatch for $($asset.Name)."
        }
    }
}

$changelog = Get-Content -LiteralPath (Join-Path $root 'CHANGELOG.md') -Raw
$escapedVersion = [regex]::Escape($version)
$sections = [regex]::Matches($changelog, "(?ms)^## \[$escapedVersion\][^\r\n]*\r?\n(?<body>.*?)(?=^## |\z)")
if ($sections.Count -ne 1 -or -not $sections[0].Groups['body'].Value.Trim()) {
    throw "CHANGELOG.md must have one nonempty section for $version."
}
$signature = Get-AuthenticodeSignature -LiteralPath $assets[0].Path
if ($signature.Status -eq 'Valid') {
    $signatureNotice = @'
> [!NOTE]
> The installer has a valid Authenticode signature. Confirm the
> publisher shown by Windows before running it.
'@
} else {
    $signatureNotice = @'
> [!WARNING]
> This release is not code-signed, so Windows SmartScreen may show an
> unknown-publisher warning. Verify the file with SHA256SUMS.txt.
'@
}
$intro = @"
## Windows downloads

Use the **Setup** executable for automatic application updates. Use
**Portable** when you want a single file and will replace it manually.

In version 0.1.3 and later, open Settings → Launcher updates to check
for a release, download it, and explicitly restart to install. Startup
checks do not force a download or interrupt game-file operations.

$($signatureNotice.Trim())

Installed updater metadata is included. See the release notes below for
any version pairs tested in an end-to-end upgrade.
"@

# Include unpublished drafts. Never resume, replace or delete an earlier release.
$tags = @(gh api --paginate "repos/$repo/releases?per_page=100" --jq '.[].tag_name')
if ($LASTEXITCODE -ne 0) { throw 'Could not check existing releases and drafts.' }
if ($tags -ccontains $Tag) { throw "A release or draft already exists for $Tag." }
$generated = @(gh api --method POST "repos/$repo/releases/generate-notes" -f "tag_name=$Tag" --jq '.body')
if ($LASTEXITCODE -ne 0) { throw 'Could not generate release notes.' }
$body = $intro.Trim() + "`n`n" + $sections[0].Value.Trim() + "`n`n" + ($generated -join "`n")
$assetPaths = @($assets.Path)
$createdUrl = $body | gh release create $Tag @assetPaths --repo $repo --draft --verify-tag --target $Sha --title "IndieDeck $Tag" --notes-file -
if ($LASTEXITCODE -ne 0 -or $createdUrl -isnot [string] -or -not $createdUrl) { throw 'Could not create a new draft release.' }

$fields = 'databaseId,tagName,url,isDraft,isPrerelease,assets'
$draft = gh release view $Tag --repo $repo --json $fields | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $draft.url -cne $createdUrl -or $draft.tagName -cne $Tag -or
    $draft.databaseId -isnot [long] -or $draft.databaseId -le 0 -or
    $draft.isDraft -isnot [bool] -or -not $draft.isDraft -or
    $draft.isPrerelease -isnot [bool] -or $draft.isPrerelease) {
    throw 'The inspected release is not the newly created stable draft.'
}
Assert-ReleaseAssets $draft

# Recheck provenance, release identity and ordering immediately before publishing.
node (Join-Path $PSScriptRoot 'release-gate.mjs') confirm $Tag $Sha $draft.databaseId
if ($LASTEXITCODE -ne 0) { throw 'Final release gate failed. The draft remains unpublished.' }
gh release edit $Tag --repo $repo --draft=false --latest
if ($LASTEXITCODE -ne 0) { throw 'Could not publish the release.' }

# The latest endpoint can lag publication. Retry only the read, never the edit.
for ($attempt = 1; $attempt -le 5; $attempt++) {
    $latest = gh release view --repo $repo --json $fields | ConvertFrom-Json
    if ($LASTEXITCODE -eq 0 -and $latest.databaseId -eq $draft.databaseId -and $latest.tagName -ceq $Tag -and
        $latest.isDraft -is [bool] -and -not $latest.isDraft -and
        $latest.isPrerelease -is [bool] -and -not $latest.isPrerelease) {
        Assert-ReleaseAssets $latest
        Write-Output "Confirmed $Tag as the latest stable release with five verified assets."
        return
    }
    if ($attempt -lt 5) { Start-Sleep -Seconds 3 }
}
throw "Published $Tag but could not confirm it as the latest stable release."
