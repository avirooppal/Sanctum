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
 * Tolerant JSON repair for small local model tool calls:
 * strips markdown fences, extracts object wrapper, converts single quotes,
 * quotes unquoted keys, removes trailing commas, and closes truncated delimiters.
 */
export function repairJsonString(raw: string): string {
  let text = raw.trim();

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

function validateAgainstJsonSchema(
  args: Record<string, unknown>,
  parameters: Record<string, unknown>,
): string | null {
  const required = Array.isArray(parameters.required)
    ? (parameters.required as string[])
    : [];
  for (const key of required) {
    if (!(key in args) || args[key] === undefined) {
      return `Missing required argument "${key}".`;
    }
  }

  const props =
    parameters.properties && typeof parameters.properties === 'object'
      ? (parameters.properties as Record<string, { type?: string }>)
      : {};

  for (const [key, value] of Object.entries(args)) {
    const propSchema = props[key];
    if (!propSchema?.type || value === undefined || value === null) continue;
    const expected = propSchema.type;
    const actual = Array.isArray(value) ? 'array' : typeof value;
    if (expected === 'integer') {
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        return `Argument "${key}" must be an integer.`;
      }
    } else if (expected !== actual) {
      return `Argument "${key}" must be of type ${expected} (got ${actual}).`;
    }
  }

  return null;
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
