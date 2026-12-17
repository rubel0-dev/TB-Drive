@echo off
cd /d "%~dp0"
call npm install
call npm run dist:public
echo.
echo Done: see the dist-public\ folder
pause
