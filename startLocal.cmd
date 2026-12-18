@echo off
setlocal
cd /d "%~dp0"
set "PATH=%CD%\work\bin;%LOCALAPPDATA%\agy\bin;%PATH%"
for /f "usebackq delims=" %%D in (`powershell.exe -NoProfile -Command "(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation"`) do if exist "%%D\app\resources\codex.exe" set "PATH=%%D\app\resources;%PATH%"
set "TOONFLOW_SERVER_LOOPBACK=1"
set "TOONFLOW_LOCAL_STUDIO=1"
set "TOONFLOW_SERVER_PORT=17326"
set "TOONFLOW_DATA_DIR=%CD%\data"
set "desktopApp=%CD%\build\desktop\local\app"
chcp 65001 >nul
powershell.exe -NoProfile -Command "if (Get-Process -Name bun -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq (Join-Path $env:desktopApp 'bin\bun.exe') }) { exit 1 }; if ([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port -contains [int]$env:TOONFLOW_SERVER_PORT) { exit 2 }; exit 0"
if errorlevel 2 (
  echo 端口 17326 已被占用。若浏览器版正在运行，请先保存项目，再回到 startLocal.cmd 窗口按 Ctrl+C 停止服务。
  pause
  exit /b 1
)
if errorlevel 1 (
  echo Toonflow 桌面版已启动。切换前请先保存项目并退出桌面版。
  pause
  exit /b 1
)
if /i "%~1"=="desktop" (
  set "NODE_ENV=production"
  start "" "%desktopApp%\Resources\app\startupLauncher.exe"
  exit /b
)
set "NODE_ENV=dev"
echo Toonflow - http://127.0.0.1:17326/
if not defined TOONFLOW_OPEN_BROWSER set "TOONFLOW_OPEN_BROWSER=1"
"work\bin\bun.exe" apps/server/src/index.ts
if errorlevel 1 pause
