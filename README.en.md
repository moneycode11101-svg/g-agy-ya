<div align="center">

<img src="assets/icon.png" alt="g-agy-ya icon" width="88" />

# g-agy-ya (제제이야)

**Built out of pure frustration because vanilla Antigravity (`agy`) wouldn't even let me add a simple Token Band.**

[한국어](README.md) · [English](README.en.md) · [Changelog](CHANGELOG.md)

[![v0.3.0](https://img.shields.io/badge/release-v0.3.0-6554c0.svg)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Zero Telemetry](https://img.shields.io/badge/Telemetry-0%25-16a34a.svg)](#faq)

</div>

## Why I Built This

“How many tokens did that tool just use? Can I finish this conversation before I hit the limit?” All I wanted was a little bar above the chat box that could answer those two questions.

Since I was building it anyway, I put Antigravity, Claude, and Codex in one window. Now I can edit code on one side, preview it on the other, and send the offending element straight back to the agent. And if I ever get tired of the Token Band? I can switch it off.

## What Changed · v0.3.0 Highlights

- **Keep long conversations going.** All three providers support compaction and resuming after a quota reset. A failed resume no longer silently drops you into an empty chat.
- **Follow delegated work.** Pick a collaboration mode for each session and see who delegated what in the sidebar.
- **Review and clean up.** Send page elements, console output, and diff comments to chat, then close everything in the pane except your pinned tabs.

[View the full changelog (CHANGELOG.md)](CHANGELOG.md)

## Core Features

### 1. Live Token Band and Unified Quota Board · `⌘⇧U`

The HUD above the composer shows **context usage, cache hit rate, generation speed (`tok/s`), and compaction status**. If usage suddenly jumps, expand the band to see recent turns and how many tokens each tool added.

Press `⌘⇧U` to compare five-hour and weekly quotas across Antigravity, Claude Code, and Codex. The board flags quota windows with **20% or less remaining**.

<img src="docs/demos/token-band.gif" alt="Expanding the Token Band and comparing quotas across providers" width="100%" />

### 2. Multi-Model Hub and L3 Orchestrator · `⌘⇧O`

Use **Antigravity (`agy`), Claude Code (`claude`, Agent SDK 0.3.346), and OpenAI Codex (`codex`)** in one app. Pick a model and reasoning effort, or open three chats side by side to compare answers yourself.

- **Per-session modes:** Solo answers directly, Efficiency delegates selectively, and Performance prioritizes quality. In a collaborative mode, turn on **Moonshot** to have an extra worker explore an alternative hypothesis in parallel.
- **Quota optimizer:** Delegated work is distributed automatically based on available account quotas. Open `⌘⇧O` for the built-in **14-Way benchmark** rankings, Pareto map, and live workers.
- **Sidebar:** Use Projects (`프로젝트`) to browse by folder or Orchestration Tree (`오케 계층`) to follow leads and child sessions. Filter to leads only (`리드만`) and auto-expand blocked branches (`막힘 자동펼침`).

<img src="docs/demos/multi-model.gif" alt="Choosing reasoning effort and comparing three providers side by side" width="100%" />

### 3. Automatic Compaction and Recovery Across All Three Providers

- **Long conversations:** Configure automatic and idle compaction for AGY, Claude, and Codex. If a turn exceeds the context window, recovery resumes work in the same session only after compaction succeeds.
- **Five-hour limits:** Auto-resume is scheduled only when both the quota rejection and reset time are known. Sending new input or cancelling clears the scheduled retry.
- **Switching between app and CLI:** The latest transcript syncs automatically. A failed resume never silently starts a fresh session. For desktop-only Antigravity conversations, the app directs you back to the desktop app rather than forcing a CLI resume.

### 4. Infinite Split Panes and Bulk Tab Closing

The floating pill tabs, streamlined title bar, and quieter sidebar draw on patterns from T3 Code and Mixdog. Split right with `⌘D`, split down with `⌘⇧D`, or drag a tab to the edge of another pane to dock it.

- **Browser (`⌘T`):** Start on Google and jump to Gemini, AI Studio, GitHub, `localhost:3000`, or `localhost:5173`. Attach a page element or console output to a review.
- **Terminal (`⌘⇧T`) and Git Diff (`⌘⇧G`):** Run your dev server alongside chat, inspect working-tree changes, and comment directly on the diff.
- **Tab cleanup:** Press `⌘⇧W` to close all tabs in the current pane. The tab menu also lets you close just the other tabs or those to the right. Bulk actions preserve pinned tabs.

<img src="docs/demos/split-workspace.gif" alt="Docking browser and terminal tabs in a four-pane workspace" width="100%" />

### 5. Session Tools, Artifact Viewer, and Interactive HTML

- **Quick questions:** Type `/btw` followed by a short question to ask it without adding it to the main conversation.
- **Working across sessions:** Start a session with `start_session`, find connected sessions in the peer directory, and exchange messages. Drag a conversation from the sidebar into the composer to mention it, or attach a web link as a chip.
- **Reviewing results:** Click an inline image to enlarge it in the lightbox. Code and documents open in the right-hand file viewer (`pane-artifact`), with Markdown preview, source view, and automatic refresh when the file changes.
- **Interactive results:** The bundled `generative-ui` plugin teaches the agent how to create HTML widgets. An `<agent-embed>` in the reply renders local HTML you can interact with right in chat.

<img src="docs/demos/chat-image-lightbox.gif" alt="Opening an inline chat image in the lightbox" width="100%" />

### 6. Everything Is a Plugin · SSD Safeguards for Antigravity

Use **UI X-Ray (`⌘⇧X`)** to see which plugin owns each part of the screen. Switch plugins on or off live in the **full-window Plugin Studio (`⌘⇧P`)**. To build your own, try mounting the [sample plugin](examples/sample-focus-timer).

<img src="docs/demos/plugin-philosophy.gif" alt="Finding the Token Band with UI X-Ray and toggling it in Plugin Studio" width="100%" />

- **Three bundled Antigravity plugins:** [`korean-pack`](bundled-plugins/korean-pack), [`token-band`](bundled-plugins/token-band), and [`generative-ui`](bundled-plugins/generative-ui). Run `npm run install:plugins` to reinstall them.
- **One-click updates (`app-updater`):** For Git installations, click the update badge to pull the latest changes, rebuild, and restart.
- **Fewer disk writes:** Saves are debounced, unchanged data is skipped, and Antigravity’s app database is queried with `sqlite3 -readonly`.
- **Runaway log alerts:** The read-only `taskLogHealth` monitor watches active sessions’ `task-*.log` files. It warns about rapid growth or signs of repeated truncation and rewriting (the `O_TRUNC` pattern) without modifying the logs.

## Install and Run

Install **Node.js 22+** and sign in to at least one official CLI. You don’t need all three. The embedded terminal requires `python3`.

- Antigravity: `agy`
- Claude Code: `npm install -g @anthropic-ai/claude-code`
- OpenAI Codex: `npm install -g @openai/codex`

```bash
git clone https://github.com/moneycode11101-svg/g-agy-ya.git
cd g-agy-ya
npm install && npm start
```

For development, use `npm run dev`.

## Common Shortcuts

| macOS | Action |
| :--- | :--- |
| `⌘N` | New chat |
| `⌘W` | Close current tab |
| `⌘⇧W` | Close all unpinned tabs in this pane |
| `⌘D` / `⌘⇧D` | Split right / down |
| `⌘T` / `⌘⇧T` | Open browser / terminal tab |
| `⌘⇧G` | Open Git Diff |
| `⌘⇧U` | Unified quota board |
| `⌘⇧O` | Multi-model orchestrator |
| `⌘⇧P` | Plugin Studio |
| `⌘⇧X` | Toggle UI X-Ray |
| `⌘B` | Toggle sidebar |
| `⌘K` | Command palette |
| `⌘,` | Settings |
| `⌘⇧N` | New project |

<a id="faq"></a>

## FAQ

**Do I need a separate API key?**

You can use your existing CLI sign-in. The provider’s account limits still apply.

**Does zero telemetry mean my chats stay on my computer?**

No. The app doesn’t track usage or relay chats through its own server. The model provider processes the prompts and attachments you send, and update checks contact GitHub.

**Can I turn off automatic update checks?**

Yes. Disable `app-updater` in Plugin Studio.

## License

[MIT License](LICENSE)
