@echo off
cd /d "%~dp0"
if not exist .env copy .env.example .env >nul
echo Starting Autobots Dev Office...
echo Open http://127.0.0.1:8787 in your browser.
node server.js
pause
