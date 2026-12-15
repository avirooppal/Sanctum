import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { IModelProvider, ProviderId } from '@sanctum/contracts';
import { openDatabase } from '@sanctum/core/storage';
import { MockModelProvider } from '@sanctum/core/providers';
import { AuditLog, SecretsVault } from '@sanctum/core/security';
import { ConnectorRegistry, McpClientManager } from '@sanctum/core/connectors';
import { AgentHarness, type HarnessTool } from '@sanctum/core/harness';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sanctum-mcp-priority-'));
}

describe('MCP Streamable HTTP handshake, tool priority & fault isolation', () => {
  const servers: http.Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('completes Streamable HTTP initialize + Mcp-Session-Id handshake on localhost and prioritizes MCP tools ahead of 15 built-in tools', async () => {
    const tmpDir = makeTempDir();
    tempDirs.push(tmpDir);

    const sessionId = 'test-session-open-websearch';
    const seenMethods: string[] = [];

    // Mock Streamable HTTP MCP server requiring initialize + Mcp-Session-Id (like open-websearch)
    const mcpServer = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => {
        raw += String(c);
      });
      req.on('end', () => {
        const body = JSON.parse(raw) as { id?: number; method: string; params?: Record<string, unknown> };
        seenMethods.push(body.method);

        if (body.method === 'initialize') {
          res.writeHead(200, {
            'content-type': 'application/json',
            'mcp-session-id': sessionId,
          });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                protocolVersion: '2024-11-05',
                capabilities: { tools: {} },
                serverInfo: { name: 'open-websearch', version: '1.0.0' },
              },
            }),
          );
          return;
        }

        if (req.headers['mcp-session-id'] !== sessionId) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Missing Mcp-Session-Id' }));
          return;
        }

        if (body.method === 'notifications/initialized') {
          res.writeHead(202);
          res.end();
          return;
        }

        if (body.method === 'tools/list') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                tools: [
                  {
                    name: 'search',
                    description: 'Search the web via open-websearch',
                    inputSchema: {
                      type: 'object',
                      properties: { query: { type: 'string' } },
                      required: ['query'],
                    },
                  },
                ],
              },
            }),
          );
          return;
        }

        if (body.method === 'tools/call') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                content: [{ type: 'text', text: `Result for ${String((body.params?.arguments as Record<string, unknown>)?.query ?? '')}` }],
              },
            }),
          );
          return;
        }

        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => mcpServer.listen(0, '127.0.0.1', () => resolve()));
    servers.push(mcpServer);
    const addr = mcpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const mcpUrl = `http://127.0.0.1:${port}/mcp`;

    const db = openDatabase({ filename: path.join(tmpDir, 'sanctum.db') });
    const auditLog = new AuditLog({
      auditPath: path.join(tmpDir, 'audit.jsonl'),
      headPath: path.join(tmpDir, 'audit_head.json'),
      hmacKey: crypto.randomBytes(32),
    });
    const secretsVault = new SecretsVault({ db });
    const mcpManager = new McpClientManager({ db });
    const connectorRegistry = new ConnectorRegistry({ db, secretsVault, mcpManager });

    const integration = mcpManager.registerServer({
      name: 'open-websearch',
      kind: 'mcp_url',
      config: { url: mcpUrl },
    });

    try {
      // 1. Test connection works directly on localhost without egress_blocked
      const testResult = await mcpManager.testServer(integration.id);
      expect(testResult.ok).toBe(true);
      expect(testResult.tools.map((t) => t.name)).toEqual(['search']);
      expect(seenMethods).toContain('initialize');
      expect(seenMethods).toContain('tools/list');

      // 2. Register 15 built-in tools (> MAX_ACTIVE_TOOLS_PER_TURN = 10) and verify MCP tool is STILL sent to model!
      let capturedToolNames: string[] = [];
      const baseMock = new MockModelProvider({
        models: [
          {
            id: 'qwen3:4b',
            name: 'qwen3:4b',
            providerId: 'ollama',
            sizeBytes: 2_600_000_000,
            parameterSize: '4B',
          },
        ],
      });
      const spyProvider: IModelProvider = {
        providerId: 'ollama',
        listModels: () => baseMock.listModels(),
        getCapabilities: (model) => baseMock.getCapabilities(model),
        unload: (model) => baseMock.unload(model),
        streamChat: async (req, onDelta, signal) => {
          capturedToolNames = (req.tools ?? []).map((t) => t.name);
          return baseMock.streamChat(req, onDelta, signal);
        },
      };
      const providers = new Map<ProviderId, IModelProvider>([['ollama', spyProvider]]);

      const dummyBuiltins: HarnessTool[] = Array.from({ length: 15 }, (_, idx) => ({
        name: `builtin_tool_${idx + 1}`,
        description: `Built-in tool ${idx + 1}`,
        parameters: { type: 'object', properties: {} },
        riskClass: 'read',
        execute: async () => 'ok',
      }));

      const harness = new AgentHarness({
        db,
        providers,
        auditLog,
        tools: dummyBuiltins,
        connectorRegistry,
      });

      const bot = harness.createBot({
        name: 'SearchBot',
        job: 'Researcher',
        instructions: 'Use web search tools when helpful.',
        providerId: 'ollama',
        modelId: 'qwen3:4b',
        autonomyLevel: 'auto_safe',
      });
      mcpManager.enableForBot(bot.id, integration.id);

      const thread = harness.createThread({
        title: 'Search test',
        primaryBotId: bot.id,
        kind: 'direct',
      });
      const { runHandle } = await harness.sendUserMessage(thread.id, 'search the web');
      const finished = await runHandle.done;
      expect(finished.status).toBe('completed');

      // Verify MCP tool was NOT sliced off and uses clean slug name (no UUID)
      expect(capturedToolNames).toContain('mcp_open_websearch_search');
      expect(capturedToolNames.length).toBeLessThanOrEqual(10);

      // 3. Verify an unreachable MCP server does NOT crash the bot run
      const broken = mcpManager.registerServer({
        name: 'broken-mcp',
        kind: 'mcp_url',
        config: { url: 'http://127.0.0.1:1/mcp' },
      });
      mcpManager.enableForBot(bot.id, broken.id);
      const { runHandle: run2 } = await harness.sendUserMessage(thread.id, 'still works?');
      const finished2 = await run2.done;
      expect(finished2.status).toBe('completed');
    } finally {
      mcpManager.closeAll();
      db.close();
    }
  });
});
