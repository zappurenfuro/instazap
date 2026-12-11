@echo off
rem Stops the Instazap server (the process listening on its admin port).
for /f "tokens=5" %%p in ('netstat -ano ^| findstr "127.0.0.1:4787 " ^| findstr LISTENING') do taskkill /PID %%p /F >nul 2>nul
echo Instazap stopped.
