!define TODOLIST_HOOK_DIR "${__FILEDIR__}"

Var TodoListAutoUpdateFlag
Var TodoListFailureFile
Var TodoListFailureReason

!macro TodoListExtractCoordinator
  InitPluginsDir
  File "/oname=$PLUGINSDIR\todolist-install-coordinator.exe" "${TODOLIST_HOOK_DIR}\..\binaries\todolist-install-coordinator-x86_64-pc-windows-msvc.exe"
  StrCpy $TodoListFailureFile "$PLUGINSDIR\todolist-install-error.txt"
!macroend

!macro TodoListResolveAutoUpdateFlag
  StrCpy $TodoListAutoUpdateFlag "manual"
  ClearErrors
  ${GetOptions} $CMDLINE "/TODOLIST_AUTO_UPDATE=" $TodoListAutoUpdateFlag
  ${If} ${Errors}
  ${AndIf} $UpdateMode = 1
    ; Legacy clients lack the flag. The coordinator still requires an exact
    ; per-attempt Tauri temp layout before taking ownership.
    StrCpy $TodoListAutoUpdateFlag "legacy"
  ${ElseIf} $TodoListAutoUpdateFlag != "1"
    StrCpy $TodoListAutoUpdateFlag "manual"
  ${EndIf}
!macroend

!macro TodoListReadFailure
  StrCpy $TodoListFailureReason "TodoList 安装未完成。"
  ${If} ${FileExists} "$TodoListFailureFile"
    FileOpen $R1 "$TodoListFailureFile" r
    FileReadUTF16LE $R1 $TodoListFailureReason
    FileClose $R1
  ${EndIf}
!macroend

!macro TodoListRun mode pid
  nsExec::ExecToLog '"$PLUGINSDIR\todolist-install-coordinator.exe" -Mode ${mode} -InstallDir "$INSTDIR" -Version "${VERSION}" -InstallerPath "$EXEPATH" -AutoUpdateFlag "$TodoListAutoUpdateFlag" -InstallerPid ${pid}'
  Pop $R0
  ; nsExec can return the strings "error" or "timeout". Normalize every
  ; non-success value so later numeric checks cannot mistake it for exit code 0.
  ${If} $R0 != "0"
    StrCpy $R0 1
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro TodoListExtractCoordinator
  File "/oname=$PLUGINSDIR\todolist-new-main.exe" "${MAINBINARYSRCPATH}"
  File "/oname=$PLUGINSDIR\todolist-new-mcp.exe" "${TODOLIST_HOOK_DIR}\..\binaries\todolist-mcp-x86_64-pc-windows-msvc.exe"
  Delete "$TodoListFailureFile"
  !insertmacro TodoListResolveAutoUpdateFlag
  !insertmacro TodoListRun Prepare 0
  ${If} $R0 <> 0
    !insertmacro TodoListReadFailure
    Abort "$TodoListFailureReason"
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  Delete "$TodoListFailureFile"
  !insertmacro TodoListRun Verify 0
  ${If} $R0 <> 0
    !insertmacro TodoListReadFailure
    Abort "$TodoListFailureReason"
  ${EndIf}
!macroend

!macro NSIS_HOOK_INSTSUCCESS
  System::Call 'kernel32::GetCurrentProcessId() i .r7'
  Delete "$TodoListFailureFile"
  !insertmacro TodoListRun Commit $7
  ${If} $R0 <> 0
    !insertmacro TodoListReadFailure
    ; Automatic and silent updates report through the retained installer,
    ; one-time Explorer selection and Settings recovery card, not a modal box.
    DetailPrint "$TodoListFailureReason"
    ; A commit error happens inside .onInstSuccess. Some NSIS paths do not
    ; subsequently invoke .onInstFailed, so persist this failure here, too.
    !insertmacro TodoListRun Fail 0
    SetErrorLevel 2
    Abort
  ${EndIf}
!macroend

!macro TODOLIST_HOOK_INSTFAILED
  !insertmacro TodoListExtractCoordinator
  !insertmacro TodoListResolveAutoUpdateFlag
  !insertmacro TodoListRun Fail 0
!macroend

!macro TODOLIST_HOOK_USERABORT
  !insertmacro TodoListExtractCoordinator
  !insertmacro TodoListResolveAutoUpdateFlag
  !insertmacro TodoListRun Cancel 0
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro TodoListExtractCoordinator
  Delete "$TodoListFailureFile"
  StrCpy $TodoListAutoUpdateFlag "manual"
  !insertmacro TodoListRun StopOnly 0
  ${If} $R0 <> 0
    !insertmacro TodoListReadFailure
    Abort "$TodoListFailureReason"
  ${EndIf}
!macroend
