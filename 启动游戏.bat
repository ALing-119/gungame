@echo off
chcp 65001 >nul
setlocal EnableExtensions DisableDelayedExpansion
title 末世突围 - 一键启动
pushd "%~dp0"

rem ============================================================
rem 第一步：检查运行环境，缺少依赖时自动安装
rem ============================================================
where node >nul 2>nul
if errorlevel 1 (
    echo [错误] 未找到 Node.js，请先安装 Node.js 后再运行本脚本。
    pause
    exit /b 1
)
if not exist "node_modules\ws" (
    echo 首次运行，正在安装联机依赖……
    call npm install
    if errorlevel 1 (
        echo [错误] 依赖安装失败，请检查网络后重试。
        pause
        exit /b 1
    )
)

rem ============================================================
rem 第二步：游戏未运行时启动服务器，避免重复开启多个服务器
rem ============================================================
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8765/' -TimeoutSec 2; if ($r.StatusCode -eq 200) { exit 0 } } catch {}; exit 1"
if errorlevel 1 (
    echo 正在启动游戏服务器……
    start "末世突围服务器" /min cmd /c "node server.js >> server.log 2>&1"
    powershell -NoProfile -Command "for ($i = 0; $i -lt 30; $i++) { try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8765/' -TimeoutSec 1; if ($r.StatusCode -eq 200) { exit 0 } } catch {}; Start-Sleep -Milliseconds 300 }; exit 1"
    if errorlevel 1 (
        echo [错误] 服务器启动失败，最近日志如下：
        if exist "server.log" type "server.log"
        pause
        exit /b 1
    )
) else (
    echo 游戏服务器已经在运行，无需重复启动。
)

rem ============================================================
rem 第三步：获取当前上网网卡的局域网IP，热点换地址后也能自动更新
rem ============================================================
set "GAME_IP="
for /f "delims=" %%I in ('powershell -NoProfile -Command "$routes = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue; if ($routes) { $route = (Sort-Object -InputObject $routes -Property RouteMetric,InterfaceMetric)[0]; $addresses = Get-NetIPAddress -AddressFamily IPv4 -InterfaceIndex $route.ifIndex -ErrorAction SilentlyContinue; @($addresses).Where({ $_.IPAddress -notlike '169.254.*' })[0].IPAddress }"') do set "GAME_IP=%%I"
if not defined GAME_IP (
    echo [错误] 未获取到局域网IP，请确认电脑已连接Wi-Fi或网线。
    pause
    exit /b 1
)
set "GAME_URL=http://%GAME_IP%:8765"

rem ============================================================
rem 第四步：显示并复制房间入口，然后自动打开游戏
rem ============================================================
echo.
echo ============================================================
echo 游戏已启动！
echo 本机及局域网入口：%GAME_URL%
echo 地址已复制，可直接发给连接同一网络的好友。
echo ============================================================
echo %GAME_URL%| clip
start "" "%GAME_URL%"
pause
popd
