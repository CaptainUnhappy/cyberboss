@echo off
setlocal
chcp 65001 >nul
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
set "PYTHONDONTWRITEBYTECODE=1"
"%~dp0runtime\python\python.exe" -I -B -X utf8 "%~dp0tools\entry.py" %*
set "tool_exit=%errorlevel%"
if "%~1"=="" pause
exit /b %tool_exit%
