@echo off
chcp 65001 >nul
"%~dp0runtime\python\python.exe" -I -B -X utf8 "%~dp0tools\entry.py" --check
set "tool_exit=%errorlevel%"
if /i not "%~1"=="--quiet" pause
exit /b %tool_exit%
