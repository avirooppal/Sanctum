# Sanctum Desktop — First-Time User Responsiveness & Ergonomics Test (1-Page Sheet)

**Participants:** 3–5 first-time users (no prior Sanctum coaching)  
**Environment:** Packaged release `Sanctum-Desktop.exe` on target Windows 11 PC, local Ollama model (`qwen3:1.7b` or default installed tier), dual monitors with mixed DPI (e.g. 100% + 125%) if available.  
**Session length:** ~12 minutes per participant. Do not coach unless stuck > 60 s (record any assist as a fail for that task).

---

## Pre-Test Setup (Facilitator)
1. Launch packaged `Sanctum-Desktop.exe` with a fresh profile (`--data-dir %TEMP%\sanctum_ut_<id>`).
2. Seed one long session (1,000 messages) and one sample workspace folder with 5–6 editable files + a ~250 KB `.txt` document.
3. Start screen + audio recording with participant consent.

---

## Tasks, Observations & Pass Criteria

| # | Task Prompt Given to User | What to Observe | Pass Criteria |
|---|---|---|---|
| **T1 (J1)** | "Open the long conversation, ask the assistant for a detailed 400-word explanation, and while it is still streaming, start typing your next follow-up question in the box." | Typing lag, dropped letters, cursor/focus jumping out of composer, chat scrolling away if they scroll up to read. | User types continuously with zero missed characters, zero focus loss, and rates typing feel >= 4/5 ("immediate"). |
| **T2 (J2)** | "Open a second chat side-by-side in Split View. Start a reply, then drag-resize the window smaller and snap it to the left half of the screen." | Window stutter, clipped send button or input box, overlapping headers, blank flashes during snap. | Zero clipped/unreachable controls, zero blank flashes, user completes snap and sees both panes cleanly without retrying. |
| **T3 (J3)** | "Open the right-hand Feed tab, then drag the Sanctum window from your primary monitor onto the second monitor (different zoom scale) and back." | Feed pane drifting outside its frame, overlapping the top header or chat divider, or lagging noticeably behind the window. | Feed aligns flush with its panel borders immediately after drop (no visible gap/overlap) and requires zero manual resize to fix. |
| **T4 (J4)** | "With the Feed tab still visible, press `Ctrl+K` to search, press `Escape`, open the model picker dropdown, and resize the window at the same time." | Native feed covering the search dialog or dropdown (airspace bleed), frozen clicks, or feed failing to reappear after closing dialogs. | Dialogs and dropdowns always render cleanly above the feed; feed reappears cleanly when dismissed; zero freezes. |
| **T5 (J5)** | "Attach the large text file to index it, open the Review Changes diff modal from the last edit, inspect 2 files, close it with `Escape`, then start a reply and hit Stop right away." | Modal failing to close with `Escape`, UI freezing while file indexes, or Stop button feeling unresponsive. | `Escape` closes Diff Review on first press; Stop halts generation promptly (< 1 s perceived) even while indexing; zero confusion or stuck states. |

---

## Post-Test 3-Question Debrief (2 min)
1. "Did any moment feel sluggish, laggy, or visually broken?" (Note exact task #.)
2. "Did you ever lose where your cursor or focus was?"
3. "On a 1–5 scale, how native and solid did the desktop app feel?"

**Overall Cohort Pass Bar:** >= 80% unassisted task completion across all 5 tasks, 0 critical visual/focus blockers, median responsiveness rating >= 4/5.
