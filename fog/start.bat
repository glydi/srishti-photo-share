@echo off
cd /d "%~dp0"
if not exist node_modules call npm install --no-audit --no-fund
:again
node agent.mjs
echo.
echo The program stopped. Starting again in 5 seconds. Close this window to stop.
timeout /t 5 >nul
goto again
