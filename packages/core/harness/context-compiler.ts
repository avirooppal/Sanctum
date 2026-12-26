import type {
  ChatMessage,
  ContextBreakdown,
  ContextSlotName,
  ContextSlotUsage,
  ModelProfileTier,
  RecalledMemoryRef,
} from '@sanctum/contracts';
import { estimateTokens } from '../storage/index.js';
import { wrapUntrustedContent } from '../security/index.js';

export interface ContextCompileInput {
  readonly runId: string;
  readonly threadId: string;
  readonly botId: string;
  readonly contextLimitTokens: number;
  readonly profileTier: ModelProfileTier;
  readonly systemBaseText: string;
  readonly userProfileItems: readonly {
    readonly id: string;
    readonly category: string;
    readonly content: string;
    readonly tainted?: boolean;
  }[];
  readonly botMemoryItems: readonly {
    readonly id: string;
    readonly category: string;
    readonly content: string;
    readonly score?: number;
    readonly tainted?: boolean;
  }[];
  readonly entityItems: readonly {
    readonly id: string;
    readonly name: string;
    readonly entityType: string;
    readonly summary: string;
    readonly relations?: readonly string[];
    readonly score?: number;
    readonly tainted?: boolean;
  }[];
  readonly rollingSummary?: {
    readonly text: string;
    readonly tainted: boolean;
  } | null;
  readonly ragWebBlocks?: readonly {
    readonly text: string;
    readonly tainted: boolean;
  }[];
  readonly recentMessages: readonly ChatMessage[];
}

export interface ContextCompileOutput {
  readonly messages: ChatMessage[];
  readonly breakdown: ContextBreakdown;
  readonly recalledItems: RecalledMemoryRef[];
}

function truncateToTokenBudget(text: string, maxTokens: number): { text: string; truncated: boolean } {
  if (maxTokens <= 0) return { text: '', truncated: text.length > 0 };
  const maxChars = maxTokens * 4;
  if (text.length <= maxChars) return { text, truncated: false };
  return {
    text: `${text.slice(0, Math.max(0, maxChars - 16))}\n[...truncated]`,
    truncated: true,
  };
}

/**
 * Deterministic ContextCompiler (REQ-054):
 * Allocates explicit token budgets per prompt slot, merges global/bot/thread scopes
 * in strict priority order, wraps tainted segments in `<untrusted_*_content>` delimiters,
 * rolls unused budget into `recent_turns`, and emits a persistable `ContextBreakdown`.
 */
export function compileContext(input: ContextCompileInput): ContextCompileOutput {
  const limit = Math.max(1024, input.contextLimitTokens);
  const completionReserve = Math.max(512, Math.floor(limit * 0.2));
  const promptBudget = Math.max(512, limit - completionReserve);

  const systemCap = input.profileTier === 'basic' ? 1200 : 1800;
  const allocated: Record<ContextSlotName, number> = {
    system: Math.min(systemCap, Math.floor(promptBudget * 0.22)),
    user_profile: Math.floor(promptBudget * 0.08),
    bot_memory: Math.floor(promptBudget * 0.12),
    entity_graph: Math.floor(promptBudget * 0.08),
    rolling_summary: Math.floor(promptBudget * 0.15),
    rag_web: Math.floor(promptBudget * 0.10),
    recent_turns: Math.floor(promptBudget * 0.25),
  };

  const slots: ContextSlotUsage[] = [];
  const recalledItems: RecalledMemoryRef[] = [];
  let unusedTokens = 0;

  // 1. System base prompt
  const sysTrim = truncateToTokenBudget(input.systemBaseText.trim(), allocated.system);
  const sysUsed = sysTrim.text ? estimateTokens(sysTrim.text) : 0;
  unusedTokens += Math.max(0, allocated.system - sysUsed);
  slots.push({
    slot: 'system',
    allocatedTokens: allocated.system,
    usedTokens: sysUsed,
    truncated: sysTrim.truncated,
    tainted: false,
    itemCount: sysTrim.text ? 1 : 0,
  });

  // 2. Global user profile
  const userProfileLines: string[] = [];
  let userProfileTokens = 0;
  let userProfileTruncated = false;
  let userProfileTainted = false;
  for (const item of input.userProfileItems) {
    const rawLine = `- [${item.category}] ${item.content}`;
    const line = item.tainted ? wrapUntrustedContent('memory', 'user-profile', rawLine) : rawLine;
    const cost = estimateTokens(line);
    if (userProfileTokens + cost > allocated.user_profile && userProfileLines.length > 0) {
      userProfileTruncated = true;
      break;
    }
    userProfileLines.push(line);
    userProfileTokens += cost;
    if (item.tainted) userProfileTainted = true;
    recalledItems.push({
      kind: 'user_profile',
      id: item.id,
      label: item.category,
      snippet: item.content.slice(0, 140),
      score: 1.0,
      tainted: Boolean(item.tainted),
    });
  }
  unusedTokens += Math.max(0, allocated.user_profile - userProfileTokens);
  slots.push({
    slot: 'user_profile',
    allocatedTokens: allocated.user_profile,
    usedTokens: userProfileTokens,
    truncated: userProfileTruncated,
    tainted: userProfileTainted,
    itemCount: userProfileLines.length,
  });

  // 3. Scoped bot memories
  const botMemoryLines: string[] = [];
  let botMemoryTokens = 0;
  let botMemoryTruncated = false;
  let botMemoryTainted = false;
  for (const item of input.botMemoryItems) {
    const rawLine = `- [${item.category}] ${item.content}`;
    const line = item.tainted ? wrapUntrustedContent('memory', 'bot-memory', rawLine) : rawLine;
    const cost = estimateTokens(line);
    if (botMemoryTokens + cost > allocated.bot_memory && botMemoryLines.length > 0) {
      botMemoryTruncated = true;
      break;
    }
    botMemoryLines.push(line);
    botMemoryTokens += cost;
    if (item.tainted) botMemoryTainted = true;
    recalledItems.push({
      kind: 'bot_memory',
      id: item.id,
      label: item.category,
      snippet: item.content.slice(0, 140),
      score: item.score ?? 0.5,
      tainted: Boolean(item.tainted),
    });
  }
  unusedTokens += Math.max(0, allocated.bot_memory - botMemoryTokens);
  slots.push({
    slot: 'bot_memory',
    allocatedTokens: allocated.bot_memory,
    usedTokens: botMemoryTokens,
    truncated: botMemoryTruncated,
    tainted: botMemoryTainted,
    itemCount: botMemoryLines.length,
  });

  // 4. Entity-relation graph
  const entityLines: string[] = [];
  let entityTokens = 0;
  let entityTruncated = false;
  let entityTainted = false;
  for (const ent of input.entityItems) {
    const relText =
      ent.relations && ent.relations.length > 0 ? ` (${ent.relations.slice(0, 3).join('; ')})` : '';
    const rawLine = `- ${ent.name} [${ent.entityType}]: ${ent.summary}${relText}`;
    const line = ent.tainted ? wrapUntrustedContent('memory', 'entity-graph', rawLine) : rawLine;
    const cost = estimateTokens(line);
    if (entityTokens + cost > allocated.entity_graph && entityLines.length > 0) {
      entityTruncated = true;
      break;
    }
    entityLines.push(line);
    entityTokens += cost;
    if (ent.tainted) entityTainted = true;
    recalledItems.push({
      kind: 'entity',
      id: ent.id,
      label: ent.name,
      snippet: ent.summary.slice(0, 140),
      score: ent.score ?? 0.5,
      tainted: Boolean(ent.tainted),
    });
  }
  unusedTokens += Math.max(0, allocated.entity_graph - entityTokens);
  slots.push({
    slot: 'entity_graph',
    allocatedTokens: allocated.entity_graph,
    usedTokens: entityTokens,
    truncated: entityTruncated,
    tainted: entityTainted,
    itemCount: entityLines.length,
  });

  // 5. Rolling summary
  let summarySection = '';
  let summaryTokens = 0;
  let summaryTruncated = false;
  const summaryTainted = Boolean(input.rollingSummary?.tainted);
  if (input.rollingSummary?.text?.trim()) {
    const trimmed = truncateToTokenBudget(input.rollingSummary.text.trim(), allocated.rolling_summary);
    summaryTruncated = trimmed.truncated;
    summarySection = summaryTainted
      ? wrapUntrustedContent('memory', 'rolling-summary', trimmed.text)
      : trimmed.text;
    summaryTokens = estimateTokens(summarySection);
  }
  unusedTokens += Math.max(0, allocated.rolling_summary - summaryTokens);
  slots.push({
    slot: 'rolling_summary',
    allocatedTokens: allocated.rolling_summary,
    usedTokens: summaryTokens,
    truncated: summaryTruncated,
    tainted: summaryTainted,
    itemCount: summarySection ? 1 : 0,
  });

  // 6. RAG / Web blocks
  const ragLines: string[] = [];
  let ragTokens = 0;
  let ragTruncated = false;
  let ragTainted = false;
  for (const blk of input.ragWebBlocks ?? []) {
    const text = blk.tainted ? wrapUntrustedContent('web', 'rag-web', blk.text) : blk.text;
    const cost = estimateTokens(text);
    if (ragTokens + cost > allocated.rag_web && ragLines.length > 0) {
      ragTruncated = true;
      break;
    }
    ragLines.push(text);
    ragTokens += cost;
    if (blk.tainted) ragTainted = true;
  }
  unusedTokens += Math.max(0, allocated.rag_web - ragTokens);
  slots.push({
    slot: 'rag_web',
    allocatedTokens: allocated.rag_web,
    usedTokens: ragTokens,
    truncated: ragTruncated,
    tainted: ragTainted,
    itemCount: ragLines.length,
  });

  // 7. Recent turns (absorbs all unused budget from earlier slots, always keeping >= 4 turns when possible)
  const effectiveRecentBudget = allocated.recent_turns + unusedTokens;
  const selectedRecent: ChatMessage[] = [];
  let recentTokens = 0;
  let recentTruncated = false;
  const minKeep = Math.min(4, input.recentMessages.length);

  for (let i = input.recentMessages.length - 1; i >= 0; i--) {
    const msg = input.recentMessages[i]!;
    const msgTokens = estimateTokens(msg.content) + (msg.images ? msg.images.length * 256 : 0);
    const keptCount = selectedRecent.length;
    if (recentTokens + msgTokens > effectiveRecentBudget && keptCount >= minKeep) {
      recentTruncated = true;
      break;
    }
    selectedRecent.unshift(msg);
    recentTokens += msgTokens;
  }
  slots.push({
    slot: 'recent_turns',
    allocatedTokens: effectiveRecentBudget,
    usedTokens: recentTokens,
    truncated: recentTruncated,
    tainted: false,
    itemCount: selectedRecent.length,
  });

  // Compose final system prompt in strict priority order
  const systemParts: string[] = [];
  if (sysTrim.text) systemParts.push(sysTrim.text);
  if (userProfileLines.length > 0) {
    systemParts.push(`## User Profile (Global)\n${userProfileLines.join('\n')}`);
  }
  if (botMemoryLines.length > 0) {
    systemParts.push(`## Relevant Bot Memory\n${botMemoryLines.join('\n')}`);
  }
  if (entityLines.length > 0) {
    systemParts.push(`## Known Entities & Relations\n${entityLines.join('\n')}`);
  }
  if (summarySection) {
    systemParts.push(`## Earlier conversation summary\n${summarySection}`);
  } else if (recentTruncated) {
    const omittedCount = Math.max(1, input.recentMessages.length - selectedRecent.length);
    systemParts.push(
      `## Earlier conversation summary\n(${omittedCount} earlier message${omittedCount === 1 ? '' : 's'} trimmed to fit the model context window.)`,
    );
  }
  if (ragLines.length > 0) {
    systemParts.push(`## Retrieved Context\n${ragLines.join('\n\n')}`);
  }

  const messages: ChatMessage[] = [
    { role: 'system', content: systemParts.join('\n\n') },
    ...selectedRecent,
  ];

  const totalUsedTokens = slots.reduce((acc, s) => acc + s.usedTokens, 0);
  const breakdown: ContextBreakdown = {
    runId: input.runId,
    threadId: input.threadId,
    botId: input.botId,
    contextLimitTokens: limit,
    totalUsedTokens,
    slots,
    recalledItems,
    createdAt: new Date().toISOString(),
  };

  return { messages, breakdown, recalledItems };
}
