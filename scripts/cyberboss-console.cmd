@echo off
rem Target of the "Cyberboss Service Console" scheduled task (and of a manual
rem run from an interactive shell). Keep this file ASCII-only: it runs under the
rem OEM code page, and the node runner prints the UTF-8 log stream.
setlocal
title Cyberboss Service - live log
cd /d "%~dp0.."
node "%~dp0cyberboss-console.js"
exit /b %ERRORLEVEL%
