@echo off
rem quark-share-save.cmd - one-shot (Node only): open a share link, pick files, save to
rem the drive, then verify the entry landed in "转存的内容".
rem No hardcoded paths: uses cdp-bridge.js launch (auto-discovers the client exe).
rem
rem Usage:
rem   quark-share-save.cmd <share-url> [name-filter] [folder]
rem Example:
rem   quark-share-save.cmd "https://pan.quark.cn/s/3a7aac9d4f7c#/list/share" ".pdf" "跨境电商"
setlocal
pushd "%~dp0.."
set URL=%~1
set FILTER=%~2
if "%FILTER%"=="" set FILTER=.pdf

if "%URL%"=="" (
  echo usage: quark-share-save.cmd ^<share-url^> [name-filter] [folder]
  exit /b 2
)

echo [1/5] (re)starting client with CDP + share url...
node src\cdp-bridge.js launch --force --url "%URL%"
node src\cdp-bridge.js doctor

echo [2/5] share page state
node src\cdp-ops.js share-info
if not "%~3"=="" (
  echo [3/5] entering folder %~3
  node src\cdp-ops.js share-enter --name "%~3"
  timeout /t 3 /nobreak >nul
) else (
  echo [3/5] no folder to enter
)

echo [4/5] selecting %FILTER%
node src\cdp-ops.js share-select --name "%FILTER%" --only

echo [5/5] saving and verifying
node src\cdp-ops.js share-save
timeout /t 3 /nobreak >nul
node src\cdp-ops.js main-open-saveas
node src\cdp-ops.js main-refresh
node src\cdp-ops.js main-list --filter "%FILTER%"
echo done.
