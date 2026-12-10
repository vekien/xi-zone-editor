@echo off
REM XI Zone Editor - DEV / watch mode.
setlocal EnableExtensions
set "ROOT=%~dp0"
cd /d "%ROOT%"

call :ensure_rc
if errorlevel 1 goto :error

call :ensure_cargo
if errorlevel 1 goto :error

if not exist "ui\node_modules" (
    echo Installing frontend dependencies ^(one-time^)...
    pushd ui
    call npm install || goto :error
    popd
)

cargo tauri --version >nul 2>&1
if errorlevel 1 (
    echo Installing Tauri CLI ^(one-time, a few minutes^)...
    cargo install tauri-cli --version "^2" --locked || goto :error
)

echo.
echo Starting XI Zone Editor in dev mode - hot reload enabled.
echo Close the app window ^(or press Ctrl+C here^) to stop.
echo.
cargo tauri dev
exit /b %errorlevel%

:error
echo.
echo Setup failed. Make sure Node.js, the Rust toolchain, and Visual Studio
echo Build Tools ^(Desktop development with C++ / Windows SDK^) are installed.
pause
exit /b 1

:ensure_rc
where rc >nul 2>&1
if not errorlevel 1 exit /b 0

set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if exist "%VSWHERE%" (
    for /f "usebackq delims=" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2^>nul`) do (
        if exist "%%i\VC\Auxiliary\Build\vcvars64.bat" (
            echo Loading Visual Studio x64 build environment...
            call "%%i\VC\Auxiliary\Build\vcvars64.bat" >nul
            where rc >nul 2>&1
            if not errorlevel 1 exit /b 0
        )
    )
)

set "SDK_BIN=%ProgramFiles(x86)%\Windows Kits\10\bin"
if exist "%SDK_BIN%" (
    for /f "delims=" %%v in ('dir /b /ad /o-n "%SDK_BIN%" 2^>nul') do (
        if exist "%SDK_BIN%\%%v\x64\rc.exe" (
            set "PATH=%SDK_BIN%\%%v\x64;%PATH%"
            set "RC=%SDK_BIN%\%%v\x64\rc.exe"
            exit /b 0
        )
    )
)

echo ERROR: RC.EXE not found. Install Visual Studio C++ workload / Windows SDK.
exit /b 1

:ensure_cargo
REM rustup puts cargo in %USERPROFILE%\.cargo\bin and adds that to the user PATH. Run it
REM to test, not `where`: with a stray quote in the system PATH, `where` still finds what
REM comes after the quote but cmd cannot run it. Putting the folder first gets round both
REM that and a window whose PATH predates Rust.
cargo --version >nul 2>&1
if not errorlevel 1 exit /b 0
set "CARGO_BIN=%USERPROFILE%\.cargo\bin"
if defined CARGO_HOME set "CARGO_BIN=%CARGO_HOME%\bin"
if not exist "%CARGO_BIN%\cargo.exe" (
    echo ERROR: cargo not found. Install the Rust toolchain ^(https://rustup.rs^), then open a new window.
    exit /b 1
)
set "PATH=%CARGO_BIN%;%PATH%"
exit /b 0
