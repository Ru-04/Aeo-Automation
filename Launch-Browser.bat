@echo off
setlocal
cd /d "%~dp0"
echo Starting ChatGPT Login Session...
node scripts/login-chatgpt.js
pause
