$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:RUNNER_OS -ne 'Windows' -or $env:GITHUB_REPOSITORY -ne 'tjwlstj/indie-deck' -or
    -not [IO.Path]::IsPathFullyQualified($env:RUNNER_TEMP)) {
    throw 'Installer lifecycle check requires a hosted IndieDeck Windows runner.'
}

$version = node -p "require('./package.json').version"
if ($LASTEXITCODE -ne 0) { throw 'Could not read package version' }
$installDir = Join-Path $env:RUNNER_TEMP 'indiedeck-nsis-install'
if (Test-Path -LiteralPath $installDir) {
  throw "Refusing to reuse installer smoke directory: $installDir"
}

$installer = Join-Path $PWD "release\IndieDeck-Setup-$version-x64.exe"
$install = Start-Process -FilePath $installer -ArgumentList '/S', "/D=$installDir" -PassThru -Wait -WindowStyle Hidden
if ($install.ExitCode -ne 0) {
  throw "Installer exited with $($install.ExitCode)"
}

$installedExe = Join-Path $installDir 'IndieDeck.exe'
if (-not (Test-Path -LiteralPath $installedExe)) {
  throw "Installed executable is missing: $installedExe"
}

$smokeHome = Join-Path $env:RUNNER_TEMP 'indiedeck-installed-smoke'
$screenshot = Join-Path $env:RUNNER_TEMP 'indiedeck-installed-smoke.png'
New-Item -ItemType Directory -Force -Path $smokeHome | Out-Null
$env:INDIEDECK_SMOKE = '1'
$env:INDIEDECK_HOME = $smokeHome
$env:INDIEDECK_SCREENSHOT = $screenshot
$env:INDIEDECK_DISABLE_UPDATES = '1'

$run = Start-Process -FilePath $installedExe -PassThru -Wait -WindowStyle Hidden
if ($run.ExitCode -ne 0) {
  throw "Installed application exited with $($run.ExitCode)"
}
if (-not (Test-Path -LiteralPath $screenshot)) {
  throw 'Installed application did not render a screenshot'
}

$uninstaller = Get-ChildItem -LiteralPath $installDir -File | Where-Object Name -Like '*ninstall*.exe' | Select-Object -First 1
if (-not $uninstaller) { throw 'Installer did not create an uninstaller' }
$uninstall = Start-Process -FilePath $uninstaller.FullName -ArgumentList '/S' -PassThru -Wait -WindowStyle Hidden
if ($uninstall.ExitCode -ne 0) {
  throw "Uninstaller exited with $($uninstall.ExitCode)"
}
for ($i = 0; $i -lt 30 -and (Test-Path -LiteralPath $installDir); $i++) {
  Start-Sleep -Milliseconds 500
}
if (Test-Path -LiteralPath $installDir) {
  throw 'Uninstaller left the installation directory behind'
}
