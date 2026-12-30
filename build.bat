@echo off
setlocal EnableExtensions
chcp 65001 >nul
title NetWeaverGo Build

set "ROOT=%~dp0"
cd /d "%ROOT%"

set "MODE=%~1"
if "%MODE%"=="" set "MODE=release"
if /I "%MODE%"=="release" goto :mode_ok
if /I "%MODE%"=="debug" goto :mode_ok
echo Usage: build.bat [release^|debug]
goto :fail
:mode_ok

for %%C in (go wails3 npm) do (
    where %%C >nul 2>nul
    if errorlevel 1 (
        echo [ERROR] %%C not found in PATH.
        goto :fail
    )
)

set "SYSO_ARCH=amd64"
if /I "%PROCESSOR_ARCHITECTURE%"=="ARM64" set "SYSO_ARCH=arm64"

set "APP_VERSION=1.0.0"
for /f "usebackq tokens=2 delims=:," %%V in (`findstr /C:"\"ProductVersion\"" "build\windows\info.json" 2^>nul`) do (
    for /f "tokens=*" %%T in ("%%~V") do set "APP_VERSION=%%~T"
)

if /I "%MODE%"=="debug" (
    set "PRODUCTION=false"
    set "BINDING_FLAGS=-tags dev,strictevents"
    set "GO_TAGS=dev,strictevents"
    set "GO_LDFLAGS=-X main.version=dev"
) else (
    set "PRODUCTION=true"
    set "BINDING_FLAGS=-tags production"
    set "GO_TAGS=production"
    set "GO_LDFLAGS=-w -s -H windowsgui -X main.version=%APP_VERSION%"
)

set "EXE_NAME=netweavergo.exe"
set "OUT=build\bin\%EXE_NAME%"
del /Q "cmd\netweaver\*.syso" >nul 2>&1

echo.
echo === NetWeaverGo Build [%MODE%] (v%APP_VERSION%) ===

echo [0/7] Stopping existing %EXE_NAME% process if running...
tasklist /FI "IMAGENAME eq %EXE_NAME%" 2>nul | find /I "%EXE_NAME%" >nul
if not errorlevel 1 (
    echo Stopping running %EXE_NAME%...
    taskkill /F /T /IM %EXE_NAME% >nul 2>&1
    ping -n 2 127.0.0.1 >nul
)

echo [1/7] Checking frontend dependencies...
if not exist "frontend\node_modules" (
    pushd frontend
    call npm install
    if errorlevel 1 goto :fail
    popd
)

echo [2/7] Generating Wails TypeScript bindings...
wails3 generate bindings -ts -d frontend/src/bindings -f "%BINDING_FLAGS%" ./cmd/netweaver
if errorlevel 1 goto :fail

echo [3/7] Running frontend quality gates (lint ^& vitest)...
pushd frontend
call npm run lint
if errorlevel 1 goto :fail
call npm run test
if errorlevel 1 goto :fail
popd

echo [4/7] Building frontend (vue-tsc ^& vite build)...
pushd frontend
set "PRODUCTION=%PRODUCTION%"
if /I "%MODE%"=="debug" (
    call npm run typecheck
    if errorlevel 1 goto :fail
    call npm run build:dev
    if errorlevel 1 goto :fail
) else (
    call npm run build
    if errorlevel 1 goto :fail
)
popd

echo [5/7] Generating Windows icon and syso resources...
if not exist "build\windows\icon.ico" (
    pushd build
    rem Keep the macOS icon output inside the existing windows/ directory so the
    rem generator does not fail on a missing default build/darwin path; the
    rem temporary .icns is removed afterwards (Windows release build only).
    wails3 generate icons -input appicon.png -windowsfilename windows/icon.ico -macfilename windows/_icon_tmp.icns
    if errorlevel 1 goto :fail
    if exist "windows\_icon_tmp.icns" del /Q "windows\_icon_tmp.icns" >nul 2>&1
    popd
)
set "SYSO_FILE=cmd\netweaver\wails_windows_%SYSO_ARCH%.syso"
pushd build
wails3 generate syso -arch %SYSO_ARCH% -icon windows/icon.ico -manifest windows/wails.exe.manifest -info windows/info.json -out ../cmd/netweaver/wails_windows_%SYSO_ARCH%.syso
if errorlevel 1 (
    echo [WARN] First syso generation attempt failed, retrying once...
    wails3 generate syso -arch %SYSO_ARCH% -icon windows/icon.ico -manifest windows/wails.exe.manifest -info windows/info.json -out ../cmd/netweaver/wails_windows_%SYSO_ARCH%.syso
    if errorlevel 1 goto :fail
)
popd
if not exist "%SYSO_FILE%" (
    echo [ERROR] Failed to generate %SYSO_FILE%
    goto :fail
)

echo [6/7] Compiling Go binary...
if /I "%MODE%"=="debug" (
    go build -tags %GO_TAGS% -gcflags="all=-N -l" -ldflags="%GO_LDFLAGS%" -o "%OUT%" .\cmd\netweaver
) else (
    go build -tags %GO_TAGS% -trimpath -ldflags="%GO_LDFLAGS%" -o "%OUT%" .\cmd\netweaver
)
if errorlevel 1 goto :fail

echo [7/7] Cleaning up...
del /Q "cmd\netweaver\*.syso" >nul 2>&1

echo.
echo Build succeeded: %ROOT%%OUT%
echo Launching %EXE_NAME%...
start "" "%ROOT%%OUT%"
exit /b 0

:fail
cd /d "%ROOT%"
del /Q "cmd\netweaver\*.syso" >nul 2>&1
echo.
echo [ERROR] Build failed.
pause
exit /b 1
