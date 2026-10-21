@echo off
REM One double-click repair: put the injected hook back on the pinned account (Ally),
REM remove it from every denied account (Azzy), then restart the Cyberboss service.
REM See scripts\cyberboss-fix-wechat-hook.ps1 and
REM .agents\notes\implemented\bug-fix\2026-10-15-bridge-hook-serves-pinned-account.md
setlocal
set "CYBERBOSS_FIX_ARGS=%*"
title Cyberboss - Fix WeChat Hook
cd /d "%~dp0"
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\cyberboss-fix-wechat-hook.ps1" %CYBERBOSS_FIX_ARGS%
set "CYBERBOSS_FIX_EXIT=%ERRORLEVEL%"
echo.
if not "%CYBERBOSS_FIX_EXIT%"=="0" (
  >&2 echo Fix failed (exit=%CYBERBOSS_FIX_EXIT%). Read the output above; the injector log is:
  >&2 echo   %USERPROFILE%\.cyberboss\logs\wechat-hook-injector.err.log
)
if not "%CYBERBOSS_NO_PAUSE%"=="1" pause
exit /b %CYBERBOSS_FIX_EXIT%
