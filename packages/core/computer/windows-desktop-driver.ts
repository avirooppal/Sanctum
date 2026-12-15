import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface LocalDesktopCaptureResult {
  readonly ok: boolean;
  readonly pngBuffer?: Buffer;
  readonly error?: string;
}

/**
 * Opt-in local host desktop screen driver (Windows 10/11 via System.Drawing).
 * Disabled by default; requires explicit human opt-in and never runs on headless Linux.
 */
export class LocalDesktopDriver {
  private enabled: boolean;

  constructor(options: { enabled?: boolean } = {}) {
    this.enabled = options.enabled ?? false;
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  public async captureDesktopFramePng(): Promise<LocalDesktopCaptureResult> {
    if (!this.enabled) {
      return {
        ok: false,
        error: 'Local desktop screen control is disabled. Opt in from Computer settings first.',
      };
    }
    if (process.platform !== 'win32') {
      return {
        ok: false,
        error: `Local desktop capture driver is not available on headless/non-Windows platform (${process.platform}). Use containerized noVNC or per-bot browser runtime.`,
      };
    }

    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms,System.Drawing;',
      '$b = [System.Windows.Forms.SystemInformation]::VirtualScreen;',
      '$bmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height);',
      '$g = [System.Drawing.Graphics]::FromImage($bmp);',
      '$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size);',
      '$ms = New-Object System.IO.MemoryStream;',
      '$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png);',
      '[Convert]::ToBase64String($ms.ToArray());',
      '$g.Dispose(); $bmp.Dispose(); $ms.Dispose();',
    ].join(' ');

    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        { timeout: 10_000, maxBuffer: 25 * 1024 * 1024, windowsHide: true },
      );
      const b64 = stdout.trim();
      if (!b64) {
        return { ok: false, error: 'Empty desktop screenshot output.' };
      }
      return { ok: true, pngBuffer: Buffer.from(b64, 'base64') };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
