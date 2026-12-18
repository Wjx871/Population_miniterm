@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul
for %%v in (3.12 3.11 3.13) do (
    py -%%v -c "import sys" >nul 2>&1
    if not errorlevel 1 (
        set "RUN=py -%%v"
        goto :run
    )
)
set "RUN=python"
python -V >nul 2>&1
if errorlevel 1 (
    echo Install Python 3.12 x64 and enable Add Python to PATH.
    pause
    exit /b 1
)
:run
%RUN% -X utf8 -B -u scripts\demo\start.py %*
set "RC=%errorlevel%"
if not "%RC%"=="0" pause
exit /b %RC%
