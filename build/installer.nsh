; Installs WinFsp together with TB Drive (required for files over 50 MB).
; Only installs when missing. Windows asks for administrator permission for WinFsp.
!macro customInstall
  IfFileExists "$PROGRAMFILES32\WinFsp\bin\winfsp-x64.dll" tbdrive_winfsp_ok 0
  IfFileExists "$PROGRAMFILES64\WinFsp\bin\winfsp-x64.dll" tbdrive_winfsp_ok 0
  IfFileExists "$INSTDIR\resources\vendor\winfsp.msi" 0 tbdrive_winfsp_ok
    DetailPrint "Installing WinFsp (drive component)..."
    ExecWait '"$SYSDIR\msiexec.exe" /i "$INSTDIR\resources\vendor\winfsp.msi" /passive /norestart' $0
    DetailPrint "WinFsp: exit code $0"
  tbdrive_winfsp_ok:
!macroend

!macro customUnInstall
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "com.rubel.tbdrive"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "com.rubel.tbdrive.public"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "com.rubel.tbdrive"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "com.rubel.tbdrive.public"
!macroend
