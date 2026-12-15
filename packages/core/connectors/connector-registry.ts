import type Database from 'better-sqlite3';
import type { IntegrationProvider } from '@sanctum/contracts';
import { MAX_ACTIVE_TOOLS_PER_TURN, type HarnessTool } from '../harness/index.js';
import type { SecretsVault } from '../security/index.js';
import { StorageRepositories } from '../storage/index.js';
import { GitHubConnector, GITHUB_TOOL_NAMES } from './github-connector.js';
import { LinearConnector, LINEAR_TOOL_NAMES } from './linear-connector.js';
import { GmailConnector, GMAIL_TOOL_NAMES, type GmailTransport } from './gmail-connector.js';
import type { McpClientManager } from './mcp-client.js';

export const MAX_TOOLS_PER_BUILTIN_APP = 6;

export interface ConnectorRegistryOptions {
  readonly db: Database.Database;
  readonly secretsVault: SecretsVault;
  readonly mcpManager?: McpClientManager;
  readonly githubFetch?: typeof fetch;
  readonly githubApiBaseUrl?: string;
  readonly linearFetch?: typeof fetch;
  readonly linearEndpointUrl?: string;
  readonly gmailTransport?: GmailTransport;
}

/**
 * Unified Connector Registry resolving all enabled built-in app tools (GitHub, Linear, Gmail)
 * and opted-in MCP server tools for a specific `botId`, enforcing per-bot opt-in and
 * the local-model active tool budget (`<= 10`).
 */
export class ConnectorRegistry {
  public readonly github: GitHubConnector;
  public readonly linear: LinearConnector;
  public readonly gmail: GmailConnector;
  public readonly mcpManager?: McpClientManager;

  private readonly repos: StorageRepositories;

  constructor(options: ConnectorRegistryOptions) {
    this.repos = new StorageRepositories(options.db);
    this.mcpManager = options.mcpManager;
    this.github = new GitHubConnector({
      db: options.db,
      secretsVault: options.secretsVault,
      fetchImpl: options.githubFetch,
      apiBaseUrl: options.githubApiBaseUrl,
    });
    this.linear = new LinearConnector({
      db: options.db,
      secretsVault: options.secretsVault,
      fetchImpl: options.linearFetch,
      endpointUrl: options.linearEndpointUrl,
    });
    this.gmail = new GmailConnector({
      db: options.db,
      secretsVault: options.secretsVault,
      transport: options.gmailTransport,
    });
  }

  public static getCuratedToolNames(
    provider: Exclude<IntegrationProvider, 'mcp'>,
  ): readonly string[] {
    switch (provider) {
      case 'github':
        return GITHUB_TOOL_NAMES;
      case 'linear':
        return LINEAR_TOOL_NAMES;
      case 'gmail':
        return GMAIL_TOOL_NAMES;
    }
  }

  public async resolveToolsForBot(
    botId: string,
    maxTools: number = MAX_ACTIVE_TOOLS_PER_TURN,
    signal?: AbortSignal,
  ): Promise<HarnessTool[]> {
    const budget = Math.max(0, Math.min(MAX_ACTIVE_TOOLS_PER_TURN, maxTools));
    if (budget === 0) return [];

    const grants = this.repos.botIntegrations.listByBot(botId);
    const resolved: HarnessTool[] = [];

    for (const grant of grants) {
      if (resolved.length >= budget) break;
      const integration = this.repos.integrations.getById(grant.integrationId);
      if (!integration || !integration.enabled) continue;

      if (integration.kind === 'builtin_app') {
        let appTools: HarnessTool[] = [];
        if (integration.provider === 'github') {
          appTools = this.github.buildToolsForBot(botId, integration.id);
        } else if (integration.provider === 'linear') {
          appTools = this.linear.buildToolsForBot(botId, integration.id);
        } else if (integration.provider === 'gmail') {
          appTools = this.gmail.buildToolsForBot(botId, integration.id);
        }
        for (const t of appTools) {
          if (resolved.length >= budget) break;
          resolved.push({
            ...t,
            powerId: 'apps_mcp',
            integrationId: integration.id,
          });
        }
      } else if (
        (integration.kind === 'mcp_stdio' || integration.kind === 'mcp_url') &&
        this.mcpManager
      ) {
        let mcpTools: Awaited<ReturnType<McpClientManager['listToolsForBot']>> = [];
        try {
          mcpTools = await this.mcpManager.listToolsForBot(botId, integration.id, signal);
        } catch {
          // Isolate broken/unreachable MCP servers so the bot can still respond with other tools.
          continue;
        }
        const mcpManager = this.mcpManager;
        const serverSlug =
          integration.name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '_')
            .replace(/^_+|_+$/g, '')
            .slice(0, 20) || integration.id.slice(0, 8);
        for (const descriptor of mcpTools) {
          if (resolved.length >= budget) break;
          const cleanTool = descriptor.name.replace(/[^a-zA-Z0-9_-]/g, '_');
          const toolName = `mcp_${serverSlug}_${cleanTool}`.slice(0, 64);
          resolved.push({
            name: toolName,
            powerId: 'apps_mcp',
            integrationId: integration.id,
            description: descriptor.description,
            parameters: descriptor.inputSchema,
            riskClass: 'app_write',
            untrustedOutput: 'mcp',
            execute: async (args, ctx) => {
              const res = await mcpManager.callToolForBot(
                ctx.bot.id,
                integration.id,
                descriptor.name,
                args,
                ctx.signal,
              );
              return res.content;
            },
          });
        }
      }
    }

    return resolved.slice(0, budget);
  }
}
