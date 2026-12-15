#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverLocalRuntimes } from '@sanctum/core/providers';
import { PairingManager } from '@sanctum/core/security';
import { openDatabase, StorageRepositories } from '@sanctum/core/storage';
import { SanctumMcpServer } from './mcp-server.js';

function resolveDataDir(): string {
  if (process.env.SANCTUM_DATA_DIR) {
    return path.resolve(process.env.SANCTUM_DATA_DIR);
  }
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, '.sanctum');
}

function printHelp(): void {
  process.stdout.write(
    [
      'Sanctum CLI (MIT, Local-Only & SSH-Only)',
      '',
      'Usage: sanctum <command> [options]',
      '',
      'Commands:',
      '  serve                     Start the Sanctum headless daemon (uses SANCTUM_PORT, SANCTUM_WEBHOOK_PORT)',
      '  mcp                       Run the Sanctum stdio MCP server',
      '  pair [--label <name>]     Generate a 5-minute single-use pairing code',
      '  discover-runtimes         Probe local ports for Ollama, LM Studio, llama.cpp, vLLM, KoboldCpp, LocalAI',
      '  status                    Check running local Sanctum daemon status',
      '  help                      Show this help message',
      '',
    ].join('\n'),
  );
}

async function run(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? 'help';

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  if (cmd === 'serve') {
    process.env.SANCTUM_PORT = process.env.SANCTUM_PORT || '8799';
    await import('./cli.js');
    return;
  }

  if (cmd === 'mcp') {
    const server = new SanctumMcpServer();
    server.startStdio();
    return;
  }

  if (cmd === 'discover-runtimes') {
    const discovered = await discoverLocalRuntimes();
    process.stdout.write(`${JSON.stringify({ discovered }, null, 2)}\n`);
    return;
  }

  if (cmd === 'pair') {
    const labelIdx = args.indexOf('--label');
    const label =
      labelIdx !== -1 && typeof args[labelIdx + 1] === 'string'
        ? args[labelIdx + 1]!
        : 'CLI paired client';
    const dataDir = resolveDataDir();
    fs.mkdirSync(dataDir, { recursive: true });
    const db = openDatabase({ filename: path.join(dataDir, 'sanctum.db') });
    try {
      const repos = new StorageRepositories(db);
      const pairing = new PairingManager({ repos });
      const info = pairing.generateCode(label);
      process.stdout.write(
        [
          `Pairing code: ${info.code}`,
          `Label:        ${info.label}`,
          `Expires:      ${info.expiresAt} (5 min, single use)`,
          `Exchange:     POST http://127.0.0.1:${process.env.SANCTUM_PORT || '8799'}/v1/auth/pair`,
          '',
        ].join('\n'),
      );
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === 'status') {
    const dataDir = resolveDataDir();
    const runtimePath = path.join(dataDir, 'runtime.json');
    if (!fs.existsSync(runtimePath)) {
      process.stdout.write('Sanctum daemon is not running (runtime.json not found).\n');
      process.exitCode = 1;
      return;
    }
    const rt = JSON.parse(fs.readFileSync(runtimePath, 'utf8')) as {
      httpUrl?: string;
      bearerToken?: string;
      pid?: number;
      webhookUrl?: string;
    };
    if (!rt.httpUrl) {
      process.stdout.write('runtime.json has no httpUrl.\n');
      process.exitCode = 1;
      return;
    }
    try {
      const res = await fetch(`${rt.httpUrl}/v1/health`, {
        headers: rt.bearerToken ? { authorization: `Bearer ${rt.bearerToken}` } : {},
      });
      const body = await res.json();
      process.stdout.write(`${JSON.stringify({ pid: rt.pid, httpUrl: rt.httpUrl, webhookUrl: rt.webhookUrl, health: body }, null, 2)}\n`);
    } catch (err) {
      process.stdout.write(
        `Sanctum daemon unreachable at ${rt.httpUrl}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exitCode = 1;
    }
    return;
  }

  process.stderr.write(`Unknown command: ${cmd}\n`);
  printHelp();
  process.exitCode = 2;
}

run().catch((err) => {
  process.stderr.write(`[sanctum] Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
