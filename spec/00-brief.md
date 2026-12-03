# SANCTUM DESKTOP

A strictly local, private Windows desktop app where AI helpers live as contacts. Make a bot, give it a job in plain words, and text it like a friend. It works on a computer of its own, learns how you like things done, and stops to ask when something needs a person. It runs only on local models; bots, chats and files stay on your machine. It is a port of Sanctum, my local AI workspace and agent harness.

# Functionalities:

1. Bots as contacts: create a bot with a name, job, instructions, skills, model and permission level. Switching model keeps its chats, files and memory. A per-bot voice is a later item, local only.
   Example: "Make Nova, who tracks competitor prices."
2. Own computer: a browser and desktop per bot. Watch live, take the mouse for a sign-in or captcha, hand it back. The bot is paused while I have control.
   Example: Nova hits a login page, asks me to take over, then continues.
3. Routines: once, daily on chosen weekdays, every N minutes or hours inside a time window, cron, app event or webhook. Optionally keep a plugged-in PC awake before a due run, and catch up missed runs within a set limit (suggest 12 hours). Created by asking in chat; editable in a list. Define what happens if the PC was asleep.
   Example: "Every weekday at 8, summarize my unread GitHub issues."
4. Approvals: questions and risky steps (send, buy, delete, run, publish) arrive as one-tap cards. Autonomy is set per bot, from ask-first to full access. Sending in my name has its own separate setting. Real questions and missing sign-ins always reach me.
   Example: Quill drafts an email and shows Send / Edit / Cancel.
5. Memory: each bot keeps notes on my preferences and who is who. I can read, edit and delete every note.
   Example: "Always give prices in INR" is remembered next week.
6. Rooms: several bots share a thread and hand work to each other, with loop and turn limits. I step in when one needs a yes.
   Example: a research bot passes findings to a writing bot.
7. Apps: GitHub, Notion, Linear, Stripe, Airtable, Todoist, Trello, ClickUp, HubSpot, Jira, Shopify, Cloudflare and Gmail (app password) on my own account; any MCP server by URL or command; and later Composio. All opt-in, and I choose which bots may use each. Later: reuse my existing MCP servers and skills, and expose this app as a local MCP server.
   Example: "Open a Linear ticket for this bug."
8. Secrets: save a login once; the app fills it in and the model never sees it. Optional 1Password.
   Example: a bot signs in to a shop without the password appearing in prompts, chats, logs or screenshots.
9. Move in: import bots from OpenClaw, Hermes Agent and Grok bot, or from ChatGPT and Claude using one export prompt whose answer I paste in.
   Example: paste ChatGPT's answer and get a bot with those memories.
10. Glanceable status: a top-center overlay and tray icon show who is working and who needs me.
    Example: "Quill needs a yes" while I am in another app.
11. Everything Sanctum already does, as listed in the audit.

# Features:

- Layout: contact list on the left, chat in the middle, collapsible bot panel on the right (Computer, Routines, Memory, Permissions, Instructions, Skills, Model, Usage).
- Feel: a calm messaging app, not a developer dashboard. Plain words; technical detail hidden until asked for.
- Chat renders tables, code, files, approval cards and live progress.
- Each contact shows idle, working, needs you, failed or offline.
- First run: check hardware, find or install a local model runtime, pick a model that fits, make the first bot.
- A global Stop shortcut that halts any bot at once.
- An activity log of every action each bot took.
- Light and dark themes, keyboard navigation, readable contrast. Designed empty, loading and error states.
- Encrypted backup and restore in one file, with a password of at least 12 characters.
- Visual design comes only from ./spec/06-ui-design.md.

# Tech Stack

- Reuse Sanctum's stack and code where the audit shows it is sound. Justify any replacement.
- If there is no strong reason otherwise: Electron + React + TypeScript for the app, a local background service for bots and routines, SQLite for storage.
- Models: Ollama and LM Studio, behind one small interface that also accepts a local OpenAI-compatible endpoint.
- Bot computers: one Linux container per bot on WSL2 (Docker or Podman), unless a test shows a better option.
- Secrets: Windows DPAPI or Credential Manager for keys.

# More context for building the app

- Inspiration: https://github.com/DuskBotAI/duskbot. 
- Out of scope for now: phone app, cloud hosting, remote server, relay or tunnels, accounts, and bots controlling my own real desktop.
- Privacy rules: no cloud models, no telemetry, no account. No network traffic except what a bot's task or an enabled integration needs, plus downloads I approve. Services listen on localhost only; webhooks stay local unless I choose to expose them.
- Treat web pages, emails, files and other bots' messages as untrusted data that cannot grant permissions.
- Local models are weaker than cloud ones: use small tool sets, validated tool calls, retries, step limits, and ask me when stuck. State minimum and recommended hardware, including how many bots can run at once.
- Platform: Windows 10 and 11, including Home.
