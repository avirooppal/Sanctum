import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const ROOT = process.cwd();
const HOST_EXE = path.join(ROOT, "deploy", "installer", "build_payload", "Sanctum-Desktop.exe");
const LAUNCHER_EXE = path.join(ROOT, "Sanctum.exe");

async function waitForHealth(port: number, token: string, timeoutMs = 20000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { "X-Sanctum-Auth": token },
      });
      if (res.ok) return await res.json();
    } catch {
      // still booting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for Sanctum-Desktop on port ${port}`);
}

function killProcessesInDir(dir: string) {
  try {
    const escaped = path.resolve(dir).replace(/'/g, "''");
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Get-CimInstance Win32_Process -Filter "Name='Sanctum-Desktop.exe'" | Where-Object { $_.ExecutablePath -like '${escaped}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
      ],
      { stdio: "ignore" }
    );
  } catch {
    // best-effort cleanup
  }
}

describe("Update & Restart end-to-end flow", () => {
  test("POST /api/updates/install downloads, verifies SHA-256, exits old host, unpacks update, and relaunches Sanctum", async () => {
    assert.ok(fs.existsSync(HOST_EXE), `Missing ${HOST_EXE}`);
    assert.ok(fs.existsSync(LAUNCHER_EXE), `Missing ${LAUNCHER_EXE}`);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sanctum-update-e2e-"));
    const tmpData = path.join(tmpRoot, "appdata");
    const tmpInstall = path.join(tmpRoot, "install");
    fs.mkdirSync(tmpData, { recursive: true });
    fs.mkdirSync(tmpInstall, { recursive: true });

    const exeBytes = fs.readFileSync(LAUNCHER_EXE);
    const expectedSha256 = crypto.createHash("sha256").update(exeBytes).digest("hex");

    const server = http.createServer((req, res) => {
      if (req.url === "/Sanctum.exe") {
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": exeBytes.length,
        });
        res.end(exeBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const srvAddr = server.address() as { port: number };
    const oldPort = 24000 + Math.floor(Math.random() * 1000);
    const newPort = oldPort + 100;
    const token = "test_update_token_" + crypto.randomBytes(8).toString("hex");

    const oldProc = spawn(
      HOST_EXE,
      ["--headless", "--port", String(oldPort), "--data-dir", tmpData, "--auth-token", token],
      {
        env: {
          ...process.env,
          SANCTUM_TEST_ALLOW_LOCAL_UPDATE: "1",
          SANCTUM_INSTALL_DIR: tmpInstall,
          SANCTUM_UPDATE_FORWARD_ARGS: `--headless --port ${newPort} --data-dir "${tmpData}" --auth-token ${token}`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );

    let oldExited = false;
    const oldExitPromise = new Promise<number | null>((resolve) => {
      oldProc.on("exit", (code) => {
        oldExited = true;
        resolve(code);
      });
    });

    try {
      const h1 = await waitForHealth(oldPort, token, 15000);
      assert.equal(h1.status, "ok");

      const res = await fetch(`http://127.0.0.1:${oldPort}/api/updates/install`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Sanctum-Auth": token,
        },
        body: JSON.stringify({
          version: "1.0.1",
          downloadUrl: `http://127.0.0.1:${srvAddr.port}/Sanctum.exe`,
          expectedSha256,
        }),
      });
      assert.equal(res.status, 200);
      const rawText = await res.text();
      const events = rawText
        .split(/\r?\n/)
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l));

      assert.ok(events.some((e) => e.installing === true && e.percent === 100), `Expected installing:true event, got: ${rawText}`);

      // 1. Old host must exit cleanly
      await Promise.race([
        oldExitPromise,
        new Promise((_, rej) => setTimeout(() => rej(new Error("Old Sanctum-Desktop did not exit after update")), 10000)),
      ]);
      assert.equal(oldExited, true);

      // 2. Updated Sanctum-Desktop must be unpacked into tmpInstall and relaunched on newPort
      let h2: any;
      try {
        h2 = await waitForHealth(newPort, token, 15000);
      } catch (e) {
        console.error("tmpInstall contents:", fs.readdirSync(tmpInstall));
        throw e;
      }
      assert.equal(h2.status, "ok");
      assert.ok(fs.existsSync(path.join(tmpInstall, "Sanctum-Desktop.exe")), "Unpacked Sanctum-Desktop.exe missing");
      assert.ok(fs.existsSync(path.join(tmpInstall, "build_stamp.txt")), "Unpacked build_stamp.txt missing");
    } finally {
      try { if (!oldExited) oldProc.kill(); } catch {}
      killProcessesInDir(tmpInstall);
      server.close();
      await new Promise((r) => setTimeout(r, 400));
      try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
    }
  });
});
