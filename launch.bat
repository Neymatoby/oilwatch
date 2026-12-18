@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
title OilWatch Nigeria - Mission Control Launcher

:: Change directory to project root
cd /d "%~dp0"

echo ====================================================================
echo            OILWATCH NIGERIA - GEOSPATIAL MONITORING SYSTEM          
echo ====================================================================
echo.

:: Detect Python executable in virtual environments
set "PYTHON_EXE="
if exist ".venv\Scripts\python.exe" (
    set "PYTHON_EXE=.venv\Scripts\python.exe"
) else if exist "venv\Scripts\python.exe" (
    set "PYTHON_EXE=venv\Scripts\python.exe"
) else (
    where python >nul 2>&1
    if !errorlevel! equ 0 (
        set "PYTHON_EXE=python"
    )
)

if "%PYTHON_EXE%"=="" (
    echo [ERROR] Python environment not found!
    echo Please make sure .venv or Python 3.10+ is installed in C:\oil-rig-monitor.
    echo.
    pause
    exit /b 1
)

echo [*] Python executable : %PYTHON_EXE%
echo [*] Project directory : %CD%

:: Check configuration
if exist ".env" (
    echo [*] Configuration file : .env loaded
) else (
    echo [!] WARNING: .env file not found. Earth Engine or credentials may fail.
)

echo [*] Initializing GEE, Sentinel-2 feeds, and background services...
echo [*] Opening OilWatch in your browser: http://localhost:8080
echo [*] Server Port: 8080 (or auto-assigned if 8080 is in use)
echo.
echo [*] To STOP the server, press Ctrl+C in this window.
echo ====================================================================
echo.

:: Launch the browser directly
start "" http://localhost:8080

:: Launch dashboard with Python
"%PYTHON_EXE%" run.py dashboard %*

if %errorlevel% neq 0 (
    echo [ERROR] The server stopped with an exit code: %errorlevel%
    pause
)
