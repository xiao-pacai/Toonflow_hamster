@echo off
setlocal
cd /d "%~dp0"
set "PATH=%CD%\work\bin;%LOCALAPPDATA%\agy\bin;%PATH%"
for /f "usebackq delims=" %%D in (`powershell.exe -NoProfile -Command "(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation"`) do if exist "%%D\app\resources\codex.exe" set "PATH=%%D\app\resources;%PATH%"
set "TOONFLOW_SERVER_LOOPBACK=1"
set "TOONFLOW_LOCAL_STUDIO=1"
set "TOONFLOW_SERVER_PORT=17326"
set "TOONFLOW_DATA_DIR=%CD%\data"
set "NODE_ENV=dev"
echo Toonflow - http://127.0.0.1:17326/
if not defined TOONFLOW_OPEN_BROWSER set "TOONFLOW_OPEN_BROWSER=1"
"work\bin\bun.exe" apps/server/src/index.ts
if errorlevel 1 pause
