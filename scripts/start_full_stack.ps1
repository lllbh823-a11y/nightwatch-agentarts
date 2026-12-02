# Start the real Chaos Arena and War Room using the core stack supervisor.
param(
    [int]$BffPort = 8000,
    [int]$ObservePort = 8201,
    [int]$ActionPort = 8202,
    [int]$WebPort = 5173
)

$ErrorActionPreference = "Stop"
& (Join-Path $PSScriptRoot "start_local_stack.ps1") -Full -BffPort $BffPort -ObservePort $ObservePort -ActionPort $ActionPort -WebPort $WebPort
