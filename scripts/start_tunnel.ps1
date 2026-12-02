# Route both MCP services through one Cloudflare Quick Tunnel.
param(
    [int]$GatewayPort = 8200,
    [int]$ObservePort = 8201,
    [int]$ActionPort = 8202
)

$ErrorActionPreference = "Stop"
$CloudflaredBin = Get-Command cloudflared -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source
if (-not $CloudflaredBin) {
    foreach ($candidate in @('C:\Program Files (x86)\cloudflared\cloudflared.exe', 'C:\Program Files\cloudflared\cloudflared.exe')) {
        if (Test-Path -LiteralPath $candidate) { $CloudflaredBin = $candidate; break }
    }
}
if (-not $CloudflaredBin) { throw "cloudflared is required. Install with winget install --id Cloudflare.cloudflared -e" }

$RepoRoot = Split-Path -Parent $PSScriptRoot
$VenvPython = Join-Path $RepoRoot ".venv\Scripts\python.exe"
$PythonExe = if (Test-Path -LiteralPath $VenvPython) { $VenvPython } else { (Get-Command python).Source }
$StopProcessTree = & (Join-Path $PSScriptRoot "start_local_stack.ps1") -ProcessHelperOnly
$LogDir = Join-Path ([IO.Path]::GetTempPath()) ("nightwatch-tunnel-" + [guid]::NewGuid().ToString("N"))
$GatewayUrl = "http://127.0.0.1:$GatewayPort"
$oldObserve = $env:OBSERVE_UPSTREAM_URL
$oldAction = $env:ACTION_UPSTREAM_URL
$gwProc = $null
$cfProc = $null
$healthClient = $null

function Assert-Running($proc, [string]$Name) {
    if ($proc.HasExited) { throw "$Name exited with code $($proc.ExitCode)." }
}

function Wait-Health([string]$Url) {
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        Assert-Running $gwProc "MCP path gateway"
        $healthy = $false
        try {
            $response = $healthClient.GetAsync($Url).GetAwaiter().GetResult()
            try { $healthy = $response.IsSuccessStatusCode } finally { $response.Dispose() }
        } catch {
            # Gateway or upstream may still be binding its port.
        }
        if ($healthy) {
            Assert-Running $gwProc "MCP path gateway"
            return
        }
        Start-Sleep -Milliseconds 250
    }
    throw "Timed out waiting for $Url"
}

try {
    New-Item -ItemType Directory -Path $LogDir | Out-Null
    Add-Type -AssemblyName System.Net.Http
    $handler = [System.Net.Http.HttpClientHandler]::new()
    $handler.UseProxy = $false
    $healthClient = [System.Net.Http.HttpClient]::new($handler)
    $healthClient.Timeout = [TimeSpan]::FromSeconds(2)
    $env:OBSERVE_UPSTREAM_URL = "http://127.0.0.1:$ObservePort"
    $env:ACTION_UPSTREAM_URL = "http://127.0.0.1:$ActionPort"
    $mcpDir = Join-Path $RepoRoot "mcp-servers"
    $gatewayArgs = @("-m", "uvicorn", "tunnel_gateway:app", "--app-dir", ('"{0}"' -f $mcpDir), "--host", "127.0.0.1", "--port", "$GatewayPort", "--workers", "1")
    $gatewayLogs = @{
        RedirectStandardError = (Join-Path $LogDir "gateway.err.log")
        RedirectStandardOutput = (Join-Path $LogDir "gateway.out.log")
    }
    $gwProc = Start-Process -FilePath $PythonExe -ArgumentList $gatewayArgs @gatewayLogs -PassThru -WindowStyle Hidden
    foreach ($path in @("health", "observe/health", "action/health")) { Wait-Health "$GatewayUrl/$path" }

    $publicBase = $null
    for ($attempt = 1; $attempt -le 4; $attempt++) {
        Write-Host "Opening public HTTPS tunnel (attempt $attempt/4)..."
        $tunnelLog = Join-Path $LogDir "tunnel-$attempt.err.log"
        $tunnelArgs = @("tunnel", "--protocol", "http2", "--url", $GatewayUrl, "--no-autoupdate")
        $cfProc = Start-Process -FilePath $CloudflaredBin -ArgumentList $tunnelArgs -PassThru -WindowStyle Hidden -RedirectStandardError $tunnelLog
        $rateLimited = $false
        for ($i = 0; $i -lt 60; $i++) {
            Assert-Running $gwProc "MCP path gateway"
            $content = Get-Content -LiteralPath $tunnelLog -Raw -ErrorAction SilentlyContinue
            if ($content -match "status 429") { $rateLimited = $true; break }
            Assert-Running $cfProc "Cloudflare Quick Tunnel"
            if ($content -match "Registered tunnel connection" -and $content -match "https://[a-z0-9-]+\.trycloudflare\.com") {
                $publicBase = $Matches[0]
                break
            }
            Start-Sleep -Milliseconds 500
        }
        if ($publicBase) { break }
        if (-not $rateLimited) { throw "Timed out waiting for Cloudflare to register the tunnel." }
        & $StopProcessTree $cfProc
        if ($attempt -lt 4) { Start-Sleep -Seconds 4 }
    }
    if (-not $publicBase) { throw "Cloudflare Quick Tunnel remained rate-limited." }
    Assert-Running $gwProc "MCP path gateway"
    Assert-Running $cfProc "Cloudflare Quick Tunnel"

    Write-Host "NightWatch MCP tunnel READY. Configure Streamable HTTP in AgentArts with:"
    Write-Host "  Observe: $publicBase/observe/mcp (Bearer token from MCP_OBSERVE_TOKEN)"
    Write-Host "  Action:  $publicBase/action/mcp (Bearer token from MCP_ACTION_TOKEN)"
    $verifyScript = Join-Path $PSScriptRoot "verify_e2e.py"
    Write-Host "Verification command:"
    Write-Host ('  & "{0}" "{1}" --mcp-only --trust-env --observe {2}/observe --action {2}/action' -f $PythonExe, $verifyScript, $publicBase)
    Write-Host "Ctrl+C to stop."
    while ($true) {
        Start-Sleep -Seconds 1
        Assert-Running $gwProc "MCP path gateway"
        Assert-Running $cfProc "Cloudflare Quick Tunnel"
    }
} catch {
    Write-Host "[ERROR] $($_.Exception.Message) (logs: $LogDir)" -ForegroundColor Red
    Get-ChildItem -LiteralPath $LogDir -Filter "*.log" -ErrorAction SilentlyContinue | ForEach-Object {
        Write-Host "--- $($_.Name) ---"
        Get-Content -LiteralPath $_.FullName -Tail 30 -ErrorAction SilentlyContinue | Write-Host
    }
    throw
} finally {
    try {
        foreach ($proc in @($cfProc, $gwProc)) {
            if ($proc) {
                try { & $StopProcessTree $proc } catch { Write-Warning "Cleanup failed for PID $($proc.Id): $_" }
            }
        }
    } finally {
        if ($healthClient) { $healthClient.Dispose() }
        [Environment]::SetEnvironmentVariable("OBSERVE_UPSTREAM_URL", $oldObserve, "Process")
        [Environment]::SetEnvironmentVariable("ACTION_UPSTREAM_URL", $oldAction, "Process")
    }
}
