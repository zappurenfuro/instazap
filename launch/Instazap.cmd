@echo off
rem Starts Instazap with no terminal window left open, then opens the dashboard.
rem Startup errors are written to data\startup.log and shown in a message box.
setlocal
cd /d "%~dp0.."
where node >nul 2>nul
if errorlevel 1 (
  powershell -NoProfile -Command "Add-Type -AssemblyName PresentationFramework; [void][Windows.MessageBox]::Show('Node.js 22.13 or newer is required. Install it from https://nodejs.org and start Instazap again.','Instazap')"
  exit /b 1
)
if not exist data mkdir data
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0run.ps1"
