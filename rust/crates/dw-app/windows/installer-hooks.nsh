!define LEGACY_UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Dash Wallet"
!define LEGACY_PRODUCT_KEY "Software\Dash Wallet Desktop contributors\Dash Wallet"
!define RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"

!macro NSIS_HOOK_PREINSTALL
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
