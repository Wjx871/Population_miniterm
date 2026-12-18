@echo off
setlocal
call "%~dp0start-yixun.bat" --check
if errorlevel 1 exit /b 1
pause
