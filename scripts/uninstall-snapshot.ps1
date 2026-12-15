<#
.SYNOPSIS
  Captures a before/after snapshot of Sanctum-relevant state for uninstall verification.

.DESCRIPTION
  Read-only. Writes a JSON snapshot (and a flat text summary) to the output folder.
  Run with -Label before, then install/use/uninstall, then run with -Label after and diff
  the two JSON files. Intended for a throwaway Windows 11 VM or a dedicated local account,
  never the user's real profile.

.PARAMETER Label
  Snapshot name, e.g. "before" or "after".

.PARAMETER OutputDir
  Where snapshots are written. Defaults to a git-ignored artifacts/uninstall folder.

.PARAMETER WorkingFolders
  Optional user-chosen working folders to include in the size/path snapshot.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts/uninstall-snapshot.ps1 -Label before
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidatePattern('^[A-Za-z0-9._-]+$')]
  [string]$Label,

  [string]$OutputDir,

  [string[]]$WorkingFolders = @()
)

$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

$repoRoot = Split-Path -Parent $PSScriptRoot
if (-not $OutputDir) {
  $OutputDir = Join-Path $repoRoot 'artifacts/uninstall'
}
New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$snapshotPath = Join-Path $OutputDir "snapshot-$Label-$stamp.json"
$summaryPath = Join-Path $OutputDir "snapshot-$Label-$stamp.txt"

function Invoke-Capture {
  param(
    [string]$Name,
    [scriptblock]$Command
  )
  try {
    $value = & $Command
    [pscustomobject]@{ name = $Name; ok = $true; error = $null; data = $value }
  }
  catch {
    [pscustomobject]@{ name = $Name; ok = $false; error = "$($_.Exception.Message)"; data = $null }
  }
}

function Get-FolderSnapshot {
  param([string[]]$Roots)
  $results = @()
  foreach ($root in $Roots) {
    if (-not $root -or -not (Test-Path -LiteralPath $root)) { continue }
    try {
      $items = Get-ChildItem -LiteralPath $root -Force -Recurse -ErrorAction SilentlyContinue
      $bytes = ($items | Where-Object { -not $_.PSIsContainer } | Measure-Object -Property Length -Sum).Sum
      if ($null -eq $bytes) { $bytes = 0 }
      $results += [pscustomobject]@{
        root = $root
        exists = $true
        items = @($items).Count
        bytes = [int64]$bytes
      }
    }
    catch {
      $results += [pscustomobject]@{ root = $root; exists = $true; items = $null; bytes = $null; error = "$($_.Exception.Message)" }
    }
  }
  return $results
}

function Get-RegistrySnapshot {
  param([string]$Hive, [string]$Key)
  $full = "$Hive\$Key"
  try {
    if (-not (Test-Path -LiteralPath "Registry::$full")) {
      return [pscustomobject]@{ key = $full; exists = $false; values = @() }
    }
    $item = Get-ItemProperty -LiteralPath "Registry::$full" -ErrorAction Stop
    $values = @()
    foreach ($property in $item.PSObject.Properties) {
      if ($property.Name -like 'PS*') { continue }
      $raw = $property.Value
      if ($raw -is [byte[]]) { $raw = "<binary:$($raw.Length) bytes>" }
      $values += [pscustomobject]@{ name = $property.Name; value = "$raw" }
    }
    return [pscustomobject]@{ key = $full; exists = $true; values = $values }
  }
  catch {
    return [pscustomobject]@{ key = $full; exists = $null; error = "$($_.Exception.Message)"; values = @() }
  }
}

$userProfile = $env:USERPROFILE
$appData = $env:APPDATA
$localAppData = $env:LOCALAPPDATA
$programData = $env:PROGRAMDATA
$tempDir = $env:TEMP

$folderRoots = @(
  (Join-Path $localAppData 'Programs/Sanctum Desktop'),
  (Join-Path $localAppData 'Programs/Sanctum'),
  (Join-Path $localAppData 'Sanctum Desktop'),
  (Join-Path $localAppData '@sanctumdesktop-updater'),
  (Join-Path $appData '.sanctum'),
  (Join-Path $appData '@sanctum/desktop'),
  (Join-Path $appData 'SanctumDesktop'),
  (Join-Path $appData 'Sanctum'),
  (Join-Path $appData 'Sanctum Desktop'),
  (Join-Path $appData 'Microsoft/Windows/Start Menu/Programs/Startup'),
  (Join-Path $userProfile 'Desktop'),
  (Join-Path $programData 'SanctumDesktop'),
  (Join-Path $programData 'Microsoft/Windows/WER/ReportArchive'),
  (Join-Path $localAppData 'Microsoft/Windows/WER/ReportQueue')
) + $WorkingFolders

$tempSanctum = @()
try {
  $tempSanctum = @(Get-ChildItem -LiteralPath $tempDir -Force -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^(sanctum-|ns.*\.tmp$|~nsu.*\.tmp$)' } |
    ForEach-Object {
      $size = $null
      try {
        if ($_.PSIsContainer) {
          $size = (Get-ChildItem -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue |
            Where-Object { -not $_.PSIsContainer } | Measure-Object -Property Length -Sum).Sum
        } else {
          $size = $_.Length
        }
      } catch { $size = $null }
      [pscustomobject]@{ path = $_.FullName; bytes = $size }
    })
} catch { }

$registryKeys = @(
  @{ hive = 'HKCU'; key = 'Software/Microsoft/Windows/CurrentVersion/Uninstall/1b2f62e7-56bf-5b8a-b72d-29612fce33b0' },
  @{ hive = 'HKCU'; key = 'Software/1b2f62e7-56bf-5b8a-b72d-29612fce33b0' },
  @{ hive = 'HKCU'; key = 'Software/Microsoft/Windows/CurrentVersion/Run' },
  @{ hive = 'HKCU'; key = 'Software/Microsoft/Windows/CurrentVersion/RunOnce' },
  @{ hive = 'HKCU'; key = 'Software/Classes/sanctum-desktop' },
  @{ hive = 'HKCU'; key = 'Software/Classes/sanctum' },
  @{ hive = 'HKCU'; key = 'Software/Classes/AppUserModelId' },
  @{ hive = 'HKCU'; key = 'Software/Microsoft/Windows/CurrentVersion/Notifications/Settings' }
) | ForEach-Object { (Get-RegistrySnapshot -Hive $_.hive -Key $_.key) }

$captures = @(
  (Invoke-Capture 'date' { (Get-Date).ToString('o') }),
  (Invoke-Capture 'computer' { [pscustomobject]@{ name = $env:COMPUTERNAME; user = $env:USERNAME; sid = ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value) } }),
  (Invoke-Capture 'folders' { Get-FolderSnapshot -Roots $folderRoots }),
  (Invoke-Capture 'tempSanctum' { $tempSanctum }),
  (Invoke-Capture 'registry' { $registryKeys }),
  (Invoke-Capture 'processes' {
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
      Where-Object {
        ($_.ExecutablePath -and $_.ExecutablePath -match 'Sanctum') -or
        ($_.CommandLine -and $_.CommandLine -match 'sanctum|Sanctum')
      } |
      Select-Object ProcessId, Name, ExecutablePath, CommandLine
  }),
  (Invoke-Capture 'listeners' {
    Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
      Where-Object { $_.LocalAddress -eq '127.0.0.1' } |
      Select-Object LocalAddress, LocalPort, OwningProcess
  }),
  (Invoke-Capture 'namedPipes' {
    [System.IO.Directory]::GetFiles('\\.\pipe\') | Where-Object { $_ -match 'sanctum' }
  }),
  (Invoke-Capture 'dockerContainers' { docker ps -a --format '{{json .}}' 2>$null }),
  (Invoke-Capture 'dockerImages' { docker images --format '{{json .}}' 2>$null }),
  (Invoke-Capture 'dockerVolumes' { docker volume ls --format '{{json .}}' 2>$null }),
  (Invoke-Capture 'dockerNetworks' { docker network ls --format '{{json .}}' 2>$null }),
  (Invoke-Capture 'podmanContainers' { podman ps -a --format '{{json .}}' 2>$null }),
  (Invoke-Capture 'wslDistros' { (wsl.exe -l -v 2>$null) -replace "`0", '' }),
  (Invoke-Capture 'ollamaModels' { ollama list 2>$null }),
  (Invoke-Capture 'lmStudioModels' {
    $lm = Join-Path $userProfile '.lmstudio/models'
    if (Test-Path -LiteralPath $lm) {
      Get-ChildItem -LiteralPath $lm -Directory -Recurse -ErrorAction SilentlyContinue | Select-Object -First 200 FullName
    }
  }),
  (Invoke-Capture 'scheduledTasks' {
    schtasks.exe /Query /FO CSV /NH 2>$null | Where-Object { $_ -match 'Sanctum' }
  }),
  (Invoke-Capture 'wakeTimers' { powercfg.exe /waketimers 2>$null }),
  (Invoke-Capture 'firewallRules' {
    Get-NetFirewallRule -ErrorAction SilentlyContinue |
      Where-Object { $_.DisplayName -match 'Sanctum' } |
      Select-Object DisplayName, Direction, Action, Enabled
  }),
  (Invoke-Capture 'credentialNames' {
    cmdkey.exe /list 2>$null | Select-String -Pattern 'Target:' | ForEach-Object { ($_ -split 'Target:')[1].Trim() }
  }),
  (Invoke-Capture 'shortcuts' {
    @(
      (Join-Path $userProfile 'Desktop/Sanctum Desktop.lnk'),
      (Join-Path $appData 'Microsoft/Windows/Start Menu/Programs/Sanctum Desktop.lnk'),
      (Join-Path $appData 'Microsoft/Windows/Start Menu/Programs/Startup/Sanctum Desktop.lnk')
    ) | ForEach-Object {
      if (Test-Path -LiteralPath $_) {
        $shell = New-Object -ComObject WScript.Shell
        $target = $shell.CreateShortcut($_).TargetPath
        [pscustomobject]@{ path = $_; target = $target }
      }
    }
  })
)

$snapshot = [pscustomobject]@{
  label = $Label
  capturedAt = (Get-Date).ToString('o')
  host = $env:COMPUTERNAME
  user = $env:USERNAME
  captures = $captures
}

$snapshot | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $snapshotPath -Encoding UTF8

$lines = @()
$lines += "Snapshot: $Label"
$lines += "Captured: $($snapshot.capturedAt)"
$lines += "Host: $($snapshot.host)  User: $($snapshot.user)"
foreach ($capture in $captures) {
  $status = if ($capture.ok) { 'ok' } else { "ERROR: $($capture.error)" }
  $lines += "--- $($capture.name): $status ---"
  if ($capture.ok -and $capture.data) {
    $lines += ($capture.data | Out-String -Width 240).TrimEnd()
  }
}
$lines | Set-Content -LiteralPath $summaryPath -Encoding UTF8

Write-Host "Wrote $snapshotPath"
Write-Host "Wrote $summaryPath"
Write-Host "Nothing was changed. Diff the two JSON files after uninstall to classify leftovers."
