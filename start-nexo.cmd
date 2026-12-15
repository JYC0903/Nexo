@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo Please install Node.js 22.13 or newer.
  pause
  exit /b 1
)
if not exist "node_modules\esbuild\package.json" (
  call npm ci --no-audit --no-fund
  if errorlevel 1 goto failed
)
call npm run build
if errorlevel 1 goto failed
node server/main.mjs
if errorlevel 1 goto failed
exit /b 0
:failed
echo Could not start Nexo. Check the output above, including whether Nexo is already running.
pause
exit /b 1
