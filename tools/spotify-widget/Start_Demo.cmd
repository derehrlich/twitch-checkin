@echo off
cd /d "%~dp0"
echo Nach dem Start im Browser oeffnen: http://127.0.0.1:8766/?demo=1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0NowPlaying.ps1" -Demo
pause
