; "Use this PC as a wall screen" (RFC-025 §6.1, §7.6), for the NSIS installer
; Tauri builds (bundle.windows.nsis.installerHooks).
;
; Asked once after a normal install, never during an update (/UPDATE) or a
; passive or silent one; /WALLSCREEN says yes without asking. A yes sets:
;   - the touch keyboard to appear when a field is tapped (HKCU TabletTip 1.7
;     EnableDesktopModeAutoInvoke, TipbandDesiredVisibility), as the kiosk
;     guide did by hand;
;   - the edge-swipe policy (HKLM ...\EdgeUI AllowEdgeSwipe = 0), so swipes
;     from the screen edges open nothing. A machine policy: one Windows
;     prompt for permission, now while someone is there. The app itself
;     stays a per-user install, so updates at night need no permission.
; The values found before are kept under HKCU\Software\Tiedenwerk\WallScreen
; and put back when the app is uninstalled (not when an update replaces it).

!define TW_KEY "Software\Tiedenwerk\WallScreen"
!define TW_TIP "Software\Microsoft\TabletTip\1.7"
!define TW_EDGE "SOFTWARE\Policies\Microsoft\Windows\EdgeUI"

; The system's language for the question: German, French, Chinese, else English.
!macro TW_ASK_TEXT out
  System::Call 'kernel32::GetUserDefaultUILanguage() i.r9'
  IntOp $9 $9 & 0x3FF
  ${If} $9 = 0x07
    StrCpy ${out} "Diesen PC als Wandbildschirm verwenden?$\r$\n$\r$\nDie Bildschirmtastatur erscheint dann beim Tippen in ein Feld, und Wischen vom Bildschirmrand öffnet nichts mehr. Windows fragt dafür einmal nach der Erlaubnis. Beim Deinstallieren wird beides zurückgesetzt."
  ${ElseIf} $9 = 0x0C
    StrCpy ${out} "Utiliser ce PC comme écran mural ?$\r$\n$\r$\nLe clavier tactile apparaît alors quand on touche un champ, et un glissement depuis le bord de l'écran n'ouvre plus rien. Windows demandera une fois l'autorisation. La désinstallation rétablit les deux."
  ${ElseIf} $9 = 0x04
    StrCpy ${out} "将这台电脑用作墙面屏幕？$\r$\n$\r$\n点按输入框时会出现触摸键盘，从屏幕边缘滑动不再打开任何内容。Windows 会请求一次权限。卸载时两项设置都会恢复。"
  ${Else}
    StrCpy ${out} "Use this PC as a wall screen?$\r$\n$\r$\nThe touch keyboard then appears when a field is tapped, and swiping from the screen edges opens nothing. Windows asks once for permission. Uninstalling puts both back."
  ${EndIf}
!macroend

; Keeps a value found before (once: a second install must not keep ours).
!macro TW_KEEP root path name keep
  ClearErrors
  ReadRegStr $8 HKCU "${TW_KEY}" "${keep}"
  ${If} ${Errors}
    ClearErrors
    ReadRegDWORD $8 ${root} "${path}" "${name}"
    ${If} ${Errors}
      StrCpy $8 "none"
    ${EndIf}
    WriteRegStr HKCU "${TW_KEY}" "${keep}" "$8"
  ${EndIf}
!macroend

!macro TW_WALL_SCREEN_ON
  !insertmacro TW_KEEP HKCU "${TW_TIP}" "EnableDesktopModeAutoInvoke" "PrevAutoInvoke"
  !insertmacro TW_KEEP HKCU "${TW_TIP}" "TipbandDesiredVisibility" "PrevTipband"
  !insertmacro TW_KEEP HKLM "${TW_EDGE}" "AllowEdgeSwipe" "PrevEdgeSwipe"
  WriteRegDWORD HKCU "${TW_TIP}" "EnableDesktopModeAutoInvoke" 1
  WriteRegDWORD HKCU "${TW_TIP}" "TipbandDesiredVisibility" 1
  ExecShellWait "runas" "$SYSDIR\reg.exe" 'add "HKLM\${TW_EDGE}" /v AllowEdgeSwipe /t REG_DWORD /d 0 /f' SW_HIDE
  ; Only what is really set is undone later (the prompt may be declined).
  ClearErrors
  ReadRegDWORD $8 HKLM "${TW_EDGE}" "AllowEdgeSwipe"
  ${If} ${Errors}
  ${OrIf} $8 <> 0
    WriteRegDWORD HKCU "${TW_KEY}" "EdgeSet" 0
  ${Else}
    WriteRegDWORD HKCU "${TW_KEY}" "EdgeSet" 1
  ${EndIf}
  WriteRegDWORD HKCU "${TW_KEY}" "Enabled" 1
!macroend

; The tiedenwerk: link a notification carries (notify.rs): a click after the
; app has quit starts it with the notification's page. Written by every
; install and update, so an existing install gets it with its next update and
; it always names the current executable. The app reads only a same-server
; path out of the link.
!define TW_LINK "Software\Classes\tiedenwerk"

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "${TW_LINK}" "" "URL:Tiedenwerk"
  WriteRegStr HKCU "${TW_LINK}" "URL Protocol" ""
  WriteRegStr HKCU "${TW_LINK}\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
  WriteRegStr HKCU "${TW_LINK}\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
  ${If} $UpdateMode <> 1
    StrCpy $7 0
    ClearErrors
    ${GetOptions} $CMDLINE "/WALLSCREEN" $6
    ${IfNot} ${Errors}
      StrCpy $7 1
    ${ElseIfNot} ${Silent}
    ${AndIf} $PassiveMode <> 1
      !insertmacro TW_ASK_TEXT $6
      MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "$6" IDNO tw_no
      StrCpy $7 1
      tw_no:
    ${EndIf}
    ${If} $7 = 1
      !insertmacro TW_WALL_SCREEN_ON
    ${EndIf}
  ${EndIf}
!macroend

; Puts a kept value back: deleted when there was none.
!macro TW_RESTORE_HKCU path name keep
  ReadRegStr $8 HKCU "${TW_KEY}" "${keep}"
  ${If} $8 == "none"
    DeleteRegValue HKCU "${path}" "${name}"
  ${ElseIf} $8 != ""
    WriteRegDWORD HKCU "${path}" "${name}" $8
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    DeleteRegKey HKCU "${TW_LINK}"
    ; "Start with the computer" (autostart.rs, the auto-launch crate): the
    ; template removes the Run value; Task Manager's approval beside it is ours.
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${PRODUCTNAME}"
    ClearErrors
    ReadRegDWORD $7 HKCU "${TW_KEY}" "Enabled"
    ${IfNot} ${Errors}
    ${AndIf} $7 = 1
      !insertmacro TW_RESTORE_HKCU "${TW_TIP}" "EnableDesktopModeAutoInvoke" "PrevAutoInvoke"
      !insertmacro TW_RESTORE_HKCU "${TW_TIP}" "TipbandDesiredVisibility" "PrevTipband"
      ReadRegDWORD $7 HKCU "${TW_KEY}" "EdgeSet"
      ${If} $7 = 1
        ReadRegStr $8 HKCU "${TW_KEY}" "PrevEdgeSwipe"
        ${If} $8 == "none"
          ; The value, and the key when this left it empty (it wasn't there).
          ExecShellWait "runas" "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" `-NoProfile -WindowStyle Hidden -Command "$$p = 'HKLM:\${TW_EDGE}'; Remove-ItemProperty -Path $$p -Name AllowEdgeSwipe -ErrorAction SilentlyContinue; $$k = Get-Item $$p -ErrorAction SilentlyContinue; if ($$k -and $$k.ValueCount -eq 0 -and $$k.SubKeyCount -eq 0) { Remove-Item $$p }"` SW_HIDE
        ${Else}
          ExecShellWait "runas" "$SYSDIR\reg.exe" 'add "HKLM\${TW_EDGE}" /v AllowEdgeSwipe /t REG_DWORD /d $8 /f' SW_HIDE
        ${EndIf}
      ${EndIf}
      DeleteRegKey HKCU "${TW_KEY}"
      DeleteRegKey /ifempty HKCU "Software\Tiedenwerk"
    ${EndIf}
  ${EndIf}
!macroend
