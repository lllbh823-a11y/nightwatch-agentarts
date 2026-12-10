# Launch the core stack. start_full_stack.ps1 enables the same supervisor's full-stack mode.
param(
    [int]$BffPort = 8000,
    [int]$ObservePort = 8201,
    [int]$ActionPort = 8202,
    [string]$BindHost = "127.0.0.1",
    [switch]$Full,
    [int]$WebPort = 5173,
    [switch]$ProcessHelperOnly
)

$ErrorActionPreference = "Stop"

function Initialize-NightWatchProcessTree {
    if (-not ("NightWatch.ProcessTree" -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;

namespace NightWatch {
    public static class ProcessTree {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct ProcessEntry {
            public uint Size, Usage, Id;
            public IntPtr Heap;
            public uint ModuleId, ThreadCount, ParentId;
            public int Priority;
            public uint Flags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
            public string Executable;
        }
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool Process32First(IntPtr snapshot, ref ProcessEntry entry);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool Process32Next(IntPtr snapshot, ref ProcessEntry entry);
        [DllImport("kernel32.dll")]
        private static extern bool CloseHandle(IntPtr handle);

        public static int[] Children(int parent) {
            IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
            if (snapshot == new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error());
            try {
                var children = new List<int>();
                var entry = new ProcessEntry { Size = (uint)Marshal.SizeOf(typeof(ProcessEntry)) };
                if (!Process32First(snapshot, ref entry)) throw new Win32Exception(Marshal.GetLastWin32Error());
                do {
                    if (entry.ParentId == parent) children.Add((int)entry.Id);
                } while (Process32Next(snapshot, ref entry));
                return children.ToArray();
            } finally {
                CloseHandle(snapshot);
            }
        }
    }
}
'@
    }
}

function Stop-NightWatchProcessTree([System.Diagnostics.Process]$RootProcess) {
    # Take the snapshot even when a launcher exits before its descendants.
    $pending = [System.Collections.Generic.Stack[int]]::new()
    $pending.Push($RootProcess.Id)
    while ($pending.Count) {
        $processId = $pending.Pop()
        $current = if ($processId -eq $RootProcess.Id) { $RootProcess } else {
            Get-Process -Id $processId -ErrorAction SilentlyContinue
        }
        if ($current -and -not $current.HasExited) {
            try {
                $current.Kill()
                $null = $current.WaitForExit(2000)
            } catch {
                if (-not $current.HasExited) { Write-Warning "Could not stop PID ${processId}: $_" }
            }
        }
        foreach ($child in [NightWatch.ProcessTree]::Children($processId)) { $pending.Push($child) }
    }
}

if ($ProcessHelperOnly) {
    Initialize-NightWatchProcessTree
    return ${function:Stop-NightWatchProcessTree}
}

$RepoRoot = Split-Path -Parent $PSScriptRoot
$VenvPython = Join-Path $RepoRoot ".venv\Scripts\python.exe"
$PythonExe = if (Test-Path -LiteralPath $VenvPython) { $VenvPython } else { (Get-Command python).Source }
$LogDir = Join-Path ([IO.Path]::GetTempPath()) ("nightwatch-stack-" + [guid]::NewGuid().ToString("N"))
$PreviousEnv = @{}
$Services = [System.Collections.Generic.List[object]]::new()
$HealthClient = $null

function Set-StackEnv([string]$Name, [AllowEmptyString()][string]$Value) {
    if (-not $PreviousEnv.ContainsKey($Name)) {
        $PreviousEnv[$Name] = [Environment]::GetEnvironmentVariable($Name, "Process")
    }
    [Environment]::SetEnvironmentVariable($Name, $Value, "Process")
}

function Read-StackEnv {
    $envFile = Join-Path $RepoRoot ".env"
    if (-not (Test-Path -LiteralPath $envFile)) { return }
    foreach ($line in Get-Content -LiteralPath $envFile -Encoding UTF8) {
        if ($line -notmatch '^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') { continue }
        $name, $value = $Matches[1], $Matches[2]
        if ($name -notmatch '^(?:ARENA_MODE|ARENA_BASE_URL|MOCK_ARENA_BRIDGE_URL|MCP_OBSERVE_TOKEN|MCP_ACTION_TOKEN|MCP_ALLOWED_ORIGINS|INTERNAL_TELEMETRY_TOKEN|WARROOM_API_TOKEN|NIGHTWATCH_ENV|NIGHTWATCH_KB_ROOT|ALLOW_INSECURE_DEV_AUTH|APPROVAL_PENDING_TTL_SEC|APPROVAL_TOKEN_TTL_SEC|BFF_STATE_DB_PATH|BFF_RATE_LIMIT_RPM|BFF_CORS_ORIGINS|ALLOW_WILDCARD_CORS|ACTION_AUDIT_LOG_PATH|AGENTARTS_\w+)$') { continue }
        if ($null -ne [Environment]::GetEnvironmentVariable($name, "Process")) { continue }
        if ($value -match '^"([^"]*)"\s*(?:#.*)?$' -or $value -match "^'([^']*)'\s*(?:#.*)?$") {
            $value = $Matches[1]
        } elseif ($value.StartsWith('"') -or $value.StartsWith("'")) {
            throw "Invalid quoted .env value for $name"
        } else {
            $value = ($value -replace '(?:^|\s+)#.*$', '').TrimEnd()
        }
        Set-StackEnv $name $value
    }
}

function Start-ServiceProcess([string]$Name, [string]$Executable, [string[]]$Arguments, [string]$Directory = $RepoRoot) {
    $stderr = Join-Path $LogDir "$Name.err.log"
    $stdout = Join-Path $LogDir "$Name.out.log"
    $options = @{
        FilePath = $Executable; ArgumentList = $Arguments; WorkingDirectory = $Directory
        RedirectStandardOutput = $stdout; RedirectStandardError = $stderr; WindowStyle = "Hidden"; PassThru = $true
    }
    $proc = Start-Process @options
    $Services.Add(@{ Name = $Name; Process = $proc; Logs = @($stderr, $stdout) })
    if (-not $proc.HasExited) { $null = $proc.Handle }
}

function Assert-ServicesRunning {
    foreach ($service in $Services) {
        $proc = $service.Process
        if ($proc.HasExited) {
            throw "$($service.Name) exited with code $($proc.ExitCode)."
        }
    }
}

function Wait-Health([string]$Url) {
    for ($attempt = 0; $attempt -lt 45; $attempt++) {
        Assert-ServicesRunning
        $healthy = $false
        try {
            $response = $HealthClient.GetAsync($Url).GetAwaiter().GetResult()
            try { $healthy = $response.IsSuccessStatusCode } finally { $response.Dispose() }
        } catch {
            # Service may still be binding its port.
        }
        if ($healthy) {
            Assert-ServicesRunning
            Write-Host "[OK] $Url" -ForegroundColor Green
            return
        }
        Start-Sleep -Milliseconds 350
    }
    throw "Timed out waiting for $Url"
}

try {
    Initialize-NightWatchProcessTree
    Read-StackEnv
    if (-not $env:ARENA_MODE) { Set-StackEnv ARENA_MODE "mock" }
    if (-not $env:ARENA_BASE_URL) { Set-StackEnv ARENA_BASE_URL "http://127.0.0.1:8100/api/v1/arena" }
    if (-not $env:MCP_OBSERVE_TOKEN) { Set-StackEnv MCP_OBSERVE_TOKEN "nw-observe-dev-token" }
    if (-not $env:MCP_ACTION_TOKEN) { Set-StackEnv MCP_ACTION_TOKEN "nw-action-dev-token" }
    if (-not $env:INTERNAL_TELEMETRY_TOKEN) { Set-StackEnv INTERNAL_TELEMETRY_TOKEN "nw-internal-dev-token" }
    $BffUrl = "http://127.0.0.1:$BffPort"
    $ObserveUrl = "http://127.0.0.1:$ObservePort"
    $ActionUrl = "http://127.0.0.1:$ActionPort"
    Set-StackEnv OBSERVE_MCP_HEALTH_URL "$ObserveUrl/health"
    Set-StackEnv ACTION_MCP_HEALTH_URL "$ActionUrl/health"
    Set-StackEnv BFF_INTERNAL_URL $BffUrl
    Set-StackEnv BFF_TELEMETRY_URL "$BffUrl/api/v1/warroom/internal/telemetry"
    Set-StackEnv MOCK_ARENA_BRIDGE_URL ""
    if ($Full) {
        Set-StackEnv ARENA_MODE "http"
        Set-StackEnv ARENA_BASE_URL "http://127.0.0.1:8100/api/v1/arena"
        Set-StackEnv VITE_API_BASE_URL $BffUrl
        Set-StackEnv VITE_MOCK_MODE "false"
        $WebUrl = "http://127.0.0.1:$WebPort"
        $origins = @($env:BFF_CORS_ORIGINS, $WebUrl, "http://localhost:$WebPort") | Where-Object { $_ }
        Set-StackEnv BFF_CORS_ORIGINS ($origins -join ",")
    }

    Add-Type -AssemblyName System.Net.Http
    $handler = [System.Net.Http.HttpClientHandler]::new()
    $handler.UseProxy = $false
    $HealthClient = [System.Net.Http.HttpClient]::new($handler)
    $HealthClient.Timeout = [TimeSpan]::FromSeconds(2)
    New-Item -ItemType Directory -Path $LogDir | Out-Null
    $bffDir = Join-Path $RepoRoot "bff-gateway"
    $mcpDir = Join-Path $RepoRoot "mcp-servers"

    if ($Full) {
        $arenaDir = Join-Path $RepoRoot "chaos-arena"
        Start-ServiceProcess chaos-arena $PythonExe @("-B", "local_arena.py") $arenaDir
    }
    Start-ServiceProcess bff $PythonExe @("-m", "uvicorn", "app:app", "--app-dir", ('"{0}"' -f $bffDir), "--host", $BindHost, "--port", "$BffPort", "--workers", "1")
    if ($env:ARENA_MODE -eq "mock") {
        Set-StackEnv MOCK_ARENA_BRIDGE_URL "$BffUrl/api/v1/arena"
    }
    Start-ServiceProcess observe $PythonExe @("-m", "uvicorn", "observe_mcp:app", "--app-dir", ('"{0}"' -f $mcpDir), "--host", $BindHost, "--port", "$ObservePort", "--workers", "1")
    Start-ServiceProcess action $PythonExe @("-m", "uvicorn", "action_mcp:app", "--app-dir", ('"{0}"' -f $mcpDir), "--host", $BindHost, "--port", "$ActionPort", "--workers", "1")
    if ($Full) {
        $webDir = Join-Path $RepoRoot "web-warroom"
        Start-ServiceProcess web $env:ComSpec @("/d", "/c", "npm.cmd", "run", "dev", "--", "--host", "127.0.0.1", "--port", "$WebPort", "--strictPort") $webDir
        Wait-Health "http://127.0.0.1:8100/health"
    }
    Wait-Health "$BffUrl/health"
    Wait-Health "$ObserveUrl/health"
    Wait-Health "$ActionUrl/health"
    if ($Full) { Wait-Health "$WebUrl/" }

    Write-Host "NightWatch stack READY (logs: $LogDir). Ctrl+C to stop." -ForegroundColor Green
    if ($Full) { Write-Host "  War Room: $WebUrl/" }
    Write-Host "Run live E2E verification in another terminal:"
    $verifyScript = Join-Path $PSScriptRoot "verify_e2e.py"
    Write-Host ('  & "{0}" "{1}" --bff {2} --observe {3} --action {4}' -f $PythonExe, $verifyScript, $BffUrl, $ObserveUrl, $ActionUrl)
    while ($true) {
        Start-Sleep -Seconds 1
        Assert-ServicesRunning
    }
} catch {
    Write-Host "[ERROR] $($_.Exception.Message) (logs: $LogDir)" -ForegroundColor Red
    foreach ($service in $Services) {
        foreach ($log in $service.Logs) {
            Write-Host "--- $log ---"
            Get-Content -LiteralPath $log -Tail 30 -ErrorAction SilentlyContinue | Write-Host
        }
    }
    throw
} finally {
    try {
        for ($i = $Services.Count - 1; $i -ge 0; $i--) {
            $proc = $Services[$i].Process
            try { Stop-NightWatchProcessTree $proc } catch { Write-Warning "Cleanup failed for PID $($proc.Id): $_" }
        }
    } finally {
        if ($HealthClient) { $HealthClient.Dispose() }
        foreach ($name in $PreviousEnv.Keys) {
            [Environment]::SetEnvironmentVariable($name, $PreviousEnv[$name], "Process")
        }
    }
}
