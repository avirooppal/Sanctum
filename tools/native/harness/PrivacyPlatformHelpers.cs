using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Windows.Forms;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace Sanctum.Harness {
    /// <summary>
    /// E9: Excludes Sanctum processes from Windows Error Reporting (WER) crash dump collection
    /// so prompts, documents, and tokens are not uploaded to Microsoft crash servers.
    /// </summary>
    public static class WerProtection {
        [DllImport("wer.dll", CharSet = CharSet.Unicode)]
        private static extern int WerAddExcludedApplication(string pwzExeName, bool bAllUsers);

        [DllImport("wer.dll")]
        private static extern int WerSetFlags(uint dwFlags);

        private const uint WER_FAULT_REPORTING_NO_UI = 0x00000020;
        private const uint WER_FAULT_REPORTING_NO_HEAP_ON_QUEUE = 0x00000040;

        public static bool ExcludeCurrentProcessFromWer() {
            try {
                string exePath = Process.GetCurrentProcess().MainModule?.FileName;
                if (string.IsNullOrWhiteSpace(exePath)) return false;
                int hr1 = WerAddExcludedApplication(exePath, false);
                try { WerSetFlags(WER_FAULT_REPORTING_NO_UI | WER_FAULT_REPORTING_NO_HEAP_ON_QUEUE); } catch { }
                return hr1 == 0;
            } catch {
                return false;
            }
        }
    }

    /// <summary>
    /// E6: Marks clipboard writes as excluded from Windows Clipboard History and Cloud Clipboard sync.
    /// </summary>
    public static class ClipboardPrivacy {
        public const string FormatExcludeMonitor = "ExcludeClipboardContentFromMonitorProcessing";
        public const string FormatCanIncludeInHistory = "CanIncludeInClipboardHistory";
        public const string FormatCanUploadToCloud = "CanUploadToCloudClipboard";

        public static DataObject CreatePrivateTextDataObject(string text) {
            var data = new DataObject();
            data.SetData(DataFormats.UnicodeText, true, text ?? "");
            data.SetData(FormatExcludeMonitor, new MemoryStream(new byte[] { 0, 0, 0, 0 }));
            data.SetData(FormatCanIncludeInHistory, new MemoryStream(BitConverter.GetBytes(0)));
            data.SetData(FormatCanUploadToCloud, new MemoryStream(BitConverter.GetBytes(0)));
            return data;
        }

        public static bool SetTextPrivate(string text) {
            try {
                var data = CreatePrivateTextDataObject(text);
                Clipboard.SetDataObject(data, copy: true);
                return true;
            } catch {
                return false;
            }
        }
    }

    /// <summary>
    /// E6: Crash-safe copy -> SHA-256 verify -> switch migration from roaming %APPDATA%\Sanctum
    /// to non-roaming %LOCALAPPDATA%\Sanctum. Keeps the source folder intact until verification succeeds.
    /// </summary>
    public static class LocalDataMigration {
        public const string MarkerFileName = ".local_migration_verified.json";

        private static string HashFile(string path) {
            using (var sha = SHA256.Create())
            using (var fs = File.OpenRead(path)) {
                return BitConverter.ToString(sha.ComputeHash(fs)).Replace("-", "").ToLowerInvariant();
            }
        }

        public static (bool ok, int filesCopied, int filesVerified, string status, string error) MigrateRoamingToLocal(
            string roamingDir,
            string localDir) {
            if (string.IsNullOrWhiteSpace(roamingDir) || string.IsNullOrWhiteSpace(localDir)) {
                return (false, 0, 0, "invalid_args", "Both roamingDir and localDir are required.");
            }
            string srcRoot = Path.GetFullPath(roamingDir).TrimEnd(Path.DirectorySeparatorChar);
            string dstRoot = Path.GetFullPath(localDir).TrimEnd(Path.DirectorySeparatorChar);

            if (string.Equals(srcRoot, dstRoot, StringComparison.OrdinalIgnoreCase)) {
                return (true, 0, 0, "same_directory", "");
            }

            string markerPath = Path.Combine(dstRoot, MarkerFileName);
            if (File.Exists(markerPath)) {
                return (true, 0, 0, "already_migrated", "");
            }

            if (!Directory.Exists(srcRoot)) {
                Directory.CreateDirectory(dstRoot);
                return (true, 0, 0, "no_roaming_source", "");
            }

            try {
                Directory.CreateDirectory(dstRoot);
                WindowsAclHelper.ApplyUserOnlyDirectoryAcl(dstRoot);

                var copiedManifest = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                int copied = 0;

                // Phase 1: Copy all files to localDir without deleting roamingDir
                foreach (string srcFile in Directory.GetFiles(srcRoot, "*", SearchOption.AllDirectories)) {
                    string rel = srcFile.Substring(srcRoot.Length).TrimStart(Path.DirectorySeparatorChar);
                    if (rel.EndsWith(".tmp", StringComparison.OrdinalIgnoreCase) || rel.Contains(".tmp.")) continue;
                    string dstFile = Path.Combine(dstRoot, rel);
                    string dstParent = Path.GetDirectoryName(dstFile);
                    if (!string.IsNullOrEmpty(dstParent)) Directory.CreateDirectory(dstParent);

                    string srcHash = HashFile(srcFile);
                    if (!File.Exists(dstFile) || !string.Equals(HashFile(dstFile), srcHash, StringComparison.OrdinalIgnoreCase)) {
                        byte[] bytes = File.ReadAllBytes(srcFile);
                        AtomicFile.WriteAllBytes(dstFile, bytes, applyUserOnlyAcl: true);
                        copied++;
                    }
                    copiedManifest[rel] = srcHash;
                }

                // Phase 2: Independently verify every copied file in dstRoot matches source SHA-256
                int verified = 0;
                foreach (var kv in copiedManifest) {
                    string dstFile = Path.Combine(dstRoot, kv.Key);
                    if (!File.Exists(dstFile)) {
                        return (false, copied, verified, "verify_missing", "Missing migrated file: " + kv.Key);
                    }
                    string dstHash = HashFile(dstFile);
                    if (!string.Equals(dstHash, kv.Value, StringComparison.OrdinalIgnoreCase)) {
                        return (false, copied, verified, "verify_hash_mismatch", "Hash mismatch after copy for: " + kv.Key);
                    }
                    verified++;
                }

                // Phase 3: Write atomic verified switch marker (roamingDir preserved as fallback)
                var marker = new JObject {
                    ["schemaVersion"] = 1,
                    ["migratedAt"] = DateTime.UtcNow.ToString("o"),
                    ["sourceDir"] = srcRoot,
                    ["targetDir"] = dstRoot,
                    ["filesVerified"] = verified
                };
                AtomicFile.WriteAllText(markerPath, marker.ToString(Formatting.Indented), applyUserOnlyAcl: true);
                return (true, copied, verified, "migrated_and_verified", "");
            } catch (Exception ex) {
                return (false, 0, 0, "migration_error", ex.Message);
            }
        }
    }
}
