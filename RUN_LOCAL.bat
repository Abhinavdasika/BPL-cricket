@echo off
title BPL - Boys Premium League Local Server
echo ====================================================
echo   BPL (Boys Premium League) - Local / Wi-Fi Server
echo ====================================================
echo.
if not exist node_modules (
    echo Installing lightweight WebSocket engine...
    call npm install
)
echo Starting BPL on http://localhost:3000 ...
echo Admin Console: http://localhost:3000/admin.html (PIN: BPL-ADMIN-2026)
echo.
start "" http://localhost:3000
node server.mjs
pause
