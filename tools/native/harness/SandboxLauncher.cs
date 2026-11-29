using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

namespace Sanctum.Harness {
    public sealed class SandboxRunResult {
        public int ExitCode { get; set; }
        public bool TimedOut { get; set; }
        public string Stdout { get; set; } = "";
        public string Stderr { get; set; } = "";
        public string SandboxKind { get; set; } = "appcontainer";
    }

    /// <summary>
    /// S4: Capability-less Windows AppContainer + Job Object process launcher (unelevated).
    /// Grants zero network capabilities and explicit workspace-only ACLs, with a clean
    /// environment block, explicit handle inheritance list, and Job Object UI/memory/process limits.
    /// Never silently falls back to unsandboxed execution.
    /// </summary>
    public static class SandboxLauncher {
        private const string ProfileName = "Sanctum.Agent.Sandbox.v1";
        private const string DisplayName = "Sanctum Agent Sandbox";
        private const string Description = "Zero-capability AppContainer sandbox for Sanctum agent tools";

        private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
        private const uint DETACHED_PROCESS = 0x00000008;
        private const uint CREATE_SUSPENDED = 0x00000004;
        private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
        private const uint STARTF_USESTDHANDLES = 0x00000100;
        private const uint HANDLE_FLAG_INHERIT = 0x00000001;

        private static readonly IntPtr PROC_THREAD_ATTRIBUTE_HANDLE_LIST = new IntPtr(0x00020002);
        private static readonly IntPtr PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = new IntPtr(0x00020009);

        [StructLayout(LayoutKind.Sequential)]
        private struct SECURITY_ATTRIBUTES {
            public int nLength;
            public IntPtr lpSecurityDescriptor;
            [MarshalAs(UnmanagedType.Bool)]
            public bool bInheritHandle;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct SECURITY_CAPABILITIES {
            public IntPtr AppContainerSid;
            public IntPtr Capabilities;
            public uint CapabilityCount;
            public uint Reserved;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFO {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX;
            public int dwY;
            public int dwXSize;
            public int dwYSize;
            public int dwXCountChars;
            public int dwYCountChars;
            public int dwFillAttribute;
            public uint dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFOEX {
            public STARTUPINFO StartupInfo;
            public IntPtr lpAttributeList;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_INFORMATION {
            public IntPtr hProcess;
            public IntPtr hThread;
            public uint dwProcessId;
            public uint dwThreadId;
        }

        [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
        private static extern int CreateAppContainerProfile(
            string pszAppContainerName,
            string pszDisplayName,
            string pszDescription,
            IntPtr pCapabilities,
            uint dwCapabilityCount,
            out IntPtr ppSidAppContainerSid);

        [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
        private static extern int DeriveAppContainerSidFromAppContainerName(
            string pszAppContainerName,
            out IntPtr ppsidAppContainerSid);

        [DllImport("advapi32.dll")]
        private static extern IntPtr FreeSid(IntPtr pSid);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool InitializeProcThreadAttributeList(
            IntPtr lpAttributeList,
            int dwAttributeCount,
            int dwFlags,
            ref IntPtr lpSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool UpdateProcThreadAttribute(
            IntPtr lpAttributeList,
            uint dwFlags,
            IntPtr Attribute,
            IntPtr lpValue,
            IntPtr cbSize,
            IntPtr lpPreviousValue,
            IntPtr lpReturnSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CreatePipe(
            out SafeFileHandle hReadPipe,
            out SafeFileHandle hWritePipe,
            ref SECURITY_ATTRIBUTES lpPipeAttributes,
            uint nSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetHandleInformation(SafeFileHandle hObject, uint dwMask, uint dwFlags);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool CreateProcessW(
            string lpApplicationName,
            StringBuilder lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFOEX lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint ResumeThread(IntPtr hThread);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        private static readonly object ProfileLock = new object();

        private static IntPtr EnsureAppContainerSid() {
            lock (ProfileLock) {
                IntPtr sid = IntPtr.Zero;
                int hr = CreateAppContainerProfile(ProfileName, DisplayName, Description, IntPtr.Zero, 0, out sid);
                if (hr == 0 && sid != IntPtr.Zero) {
                    return sid;
                }
                // HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS) = 0x800700B7
                if (unchecked((uint)hr) == 0x800700B7) {
                    int hr2 = DeriveAppContainerSidFromAppContainerName(ProfileName, out sid);
                    if (hr2 == 0 && sid != IntPtr.Zero) return sid;
                    throw new Win32Exception(hr2, "DeriveAppContainerSidFromAppContainerName failed.");
                }
                throw new Win32Exception(hr, "CreateAppContainerProfile failed.");
            }
        }

        private static void GrantDirectoryAccess(string dirPath, SecurityIdentifier sid, FileSystemRights rights) {
            if (string.IsNullOrWhiteSpace(dirPath) || !Directory.Exists(dirPath)) return;
            try {
                var di = new DirectoryInfo(dirPath);
                var acl = di.GetAccessControl();
                var rule = new FileSystemAccessRule(
                    sid,
                    rights,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                    PropagationFlags.None,
                    AccessControlType.Allow);
                acl.AddAccessRule(rule);
                di.SetAccessControl(acl);
            } catch {
                // Best-effort ACL grant on user-owned directory
            }
        }

        private static IntPtr BuildCleanEnvironmentBlock(string workspaceDir, bool offlineMode) {
            string sandboxTemp = Path.Combine(workspaceDir, ".sanctum-tmp");
            try { Directory.CreateDirectory(sandboxTemp); } catch { sandboxTemp = workspaceDir; }

            var env = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (string key in new[] {
                "SystemRoot", "SystemDrive", "WINDIR", "COMSPEC", "PATHEXT",
                "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "PATH",
                "USERPROFILE", "LOCALAPPDATA", "APPDATA", "PROGRAMDATA"
            }) {
                string val = Environment.GetEnvironmentVariable(key);
                if (!string.IsNullOrEmpty(val)) env[key] = val;
            }
            env["TEMP"] = sandboxTemp;
            env["TMP"] = sandboxTemp;
            env["OLLAMA_NO_CLOUD"] = "1";
            env["HF_HUB_DISABLE_TELEMETRY"] = "1";
            env["DO_NOT_TRACK"] = "1";
            env["PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK"] = "True";
            if (offlineMode) {
                env["HF_HUB_OFFLINE"] = "1";
                env["TRANSFORMERS_OFFLINE"] = "1";
            }

            var sb = new StringBuilder();
            foreach (var kv in env) {
                sb.Append(kv.Key).Append('=').Append(kv.Value).Append('\0');
            }
            sb.Append('\0');
            byte[] envBytes = Encoding.Unicode.GetBytes(sb.ToString());
            IntPtr ptr = Marshal.AllocHGlobal(envBytes.Length);
            Marshal.Copy(envBytes, 0, ptr, envBytes.Length);
            return ptr;
        }

        private static string ReadPipeToLimit(SafeFileHandle readHandle, int maxChars, out bool truncated) {
            truncated = false;
            var sb = new StringBuilder();
            using (var fs = new FileStream(readHandle, FileAccess.Read, 4096, false))
            using (var sr = new StreamReader(fs, Encoding.UTF8)) {
                char[] buf = new char[2048];
                int n;
                while ((n = sr.Read(buf, 0, buf.Length)) > 0) {
                    if (sb.Length < maxChars) {
                        int take = Math.Min(n, maxChars - sb.Length);
                        sb.Append(buf, 0, take);
                        if (take < n) truncated = true;
                    } else {
                        truncated = true;
                    }
                }
            }
            return sb.ToString();
        }

        public static SandboxRunResult RunPowerShellCommand(
            string workspaceDir,
            string workingDir,
            string command,
            int timeoutMs,
            CancellationToken ct,
            long jobMemoryLimitBytes = 1024L * 1024 * 1024,
            uint activeProcessLimit = 16,
            int maxOutChars = 65536,
            int maxErrChars = 32768) {
            string psExe = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell", "v1.0", "powershell.exe");
            string encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(command ?? ""));
            return RunExecutable(
                workspaceDir,
                workingDir,
                psExe,
                $"-NoProfile -NonInteractive -EncodedCommand {encoded}",
                timeoutMs,
                ct,
                jobMemoryLimitBytes,
                activeProcessLimit,
                maxOutChars,
                maxErrChars);
        }

        public static SandboxRunResult RunExecutable(
            string workspaceDir,
            string workingDir,
            string exePath,
            string arguments,
            int timeoutMs,
            CancellationToken ct,
            long jobMemoryLimitBytes = 1024L * 1024 * 1024,
            uint activeProcessLimit = 16,
            int maxOutChars = 65536,
            int maxErrChars = 32768) {
            if (string.IsNullOrWhiteSpace(workspaceDir) || !Directory.Exists(workspaceDir)) {
                throw new DirectoryNotFoundException("Sandbox workspace directory not found: " + workspaceDir);
            }
            if (string.IsNullOrWhiteSpace(exePath) || !File.Exists(exePath)) {
                throw new FileNotFoundException("Sandbox target executable not found: " + exePath);
            }
            string cwd = string.IsNullOrWhiteSpace(workingDir) ? workspaceDir : workingDir;
            var cmdLine = new StringBuilder($"\"{exePath}\" {arguments ?? ""}");

            IntPtr sidPtr = EnsureAppContainerSid();
            IntPtr attrList = IntPtr.Zero;
            IntPtr secCapPtr = IntPtr.Zero;
            IntPtr handleListPtr = IntPtr.Zero;
            IntPtr envBlock = IntPtr.Zero;
            SafeFileHandle inRead = null, inWrite = null, outRead = null, outWrite = null, errRead = null, errWrite = null;
            var pi = new PROCESS_INFORMATION();

            try {
                var sidObj = new SecurityIdentifier(sidPtr);
                GrantDirectoryAccess(workspaceDir, sidObj, FileSystemRights.Modify | FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize);

                var sa = new SECURITY_ATTRIBUTES {
                    nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)),
                    bInheritHandle = true
                };
                if (!CreatePipe(out inRead, out inWrite, ref sa, 0) ||
                    !CreatePipe(out outRead, out outWrite, ref sa, 0) ||
                    !CreatePipe(out errRead, out errWrite, ref sa, 0)) {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "CreatePipe failed.");
                }
                SetHandleInformation(inWrite, HANDLE_FLAG_INHERIT, 0);
                SetHandleInformation(outRead, HANDLE_FLAG_INHERIT, 0);
                SetHandleInformation(errRead, HANDLE_FLAG_INHERIT, 0);

                IntPtr attrSize = IntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref attrSize);
                attrList = Marshal.AllocHGlobal(attrSize);
                if (!InitializeProcThreadAttributeList(attrList, 2, 0, ref attrSize)) {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "InitializeProcThreadAttributeList failed.");
                }

                // 1. Capability-less AppContainer security capabilities (zero network, deny-by-default files)
                var secCap = new SECURITY_CAPABILITIES {
                    AppContainerSid = sidPtr,
                    Capabilities = IntPtr.Zero,
                    CapabilityCount = 0,
                    Reserved = 0
                };
                secCapPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)));
                Marshal.StructureToPtr(secCap, secCapPtr, false);
                if (!UpdateProcThreadAttribute(attrList, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, secCapPtr, new IntPtr(Marshal.SizeOf(typeof(SECURITY_CAPABILITIES))), IntPtr.Zero, IntPtr.Zero)) {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "UpdateProcThreadAttribute(SECURITY_CAPABILITIES) failed.");
                }

                // 2. Explicit handle inheritance list (stdin read + stdout/stderr write pipes only)
                IntPtr[] inheritedHandles = new[] { inRead.DangerousGetHandle(), outWrite.DangerousGetHandle(), errWrite.DangerousGetHandle() };
                handleListPtr = Marshal.AllocHGlobal(IntPtr.Size * inheritedHandles.Length);
                Marshal.Copy(inheritedHandles, 0, handleListPtr, inheritedHandles.Length);
                if (!UpdateProcThreadAttribute(attrList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handleListPtr, new IntPtr(IntPtr.Size * inheritedHandles.Length), IntPtr.Zero, IntPtr.Zero)) {
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "UpdateProcThreadAttribute(HANDLE_LIST) failed.");
                }

                envBlock = BuildCleanEnvironmentBlock(workspaceDir, EgressHttpFactory.IsOfflineMode);

                var si = new STARTUPINFOEX();
                si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
                si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
                si.StartupInfo.hStdInput = inRead.DangerousGetHandle();
                si.StartupInfo.hStdOutput = outWrite.DangerousGetHandle();
                si.StartupInfo.hStdError = errWrite.DangerousGetHandle();
                si.lpAttributeList = attrList;

                uint flags = EXTENDED_STARTUPINFO_PRESENT | DETACHED_PROCESS | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT;
                if (!CreateProcessW(exePath, cmdLine, IntPtr.Zero, IntPtr.Zero, true, flags, envBlock, cwd, ref si, out pi)) {
                    int w32 = Marshal.GetLastWin32Error();
                    throw new Win32Exception(w32, $"AppContainer CreateProcessW failed (Win32={w32}).");
                }

                // Close parent-side child ends so child EOF terminates readers cleanly
                inRead.Dispose(); inRead = null;
                inWrite.Dispose(); inWrite = null;
                outWrite.Dispose(); outWrite = null;
                errWrite.Dispose(); errWrite = null;

                // AppContainer kernel token already enforces strict UIPI; disable JOB_OBJECT_UILIMIT_DESKTOP so user32.dll DllMain succeeds
                using (var job = new ProcessJobObject(jobMemoryLimitBytes: jobMemoryLimitBytes, activeProcessLimit: activeProcessLimit, restrictUi: false)) {
                    job.AssignHandle(pi.hProcess);
                    ResumeThread(pi.hThread);

                    string stdoutStr = "";
                    string stderrStr = "";
                    bool outTrunc = false;
                    bool errTrunc = false;

                    var outThread = new Thread(() => { stdoutStr = ReadPipeToLimit(outRead, maxOutChars, out outTrunc); }) { IsBackground = true };
                    var errThread = new Thread(() => { stderrStr = ReadPipeToLimit(errRead, maxErrChars, out errTrunc); }) { IsBackground = true };
                    outThread.Start();
                    errThread.Start();

                    bool timedOut = false;
                    using (ct.Register(() => { try { TerminateProcess(pi.hProcess, 137); } catch { } })) {
                        uint wait = WaitForSingleObject(pi.hProcess, (uint)Math.Max(1000, timeoutMs));
                        if (wait != 0) {
                            timedOut = true;
                            try { TerminateProcess(pi.hProcess, 137); } catch { }
                        }
                    }

                    outThread.Join(3000);
                    errThread.Join(3000);
                    ct.ThrowIfCancellationRequested();

                    uint exitCode = 0;
                    GetExitCodeProcess(pi.hProcess, out exitCode);
                    if (outTrunc) stdoutStr += "\n[stdout truncated]";
                    if (errTrunc) stderrStr += "\n[stderr truncated]";

                    return new SandboxRunResult {
                        ExitCode = timedOut ? -1 : unchecked((int)exitCode),
                        TimedOut = timedOut,
                        Stdout = stdoutStr,
                        Stderr = stderrStr,
                        SandboxKind = "appcontainer"
                    };
                }
            } finally {
                if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
                if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
                try { inRead?.Dispose(); } catch { }
                try { inWrite?.Dispose(); } catch { }
                try { outWrite?.Dispose(); } catch { }
                try { errWrite?.Dispose(); } catch { }
                try { outRead?.Dispose(); } catch { }
                try { errRead?.Dispose(); } catch { }
                if (envBlock != IntPtr.Zero) Marshal.FreeHGlobal(envBlock);
                if (handleListPtr != IntPtr.Zero) Marshal.FreeHGlobal(handleListPtr);
                if (secCapPtr != IntPtr.Zero) Marshal.FreeHGlobal(secCapPtr);
                if (attrList != IntPtr.Zero) {
                    DeleteProcThreadAttributeList(attrList);
                    Marshal.FreeHGlobal(attrList);
                }
                if (sidPtr != IntPtr.Zero) FreeSid(sidPtr);
            }
        }
    }
}
