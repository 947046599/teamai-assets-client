@echo off
setlocal EnableExtensions
rem TeamAI 资产客户端桌面启动入口。
rem 参数：--workspace <路径> --port <端口> --cli <路径>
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

echo [TeamAI] 桌面运行时尚未安装。
echo [TeamAI] 请先在本目录运行：npm install 和 npm run package
exit /b 1
