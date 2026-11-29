using System;
using System.Collections.Concurrent;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace Sanctum.Harness {
    /// <summary>
    /// R1: Crash-safe atomic file writer.
    /// Writes to a unique temp file on the same volume, flushes to disk with Flush(true),
    /// then swaps atomically via File.Replace or MoveFileEx(REPLACE_EXISTING | WRITE_THROUGH).
    /// Retries transient sharing errors with backoff and NEVER falls back to non-atomic File.Copy.
    /// On unrecoverable failure, the existing file stays intact and the temp file is preserved.
    /// </summary>
    public static class AtomicFile {
        private static readonly UTF8Encoding Utf8NoBom = new UTF8Encoding(false);
        private static readonly ConcurrentDictionary<string, object> PathLocks =
            new ConcurrentDictionary<string, object>(StringComparer.OrdinalIgnoreCase);

        private const uint MOVEFILE_REPLACE_EXISTING = 0x1;
        private const uint MOVEFILE_WRITE_THROUGH = 0x8;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool MoveFileExW(string lpExistingFileName, string lpNewFileName, uint dwFlags);

        public static void WriteAllText(
            string targetPath,
            string content,
            string backupPath = null,
            bool applyUserOnlyAcl = true,
            int maxRetries = 6) {
            WriteAllBytes(targetPath, Utf8NoBom.GetBytes(content ?? ""), backupPath, applyUserOnlyAcl, maxRetries);
        }

        public static void WriteAllBytes(
            string targetPath,
            byte[] data,
            string backupPath = null,
            bool applyUserOnlyAcl = true,
            int maxRetries = 6) {
            if (string.IsNullOrWhiteSpace(targetPath)) {
                throw new ArgumentException("Target path is required.", nameof(targetPath));
            }
            string fullTarget = Path.GetFullPath(targetPath);
            string dir = Path.GetDirectoryName(fullTarget);
            if (!string.IsNullOrEmpty(dir)) {
                Directory.CreateDirectory(dir);
            }

            object gate = PathLocks.GetOrAdd(fullTarget, _ => new object());
            lock (gate) {
                string tmp = fullTarget + ".tmp." + Guid.NewGuid().ToString("N").Substring(0, 10);
                using (var fs = new FileStream(tmp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 65536, FileOptions.WriteThrough)) {
                    if (data != null && data.Length > 0) {
                        fs.Write(data, 0, data.Length);
                    }
                    fs.Flush(true);
                }

                if (applyUserOnlyAcl) {
                    try { WindowsAclHelper.ApplyUserOnlyFileAcl(tmp); } catch { }
                }

                Exception lastEx = null;
                int attempts = Math.Max(1, maxRetries);
                for (int attempt = 0; attempt < attempts; attempt++) {
                    try {
                        if (File.Exists(fullTarget)) {
                            if (!string.IsNullOrWhiteSpace(backupPath)) {
                                string fullBackup = Path.GetFullPath(backupPath);
                                string bDir = Path.GetDirectoryName(fullBackup);
                                if (!string.IsNullOrEmpty(bDir)) Directory.CreateDirectory(bDir);
                                File.Replace(tmp, fullTarget, fullBackup, ignoreMetadataErrors: true);
                                if (applyUserOnlyAcl) {
                                    try { WindowsAclHelper.ApplyUserOnlyFileAcl(fullBackup); } catch { }
                                }
                            } else {
                                if (!MoveFileExW(tmp, fullTarget, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
                                    int err = Marshal.GetLastWin32Error();
                                    throw new IOException($"Atomic MoveFileExW failed with Win32 error {err}.", Marshal.GetHRForLastWin32Error());
                                }
                            }
                        } else {
                            if (!MoveFileExW(tmp, fullTarget, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
                                int err = Marshal.GetLastWin32Error();
                                throw new IOException($"Atomic MoveFileExW failed with Win32 error {err}.", Marshal.GetHRForLastWin32Error());
                            }
                        }

                        if (applyUserOnlyAcl) {
                            try { WindowsAclHelper.ApplyUserOnlyFileAcl(fullTarget); } catch { }
                        }
                        return;
                    } catch (IOException ex) {
                        lastEx = ex;
                    } catch (UnauthorizedAccessException ex) {
                        lastEx = ex;
                    }

                    if (attempt + 1 < attempts) {
                        Thread.Sleep(15 << Math.Min(attempt, 5));
                    }
                }

                // R1: Do NOT fall back to non-atomic File.Copy. Keep old file intact and preserve tmp for recovery.
                throw new IOException(
                    $"Atomic write failed for '{fullTarget}' after {attempts} attempts; existing file left intact and temp file preserved at '{tmp}'.",
                    lastEx);
            }
        }
    }
}
