@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

title DUBL! - LAN dubbing party
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo [ERROR] Node.js 20+ was not found. Install it from https://nodejs.org and run this file again.
  echo.
  pause
  exit /b 1
)

if not exist "node_modules\socket.io\package.json" (
  echo Installing dependencies ^(first launch only^)...
  call npm install --no-audit --no-fund || goto :fail
)

if not exist "assets\demo\demo-pack.zip" (
  echo Preparing the demo pack...
  if not exist "assets\demo\space-race.mp4" call node scripts\generate-demo.js || goto :fail
  powershell -NoProfile -Command "Compress-Archive -Path 'assets\demo\space-race.mp4' -DestinationPath 'assets\demo\demo-pack.zip' -Force" || goto :fail
)

echo Starting DUBL! Keep this window open while playing.
echo.
node server.js --open
goto :end

:fail
echo.
echo [ERROR] Could not prepare the game. See the messages above.
echo.
pause
exit /b 1

:end
pause
