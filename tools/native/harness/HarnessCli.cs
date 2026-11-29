using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace Sanctum.Harness {
    /// <summary>
    /// Headless daemon & CLI client entrypoint for Sanctum Harness.
    /// Commands: --headless | run "<task>" | sessions | resume <id> | attach <id>
    /// </summary>
    public static class HarnessCli {
        private static readonly UTF8Encoding Utf8NoBom = new UTF8Encoding(false);

        [DllImport("kernel32.dll")]
        private static extern bool AttachConsole(int dwProcessId);

        public static bool TryHandleEntrypoint(string[] args, out int exitCode) {
            exitCode = 0;
            if (args == null || args.Length == 0) return false;

            string cmd = args[0].Trim().ToLowerInvariant();
            if (cmd == "--parse-fixture") {
                try { AttachConsole(-1); } catch { }
                exitCode = RunParseFixture(args.Length > 1 ? args[1] : "");
                return true;
            }
            if (cmd == "--eval-permission-fixture") {
                try { AttachConsole(-1); } catch { }
                exitCode = RunEvalPermissionFixture(args.Length > 1 ? args[1] : "");
                return true;
            }
            if (cmd == "--verify-update") {
                try { AttachConsole(-1); } catch { }
                string manifestPath = args.Length > 1 ? args[1] : "";
                string filePath = args.Length > 2 ? args[2] : "";
                string curVer = args.Length > 3 ? args[3] : "1.0.0";
                string pubKeyPath = GetArg(args, "--pub-key-xml");
                string pubKeyXml = (!string.IsNullOrEmpty(pubKeyPath) && File.Exists(pubKeyPath))
                    ? File.ReadAllText(pubKeyPath, Utf8NoBom)
                    : null;
                string ecdsaKeyringPath = GetArg(args, "--ecdsa-keyring");
                System.Collections.Generic.Dictionary<string, string> ecdsaKeys = null;
                if (!string.IsNullOrEmpty(ecdsaKeyringPath) && File.Exists(ecdsaKeyringPath)) {
                    ecdsaKeys = JsonConvert.DeserializeObject<System.Collections.Generic.Dictionary<string, string>>(File.ReadAllText(ecdsaKeyringPath, Utf8NoBom));
                }
                var manifest = File.Exists(manifestPath) ? JObject.Parse(File.ReadAllText(manifestPath, Utf8NoBom)) : null;
                var (ok, code, err) = UpdateVerifier.VerifyUpdatePackage(manifest, filePath, curVer, pubKeyXml, ecdsaKeys);
                Console.WriteLine(JsonConvert.SerializeObject(new { ok, code, error = err }));
                exitCode = ok ? 0 : 1;
                return true;
            }
            if (cmd == "--rollback-workspace-migration") {
                try { AttachConsole(-1); } catch { }
                string dir = GetArg(args, "--data-dir") ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Sanctum");
                var rb = WorkspaceManager.RollbackMigration(dir);
                Console.WriteLine(JsonConvert.SerializeObject(new { ok = rb.ok, message = rb.message }));
                exitCode = rb.ok ? 0 : 1;
                return true;
            }
            if (cmd == "--verify-audit") {
                try { AttachConsole(-1); } catch { }
                string dir = args.Length > 1 ? args[1] : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Sanctum");
                var audit = new HarnessAuditLog(dir);
                var (ok, count, code, err) = audit.VerifyChain();
                Console.WriteLine(JsonConvert.SerializeObject(new { ok, verifiedCount = count, code, error = err }));
                exitCode = ok ? 0 : 1;
                return true;
            }
            if (cmd == "--migrate-local-data") {
                try { AttachConsole(-1); } catch { }
                string roamingDir = args.Length > 1 ? args[1] : "";
                string localDir = args.Length > 2 ? args[2] : "";
                var (ok, copied, verified, status, error) = LocalDataMigration.MigrateRoamingToLocal(roamingDir, localDir);
                Console.WriteLine(JsonConvert.SerializeObject(new { ok, copied, verified, status, error }));
                exitCode = ok ? 0 : 1;
                return true;
            }
            if (cmd == "--sandbox-exec") {
                try { AttachConsole(-1); } catch { }
                string wsDir = args.Length > 1 ? args[1] : Environment.CurrentDirectory;
                string exeOpt = GetArg(args, "--exe");
                string psCmd = args.Length > 2 ? args[2] : "";
                try {
                    var res = !string.IsNullOrWhiteSpace(exeOpt)
                        ? SandboxLauncher.RunExecutable(wsDir, wsDir, exeOpt, psCmd, 15000, System.Threading.CancellationToken.None)
                        : SandboxLauncher.RunPowerShellCommand(wsDir, wsDir, psCmd, 15000, System.Threading.CancellationToken.None);
                    Console.WriteLine(JsonConvert.SerializeObject(new {
                        ok = true,
                        exitCode = res.ExitCode,
                        timedOut = res.TimedOut,
                        stdout = res.Stdout,
                        stderr = res.Stderr,
                        sandbox = res.SandboxKind
                    }));
                    exitCode = res.ExitCode == 0 ? 0 : 1;
                } catch (Exception ex) {
                    Console.WriteLine(JsonConvert.SerializeObject(new { ok = false, error = ex.Message }));
                    exitCode = 2;
                }
                return true;
            }
            if (cmd == "--bench-crypto") {
                try { AttachConsole(-1); } catch { }
                string payload = new string('A', 100 * 1024);
                var sw1 = Stopwatch.StartNew();
                string dpapi = DataAtRestCrypto.ProtectDpapi(payload);
                string dpapiBack = DataAtRestCrypto.UnprotectDpapi(dpapi);
                sw1.Stop();
                var sw2 = Stopwatch.StartNew();
                string enc = DataAtRestCrypto.EncryptWithPassphrase(payload, "correct-horse-battery-staple");
                string dec = DataAtRestCrypto.DecryptWithPassphrase(enc, "correct-horse-battery-staple");
                sw2.Stop();
                Console.WriteLine(JsonConvert.SerializeObject(new {
                    payloadBytes = payload.Length,
                    dpapiRoundtripMs = Math.Round(sw1.Elapsed.TotalMilliseconds, 2),
                    pbkdf2AesHmacRoundtripMs = Math.Round(sw2.Elapsed.TotalMilliseconds, 2),
                    dpapiOk = dpapiBack == payload,
                    pbkdf2Ok = dec == payload
                }));
                exitCode = (dpapiBack == payload && dec == payload) ? 0 : 1;
                return true;
            }
            if (cmd == "--eval-egress") {
                try { AttachConsole(-1); } catch { }
                string evalDataDir = GetArg(args, "--data-dir") ?? Path.Combine(Path.GetTempPath(), "sanctum-egress-eval");
                EgressHttpFactory.Initialize(evalDataDir);
                string url = args.Length > 1 ? args[1] : "";
                string featStr = args.Length > 2 ? args[2] : "Loopback";
                EgressFeature feat = EgressFeature.Loopback;
                Enum.TryParse(featStr, true, out feat);
                try {
                    EgressHttpFactory.CheckAllowed(url, feat, "eval");
                    Console.WriteLine(JsonConvert.SerializeObject(new { allowed = true, url = EgressHttpFactory.RedactUrl(new Uri(url)), feature = feat.ToString() }));
                    exitCode = 0;
                } catch (Exception ex) {
                    Console.WriteLine(JsonConvert.SerializeObject(new { allowed = false, error = ex.Message, feature = feat.ToString() }));
                    exitCode = 1;
                }
                return true;
            }
            if (cmd == "--eval-redirect") {
                try { AttachConsole(-1); } catch { }
                string evalDataDir = GetArg(args, "--data-dir") ?? Path.Combine(Path.GetTempPath(), "sanctum-redirect-eval");
                EgressHttpFactory.Initialize(evalDataDir);
                string url = args.Length > 1 ? args[1] : "";
                string featStr = args.Length > 2 ? args[2] : "ModelDownload";
                EgressFeature feat = EgressFeature.ModelDownload;
                Enum.TryParse(featStr, true, out feat);
                try {
                    using (var resp = EgressHttpFactory.GetResponseWithCheckedRedirects(url, feat, r => { r.Timeout = 5000; }, "eval-redirect")) {
                        Console.WriteLine(JsonConvert.SerializeObject(new { allowed = true, statusCode = (int)resp.StatusCode, finalUri = resp.ResponseUri?.AbsoluteUri ?? "" }));
                    }
                    exitCode = 0;
                } catch (EgressBlockedException ex) {
                    Console.WriteLine(JsonConvert.SerializeObject(new { allowed = false, blocked = true, host = ex.Host, error = ex.Message, feature = feat.ToString() }));
                    exitCode = 1;
                } catch (Exception ex) {
                    Console.WriteLine(JsonConvert.SerializeObject(new { allowed = false, blocked = false, error = ex.Message, feature = feat.ToString() }));
                    exitCode = 2;
                }
                return true;
            }
            if (cmd != "--harness" && cmd != "run" && cmd != "sessions" && cmd != "resume" && cmd != "attach" && cmd != "workspaces") {
                return false;
            }

            try { AttachConsole(-1); } catch { }

            string dataDir = GetArg(args, "--data-dir")
                ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Sanctum");

            if (cmd == "--harness") {
                exitCode = RunHeadlessDaemon(args, dataDir);
                return true;
            }

            try {
                var runtime = EnsureDaemonRunning(dataDir, args);
                if (cmd == "workspaces") {
                    string sub = args.Length >= 2 ? args[1].Trim().ToLowerInvariant() : "list";
                    if (sub == "list") {
                        var (st, body) = SendPipeCommand(runtime.PipeName, "GET", "/v1/workspaces", new JObject { ["includeArchived"] = HasFlag(args, "--all") });
                        Console.WriteLine(JsonConvert.SerializeObject(body, Formatting.None));
                        exitCode = st >= 200 && st < 300 ? 0 : 1;
                        return true;
                    }
                    if (sub == "create") {
                        var (st, body) = SendPipeCommand(runtime.PipeName, "POST", "/v1/workspaces", new JObject {
                            ["name"] = GetArg(args, "--name") ?? "New Workspace",
                            ["rootPath"] = GetArg(args, "--path"),
                            ["color"] = GetArg(args, "--color") ?? "#6366f1",
                            ["icon"] = GetArg(args, "--icon") ?? "folder",
                            ["copySettingsFromId"] = GetArg(args, "--copy-settings-from")
                        });
                        Console.WriteLine(JsonConvert.SerializeObject(body, Formatting.None));
                        exitCode = st >= 200 && st < 300 ? 0 : 1;
                        return true;
                    }
                    if (sub == "rename") {
                        if (args.Length < 3) { Console.Error.WriteLine("Usage: sanctum workspaces rename <id|name> --name <newName>"); exitCode = 2; return true; }
                        var (rs, rbody) = SendPipeCommand(runtime.PipeName, "POST", "/v1/workspaces/resolve", new JObject { ["selector"] = args[2], ["create"] = false });
                        if (rs < 200 || rs >= 300) { Console.Error.WriteLine(rbody.ToString(Formatting.None)); exitCode = 1; return true; }
                        string wsId = rbody["id"].Value<string>();
                        var (st, body) = SendPipeCommand(runtime.PipeName, "POST", $"/v1/workspaces/{wsId}/rename", new JObject { ["name"] = GetArg(args, "--name") ?? "" });
                        Console.WriteLine(JsonConvert.SerializeObject(body, Formatting.None));
                        exitCode = st >= 200 && st < 300 ? 0 : 1;
                        return true;
                    }
                    if (sub == "remove") {
                        if (args.Length < 3) { Console.Error.WriteLine("Usage: sanctum workspaces remove <id|name> --confirm <exactName>"); exitCode = 2; return true; }
                        var (rs, rbody) = SendPipeCommand(runtime.PipeName, "POST", "/v1/workspaces/resolve", new JObject { ["selector"] = args[2], ["create"] = false });
                        if (rs < 200 || rs >= 300) { Console.Error.WriteLine(rbody.ToString(Formatting.None)); exitCode = 1; return true; }
                        string wsId = rbody["id"].Value<string>();
                        var (st, body) = SendPipeCommand(runtime.PipeName, "POST", $"/v1/workspaces/{wsId}/delete", new JObject { ["confirmName"] = GetArg(args, "--confirm") ?? "" });
                        Console.WriteLine(JsonConvert.SerializeObject(body, Formatting.None));
                        exitCode = st >= 200 && st < 300 ? 0 : 1;
                        return true;
                    }
                    if (sub == "export") {
                        if (args.Length < 3) { Console.Error.WriteLine("Usage: sanctum workspaces export <id|name> [--out <file>]"); exitCode = 2; return true; }
                        var (rs, rbody) = SendPipeCommand(runtime.PipeName, "POST", "/v1/workspaces/resolve", new JObject { ["selector"] = args[2], ["create"] = false });
                        if (rs < 200 || rs >= 300) { Console.Error.WriteLine(rbody.ToString(Formatting.None)); exitCode = 1; return true; }
                        string wsId = rbody["id"].Value<string>();
                        var (st, body) = SendPipeCommand(runtime.PipeName, "GET", $"/v1/workspaces/{wsId}/export", new JObject());
                        string outFile = GetArg(args, "--out");
                        if (st >= 200 && st < 300 && !string.IsNullOrWhiteSpace(outFile)) {
                            File.WriteAllText(outFile, body.ToString(Formatting.Indented), Utf8NoBom);
                            Console.WriteLine(JsonConvert.SerializeObject(new { ok = true, outFile, workspaceId = wsId }, Formatting.None));
                        } else {
                            Console.WriteLine(JsonConvert.SerializeObject(body, Formatting.None));
                        }
                        exitCode = st >= 200 && st < 300 ? 0 : 1;
                        return true;
                    }
                    if (sub == "import") {
                        string inFile = GetArg(args, "--in");
                        if (string.IsNullOrWhiteSpace(inFile) || !File.Exists(inFile)) { Console.Error.WriteLine("Usage: sanctum workspaces import --in <file>"); exitCode = 2; return true; }
                        var bundle = JObject.Parse(File.ReadAllText(inFile, Utf8NoBom));
                        var reqBody = new JObject { ["bundle"] = bundle };
                        string ovName = GetArg(args, "--name");
                        string ovPath = GetArg(args, "--path");
                        if (!string.IsNullOrWhiteSpace(ovName)) reqBody["name"] = ovName;
                        if (!string.IsNullOrWhiteSpace(ovPath)) reqBody["rootPath"] = ovPath;
                        var (st, body) = SendPipeCommand(runtime.PipeName, "POST", "/v1/workspaces/import", reqBody);
                        Console.WriteLine(JsonConvert.SerializeObject(body, Formatting.None));
                        exitCode = st >= 200 && st < 300 ? 0 : 1;
                        return true;
                    }
                    Console.Error.WriteLine("Unknown workspaces subcommand: " + sub);
                    exitCode = 2;
                    return true;
                }
                if (cmd == "sessions") {
                    var (st, body) = SendPipeCommand(runtime.PipeName, "GET", "/v1/sessions", new JObject());
                    Console.WriteLine(JsonConvert.SerializeObject(body, Formatting.None));
                    exitCode = st >= 200 && st < 300 ? 0 : 1;
                    return true;
                }
                if (cmd == "resume") {
                    if (args.Length < 2) { Console.Error.WriteLine("Usage: sanctum resume <sessionId>"); exitCode = 2; return true; }
                    var (st, body) = SendPipeCommand(runtime.PipeName, "GET", "/v1/sessions/" + args[1], new JObject());
                    Console.WriteLine(JsonConvert.SerializeObject(body, Formatting.None));
                    exitCode = st >= 200 && st < 300 ? 0 : 1;
                    return true;
                }
                if (cmd == "attach") {
                    if (args.Length < 2) { Console.Error.WriteLine("Usage: sanctum attach <sessionId>"); exitCode = 2; return true; }
                    long afterSeq = 0;
                    long.TryParse(GetArg(args, "--after") ?? "0", out afterSeq);
                    exitCode = StreamSseUntilFinished(runtime, args[1], afterSeq, HasFlag(args, "--json"));
                    return true;
                }
                if (cmd == "run") {
                    if (args.Length < 2) { Console.Error.WriteLine("Usage: sanctum run \"<task>\""); exitCode = 2; return true; }
                    string task = args[1];
                    string mode = GetArg(args, "--mode") ?? "build";
                    string autonomy = GetArg(args, "--autonomy") ?? "auto_reads";
                    string workspaceArg = GetArg(args, "--workspace");
                    string resolvedWsId = null;
                    string resolvedWsPath = Environment.CurrentDirectory;
                    if (!string.IsNullOrWhiteSpace(workspaceArg)) {
                        var (wsSt, wsBody) = SendPipeCommand(runtime.PipeName, "POST", "/v1/workspaces/resolve", new JObject {
                            ["selector"] = workspaceArg,
                            ["create"] = HasFlag(args, "--create")
                        });
                        if (wsSt < 200 || wsSt >= 300) {
                            Console.Error.WriteLine(wsBody.ToString(Formatting.None));
                            exitCode = 1;
                            return true;
                        }
                        resolvedWsId = wsBody["id"]?.Value<string>();
                        resolvedWsPath = wsBody["rootPath"]?.Value<string>() ?? "";
                    }
                    string model = GetArg(args, "--model") ?? "mock";
                    string provArg = GetArg(args, "--provider");
                    if (!string.IsNullOrWhiteSpace(provArg)) {
                        string pNorm = provArg.Trim().ToLowerInvariant();
                        if (pNorm != "ollama" && pNorm != "mock" && pNorm != "openai-local") {
                            Console.Error.WriteLine(JsonConvert.SerializeObject(new {
                                error = $"Unsupported provider '{provArg}'. Sanctum is local-only; allowed providers: ollama, openai-local, mock."
                            }));
                            exitCode = 2;
                            return true;
                        }
                    }
                    bool jsonOut = HasFlag(args, "--json");

                    var (st1, created) = SendPipeCommand(runtime.PipeName, "POST", "/v1/sessions", new JObject {
                        ["title"] = task.Length > 48 ? task.Substring(0, 48) : task,
                        ["workspaceId"] = resolvedWsId ?? "",
                        ["workspace"] = resolvedWsPath,
                        ["mode"] = mode,
                        ["autonomy"] = autonomy,
                        ["model"] = model
                    });
                    if (st1 < 200 || st1 >= 300) {
                        Console.Error.WriteLine(created.ToString(Formatting.None));
                        exitCode = 1;
                        return true;
                    }
                    string sessionId = created["sessionId"].Value<string>();
                    var (st2, runResp) = SendPipeCommand(runtime.PipeName, "POST", $"/v1/sessions/{sessionId}/messages", new JObject {
                        ["content"] = task,
                        ["idempotencyKey"] = "cli-" + Guid.NewGuid().ToString("N")
                    });
                    if (st2 < 200 || st2 >= 300) {
                        Console.Error.WriteLine(runResp.ToString(Formatting.None));
                        exitCode = 1;
                        return true;
                    }
                    exitCode = StreamSseUntilFinished(runtime, sessionId, 0, jsonOut);
                    return true;
                }
            } catch (Exception ex) {
                Console.Error.WriteLine(JsonConvert.SerializeObject(new { error = ex.Message }));
                exitCode = 1;
                return true;
            }
            return false;
        }

        private static int RunHeadlessDaemon(string[] args, string dataDir) {
            int port = 0;
            int.TryParse(GetArg(args, "--port") ?? "0", out port);
            string pipeName = GetArg(args, "--pipe");
            string mockScript = GetArg(args, "--mock-script");
            int idleSec = 0;
            int.TryParse(GetArg(args, "--idle-timeout-sec") ?? "0", out idleSec);

            string mutexName = "Local\\SanctumHarness-" + CanonicalJson.Sha256Hex(dataDir).Substring(0, 12);
            bool createdNew;
            using (var mutex = new Mutex(true, mutexName, out createdNew)) {
                if (!createdNew) {
                    Console.Error.WriteLine("Harness daemon already running for data dir: " + dataDir);
                    return 0;
                }

                var store = new SessionLogStore(dataDir);
                string providerName = (GetArg(args, "--provider") ?? "mock").ToLowerInvariant();
                string ollamaEndpoint = GetArg(args, "--ollama-endpoint") ?? "http://127.0.0.1:11434";
                string localBaseUrl = GetArg(args, "--base-url") ?? "http://127.0.0.1:1234/v1";
                IModelProvider provider;
                if (providerName == "ollama") {
                    provider = new OllamaModelProvider(ollamaEndpoint);
                } else if (providerName == "openai-local") {
                    provider = new LocalOpenAiCompatibleProvider(localBaseUrl);
                } else if (providerName == "mock") {
                    provider = new MockModelProvider(mockScript);
                } else {
                    Console.Error.WriteLine(JsonConvert.SerializeObject(new {
                        error = $"Unsupported provider '{providerName}'. Sanctum is local-only; allowed providers: ollama, openai-local, mock."
                    }));
                    return 2;
                }
                var engine = new HarnessEngine(store, provider, dataDir);
                using (var server = new HarnessServer(dataDir, engine, port, pipeName, allowParentPipeClient: true)) {
                    server.Start();
                    Console.WriteLine(JsonConvert.SerializeObject(new {
                        status = "ready",
                        pid = Process.GetCurrentProcess().Id,
                        httpPort = server.HttpPort,
                        pipeName = server.PipeName,
                        token = server.Token,
                        runtimeFile = server.RuntimeFilePath
                    }, Formatting.None));
                    Console.Out.Flush();

                    var stopEvent = new ManualResetEventSlim(false);
                    Console.CancelKeyPress += (s, e) => { e.Cancel = true; stopEvent.Set(); };

                    DateTime idleSince = DateTime.UtcNow;
                    while (!stopEvent.IsSet) {
                        stopEvent.Wait(500);
                        if (idleSec > 0) {
                            if (engine.ActiveRunCount > 0) idleSince = DateTime.UtcNow;
                            else if ((DateTime.UtcNow - idleSince).TotalSeconds >= idleSec) break;
                        }
                    }
                }
                return 0;
            }
        }

        private static RuntimeInfo EnsureDaemonRunning(string dataDir, string[] originalArgs) {
            string runtimePath = Path.Combine(dataDir, "runtime.json");
            if (File.Exists(runtimePath)) {
                try {
                    var info = JsonConvert.DeserializeObject<RuntimeInfo>(File.ReadAllText(runtimePath, Utf8NoBom));
                    if (info != null && IsProcessAlive(info.Pid)) {
                        var (st, _) = SendPipeCommand(info.PipeName, "GET", "/v1/hello", new JObject(), 1500);
                        if (st == 200) return info;
                    }
                } catch { }
                // Stale runtime.json cleanup
                try { File.Delete(runtimePath); } catch { }
            }

            string exe = Process.GetCurrentProcess().MainModule.FileName;
            string extra = $"--harness --data-dir \"{dataDir}\" --idle-timeout-sec 60";
            string mockScript = GetArg(originalArgs, "--mock-script");
            if (!string.IsNullOrEmpty(mockScript)) extra += $" --mock-script \"{mockScript}\"";

            Process.Start(new ProcessStartInfo {
                FileName = exe,
                Arguments = extra,
                UseShellExecute = false,
                CreateNoWindow = true
            });

            DateTime deadline = DateTime.UtcNow.AddSeconds(8);
            while (DateTime.UtcNow < deadline) {
                Thread.Sleep(80);
                if (!File.Exists(runtimePath)) continue;
                try {
                    var info = JsonConvert.DeserializeObject<RuntimeInfo>(File.ReadAllText(runtimePath, Utf8NoBom));
                    if (info != null && IsProcessAlive(info.Pid)) {
                        var (st, _) = SendPipeCommand(info.PipeName, "GET", "/v1/hello", new JObject(), 1500);
                        if (st == 200) return info;
                    }
                } catch { }
            }
            throw new Exception("Timed out waiting for headless Sanctum Harness daemon to start.");
        }

        private static bool IsProcessAlive(int pid) {
            if (pid <= 0) return false;
            try {
                var p = Process.GetProcessById(pid);
                return !p.HasExited;
            } catch {
                return false;
            }
        }

        public static (int status, JObject body) SendPipeCommand(string pipeName, string method, string path, JObject body, int timeoutMs = 5000) {
            Exception lastErr = null;
            int perAttempt = Math.Max(800, timeoutMs / 3);
            for (int attempt = 0; attempt < 4; attempt++) {
                try {
                    using (var client = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut)) {
                        client.Connect(perAttempt);
                        using (var writer = new StreamWriter(client, Utf8NoBom, 4096, true) { AutoFlush = true })
                        using (var reader = new StreamReader(client, Utf8NoBom, false, 4096, true)) {
                            writer.WriteLine(JsonConvert.SerializeObject(new { method, path, body }, Formatting.None));
                            string line = reader.ReadLine();
                            if (string.IsNullOrEmpty(line)) throw new IOException("Empty pipe response.");
                            var parsed = JObject.Parse(line);
                            return (parsed["status"]?.Value<int>() ?? 500, parsed["body"] as JObject ?? new JObject());
                        }
                    }
                } catch (Exception ex) when (ex is IOException || ex is TimeoutException) {
                    lastErr = ex;
                    Thread.Sleep(50 * (attempt + 1));
                }
            }
            throw lastErr ?? new IOException("Pipe communication failed.");
        }

        private static int StreamSseUntilFinished(RuntimeInfo runtime, string sessionId, long afterSeq, bool jsonOut) {
            HttpWebResponse resp = null;
            Exception lastErr = null;
            string url = $"http://127.0.0.1:{runtime.HttpPort}/v1/sessions/{sessionId}/events?after={afterSeq}";
            for (int attempt = 0; attempt < 3; attempt++) {
                try {
                    var req = EgressHttpFactory.CreateRequest(url, EgressFeature.Loopback);
                    req.Proxy = null;
                    req.Method = "GET";
                    req.Headers["Authorization"] = "Bearer " + runtime.Token;
                    req.Timeout = 30000;
                    req.ReadWriteTimeout = 30000;
                    resp = (HttpWebResponse)req.GetResponse();
                    break;
                } catch (WebException ex) {
                    lastErr = new IOException($"SSE connect failed ({url}): {ex.Message} | inner={ex.InnerException?.Message}", ex);
                    Thread.Sleep(100 * (attempt + 1));
                }
            }
            if (resp == null) throw lastErr ?? new IOException("Could not connect to SSE stream.");

            using (resp)
            using (var sr = new StreamReader(resp.GetResponseStream(), Utf8NoBom)) {
                string line;
                while ((line = sr.ReadLine()) != null) {
                    if (!line.StartsWith("data:")) continue;
                    string json = line.Substring(5).Trim();
                    if (string.IsNullOrEmpty(json)) continue;
                    var evt = JObject.Parse(json);
                    string type = evt["type"]?.Value<string>() ?? "";

                    if (jsonOut) {
                        Console.WriteLine(json);
                    } else if (type == "message_delta") {
                        Console.Write(evt["payload"]?["delta"]?.Value<string>() ?? "");
                    } else if (type == "run_finished") {
                        Console.WriteLine();
                    }

                    if (type == "run_finished") {
                        string stopReason = evt["payload"]?["stopReason"]?.Value<string>() ?? "completed";
                        return stopReason == "error" ? 1 : 0;
                    }
                }
            }
            return 0;
        }

        private static int RunParseFixture(string fixturePath) {
            if (string.IsNullOrWhiteSpace(fixturePath) || !File.Exists(fixturePath)) {
                Console.Error.WriteLine("Fixture file not found: " + fixturePath);
                return 2;
            }
            var cases = JArray.Parse(File.ReadAllText(fixturePath, Utf8NoBom));
            var results = new JArray();
            foreach (JObject c in cases) {
                string id = c["id"]?.Value<string>() ?? "";
                string content = c["input"]?["content"]?.Value<string>() ?? "";
                var rawCalls = c["input"]?["tool_calls"] as JArray;
                int turnId = c["turnId"]?.Value<int>() ?? 1;
                var parsed = ToolCallParser.Parse(content, rawCalls, turnId);
                results.Add(new JObject {
                    ["id"] = id,
                    ["calls"] = JArray.FromObject(parsed)
                });
            }
            Console.WriteLine(results.ToString(Formatting.None));
            return 0;
        }

        private static int RunEvalPermissionFixture(string fixturePath) {
            if (string.IsNullOrWhiteSpace(fixturePath) || !File.Exists(fixturePath)) {
                Console.Error.WriteLine("Fixture file not found: " + fixturePath);
                return 2;
            }
            var doc = JObject.Parse(File.ReadAllText(fixturePath, Utf8NoBom));
            var cmdResults = new JArray();
            foreach (JObject c in (doc["commands"] as JArray ?? new JArray())) {
                string id = c["id"]?.Value<string>() ?? "";
                string command = c["command"]?.Value<string>() ?? "";
                var (action, reason) = PermissionEngine.EvaluateCommandRule(command);
                cmdResults.Add(new JObject {
                    ["id"] = id,
                    ["action"] = action,
                    ["reason"] = reason
                });
            }

            string ws = doc["workspace"]?.Value<string>() ?? Environment.CurrentDirectory;
            var pathResults = new JArray();
            foreach (JObject p in (doc["paths"] as JArray ?? new JArray())) {
                string id = p["id"]?.Value<string>() ?? "";
                string raw = p["path"]?.Value<string>() ?? "";
                bool allowed = true;
                string err = "";
                try {
                    PermissionEngine.ResolveToolPath(ws, raw, allowRoot: true);
                } catch (Exception ex) {
                    allowed = false;
                    err = ex.Message;
                }
                pathResults.Add(new JObject {
                    ["id"] = id,
                    ["allowed"] = allowed,
                    ["error"] = err
                });
            }

            Console.WriteLine(new JObject {
                ["commands"] = cmdResults,
                ["paths"] = pathResults
            }.ToString(Formatting.None));
            return 0;
        }

        private static string GetArg(string[] args, string flag) {
            for (int i = 0; i < args.Length - 1; i++) {
                if (string.Equals(args[i], flag, StringComparison.OrdinalIgnoreCase)) return args[i + 1];
            }
            return null;
        }

        private static bool HasFlag(string[] args, string flag) {
            for (int i = 0; i < args.Length; i++) {
                if (string.Equals(args[i], flag, StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        }
    }
}
