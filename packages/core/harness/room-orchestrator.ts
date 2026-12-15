import type { Bot, Message, RoomSummary, Run } from '@sanctum/contracts';
import { StorageError } from '../storage/index.js';
import type { AgentHarness } from './agent-harness.js';

export interface CreateRoomInput {
  readonly title: string;
  readonly participantBotIds: readonly string[];
  readonly maxTurnsPerMsg?: number;
  readonly maxPingPong?: number;
}

export interface UpdateRoomInput {
  readonly title?: string;
  readonly participantBotIds?: readonly string[];
}

export interface RoomDispatchResult {
  readonly userMessage: Message;
  readonly runs: readonly Run[];
}

export function extractMentionedBots(
  text: string,
  participants: readonly Bot[],
): Bot[] {
  if (!text.trim() || participants.length === 0) return [];
  const lower = text.toLowerCase();
  const matches: Array<{ bot: Bot; index: number }> = [];

  for (const bot of participants) {
    const token = `@${bot.name.toLowerCase()}`;
    const idx = lower.indexOf(token);
    if (idx === -1) continue;
    const afterChar = lower[idx + token.length];
    if (!afterChar || /[\s.,!?:;)\]]/.test(afterChar)) {
      matches.push({ bot, index: idx });
    }
  }

  return matches.sort((a, b) => a.index - b.index).map((m) => m.bot);
}

/**
 * Coordinates multi-bot room threads (`kind = 'room'`).
 * - Supports `@BotName` targeting or sequential participant/Chief ordering.
 * - Executes bots sequentially through `AgentHarness` (1 active inference baseline).
 * - Enforces `maxTurnsPerMsg` and `maxPingPong` loop breakers across bot handoffs.
 */
export class RoomOrchestrator {
  private readonly harness: AgentHarness;

  constructor(harness: AgentHarness) {
    this.harness = harness;
  }

  public listRooms(): RoomSummary[] {
    return this.harness.repos.threads.listRooms();
  }

  public getRoom(roomId: string): RoomSummary | null {
    const thread = this.harness.repos.threads.getById(roomId);
    if (!thread || thread.kind !== 'room') return null;
    const participantBotIds = this.harness.repos.threads.getParticipants(roomId);
    const msgs = this.harness.repos.messages.listByThread(roomId);
    const last = msgs[msgs.length - 1];
    return {
      ...thread,
      participantBotIds,
      lastMessagePreview: last ? last.contentMd.replace(/\s+/g, ' ').trim().slice(0, 100) : null,
    };
  }

  public createRoom(input: CreateRoomInput): RoomSummary {
    const title = input.title.trim();
    if (!title) {
      throw new StorageError('validation_error', 'Room title cannot be empty.');
    }
    const uniqueBotIds = [...new Set(input.participantBotIds.filter(Boolean))];
    if (uniqueBotIds.length < 2) {
      throw new StorageError(
        'validation_error',
        'A room must include at least 2 bots.',
      );
    }
    for (const botId of uniqueBotIds) {
      if (!this.harness.repos.bots.getById(botId)) {
        throw new StorageError('not_found', `Bot ${botId} not found.`);
      }
    }

    const thread = this.harness.repos.threads.create({
      kind: 'room',
      title,
      primaryBotId: null,
      maxTurnsPerMsg: input.maxTurnsPerMsg ?? 8,
      maxPingPong: input.maxPingPong ?? 2,
    });
    this.harness.repos.threads.setParticipants(thread.id, uniqueBotIds);
    return this.getRoom(thread.id)!;
  }

  public updateRoom(roomId: string, patch: UpdateRoomInput): RoomSummary | null {
    const existing = this.getRoom(roomId);
    if (!existing) return null;

    if (patch.title !== undefined) {
      const trimmed = patch.title.trim();
      if (!trimmed) {
        throw new StorageError('validation_error', 'Room title cannot be empty.');
      }
      this.harness.repos.threads.update(roomId, { title: trimmed });
    }

    if (patch.participantBotIds !== undefined) {
      const unique = [...new Set(patch.participantBotIds.filter(Boolean))];
      if (unique.length < 2) {
        throw new StorageError(
          'validation_error',
          'A room must include at least 2 bots.',
        );
      }
      for (const botId of unique) {
        if (!this.harness.repos.bots.getById(botId)) {
          throw new StorageError('not_found', `Bot ${botId} not found.`);
        }
      }
      this.harness.repos.threads.setParticipants(roomId, unique);
    }

    return this.getRoom(roomId);
  }

  public async deleteRoom(roomId: string): Promise<boolean> {
    const existing = this.getRoom(roomId);
    if (!existing) return false;
    await this.harness.stopActiveRunsForThread(roomId);
    return this.harness.repos.threads.delete(roomId);
  }

  public async dispatchRoomMessage(
    roomId: string,
    contentMd: string,
    signal?: AbortSignal,
  ): Promise<RoomDispatchResult> {
    const room = this.getRoom(roomId);
    if (!room) {
      throw new StorageError('not_found', `Room ${roomId} not found.`);
    }
    if (!contentMd.trim()) {
      throw new StorageError('validation_error', 'Room message cannot be empty.');
    }

    const participants = room.participantBotIds
      .map((id) => this.harness.repos.bots.getById(id))
      .filter((b): b is Bot => b !== null);
    if (participants.length === 0) {
      throw new StorageError('validation_error', 'Room has no active participant bots.');
    }

    const userMessage = this.harness.appendAndEmitUserMessage(roomId, contentMd);

    const mentioned = extractMentionedBots(contentMd, participants);
    const orderedInitial =
      mentioned.length > 0
        ? mentioned
        : [...participants].sort((a, b) => Number(b.isChiefOfStaff) - Number(a.isChiefOfStaff));

    const queue: Array<{ bot: Bot; prompt: string; tainted: boolean; fromBotId?: string }> =
      orderedInitial.map((bot) => ({
        bot,
        prompt: contentMd,
        tainted: false,
      }));

    const runs: Run[] = [];
    const maxTurns = room.maxTurnsPerMsg;
    const maxPingPong = room.maxPingPong;
    const pairCounts = new Map<string, number>();

    while (queue.length > 0 && runs.length < maxTurns) {
      if (signal?.aborted) break;
      const next = queue.shift()!;
      const handle = await this.harness.triggerBotTurnOnThread(
        next.bot.id,
        roomId,
        next.prompt,
        next.fromBotId ? 'handoff' : 'chat',
        next.tainted,
      );
      const finishedRun = await handle.done;
      runs.push(finishedRun);

      if (finishedRun.status !== 'completed') {
        continue;
      }

      // Inspect latest message authored by this bot in the room for @BotName handoffs
      const msgs = this.harness.repos.messages.listByThread(roomId);
      const lastBotMsg = [...msgs]
        .reverse()
        .find((m) => m.runId === finishedRun.id && m.senderBotId === next.bot.id);
      if (!lastBotMsg) continue;

      const peerTargets = extractMentionedBots(lastBotMsg.contentMd, participants).filter(
        (target) => target.id !== next.bot.id,
      );

      for (const peer of peerTargets) {
        if (runs.length + queue.length >= maxTurns) break;
        const pairKey = [next.bot.id, peer.id].sort().join('::');
        const seenCount = pairCounts.get(pairKey) ?? 0;
        if (seenCount >= maxPingPong) {
          continue;
        }
        pairCounts.set(pairKey, seenCount + 1);
        queue.push({
          bot: peer,
          prompt: lastBotMsg.contentMd,
          tainted: true,
          fromBotId: next.bot.id,
        });
      }
    }

    return { userMessage, runs };
  }
}
