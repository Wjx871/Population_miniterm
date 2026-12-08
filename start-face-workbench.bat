@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows\start-face-workbench.ps1" %*
set "WB_RC=%ERRORLEVEL%"
for %%A in (%*) do if /I "%%~A"=="-NoPause" exit /b %WB_RC%
if not "%WB_RC%"=="0" goto :wait
set "YIXUN_WORKBENCH_BATCH=%~f0"
powershell.exe -NoLogo -NoProfile -Command "$p=Get-CimInstance Win32_Process -Filter ('ProcessId='+$PID); $c=(Get-CimInstance Win32_Process -Filter ('ProcessId='+$p.ParentProcessId)).CommandLine; if($c -and $c -match '(?i)\s/c\s' -and $c.IndexOf($env:YIXUN_WORKBENCH_BATCH,[StringComparison]::OrdinalIgnoreCase) -ge 0){exit 0}; exit 1"
if errorlevel 1 exit /b %WB_RC%
:wait
pause
exit /b %WB_RC%
