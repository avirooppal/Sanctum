import type Database from 'better-sqlite3';
import type { HarnessTool } from '../harness/index.js';
import { type SecretsVault, wrapUntrustedContent } from '../security/index.js';
import { StorageError, StorageRepositories } from '../storage/index.js';

export const LINEAR_TOOL_NAMES = [
  'linear_list_issues',
  'linear_get_issue',
  'linear_create_issue',
  'linear_update_issue',
] as const;

export interface LinearConnectorOptions {
  readonly db: Database.Database;
  readonly secretsVault: SecretsVault;
  readonly fetchImpl?: typeof fetch;
  readonly endpointUrl?: string;
}

function parseAllowedTools(json: string | null | undefined): Set<string> | null {
  if (!json) return null;
  try {
    const parsed: unknown = JSON.parse(json);
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((s): s is string => typeof s === 'string'));
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Curated Linear Built-In Connector (REQ-014):
 * - Exposes exactly 4 curated tools (`<= 6`).
 * - Resolves API key via `SecretsVault` (`originDomain = 'linear'`).
 * - Enforces per-bot opt-in (`bot_integrations`) + `allowed_tools_json`.
 * - Wraps external read responses in `<untrusted_web_content>`.
 */
export class LinearConnector {
  private readonly repos: StorageRepositories;
  private readonly secretsVault: SecretsVault;
  private readonly fetchImpl: typeof fetch;
  private readonly endpointUrl: string;

  constructor(options: LinearConnectorOptions) {
    this.repos = new StorageRepositories(options.db);
    this.secretsVault = options.secretsVault;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.endpointUrl = options.endpointUrl ?? 'https://api.linear.app/graphql';
  }

  private async resolveApiKeyForBot(
    botId: string,
    integrationId: string,
    toolName: string,
  ): Promise<string> {
    const integration = this.repos.integrations.getById(integrationId);
    if (!integration || integration.provider !== 'linear' || !integration.enabled) {
      throw new StorageError('forbidden', 'Linear integration is not enabled.');
    }
    const grant = this.repos.botIntegrations.get(botId, integrationId);
    if (!grant) {
      throw new StorageError('forbidden', `Bot "${botId}" has not opted in to Linear.`);
    }
    const allowed = parseAllowedTools(grant.allowedToolsJson);
    if (allowed && !allowed.has(toolName)) {
      throw new StorageError('forbidden', `Tool "${toolName}" is not allowed for bot "${botId}".`);
    }
    if (!integration.secretId) {
      throw new StorageError('secret_grant_required', 'Linear integration has no API key linked.');
    }
    const resolved = await this.secretsVault.resolveForInternalUse(
      botId,
      integration.secretId,
      'linear',
    );
    return resolved.value;
  }

  private async graphqlRequest(
    apiKey: string,
    query: string,
    variables: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const res = await this.fetchImpl(this.endpointUrl, {
      method: 'POST',
      headers: {
        authorization: apiKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ query, variables }),
      signal,
    });
    if (!res.ok) {
      throw new Error(`Linear API error ${res.status}: ${await res.text()}`);
    }
    return res.json();
  }

  public buildToolsForBot(botId: string, integrationId: string): HarnessTool[] {
    const integration = this.repos.integrations.getById(integrationId);
    if (!integration || integration.provider !== 'linear' || !integration.enabled) {
      return [];
    }
    const grant = this.repos.botIntegrations.get(botId, integrationId);
    if (!grant) return [];
    const allowed = parseAllowedTools(grant.allowedToolsJson);

    const allTools: HarnessTool[] = [
      {
        name: 'linear_list_issues',
        description: 'List recent Linear issues, optionally filtered by team key.',
        riskClass: 'read',
        untrustedOutput: 'web',
        parameters: {
          type: 'object',
          properties: {
            first: { type: 'number' },
            teamKey: { type: 'string' },
          },
        },
        execute: async (args, ctx) => {
          const apiKey = await this.resolveApiKeyForBot(ctx.bot.id, integrationId, 'linear_list_issues');
          const first = typeof args.first === 'number' ? Math.min(50, Math.max(1, args.first)) : 20;
          const data = await this.graphqlRequest(
            apiKey,
            'query Issues($first: Int!) { issues(first: $first) { nodes { id identifier title state { name } } } }',
            { first, ...(typeof args.teamKey === 'string' ? { teamKey: args.teamKey } : {}) },
            ctx.signal,
          );
          return wrapUntrustedContent('web', 'linear:issues', JSON.stringify(data));
        },
      },
      {
        name: 'linear_get_issue',
        description: 'Fetch a single Linear issue by ID.',
        riskClass: 'read',
        untrustedOutput: 'web',
        parameters: {
          type: 'object',
          properties: {
            issueId: { type: 'string' },
          },
          required: ['issueId'],
        },
        execute: async (args, ctx) => {
          const apiKey = await this.resolveApiKeyForBot(ctx.bot.id, integrationId, 'linear_get_issue');
          const issueId = String(args.issueId ?? '');
          const data = await this.graphqlRequest(
            apiKey,
            'query Issue($id: String!) { issue(id: $id) { id identifier title description state { name } } }',
            { id: issueId },
            ctx.signal,
          );
          return wrapUntrustedContent('web', `linear:issue:${issueId}`, JSON.stringify(data));
        },
      },
      {
        name: 'linear_create_issue',
        description: 'Create a new Linear issue in a team.',
        riskClass: 'app_write',
        parameters: {
          type: 'object',
          properties: {
            teamId: { type: 'string' },
            title: { type: 'string' },
            description: { type: 'string' },
          },
          required: ['teamId', 'title'],
        },
        execute: async (args, ctx) => {
          const apiKey = await this.resolveApiKeyForBot(ctx.bot.id, integrationId, 'linear_create_issue');
          const data = await this.graphqlRequest(
            apiKey,
            'mutation IssueCreate($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier title } } }',
            {
              input: {
                teamId: String(args.teamId ?? ''),
                title: String(args.title ?? ''),
                ...(typeof args.description === 'string' ? { description: args.description } : {}),
              },
            },
            ctx.signal,
          );
          return JSON.stringify(data);
        },
      },
      {
        name: 'linear_update_issue',
        description: 'Update an existing Linear issue title, description, or state.',
        riskClass: 'app_write',
        parameters: {
          type: 'object',
          properties: {
            issueId: { type: 'string' },
            title: { type: 'string' },
            description: { type: 'string' },
            stateId: { type: 'string' },
          },
          required: ['issueId'],
        },
        execute: async (args, ctx) => {
          const apiKey = await this.resolveApiKeyForBot(ctx.bot.id, integrationId, 'linear_update_issue');
          const input: Record<string, unknown> = {};
          if (typeof args.title === 'string') input.title = args.title;
          if (typeof args.description === 'string') input.description = args.description;
          if (typeof args.stateId === 'string') input.stateId = args.stateId;
          const data = await this.graphqlRequest(
            apiKey,
            'mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue { id identifier title } } }',
            { id: String(args.issueId ?? ''), input },
            ctx.signal,
          );
          return JSON.stringify(data);
        },
      },
    ];

    return allowed ? allTools.filter((t) => allowed.has(t.name)) : allTools;
  }
}
