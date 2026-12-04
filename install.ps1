# offline-pwa-kit installer — Windows PowerShell.
# Usage:
#   .\install.ps1            start in background
#   .\install.ps1 -Stop      stop the background server
#   .\install.ps1 -Foreground  run in this terminal
# NOTE: syntax-reviewed but not executed on the build machine (no PowerShell
# there). Python 3 must be on PATH (https://www.python.org/downloads/).
param(
    [switch]$Stop,
    [switch]$Foreground
)

$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

function Find-Python {
    foreach ($candidate in @('python', 'python3', 'py')) {
        $cmd = Get-Command $candidate -ErrorAction SilentlyContinue
        if ($cmd) { return $candidate }
    }
    return $null
}

$pidFile = Join-Path $PSScriptRoot '.server.pid'

if ($Stop) {
    if (Test-Path $pidFile) {
        $serverPid = Get-Content $pidFile
        Stop-Process -Id $serverPid -ErrorAction SilentlyContinue
        Remove-Item $pidFile -ErrorAction SilentlyContinue
        Write-Host "Stopped (PID $serverPid)."
    } else {
        Write-Host 'No .server.pid - server is not running in the background.'
    }
    exit 0
}

$py = Find-Python
if (-not $py) {
    Write-Error 'Python 3 not found on PATH. Install it from https://www.python.org/downloads/ and re-run.'
    exit 1
}

if (-not (Test-Path '.env')) {
    Copy-Item '.env.example' '.env'
    Write-Host 'Created .env from .env.example.'
}

$port = 8901
$portLine = Select-String -Path '.env' -Pattern '^PORT=(\d+)' | Select-Object -Last 1
if ($portLine) { $port = [int]$portLine.Matches[0].Groups[1].Value }

if ($Foreground) {
    Write-Host "Starting offline-pwa-kit on http://127.0.0.1:$port (Ctrl+C to stop)..."
    & $py server.py
    exit $LASTEXITCODE
}

if (Test-Path $pidFile) {
    $oldPid = Get-Content $pidFile
    Stop-Process -Id $oldPid -ErrorAction SilentlyContinue
    Remove-Item $pidFile -ErrorAction SilentlyContinue
}

$proc = Start-Process -FilePath $py -ArgumentList 'server.py' `
    -RedirectStandardOutput 'server.log' -RedirectStandardError 'server.err.log' `
    -WindowStyle Hidden -PassThru
$proc.Id | Set-Content $pidFile

for ($i = 0; $i -lt 10; $i++) {
    try {
        $null = Invoke-RestMethod "http://127.0.0.1:$port/healthz" -TimeoutSec 2
        Write-Host "Server is up: http://127.0.0.1:$port"
        Write-Host 'Stop it with: .\install.ps1 -Stop'
        exit 0
    } catch {
        Start-Sleep -Seconds 1
    }
}

Write-Error 'Server did not answer /healthz. Check server.log / server.err.log.'
exit 1
