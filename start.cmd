@echo off
setlocal EnableExtensions
rem TeamAI desktop client launcher.
rem Usage: start.cmd [--workspace <path>] [--port <port>] [--cli <path>]
set "ROOT=%~dp0"
set "APP=%ROOT%dist\TeamAI-Assets-Client-win32-x64\TeamAI-Assets-Client.exe"

if exist "%APP%" (
  start "" "%APP%" %*
  exit /b 0
)

set "ELECTRON=%ROOT%node_modules\electron\dist\electron.exe"
if exist "%ELECTRON%" (
  start "" "%ELECTRON%" "%ROOT%." %*
  exit /b 0
)

echo [TeamAI] Desktop runtime is not installed.
echo [TeamAI] Run "npm install" and "npm run package" in this folder.
exit /b 1
