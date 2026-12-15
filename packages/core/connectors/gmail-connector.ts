import type Database from 'better-sqlite3';
import type { HarnessTool, MailSource } from '../harness/index.js';
import { type SecretsVault, wrapUntrustedContent } from '../security/index.js';
import { StorageError, StorageRepositories } from '../storage/index.js';

export const GMAIL_TOOL_NAMES = [
  'gmail_list_messages',
  'gmail_read_message',
  'gmail_create_draft',
  'gmail_send_message',
] as const;

export interface GmailCredentials {
  readonly email: string;
  readonly appPassword: string;
  readonly imapHost: string;
  readonly imapPort: number;
  readonly smtpHost: string;
  readonly smtpPort: number;
}

export interface GmailMessageSummary {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly date: string;
  readonly snippet?: string;
}

export interface GmailMessageDetail extends GmailMessageSummary {
  readonly body: string;
}

export interface GmailTransport {
  listMessages(
    creds: GmailCredentials,
    opts: { folder?: string; limit?: number; query?: string },
  ): Promise<GmailMessageSummary[]>;
  readMessage(creds: GmailCredentials, messageId: string): Promise<GmailMessageDetail>;
  createDraft(
    creds: GmailCredentials,
    draft: { to: string; subject: string; body: string },
  ): Promise<{ draftId: string }>;
  sendMessage(
    creds: GmailCredentials,
    msg: { to: string; subject: string; body: string },
  ): Promise<{ messageId: string; sent: boolean }>;
}

export interface GmailConnectorOptions {
  readonly db: Database.Database;
  readonly secretsVault: SecretsVault;
  readonly transport?: GmailTransport;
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

const unconfiguredTransport: GmailTransport = {
  async listMessages() {
    throw new Error('Gmail IMAP/SMTP transport is not connected in offline mode.');
  },
  async readMessage() {
    throw new Error('Gmail IMAP/SMTP transport is not connected in offline mode.');
  },
  async createDraft() {
    throw new Error('Gmail IMAP/SMTP transport is not connected in offline mode.');
  },
  async sendMessage() {
    throw new Error('Gmail IMAP/SMTP transport is not connected in offline mode.');
  },
};

/**
 * Curated Gmail Built-In Connector (REQ-014):
 * - Exposes exactly 4 curated tools (`<= 6`).
 * - Resolves IMAP/SMTP app password via `SecretsVault` (`originDomain = 'gmail'`).
 * - Enforces per-bot opt-in (`bot_integrations`) + `allowed_tools_json`.
 * - `gmail_send_message` has `riskClass: 'send'` so it is gated by `allow_send_as_user` & taint!
 * - Read outputs are wrapped in `<untrusted_email_content>`.
 */
export class GmailConnector {
  private readonly repos: StorageRepositories;
  private readonly secretsVault: SecretsVault;
  private readonly transport: GmailTransport;

  constructor(options: GmailConnectorOptions) {
    this.repos = new StorageRepositories(options.db);
    this.secretsVault = options.secretsVault;
    this.transport = options.transport ?? unconfiguredTransport;
  }

  private async resolveCredentialsForBot(
    botId: string,
    integrationId: string,
    toolName: string,
  ): Promise<GmailCredentials> {
    const integration = this.repos.integrations.getById(integrationId);
    if (!integration || integration.provider !== 'gmail' || !integration.enabled) {
      throw new StorageError('forbidden', 'Gmail integration is not enabled.');
    }
    const grant = this.repos.botIntegrations.get(botId, integrationId);
    if (!grant) {
      throw new StorageError('forbidden', `Bot "${botId}" has not opted in to Gmail.`);
    }
    const allowed = parseAllowedTools(grant.allowedToolsJson);
    if (allowed && !allowed.has(toolName)) {
      throw new StorageError('forbidden', `Tool "${toolName}" is not allowed for bot "${botId}".`);
    }
    if (!integration.secretId) {
      throw new StorageError(
        'secret_grant_required',
        'Gmail integration has no app password secret linked.',
      );
    }

    const resolved = await this.secretsVault.resolveForInternalUse(
      botId,
      integration.secretId,
      'gmail',
    );
    const cfg = JSON.parse(integration.configJson || '{}') as Record<string, unknown>;
    const email =
      (typeof cfg.email === 'string' && cfg.email.trim()) ||
      resolved.metadata.username ||
      '';
    if (!email) {
      throw new StorageError('validation_error', 'Gmail integration requires an email address.');
    }

    return {
      email,
      appPassword: resolved.value,
      imapHost: typeof cfg.imapHost === 'string' ? cfg.imapHost : 'imap.gmail.com',
      imapPort: typeof cfg.imapPort === 'number' ? cfg.imapPort : 993,
      smtpHost: typeof cfg.smtpHost === 'string' ? cfg.smtpHost : 'smtp.gmail.com',
      smtpPort: typeof cfg.smtpPort === 'number' ? cfg.smtpPort : 465,
    };
  }

  public buildToolsForBot(botId: string, integrationId: string): HarnessTool[] {
    const integration = this.repos.integrations.getById(integrationId);
    if (!integration || integration.provider !== 'gmail' || !integration.enabled) {
      return [];
    }
    const grant = this.repos.botIntegrations.get(botId, integrationId);
    if (!grant) return [];
    const allowed = parseAllowedTools(grant.allowedToolsJson);

    const allTools: HarnessTool[] = [
      {
        name: 'gmail_list_messages',
        description: 'List recent Gmail messages from the inbox or a folder.',
        riskClass: 'read',
        untrustedOutput: 'email',
        parameters: {
          type: 'object',
          properties: {
            folder: { type: 'string' },
            limit: { type: 'number' },
            query: { type: 'string' },
          },
        },
        execute: async (args, ctx) => {
          const creds = await this.resolveCredentialsForBot(
            ctx.bot.id,
            integrationId,
            'gmail_list_messages',
          );
          const list = await this.transport.listMessages(creds, {
            folder: typeof args.folder === 'string' ? args.folder : 'INBOX',
            limit: typeof args.limit === 'number' ? args.limit : 20,
            query: typeof args.query === 'string' ? args.query : undefined,
          });
          return wrapUntrustedContent('email', `gmail:${creds.email}`, JSON.stringify(list));
        },
      },
      {
        name: 'gmail_read_message',
        description: 'Read a single Gmail message by ID.',
        riskClass: 'read',
        untrustedOutput: 'email',
        parameters: {
          type: 'object',
          properties: {
            messageId: { type: 'string' },
          },
          required: ['messageId'],
        },
        execute: async (args, ctx) => {
          const creds = await this.resolveCredentialsForBot(
            ctx.bot.id,
            integrationId,
            'gmail_read_message',
          );
          const messageId = String(args.messageId ?? '');
          const msg = await this.transport.readMessage(creds, messageId);
          return wrapUntrustedContent('email', `gmail:${msg.from}`, JSON.stringify(msg));
        },
      },
      {
        name: 'gmail_create_draft',
        description: 'Create an email draft in Gmail without sending it.',
        riskClass: 'app_write',
        parameters: {
          type: 'object',
          properties: {
            to: { type: 'string' },
            subject: { type: 'string' },
            body: { type: 'string' },
          },
          required: ['to', 'subject', 'body'],
        },
        execute: async (args, ctx) => {
          const creds = await this.resolveCredentialsForBot(
            ctx.bot.id,
            integrationId,
            'gmail_create_draft',
          );
          const result = await this.transport.createDraft(creds, {
            to: String(args.to ?? ''),
            subject: String(args.subject ?? ''),
            body: String(args.body ?? ''),
          });
          return JSON.stringify(result);
        },
      },
      {
        name: 'gmail_send_message',
        description: 'Send an email from your Gmail account (sends in your name).',
        riskClass: 'send',
        parameters: {
          type: 'object',
          properties: {
            to: { type: 'string' },
            subject: { type: 'string' },
            body: { type: 'string' },
          },
          required: ['to', 'subject', 'body'],
        },
        execute: async (args, ctx) => {
          const creds = await this.resolveCredentialsForBot(
            ctx.bot.id,
            integrationId,
            'gmail_send_message',
          );
          const result = await this.transport.sendMessage(creds, {
            to: String(args.to ?? ''),
            subject: String(args.subject ?? ''),
            body: String(args.body ?? ''),
          });
          return JSON.stringify(result);
        },
      },
    ];

    return allowed ? allTools.filter((t) => allowed.has(t.name)) : allTools;
  }

  /** Build a draft-only MailSource adapter for the Inbox Helper role (spec/09 §5.2). */
  public createMailSourceForBot(botId: string): MailSource | null {
    const grants = this.repos.botIntegrations.listByBot(botId);
    for (const grant of grants) {
      const integration = this.repos.integrations.getById(grant.integrationId);
      if (!integration || integration.provider !== 'gmail' || !integration.enabled) continue;
      const integrationId = integration.id;
      const cfg = JSON.parse(integration.configJson || '{}') as Record<string, unknown>;
      const userEmail = typeof cfg.email === 'string' ? cfg.email.trim() : undefined;
      return {
        userEmail,
        listUnread: async ({ sinceAt, limit }) => {
          const creds = await this.resolveCredentialsForBot(
            botId,
            integrationId,
            'gmail_list_messages',
          );
          const query = sinceAt ? `is:unread after:${sinceAt.slice(0, 10)}` : 'is:unread';
          return this.transport.listMessages(creds, { folder: 'INBOX', limit, query });
        },
        readMessage: async (messageId) => {
          const creds = await this.resolveCredentialsForBot(
            botId,
            integrationId,
            'gmail_read_message',
          );
          return this.transport.readMessage(creds, messageId);
        },
        listSent: async ({ limit }) => {
          const creds = await this.resolveCredentialsForBot(
            botId,
            integrationId,
            'gmail_list_messages',
          );
          const sent = await this.transport.listMessages(creds, {
            folder: '[Gmail]/Sent Mail',
            limit,
          });
          const out = [];
          for (const s of sent) {
            out.push(await this.transport.readMessage(creds, s.id));
          }
          return out;
        },
        createDraft: async ({ to, subject, body }) => {
          const creds = await this.resolveCredentialsForBot(
            botId,
            integrationId,
            'gmail_create_draft',
          );
          return this.transport.createDraft(creds, { to, subject, body });
        },
      };
    }
    return null;
  }
}
