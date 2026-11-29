# E0: Zero-Egress Verification Harness

Proves absence of outbound network/DNS traffic across the full Sanctum process tree (`Sanctum-Desktop.exe`, `msedgewebview2.exe`, `ollama`, shells, stdio MCP servers, sidecars) on a disposable elevated Windows VM.

## Usage (Elevated PowerShell)

```powershell
.\tools\egress-verify\run_egress_verify.ps1 `
  -HostExe .\deploy\installer\build_payload\Sanctum-Desktop.exe `
  -DurationSeconds 900 `
  -IncludePositiveControl
```

## What It Checks

1. Enables Windows Filtering Platform Connection auditing (Event IDs **5156** allowed, **5157** blocked).
2. Captures `Microsoft-Windows-DNS-Client` ETW events (`3006`, `3008`, `3010`, `3020`).
3. Attributes every event to the full Sanctum process tree by PID/PPID genealogy.
4. Fails on **any** non-loopback connection attempt (even blocked) or non-loopback DNS query not in `exceptions.json`.
5. With `-IncludePositiveControl`, injects a canary DNS + TCP attempt and fails if the harness does not detect it.

## Offline Analyzer Test

```bash
node tools/egress-verify/parse_events.mjs <capture.json> tools/egress-verify/exceptions.json
```
