<#
.SYNOPSIS
  E0 Zero-Egress Verification Harness for Sanctum (Windows elevated VM).
  Enables WFP Connection auditing (5156/5157) + Microsoft-Windows-DNS-Client ETW,
  tracks the full Sanctum process tree (host, WebView2, ollama, shells, MCP, sidecars),
  runs an optional positive control, and evaluates zero-egress via parse_events.mjs.
#>
[CmdletBinding()]
param(
    [string]$HostExe = ".\deploy\installer\build_payload\Sanctum-Desktop.exe",
    [string[]]$HostArgs = @(),
    [int]$DurationSeconds = 900,
    [string]$OutDir = ".\egress-verify-out",
    [switch]$IncludePositiveControl,
    [string]$PositiveControlHost = "egress-canary.invalid",
    [string]$PositiveControlIp = "198.51.100.42"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Error "E0 egress verification requires an elevated PowerShell session on a disposable Windows VM."
    exit 2
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$startTime = Get-Date
$etwSession = "SanctumE0DnsTrace"
$etlPath = Join-Path (Resolve-Path $OutDir) "dns_client.etl"
$capturePath = Join-Path (Resolve-Path $OutDir) "capture.json"

# Save existing WFP audit state and enable 5156/5157
$prevAudit = & auditpol /get /subcategory:"Filtering Platform Connection" /r 2>&1 | Out-String
& auditpol /set /subcategory:"Filtering Platform Connection" /success:enable /failure:enable | Out-Null

# Start Microsoft-Windows-DNS-Client ETW trace
& logman stop $etwSession -ets 2>$null | Out-Null
& logman create trace $etwSession -p "Microsoft-Windows-DNS-Client" 0xffffffffffffffff 5 -o $etlPath -ets | Out-Null

$processMap = @{}
$rootPids = @()
$proc = $null

try {
    $env:SANCTUM_OFFLINE_MODE = "1"
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = (Resolve-Path $HostExe).Path
    $psi.Arguments = ($HostArgs -join " ")
    $psi.UseShellExecute = $false
    $proc = [System.Diagnostics.Process]::Start($psi)
    $rootPids += $proc.Id
    $processMap[$proc.Id] = @{ pid = $proc.Id; ppid = $PID; name = $proc.ProcessName }

    if ($IncludePositiveControl) {
        # Spawn a canary child under the tracked tree to prove detection works
        $canaryCmd = "try { [System.Net.Dns]::GetHostAddresses('$PositiveControlHost') } catch {}; try { `$c = New-Object System.Net.Sockets.TcpClient; `$c.BeginConnect('$PositiveControlIp', 443, `$null, `$null) | Out-Null; Start-Sleep -Milliseconds 300; `$c.Close() } catch {}"
        $canary = Start-Process -FilePath "powershell.exe" -ArgumentList @("-NoProfile", "-Command", $canaryCmd) -PassThru -WindowStyle Hidden
        $processMap[$canary.Id] = @{ pid = $canary.Id; ppid = $proc.Id; name = "positive-control.exe" }
    }

    $deadline = (Get-Date).AddSeconds($DurationSeconds)
    while ((Get-Date) -lt $deadline) {
        $all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name
        foreach ($p in $all) {
            if (-not $processMap.ContainsKey($p.ProcessId)) {
                $processMap[$p.ProcessId] = @{
                    pid = [int]$p.ProcessId
                    ppid = [int]$p.ParentProcessId
                    name = [string]$p.Name
                }
            }
        }
        if ($proc.HasExited) { break }
        Start-Sleep -Milliseconds 250
    }
} finally {
    if ($proc -and -not $proc.HasExited) {
        try { $proc.Kill() } catch {}
    }
    & logman stop $etwSession -ets 2>$null | Out-Null
    & auditpol /set /subcategory:"Filtering Platform Connection" /success:disable /failure:disable | Out-Null
}

# Collect WFP 5156/5157 events since startTime
$wfpEvents = @()
try {
    $rawWfp = Get-WinEvent -FilterHashtable @{
        LogName = "Security"
        Id = @(5156, 5157)
        StartTime = $startTime
    } -ErrorAction SilentlyContinue
    foreach ($ev in $rawWfp) {
        $xml = [xml]$ev.ToXml()
        $data = @{}
        foreach ($d in $xml.Event.EventData.Data) {
            $data[$d.Name] = $d.'#text'
        }
        $wfpEvents += @{
            eventId = $ev.Id
            pid = [int]($data["ProcessID"])
            processName = [string]($data["Application"])
            destAddress = [string]($data["DestAddress"])
            destPort = [int]($data["DestPort"])
            protocol = [string]($data["Protocol"])
            timestamp = $ev.TimeCreated.ToUniversalTime().ToString("o")
        }
    }
} catch {}

# Collect DNS-Client ETW events from ETL
$dnsEvents = @()
if (Test-Path $etlPath) {
    try {
        $rawDns = Get-WinEvent -Path $etlPath -Oldest -ErrorAction SilentlyContinue
        foreach ($ev in $rawDns) {
            if ($ev.Id -notin @(3006, 3008, 3010, 3020)) { continue }
            $xml = [xml]$ev.ToXml()
            $data = @{}
            foreach ($d in $xml.Event.EventData.Data) {
                $data[$d.Name] = $d.'#text'
            }
            $qName = $data["QueryName"]
            if ([string]::IsNullOrWhiteSpace($qName)) { continue }
            $dnsEvents += @{
                eventId = $ev.Id
                pid = [int]$ev.ProcessId
                queryName = [string]$qName
                timestamp = $ev.TimeCreated.ToUniversalTime().ToString("o")
            }
        }
    } catch {}
}

$capture = @{
    startedAt = $startTime.ToUniversalTime().ToString("o")
    rootPids = $rootPids
    processEvents = @($processMap.Values)
    wfpEvents = $wfpEvents
    dnsEvents = $dnsEvents
    positiveControlTarget = if ($IncludePositiveControl) {
        @{ queryName = $PositiveControlHost; destAddress = $PositiveControlIp }
    } else {
        $null
    }
}

$capture | ConvertTo-Json -Depth 6 | Set-Content -Path $capturePath -Encoding UTF8
$parser = Join-Path $PSScriptRoot "parse_events.mjs"
$exceptions = Join-Path $PSScriptRoot "exceptions.json"
& node $parser $capturePath $exceptions
exit $LASTEXITCODE
