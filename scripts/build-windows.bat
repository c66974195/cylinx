@echo off
REM Cylinx Windows build script (run on a Windows machine with Node.js installed).
REM Output: release\Cylinx-0.2.0-win-x64-Setup.exe
chcp 65001 >nul
cd /d "%~dp0.."

echo == Cylinx Windows build ==
where npm >nul 2>nul || (echo [ERROR] npm not found && pause && exit /b 1)

echo [1/3] Installing / checking dependencies
if not exist node_modules (
  call npm ci || (echo [ERROR] npm ci failed && pause && exit /b 1)
)

echo [2/3] Verify and build
call npm test || (echo [ERROR] tests failed && pause && exit /b 1)
call npx tsc --noEmit || (echo [ERROR] tsc failed && pause && exit /b 1)
call npm run build || (echo [ERROR] vite build failed && pause && exit /b 1)

echo [3/3] Building NSIS installer
call npx electron-builder --win --x64 -c.directories.output=release || (echo [ERROR] electron-builder failed && pause && exit /b 1)

echo.
echo == Done. Installer is in release\ ==
dir /b release\*.exe
echo Please double-click release\win-unpacked\Cylinx.exe for a smoke test.
pause
