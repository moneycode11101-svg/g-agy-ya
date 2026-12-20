<div align="center">
  <img src="assets/icon.png" alt="g-agy-ya (제제이야)" width="92" />
  <h1>g-agy-ya · 제제이야</h1>
  <p><strong>One open-source desktop workspace for Antigravity, Claude Code, Codex, and Pi.</strong></p>
  <p>
    File-backed workflow routing, isolated multi-account sessions, live Session X-Ray, and infinite split panes.<br />
    Runs locally on your machine with zero telemetry.
  </p>
  <p>
    <a href="https://github.com/moneycode11101-svg/g-agy-ya/releases/tag/v0.4.0"><img src="https://img.shields.io/badge/version-v0.4.0-6554c0?style=flat-square" alt="v0.4.0" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-2563eb?style=flat-square" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/telemetry-none-16a34a?style=flat-square" alt="Zero telemetry" />
    <img src="https://img.shields.io/badge/tests-485%20passing-0f766e?style=flat-square" alt="485 tests passing" />
  </p>
  <p>
    <a href="README.md">한국어</a> ·
    <a href="#quick-start">Quick start</a> ·
    <a href="#workflow-hub">Workflow Hub</a> ·
    <a href="#pi-and-accounts">4 Engines &amp; Pi</a> ·
    <a href="#session-xray">Session X-Ray</a> ·
    <a href="CHANGELOG.md">Changelog (KO)</a>
  </p>
</div>

<br />

<img src="docs/demos/split-workspace.gif" alt="Infinite split-pane workspace with agent chats, embedded browser, and terminal" width="100%" />

<br />

## At a glance

| Pillar | What it unlocks |
| --- | --- |
| **Workflow Hub (`⌘⇧L`)** | Define team rules, working folders, and model fallback chains in real `~/.gemini/config/workflows/*.md` files and switch per chat |
| **4 Engines + Account Isolation** | Run **Antigravity, Claude Code, Codex, and Pi** side by side with isolated `CODEX_HOME` profiles and OS-keychain Pi logins |
| **Read-Only Lead & Delegation** | Dedicated **Read-Only Neon Orchestrator** (blocks direct edits/shell) + 8 built-in worker roles + custom agent-ID routing |
| **Session X-Ray & Recovery** | Flat right-hand X-Ray inspector for recorded system prompts, Context Waffle breakdown, live `.runs` worker logs, auto-compaction & limit resume |
| **Quiet Split UI & Extensions** | ActivityRail, 2-row composer, embedded browser, PTY terminal, Git diff/worktrees, artifacts, and **Extensions Hub (`⌘⇧P`)** |

---

<a id="quick-start"></a>

## Quick start

Install Node.js **22+** (**22.19+** for Pi), `python3` (for the embedded PTY terminal), and at least one supported engine.

```bash
git clone https://github.com/moneycode11101-svg/g-agy-ya.git
cd g-agy-ya
npm install && npm start
```

| Engine | Install / Auth |
| --- | --- |
| **Antigravity** | `agy` (uses official CLI login) |
| **Claude Code** | `npm install -g @anthropic-ai/claude-code` |
| **OpenAI Codex** | `npm install -g @openai/codex` (per-profile `CODEX_HOME` isolation) |
| **Pi SDK (1.10.0)** | `npm install -g @earendil-works/pi-coding-agent` (direct ChatGPT subscription login in-app) |

<details>
<summary><strong>Account isolation · Message queue · Local Pi media setup</strong></summary>

#### Multi-account isolation
- Open **Account Management** from the bottom of the sidebar to configure engines, profiles, working folders, and send shortcuts. Profile names start with an ASCII letter or digit and accept up to 32 letters, digits, `_`, or `-`.
- **Codex** isolates each managed profile under `~/.codex-workers/<name>` as its own `CODEX_HOME`, while preserving existing default-home conversations.
- **Pi** signs in directly with your ChatGPT subscription, encrypts credentials with OS keychain storage, and separates transcripts per account. (Complete any other sign-in using port `1455` first.)
- Select an account per tab above the composer; the first sent message locks the profile to that tab. Use separate Git worktrees for concurrent edits in the same repo.

#### Follow-up queue
- **Queue** mode dispatches one follow-up message after each finished reply.
- While a turn is streaming, press `⌘Enter` (or `⌘⇧Enter` if `⌘Enter` is your send key) to enqueue immediately. Drafts and queues live for the current app session.

#### Optional Pi video & audio inspection (`mm-pi-media`)
- Install the local `mm-pi-media` extension via `pi install /path/to/mm/pi-media` alongside `ffmpeg` and `ffprobe`, then verify status under **Account Management → Security & Tools**.
- Attach a clip inside your working directory to use `video_read` (sampled frames) and `audio_read` (source audio) for timeline or lip-sync checks. Specify a time range for longer clips.

</details>

---

<a id="workflow-hub"></a>

## 1. Workflow Hub — File-Backed Multi-Agent Teams (`⌘⇧L`)

<img src="docs/demos/multi-model.gif" alt="Multi-model selection and cross-agent delegation" width="100%" />

Stop re-configuring prompts and model assignments for every session. Declare your team once in a **`WORKFLOW.md`** file.

- **Real-file CRUD & instant switching** — Store YAML frontmatter (`cwd`, `addDirs`, `mode`, per-slot model chains) and lead instructions in `~/.gemini/config/workflows/*.md`, then switch presets from the sidebar or composer.
- **Role slots + model fallback chains** — Configure `Lead`, `Web Search`, `Explore`, and `Maintainer` plus 8 built-in worker agents (**Worker, Heavy Worker, Reviewer, Advisor, Security, Front Worker, Computer Use, Media**) or your own custom agent IDs. Fallback chains plug directly into `quotaRouter` to switch models automatically on cooldown or quota limits.
- **Read-Only Neon Orchestrator** — `Read-Only Neon Orchestrator` (Medium / High / XHigh) enforces a hardened coordinator guard that blocks direct file edits and shell commands so the lead focuses strictly on planning, delegation, and verification.
- **Collaboration modes & benchmarks (`⌘⇧O`)** — Switch between **Solo / Efficiency / Performance**, toggle **Moonshot** parallel hypothesis exploration, inspect the built-in 14-way benchmark & Pareto map, and propagate project scripts/entrypoints automatically to workers.

---

<a id="pi-and-accounts"></a>

## 2. Four Engines & Production Pi Harness

Built beyond a thin CLI wrapper to protect prompt caches, curb token waste, and recover cleanly during long coding and media sessions.

- **9 Task Specialties (Pi)** — Selectively injects concise procedures and verification checklists for `design`, `stem`, `neural`, `twin`, `harness`, `coding`, `media`, `writing`, and `marketing` without bloating the base prompt.
- **Prompt cache & on-demand tool loading** — Preserves tool declarations and persistent request prefixes across turns and worker restarts. Starts with core read/search tools and loads edit, skill, and media tools only when needed.
- **Built for heavy runs** — Result pagination, large error-log folding (skipping noisy linker warnings/notes), isolated build caches, event-driven background jobs, silent stream failure recovery, and an inline approval bar.

---

<a id="session-xray"></a>

## 3. Session X-Ray, Token Band & Context Recovery

<img src="docs/demos/token-band.gif" alt="Live Token Band and unified quota dashboard" width="100%" />

- **Session X-Ray (right-hand flat inspector)** — Inspect recorded system prompts, prompt sections, active tools, the **Context Waffle modal**, delegation controls, and live `.runs` JSONL workflow worker logs in real time.
- **Quiet Token Band & Unified Quota Board (`⌘⇧U`)** — Click the compact 1-line Token Band above the 2-row composer for live context usage, cache hit rate, generation speed (`tok/s`), and compaction status. Compare 5-hour and weekly quotas across providers and accounts with 20% warnings and automatic limit-reset resume.
- **Context preservation & CLI sync** — Automatic/idle compaction and overflow recovery across providers without silently dropping into blank chats on resume failure, bidirectional app-CLI transcript sync, and runaway task-log / SSD write safeguards.

---

## 4. Quiet Split Workspace & Extensions Hub (`⌘⇧P`)

<img src="docs/demos/plugin-philosophy.gif" alt="UI X-Ray and plugin architecture" width="100%" />

- **ActivityRail & breathable 2-layer UI** — Left ActivityRail (`Chats`, `Workflows`, `Extensions`), project-grouped open chats, orchestration hierarchy tree, borderless panels, monochrome icons, and auto-hiding scrollbars.
- **Code to review in one window** — Combine chats, embedded browser (attach DOM elements & console output), PTY terminal, Git diff (worktrees & line comments), artifact viewer, inline Generative UI, peer session messaging, and `/btw` side questions in unlimited splits.
- **Extensions Hub (`⌘⇧P`) & UI X-Ray** — Manage built-in capabilities, hot-reloadable local plugins, and per-adapter MCP connectors in one hub. Extend the workspace with the [sample plugin](examples/sample-focus-timer). Bundled plugins: [Korean Pack](bundled-plugins/korean-pack) · [Token Band](bundled-plugins/token-band) · [Generative UI](bundled-plugins/generative-ui).

---

## v0.4.0 · 2026-12-21

**71 commits** since `v0.3.0`: file-backed Workflow Hub · Read-Only Neon Orchestrator · isolated Pi subscriptions & 9 task specialties · Session X-Ray & Context Waffle modal · ActivityRail & Extensions Hub · breathable 2-layer quiet UI overhaul. Automated tests: **328 → 485 tests (63 suites)**.

[Full changelog (Korean) →](CHANGELOG.md)

<details>
<summary><strong>macOS shortcuts</strong></summary>

| Shortcut | Action |
| --- | --- |
| `⌘N` / `⌘W` / `⌘⇧W` | New chat / close tab / close all unpinned tabs in current pane |
| `⌘D` / `⌘⇧D` | Split right / split down |
| `⌘T` / `⌘⇧T` / `⌘⇧G` | Embedded browser / PTY terminal / Git diff |
| `⌘⇧L` / `⌘⇧O` | Workflow Hub / Multi-model orchestrator |
| `⌘⇧U` / `⌘⇧P` | Unified quota board / Extensions Hub |
| `⌘K` / `⌘B` / `⌘,` / `⌘⇧N` | Command palette / sidebar / settings / new project |

</details>

<details>
<summary><strong>Development, tests & updates</strong></summary>

Built with Electron, React 19, TypeScript, Vite, and Zustand.

```bash
npm run dev              # Development mode
npm run build            # Production Electron + web build
npm test                 # Run all 485 automated tests
npm run install:plugins  # Reinstall bundled plugins
```

Git clones support 1-click in-app updates via `app-updater`. To update manually from a terminal:

```bash
git pull --ff-only && npm install && npm start
```

</details>

## Privacy & license

g-agy-ya performs no telemetry and never relays conversations through a third-party backend. Prompts and attachments go directly to your chosen model providers (Google, Anthropic, OpenAI), and update checks only query the GitHub Releases API.

An independent open-source project, not an official app from Google, Anthropic, or OpenAI. [MIT License](LICENSE)

If g-agy-ya helps your workflow, consider leaving a GitHub **Star**. Bug reports and feature requests are welcome in [Issues](https://github.com/moneycode11101-svg/g-agy-ya/issues).
