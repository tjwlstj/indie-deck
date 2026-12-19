# Hosted-only inspection of the current installer, using a fresh per-user fixture.
# No display scaling, font installation, locale or personal settings are changed.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:CI -ne 'true' -or
    $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:GITHUB_REPOSITORY -ne 'tjwlstj/indie-deck' -or
    $env:INDIEDECK_INSTALLER_READABILITY_CI -ne '1' -or -not [IO.Path]::IsPathRooted($env:RUNNER_TEMP) -or
    $env:NODE_TLS_REJECT_UNAUTHORIZED -eq '0') { throw 'Installer probe is restricted to explicitly enabled GitHub-hosted CI.' }
$taskVersion = (Get-Content -LiteralPath (Join-Path $PWD 'package.json') -Raw | ConvertFrom-Json).version
if ($taskVersion -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid installer version.' }
$taskExe = [IO.Path]::GetFullPath((Join-Path $PWD "release\IndieDeck-Setup-$taskVersion-x64.exe"))
if ($env:INDIEDECK_INSTALLER_PROBE_EXE -cne $taskExe -or -not (Test-Path -LiteralPath $taskExe -PathType Leaf)) { throw 'Only the current fixed installer may be probed.' }
$taskParent = (Resolve-Path -LiteralPath $env:RUNNER_TEMP).Path
$taskFixture = Join-Path $taskParent ('indiedeck-installer-font-' + [guid]::NewGuid().ToString('N'))
$taskDestination = Join-Path $taskFixture 'IndieDeck'
$taskEvidence = Join-Path $PWD 'out\installer-readability'
New-Item -ItemType Directory -Path $taskFixture | Out-Null
New-Item -ItemType Directory -Path $taskEvidence -Force | Out-Null
$taskInstaller = $null
$taskResult = @{ passed = $false; version = $taskVersion; installationPerformed = $false; controls = @(); multiScaleTested = $false; fontResolutionMethod = 'local font created from each actual wizard control LOGFONT' }
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class IndieDeckInstallerNative {
 public delegate bool EnumWindowProc(IntPtr h, IntPtr l);
 [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
 [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct LOGFONT {
  public int Height, Width, Escapement, Orientation, Weight;
  public byte Italic, Underline, StrikeOut, CharacterSet, OutPrecision, ClipPrecision, Quality, PitchAndFamily;
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst=32)] public string FaceName;
 }
 [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowProc c, IntPtr l);
 [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr p, EnumWindowProc c, IntPtr l);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
 [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr h);
 [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr parent, int id);
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int mode);
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
 [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern IntPtr GetWindowDpiAwarenessContext(IntPtr h);
 [DllImport("user32.dll")] public static extern int GetAwarenessFromDpiAwarenessContext(IntPtr c);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr h, uint m, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr result);
 [DllImport("user32.dll",CharSet=CharSet.Unicode,EntryPoint="SendMessageTimeoutW")] static extern IntPtr ReadText(IntPtr h, uint m, IntPtr w, StringBuilder text, uint flags, uint timeout, out IntPtr result);
 [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
 [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
 [DllImport("gdi32.dll",CharSet=CharSet.Unicode)] public static extern int GetObject(IntPtr h, int size, out LOGFONT font);
 [DllImport("gdi32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr CreateFontIndirect(ref LOGFONT font);
 [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleDC(IntPtr dc);
 [DllImport("gdi32.dll")] public static extern IntPtr SelectObject(IntPtr dc, IntPtr h);
 [DllImport("gdi32.dll",CharSet=CharSet.Unicode)] public static extern int GetTextFace(IntPtr dc, int size, StringBuilder face);
 [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr h);
 [DllImport("gdi32.dll")] public static extern bool DeleteDC(IntPtr dc);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr LoadLibraryEx(string name, IntPtr file, uint flags);
 [DllImport("kernel32.dll")] public static extern bool FreeLibrary(IntPtr module);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr FindResource(IntPtr module, IntPtr name, IntPtr type);
 [DllImport("kernel32.dll")] public static extern uint SizeofResource(IntPtr module, IntPtr resource);
 [DllImport("kernel32.dll")] public static extern IntPtr LoadResource(IntPtr module, IntPtr resource);
 [DllImport("kernel32.dll")] public static extern IntPtr LockResource(IntPtr resource);
 public static IntPtr OwnedWizard(uint pid) {
  IntPtr found=IntPtr.Zero;
  EnumWindows((h,l)=>{ uint owner; GetWindowThreadProcessId(h,out owner); if(owner!=pid) return true;
   var c=new StringBuilder(128); GetClassName(h,c,c.Capacity); var t=new StringBuilder(256); GetWindowText(h,t,t.Capacity);
   if(c.ToString()=="#32770" && t.ToString().Contains("IndieDeck")) { found=h; return false; } return true; },IntPtr.Zero);
  return found;
 }
 public static IntPtr[] Children(IntPtr parent) { var all=new List<IntPtr>(); EnumChildWindows(parent,(h,l)=>{all.Add(h);return all.Count<256;},IntPtr.Zero);return all.ToArray(); }
 public static IntPtr VisibleControl(IntPtr parent, string className, int id) {
  foreach(var h in Children(parent)) {
   if(GetDlgCtrlID(h)!=id || !IsWindowVisible(h)) continue;
   var cls=new StringBuilder(64); GetClassName(h,cls,cls.Capacity);
   if(String.Equals(cls.ToString(),className,StringComparison.OrdinalIgnoreCase)) return h;
  }
  return IntPtr.Zero;
 }
 [DllImport("user32.dll",CharSet=CharSet.Unicode,EntryPoint="SendMessageTimeoutW",ExactSpelling=true)]
 static extern IntPtr WriteText(IntPtr h, uint msg, IntPtr w, string text, uint flags, uint timeout, out IntPtr result);
 public static bool SetDirectory(IntPtr edit, string directory) {
  IntPtr result;
  return WriteText(edit,0x000C,IntPtr.Zero,directory,2,2000,out result)!=IntPtr.Zero && result!=IntPtr.Zero;
 }
 public static string ControlText(IntPtr h) {
  var text=new StringBuilder(2048); IntPtr result;
  if(h==IntPtr.Zero || ReadText(h,0x000D,new IntPtr(text.Capacity),text,2,1000,out result)==IntPtr.Zero) return "";
  return text.ToString();
 }
 public static string ResolveLocalFont(ref LOGFONT requested) {
  // GDI handles are process-private: never select the wizard's borrowed HFONT.
  // https://learn.microsoft.com/en-us/windows/win32/sysinfo/gdi-objects
  // Recreate its observed LOGFONT locally and require successful font mapping.
  IntPtr dc=CreateCompatibleDC(IntPtr.Zero);
  if(dc==IntPtr.Zero) throw new InvalidOperationException("Could not create the local font inspection DC.");
  IntPtr local=IntPtr.Zero, prior=IntPtr.Zero; bool selected=false;
  try {
   local=CreateFontIndirect(ref requested);
   if(local==IntPtr.Zero) throw new InvalidOperationException("Could not recreate the actual wizard control LOGFONT locally.");
   prior=SelectObject(dc,local);
   if(prior==IntPtr.Zero || prior==new IntPtr(-1)) throw new InvalidOperationException("Could not select the locally owned font for inspection.");
   selected=true;
   var face=new StringBuilder(64);
   if(GetTextFace(dc,face.Capacity,face)<=0 || face.Length==0) throw new InvalidOperationException("Could not read the locally realized wizard font face.");
   return face.ToString();
  } finally {
   if(selected) SelectObject(dc,prior);
   // Deleting the DC also releases its font selection if restoration failed.
   DeleteDC(dc);
   if(local!=IntPtr.Zero) DeleteObject(local);
  }
 }
}
'@
function Save-IndieDeckWizardImage([IntPtr]$Window, [string]$Path) {
  $rect = New-Object IndieDeckInstallerNative+RECT
  [void][IndieDeckInstallerNative]::GetWindowRect($Window,[ref]$rect)
  $width = $rect.Right - $rect.Left
  $height = $rect.Bottom - $rect.Top
  if ($width -le 0 -or $height -le 0 -or $width -gt 4096 -or $height -gt 4096) { throw 'Invalid wizard dimensions.' }
  $bitmap = [Drawing.Bitmap]::new($width,$height)
  try {
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    try {
      $hdc = $graphics.GetHdc()
      try { $captured = [IndieDeckInstallerNative]::PrintWindow($Window,$hdc,2) }
      finally { $graphics.ReleaseHdc($hdc) }
    } finally { $graphics.Dispose() }
    if ($captured) { $bitmap.Save($Path,[Drawing.Imaging.ImageFormat]::Png) }
    return $captured
  } finally { $bitmap.Dispose() }
}

try {
  # Loading as data/resource never executes the installer entry point.
  $taskModule = [IndieDeckInstallerNative]::LoadLibraryEx($taskExe, [IntPtr]::Zero, 0x22)
  if ($taskModule -eq [IntPtr]::Zero) { throw 'Could not inspect installer resources.' }
  try {
    $taskResource = [IndieDeckInstallerNative]::FindResource($taskModule, [IntPtr]1, [IntPtr]24)
    $taskSize = [IndieDeckInstallerNative]::SizeofResource($taskModule, $taskResource)
    if ($taskResource -eq [IntPtr]::Zero -or $taskSize -le 0 -or $taskSize -gt 65536) { throw 'Installer manifest resource is missing or oversized.' }
    $taskLoaded = [IndieDeckInstallerNative]::LoadResource($taskModule, $taskResource)
    $taskPointer = [IndieDeckInstallerNative]::LockResource($taskLoaded)
    $taskBytes = New-Object byte[] $taskSize
    [Runtime.InteropServices.Marshal]::Copy($taskPointer, $taskBytes, 0, [int]$taskSize)
    $taskXmlText = [Text.Encoding]::UTF8.GetString($taskBytes).Trim([char]0)
    $taskXml = New-Object Xml.XmlDocument
    $taskXml.XmlResolver = $null
    if ($taskXmlText -match '<!DOCTYPE') { throw 'Unexpected installer manifest DTD.' }
    $taskXml.LoadXml($taskXmlText)
    $taskDpiNode = $taskXml.SelectSingleNode("//*[local-name()='dpiAware']")
    $taskResult.manifestDpiAware = $taskDpiNode -and $taskDpiNode.InnerText.Trim().ToLowerInvariant() -eq 'true'
    if (-not $taskResult.manifestDpiAware) { throw 'Compiled installer does not declare DPI awareness.' }
    [IO.File]::WriteAllText((Join-Path $taskEvidence 'manifest.xml'), $taskXmlText, [Text.UTF8Encoding]::new($false))
  } finally { [void][IndieDeckInstallerNative]::FreeLibrary($taskModule) }
  # Open the real directory page, skipping the optional account scope selector.
  $taskPriorTemp=$env:TEMP; $taskPriorTmp=$env:TMP
  try {
    $env:TEMP=$taskFixture; $env:TMP=$taskFixture
    $taskInstaller = Start-Process -FilePath $taskExe -ArgumentList @('--currentuser', '/currentuser', "/D=$taskDestination") -WindowStyle Hidden -PassThru
  } finally { $env:TEMP=$taskPriorTemp; $env:TMP=$taskPriorTmp }
  $taskWindow = [IntPtr]::Zero
  $taskDirectoryBox = [IntPtr]::Zero
  $taskScopeAdvanced = $false
  for ($taskN=0; $taskN -lt 100; $taskN++) {
    if ($taskInstaller.HasExited) { throw 'Installer exited before displaying its wizard.' }
    $taskCandidate = [IndieDeckInstallerNative]::OwnedWizard([uint32]$taskInstaller.Id)
    if ($taskCandidate -ne [IntPtr]::Zero) {
      $taskWindow = $taskCandidate
      if (-not [IndieDeckInstallerNative]::IsWindowVisible($taskWindow)) { [void][IndieDeckInstallerNative]::ShowWindow($taskWindow,4) }
      $taskDirectoryBox = [IndieDeckInstallerNative]::VisibleControl($taskWindow,'Edit',1019)
      if ($taskDirectoryBox -ne [IntPtr]::Zero) {
        if ([IndieDeckInstallerNative]::ControlText($taskDirectoryBox) -ne $taskDestination) {
          if (-not [IndieDeckInstallerNative]::SetDirectory($taskDirectoryBox,$taskDestination)) { throw 'Could not enter fixture installation directory.' }
        }
        if ([IndieDeckInstallerNative]::ControlText($taskDirectoryBox) -eq $taskDestination) { break }
      } elseif (-not $taskScopeAdvanced) {
        # Some assisted builds show the account page first. Only advance when
        # its explicit current-user radio button is selected on the hosted runner.
        foreach ($control in [IndieDeckInstallerNative]::Children($taskWindow)) {
          if (-not [IndieDeckInstallerNative]::IsWindowVisible($control)) { continue }
          $caption = ([IndieDeckInstallerNative]::ControlText($control)).Replace('&','')
          if ($caption -notmatch '^Only for me(?:\s|$)') { continue }
          $checked = [IntPtr]::Zero
          [void][IndieDeckInstallerNative]::SendMessageTimeout($control,0xF0,[IntPtr]::Zero,[IntPtr]::Zero,2,300,[ref]$checked)
          $nextButton = [IndieDeckInstallerNative]::GetDlgItem($taskWindow,1)
          if ($checked.ToInt32() -eq 1 -and [IndieDeckInstallerNative]::IsWindowEnabled($nextButton)) {
            $taskScopeAdvanced = [IndieDeckInstallerNative]::PostMessage($taskWindow,0x0111,[IntPtr]1,$nextButton)
          }
          break
        }
      }
    }
    Start-Sleep -Milliseconds 200
  }
  if ([IndieDeckInstallerNative]::ControlText($taskDirectoryBox) -ne $taskDestination) {
    $taskResult.windowFound = $taskWindow -ne [IntPtr]::Zero
    $taskResult.scopeAdvanced = $taskScopeAdvanced
    $taskResult.pageControls = @(
      if ($taskResult.windowFound) {
        foreach ($control in [IndieDeckInstallerNative]::Children($taskWindow)) {
          $cls = [Text.StringBuilder]::new(80)
          [void][IndieDeckInstallerNative]::GetClassName($control,$cls,$cls.Capacity)
          $caption = [IndieDeckInstallerNative]::ControlText($control)
          [PSCustomObject]@{id=[IndieDeckInstallerNative]::GetDlgCtrlID($control); class=$cls.ToString(); visible=[IndieDeckInstallerNative]::IsWindowVisible($control); caption=$caption.Substring(0,[Math]::Min(120,$caption.Length))}
        }
      }
    )
    throw 'Owned wizard did not display the isolated destination on its directory page.'
  }
  $taskResult.dpi = [IndieDeckInstallerNative]::GetDpiForWindow($taskWindow)
  $taskResult.dpiAwareness = [IndieDeckInstallerNative]::GetAwarenessFromDpiAwarenessContext([IndieDeckInstallerNative]::GetWindowDpiAwarenessContext($taskWindow))
  if ($taskResult.dpi -le 0 -or $taskResult.dpiAwareness -lt 1) { throw 'The actual wizard is DPI-unaware.' }
  foreach ($taskControl in [IndieDeckInstallerNative]::Children($taskWindow)) {
    if (-not [IndieDeckInstallerNative]::IsWindowVisible($taskControl)) { continue }
    $taskClass = [Text.StringBuilder]::new(128); [void][IndieDeckInstallerNative]::GetClassName($taskControl,$taskClass,$taskClass.Capacity)
    if ($taskClass.ToString() -notin @('Button','Static','Edit')) { continue }
    $taskFontHandle = [IntPtr]::Zero
    [void][IndieDeckInstallerNative]::SendMessageTimeout($taskControl,0x31,[IntPtr]::Zero,[IntPtr]::Zero,2,1000,[ref]$taskFontHandle)
    if ($taskFontHandle -eq [IntPtr]::Zero) { continue }
    $taskFont = New-Object IndieDeckInstallerNative+LOGFONT
    if ([IndieDeckInstallerNative]::GetObject($taskFontHandle,[Runtime.InteropServices.Marshal]::SizeOf($taskFont),[ref]$taskFont) -le 0) { continue }
    $taskFace = [IndieDeckInstallerNative]::ResolveLocalFont([ref]$taskFont)
    $taskResult.controls += @{ class=$taskClass.ToString(); declaredFace=$taskFont.FaceName; resolvedFace=$taskFace; localFontSelectionVerified=$true; pixelHeight=[Math]::Abs($taskFont.Height); pointSize=[Math]::Round([Math]::Abs($taskFont.Height)*72.0/$taskResult.dpi,2) }
  }
  $taskResult.printWindowSucceeded = Save-IndieDeckWizardImage $taskWindow (Join-Path $taskEvidence 'wizard.png')
  foreach ($taskRequiredClass in @('Button','Static')) {
    $taskMatches = @($taskResult.controls | Where-Object { $_.class -eq $taskRequiredClass -and $_.resolvedFace -eq 'Malgun Gothic' -and [Math]::Abs($_.pointSize-10) -lt 0.6 })
    if ($taskMatches.Count -eq 0) {
      $taskObservedFaces = @($taskResult.controls | Where-Object { $_.class -eq $taskRequiredClass } | ForEach-Object { $_.resolvedFace } | Select-Object -Unique) -join ', '
      throw "The wizard's $taskRequiredClass controls did not resolve to the expected 10 pt Malgun Gothic font. Local font mapper returned [$taskObservedFaces]; the requested font may be unavailable on this runner."
    }
  }
  $taskDirectoryBox = [IndieDeckInstallerNative]::VisibleControl($taskWindow,'Edit',1019)
  if ([IndieDeckInstallerNative]::ControlText($taskDirectoryBox) -ne $taskDestination) { throw 'Wizard destination did not match the isolated fixture.' }
  $taskNext = [IndieDeckInstallerNative]::GetDlgItem($taskWindow,1)
  # NSIS handles the native button notification on the parent. BM_CLICK on an
  # inactive dialog may be ignored even if it was queued successfully.
  if (-not [IndieDeckInstallerNative]::IsWindowVisible($taskNext) -or -not [IndieDeckInstallerNative]::IsWindowEnabled($taskNext) -or
      -not [IndieDeckInstallerNative]::PostMessage($taskWindow,0x0111,[IntPtr]1,$taskNext)) { throw 'Could not start the fixture installation.' }
  $taskResult.maxVisibleDetailRows=0
  $taskResult.sawProgressBar=$false
  $taskDeadline = [DateTime]::UtcNow.AddSeconds(90)
  $taskInstalledExe = Join-Path $taskDestination 'IndieDeck.exe'
  $taskUninstaller = Join-Path $taskDestination 'Uninstall IndieDeck.exe'
  while ([DateTime]::UtcNow -lt $taskDeadline -and -not $taskInstaller.HasExited) {
    $taskProgress = [IndieDeckInstallerNative]::VisibleControl($taskWindow,'msctls_progress32',1004)
    $taskList = [IndieDeckInstallerNative]::VisibleControl($taskWindow,'SysListView32',1016)
    if ($taskProgress -ne [IntPtr]::Zero -and $taskList -ne [IntPtr]::Zero) {
      $taskResult.sawProgressBar=$true
      $taskRows=[IntPtr]::Zero
      # LVM_GETITEMCOUNT returns a scalar and takes no cross-process pointer.
      if ([IndieDeckInstallerNative]::SendMessageTimeout($taskList,0x1004,[IntPtr]::Zero,[IntPtr]::Zero,2,500,[ref]$taskRows) -ne [IntPtr]::Zero) {
        $taskResult.maxVisibleDetailRows=[Math]::Max($taskResult.maxVisibleDetailRows,$taskRows.ToInt32())
        # Capture the live page once. The control checks remain authoritative if capture fails.
        if ($taskRows.ToInt32() -ge 3 -and -not $taskResult.ContainsKey('progressPrintWindowSucceeded')) {
          try {
            $taskResult.progressPrintWindowSucceeded = Save-IndieDeckWizardImage $taskWindow (Join-Path $taskEvidence 'progress.png')
          } catch {
            $taskResult.progressPrintWindowSucceeded = $false
            $taskResult.progressCaptureError = $_.Exception.Message
          }
        }
      }
    }
    if ($taskResult.sawProgressBar -and [IndieDeckInstallerNative]::IsWindowEnabled($taskNext) -and
        (Test-Path -LiteralPath $taskInstalledExe -PathType Leaf) -and (Test-Path -LiteralPath $taskUninstaller -PathType Leaf)) {
      $taskResult.installationPerformed=$true
      break
    }
    Start-Sleep -Milliseconds 75
  }
  if (-not $taskResult.installationPerformed -or $taskResult.maxVisibleDetailRows -lt 3) { throw 'The wizard did not finish with a visible progress bar and live installation details.' }
  $taskResult.passed=$true
} catch {
  $taskResult.error=$_.Exception.Message
  throw
} finally {
  if ($taskInstaller -and -not $taskInstaller.HasExited) {
    $taskOwnedWindow=[IndieDeckInstallerNative]::OwnedWizard([uint32]$taskInstaller.Id)
    if ($taskOwnedWindow -ne [IntPtr]::Zero) { [void][IndieDeckInstallerNative]::PostMessage($taskOwnedWindow,0x10,[IntPtr]::Zero,[IntPtr]::Zero) }
    if (-not $taskInstaller.WaitForExit(4000)) { $taskInstaller.Kill(); $taskInstaller.WaitForExit() }
  }
  $taskResolved=[IO.Path]::GetFullPath($taskFixture)
  if ([IO.Path]::GetDirectoryName($taskResolved) -ne $taskParent -or -not [IO.Path]::GetFileName($taskResolved).StartsWith('indiedeck-installer-font-')) { throw 'Refusing unexpected fixture cleanup.' }
  try {
    $taskCleanupExe=Join-Path $taskResolved 'IndieDeck\Uninstall IndieDeck.exe'
    # The builder writes this executable before registering its destination.
    # During a partial installation it could still resolve a default path.
    if ($taskResult.installationPerformed) {
      if (-not (Test-Path -LiteralPath $taskCleanupExe -PathType Leaf)) { throw 'Completed fixture is missing its uninstaller.' }
      $taskCleanup=Start-Process -FilePath $taskCleanupExe -ArgumentList @('/currentuser','/S') -WindowStyle Hidden -Wait -PassThru
      if ($taskCleanup.ExitCode -ne 0) { throw "Fixture uninstaller returned $($taskCleanup.ExitCode)." }
      for ($taskN=0; $taskN -lt 50 -and (Test-Path -LiteralPath $taskDestination); $taskN++) { Start-Sleep -Milliseconds 200 }
      if (Test-Path -LiteralPath $taskDestination) { throw 'Fixture uninstaller did not remove its installation directory.' }
      $taskResult.uninstalled=$true
    }
    Remove-Item -LiteralPath $taskResolved -Recurse -Force
  } catch {
    $taskResult.passed=$false
    $taskResult.cleanupError=$_.Exception.Message
    throw
  } finally {
    [IO.File]::WriteAllText((Join-Path $taskEvidence 'result.json'),($taskResult | ConvertTo-Json -Depth 5),[Text.UTF8Encoding]::new($false))
  }
}
Write-Output '[installer-readability] PASS: compiled DPI, wizard font, visible progress and live detail rows verified; fixture uninstalled.'
