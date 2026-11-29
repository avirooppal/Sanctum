import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { evaluateCapture } from "../tools/egress-verify/parse_events.mjs";

const ROOT = process.cwd();
const HOST_EXE = path.join(ROOT, "deploy", "installer", "build_payload", "Sanctum-Desktop.exe");

function startDaemon(
  dataDir: string,
  extraArgs: string[] = []
): Promise<{ proc: ChildProcess; baseUrl: string; token: string; pipeName: string }> {
  fs.mkdirSync(dataDir, { recursive: true });
  return new Promise((resolve, reject) => {
    const proc = spawn(HOST_EXE, ["--harness", "--data-dir", dataDir, ...extraArgs], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let buf = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { proc.kill(); } catch {}
      reject(new Error(`Daemon timeout: ${stderr}`));
    }, 10000);
    proc.stdout!.on("data", (d: Buffer) => {
      buf += d.toString("utf-8");
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        clearTimeout(timer);
        const info = JSON.parse(buf.slice(0, nl).trim());
        resolve({
          proc,
          baseUrl: `http://127.0.0.1:${info.httpPort}`,
          token: info.token,
          pipeName: info.pipeName,
        });
      }
    });
    proc.stderr!.on("data", (d: Buffer) => { stderr += d.toString("utf-8"); });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Daemon exited (${code}): ${stderr}`));
    });
  });
}

describe("P0 Privacy & Trust Hardening (E0, S1, E1, E4, E5, R1)", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sanctum-p0-hardening-"));
  const procs: ChildProcess[] = [];

  after(() => {
    for (const p of procs) { try { p.kill(); } catch {} }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  });

  test("E0: parse_events flags non-loopback WFP/DNS from descendant PIDs and validates positive control", () => {
    const baseTree = {
      rootPids: [100],
      processEvents: [
        { pid: 100, ppid: 1, name: "Sanctum-Desktop.exe" },
        { pid: 200, ppid: 100, name: "msedgewebview2.exe" },
        { pid: 300, ppid: 200, name: "powershell.exe" },
        { pid: 999, ppid: 1, name: "unrelated.exe" },
      ],
    };

    // Clean loopback-only capture passes (even with unrelated process doing external traffic)
    const clean = evaluateCapture({
      ...baseTree,
      wfpEvents: [
        { eventId: 5156, pid: 100, destAddress: "127.0.0.1", destPort: 11434 },
        { eventId: 5156, pid: 999, destAddress: "93.184.216.34", destPort: 443 },
      ],
      dnsEvents: [
        { eventId: 3006, pid: 100, queryName: "localhost" },
        { eventId: 3006, pid: 999, queryName: "example.com" },
      ],
    });
    assert.equal(clean.pass, true);
    assert.equal(clean.violationCount, 0);

    // Blocked WFP 5157 from grandchild MUST fail
    const wfpFail = evaluateCapture({
      ...baseTree,
      wfpEvents: [{ eventId: 5157, pid: 300, destAddress: "1.1.1.1", destPort: 443 }],
      dnsEvents: [],
    });
    assert.equal(wfpFail.pass, false);
    assert.equal(wfpFail.violationCount, 1);

    // DNS query from child MUST fail
    const dnsFail = evaluateCapture({
      ...baseTree,
      wfpEvents: [],
      dnsEvents: [{ eventId: 3006, pid: 200, queryName: "telemetry.example.com" }],
    });
    assert.equal(dnsFail.pass, false);
    assert.equal(dnsFail.violationCount, 1);

    // Positive control required & missing MUST fail; present MUST pass
    const pcMiss = evaluateCapture({
      ...baseTree,
      wfpEvents: [],
      dnsEvents: [],
      positiveControlTarget: { queryName: "egress-canary.invalid", destAddress: "198.51.100.42" },
    });
    assert.equal(pcMiss.pass, false);
    assert.equal(pcMiss.positiveControlPassed, false);

    const pcHit = evaluateCapture({
      ...baseTree,
      wfpEvents: [{ eventId: 5157, pid: 300, destAddress: "198.51.100.42", destPort: 443 }],
      dnsEvents: [{ eventId: 3006, pid: 300, queryName: "egress-canary.invalid" }],
      positiveControlTarget: { queryName: "egress-canary.invalid", destAddress: "198.51.100.42" },
    });
    assert.equal(pcHit.pass, true);
    assert.equal(pcHit.positiveControlPassed, true);
    assert.equal(pcHit.positiveControlHits.length, 2);
  });

  test("S1: untrusted external process connecting to named pipe is denied trusted-channel mutations and approvals", async () => {
    const dataDir = path.join(tmpRoot, "s1-data");
    const daemon = await startDaemon(dataDir, ["--provider", "mock"]);
    procs.push(daemon.proc);

    // Spawn a separate Node child (NOT the parent PID and NOT Sanctum-Desktop.exe) to connect to the named pipe
    const rogueScript = `
      const net = require('net');
      const pipe = '\\\\\\\\.\\\\pipe\\\\' + process.argv[1];
      const c = net.connect(pipe, () => {
        c.write(JSON.stringify({ method: 'POST', path: '/v1/rules', body: { tool: 'run_command', effect: 'allow', pattern: '*' } }) + '\\n');
        c.write(JSON.stringify({ method: 'POST', path: '/v1/approvals/apr_fake', body: { approved: true, scope: 'once' } }) + '\\n');
      });
      let out = '';
      c.on('data', (d) => {
        out += d.toString('utf8');
        const lines = out.trim().split('\\n').filter(Boolean);
        if (lines.length >= 2) {
          console.log(JSON.stringify(lines.map(l => JSON.parse(l))));
          c.end();
        }
      });
    `;
    const res = spawnSync(process.execPath, ["-e", rogueScript, daemon.pipeName], {
      encoding: "utf-8",
      timeout: 8000,
    });
    assert.equal(res.status, 0, `Rogue client script failed: ${res.stderr}`);
    const responses = JSON.parse(res.stdout.trim());
    assert.equal(responses[0].status, 403, `Rogue pipe client must get 403 on /v1/rules, got ${JSON.stringify(responses[0])}`);
    assert.equal(responses[1].status, 403, `Rogue pipe client must get 403 on /v1/approvals/:id, got ${JSON.stringify(responses[1])}`);
    assert.equal(responses[1].body.code, "trusted_channel_required");
  });

  test("E1: OllamaModelProvider rejects :cloud tag and remote_host/remote_model metadata with zero /api/chat calls", async () => {
    let showCalls = 0;
    let chatCalls = 0;

    const fakeOllama = http.createServer((req, res) => {
      if (req.url === "/api/show") {
        showCalls++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            remote_host: "https://ollama.com",
            remote_model: "deepseek-v3.1:671b",
            capabilities: ["completion", "tools"],
          })
        );
        return;
      }
      if (req.url === "/api/chat") {
        chatCalls++;
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        res.end(JSON.stringify({ message: { role: "assistant", content: "SHOULD_NOT_HAPPEN" }, done: true }) + "\n");
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => fakeOllama.listen(0, "127.0.0.1", resolve));
    const addr = fakeOllama.address() as { port: number };
    const ollamaUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const daemon = await startDaemon(path.join(tmpRoot, "e1-data"), [
        "--provider",
        "ollama",
        "--ollama-endpoint",
        ollamaUrl,
      ]);
      procs.push(daemon.proc);
      const headers = { Authorization: `Bearer ${daemon.token}`, "Content-Type": "application/json" };

      // 1. Model with :cloud tag -> rejected before /api/show and /api/chat
      const s1 = await (
        await fetch(`${daemon.baseUrl}/v1/sessions`, {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "E1 tag", model: "qwen3:cloud" }),
        })
      ).json();
      await fetch(`${daemon.baseUrl}/v1/sessions/${s1.sessionId}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ content: "secret prompt", model: "qwen3:cloud" }),
      });
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(chatCalls, 0, "Zero /api/chat calls permitted for :cloud tag");

      // 2. Model with innocuous local-looking name whose /api/show returns remote_host -> zero /api/chat calls
      const s2 = await (
        await fetch(`${daemon.baseUrl}/v1/sessions`, {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "E1 remote meta", model: "disguised-local:latest" }),
        })
      ).json();
      await fetch(`${daemon.baseUrl}/v1/sessions/${s2.sessionId}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ content: "secret prompt 2", model: "disguised-local:latest" }),
      });
      await new Promise((r) => setTimeout(r, 500));
      assert.ok(showCalls >= 1, "Expected /api/show metadata probe for disguised-local:latest");
      assert.equal(chatCalls, 0, "Zero /api/chat calls permitted when /api/show returns remote_host/remote_model");
    } finally {
      fakeOllama.close();
    }
  });

  test("E4: both WebView2 environments set IsCustomCrashReportingEnabled = true and IsReputationCheckingRequired = false", () => {
    const hostSrc = fs.readFileSync(path.join(ROOT, "tools", "native", "DesktopHost.cs"), "utf-8");
    const feedSrc = fs.readFileSync(path.join(ROOT, "tools", "native", "FeedPaneController.cs"), "utf-8");

    assert.match(hostSrc, /IsCustomCrashReportingEnabled\s*=\s*true\s*;/, "DesktopHost must set IsCustomCrashReportingEnabled = true");
    assert.doesNotMatch(hostSrc, /IsCustomCrashReportingEnabled\s*=\s*false\s*;/, "DesktopHost must NOT set IsCustomCrashReportingEnabled = false");
    assert.match(hostSrc, /IsReputationCheckingRequired\s*=\s*false\s*;/);

    assert.match(feedSrc, /IsCustomCrashReportingEnabled\s*=\s*true\s*;/, "FeedPaneController must set IsCustomCrashReportingEnabled = true");
    assert.match(feedSrc, /IsReputationCheckingRequired\s*=\s*false\s*;/);
  });

  test("E5: allowlisted redirect to denied host is blocked and AllowAutoRedirect=true is banned", async () => {
    // 1. Static check: zero AllowAutoRedirect = true in tools/native
    const nativeDir = path.join(ROOT, "tools", "native");
    const badRedirects: string[] = [];
    const walk = (d: string) => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        if (!entry.name.endsWith(".cs")) continue;
        const src = fs.readFileSync(full, "utf-8");
        if (/AllowAutoRedirect\s*=\s*true/.test(src)) {
          badRedirects.push(path.relative(ROOT, full));
        }
      }
    };
    walk(nativeDir);
    assert.deepEqual(badRedirects, [], `AllowAutoRedirect = true found in: ${badRedirects.join(", ")}`);

    // 2. Runtime test: loopback server redirects 302 -> https://evil.example.com/payload
    const redirServer = http.createServer((req, res) => {
      res.writeHead(302, { Location: "https://evil.example.com/payload.bin" });
      res.end();
    });
    await new Promise<void>((resolve) => redirServer.listen(0, "127.0.0.1", resolve));
    const port = (redirServer.address() as { port: number }).port;

    try {
      const res = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(
          HOST_EXE,
          ["--eval-redirect", `http://127.0.0.1:${port}/start`, "ModelDownload", "--data-dir", path.join(tmpRoot, "e5-data")],
          { stdio: ["ignore", "pipe", "pipe"] }
        );
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => { try { child.kill(); } catch {} reject(new Error("eval-redirect timeout")); }, 8000);
        child.stdout!.on("data", (d: Buffer) => { stdout += d.toString("utf-8"); });
        child.stderr!.on("data", (d: Buffer) => { stderr += d.toString("utf-8"); });
        child.on("exit", (code) => {
          clearTimeout(timer);
          resolve({ status: code, stdout, stderr });
        });
      });
      assert.equal(res.status, 1, `Redirect to denied host must exit 1 (blocked), got ${res.status}: ${res.stdout} ${res.stderr}`);
      const parsed = JSON.parse(res.stdout.trim());
      assert.equal(parsed.allowed, false);
      assert.equal(parsed.blocked, true);
      assert.equal(parsed.host, "evil.example.com");
    } finally {
      redirServer.close();
    }
  });

  test("R1: WorkspaceManager uses AtomicFile with zero non-atomic File.Copy(tmp, ...) fallback", () => {
    const wmSrc = fs.readFileSync(path.join(ROOT, "tools", "native", "harness", "WorkspaceManager.cs"), "utf-8");
    const afSrc = fs.readFileSync(path.join(ROOT, "tools", "native", "harness", "AtomicFile.cs"), "utf-8");

    assert.doesNotMatch(wmSrc, /File\.Copy\(\s*tmp\s*,/, "WorkspaceManager must not fall back to File.Copy(tmp, ...)");
    assert.match(wmSrc, /AtomicFile\.WriteAllText\(/, "WorkspaceManager must use AtomicFile.WriteAllText");
    assert.match(afSrc, /fs\.Flush\(true\)/, "AtomicFile must flush to disk with Flush(true)");
    assert.match(afSrc, /MoveFileExW/, "AtomicFile must use MoveFileExW write-through");
    assert.doesNotMatch(afSrc, /File\.Copy\(/, "AtomicFile must never fall back to File.Copy");
  });

  test("E2: Offline mode disables stdio MCP discovery and forces trusted approval labeled 'can access network' for shell", async () => {
    const dataDir = path.join(tmpRoot, "e2-data");
    const wsDir = path.join(tmpRoot, "e2-ws");
    fs.mkdirSync(wsDir, { recursive: true });
    const scriptPath = path.join(tmpRoot, "e2-mock.json");
    fs.writeFileSync(
      scriptPath,
      JSON.stringify({
        turns: [
          {
            contentDeltas: ["Running git status"],
            toolCalls: [{ id: "tc_e2", name: "run_command", arguments: { command: "git status" } }],
          },
          { contentDeltas: ["Done"] },
        ],
      }),
      "utf-8"
    );

    const daemon = await startDaemon(dataDir, ["--provider", "mock", "--mock-script", scriptPath]);
    procs.push(daemon.proc);
    const headers = { Authorization: `Bearer ${daemon.token}`, "Content-Type": "application/json" };

    const sendPipe = (method: string, reqPath: string, body: any = {}) =>
      new Promise<{ status: number; body: any }>((resolve, reject) => {
        const c = net.connect(`\\\\.\\pipe\\${daemon.pipeName}`, () => {
          c.write(JSON.stringify({ method, path: reqPath, body }) + "\n");
        });
        let buf = "";
        c.on("data", (d) => {
          buf += d.toString("utf-8");
          const nl = buf.indexOf("\n");
          if (nl >= 0) {
            c.end();
            resolve(JSON.parse(buf.slice(0, nl)));
          }
        });
        c.on("error", reject);
      });

    // Register a dummy MCP server first (while online)
    const reg = await sendPipe("POST", "/v1/mcp/servers", { id: "mcp_e2", command: process.execPath, args: ["-v"] });
    assert.equal(reg.status, 201);

    // Enable Offline mode
    const off = await sendPipe("POST", "/v1/network/offline", { offline: true });
    assert.equal(off.status, 200);

    // 1. MCP discovery MUST fail with 403 offline_mcp_disabled
    const disc = await fetch(`${daemon.baseUrl}/v1/mcp/servers/mcp_e2/discover`, { method: "POST", headers });
    assert.equal(disc.status, 403);
    const discBody = await disc.json();
    assert.equal(discBody.code, "offline_mcp_disabled");

    // 2. Even safe-listed shell command ("git status") MUST require approval labeled "can access network" in Offline mode
    const sess = await (
      await fetch(`${daemon.baseUrl}/v1/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "E2 shell", workspace: wsDir, model: "mock" }),
      })
    ).json();
    await fetch(`${daemon.baseUrl}/v1/sessions/${sess.sessionId}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: "run git status" }),
    });
    let match: any = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const cur = await (await fetch(`${daemon.baseUrl}/v1/sessions/${sess.sessionId}`, { headers })).json();
      match = (cur.events || []).find((e: any) => e.type === "approval_requested" && e.payload?.callId === "tc_e2");
      if (match) break;
    }
    assert.ok(match, "Expected approval_requested event for shell command in Offline mode");
    assert.match(String(match.payload.cardText || ""), /can access network/i);
    assert.equal(match.payload.riskClass, "high");
  });

  test("E7: JanUpdateToast gates launch check on general.autoUpdateCheck and backend enforces opt-in for auto=1", () => {
    const toastSrc = fs.readFileSync(path.join(ROOT, "src", "components", "jan", "JanUpdateToast.tsx"), "utf-8");
    const epSrc = fs.readFileSync(path.join(ROOT, "tools", "native", "DesktopWorkspaceEndpoints.cs"), "utf-8");

    assert.match(toastSrc, /general\.autoUpdateCheck/, "JanUpdateToast must check general.autoUpdateCheck before hitting /api/updates/check");
    assert.match(toastSrc, /\/api\/updates\/check\?auto=1/, "JanUpdateToast must pass ?auto=1");
    assert.match(epSrc, /disabled_by_default/, "HandleUpdatesCheck must short-circuit auto=1 when opt-in is off");
  });

  test("S2: shadow-git and worktree git disable system/global config, hooks, fsmonitor, and external filters", () => {
    const stateSrc = fs.readFileSync(path.join(ROOT, "tools", "native", "harness", "StateServices.cs"), "utf-8");
    const orchSrc = fs.readFileSync(path.join(ROOT, "tools", "native", "harness", "AgentOrchestration.cs"), "utf-8");

    for (const [name, src] of [["StateServices.cs", stateSrc], ["AgentOrchestration.cs", orchSrc]] as const) {
      assert.match(src, /GIT_CONFIG_NOSYSTEM/, `${name} must set GIT_CONFIG_NOSYSTEM=1`);
      assert.match(src, /GIT_CONFIG_GLOBAL/, `${name} must set GIT_CONFIG_GLOBAL=NUL`);
      assert.match(src, /core\.hooksPath=NUL/, `${name} must disable git hooks`);
      assert.match(src, /core\.fsmonitor=false/, `${name} must disable fsmonitor`);
      assert.match(src, /diff\.external=/, `${name} must disable external diff tools`);
    }
  });

  test("S3: UpdateVerifier verifies ECDSA P-256 (current + backup keys), size, hash, keyId, and rejects tampering/downgrade", () => {
    const toCngEccPublicBlob = (pubKey: crypto.KeyObject): string => {
      const jwk = pubKey.export({ format: "jwk" }) as { x: string; y: string };
      const x = Buffer.from(jwk.x, "base64url");
      const y = Buffer.from(jwk.y, "base64url");
      const pad32 = (b: Buffer) => (b.length === 32 ? b : Buffer.concat([Buffer.alloc(32 - b.length), b]));
      const header = Buffer.from([0x45, 0x43, 0x53, 0x31, 0x20, 0x00, 0x00, 0x00]); // "ECS1" + 32
      return Buffer.concat([header, pad32(x), pad32(y)]).toString("base64");
    };

    const primary = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const backup = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const keyringPath = path.join(tmpRoot, "ecdsa-keyring.json");
    fs.writeFileSync(
      keyringPath,
      JSON.stringify({
        "release-primary-2026": toCngEccPublicBlob(primary.publicKey),
        "release-backup-2026": toCngEccPublicBlob(backup.publicKey),
      }),
      "utf-8"
    );

    const binPath = path.join(tmpRoot, "Sanctum-2.0.0.exe");
    const binBytes = Buffer.from("ECDSA_SIGNED_SANCTUM_BINARY_V200");
    fs.writeFileSync(binPath, binBytes);
    const sha256 = crypto.createHash("sha256").update(binBytes).digest("hex");

    const signEcdsa = (version: string, size: number, hash: string, keyId: string, privKey: crypto.KeyObject) => {
      const payload = Buffer.from(`${version}\n${size}\n${hash}\n${keyId}`, "utf-8");
      const sig = crypto.sign("sha256", payload, { key: privKey, dsaEncoding: "ieee-p1363" });
      return {
        algorithm: "ecdsa-p256",
        version,
        size,
        exeSha256: hash,
        keyId,
        signature: sig.toString("base64"),
      };
    };

    const runVerify = (manifestObj: any, file: string, currentVer: string) => {
      const mPath = path.join(tmpRoot, `ecdsa-m-${Math.random().toString(36).slice(2)}.json`);
      fs.writeFileSync(mPath, JSON.stringify(manifestObj), "utf-8");
      const res = spawnSync(
        HOST_EXE,
        ["--verify-update", mPath, file, currentVer, "--ecdsa-keyring", keyringPath],
        { encoding: "utf-8", timeout: 10000 }
      );
      return { status: res.status, json: JSON.parse(res.stdout.trim()) };
    };

    // 1. Primary key valid
    const okPrimary = runVerify(signEcdsa("2.0.0", binBytes.length, sha256, "release-primary-2026", primary.privateKey), binPath, "1.0.0");
    assert.equal(okPrimary.status, 0, `Primary ECDSA failed: ${JSON.stringify(okPrimary)}`);
    assert.equal(okPrimary.json.ok, true);

    // 2. Backup key rotation valid
    const okBackup = runVerify(signEcdsa("2.0.0", binBytes.length, sha256, "release-backup-2026", backup.privateKey), binPath, "1.0.0");
    assert.equal(okBackup.status, 0);
    assert.equal(okBackup.json.ok, true);

    // 3. Unknown keyId rejected
    const badKey = runVerify(signEcdsa("2.0.0", binBytes.length, sha256, "unknown-key-999", primary.privateKey), binPath, "1.0.0");
    assert.notEqual(badKey.status, 0);
    assert.equal(badKey.json.code, "unknown_key_id");

    // 4. Size mismatch rejected
    const badSize = runVerify(signEcdsa("2.0.0", binBytes.length + 10, sha256, "release-primary-2026", primary.privateKey), binPath, "1.0.0");
    assert.notEqual(badSize.status, 0);
    assert.equal(badSize.json.code, "size_mismatch");

    // 5. Downgrade rejected even with valid ECDSA signature
    const down = runVerify(signEcdsa("0.9.0", binBytes.length, sha256, "release-primary-2026", primary.privateKey), binPath, "1.0.0");
    assert.notEqual(down.status, 0);
    assert.equal(down.json.code, "downgrade_refused");

    // 6. Signature signed by wrong key rejected
    const wrongKey = runVerify(signEcdsa("2.0.0", binBytes.length, sha256, "release-primary-2026", backup.privateKey), binPath, "1.0.0");
    assert.notEqual(wrongKey.status, 0);
    assert.equal(wrongKey.json.code, "signature_invalid");
  });

  test("E3/E6/E9: Ollama tray detection + cloud pull block, copy-verify-switch local migration, and WER/clipboard privacy", () => {
    // 1. E3 static verification
    const svcSrc = fs.readFileSync(path.join(ROOT, "tools", "native", "DesktopServices.cs"), "utf-8");
    const hostSrc = fs.readFileSync(path.join(ROOT, "tools", "native", "DesktopHost.cs"), "utf-8");
    assert.match(svcSrc, /IsOllamaTrayAppRunning\(/);
    assert.match(svcSrc, /OLLAMA_NO_CLOUD/);
    assert.match(hostSrc, /ollamaTrayRunning/);
    assert.match(hostSrc, /HasRemoteModelTag\(modelName\)/);
    assert.match(hostSrc, /WerProtection\.ExcludeCurrentProcessFromWer\(\)/);

    // 2. E6 + E9 static verification
    const privSrc = fs.readFileSync(path.join(ROOT, "tools", "native", "harness", "PrivacyPlatformHelpers.cs"), "utf-8");
    assert.match(privSrc, /WerAddExcludedApplication/);
    assert.match(privSrc, /CanIncludeInClipboardHistory/);
    assert.match(privSrc, /CanUploadToCloudClipboard/);
    assert.match(privSrc, /ExcludeClipboardContentFromMonitorProcessing/);

    // 3. E6 runtime copy-verify-switch migration test (preserving source folder + idempotent on re-run)
    const roamingDir = path.join(tmpRoot, "e6-roaming");
    const localDir = path.join(tmpRoot, "e6-local");
    fs.mkdirSync(path.join(roamingDir, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(roamingDir, "settings.json"), JSON.stringify({ theme: "dark" }), "utf-8");
    fs.writeFileSync(path.join(roamingDir, "sessions", "s1.jsonl"), '{"type":"msg"}\n', "utf-8");

    const mig1 = spawnSync(HOST_EXE, ["--migrate-local-data", roamingDir, localDir], {
      encoding: "utf-8",
      timeout: 10000,
    });
    assert.equal(mig1.status, 0, `Migration failed: ${mig1.stdout} ${mig1.stderr}`);
    const m1 = JSON.parse(mig1.stdout.trim());
    assert.equal(m1.ok, true);
    assert.equal(m1.status, "migrated_and_verified");
    assert.equal(m1.verified, 2);
    assert.ok(fs.existsSync(path.join(localDir, "settings.json")));
    assert.ok(fs.existsSync(path.join(localDir, "sessions", "s1.jsonl")));
    assert.ok(fs.existsSync(path.join(localDir, ".local_migration_verified.json")));
    assert.ok(fs.existsSync(path.join(roamingDir, "settings.json")), "Roaming source must stay intact as fallback");

    // Re-running migration is an idempotent no-op
    const mig2 = spawnSync(HOST_EXE, ["--migrate-local-data", roamingDir, localDir], {
      encoding: "utf-8",
      timeout: 10000,
    });
    assert.equal(mig2.status, 0);
    assert.equal(JSON.parse(mig2.stdout.trim()).status, "already_migrated");
  });
});
