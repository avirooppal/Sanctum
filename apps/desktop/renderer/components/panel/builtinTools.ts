/**
 * Built-in tools (formerly shown as "Built in" skills). These are first-party
 * capabilities, not skills.sh skills, so they live in Bot Settings > Tools.
 * State reuses the bot_skills store via the generic setSkill route with
 * `tool:`-prefixed ids; a missing row means ON (default), an explicit row
 * with enabled=false means the user turned it off for this bot.
 */
export interface BuiltinToolDef {
  readonly skillId: string;
  readonly title: string;
  readonly desc: string;
}

export const BUILTIN_TOOLS: ReadonlyArray<BuiltinToolDef> = [
  // Ids kept identical to the former Skills-tab rows so an explicit OFF
  // choice made there carries over instead of resetting to default-on.
  {
    skillId: 'rag_vault',
    title: 'RAG Document Vault',
    desc: 'Search and cite your local documents privately.',
  },
  {
    skillId: 'ocr',
    title: 'Offline OCR',
    desc: 'Read text from images and scanned PDFs locally.',
  },
  {
    skillId: 'stt',
    title: 'Speech-to-Text',
    desc: 'Transcribe voice notes and audio recordings offline.',
  },
  {
    skillId: 'plan_mode',
    title: 'Plan Mode',
    desc: 'Draft a clear step-by-step plan before complex tasks.',
  },
];

export const LOCAL_SERVICE_TOOL_IDS = {
  web_search: 'tool:local_web_search',
  web_reading: 'tool:local_web_reading',
  sandbox: 'tool:local_sandbox',
} as const;

export type LocalServiceToolId = keyof typeof LOCAL_SERVICE_TOOL_IDS;

/** Every skillId that is a tool preference, never an added skill. */
export const TOOL_SKILL_IDS: ReadonlySet<string> = new Set<string>([
  ...BUILTIN_TOOLS.map((t) => t.skillId),
  ...Object.values(LOCAL_SERVICE_TOOL_IDS),
  // Legacy ids from when these lived under Skills (kept for count exclusion).
  'rag_vault',
  'rag',
  'ocr',
  'stt',
  'plan_mode',
]);

export function isToolEnabled(
  skills: ReadonlyArray<{ readonly skillId: string; readonly enabled: boolean }>,
  skillId: string,
): boolean {
  const match = skills.find((s) => s.skillId === skillId);
  return match ? match.enabled : true;
}
