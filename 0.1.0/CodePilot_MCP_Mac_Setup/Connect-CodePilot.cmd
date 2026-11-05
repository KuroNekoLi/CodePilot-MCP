@echo off
setlocal
where node >nul 2>nul
if errorlevel 1 (
  echo Install Node.js 22 or newer with npm, then open this launcher again.
  pause
  exit /b 1
)
node "%~dp0scripts\codepilot.mjs" setup
if errorlevel 1 goto failed
node "%~dp0scripts\codepilot.mjs" connect
if errorlevel 1 goto failed
pause
exit /b 0
:failed
echo CodePilot connection failed. Review the message above.
pause
exit /b 1
