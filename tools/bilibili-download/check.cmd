@echo off
chcp 65001 >nul
"%~dp0runtime\node\node.exe" "%~dp0tools\entry.mjs" --check
set "tool_exit=%errorlevel%"
if /i not "%~1"=="--quiet" pause
exit /b %tool_exit%
