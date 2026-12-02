@echo off
rem catbus launcher: keeps the CLI pinned inside tools/catbus.
rem Uses the system node (24.14.1 works even though engines asks >=24.15).
setlocal
set "HERE=%~dp0"
node "%HERE%node_modules\catbus-cli\dist\cli\main.js" %*