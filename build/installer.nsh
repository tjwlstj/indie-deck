; -*- coding: utf-8 -*-
; Assisted-installer behaviour beyond electron-builder's defaults.
;
; IndieDeck is per-user (perMachine: false), so every registry write lives in
; HKCU. When a previous installation exists - whether in the default
; %LOCALAPPDATA%\Programs folder or somewhere the user once picked - upgrade
; that copy in place instead of suggesting the default directory again. The
; uninstaller for the old build runs first as usual, so no orphaned files are
; left behind.
;
; Render the wizard at the display's system DPI instead of letting Windows
; bitmap-scale an unaware dialog. Malgun Gothic ships with Windows 10/11 and
; supports both Korean and Latin text; 10 pt also gives labels more room than
; the small legacy installer defaults. The header is used for install/uninstall.
!macro customHeader
  ManifestDPIAware true
  SetFont "Malgun Gothic" 10
  !ifndef BUILD_UNINSTALLER
    ShowInstDetails show
  !endif
!macroend

!ifndef BUILD_UNINSTALLER
  !macro indieDeckDetail KOREAN ENGLISH
    ${If} $LANGUAGE == 1042 ; Korean
      DetailPrint "${KOREAN}"
    ${Else}
      DetailPrint "${ENGLISH}"
    ${EndIf}
  !macroend

  ; Runs on the native progress page, including elevated inner installs.
  ; SHOW leaves the directory-normalizing PRE hook from electron-builder intact.
  !macro customPageAfterChangeDir
    !define MUI_PAGE_CUSTOMFUNCTION_SHOW indieDeckShowInstallLocation
    Function indieDeckShowInstallLocation
      SetDetailsPrint both
      !insertmacro indieDeckDetail "설치할 폴더: $INSTDIR" "Installation folder: $INSTDIR"
    FunctionEnd
  !macroend

  ; electron-builder suppresses interactive details as its install section
  ; starts, and supplies these declarations only for its default check.
  !include "getProcessInfo.nsh"
  Var pid
  !macro customCheckAppRunning
    ${IfNot} ${Silent}
      SetDetailsPrint both
      !insertmacro indieDeckDetail "실행 중인 런처를 확인하는 중…" "Checking for a running launcher..."
    ${EndIf}
    !insertmacro IS_POWERSHELL_AVAILABLE
    !insertmacro _CHECK_APP_RUNNING
    ${IfNot} ${Silent}
      !insertmacro indieDeckDetail "런처 파일을 설치하는 중…" "Installing launcher files..."
    ${EndIf}
  !macroend

  !macro customInstall
    ${IfNot} ${Silent}
      SetDetailsPrint both
      !insertmacro indieDeckDetail "런처 설치를 마쳤습니다." "Launcher installation finished."
    ${EndIf}
  !macroend
!endif

!macro customInit
  ReadRegStr $R0 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ${If} $R0 != ""
    ${AndIf} ${FileExists} "$R0\IndieDeck.exe"
      StrCpy $INSTDIR "$R0"
  ${EndIf}
!macroend
