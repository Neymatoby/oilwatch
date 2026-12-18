# OilWatch Nigeria - Mission Control Launcher (PowerShell)
$Host.UI.RawUI.WindowTitle = "OilWatch Nigeria - Mission Control Launcher"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ScriptDir

Write-Host "====================================================================" -ForegroundColor Cyan
Write-Host "           OILWATCH NIGERIA - GEOSPATIAL MONITORING SYSTEM          " -ForegroundColor Yellow
Write-Host "====================================================================" -ForegroundColor Cyan
Write-Host ""

# Find Python executable
$PythonExe = $null
if (Test-Path "$ScriptDir\.venv\Scripts\python.exe") {
    $PythonExe = "$ScriptDir\.venv\Scripts\python.exe"
} elseif (Test-Path "$ScriptDir\venv\Scripts\python.exe") {
    $PythonExe = "$ScriptDir\venv\Scripts\python.exe"
} else {
    $PythonCmd = Get-Command python -ErrorAction SilentlyContinue
    if ($PythonCmd) {
        $PythonExe = $PythonCmd.Source
    }
}

if (-not $PythonExe) {
    Write-Host "[ERROR] Python environment not found!" -ForegroundColor Red
    Write-Host "Please ensure .venv is installed in $ScriptDir." -ForegroundColor Yellow
    Read-Host "Press Enter to exit..."
    exit 1
}

Write-Host "[*] Python executable : $PythonExe" -ForegroundColor Green
Write-Host "[*] Project directory : $ScriptDir" -ForegroundColor Green

if (Test-Path "$ScriptDir\.env") {
    Write-Host "[*] Configuration file : .env loaded" -ForegroundColor Green
} else {
    Write-Host "[!] WARNING: .env not found. Earth Engine or credentials may fail." -ForegroundColor Yellow
}

Write-Host "[*] Initializing GEE, Sentinel-2 feeds, and background services..." -ForegroundColor White
Write-Host "[*] Server Port: 8080 (or auto-assigned if 8080 is in use)" -ForegroundColor Cyan
Write-Host "[*] Your browser will open automatically once the server is ready." -ForegroundColor White
Write-Host ""
Write-Host "[*] Press Ctrl+C in this console to stop the server." -ForegroundColor DarkGray
Write-Host "====================================================================" -ForegroundColor Cyan
Write-Host ""

& "$PythonExe" "$ScriptDir\run.py" dashboard @args
