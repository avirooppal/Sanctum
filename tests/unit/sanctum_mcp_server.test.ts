import { describe, expect, it } from 'vitest';
import { LoopbackValidationError } from '@sanctum/core/providers';
import { SanctumMcpServer } from '../../apps/daemon/index.js';

describe('SanctumMcpServer (`sanctum mcp`)', () => {
  it('rejects non-loopback daemon URLs', () => {
    expect(() => new SanctumMcpServer({ baseUrl: 'https://remote.example.com' })).toThrow(
      LoopbackValidationError,
    );
  });

  it('handles JSON-RPC initialize, tools/list, tools/call and blocks restricted mutations', async () => {
    const calls: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.endsWith('/v1/health')) {
        return new Response(
          JSON.stringify({ ok: true, app: 'sanctum', protocolVersion: 'v1' }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/bots')) {
        return new Response(JSON.stringify({ bots: [{ id: 'bot_1', name: 'Avi' }] }), {
          status: 200,
        });
      }
      if (url.endsWith('/v1/rooms')) {
        return new Response(JSON.stringify({ rooms: [] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const mcp = new SanctumMcpServer({
      baseUrl: 'http://127.0.0.1:8799',
      token: 'sanctum_sess_test',
      fetchFn: mockFetch,
    });

    const initResp = await mcp.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
    });
    expect((initResp?.result as { serverInfo?: { name: string } })?.serverInfo?.name).toBe(
      'sanctum-mcp',
    );

    const listResp = await mcp.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    });
    const tools = (listResp?.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((t) => t.name)).toContain('list_bots');
    expect(tools.map((t) => t.name)).toContain('list_rooms');
    expect(tools.map((t) => t.name)).not.toContain('approve_request');
    expect(tools.map((t) => t.name)).not.toContain('delete_secret');

    const botsResp = await mcp.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'list_bots', arguments: {} },
    });
    expect(JSON.stringify(botsResp?.result)).toContain('Avi');
    expect(calls).toContain('GET http://127.0.0.1:8799/v1/bots');

    const blockedResp = await mcp.handleJsonRpcMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'delete_secret', arguments: {} },
    });
    expect(blockedResp?.error?.message).toContain('Unknown or restricted MCP tool');
  });
});
