@echo off
rem e2e-share-pdf.cmd - end-to-end (Node only): open a share link, save a PDF-ish file
rem to the drive, then verify it landed. No Python / no synthetic input needed.
rem
rem usage: e2e-share-pdf.cmd [share-url] [name-filter]
setlocal
pushd "%~dp0.."
set URL=%~1
set FILTER=%~2
if "%FILTER%"=="" set FILTER=.pdf

echo === 0) (re)start client with the share url + CDP ===
node src\cdp-bridge.js launch --force --url "%URL%"
node src\cdp-bridge.js doctor

echo === 1) share contents (current folder) ===
node src\cdp-ops.js share-info

echo === 2) select and save ===
node src\cdp-ops.js share-select --name "%FILTER%" --only
node src\cdp-ops.js share-save

echo === 3) verify inside the drive ===
node src\cdp-ops.js main-open-saveas
node src\cdp-ops.js main-refresh
node src\cdp-ops.js main-list --filter "%FILTER%"
echo done.
