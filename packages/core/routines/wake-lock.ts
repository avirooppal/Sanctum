import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import type { Routine } from '@sanctum/contracts';

const execFileAsync = promisify(execFile);

export const DEFAULT_WAKE_LOCK_LEAD_MINUTES = 5;

export interface IPowerMonitor {
  isOnAcPower(): Promise<boolean>;
}

export interface IWakeLockProvider {
  acquire(): Promise<void>;
  release(): Promise<void>;
  isHeld(): boolean;
}

/**
 * Windows AC power monitor (REQ-010).
 * Fails closed (`false` = battery) if detection fails or on non-Windows hosts
 * so wake-lock is never held on battery power.
 */
export class WindowsPowerMonitor implements IPowerMonitor {
  public async isOnAcPower(): Promise<boolean> {
    if (process.platform !== 'win32') {
      return false;
    }

    try {
      const psScript = `
$code = @'
using System;
using System.Runtime.InteropServices;
public static class PowerCheck {
  [StructLayout(LayoutKind.Sequential)]
  public struct SYSTEM_POWER_STATUS {
    public byte ACLineStatus;
    public byte BatteryFlag;
    public byte BatteryLifePercent;
    public byte SystemStatusFlag;
    public int BatteryLifeTime;
    public int BatteryFullLifeTime;
  }
  [DllImport("kernel32.dll")]
  public static extern bool GetSystemPowerStatus(out SYSTEM_POWER_STATUS sps);
}
'@
Add-Type -TypeDefinition $code -ErrorAction SilentlyContinue
$sps = New-Object PowerCheck+SYSTEM_POWER_STATUS
if ([PowerCheck]::GetSystemPowerStatus([ref]$sps)) {
  Write-Output $sps.ACLineStatus
} else {
  Write-Output 0
}
`.trim();

      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        { timeout: 5_000, windowsHide: true },
      );

      return stdout.trim() === '1';
    } catch {
      // Fail closed: treat unknown power status as battery
      return false;
    }
  }
}

/**
 * Windows SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) wake-lock provider.
 * Uses a lightweight held PowerShell thread because SetThreadExecutionState is per-thread.
 */
export class WindowsWakeLockProvider implements IWakeLockProvider {
  private held = false;
  private helperProcess: ChildProcess | null = null;

  public isHeld(): boolean {
    return this.held;
  }

  public async acquire(): Promise<void> {
    if (this.held) return;

    if (process.platform !== 'win32') {
      return;
    }

    const psScript = `
$code = @'
using System;
using System.Runtime.InteropServices;
public static class WakeLock {
  [DllImport("kernel32.dll")]
  public static extern uint SetThreadExecutionState(uint esFlags);
}
'@
Add-Type -TypeDefinition $code -ErrorAction SilentlyContinue
[void][WakeLock]::SetThreadExecutionState([uint32]2147483649) # ES_CONTINUOUS | ES_SYSTEM_REQUIRED (0x80000001)
Write-Output "ACQUIRED"
[Console]::In.ReadLine() | Out-Null
[void][WakeLock]::SetThreadExecutionState([uint32]2147483648) # ES_CONTINUOUS (0x80000000)
`.trim();

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
    );

    this.helperProcess = child;
    this.held = true;

    child.once('exit', () => {
      if (this.helperProcess === child) {
        this.helperProcess = null;
        this.held = false;
      }
    });
  }

  public async release(): Promise<void> {
    if (!this.held && !this.helperProcess) return;

    const proc = this.helperProcess;
    this.helperProcess = null;
    this.held = false;

    if (proc && !proc.killed) {
      try {
        proc.stdin?.write('RELEASE\n');
        proc.stdin?.end();
      } catch {
        // Ignore pipe errors on shutdown
      }
      proc.kill();
    }
  }
}

export interface WakeLockEvaluationInput {
  readonly now: Date;
  readonly routines: readonly Routine[];
  readonly activeKeepAwakeRoutineIds: ReadonlySet<string>;
}

export interface WakeLockEvaluationResult {
  readonly held: boolean;
  readonly onAcPower: boolean;
  readonly reason:
    | 'acquired_pre_run'
    | 'acquired_active_run'
    | 'skipped_battery'
    | 'released_battery'
    | 'released_idle'
    | 'idle';
}

/**
 * Enforces REQ-010 AC-only wake-lock guard:
 * - Acquires wake-lock 5 minutes before due time ONLY when `keep_awake_ac = 1` AND host is on AC power.
 * - NEVER acquires on battery; releases immediately if power drops to battery or run finishes.
 */
export class WakeLockGuard {
  private readonly powerMonitor: IPowerMonitor;
  private readonly wakeLockProvider: IWakeLockProvider;
  private readonly leadTimeMs: number;

  constructor(
    powerMonitor: IPowerMonitor,
    wakeLockProvider: IWakeLockProvider,
    leadMinutes = DEFAULT_WAKE_LOCK_LEAD_MINUTES,
  ) {
    this.powerMonitor = powerMonitor;
    this.wakeLockProvider = wakeLockProvider;
    this.leadTimeMs = Math.max(0, leadMinutes) * 60_000;
  }

  public isHeld(): boolean {
    return this.wakeLockProvider.isHeld();
  }

  public async evaluate(input: WakeLockEvaluationInput): Promise<WakeLockEvaluationResult> {
    const nowMs = input.now.getTime();
    const hasActiveKeepAwake = input.activeKeepAwakeRoutineIds.size > 0;

    let hasUpcomingKeepAwake = false;
    for (const routine of input.routines) {
      if (!routine.enabled || !routine.keepAwakeAc || !routine.nextRunAt) {
        continue;
      }
      const nextMs = Date.parse(routine.nextRunAt);
      if (Number.isNaN(nextMs)) continue;
      const deltaMs = nextMs - nowMs;
      if (deltaMs <= this.leadTimeMs) {
        hasUpcomingKeepAwake = true;
        break;
      }
    }

    const needsWakeLock = hasActiveKeepAwake || hasUpcomingKeepAwake;
    const wasHeld = this.wakeLockProvider.isHeld();

    if (!needsWakeLock) {
      if (wasHeld) {
        await this.wakeLockProvider.release();
        return { held: false, onAcPower: true, reason: 'released_idle' };
      }
      return { held: false, onAcPower: true, reason: 'idle' };
    }

    const onAcPower = await this.powerMonitor.isOnAcPower();
    if (!onAcPower) {
      if (wasHeld) {
        await this.wakeLockProvider.release();
        return { held: false, onAcPower: false, reason: 'released_battery' };
      }
      return { held: false, onAcPower: false, reason: 'skipped_battery' };
    }

    if (!wasHeld) {
      await this.wakeLockProvider.acquire();
    }

    return {
      held: this.wakeLockProvider.isHeld(),
      onAcPower: true,
      reason: hasActiveKeepAwake ? 'acquired_active_run' : 'acquired_pre_run',
    };
  }

  public async release(): Promise<void> {
    if (this.wakeLockProvider.isHeld()) {
      await this.wakeLockProvider.release();
    }
  }
}
