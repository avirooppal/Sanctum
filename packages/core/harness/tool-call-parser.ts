import type { z } from 'zod';
import type { ToolCall } from '@sanctum/contracts';

export interface ToolSchemaSpec {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly zodSchema?: z.ZodType<Record<string, unknown>>;
}

export type ToolCallParseResult =
  | {
      readonly ok: true;
      readonly arguments: Record<string, unknown>;
      readonly repaired: boolean;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly schemaHint: string;
    };

/**
 * Extract the first balanced JSON object substring `{ ... }` from arbitrary text
 * (e.g., prose or markdown-fenced responses from small local models).
 */
function extractFirstJsonObject(input: string): string {
  const start = input.indexOf('{');
  if (start === -1) return input;

  let depth = 0;
  let inString: '"' | "'" | null = null;
  let escaped = false;

  for (let i = start; i < input.length; i++) {
    const ch = input[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escaped = true;
      continue;
    }
    if (inString) {
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return input.slice(start, i + 1);
      }
    }
  }

  // Truncated JSON: return from first `{` so bracket balancing can close it.
  return input.slice(start);
}

/**
 * Convert single-quoted JSON strings (`'foo'`) into double-quoted strings (`"foo"`),
 * leaving apostrophes inside double-quoted strings intact.
 */
function normalizeSingleQuotes(input: string): string {
  let out = '';
  let inDouble = false;
  let inSingle = false;
  let escaped = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (escaped) {
      if (inSingle && ch === "'") {
        out += "'";
      } else {
        out += '\\' + ch;
      }
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        out += '"';
        inSingle = false;
      } else if (ch === '"') {
        out += '\\"';
      } else {
        out += ch;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
    } else if (ch === "'") {
      inSingle = true;
      out += '"';
    } else {
      out += ch;
    }
  }
  if (escaped) out += '\\';
  return out;
}

/**
 * Balance unclosed `{` or `[` brackets at the end of a truncated JSON payload.
 */
function closeUnbalancedDelimiters(input: string): string {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if ((ch === '}' || ch === ']') && stack.length > 0 && stack[stack.length - 1] === ch) {
      stack.pop();
    }
  }

  let closed = input;
  if (inString) closed += '"';
  while (stack.length > 0) {
    closed += stack.pop();
  }
  return closed;
}

/**
 * Strip inline thinking/reasoning blocks emitted by local reasoning models
 * (`<think>...</think>`, unclosed `<think>...`, `<|thought|>...<|/thought|>`,
 * `[THINK]...[/THINK]`, `<reasoning>...</reasoning>`).
 */
export function stripThinkingTags(text: string): string {
  if (!text) return '';
  let out = text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<\|thought\|>[\s\S]*?<\|\/thought\|>/gi, '')
    .replace(/\[THINK\][\s\S]*?\[\/THINK\]/gi, '')
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '');
  // If prompt template injected an opening <think> tag, strip leading reasoning up to orphan </think>
  out = out.replace(/^[\s\S]*?<\/think>/i, '');
  // If truncated mid-thought (unclosed opening tag), strip from the opening tag to end
  out = out
    .replace(/<think>[\s\S]*$/gi, '')
    .replace(/<\|thought\|>[\s\S]*$/gi, '')
    .replace(/\[THINK\][\s\S]*$/gi, '')
    .replace(/<reasoning>[\s\S]*$/gi, '');
  return out.trim();
}

/**
 * Stateful streaming filter that suppresses `<think>...</think>` content from
 * streamed text deltas without leaking partial tags to the UI.
 */
export function createThinkingStreamFilter(): {
  push: (chunk: string) => string;
  flush: () => string;
} {
  let inThink = false;
  let carry = '';
  const OPEN_TAG = '<think>';
  const CLOSE_TAG = '</think>';

  return {
    push(chunk: string): string {
      carry += chunk;
      let emitted = '';
      while (carry.length > 0) {
        if (inThink) {
          const closeIdx = carry.toLowerCase().indexOf(CLOSE_TAG);
          if (closeIdx === -1) {
            // Keep only tail that could be a partial </think>
            carry = carry.slice(-(CLOSE_TAG.length - 1));
            break;
          }
          carry = carry.slice(closeIdx + CLOSE_TAG.length);
          inThink = false;
        } else {
          const openIdx = carry.toLowerCase().indexOf(OPEN_TAG);
          if (openIdx === -1) {
            const safeLen = Math.max(0, carry.length - (OPEN_TAG.length - 1));
            if (safeLen > 0) {
              emitted += carry.slice(0, safeLen);
              carry = carry.slice(safeLen);
            }
            break;
          }
          if (openIdx > 0) {
            emitted += carry.slice(0, openIdx);
          }
          carry = carry.slice(openIdx + OPEN_TAG.length);
          inThink = true;
        }
      }
      return emitted;
    },
    flush(): string {
      if (inThink) {
        carry = '';
        return '';
      }
      const rest = carry;
      carry = '';
      return rest;
    },
  };
}

/**
 * Shorten oversized tool results before injecting them into the LLM context
 * while preserving both head and tail and any outer `<untrusted_*_content>` closing tag.
 */
export function truncateToolResult(text: string, maxChars = 4000): string {
  if (text.length <= maxChars || maxChars < 200) return text;
  const closeMatch = /<\/untrusted_[a-z0-9_]*content>\s*$/i.exec(text);
  const closingTag = closeMatch ? `\n${closeMatch[0].trim()}` : '';
  const body = closeMatch ? text.slice(0, closeMatch.index) : text;
  const budget = Math.max(120, maxChars - closingTag.length - 48);
  const headLen = Math.floor(budget * 0.7);
  const tailLen = budget - headLen;
  const omitted = body.length - headLen - tailLen;
  if (omitted <= 0) return text;
  return `${body.slice(0, headLen)}\n... [truncated ${omitted} chars] ...\n${body.slice(-tailLen)}${closingTag}`;
}

/**
 * Tolerant JSON repair for small local model tool calls:
 * strips thinking blocks & markdown fences, extracts object wrapper, converts single quotes,
 * quotes unquoted keys, removes trailing commas, and closes truncated delimiters.
 */
export function repairJsonString(raw: string): string {
  let text = stripThinkingTags(raw).trim();

  // Strip ```json ... ``` or ``` ... ``` fences
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]) {
    text = fenceMatch[1].trim();
  }

  text = extractFirstJsonObject(text).trim();
  text = normalizeSingleQuotes(text);

  // Quote unquoted identifier keys: `{ foo: "bar", bar_2: 1 }` -> `{ "foo": "bar", "bar_2": 1 }`
  text = text.replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_-]*)(\s*:)/g, '$1"$2"$3');

  // Remove trailing commas before `}` or `]`
  text = text.replace(/,\s*([}\]])/g, '$1');

  text = closeUnbalancedDelimiters(text);
  // Second trailing-comma pass after closing
  text = text.replace(/,\s*([}\]])/g, '$1');

  return text;
}

interface JsonSchemaNode {
  type?: string;
  enum?: unknown[];
  required?: string[];
  properties?: Record<string, JsonSchemaNode>;
  items?: JsonSchemaNode;
  additionalProperties?: boolean;
}

function validateValueAgainstSchema(
  value: unknown,
  schema: JsonSchemaNode,
  pathLabel: string,
): string | null {
  if (value === undefined || value === null) return null;

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    if (!schema.enum.some((allowed) => Object.is(allowed, value))) {
      return `Argument "${pathLabel}" must be one of: ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}.`;
    }
  }

  if (schema.type) {
    const actual = Array.isArray(value) ? 'array' : typeof value;
    if (schema.type === 'integer') {
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        return `Argument "${pathLabel}" must be an integer.`;
      }
    } else if (schema.type !== actual) {
      return `Argument "${pathLabel}" must be of type ${schema.type} (got ${actual}).`;
    }
  }

  if (schema.type === 'array' && Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i += 1) {
      const err = validateValueAgainstSchema(value[i], schema.items, `${pathLabel}[${i}]`);
      if (err) return err;
    }
  }

  if (
    (schema.type === 'object' || schema.properties || schema.required) &&
    value &&
    typeof value === 'object' &&
    !Array.isArray(value)
  ) {
    const obj = value as Record<string, unknown>;
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const key of required) {
      if (!(key in obj) || obj[key] === undefined) {
        return `Missing required argument "${pathLabel ? `${pathLabel}.${key}` : key}".`;
      }
    }
    const props = schema.properties ?? {};
    for (const [key, propVal] of Object.entries(obj)) {
      const propSchema = props[key];
      const nextPath = pathLabel ? `${pathLabel}.${key}` : key;
      if (!propSchema) {
        if (schema.additionalProperties === false) {
          return `Unexpected argument "${nextPath}".`;
        }
        continue;
      }
      const err = validateValueAgainstSchema(propVal, propSchema, nextPath);
      if (err) return err;
    }
  }

  return null;
}

function validateAgainstJsonSchema(
  args: Record<string, unknown>,
  parameters: Record<string, unknown>,
): string | null {
  return validateValueAgainstSchema(args, parameters as JsonSchemaNode, '');
}

export function buildSchemaHint(schema: ToolSchemaSpec, error: string): string {
  return (
    `Tool "${schema.name}" arguments were invalid: ${error} ` +
    `Respond with valid JSON matching this schema: ${JSON.stringify(schema.parameters)}`
  );
}

/**
 * Parse, repair (if needed), and validate a model tool call against its schema.
 */
export function parseAndValidateToolCall(
  toolCall: ToolCall,
  schema: ToolSchemaSpec,
): ToolCallParseResult {
  let candidate: Record<string, unknown>;
  let repaired = false;

  if (toolCall.rawArguments !== undefined) {
    const trimmed = toolCall.rawArguments.trim();
    if (trimmed === '') {
      candidate = {};
    } else {
      try {
        const direct = JSON.parse(trimmed) as unknown;
        if (!direct || typeof direct !== 'object' || Array.isArray(direct)) {
          const err = 'Tool arguments must be a JSON object.';
          return { ok: false, error: err, schemaHint: buildSchemaHint(schema, err) };
        }
        candidate = direct as Record<string, unknown>;
      } catch {
        const repairedText = repairJsonString(trimmed);
        try {
          const parsed = JSON.parse(repairedText) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            const err = 'Repaired tool arguments must be a JSON object.';
            return { ok: false, error: err, schemaHint: buildSchemaHint(schema, err) };
          }
          candidate = parsed as Record<string, unknown>;
          repaired = true;
        } catch (parseErr) {
          const err = `Malformed JSON arguments: ${
            parseErr instanceof Error ? parseErr.message : String(parseErr)
          }`;
          return { ok: false, error: err, schemaHint: buildSchemaHint(schema, err) };
        }
      }
    }
  } else {
    candidate = toolCall.arguments ?? {};
  }

  if (schema.zodSchema) {
    const res = schema.zodSchema.safeParse(candidate);
    if (!res.success) {
      const err = res.error.issues
        .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
        .join('; ');
      return { ok: false, error: err, schemaHint: buildSchemaHint(schema, err) };
    }
    return { ok: true, arguments: res.data, repaired };
  }

  const jsonErr = validateAgainstJsonSchema(candidate, schema.parameters);
  if (jsonErr) {
    return { ok: false, error: jsonErr, schemaHint: buildSchemaHint(schema, jsonErr) };
  }

  return { ok: true, arguments: candidate, repaired };
}
