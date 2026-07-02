@echo off
setlocal

set "APP_DIR=%~dp0"
set "MYVOTE_DATA_DIR=%LOCALAPPDATA%\MyVote\data"

if not exist "%MYVOTE_DATA_DIR%" mkdir "%MYVOTE_DATA_DIR%"

start "" powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 2; Start-Process 'http://localhost:4173'"

echo.
echo MyVote is starting.
echo.
echo Keep this window open during the election.
echo Voters must connect to the same Wi-Fi/LAN as this computer.
echo.

"%APP_DIR%MyVoteServer.exe" --host 0.0.0.0 --port 4173

echo.
echo MyVote has stopped.
pause
