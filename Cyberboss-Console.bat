@echo off
rem Opens the service in its own visible console window, owned by the Task
rem Scheduler instead of this shell. Safe to double-click, and safe to run from
rem an agent session: the window (and the bot inside it) outlives the caller.
rem See .agents/notes/implemented/process/2026-10-27-service-console-window-owned-by-task-scheduler.md
setlocal
title Cyberboss - Open Service Console
cd /d "%~dp0"
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\cyberboss-console-open.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
  echo.
  >&2 echo Failed to open the Cyberboss service console. Read the message above.
  if not "%CYBERBOSS_NO_PAUSE%"=="1" pause
)
exit /b %EXIT_CODE%
