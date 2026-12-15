# Sanctum Desktop — UI Design Specification (`06-ui-design.md`)

**Status:** Approved (all conflict recommendations and Sanctum logo finalized).
Single source of truth for visual design, tokens, layout, components, motion, and review rules.
Functional requirements live in [02-requirements.md](./02-requirements.md). Items marked **`[Inferred]`** are not directly depicted in `./design-inspirations/` and are derived to satisfy `00-brief.md` and `02-requirements.md`.

---

## 1. Inspiration Files Viewed

All 10 files in `./design-inspirations/` were opened and studied:
- `logo.jpg` — Official Sanctum brand mark (minimal black-line expressive eyes and smile on white) used for app icon, tray icon, onboarding, and default "Sanctum" bot avatar.
- `app-dark.webp` — Dark mode 2-pane chat, table, violet bot accent, floating pill header & composer, sidebar footer.
- `chat-echo.webp` — Light mode 2-pane chat, berry/magenta bot accent, `NEW` divider, inbox summary table, amber `Waiting for you` contact row.
- `chat-quill.webp` — Light mode 2-pane chat, purple bot accent, inline multiple-choice/approval card (`A`/`B`/`C`/`D` rows), blue unread dot.
- `chat-room.webp` — Light mode Room thread (`Shop standup`), neutral dark user bubble, per-bot avatar + colored name labels.
- `panel-overview.webp` — Light mode 3-pane layout with right Bot Panel (`Details | Computer | Advanced`), cobalt bot accent, code block, file card, Routine & Model/Usage summary cards.
- `panel-routines.webp` — Light mode 3-pane layout with right Bot Panel drilled into `< Routines`, accent-tinted pill toggles.
- `panel-memory.webp` — Light mode 2-column Settings sheet (`What it remembers`: toggle, note count, add note).
- `panel-permissions.webp` — Light mode 2-column Settings sheet (`Permissions`: plain-English toggles and soft pill dropdowns).
- `work.gif` — Light mode 3-pane live interaction showing `Computer` tab with dark-bezel bot screen (`Nova's screen`) and active typing composer.

---

## 2. Visual Conflicts & Recommended Direction

| Conflict | Options | Recommendation |
|---|---|---|
| **1. Right Bot Panel navigation** (`panel-overview.webp` / `work.gif` show 3 pills + `<` drill-down; `00-brief.md` lists 8 sections: Computer, Routines, Memory, Permissions, Instructions, Skills, Model, Usage) | **A:** Keep the 3-pill top bar (`Overview \| Computer \| Settings`). `Overview` shows `Routines`, `Memory`, `Model`, `Usage` cards with `<` drill-downs (`panel-routines.webp`); `Computer` shows live screen; `Settings` drills into `Permissions`, `Instructions`, `Skills` (`panel-permissions.webp`).<br>**B:** Cram 8 tabs into a scrollable strip or vertical rail in the 312px panel. | **Option A** — Preserves the calm whitespace of `panel-overview.webp` while keeping all 8 sections 1 click away. |
| **2. Accent color strategy** (`chat-echo.webp` berry, `chat-quill.webp` purple, `panel-overview.webp` cobalt, `app-dark.webp` violet, `chat-room.webp` neutral charcoal) | **A:** Curated 6-hue **per-bot accent** (flat solid fills only; applied to user bubble, send button, toggles, `NEW` divider, usage bar); neutral charcoal/white in Rooms.<br>**B:** Single global app accent everywhere. | **Option A** — Gives instant peripheral recognition of which bot you are texting without visual noise. |
| **3. Default theme** (8 light images vs. `app-dark.webp`) | **A:** Follow Windows system theme by default, with manual Light / Dark / System switch.<br>**B:** Force Light mode by default. | **Option A** — Both themes have full WCAG-AA token parity. |

---

## 3. Design Language Principles

1. **Calm Messenger, Zero Dashboard Chrome** (`chat-echo.webp`, `panel-overview.webp`, `app-dark.webp`): Pure flat canvases (`#FFFFFF` / `#1C1C1E`), soft neutral bubbles (`#EFEFF2` / `#28282B`), generous whitespace, no heavy borders, no glassmorphism, no gradients, no nested cards-inside-cards.
2. **Per-Bot Color Identity, Never Decorative Noise** (`chat-echo.webp`, `chat-quill.webp`, `panel-overview.webp`, `app-dark.webp`): One flat WCAG-AA accent color per bot tints only high-intent elements (user bubble, send button, toggles, `NEW` hairline, usage progress). Everything else stays monochrome neutral.
3. **Plain Words & Progressive Disclosure** (`panel-memory.webp`, `panel-permissions.webp`, `panel-routines.webp`): Labels read like human sentences ("What it remembers", "Before it acts", "Sending on your behalf", "Waiting for you"). Technical specs (model parameters, raw logs, MCP JSON) stay tucked behind drill-downs.
4. **Soft Floating Chrome Over Quiet Content** (`panel-overview.webp`, `app-dark.webp`, `work.gif`): The top-center bot pill and bottom composer float as full-radius (`9999px`) capsules with whisper-light borders/shadows, keeping the chat thread unobstructed.
5. **Urgency Uses Warm Amber, Never Loud Red Chrome** (`chat-echo.webp`, `chat-quill.webp`): A bot needing human input (`needs you`) uses warm amber text + an `8px` amber dot in the contact list, reserving red strictly for destructive actions and failure states.

---

## 4. Color Tokens (WCAG AA Verified)

All foreground/background pairs verified >= 4.5:1 (normal text).

### Surfaces & Text
| Token | Light | Dark | Contrast Check |
|---|---|---|---|
| `--bg-canvas` | `#FFFFFF` | `#1C1C1E` | Base chat & right panel |
| `--bg-sidebar` | `#F6F6F7` | `#18181A` | Left contact rail |
| `--bg-surface-subtle` | `#EFEFF2` | `#28282B` | Bot bubbles, pills, active rows |
| `--bg-surface-hover` | `#E6E6EB` | `#323236` | Hover state for neutral rows/buttons |
| `--bg-surface-elevated` | `#FFFFFF` | `#252528` | Floating header pill, composer, modals |
| `--border-hairline` | `#EAEAEF` | `#2C2C30` | Pane dividers, subtle card outlines |
| `--border-control` | `#DCDCE2` | `#3A3A40` | Inputs, composer ring, pill selects |
| `--text-primary` | `#1D1D1F` | `#F2F2F5` | **16.83:1** (L) / **15.23:1** (D) on canvas |
| `--text-on-bubble` | `#1D1D1F` | `#EAEAEF` | **14.67:1** (L) / **12.26:1** (D) on `--bg-surface-subtle` |
| `--text-secondary` | `#5C5C66` | `#A1A1AA` | **6.61:1** (L) / **6.64:1** (D) on canvas |
| `--text-muted` | `#63636D` | `#8E8E98` | **5.50:1** (L) / **5.46:1** (D) on sidebar |

### Semantic Status Tokens
| Token | Light | Dark | Usage & Contrast |
|---|---|---|---|
| `--status-needs-you` | `#9A5500` | `#F5A623` | `Waiting for you` text (**5.29:1** L / **8.75:1** D on sidebar) |
| `--status-needs-you-dot` | `#E08B1A` | `#F5A623` | `8px` attention dot (`chat-echo.webp`) |
| `--status-working` | `#1967D2` | `#60A5FA` | Working pulse dot / active indicator `[Inferred]` |
| `--status-success` | `#157347` | `#34D399` | Connected / healthy (**5.87:1** L / **8.85:1** D) `[Inferred]` |
| `--status-danger` | `#C62828` | `#F87171` | Failed / destructive / Stop (**5.62:1** L / **6.15:1** D) `[Inferred]` |
| `--status-offline` | `#63636D` | `#8E8E98` | Offline contact badge `[Inferred]` |

### Per-Bot Curated Accent Palette (White `#FFFFFF` Text on Fill)
| Accent Name | Light Fill (Contrast) | Dark Fill (Contrast) | Source |
|---|---|---|---|
| `cobalt` *(default)* | `#1967D2` (**5.37:1**) | `#2563EB` (**5.17:1**) | `panel-overview.webp`, `work.gif` |
| `berry` | `#BC1E6C` (**5.93:1**) | `#C62473` (**5.38:1**) | `chat-echo.webp`, `panel-routines.webp` |
| `violet` | `#6B35CE` (**6.94:1**) | `#7C52D8` (**5.18:1**) | `chat-quill.webp`, `app-dark.webp` |
| `emerald` | `#0F7652` (**5.62:1**) | `#0F7652` (**5.62:1**) | `chat-echo.webp` (Tally/Basil) `[Inferred hue tuned]` |
| `terracotta` | `#C0481D` (**5.02:1**) | `#C2410C` (**5.18:1**) | `chat-echo.webp` (Juno) `[Inferred hue tuned]` |
| `slate` | `#475569` (**7.58:1**) | `#475569` (**7.58:1**) | `chat-echo.webp` (Rivet) `[Inferred]` |
| `room-neutral` | `#1C1C1E` (**16.8:1**) | `#3A3A40` (**11.4:1**) | `chat-room.webp` |

---

## 5. Typography (Offline Bundled)

- **UI & Chat Font (`--font-sans`):** Bundled `Inter` variable `.woff2` (SIL OFL 1.1) -> fallback `'Segoe UI', system-ui, -apple-system, sans-serif`.
- **Code & Technical Font (`--font-mono`):** Bundled `JetBrains Mono` `.woff2` (SIL OFL 1.1) -> fallback `'Cascadia Code', Consolas, monospace`.

| Role | Size | Weight | Line Height | Tracking | Notes |
|---|---|---|---|---|---|
| Panel / Modal Title | `18px` | `600` | `24px` | `-0.015em` | Bot name in right panel, sheet titles |
| Section Heading | `14px` | `600` | `20px` | `-0.01em` | Card titles, table headers, approval prompt |
| Body / Chat Message | `14px` | `400` | `21px` | `0` | Primary reading size across chat & rows |
| Contact Name | `14px` | `500` | `19px` | `0` | `600` when active or unread |
| Secondary / Preview | `13px` | `400` | `18px` | `0` | Contact preview, routine schedule, hints |
| Caption / Group Label | `12px` | `500` | `16px` | `0` | Timestamps (`Today 4:20 PM`), section labels |
| Micro Badge (`NEW`) | `11px` | `600` | `14px` | `+0.06em` | Uppercase `NEW` divider, status pills |
| Code Block | `13px` | `400` | `20px` | `0` | `--font-mono`; tables use `font-variant-numeric: tabular-nums` |

---

## 6. Spacing, Grid, Radius, Borders & Elevation

- **Spacing Scale (`4px` base):** `4, 8, 12, 16, 20, 24, 32, 40` px.
- **Border Radius:**
  - `8px`: compact buttons, inline code, table row highlights.
  - `12px`: contact rows (`--radius-row`), inset code blocks, dropdown menus.
  - `14px`: right-panel cards (`--radius-card`), file cards, computer screen bezel.
  - `16px`: bot message bubbles, tables, approval cards, modal sheets.
  - `20px`: user message bubbles (`--radius-user-bubble`).
  - `9999px`: floating header pill, composer pill, circular icon buttons, toggles, option badges (`A`/`B`/`C`).
- **Borders:** `1px solid var(--border-hairline)` for pane dividers and white cards in light mode; **0px borders** on neutral bot bubbles (`--bg-surface-subtle`).
- **Elevation (Flat-first, no harsh drop shadows):**
  - `--shadow-pill` (floating bot header pill & composer): Light `0 2px 10px rgba(0, 0, 0, 0.06)`; Dark `0 2px 12px rgba(0, 0, 0, 0.35)`.
  - `--shadow-modal` (dialogs, settings sheet, top-center overlay `[Inferred]`): Light `0 12px 36px rgba(0, 0, 0, 0.12)`; Dark `0 12px 40px rgba(0, 0, 0, 0.55)`.

---

## 7. Layout & Window Resizing Behaviour

- **Default Window Size:** `1200 × 780` px; **Minimum Window Size:** `820 × 580` px `[Inferred]`.
- **Three-Pane Grid (`panel-overview.webp`, `panel-routines.webp`, `work.gif`):**
  1. **Left Contact Sidebar:** `252px` fixed (`min 220px`, `max 300px`, collapsible via `Ctrl+B`). Top row: right-aligned `32px` circular `Search` and `+` buttons (`16px` padding). Bottom row: `36px` circular Settings button + `Connect apps` pill button.
  2. **Center Chat Pane:** `1fr` (`min 440px`), chat content column max-width `680px` centered with `24px` horizontal padding. Top header bar (`44px`, `-webkit-app-region: drag`) holds the floating bot pill; the `.chat-stage` starts immediately beneath it with **no horizontal tab strip**, letting the custom chat background extend into the freed vertical space. Inside `.chat-stage`, the floating **Workspace Indicator Pill** + **History** button sit centered just below the bot name pill (`top: 8px`), while `.chat-scroll` begins clear below it (`margin-top: 44px; padding-top: 12px`) so messages are never covered by the floating pill at any scroll offset; floating composer pinned `16px` from bottom.
  3. **Right Bot Panel (Collapsible):** `316px` fixed (`min 280px`, `max 380px`, toggled by clicking the top-center bot pill or `×`).
- **Responsive Breakpoints `[Inferred]`:**
  - `>= 1060px`: All 3 panes sit side by side.
  - `820px – 1059px`: Opening the Right Bot Panel overlays the right edge of the Chat Pane (`--shadow-modal`) instead of squeezing chat below `440px`.

---

## 8. Components & All States

1. **Contact Row** (`app-dark.webp`, `chat-echo.webp`, `chat-quill.webp`):
   - Height `56px`, padding `8px 10px`, radius `12px`, `32px` geometric bot avatar + 2-line stack (name + single-line preview).
   - **States:** `idle` (neutral preview), `hover` (`--bg-surface-hover`), `selected` (`--bg-surface-subtle` + `600` name), `working` (subtle `8px` pulsing `--status-working` dot `[Inferred]`), `needs you` (amber `--status-needs-you` preview `"Waiting for you: ..."` + `8px` `--status-needs-you-dot` right dot), `failed` (`--status-danger` preview + `!` badge `[Inferred]`), `offline` (55% avatar opacity + muted `Offline` label `[Inferred]`), `unread` (`8px` cobalt dot).
2. **Message** (`app-dark.webp`, `panel-overview.webp`, `chat-room.webp`):
   - **User:** Right-aligned, max-width `72%`, `--bot-accent` fill (`--room-neutral` in Rooms), `#FFFFFF` text, `20px` radius, padding `10px 16px`.
   - **Bot:** Left-aligned, max-width `82%`, `--bg-surface-subtle` fill, `--text-on-bubble` text, `16px` radius, padding `12px 16px`. Consecutive bot blocks stack with `8px` gap; distinct turns use `20px` gap.
   - **Rich blocks:** Borderless rounded table (`16px` radius, `tabular-nums`), white inset code block (`12px` radius, copy button on hover `[Inferred]`), file card (`14px` radius, file icon + name + format + open/diff action), compact expandable **Tool Action Line** (1 calm `--bg-surface-subtle` pill/row per tool call showing monochrome Lucide icon + plain-English summary + status icon, expandable on click for scrubbed details, unified diff preview + 1-click **Undo** checkpoint button, or Recycle Bin receipt), **Source Links strip** (compact cited source chips under web-assisted replies), error bubble (soft danger tint + `Retry` / `Switch model` buttons `[Inferred]`).
3. **Approval Card** (`chat-quill.webp` + `[Inferred]` action buttons):
   - Inline left-aligned card (`--bg-surface-subtle`, `16px` radius, `16px` padding, max-width `460px`).
   - **Choice variant** (`chat-quill.webp`): Bold prompt + stacked rows with `24px` circular letter badges (`A`, `B`, `C`, `D` in `--bg-surface-hover`); hover highlights row.
   - **Risky-action variant `[Inferred]`:** Plain-English action headline (e.g., *"Send email to Order 1187"*), compact preview (recipient/subject/body or command), optional amber taint notice if triggered after untrusted content, and one-tap button row: primary `--bot-accent` (`Send` / `Approve`, or `--status-danger` for destructive delete), neutral `Edit`, ghost `Cancel`.
   - **Resolved state `[Inferred]`:** Collapses into a quiet 1-line receipt (*"Sent · 4:21 PM"* or *"Cancelled"*).
4. **Right Bot Panel** (`panel-overview.webp`, `panel-routines.webp`, `work.gif`):
   - Header: share/activity button + `×` close circle (`32px`), centered `48px` bot emblem, `18px` bot name, 3-pill segmented bar (`Overview | Computer | Settings`).
   - `Overview`: Stacked `14px`-radius cards (`1px solid --border-hairline`) for `Routines`, `Memory` (note count `>`), `Model & Usage` (dropdown + `4px` accent progress bar), and `Activity log >` `[Inferred]`. Clicking any card drills in with `< Back` header (`panel-routines.webp`).
   - `Settings` *(v1.4 grouped cards with `< Back` drill-downs; Superpowers screen removed; Voice chat hidden until `LAT-004`; Slack & Phone excluded)*:
     - **This bot:** `Name and role`, `Instructions`, `What it remembers`, `Skills` (`Built in` + `Added` from `skills.sh`), `Sessions` (5 workspace slots & History), `Chat background` — each row displays its current value at the right + chevron.
     - **Access:** `Tools` (connected Apps & MCP on/off switches + Local Services status list with `Ready`/`Unavailable` & 1-line fix/Start), `Permissions` (Chief of staff toggle, `"Ask before contacting other bots"`, Approval level selector + `"Apply to every chat"`, Command allowlist drill-down, `"Sending in my name"` policy + `"N of M used today"`), `Working folder` (`Private` or 1 chosen folder), `Backup model` (local fallback model, `Off` by default).
     - **Actions:** `Remove chief of staff` (chief only), `Duplicate bot`, `Delete all conversations`, `Delete bot`.
     - Global `Settings > Bots` holds default approval level, send policy, and working folder mode for new bots.
     - Chief of Staff bot is pinned at the top of `ContactSidebar` with a compact flat badge; delegations render in chat as compact expandable `ToolActionLine` rows (`"Asked Poh to ..."`) and the typing indicator shows who it is waiting on.
5. **Computer View with Take Control** (`work.gif` + `[Inferred]` controls):
   - Dark bezel (`#000000`, `14px` radius, `16:10` aspect ratio) streaming localhost noVNC viewport, caption (`Nova's screen`) + state pill (`Running` / `Paused — You have control` / `Asleep`).
   - **Controls `[Inferred]`:** Primary pill button **Take control** (switches to amber-accented **Hand back** banner while user drives mouse/keyboard and bot loop is paused), plus **Expand** (pop-out larger viewport) and **Restart**.
   - **Empty / Asleep state `[Inferred]`:** Quiet dark bezel with monochrome monitor icon + *"Nova's computer starts automatically when needed."* + **Start now** button.
6. **Routine Row** (`panel-routines.webp`):
   - Inside grouped `14px` white/elevated card, `1px` inner dividers, padding `12px 14px`: bold routine name, `13px` muted schedule (`Every 2 hours, 7 AM–11 PM`), right-aligned `40 × 22px` pill toggle (`--bot-accent` when on, `--border-control` when off). Clicking row opens edit sheet (schedule, keep-awake on AC, 12h catch-up, delete).
7. **Memory Note** (`panel-memory.webp` + `[Inferred]` note row):
   - Toggle row (`Let this bot use memory` / `Saves what matters`) + grouped list of notes. Each note row shows category pill (`Preference` / `Person` / `Fact`), note text (max 500 chars), provenance micro-label (`You` / `Learned` / `Imported`), and hover-revealed `Edit` + `Delete` icon buttons. Footer shows `N / 200 notes`.
8. **Glanceable Top-Center Overlay `[Inferred]`**:
   - Frameless, always-on-top `9999px` pill anchored `12px` below top-center of primary monitor (`--bg-surface-elevated`, `1px solid --border-hairline`, `--shadow-modal`, height `36px`, padding `0 12px`).
   - Displays active status (`Nova is working...`) or amber attention (`Quill needs a yes` + `8px` amber dot) + compact `Stop` (`■`) button. Click opens main window directly to that bot. Auto-hides when all bots are `idle`.
9. **Dialogs & Forms** (`panel-memory.webp`, `panel-permissions.webp` + `[Inferred]` modals):
   - Centered `16px`-radius modal (`--bg-surface-elevated`, `--shadow-modal`, backdrop `rgba(0,0,0,0.28)` in light / `rgba(0,0,0,0.55)` in dark).
   - **Inputs:** `38px` height, `10px` radius, `1px solid --border-control`, focus ring `2px solid var(--bot-accent)` (`2px` offset).
   - **Selects:** Soft pill button (`--bg-surface-subtle`, `9999px` radius, `Ask for approval v`).
   - **Empty / Loading / Error states `[Inferred]`:** Plain-English centered copy + single clear action button; subtle pulsing skeleton bars (`--bg-surface-subtle`) for loading; inline non-modal error banner with `Retry` (never raw stack traces).

---

## 9. Logo, Icons, Bot Emblems & Decoration

- **Official Sanctum Logo (`./design-inspirations/logo.jpg`):** Bundled locally for the Windows app icon (`.ico`), system tray icon, sidebar brand mark, and first-run onboarding hero. Render inside a `9px`-radius rounded square with `1px solid var(--border-hairline)` so its white ground frames cleanly in both Light and Dark themes. *(No default bot named "Sanctum" is created.)*
- **Icons:** `1.5px` stroke monochrome outline icons (`lucide-react`, `16px` in rows/buttons, `18px` in sidebar/nav). **Never use emoji as UI icons.**
- **Animated Bot Avatars (`./design-inspirations/avatars/`):** Bundled animated `.webp` avatars selectable when creating or editing any bot (`cat-playing`, `cat-sleeping`, `golden-retriever`, `toad`), framed in a rounded square with a subtle accent border. Animations play while visible in the viewport, **pause automatically when off-screen or window-hidden**, and render a **static first frame** when `@media (prefers-reduced-motion: reduce)` is active.
- **Unified Frameless Top Header:** Remove the native `"Sanctum Desktop"` titlebar text (`titleBarStyle: 'hidden'` + native window controls overlay) and lift the `"Sanctum"` brand row flush to the top of the window with zero empty gap.
- **Workspace Indicator (5 Slots Per Bot), Typing Indicator & Universal Search (`Ctrl+K`):**
  - Remove the browser-style tab bar and `+` button so the chat canvas & background fill that space. Center a compact floating capsule pill (`.workspace-pill`, `--bg-surface-elevated`, `1px solid var(--border-control)`, `--shadow-pill`, `9999px` radius — opaque so it remains readable over any custom background without glassmorphism or blur) just below the bot name pill, paired right beside the **History** circular/pill button (`History` icon).
  - **5 Fixed Slots (`1`–`5`):** Each slot is a `>= 24 × 24px` hit target displaying:
    - **Active slot:** filled rounded square (`14 × 14px`, `4px` radius) in `--bot-accent` (flat fill).
    - **Inactive used slot:** bright numeral `1`–`5` (`--text-primary`, weight `600`, `tabular-nums`).
    - **Inactive empty slot:** dim numeral `1`–`5` (`--text-muted`, subtle muted contrast).
    - **Non-color state markers:** a background working slot pulses gently (`sanctumPulse`, disabled under `prefers-reduced-motion: reduce`); an **unread reply** displays a tiny `5px` circle dot (`--status-working`); a slot **waiting for user approval (`needs you`)** displays a distinct rotated `6px` diamond badge (`--status-needs-you-dot`) so states differ by shape as well as color.
  - **Interactions & Accessibility:** Click switches (clicking an empty slot starts a new chat there); `Ctrl+1`–`Ctrl+5` jump directly to slots 1–5; mouse wheel over the pill cycles slots cleanly; hover or keyboard focus reveals a crisp tooltip (`role="tooltip"`) with chat title & status; right-click or `Shift+F10` opens slot menu (`Rename`, `Clear slot (move to history)`, `Delete chat...` with confirmation); opening a chat from History or `Ctrl+K` Search when all 5 slots are occupied opens a calm **Replace workspace slot (`1`–`5`)** dialog moving the displaced chat to History without deleting anything. Each slot keeps its own composer draft and scroll position; active slot (`1`–`5`) persists per bot across restarts. Clear visible `2px` `--bot-accent` `:focus-visible` rings, screen-reader `aria-label`s, and zero overlap with the `140 × 40` window controls overlay or overlay right panel at `820 × 580`.
  - Immediate inline typing indicator bubble (`--bg-surface-subtle`, 3 subtle pulsing dots; static dots under reduced motion) right after sending a prompt.
  - Universal `Ctrl+K` local search modal across all bots & conversations with `"My prompts only"` filter, showing bot, conversation title, date, and highlighted match; clicking opens the chat in its workspace slot (or asks which slot to use if all 5 are occupied) and jumps directly to the message.
- **Custom Chat Backgrounds (Global + Per-Bot Override):** Calm monochrome local SVG presets or locally stored user images with a dim/scrim overlay (`0%–80%`) guaranteeing >= 4.5:1 text contrast in both Light and Dark themes, live preview, and Reset. *(No purple/rainbow gradients or glassmorphism.)*

---

## 10. Animations & Reduced Motion

| Interaction | Duration | Easing | Properties |
|---|---|---|---|
| Hover / focus / active color | `120ms` | `ease-out` | `background-color`, `color`, `border-color` |
| Toggle switch thumb | `180ms` | `cubic-bezier(0.2, 0.8, 0.2, 1)` | `transform`, `background-color` |
| Right panel open / close | `220ms` | `cubic-bezier(0.2, 0.8, 0.2, 1)` | `transform`, `opacity` |
| Message & approval card enter | `180ms` | `cubic-bezier(0.16, 1, 0.3, 1)` | `opacity`, `translateY(6px -> 0)` |
| Modal / overlay enter | `160ms` | `cubic-bezier(0.16, 1, 0.3, 1)` | `opacity`, `scale(0.98 -> 1)` |
| Working status dot pulse `[Inferred]` | `1600ms` | `ease-in-out` infinite | `opacity` (`1 -> 0.35 -> 1`) |

- **Reduced Motion (`@media (prefers-reduced-motion: reduce)`):** All transitions and keyframes clamp to `0.01ms` (`animation: none`), keeping instant state clarity with zero spatial movement.

---

## 11. Reviewer Do / Don't Checklist

- **DO** use exact CSS custom properties from Section 4; verify every new text/fill pair is >= 4.5:1.
- **DO** keep bot bubbles borderless (`--bg-surface-subtle`) and user bubbles flat solid `--bot-accent` (`#FFFFFF` text).
- **DO** use plain English labels ("What it remembers", "Before it acts", "Waiting for you") and hide technical details behind drill-downs.
- **DO** bundle `Inter` and `JetBrains Mono` locally (zero external font/CDN network calls).
- **DO** enforce keyboard navigation (`Tab`, `Esc`, `Ctrl+B`, `Ctrl+K`, `Ctrl+Alt+S`) with visible `2px` focus rings.
- **DON'T** use purple/rainbow gradients, glassmorphism (`backdrop-filter: blur`), drop shadows on chat bubbles, or nested cards-inside-cards.
- **DON'T** use emoji as icons or copy DuskBot characters/logos.
- **DON'T** render red banners for routine approvals; use calm neutral cards and amber `needs you` indicators.
- **DON'T** expose raw JSON, stack traces, or model quant strings in the main chat view unless the user opens Advanced/Activity Log.

---

## 12. Uninstall, Cleanup & Data Deletion Screens (`[Inferred]`)

Same calm messenger language as the rest of the app. No developer jargon, no red-washed "danger" screens, no fake progress, no nested cards.

### 12.1 Entry & layout

- **Settings > Advanced** ends with a quiet **Danger-free but clear** card: *"Uninstall Sanctum"* and *"Delete all Sanctum data"*. Both open a full-screen sheet (`--bg-canvas`) with a sticky header (`Uninstall Sanctum` or `Delete all Sanctum data`), one plain sentence of explanation, and a footer with `Cancel` + primary action.
- The same sheet is used when Windows launches the uninstaller (`--uninstall-page`), so the user sees one design, not an NSIS dialog.
- Keyboard first: `Tab` through rows, `Space` toggles, `Esc` cancels before apply, visible `2px` focus rings. `820×580` minimum; scrollable checklist; footer actions never covered.
- Motion follows Section 10; progress rows use opacity/state changes, not spinning loaders; reduced motion collapses all transitions.

### 12.2 Checklist

| Element | Rule |
|---|---|
| Row | `56px` min height, `1px solid --border-hairline` divider (no card-in-card), `16px` horizontal padding, checkbox `>= 24×24px`, title `14px/600`, description `13px --text-secondary`, size right-aligned `13px --font-mono tabular-nums` (`--text-muted`). |
| Checked state | Checkbox fill `--bot-accent` with white check; row background stays canvas (no heavy tint). |
| Disabled / kept row | Reduced opacity only for the checkbox; title stays readable; inline reason `13px --text-secondary` (e.g., *"Installed on this PC before Sanctum — kept"*). |
| Group | Section label `12px/500 --text-muted` uppercase (`APP AND SYSTEM ENTRIES`, `YOUR DATA`, `KEPT (YOURS)`), `12px` top spacing. |
| Sizes | Human-readable (`12.4 MB`, `1.8 GB`); `—` if unknown, with a `Refresh` action. Never invent sizes. |
| Warning | One calm inline note (`--bg-surface-subtle`, `12px` radius, no red banner): *"Deleting files is not a secure wipe. Copies may remain in Windows restore points or backups."* |

Rows (exact groups in [08-uninstall-inventory.md](./08-uninstall-inventory.md#5-delete-all-vs-keep-data-selection)): **Sanctum app**, **Your bots, chats, memory & vault**, **Bot sandbox containers & images**, **Models Sanctum downloaded** (shows `0 B — none` today), **Components Sanctum installed**, **Caches, logs & crash reports**, **System entries**, and a non-checkbox **Kept (yours)** list.

**"Export a backup first"** is a secondary outline button above the rows, with a one-line hint (*"Recommended if you may come back"*). It is never the primary action and never blocks uninstall.

### 12.3 Apply & final report

- Primary action label is **"Remove selected"** (or **"Delete all Sanctum data"** for Settings). A plain-words confirmation sheet follows: *"This removes the selected items from this PC. Your working folders and backups stay."* / for data-only: *"Your bots, chats, memories, and vault will be gone. This cannot be undone."*
- Progress: each row moves through `Waiting` -> `Removing` -> `Removed` / `Kept` / `Could not remove`. A single quiet status line above the list (`Removing Sanctum app...`), no fake percentage.
- Final screen: three stacked groups with monochrome Lucide status icons (`Check`, `FolderOpen`, `AlertCircle`), exact paths in `13px --font-mono` with a `Copy` action, and plain reasons (`"In use — will be removed after you restart"`, `"Needs administrator"`, `"Your working folder"`).
- Footer: **"Close"** and **"Copy details"**; if anything is partial, **"Try again"** and **"Restart to finish"** (only when a resume job exists). Never a green "All clean" banner when `couldNotRemove` is non-empty.
- Secure-wipe disclaimer stays on the final screen, not hidden in Advanced.
- Kept items always show their exact path and a one-line reason, with a folder icon that opens Explorer. User backups/working folders are never listed under Removed.

### 12.4 Standalone cleanup tool

- Calm single-window scan report, not a wizard: header *"What I found"*, grouped rows with owner chips (`Sanctum`, `Already here`, `Yours`, `Windows`), sizes, and short reasons.
- Nothing is deleted until **"Delete selected"**; every row has a checkbox; pre-existing/user/Windows rows are disabled with the reason. Ambiguous items start unchecked.
- A visible **"Save a copy of my Sanctum data first"** action appears before any data row can be selected.
- Result uses the same three-group report and disclaimer as §12.3.

---

## 13. Unresolved Items & Assumptions Used

| Item | Assumption Used |
|---|---|
| `Connect apps` footer icons | Assumed monochrome/minimal local SVG icons for built-in connectors (GitHub, Linear, Gmail, MCP) bundled inside renderer assets — zero external brand CDNs. |
| Global Stop button placement in main window | Assumed accessible via `Ctrl+Alt+S`, in the top-center glanceable overlay, and as an inline stop square replacing the send button while a bot is actively streaming. |
| Uninstall sheet host | Assumed one full-screen in-app sheet reused by Settings, the NSIS `--uninstall-page` relaunch, and the cleanup tool; a native NSIS fallback page is allowed only when the app cannot launch. |
| Size estimates | Assumed scanner sizes are refreshed before apply and shown as estimates; unknown sizes render `—`, never a fabricated number. |
| Backup offer during uninstall | Assumed the existing `.sanctumbak` export runs before deletion; if the daemon is unhealthy, the button explains why instead of silently failing. |
| Cleanup tool selection defaults | Assumed proven Sanctum items may start checked, but ambiguous items start unchecked; pre-existing/user/Windows rows are always disabled. |
