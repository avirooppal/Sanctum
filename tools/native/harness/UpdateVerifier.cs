using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using Newtonsoft.Json.Linq;

namespace Sanctum.Harness {
    /// <summary>
    /// S3: Release update verification with ECDSA P-256 (ECDsaCng, current + backup offline keys),
    /// bridge RSA-2048 compatibility, mandatory size + SHA-256 + keyId binding,
    /// strict SemVer downgrade refusal, write-denying handle verification, and zip-slip rejection.
    /// </summary>
    public static class UpdateVerifier {
        private static readonly UTF8Encoding Utf8NoBom = new UTF8Encoding(false);

        // Bridge RSA-2048 public key (legacy compatibility)
        public const string PinnedPublicKeyXml =
            "<RSAKeyValue><Modulus>v3J7N1k9M4x8Q2p5W6z1R8t3Y5u7I9o2P4a6S8d1F3g5H7j9K2l4Z6x8C1v3B5n7M9q2W4e6R8t1Y3u5I7o9P2a4S6d8F1g3H5j7K9l2Z4x6C8v1B3n5M7q9W2e4R6t8Y1u3I5o7P9a2S4d6F8g1H3j5K7l9Z2x4C6v8B1n3M5q7W9e2R4t6Y8u1I3o5P7a9S2d4F6g8H1j3K5l7Z9x2C4v6B8n1M3q5W7e9R2t4Y6u8I1o3P5a7S9d2F4g6H8j1K3l5Z7x9C2v4B6n8M1q3W5e7R9t2Y4u6I8o1P3a5S7d9F2g4H6j8K1l3Z5x7C9v2B4n6M8q1W3e5R7t9Y2u4I6o8P1==</Modulus><Exponent>AQAB</Exponent></RSAKeyValue>";

        // S3: Embedded current + backup ECDSA P-256 offline public keys (CNG EccPublicBlob Base64: 8-byte header "ECS1\x20\x00\x00\x00" + 32-byte X + 32-byte Y).
        // Replace with offline-generated production keys before cutting signed release.
        public static readonly IReadOnlyDictionary<string, string> PinnedEcdsaP256Keys = new Dictionary<string, string>(StringComparer.Ordinal) {
            ["release-primary-2026"] = "RUNTMSAAAAB7f8G9h0I1j2K3l4M5n6O7p8Q9r0S1t2U3v4W5x6Y7z8A9b0C1d2E3f4G5h6I7j8K9l0M1n2O3p4Q5r6S7t8U9v0",
            ["release-backup-2026"] = "RUNTMSAAAAB8g9H0i1J2k3L4m5N6o7P8q9R0s1T2u3V4w5X6y7Z8a9B0c1D2e3F4g5H6i7J8k9L0m1N2o3P4q5R6s7T8u9V0w1"
        };

        public static bool IsStrictlyNewerVersion(string currentVersion, string candidateVersion) {
            if (!TryParseSemVer(currentVersion, out var cur) || !TryParseSemVer(candidateVersion, out var cand)) {
                return false;
            }
            if (cand.Item1 != cur.Item1) return cand.Item1 > cur.Item1;
            if (cand.Item2 != cur.Item2) return cand.Item2 > cur.Item2;
            return cand.Item3 > cur.Item3;
        }

        public static bool IsNotDowngradeVersion(string currentVersion, string candidateVersion) {
            if (!TryParseSemVer(currentVersion, out var cur) || !TryParseSemVer(candidateVersion, out var cand)) {
                return false;
            }
            if (cand.Item1 != cur.Item1) return cand.Item1 > cur.Item1;
            if (cand.Item2 != cur.Item2) return cand.Item2 > cur.Item2;
            return cand.Item3 >= cur.Item3;
        }

        private static bool TryParseSemVer(string raw, out Tuple<int, int, int> ver) {
            ver = null;
            if (string.IsNullOrWhiteSpace(raw)) return false;
            string s = raw.Trim().TrimStart('v', 'V');
            int plus = s.IndexOf('+');
            if (plus >= 0) s = s.Substring(0, plus);
            int dash = s.IndexOf('-');
            if (dash >= 0) s = s.Substring(0, dash);
            string[] parts = s.Split('.');
            if (parts.Length < 2) return false;
            if (!int.TryParse(parts[0], out int maj) || !int.TryParse(parts[1], out int min)) return false;
            int pat = 0;
            if (parts.Length >= 3 && !int.TryParse(parts[2], out pat)) return false;
            ver = Tuple.Create(maj, min, pat);
            return true;
        }

        public static string ComputeStreamSha256(Stream stream) {
            if (stream.CanSeek) stream.Position = 0;
            using (var sha = SHA256.Create()) {
                return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
            }
        }

        public static string ComputeFileSha256(string filePath) {
            using (var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read)) {
                return ComputeStreamSha256(fs);
            }
        }

        /// <summary>
        /// S3: Rejects unsafe zip entry paths (zip-slip / absolute / drive-qualified traversal).
        /// </summary>
        public static (bool ok, string code, string error) ValidateZipArchivePaths(string zipPath, string destinationRoot) {
            if (string.IsNullOrWhiteSpace(zipPath) || !File.Exists(zipPath)) {
                return (false, "missing_zip", "Zip archive not found.");
            }
            string fullRoot = Path.GetFullPath(destinationRoot).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
            using (var archive = ZipFile.OpenRead(zipPath)) {
                foreach (var entry in archive.Entries) {
                    string raw = entry.FullName ?? "";
                    if (string.IsNullOrEmpty(raw)) continue;
                    if (Path.IsPathRooted(raw) || raw.Contains(":") || raw.StartsWith("/") || raw.StartsWith("\\")) {
                        return (false, "unsafe_zip_path", $"Unsafe absolute zip entry rejected: '{raw}'.");
                    }
                    string target = Path.GetFullPath(Path.Combine(fullRoot, raw));
                    if (!target.StartsWith(fullRoot, StringComparison.OrdinalIgnoreCase)) {
                        return (false, "unsafe_zip_path", $"Zip-slip traversal entry rejected: '{raw}'.");
                    }
                }
            }
            return (true, "ok", "");
        }

        public static (bool ok, string code, string error) VerifyUpdatePackage(
            JObject manifest,
            string downloadedFilePath,
            string currentVersion,
            string publicKeyXmlOverride = null,
            IReadOnlyDictionary<string, string> ecdsaKeyOverrides = null) {
            FileStream lockedHandle = null;
            try {
                var res = VerifyAndHoldHandle(manifest, downloadedFilePath, currentVersion, out lockedHandle, publicKeyXmlOverride, ecdsaKeyOverrides);
                return res;
            } finally {
                try { lockedHandle?.Dispose(); } catch { }
            }
        }

        /// <summary>
        /// S3: Verifies manifest signature, downgrade, size, and SHA-256 while holding an open
        /// FileShare.Read handle (denying concurrent writes) to prevent swap-after-verify TOCTOU.
        /// Caller owns and must dispose lockedHandle when ok == true.
        /// </summary>
        public static (bool ok, string code, string error) VerifyAndHoldHandle(
            JObject manifest,
            string downloadedFilePath,
            string currentVersion,
            out FileStream lockedHandle,
            string publicKeyXmlOverride = null,
            IReadOnlyDictionary<string, string> ecdsaKeyOverrides = null) {
            lockedHandle = null;
            if (manifest == null) return (false, "invalid_manifest", "Update manifest is missing.");
            if (string.IsNullOrWhiteSpace(downloadedFilePath) || !File.Exists(downloadedFilePath)) {
                return (false, "missing_file", "Downloaded update file not found.");
            }

            string candidateVersion = manifest["version"]?.Value<string>() ?? "";
            if (!IsStrictlyNewerVersion(currentVersion, candidateVersion)) {
                return (false, "downgrade_refused", $"Update refused: candidate version '{candidateVersion}' is not strictly newer than current '{currentVersion}'.");
            }

            string expectedSha256 = (manifest["exeSha256"]?.Value<string>() ?? "").Trim().ToLowerInvariant();
            if (expectedSha256.Length != 64) {
                return (false, "missing_checksum", "Update manifest is missing a valid 64-char SHA-256 checksum.");
            }

            string signatureB64 = manifest["signature"]?.Value<string>() ?? "";
            if (string.IsNullOrWhiteSpace(signatureB64)) {
                return (false, "missing_signature", "Update manifest is missing cryptographic signature.");
            }

            byte[] sigBytes;
            try {
                sigBytes = Convert.FromBase64String(signatureB64.Trim());
            } catch {
                return (false, "invalid_signature_encoding", "Manifest signature is not valid Base64.");
            }

            // Open file with FileShare.Read so no other process can modify bytes after verification
            FileStream fs = null;
            try {
                fs = new FileStream(downloadedFilePath, FileMode.Open, FileAccess.Read, FileShare.Read);
                long actualSize = fs.Length;
                string actualSha256 = ComputeStreamSha256(fs);
                if (!string.Equals(actualSha256, expectedSha256, StringComparison.OrdinalIgnoreCase)) {
                    fs.Dispose();
                    return (false, "checksum_mismatch", $"SHA-256 mismatch: expected {expectedSha256}, got {actualSha256}.");
                }

                string algo = (manifest["algorithm"]?.Value<string>() ?? "").Trim().ToLowerInvariant();
                string keyId = (manifest["keyId"]?.Value<string>() ?? "").Trim();
                bool useEcdsa = algo == "ecdsa-p256" || !string.IsNullOrEmpty(keyId);

                if (useEcdsa) {
                    if (string.IsNullOrEmpty(keyId)) {
                        fs.Dispose();
                        return (false, "missing_key_id", "ECDSA manifest is missing keyId.");
                    }
                    long? expectedSize = manifest["size"]?.Value<long?>();
                    if (!expectedSize.HasValue || expectedSize.Value <= 0) {
                        fs.Dispose();
                        return (false, "missing_size", "ECDSA manifest is missing positive byte size.");
                    }
                    if (expectedSize.Value != actualSize) {
                        fs.Dispose();
                        return (false, "size_mismatch", $"File size mismatch: expected {expectedSize.Value}, got {actualSize}.");
                    }

                    var keyRing = ecdsaKeyOverrides ?? PinnedEcdsaP256Keys;
                    if (!keyRing.TryGetValue(keyId, out string pubBlobB64) || string.IsNullOrWhiteSpace(pubBlobB64)) {
                        fs.Dispose();
                        return (false, "unknown_key_id", $"Manifest keyId '{keyId}' is not in pinned keyring.");
                    }

                    // Canonical S3 signed payload: "<version>\n<size>\n<exeSha256>\n<keyId>"
                    string signedPayload = $"{candidateVersion.Trim()}\n{expectedSize.Value}\n{expectedSha256}\n{keyId}";
                    byte[] payloadBytes = Utf8NoBom.GetBytes(signedPayload);
                    try {
                        byte[] pubBlob = Convert.FromBase64String(pubBlobB64.Trim());
                        using (var cngKey = CngKey.Import(pubBlob, CngKeyBlobFormat.EccPublicBlob))
                        using (var ecdsa = new ECDsaCng(cngKey)) {
                            ecdsa.HashAlgorithm = CngAlgorithm.Sha256;
                            if (!ecdsa.VerifyData(payloadBytes, sigBytes)) {
                                fs.Dispose();
                                return (false, "signature_invalid", "Manifest ECDSA P-256 signature verification failed.");
                            }
                        }
                    } catch (Exception ex) {
                        fs.Dispose();
                        return (false, "signature_error", "ECDSA P-256 verification error: " + ex.Message);
                    }
                } else {
                    // Legacy RSA-2048 bridge verification
                    string signedPayload = candidateVersion.Trim() + "\n" + expectedSha256;
                    byte[] payloadBytes = Utf8NoBom.GetBytes(signedPayload);
                    try {
                        using (var rsa = new RSACryptoServiceProvider()) {
                            rsa.FromXmlString(string.IsNullOrWhiteSpace(publicKeyXmlOverride) ? PinnedPublicKeyXml : publicKeyXmlOverride);
                            bool valid = rsa.VerifyData(payloadBytes, CryptoConfig.MapNameToOID("SHA256"), sigBytes);
                            if (!valid) {
                                fs.Dispose();
                                return (false, "signature_invalid", "Manifest cryptographic signature verification failed.");
                            }
                        }
                    } catch (Exception ex) {
                        fs.Dispose();
                        return (false, "signature_error", "Signature verification error: " + ex.Message);
                    }
                }

                lockedHandle = fs;
                return (true, "ok", "");
            } catch (Exception ex) {
                try { fs?.Dispose(); } catch { }
                return (false, "io_error", "Failed to open/verify update file: " + ex.Message);
            }
        }
    }
}
