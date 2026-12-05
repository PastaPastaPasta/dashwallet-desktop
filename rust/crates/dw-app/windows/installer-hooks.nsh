!define LEGACY_UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Dash Wallet"
!define LEGACY_PRODUCT_KEY "Software\Dash Wallet Desktop contributors\Dash Wallet"
!define RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"

; A running copy is asked to quit the way closing its window quits it: the window closes first, then
; the app's exit path locks the vault and flushes the stores before the process ends. Tauri's
; CheckIfAppIsRunning, which runs next, ends the process outright, so it only meets a copy that did
; not quit in time. (This relies on a window close quitting the app; a close-to-tray option would
; need another way to ask.)
!define DW_MAIN_EXE "dashpay-desktop.exe"
!define DW_WINDOW_CLASS "Tauri Window"
!define DW_WAIT_WELCOME_MS 5000
!define DW_WAIT_MS 30000
!define DW_WAIT_UNATTENDED_MS 120000
!define DW_WAIT_SLICE_MS 500
!define /ifndef WM_CLOSE 0x0010
!define DW_WAIT_TIMEOUT 0x102
; SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
!define DW_PROCESS_ACCESS 0x00101000
; MB_CANCELTRYCONTINUE | MB_ICONEXCLAMATION | MB_DEFBUTTON2 (Try Again)
!define DW_MB_QUIT_TIMEOUT 0x136
!define DW_IDTRYAGAIN 10
!define DW_IDCONTINUE 11

; 1 once the user chose Continue on the Welcome page: the sections leave the app to Tauri's check.
Var DwWelcomeContinued

; Push the app's exe path, the wait in ms, then 1 to ask the user (0 asks nothing). Pops 0 when no
; copy is left running, 1 when the user stopped Setup, 2 when one still runs (Continue, or an
; unattended wait ran out).
!macro DW_DEFINE_QUIT_RUNNING_APP un
  ; In: $6 the process id. Out: $2 its top-level app window, or 0 (not up yet, or closed). Uses $4.
  Function ${un}DwAppWindow
    StrCpy $2 0
    ${Do}
      System::Call 'user32::FindWindowExW(p 0, p r2, w "${DW_WINDOW_CLASS}", p 0) p .r2'
      ${If} $2 P= 0
        ${ExitDo}
      ${EndIf}
      System::Call 'user32::GetWindowThreadProcessId(p r2, *i .r4)'
    ${LoopUntil} $4 = $6
  FunctionEnd

  ; In: $0 the exe path. Out: $3 a handle on a running copy (0 if none), $6 its id. Uses $4, $7, $9.
  Function ${un}DwFindApp
    StrCpy $3 0
    System::Alloc 16384
    Pop $7
    System::Call 'psapi::EnumProcesses(p r7, i 16384, *i .r9) i .r4'
    ${If} $4 <> 0
      IntOp $9 $9 / 4
      ${For} $4 1 $9
        IntOp $6 $4 - 1
        IntOp $6 $6 * 4
        IntPtrOp $6 $7 + $6
        System::Call '*$6(i .r6)'
        System::Call 'kernel32::OpenProcess(i ${DW_PROCESS_ACCESS}, i 0, i r6) p .r3'
        ${If} $3 P<> 0
          Push $4
          StrCpy $4 ""
          System::Call 'kernel32::QueryFullProcessImageNameW(p r3, i 0, w .r4, *i ${NSIS_MAX_STRLEN})'
          ${If} $4 == $0
            Pop $4
            ${ExitFor}
          ${EndIf}
          Pop $4
          System::Call 'kernel32::CloseHandle(p r3)'
          StrCpy $3 0
        ${EndIf}
      ${Next}
    ${EndIf}
    System::Free $7
  FunctionEnd

  Function ${un}DwQuitRunningApp
    Exch $1
    Exch
    Exch $8
    Exch 2
    Exch $0
    Push $2
    Push $3
    Push $4
    Push $5
    Push $6
    Push $7
    Push $9
    Push $R0
    Push $R1
    Push $R2
    StrCpy $5 0
    StrCpy $R2 0
    ; $R0: rounds. A copy that ended may have been a second launch handing over to the first.
    StrCpy $R0 0
    ${Do}
      IntOp $R0 $R0 + 1
      Call ${un}DwFindApp
      ${If} $3 P= 0
        ${ExitDo}
      ${EndIf}
      ; Its window takes WM_CLOSE once it is up ($9: posted), after the user agrees ($R2: asked).
      ; The process outlives its window while it flushes, so the wait is on the process ($R1: ms
      ; this round).
      StrCpy $9 0
      StrCpy $R1 0
      ${Do}
        ${If} $9 = 0
          Call ${un}DwAppWindow
          ${If} $2 P<> 0
            ${If} $1 = 1
            ${AndIf} $R2 = 0
              StrCpy $R2 1
              ${If} ${Cmd} `MessageBox MB_OKCANCEL|MB_ICONINFORMATION "$(^Name) is open. Close $(^Name) to continue.$\n$\nClick OK to quit it now. It locks your wallet and saves its data first, as Quit does.$\nClick Cancel to keep it open and stop Setup." IDCANCEL`
                StrCpy $5 1
                ${ExitDo}
              ${EndIf}
            ${EndIf}
            System::Call 'user32::PostMessageW(p r2, i ${WM_CLOSE}, p 0, p 0) i .r9'
            DetailPrint "Waiting for $(^Name) to quit..."
          ${EndIf}
        ${EndIf}
        System::Call 'kernel32::WaitForSingleObject(p r3, i ${DW_WAIT_SLICE_MS}) i .r4'
        ${If} $4 = 0
          ${ExitDo}
        ${ElseIf} $4 <> ${DW_WAIT_TIMEOUT}
          StrCpy $5 2
          ${ExitDo}
        ${EndIf}
        IntOp $R1 $R1 + ${DW_WAIT_SLICE_MS}
        ${If} $R1 >= $8
          ${If} $1 <> 1
            StrCpy $5 2
            ${ExitDo}
          ${EndIf}
          StrCpy $4 "$(^Name) is still running. It may be finishing a payment or saving your data.$\n$\nTry Again: wait for it again.$\nContinue: stop waiting. Setup then offers to end it without letting it save (not recommended).$\nCancel: stop Setup."
          ; MessageBox has no Cancel / Try Again / Continue set.
          System::Call 'user32::MessageBoxW(p $HWNDPARENT, w r4, w "$(^Name)", i ${DW_MB_QUIT_TIMEOUT}) i .r4'
          ${If} $4 = ${DW_IDTRYAGAIN}
            StrCpy $R1 0
          ${ElseIf} $4 = ${DW_IDCONTINUE}
            StrCpy $5 2
            ${ExitDo}
          ${Else}
            StrCpy $5 1
            ${ExitDo}
          ${EndIf}
        ${EndIf}
      ${Loop}
      System::Call 'kernel32::CloseHandle(p r3)'
      ${If} $R0 >= 3
        ${ExitDo}
      ${EndIf}
    ${LoopUntil} $5 <> 0

    StrCpy $0 $5
    Pop $R2
    Pop $R1
    Pop $R0
    Pop $9
    Pop $7
    Pop $6
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Exch
    Pop $1
    Exch
    Pop $8
    Exch $0
  FunctionEnd
!macroend
!insertmacro DW_DEFINE_QUIT_RUNNING_APP ""
!insertmacro DW_DEFINE_QUIT_RUNNING_APP "un."

; In the install and uninstall sections, right before Tauri's check: asks unless silent or passive.
!macro DW_QUIT_BEFORE_TAURI_CHECK un
  !if "${DW_MAIN_EXE}" != "${MAINBINARYNAME}.exe"
    !error "DW_MAIN_EXE (${DW_MAIN_EXE}) is not ${MAINBINARYNAME}.exe"
  !endif
  ${If} $DwWelcomeContinued != 1
    Push "$INSTDIR\${MAINBINARYNAME}.exe"
    ${If} ${Silent}
    ${OrIf} $PassiveMode = 1
      Push ${DW_WAIT_UNATTENDED_MS}
      Push 0
    ${Else}
      Push ${DW_WAIT_MS}
      Push 1
    ${EndIf}
    Call ${un}DwQuitRunningApp
    Pop $0
    ${If} $0 = 1
      Abort "Setup stopped: $(^Name) is still open or still quitting. Run Setup again once it has closed."
    ${EndIf}
  ${EndIf}
!macroend

; Leaving the Welcome page, before the maintenance page can run the installed copy's uninstaller,
; which would meet a running copy with its own check. This waits on the page's own thread, so for
; less time.
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE DwWelcomeLeave
Function DwWelcomeLeave
  Push $0
  Push "$INSTDIR\${DW_MAIN_EXE}"
  Push ${DW_WAIT_WELCOME_MS}
  Push 1
  Call DwQuitRunningApp
  Pop $0
  ${If} $0 = 1
    Quit
  ${ElseIf} $0 = 2
    StrCpy $DwWelcomeContinued 1
  ${EndIf}
  Pop $0
FunctionEnd

!macro NSIS_HOOK_PREINSTALL
  !insertmacro DW_QUIT_BEFORE_TAURI_CHECK ""

  ReadRegStr $R0 HKCU "${LEGACY_UNINSTALL_KEY}" "MainBinaryName"
  ${If} $R0 == "dash-wallet.exe"
    ReadRegStr $R1 HKCU "${LEGACY_PRODUCT_KEY}" ""
    ${If} $R1 == ""
      Abort "The previous DashPay Desktop installation could not be located."
    ${EndIf}
    ${IfNot} ${FileExists} "$R1\uninstall.exe"
      Abort "The previous DashPay Desktop uninstaller is missing."
    ${EndIf}
    ; /UPDATE preserves app data; _?= waits for uninstall in the original directory.
    SetOutPath "$TEMP"
    ClearErrors
    ExecWait '"$R1\uninstall.exe" /S /UPDATE _?=$R1' $R2
    ${If} ${Errors}
    ${OrIf} $R2 != 0
      Abort "The previous DashPay Desktop installation could not be removed."
    ${EndIf}
    Delete "$R1\uninstall.exe"
    RMDir "$R1"
    SetOutPath "$INSTDIR"

    !insertmacro IsShortcutTarget "$SMPROGRAMS\Dash Wallet.lnk" "$R1\dash-wallet.exe"
    Pop $R2
    ${If} $R2 = 1
      Delete "$SMPROGRAMS\Dash Wallet.lnk"
    ${EndIf}
    !insertmacro IsShortcutTarget "$DESKTOP\Dash Wallet.lnk" "$R1\dash-wallet.exe"
    Pop $R2
    ${If} $R2 = 1
      Delete "$DESKTOP\Dash Wallet.lnk"
    ${EndIf}
    ReadRegStr $R2 HKCU "${RUN_KEY}" "Dash Wallet"
    ${If} $R2 == '"$R1\dash-wallet.exe"'
      WriteRegStr HKCU "${RUN_KEY}" "${PRODUCTNAME}" '"$INSTDIR\${MAINBINARYNAME}.exe"'
      DeleteRegValue HKCU "${RUN_KEY}" "Dash Wallet"
    ${EndIf}
    DeleteRegKey HKCU "${LEGACY_PRODUCT_KEY}"
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro DW_QUIT_BEFORE_TAURI_CHECK "un."
!macroend
