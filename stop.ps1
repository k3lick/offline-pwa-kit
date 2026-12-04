# offline-pwa-kit — stop the background server (PowerShell).
# Equivalent to: .\install.ps1 -Stop
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$pidFile = Join-Path $PSScriptRoot '.server.pid'
if (Test-Path $pidFile) {
    $serverPid = Get-Content $pidFile
    Stop-Process -Id $serverPid -ErrorAction SilentlyContinue
    Remove-Item $pidFile -ErrorAction SilentlyContinue
    Write-Host "Stopped (PID $serverPid)."
} else {
    Write-Host 'No .server.pid - server is not running in the background.'
}
