@echo off
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js 20.3 or newer is required.
  pause
  exit /b 1
)
node server\windows-controller.js %*
if errorlevel 1 pause
