@echo off
setlocal EnableExtensions
rem TeamAI assets client launcher.
rem Usage: start.cmd [workspace] [port]
set "ROOT=%~dp0"
set "WORKSPACE=%~1"
if "%WORKSPACE%"=="" set "WORKSPACE=%USERPROFILE%"
set "PORT=%~2"
if "%PORT%"=="" set "PORT=48270"

if not defined TEAMAI_CLI (
  for /f "delims=" %%i in ('where teamai.exe 2^>nul') do (
    if not defined TEAMAI_CLI set "TEAMAI_CLI=%%i"
  )
)

netstat -ano -p tcp 2>nul | findstr /C:"127.0.0.1:%PORT% " | findstr /C:"LISTENING" >nul
if not errorlevel 1 (
  echo [TeamAI] UI already running at http://127.0.0.1:%PORT%/
  if not defined TEAMAI_UI_NO_BROWSER start "" "http://127.0.0.1:%PORT%/"
  exit /b 0
)

echo [TeamAI] UI: http://127.0.0.1:%PORT%/
echo [TeamAI] Workspace: %WORKSPACE%
if defined TEAMAI_CLI (echo [TeamAI] CLI: %TEAMAI_CLI%) else (echo [TeamAI] CLI: teamai on PATH)
echo [TeamAI] Press Ctrl+C to stop.

if not defined TEAMAI_UI_NO_BROWSER start "" powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Milliseconds 1500; Start-Process 'http://127.0.0.1:%PORT%/'"

if defined TEAMAI_CLI (
  node "%ROOT%server.mjs" --workspace "%WORKSPACE%" --port %PORT% --cli "%TEAMAI_CLI%"
) else (
  node "%ROOT%server.mjs" --workspace "%WORKSPACE%" --port %PORT%
)
exit /b %ERRORLEVEL%
