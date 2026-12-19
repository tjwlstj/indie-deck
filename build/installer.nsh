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
; Match the edge of installerHeader.bmp. These defaults are read when the
; wizard pages are declared, before customHeader is expanded.
!define MUI_BGCOLOR "151D33"
!define MUI_TEXTCOLOR "F4F7FF"
; Let MUI apply the configured light text to finish-page check/radio labels
; even on systems with themed buttons (Modern UI 2, Finish.nsh, bug 443).
!define MUI_FORCECLASSICCONTROLS
!ifndef BUILD_UNINSTALLER
  !define MUI_INSTFILESPAGE_COLORS "D4DEF3 1E2942"
  Var indieCheck
  Var indieFiles
  Var indieDone

  ; Parent the labels to the native progress page. No new wizard page,
  ; second progress timer or dependency on a particular screen DPI.
  !macro indieDeckStage HANDLE KO EN
    System::Call 'user32::CreateWindowExW(i 0,w "STATIC",w "",i 0x50000281,i r1,i r2,i r6,i r5,p $mui.InstFilesPage,p 0,p 0,p 0)p.r8'
    StrCpy ${HANDLE} $8
    SendMessage $8 ${WM_SETFONT} $9 0
    ${If} $LANGUAGE == 1042
      SendMessage $8 ${WM_SETTEXT} 0 "STR:${KO}"
    ${Else}
      SendMessage $8 ${WM_SETTEXT} 0 "STR:${EN}"
    ${EndIf}
    SetCtlColors $8 44506C E1E6F1
    IntOp $1 $1 + $6
    IntOp $1 $1 + $7
  !macroend

  !macro indieDeckActive HANDLE KO EN
    SetCtlColors ${HANDLE} FFFFFF 315DA8
    ${If} $LANGUAGE == 1042
      SendMessage $mui.Header.SubText ${WM_SETTEXT} 0 "STR:${KO}"
    ${Else}
      SendMessage $mui.Header.SubText ${WM_SETTEXT} 0 "STR:${EN}"
    ${EndIf}
    System::Call 'user32::InvalidateRect(p $mui.InstFilesPage,p 0,i 1)'
    System::Call 'user32::InvalidateRect(p ${HANDLE},p 0,i 1)'
  !macroend
!endif

; Render the wizard at the display's system DPI instead of letting Windows
; bitmap-scale an unaware dialog. Malgun Gothic ships with Windows 10/11 and
; supports both Korean and Latin text; 10 pt also gives labels more room than
; the small legacy installer defaults. The header is used for install/uninstall.
!macro customHeader
  ManifestDPIAware true
  SetFont "Malgun Gothic" 10
  !ifndef BUILD_UNINSTALLER
    ShowInstDetails show
    Function indieDeckBuildStages
      ; Reserve a fifth of the log height, using actual dialog coordinates.
      ; Keep every register intact for the caller's directory and UAC logic.
      System::Store "S"
      System::Call '*(i,i,i,i)p.r0'
      System::Call 'user32::GetWindowRect(p $mui.InstFilesPage.Log,p r0)'
      System::Call 'user32::MapWindowPoints(p 0,p $mui.InstFilesPage,p r0,i 2)'
      System::Call '*$0(i.r1,i.r2,i.r3,i.r4)'
      System::Free $0
      IntOp $3 $3 - $1
      IntOp $4 $4 - $2
      IntOp $5 $4 / 5
      IntOp $7 $5 / 6
      IntOp $6 $3 - $7
      IntOp $6 $6 - $7
      IntOp $6 $6 / 3
      IntOp $8 $2 + $5
      IntOp $8 $8 + $7
      IntOp $4 $4 - $5
      IntOp $4 $4 - $7
      System::Call 'user32::MoveWindow(p $mui.InstFilesPage.Log,i r1,i r8,i r3,i r4,i 1)'
      ; Use the real NSIS bar and range. PBM_SETBARCOLOR / PBM_SETBKCOLOR
      ; take COLORREF (BGR) and require a non-themed progress control.
      System::Call 'uxtheme::SetWindowTheme(p $mui.InstFilesPage.ProgressBar,w "",w "")'
      SendMessage $mui.InstFilesPage.ProgressBar 0x409 0 0xA85D31
      SendMessage $mui.InstFilesPage.ProgressBar 0x2001 0 0xF1E6E1
      SendMessage $mui.InstFilesPage.Text ${WM_GETFONT} 0 0 $9
      !insertmacro indieDeckStage $indieCheck "01   준비" "01   Prepare"
      !insertmacro indieDeckStage $indieFiles "02   파일 설치" "02   Install"
      !insertmacro indieDeckStage $indieDone  "03   완료" "03   Finish"
      System::Store "L"
      SendMessage $mui.Header.Text ${WM_SETTEXT} 0 "STR:IndieDeck   /   v${VERSION}"
      !insertmacro indieDeckActive $indieCheck "설치 폴더와 실행 중인 런처를 확인하고 있어요." "Checking the folder and any running launcher."
    FunctionEnd

    Function indieDeckInstalling
      SetCtlColors $indieCheck 144642 95E2D6
      System::Call 'user32::InvalidateRect(p $indieCheck,p 0,i 1)'
      !insertmacro indieDeckActive $indieFiles "런처 파일과 바로 가기를 설치하고 있어요." "Installing the launcher and shortcuts."
    FunctionEnd

    Function indieDeckInstalled
      SetCtlColors $indieFiles 144642 95E2D6
      System::Call 'user32::InvalidateRect(p $indieFiles,p 0,i 1)'
      !insertmacro indieDeckActive $indieDone "IndieDeck을 시작할 준비가 됐어요." "IndieDeck is ready to launch."
    FunctionEnd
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
      Call indieDeckBuildStages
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
      Call indieDeckInstalling
      !insertmacro indieDeckDetail "런처 파일을 설치하는 중…" "Installing launcher files..."
    ${EndIf}
  !macroend

  !macro customInstall
    ${IfNot} ${Silent}
      SetDetailsPrint both
      Call indieDeckInstalled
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
