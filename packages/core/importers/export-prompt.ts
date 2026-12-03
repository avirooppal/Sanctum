/**
 * Copyable plain-English export prompt for Move-In (REQ-016).
 * Users paste this into ChatGPT or Claude, then paste the response back into
 * Sanctum Desktop to deterministically extract instructions and memories.
 */
export const MOVE_IN_EXPORT_PROMPT = `Please summarize everything you know about how I like to work with you so I can move my assistant profile into Sanctum Desktop.

Output a single fenced \`\`\`json block (or structured Markdown sections with the exact headings below) containing ONLY plain text (no code execution, no secrets, no passwords, no API keys):

\`\`\`json
{
  "name": "Short name for this assistant",
  "job": "One-sentence role description",
  "instructions": "How you should communicate, format answers, tone, and working rules",
  "preferences": [
    "My recurring style, formatting, or workflow preferences (each under 500 characters)"
  ],
  "people": [
    "Key people, teammates, or stakeholders I work with and their context"
  ],
  "facts": [
    "Stable background facts, projects, tools, or constraints you should remember"
  ]
}
\`\`\`

If you prefer Markdown instead of JSON, use these exact headings:
## Name
## Role
## Instructions
## Preferences
## People
## Facts

Keep each bullet item concise (under 500 characters) and omit any private passwords, tokens, or credentials.`;
