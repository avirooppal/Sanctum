; =============================================================================
; Sanctum custom NSIS hooks (ticket T-31: uninstall engine + NSIS hooks).
;
; Wired via `nsis.include` in electron-builder.yml; electron-builder prepends
; this file to BOTH the installer and the uninstaller scripts, so every macro
; below must only reference defines that exist at macro *insertion* time
; (common.nsh / StdUtils / LogicLib). That is why the helpers are `!macro`s
; (deferred expansion) and not `Function`s (compiled immediately, before
; common.nsh is included).
;
; Behaviour:
;   customInstall    Best-effort install-manifest.json bootstrap. The Electron
;                    app rewrites it on every launch with the authoritative
;                    installId + version.
;   customUnInit     Upgrades (--updated): do nothing. Interactive: hand off to
;                    the app's uninstall page (--uninstall-page); the app then
;                    relaunches this uninstaller with --updated to remove the
;                    shell. If the handoff is impossible, ask the keep-data
;                    question natively and let the section run the engine.
;   customUnInstall  Upgrades: do nothing (template's isUpdated flow moves the
;                    old shell). Otherwise run the headless engine BEFORE the
;                    shell removes $INSTDIR, then let RMDir /r remove
;                    Uninstall.exe last.
;
; Silent contract:  Uninstall.exe /S [--keep-data | /KEEP_DATA]
;                   (/S is parsed by the electron-builder template itself.)
; =============================================================================

!ifndef SANCTUM_HOOKS_NSH
!define SANCTUM_HOOKS_NSH

Var /GLOBAL sanctumKeepData

; -----------------------------------------------------------------------------
; Helper macros (inserted exactly once each, from the hooks below).
; -----------------------------------------------------------------------------

!macro sanctumJsonEscape
  ; Input:  $R1 (raw string).
  ; Output: $R2 (same string with backslashes escaped for JSON).
  ; Clobbers: $R2-$R6.
  StrCpy $R2 ""
  StrLen $R5 $R1
  IntOp $R5 $R5 - 1
  IntOp $R4 0 - 0
  sanctumJsonEscape_${__LINE__}_loop:
  ${if} $R4 > $R5
    Goto sanctumJsonEscape_${__LINE__}_done
  ${endif}
  StrCpy $R6 $R1 1 $R4
  StrCmp $R6 "\" sanctumJsonEscape_${__LINE__}_bs
  StrCpy $R2 "$R2$R6"
  Goto sanctumJsonEscape_${__LINE__}_next
  sanctumJsonEscape_${__LINE__}_bs:
  StrCpy $R2 "$R2\\"
  sanctumJsonEscape_${__LINE__}_next:
  IntOp $R4 $R4 + 1
  Goto sanctumJsonEscape_${__LINE__}_loop
  sanctumJsonEscape_${__LINE__}_done:
!macroend

!macro sanctumWriteInstallManifest
  ; Bootstrap manifest so the scanner has an install dir before the app has
  ; ever run. Best effort: a failure here must never break the install.
  ;
  ; installedAt comes from the just-installed exe's mtime (any non-empty
  ; string satisfies the schema; the app rewrites the file on first launch).
  StrCpy $R8 "1970-01-01T00:00:00"
  ${if} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    FileGetTime $R0 "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    ${if} $R0 != ""
      StrCpy $R8 $R0
    ${endif}
  ${endif}

  ; JSON-escaped paths.
  StrCpy $R1 "$INSTDIR"
  !insertmacro sanctumJsonEscape
  StrCpy $R3 $R2
  StrCpy $R1 "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  !insertmacro sanctumJsonEscape
  StrCpy $R4 $R2
  StrCpy $R1 "$INSTDIR\${UNINSTALL_FILENAME}"
  !insertmacro sanctumJsonEscape
  StrCpy $R5 $R2

  StrCpy $R6 '{"v":1,"installId":"pending-first-run","appId":"${APP_ID}","version":"${VERSION}","installedAt":"$R8","installDir":"$R3","exePath":"$R4","uninstallerPath":"$R5"}'

  FileOpen $R0 "$INSTDIR\install-manifest.json" w
  ${if} $R0 != ""
    FileWrite $R0 $R6
    FileClose $R0
  ${else}
    DetailPrint "Sanctum: could not write install-manifest.json (best effort; ignored)."
  ${endif}
!macroend

; -----------------------------------------------------------------------------
; Installer hook: written once per install/upgrade at the end of the install
; section (after all files are extracted).
; -----------------------------------------------------------------------------

!macro customInstall
  !insertmacro sanctumWriteInstallManifest
!macroend

; -----------------------------------------------------------------------------
; Uninstaller hook: runs inside un.onInit, before the uninstall section.
; -----------------------------------------------------------------------------

!macro customUnInit
  ; Upgrade (--updated): the new installer owns the transition. No engine, no
  ; handoff — the template removes the old shell.
  ${ifNot} ${isUpdated}
    ; keep-data selection: --keep-data / --keep-data / --KEEP_DATA.
    ; (/S silent mode is already parsed by the electron-builder template.)
    StrCpy $sanctumKeepData "0"
    ${StdUtils.TestParameter} $R1 "keep-data"
    ${if} $R1 == "true"
      StrCpy $sanctumKeepData "1"
    ${endif}
    ${StdUtils.TestParameter} $R1 "keep_data"
    ${if} $R1 == "true"
      StrCpy $sanctumKeepData "1"
    ${endif}

    ; Interactive uninstall: hand off to the app's uninstall page (T-32 UI).
    ${ifNot} ${Silent}
      ${if} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        System::Call 'shell32::ShellExecuteW(i 0, w "open", w "$INSTDIR\${APP_EXECUTABLE_FILENAME}", w "--uninstall-page", w "$INSTDIR", i 5) i.R0'
        ${if} $R0 > 32
          ; The app took over: checklist -> engine -> relaunches this
          ; uninstaller with --updated, which skips all cleanup and only
          ; removes the install shell.
          Abort
        ${endif}
      ${endif}

      ; Native fallback (app missing or launch failed): one minimal question,
      ; then the uninstall section runs the headless engine before removing
      ; the shell. Closing the dialog without choosing aborts the uninstall —
      ; nothing destructive happens without an explicit choice.
      MessageBox MB_YESNO|MB_ICONQUESTION "Sanctum's in-app uninstaller could not start.$\n$\nKeep your bots, chats, memory, and vault?$\n$\nYes keeps your data. No deletes everything." IDYES sanctumUnInitKeep_${__LINE__}
      Abort
      sanctumUnInitKeep_${__LINE__}:
      StrCpy $sanctumKeepData "1"
    ${endif}
  ${endif}
!macroend

; -----------------------------------------------------------------------------
; Uninstaller section hook: runs inside Section un.Uninstall BEFORE the shell
; removes the installed files, so the engine can still read its own manifest
; and the app shell is removed last (Uninstall.exe included).
; -----------------------------------------------------------------------------

!macro customUnInstall
  ; Upgrade: the template's isUpdated flow moves/removes the old shell; the
  ; engine must not run here.
  ${ifNot} ${isUpdated}
    ${if} ${FileExists} "$INSTDIR\resources\uninstaller\sanctum-uninstaller.exe"
      StrCpy $R1 "--apply --yes --silent --shell-managed"
      ${if} $sanctumKeepData == "1"
        StrCpy $R1 "$R1 --keep-data"
      ${endif}
      ; --shell-managed: the engine keeps the install dir to itself; the
      ; template's RMDir /r below removes it (and Uninstall.exe) afterwards.
      nsExec::ExecToLog '"$INSTDIR\resources\uninstaller\sanctum-uninstaller.exe" $R1 --install-dir "$INSTDIR"'
      Pop $R0
      ${if} $R0 == "error"
        DetailPrint "Sanctum: uninstall engine could not be started; removing the app shell only."
      ${elseIf} $R0 != 0
      ${AndIf} $R0 != 2
        ; 2 = partial (locked files deferred to a resume job) — acceptable.
        DetailPrint "Sanctum: uninstall engine exited with code $R0 - see %APPDATA%\Sanctum\uninstall-result-*.json"
      ${endif}
    ${else}
      DetailPrint "Sanctum: uninstall engine not found; removing the app shell only."
    ${endif}
  ${endif}
!macroend

!endif ; SANCTUM_HOOKS_NSH