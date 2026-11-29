using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace Sanctum.Harness {
    public enum ModelLifecycleState {
        Idle,
        Starting,
        Loading,
        Ready,
        Failed
    }

    public sealed class LoadedModelStats {
        public string Name { get; set; } = "";
        public long SizeBytes { get; set; }
        public long SizeVramBytes { get; set; }
        public bool HasCpuOffload => SizeBytes > 0 && SizeVramBytes < SizeBytes;
    }

    /// <summary>
    /// Local Ollama model provider over loopback HTTP.
    /// Queries live capabilities from POST /api/show (never hardcoded model lists),
    /// streams NDJSON from POST /api/chat with explicit connect/first-chunk/idle budgets (I2),
    /// pre-delta 503/connection retries (I6), ModelLifecycle preload + /api/ps VRAM inspection (I1/I4),
    /// and parses structured + hardened fallback tool calls through ToolCallParser (I5).
    /// </summary>
    public sealed class OllamaModelProvider : IModelProvider {
        private static readonly UTF8Encoding Utf8NoBom = new UTF8Encoding(false);
        private static readonly Random RetryJitter = new Random();
        private readonly string _endpoint;
        private readonly Dictionary<string, ProviderCapabilities> _capCache = new Dictionary<string, ProviderCapabilities>(StringComparer.OrdinalIgnoreCase);
        private readonly HashSet<string> _rejectedRemoteModels = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private readonly object _capLock = new object();
        private readonly object _lifecycleLock = new object();
        private ModelLifecycleState _lifecycleState = ModelLifecycleState.Idle;
        private string _activeModel = "";

        public ModelLifecycleState LifecycleState { get { lock (_lifecycleLock) return _lifecycleState; } }
        public string ActiveModel { get { lock (_lifecycleLock) return _activeModel; } }

        private static int ReadEnvTimeoutMs(string envVar, int defaultMs, int minMs) {
            if (int.TryParse(Environment.GetEnvironmentVariable(envVar), out int val) && val >= minMs) {
                return val;
            }
            return defaultMs;
        }

        public int ConnectTimeoutMs => ReadEnvTimeoutMs("SANCTUM_OLLAMA_CONNECT_TIMEOUT_MS", 5000, 200);
        public int FirstChunkTimeoutMs => ReadEnvTimeoutMs("SANCTUM_OLLAMA_FIRST_CHUNK_TIMEOUT_MS", 600000, 300);
        public int IdleGapTimeoutMs => ReadEnvTimeoutMs("SANCTUM_OLLAMA_IDLE_TIMEOUT_MS", 120000, 300);

        public LoadedModelStats GetLoadedModelStats(string model) {
            try {
                var req = EgressHttpFactory.CreateRequest(_endpoint + "/api/ps", EgressFeature.Loopback);
                req.Method = "GET";
                req.Timeout = ConnectTimeoutMs;
                req.ReadWriteTimeout = ConnectTimeoutMs;
                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var sr = new StreamReader(resp.GetResponseStream(), Utf8NoBom)) {
                    var obj = CanonicalJson.ParseObject(sr.ReadToEnd());
                    if (obj["models"] is JArray arr) {
                        foreach (JObject m in arr) {
                            string name = m["name"]?.Value<string>() ?? m["model"]?.Value<string>() ?? "";
                            if (string.IsNullOrWhiteSpace(model) || string.Equals(name, model, StringComparison.OrdinalIgnoreCase)) {
                                return new LoadedModelStats {
                                    Name = name,
                                    SizeBytes = m["size"]?.Value<long>() ?? 0,
                                    SizeVramBytes = m["size_vram"]?.Value<long>() ?? 0
                                };
                            }
                        }
                    }
                }
            } catch { }
            return null;
        }

        /// <summary>
        /// I1: Preloads a model with an empty /api/generate request while tracking ModelLifecycleState.
        /// </summary>
        public bool PreloadModel(string model, CancellationToken ct) {
            if (string.IsNullOrWhiteSpace(model)) return false;
            if (HasRemoteModelTag(model)) {
                throw new EgressBlockedException($"Ollama model '{model}' carries a remote tag and is blocked (E1).", "ollama-remote", EgressFeature.Loopback);
            }
            lock (_lifecycleLock) {
                _lifecycleState = ModelLifecycleState.Loading;
                _activeModel = model;
            }
            try {
                byte[] body = Utf8NoBom.GetBytes(JsonConvert.SerializeObject(new { model, prompt = "", keep_alive = "15m", stream = false }));
                var req = EgressHttpFactory.CreateRequest(_endpoint + "/api/generate", EgressFeature.Loopback);
                req.Method = "POST";
                req.ContentType = "application/json";
                req.Timeout = FirstChunkTimeoutMs;
                req.ReadWriteTimeout = FirstChunkTimeoutMs;
                req.ContentLength = body.Length;
                using (ct.Register(() => { try { req.Abort(); } catch { } })) {
                    using (var rs = req.GetRequestStream()) rs.Write(body, 0, body.Length);
                    using (var resp = (HttpWebResponse)req.GetResponse()) {
                        lock (_lifecycleLock) _lifecycleState = ModelLifecycleState.Ready;
                        return (int)resp.StatusCode >= 200 && (int)resp.StatusCode < 300;
                    }
                }
            } catch {
                lock (_lifecycleLock) _lifecycleState = ModelLifecycleState.Failed;
                if (ct.IsCancellationRequested) throw;
                return false;
            }
        }

        public OllamaModelProvider(string endpoint = "http://127.0.0.1:11434") {
            string ep = (endpoint ?? "http://127.0.0.1:11434").Trim().TrimEnd('/');
            var uri = new Uri(ep);
            if (!uri.IsLoopback) {
                throw new InvalidOperationException("OllamaModelProvider only permits loopback endpoints (offline-first policy).");
            }
            _endpoint = ep;
        }

        public string Name => "ollama";

        /// <summary>
        /// E1: Rejects Ollama remote/cloud model tags (e.g. ":cloud", "-cloud").
        /// </summary>
        public static bool HasRemoteModelTag(string model) {
            if (string.IsNullOrWhiteSpace(model)) return false;
            string m = model.Trim().ToLowerInvariant();
            if (m.EndsWith(":cloud", StringComparison.Ordinal) || m.EndsWith("-cloud", StringComparison.Ordinal)) {
                return true;
            }
            int colon = m.IndexOf(':');
            if (colon >= 0) {
                string tag = m.Substring(colon + 1);
                if (tag == "cloud" || tag.EndsWith("-cloud", StringComparison.Ordinal) || tag.StartsWith("cloud-", StringComparison.Ordinal)) {
                    return true;
                }
            }
            return false;
        }

        private static bool HasRemoteMetadata(JObject obj, out string remoteDetail) {
            remoteDetail = null;
            if (obj == null) return false;
            string remoteHost = obj["remote_host"]?.Value<string>();
            string remoteModel = obj["remote_model"]?.Value<string>();
            if (!string.IsNullOrWhiteSpace(remoteHost) || !string.IsNullOrWhiteSpace(remoteModel)) {
                remoteDetail = $"remote_host={remoteHost ?? ""}, remote_model={remoteModel ?? ""}";
                return true;
            }
            if (obj["details"] is JObject details) {
                string dHost = details["remote_host"]?.Value<string>();
                string dModel = details["remote_model"]?.Value<string>();
                if (!string.IsNullOrWhiteSpace(dHost) || !string.IsNullOrWhiteSpace(dModel)) {
                    remoteDetail = $"remote_host={dHost ?? ""}, remote_model={dModel ?? ""}";
                    return true;
                }
            }
            return false;
        }

        public ProviderCapabilities GetCapabilities(string model) {
            if (string.IsNullOrWhiteSpace(model)) return new ProviderCapabilities();
            if (HasRemoteModelTag(model)) {
                throw new EgressBlockedException($"Ollama model '{model}' carries a remote tag and is blocked by local-only policy (E1).", "ollama-remote", EgressFeature.Loopback);
            }
            lock (_capLock) {
                if (_rejectedRemoteModels.Contains(model)) {
                    throw new EgressBlockedException($"Ollama model '{model}' resolved to a remote host and is blocked by local-only policy (E1).", "ollama-remote", EgressFeature.Loopback);
                }
                if (_capCache.TryGetValue(model, out var cached)) return cached;
            }

            var caps = new ProviderCapabilities {
                Tools = false,
                Vision = false,
                Thinking = false,
                StructuredOutput = true,
                ContextLength = 8192
            };

            try {
                byte[] body = Utf8NoBom.GetBytes(JsonConvert.SerializeObject(new { name = model }));
                var req = EgressHttpFactory.CreateRequest(_endpoint + "/api/show", EgressFeature.Loopback);
                req.Method = "POST";
                req.ContentType = "application/json";
                req.Timeout = 15000;
                req.ReadWriteTimeout = 15000;
                req.ContentLength = body.Length;
                using (var rs = req.GetRequestStream()) rs.Write(body, 0, body.Length);
                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var sr = new StreamReader(resp.GetResponseStream(), Utf8NoBom)) {
                    var obj = CanonicalJson.ParseObject(sr.ReadToEnd());
                    if (HasRemoteMetadata(obj, out string remoteDetail)) {
                        lock (_capLock) _rejectedRemoteModels.Add(model);
                        throw new EgressBlockedException(
                            $"Ollama model '{model}' carries remote forwarding metadata ({remoteDetail}) and is blocked by local-only policy (E1).",
                            "ollama-remote",
                            EgressFeature.Loopback);
                    }
                    if (obj["capabilities"] is JArray capArr) {
                        foreach (var c in capArr) {
                            string val = (c.Value<string>() ?? "").ToLowerInvariant();
                            if (val == "tools") caps.Tools = true;
                            else if (val == "vision") caps.Vision = true;
                            else if (val == "thinking") caps.Thinking = true;
                        }
                    }
                    if (obj["model_info"] is JObject modelInfo) {
                        foreach (var prop in modelInfo.Properties()) {
                            if (prop.Name.EndsWith(".context_length", StringComparison.OrdinalIgnoreCase)) {
                                int ctx = prop.Value.Value<int>();
                                if (ctx > 0) caps.ContextLength = ctx;
                            }
                        }
                    }
                }
            } catch (EgressBlockedException) {
                throw;
            } catch {
                // If /api/show is unreachable, return conservative defaults
            }

            lock (_capLock) _capCache[model] = caps;
            return caps;
        }

        public ProviderTurnResult StreamChat(
            string model,
            List<JObject> messages,
            JArray tools,
            Action<string> onReasoningDelta,
            Action<string> onContentDelta,
            CancellationToken ct,
            ProviderRequestOptions options = null) {
            ct.ThrowIfCancellationRequested();

            var caps = GetCapabilities(model);
            int effectiveNumCtx = options != null && options.NumCtx > 0
                ? options.NumCtx
                : ContextEngine.ComputeEffectiveNumCtx(caps.ContextLength, 0);

            var ollamaTools = new JArray();
            if (tools != null) {
                foreach (JObject t in tools) {
                    ollamaTools.Add(new JObject {
                        ["type"] = "function",
                        ["function"] = new JObject {
                            ["name"] = t["name"],
                            ["description"] = t["description"],
                            ["parameters"] = t["inputSchema"] ?? new JObject { ["type"] = "object", ["properties"] = new JObject() }
                        }
                    });
                }
            }

            // Normalize messages for Ollama /api/chat:
            // Ollama requires assistant tool_calls[].function.arguments to be a JSON object (not a string).
            var ollamaMessages = new JArray();
            if (messages != null) {
                foreach (var msg in messages) {
                    if (msg == null) continue;
                    var clone = (JObject)msg.DeepClone();
                    if (clone["tool_calls"] is JArray tcs) {
                        foreach (var tcTok in tcs) {
                            if (tcTok is JObject tc && tc["function"] is JObject fn) {
                                var argsTok = fn["arguments"];
                                if (argsTok == null || argsTok.Type == JTokenType.Null) {
                                    fn["arguments"] = new JObject();
                                } else if (argsTok.Type == JTokenType.String) {
                                    string rawArgs = argsTok.Value<string>() ?? "";
                                    try {
                                        var parsed = JToken.Parse(rawArgs);
                                        fn["arguments"] = parsed is JObject parsedObj ? parsedObj : new JObject();
                                    } catch {
                                        fn["arguments"] = new JObject();
                                    }
                                }
                            }
                        }
                    }
                    ollamaMessages.Add(clone);
                }
            }

            var payload = new JObject {
                ["model"] = model,
                ["messages"] = ollamaMessages,
                ["stream"] = true,
                ["keep_alive"] = "15m",
                ["options"] = new JObject {
                    ["num_ctx"] = effectiveNumCtx
                }
            };
            if (caps.Thinking && options?.Think != null) {
                payload["think"] = options.Think.Value;
            }
            if (options?.FormatSchema != null && caps.StructuredOutput) {
                payload["format"] = options.FormatSchema;
            }
            if (ollamaTools.Count > 0) {
                payload["tools"] = ollamaTools;
            }

            byte[] bodyBytes = Utf8NoBom.GetBytes(payload.ToString(Formatting.None));
            var allowedToolNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (tools != null) {
                foreach (JObject t in tools) {
                    string n = t["name"]?.Value<string>();
                    if (!string.IsNullOrWhiteSpace(n)) allowedToolNames.Add(n);
                }
            }

            // I6: Retry ONLY before the first delta on connection failure or HTTP 503 (queue overload), up to 3 jittered attempts.
            const int maxAttempts = 3;
            int[] baseBackoffMs = new[] { 150, 400, 800 };

            for (int attempt = 0; attempt < maxAttempts; attempt++) {
                ct.ThrowIfCancellationRequested();
                bool anyDeltaReceived = false;
                bool stalled = false;

                var req = EgressHttpFactory.CreateRequest(_endpoint + "/api/chat", EgressFeature.Loopback);
                req.Method = "POST";
                req.ContentType = "application/json";
                req.Timeout = FirstChunkTimeoutMs;
                req.ReadWriteTimeout = Math.Max(FirstChunkTimeoutMs, IdleGapTimeoutMs);
                req.ContentLength = bodyBytes.Length;

                lock (_lifecycleLock) {
                    _lifecycleState = ModelLifecycleState.Loading;
                    _activeModel = model;
                }

                try {
                    using (ct.Register(() => { try { req.Abort(); } catch { } })) {
                        using (var rs = req.GetRequestStream()) rs.Write(bodyBytes, 0, bodyBytes.Length);
                        HttpWebResponse resp;
                        try {
                            resp = (HttpWebResponse)req.GetResponse();
                        } catch (WebException wex) when (wex.Response is HttpWebResponse errResp) {
                            int statusCode = (int)errResp.StatusCode;
                            string errBody = "";
                            try {
                                using (var esr = new StreamReader(errResp.GetResponseStream(), Utf8NoBom)) {
                                    errBody = esr.ReadToEnd();
                                }
                            } catch { }
                            errResp.Dispose();
                            // I6: Retry HTTP 503 queue overload before any delta
                            if (statusCode == 503 && !anyDeltaReceived && attempt + 1 < maxAttempts) {
                                int jitter;
                                lock (RetryJitter) jitter = RetryJitter.Next(0, 120);
                                Thread.Sleep(baseBackoffMs[attempt] + jitter);
                                continue;
                            }
                            string detail = errBody;
                            try {
                                var errObj = CanonicalJson.ParseObject(errBody);
                                if (errObj["error"] != null) detail = errObj["error"].Value<string>();
                            } catch { }
                            lock (_lifecycleLock) _lifecycleState = ModelLifecycleState.Failed;
                            throw new InvalidOperationException($"Ollama HTTP {statusCode}: {(string.IsNullOrWhiteSpace(detail) ? wex.Message : detail)}", wex);
                        }

                        lock (_lifecycleLock) _lifecycleState = ModelLifecycleState.Ready;

                        using (resp)
                        using (var sr = new StreamReader(resp.GetResponseStream(), Utf8NoBom)) {
                            var contentSb = new StringBuilder();
                            var reasoningSb = new StringBuilder();
                            var rawToolCalls = new JArray();
                            int promptTokens = 0;
                            int completionTokens = 0;
                            bool sawDone = false;
                            string doneReason = "stop";

                            // I2: Idle-gap / first-chunk watchdog timer
                            int idleBudget = IdleGapTimeoutMs;
                            using (var watchdog = new Timer(_ => {
                                stalled = true;
                                try { req.Abort(); } catch { }
                            }, null, FirstChunkTimeoutMs, Timeout.Infinite)) {
                                try {
                                    string line;
                                    while ((line = sr.ReadLine()) != null) {
                                        ct.ThrowIfCancellationRequested();
                                        if (string.IsNullOrWhiteSpace(line)) continue;
                                        JObject chunk;
                                        try {
                                            chunk = CanonicalJson.ParseObject(line);
                                        } catch {
                                            continue; // Skip malformed/half JSON line safely
                                        }
                                        if (HasRemoteMetadata(chunk, out string chunkRemote)) {
                                            try { req.Abort(); } catch { }
                                            throw new EgressBlockedException(
                                                $"Ollama stream aborted: response chunk carried remote metadata ({chunkRemote}) (E1).",
                                                "ollama-remote",
                                                EgressFeature.Loopback);
                                        }
                                        if (chunk["error"] != null) {
                                            throw new Exception("Ollama error: " + chunk["error"].Value<string>());
                                        }
                                        if (chunk["message"] is JObject msg) {
                                            string thinking = msg["thinking"]?.Value<string>();
                                            if (!string.IsNullOrEmpty(thinking)) {
                                                anyDeltaReceived = true;
                                                watchdog.Change(idleBudget, Timeout.Infinite);
                                                reasoningSb.Append(thinking);
                                                onReasoningDelta(thinking);
                                            }
                                            string content = msg["content"]?.Value<string>();
                                            if (!string.IsNullOrEmpty(content)) {
                                                anyDeltaReceived = true;
                                                watchdog.Change(idleBudget, Timeout.Infinite);
                                                contentSb.Append(content);
                                                onContentDelta(content);
                                            }
                                            if (msg["tool_calls"] is JArray tc && tc.Count > 0) {
                                                anyDeltaReceived = true;
                                                watchdog.Change(idleBudget, Timeout.Infinite);
                                                foreach (var call in tc) rawToolCalls.Add(call);
                                            }
                                        }
                                        if (chunk["done"]?.Value<bool>() == true) {
                                            sawDone = true;
                                            doneReason = chunk["done_reason"]?.Value<string>() ?? "stop";
                                            promptTokens = chunk["prompt_eval_count"]?.Value<int>() ?? 0;
                                            completionTokens = chunk["eval_count"]?.Value<int>() ?? 0;
                                            break;
                                        }
                                    }
                                } catch (Exception) when (stalled && anyDeltaReceived && !ct.IsCancellationRequested) {
                                    // I2: On mid-stream stall, preserve partial text marked incomplete
                                    doneReason = "stalled";
                                } catch (Exception) when (stalled && !anyDeltaReceived && !ct.IsCancellationRequested) {
                                    throw new TimeoutException($"Ollama stalled before first token (budget={FirstChunkTimeoutMs}ms).");
                                }
                            }

                            string fullContent = contentSb.ToString();
                            var parsedCalls = ToolCallParser.Parse(
                                fullContent,
                                rawToolCalls,
                                allowedTools: allowedToolNames.Count > 0 ? allowedToolNames : null);

                            bool incomplete = stalled || !sawDone || string.Equals(doneReason, "length", StringComparison.OrdinalIgnoreCase);
                            if (!sawDone && !stalled) doneReason = "eof_without_done";

                            return new ProviderTurnResult {
                                Content = fullContent,
                                Reasoning = reasoningSb.ToString(),
                                ToolCalls = parsedCalls,
                                PromptTokens = promptTokens,
                                CompletionTokens = completionTokens,
                                DoneReason = doneReason,
                                Incomplete = incomplete
                            };
                        }
                    }
                } catch (WebException wex) when (!anyDeltaReceived && !ct.IsCancellationRequested && attempt + 1 < maxAttempts &&
                    (wex.Status == WebExceptionStatus.ConnectFailure || wex.Status == WebExceptionStatus.Timeout || wex.Status == WebExceptionStatus.ReceiveFailure)) {
                    int jitter;
                    lock (RetryJitter) jitter = RetryJitter.Next(0, 120);
                    Thread.Sleep(baseBackoffMs[attempt] + jitter);
                }
            }

            throw new InvalidOperationException("Ollama request failed after maximum pre-delta retry attempts.");
        }
    }
}
