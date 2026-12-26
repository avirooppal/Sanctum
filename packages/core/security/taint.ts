export type UntrustedContentKind =
  | 'web'
  | 'email'
  | 'file'
  | 'mcp'
  | 'bot_message'
  | 'imported'
  | 'skill'
  | 'memory';

function sanitizeSourceAttr(source: string): string {
  return source
    .replace(/[\r\n\t]/g, ' ')
    .replace(/["<>]/g, '')
    .trim()
    .slice(0, 200) || 'unknown';
}

/**
 * Neutralize any attempt inside untrusted content to break out of
 * `<untrusted_<kind>_content>` delimiters.
 */
export function neutralizeDelimiterBreakout(text: string): string {
  return text.replace(
    /<(\/?)\s*(untrusted_[a-z0-9_]*content\b)/gi,
    (_match, slash: string, tag: string) => `&lt;${slash}${tag}`,
  );
}

/**
 * Wrap untrusted external/web/email/file/MCP/bot/imported content in explicit
 * prompt-injection boundary delimiters (05-security-privacy.md §4).
 */
export function wrapUntrustedContent(
  kind: UntrustedContentKind,
  source: string,
  text: string,
): string {
  const safeSource = sanitizeSourceAttr(source);
  const safeText = neutralizeDelimiterBreakout(text);
  const tag = `untrusted_${kind}_content`;
  return `<${tag} source="${safeSource}">\n${safeText}\n</${tag}>`;
}
