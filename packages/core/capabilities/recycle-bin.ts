import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { StorageError } from '../storage/index.js';

export interface RecycleBinAdapter {
  moveToRecycleBin(filePath: string): Promise<void>;
}

/**
 * Windows Recycle Bin adapter using Microsoft.VisualBasic.FileIO.FileSystem::DeleteFile
 * with the target path passed strictly via `SANCTUM_RECYCLE_TARGET` env var
 * (zero PowerShell string interpolation / command injection).
 */
export class WindowsRecycleBinAdapter implements RecycleBinAdapter {
  public async moveToRecycleBin(filePath: string): Promise<void> {
    if (process.platform !== 'win32') {
      throw new StorageError(
        'validation_error',
        'WindowsRecycleBinAdapter is only supported on Windows.',
      );
    }
    if (!filePath || filePath.includes('\0')) {
      throw new StorageError('validation_error', 'Invalid file path for Recycle Bin.');
    }
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      throw new StorageError('forbidden', 'Refusing to delete a symlink directly.');
    }

    await new Promise<void>((resolve, reject) => {
      execFile(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:SANCTUM_RECYCLE_TARGET, 'OnlyErrorDialogs', 'SendToRecycleBin')",
        ],
        {
          env: {
            ...process.env,
            SANCTUM_RECYCLE_TARGET: filePath,
          },
          windowsHide: true,
          timeout: 15_000,
        },
        (err, _stdout, stderr) => {
          if (err) {
            reject(
              new Error(
                `Failed to move "${filePath}" to Recycle Bin: ${stderr?.trim() || err.message}`,
              ),
            );
            return;
          }
          resolve();
        },
      );
    });
  }
}
