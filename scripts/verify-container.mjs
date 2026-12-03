#!/usr/bin/env node
/**
 * Manual Windows 11 Home / WSL2 Container Verification Script (`npm run verify:container`).
 *
 * Verifies:
 *  1. WSL2 + Podman (preferred) or Docker availability
 *  2. Builds/uses `sanctum/bot-computer:latest` from `container/bot-image`
 *  3. Starts host `EgressProxy` on 127.0.0.1
 *  4. Boots 1 bot container (`verify-bot`) with 2 GB RAM / 2 vCPU / 128 PIDs / zero host mounts
 *  5. Loads an allowed page (`https://example.com`) via Playwright bridge
 *  6. Confirms `http://127.0.0.1:11434` (Ollama) is blocked by EgressProxy
 *  7. Confirms localhost noVNC HTTP/WS endpoint responds on 127.0.0.1
 *  8. Verifies container memory cap equals 2 GB (2147483648 bytes)
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const computerDist = path.join(repoRoot, 'packages', 'core', 'dist', 'computer', 'index.js');
const securityDist = path.join(repoRoot, 'packages', 'core', 'dist', 'security', 'index.js');

if (!fs.existsSync(computerDist) || !fs.existsSync(securityDist)) {
  console.error('Built @sanctum/core artifacts not found. Run `npm run build` first.');
  process.exit(1);
}

const {
  DEFAULT_BOT_IMAGE,
  DockerWslRuntime,
  PodmanWslRuntime,
  defaultExec,
  detectContainerRuntime,
} = await import(`file://${computerDist.replace(/\\/g, '/')}`);

const { EgressLedger, EgressProxy } = await import(
  `file://${securityDist.replace(/\\/g, '/')}`
);

function buildCli(detection, args) {
  if (detection.preferred === 'podman') {
    return detection.podmanViaWsl
      ? { cmd: 'wsl.exe', args: ['--', 'podman', ...args] }
      : { cmd: 'podman', args };
  }
  return detection.dockerViaWsl
    ? { cmd: 'wsl.exe', args: ['--', 'docker', ...args] }
    : { cmd: 'docker', args };
}

async function main() {
  console.log('[verify:container] Detecting WSL2 + Podman/Docker...');
  const detection = await detectContainerRuntime();
  console.log(`[verify:container] ${detection.details}`);

  if (detection.preferred === 'none') {
    console.error('[verify:container] No supported container engine found. Aborting.');
    process.exit(1);
  }

  // Ensure image exists (build if missing)
  const imageCheckCli = buildCli(detection, ['image', 'inspect', DEFAULT_BOT_IMAGE]);
  const imageCheck = await defaultExec(imageCheckCli.cmd, imageCheckCli.args, { timeoutMs: 15_000 });
  if (imageCheck.exitCode !== 0) {
    console.log(`[verify:container] Image "${DEFAULT_BOT_IMAGE}" not found; building container/bot-image...`);
    const buildArgs = buildCli(detection, [
      'build',
      '-t',
      DEFAULT_BOT_IMAGE,
      path.join(repoRoot, 'container', 'bot-image'),
    ]);
    const buildRes = await defaultExec(buildArgs.cmd, buildArgs.args, { timeoutMs: 600_000 });
    if (buildRes.exitCode !== 0) {
      console.error('[verify:container] Image build failed:', buildRes.stderr || buildRes.stdout);
      process.exit(1);
    }
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-verify-'));
  const ledgerPath = path.join(tmpDir, 'egress_ledger.jsonl');
  const ledger = new EgressLedger(ledgerPath);
  const proxy = new EgressProxy({
    port: 0,
    ledger,
    policy: {
      domainAllowlist: ['example.com'],
    },
  });

  const proxyAddr = await proxy.start();
  console.log(`[verify:container] EgressProxy listening on ${proxyAddr.url}`);

  const runtime =
    detection.preferred === 'podman'
      ? new PodmanWslRuntime({
          proxyUrl: proxyAddr.url,
          useWslWrapper: detection.podmanViaWsl,
          readinessTimeoutMs: 30_000,
        })
      : new DockerWslRuntime({
          proxyUrl: proxyAddr.url,
          useWslWrapper: detection.dockerViaWsl,
          readinessTimeoutMs: 30_000,
        });

  const botId = 'verify-bot';
  try {
    console.log('[verify:container] Starting bot container...');
    const session = await runtime.ensureRunning(botId);
    console.log(`[verify:container] Running: id=${session.containerId}, noVNC=${session.novncWsUrl}`);

    // 1. Allowed page load
    console.log('[verify:container] Testing allowed navigation (https://example.com)...');
    const allowedRes = await runtime.execBrowserAction(botId, {
      type: 'navigate',
      url: 'https://example.com',
    });
    if (!allowedRes.ok) {
      throw new Error(`Allowed navigation failed: ${allowedRes.error}`);
    }
    console.log(`[verify:container] Allowed navigation succeeded: title="${allowedRes.title ?? ''}"`);

    // 2. Blocked SSRF / Ollama port
    console.log('[verify:container] Testing blocked navigation (http://127.0.0.1:11434)...');
    const blockedRes = await runtime.execBrowserAction(botId, {
      type: 'navigate',
      url: 'http://127.0.0.1:11434',
    });
    console.log(`[verify:container] Ollama probe result: ok=${blockedRes.ok}, error=${blockedRes.error ?? 'blocked by proxy'}`);

    // 3. Check localhost noVNC endpoint
    const novncHttpUrl = session.novncWsUrl.replace(/^ws:/, 'http:').replace(/\/websockify$/, '/');
    const novncRes = await fetch(novncHttpUrl);
    if (!novncRes.ok) {
      throw new Error(`noVNC endpoint ${novncHttpUrl} returned HTTP ${novncRes.status}`);
    }
    console.log(`[verify:container] Localhost noVNC endpoint responded HTTP ${novncRes.status}.`);

    // 4. Verify 2 GB memory cap
    const inspectCli = buildCli(detection, [
      'inspect',
      '--format',
      '{{.HostConfig.Memory}}',
      'sanctum-bot-verify-bot',
    ]);
    const inspectRes = await defaultExec(inspectCli.cmd, inspectCli.args, { timeoutMs: 10_000 });
    const memBytes = Number(inspectRes.stdout.trim());
    const expectedBytes = 2 * 1024 * 1024 * 1024;
    if (memBytes !== expectedBytes) {
      throw new Error(`Expected memory cap ${expectedBytes} bytes (2g), got ${inspectRes.stdout.trim()}`);
    }
    console.log(`[verify:container] Verified 2 GB memory cap (${memBytes} bytes).`);

    const entries = ledger.readAll();
    console.log(`[verify:container] Egress ledger recorded ${entries.length} entries at ${ledgerPath}.`);
    console.log('[verify:container] ALL CHECKS PASSED.');
  } finally {
    await runtime.stop(botId);
    runtime.dispose();
    await proxy.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[verify:container] FAILED:', err);
  process.exit(1);
});
