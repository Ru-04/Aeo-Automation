@echo off
echo Launching Chrome with dedicated profile...
start "" "C:\Program Files\Google\Chrome\Application\chrome.exe" --user-data-dir="%~dp0..\profiles\user\main\chatgpt-user-profile" --new-window https://chatgpt.com
echo Chrome opened. Please log in to ChatGPT, then close Chrome when finished.
