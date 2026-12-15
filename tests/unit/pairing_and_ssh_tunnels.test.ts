import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  buildSshForwardArgs,
  formatSshCliCommand,
  SshTunnelManager,
  validateSshTunnelInput,
} from '@sanctum/core/computer';
import { AuditLog, PairingManager } from '@sanctum/core/security';
import { AgentHarness } from '@sanctum/core/harness';
import { MockModelProvider } from '@sanctum/core/providers';
import { openDatabase, StorageRepositories } from '@sanctum/core/storage';
import { DaemonServer } from '../../apps/daemon/index.js';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

function createMockChild(pid = 4242): ChildProcess {
  const proc = new EventEmitter() as ChildProcess & { killed: boolean; pid: number };
  proc.pid = pid;
  proc.killed = false;
  proc.stderr = new EventEmitter() as ChildProcess['stderr'];
  proc.stdout = new EventEmitter() as ChildProcess['stdout'];
  proc.kill = () => {
    proc.killed = true;
    proc.emit('exit', 0);
    return true;
  };
  return proc;
}

describe('PairingManager, SshTunnelManager & DaemonServer pairing enforcement', () => {
  it('issues 5-minute single-use pairing codes, enforces brute-force lockout, and validates 30-day sessions', () => {
    let nowMs = Date.UTC(2026, 11, 15, 10, 0, 0);
    const db = openDatabase({ filename: ':memory:' });
    const repos = new StorageRepositories(db);
    const pairing = new PairingManager({
      repos,
      nowFn: () => nowMs,
    });

    const generated = pairing.generateCode('Laptop CLI');
    expect(generated.code).toMatch(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/);

    // Exchange works once (with or without hyphen/lowercase)
    const okExchange = pairing.exchangeCode(generated.code.toLowerCase().replace('-', ''), undefined, 'c1');
    expect(okExchange.ok).toBe(true);
    if (!okExchange.ok) throw new Error('Expected exchange success');
    expect(okExchange.token.startsWith('sanctum_sess_')).toBe(true);
    expect(pairing.validateToken(okExchange.token)?.id).toBe(okExchange.session.id);

    // Replay of same code fails (single-use)
    const replay = pairing.exchangeCode(generated.code, undefined, 'c1');
    expect(replay.ok).toBe(false);

    // Expired code (> 5 min) fails
    const expCode = pairing.generateCode('Late client');
    nowMs += 6 * 60 * 1000;
    const expiredAttempt = pairing.exchangeCode(expCode.code, undefined, 'c_exp');
    expect(expiredAttempt.ok).toBe(false);

    // Brute-force lockout after 5 bad guesses
    for (let i = 0; i < 4; i += 1) {
      const bad = pairing.exchangeCode('AAAAAA', undefined, 'attacker');
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.code).toBe('unauthorized');
    }
    const locked = pairing.exchangeCode('AAAAAA', undefined, 'attacker');
    expect(locked.ok).toBe(false);
    if (!locked.ok) expect(locked.code).toBe('pairing_rate_limited');

    // Revocation invalidates session immediately
    expect(pairing.revokeSession(okExchange.session.id)).toBe(true);
    expect(pairing.validateToken(okExchange.token)).toBeNull();
    db.close();
  });

  it('validates SSH tunnel args strictly without shell invocation and connects/disconnects cleanly', async () => {
    expect(() =>
      validateSshTunnelInput({
        sshHost: '-oProxyCommand=evil',
        sshPort: 22,
        sshUser: 'alice',
        remotePort: 8799,
        localPort: 18799,
      }),
    ).toThrow();

    const cfg = {
      id: 'ssh_1',
      name: 'Home Box',
      sshHost: '192.168.1.50',
      sshPort: 2222,
      sshUser: 'sanctum',
      identityFile: null,
      remotePort: 8799,
      localPort: 18799,
      autoConnect: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const args = buildSshForwardArgs(cfg);
    expect(args).toContain('-N');
    expect(args).toContain('127.0.0.1:18799:127.0.0.1:8799');
    expect(formatSshCliCommand(cfg)).toContain('ssh -N -L 127.0.0.1:18799:127.0.0.1:8799');

    let capturedShell = true;
    const manager = new SshTunnelManager({
      spawnFn: (_cmd, _args, opts) => {
        capturedShell = opts.shell;
        return createMockChild();
      },
      fetchFn: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    });

    const connected = await manager.connect(cfg);
    expect(capturedShell).toBe(false);
    expect(connected.state).toBe('connected');
    expect(connected.remoteHealthy).toBe(true);

    const disconnected = manager.disconnect(cfg.id);
    expect(disconnected.state).toBe('disconnected');
  });

  it('enforces trusted Named Pipe for pair-code creation and accepts paired token over loopback HTTP', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-pair-test-'));
    try {
      const db = openDatabase({ filename: ':memory:' });
      const repos = new StorageRepositories(db);
      const pairingManager = new PairingManager({ repos });
      const auditLog = new AuditLog({
        auditPath: path.join(tmpDir, 'audit.jsonl'),
        headPath: path.join(tmpDir, 'audit_head.json'),
        hmacKey: Buffer.alloc(32, 7),
      });
      const harness = new AgentHarness({
        db,
        providers: new Map([['mock', new MockModelProvider()]]),
        auditLog,
      });
      const pipePath =
        process.platform === 'win32'
          ? `\\\\.\\pipe\\sanctum-pair-test-${process.pid}-${Date.now()}`
          : path.join(tmpDir, 'daemon.sock');

      const server = new DaemonServer({
        harness,
        pairingManager,
        pipePath,
        httpPort: 0,
        bearerToken: 'primary-secret-token',
      });
      const addr = await server.start();

      try {
        // HTTP cannot generate pairing codes (requires Named Pipe)
        const httpDenied = await fetch(`${addr.httpUrl}/v1/auth/pair-code`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${addr.bearerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ label: 'Test' }),
        });
        expect(httpDenied.status).toBe(403);

        // Pipe generates pairing code
        const http = await import('node:http');
        const codeResp = await new Promise<{ status: number; body: { pairing?: { code: string } } }>(
          (resolve, reject) => {
            const payload = JSON.stringify({ label: 'MCP Client' });
            const req = http.request(
              {
                socketPath: addr.pipePath,
                path: '/v1/auth/pair-code',
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'content-length': Buffer.byteLength(payload),
                },
              },
              (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (c) => chunks.push(Buffer.from(c)));
                res.on('end', () => {
                  resolve({
                    status: res.statusCode ?? 0,
                    body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
                      pairing?: { code: string };
                    },
                  });
                });
              },
            );
            req.on('error', reject);
            req.write(payload);
            req.end();
          },
        );
        expect(codeResp.status).toBe(201);
        const code = codeResp.body.pairing!.code;

        // Exchange code over loopback HTTP
        const exRes = await fetch(`${addr.httpUrl}/v1/auth/pair`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code }),
        });
        expect(exRes.status).toBe(200);
        const exJson = (await exRes.json()) as { token: string };
        expect(exJson.token.startsWith('sanctum_sess_')).toBe(true);

        // Paired token accesses GET /v1/bots
        const botsRes = await fetch(`${addr.httpUrl}/v1/bots`, {
          headers: { authorization: `Bearer ${exJson.token}` },
        });
        expect(botsRes.status).toBe(200);
      } finally {
        await server.stop();
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
