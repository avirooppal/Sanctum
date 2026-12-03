# Sanctum Desktop — Agent Engineering Rules (`AGENTS.md`)

Read `state.md` first, then the spec files listed on your assigned ticket in `spec/07-implementation-plan.md`.

---

## 1. Hard Architectural & Folder Boundaries

Strict unidirectional dependency flow (enforced by `npm run lint`):
```text
apps/desktop/renderer (UI)
  -> packages/contracts (types, Zod schemas, Protocol v1 events)
apps/daemon -> packages/core/{harness,routines,security,connectors,importers,capabilities} (services)
  -> packages/core/{providers,computer,storage} (adapters)
  -> packages/contracts
```

- **Never** import Electron, Node `fs`/`child_process`, SQLite, or `packages/core/*` inside `apps/desktop/renderer`. Renderer communicates only via `preload` IPC (Named Pipe) and `127.0.0.1` HTTP/SSE using `packages/contracts`.
- **Never** import React, JSX, or CSS inside `packages/core` or `apps/daemon`.
- **Never** mix frontend and backend changes in one ticket.
- **Never** edit `state.md` unless you are the coordinating agent.
- **Never** modify `./reference/sanctum/` (read-only reference).

---

## 2. Security, Privacy & Local-Model Rules

1. **Zero Cloud / Zero Telemetry:** Reject any non-loopback model provider URL. No external CDN fonts, analytics, crash reporters, or background update checks.
2. **Single Enforcement Point:** Enforce all permissions, autonomy ceilings, taint checks, origin pinning, and egress policies in `apps/daemon` — never rely on renderer checks.
3. **Trusted Channel:** High-risk mutations (approvals, autonomy changes, `allow_send_as_user`, secrets, MCP/app registration, routines, Offline toggle, Global Stop) must fail with `403 trusted_channel_required` over HTTP and succeed only over the User-ACL Named Pipe.
4. **Secrets Never Touch the LLM:** Secret values must be DPAPI-encrypted, origin-pinned, injected blindly via `fill_secret`, masked in screenshots, and scrubbed (raw + URL-encoded + Base64) from all DOM reads, tool outputs, chats, and logs.
5. **Untrusted Data Taint:** Wrap all web, email, file, MCP, imported, and inter-bot text in `<untrusted_*_content>` delimiters and set `runs.tainted = 1`. Tainted runs always require approval for risky/outbound/memory actions.
6. **Local-Model Discipline:** Keep active tools `<= 10` per turn, validate/repair tool JSON (max 2 retries), enforce step caps (`10/16/24`) and 2x loop breaker, and never assume a discrete GPU (target baseline: 16 GB RAM CPU-only).

---

## 3. UI & Design Rules (Frontend Tickets Only)

- Follow `spec/06-ui-design.md` verbatim and inspect the ticket's named images in `./design-inspirations/` before coding.
- Use CSS custom properties from `06-ui-design.md` (Light & Dark parity, WCAG AA >= 4.5:1).
- Bundle `Inter` and `JetBrains Mono` locally (zero Google Fonts/CDN links). Use `design-inspirations/logo.jpg` for the Sanctum brand mark.
- **Forbidden:** purple/rainbow gradients, glassmorphism (`backdrop-filter: blur`), drop shadows on chat bubbles, nested cards-inside-cards, emoji as UI icons, copying DuskBot characters/logos, or developer-dashboard jargon in main views.
- Support keyboard navigation (`Tab`, `Esc`, `Ctrl+B`, `Ctrl+K`, `Ctrl+Alt+S`) and `@media (prefers-reduced-motion: reduce)`.

---

## 4. Standard Commands

*(Wired in `T-01`)*
- `npm run typecheck` — `tsc --noEmit` across all workspaces.
- `npm run lint` — ESLint + module-boundary validator.
- `npm test` — Offline unit & integration tests (`MockModelProvider` + `MockContainerRuntime`, 0 GPU/WSL2 required).
- `npm run test:e2e` — Offline Playwright Electron E2E suite.
- `npm run eval:mock` — 40-task tool-calling eval suite against `MockModelProvider`.
- `npm run package:win` — Per-user NSIS Windows installer build (`T-10`).

---

## 5. Verification Before Review

Every ticket must pass before moving to `in review`:
1. All acceptance criteria commands in `spec/07-implementation-plan.md` pass with output captured.
2. Zero new lint/type errors and zero boundary violations.
3. No secrets, temporary files, or edits to `reference/sanctum/` in `git status`.
