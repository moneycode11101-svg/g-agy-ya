<div align="center">
  <img src="assets/icon.png" alt="g-agy-ya" width="96" />
  <h1>g-agy-ya · 제제이야</h1>
  <p><strong>Multiple agents. One workspace.</strong></p>
  <p>An open-source desktop workspace for Antigravity, Claude Code, Codex, and Pi.<br />
  Run them side by side, orchestrate them as a team, and stay on top of token usage and quotas.</p>
  <a href="CHANGELOG.md"><img src="https://img.shields.io/badge/version-v0.3.0-6554c0?style=flat-square" alt="v0.3.0" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/telemetry-none-16a34a?style=flat-square" alt="No telemetry" />
  <p><a href="README.md">한국어</a> · <a href="#quick-start">Quick start</a> · <a href="CHANGELOG.md">Changelog (KO)</a> · <a href="https://github.com/moneycode11101-svg/g-agy-ya/issues">Issues</a></p>
</div>

<img src="docs/demos/split-workspace.gif" alt="A split-pane workspace with agent chats, browser, and terminal" width="100%" />

**Parallel delegation · Quota-aware routing · Session recovery · Extensible split panes**

<a id="quick-start"></a>

## Quick start

Install Node.js 22 or later and the engine you plan to use. Pi requires Node.js 22.19 or later. The embedded terminal requires `python3`.

```bash
git clone https://github.com/moneycode11101-svg/g-agy-ya.git
cd g-agy-ya
npm install && npm start
```

| Agent | Install |
| --- | --- |
| Antigravity | `agy` |
| Claude Code | `npm install -g @anthropic-ai/claude-code` |
| OpenAI Codex | `npm install -g @openai/codex` |
| Pi SDK (1.10.0) | `npm install -g @earendil-works/pi-coding-agent` |

The official CLIs use their own sign-ins. Pi uses the ChatGPT subscription you connect in Account Management.

### Accounts and new tabs

Open Account Management at startup or from the bottom of the sidebar. Choose an engine, a profile, a working folder and how to send follow-ups. Start a profile name with a letter or digit and use up to 32 ASCII letters, digits, underscores or hyphens. Check the account in the browser when signing in. You can reuse the name after cancelling.

- **Codex** uses a separate `CODEX_HOME` under `~/.codex-workers/<name>` for each managed account. Older conversations without a profile use their original default home.
- **Pi** signs in separately with your ChatGPT subscription. The app encrypts credentials using OS-backed storage and keeps transcripts in per-account directories. Transcripts can contain prompts and images. Leave CLI authentication files in place. Unlock your keychain before signing in and finish other logins using port 1455 first.
- **Parallel work** uses a separate tab for each account. Choose the profile above the composer before the first message locks it to that tab. Use separate worktrees for concurrent edits to the same files.
- **Queue** sends one follow-up after each completed reply. While a turn is running, force a message into the queue with `⌘Enter`, or `⌘⇧Enter` if you use `⌘Enter` to send. Drafts and queued messages last only for the current app session.

### Pi context and media

Click the usage indicator for the context size and auto-compaction threshold. `/compact` requests a summary and may consume subscription usage. The post-compaction size is an estimate until the next reply. Pi supports direct chats. Shell commands require approval each time and run with your OS user permissions.

Pi starts with file reading, directory listing, file lookup and either shell access or text search, depending on the current mode. It loads editing, skills and media tools on demand. Reopening a conversation restores only tools allowed by the current model and permissions. One-time approvals expire after each action.

For optional media tools, install the local `mm-pi-media` extension with `pi install /path/to/mm/pi-media` and install FFmpeg and ffprobe. Check the setup in Account Management. Attach a clip inside your working directory and ask GPT-6.3 Astra to compare lip sync over a short interval. `video_read` samples frames and `audio_read` sends source audio. Specify a time range for long clips.

## Features

### 1. Let agents work as a team

<img src="docs/demos/multi-model.gif" alt="Choose models and reasoning effort across three providers" width="100%" />

Control cross-agent collaboration with a local MCP-based L3 orchestrator.

| Mode | Behavior |
| --- | --- |
| Solo | The selected agent handles the task directly |
| Efficiency | Delegate selectively |
| Performance | Collaborate with quality as the priority |

Enable **Moonshot** to let an additional worker explore an alternative hypothesis in parallel. The **Quota Optimizer** considers remaining account quotas when delegating. Open the orchestration view (`⌘⇧O`) to inspect the built-in 14-way benchmark, Pareto map, and live workers. Follow leads, workers, and blocked tasks in the sidebar's orchestration tree.

### 2. See your tokens. Keep your context.

<img src="docs/demos/token-band.gif" alt="Live Token Band and unified quota dashboard" width="100%" />

- **Token Band** — live context usage, cache hit rate, generation speed (`tok/s`), per-turn and per-tool token changes, and compaction status.
- **Unified quota board** (`⌘⇧U`) — compare five-hour and weekly quotas across all three providers, with warnings at 20% remaining or less.
- **Context Recovery** — automatic and idle compaction across all three providers, with recovery from context overflow. Resume the same session after successful compaction; failed resumes never silently fall back to empty chats.
- **Limit Auto-Resume** — schedule a retry when a quota rejection and reset time are confirmed. Sync the latest conversation history between the app and CLI.

### 3. From code to review, in one window

| Feature | What you can do |
| --- | --- |
| Unlimited splits & tab docking | Arrange chats, browsers, and tools around your workflow |
| Browser & PTY terminal | Run dev servers, preview results, attach page elements and console output to reviews |
| Git diff & worktrees | Inspect changes and leave line-level comments |
| Session tools | `start_session`, peer messaging, conversation mentions, and separate `/btw` questions |
| Artifacts & Generative UI | Preview code and Markdown, enlarge images, and interact with HTML widgets in chat |

### 4. The app itself is a plugin platform

<img src="docs/demos/plugin-philosophy.gif" alt="Inspect plugin ownership with UI X-Ray and toggle plugins in Plugin Studio" width="100%" />

Use **UI X-Ray** (`⌘⇧X`) to identify the plugin behind each part of the interface. Toggle plugins without restarting in **Plugin Studio** (`⌘⇧P`), or build your own with the [sample plugin](examples/sample-focus-timer).

Bundled plugins: [Korean Pack](bundled-plugins/korean-pack) · [Token Band](bundled-plugins/token-band) · [Generative UI](bundled-plugins/generative-ui)

## v0.3.0 · 2026-12-14

Context preservation · transcript sync · orchestration tree · pinned-tab protection · Antigravity disk-write safeguards and runaway-log alerts. Automated test suite: **136 → 328 tests**.

[Full changelog (Korean) →](CHANGELOG.md)

<details>
<summary><strong>macOS shortcuts</strong></summary>

| Shortcut | Action |
| --- | --- |
| `⌘N` / `⌘W` | New chat / close current tab |
| `⌘D` / `⌘⇧D` | Split right / down |
| `⌘T` / `⌘⇧T` / `⌘⇧G` | Browser / terminal / Git diff |
| `⌘⇧U` / `⌘⇧O` | Quota board / orchestrator |
| `⌘⇧P` / `⌘⇧X` | Plugin Studio / UI X-Ray |
| `⌘⇧W` | Close all unpinned tabs in the current pane |
| `⌘K` / `⌘B` / `⌘,` / `⌘⇧N` | Command palette / sidebar / settings / new project |

</details>

<details>
<summary><strong>Development & updates</strong></summary>

Built with Electron, React, TypeScript, and Vite.

```bash
npm run dev              # Development mode
npm test                 # Automated tests
npm run install:plugins  # Reinstall bundled plugins
```

Git installations support in-app updates via `app-updater`. Disable that plugin in Plugin Studio to turn off automatic update checks.

</details>

## Privacy & license

The app does not track your usage or relay chats through its own server. Prompts and attachments you submit are processed by your model provider, and update checks contact GitHub.

An independent open-source project, not an official app from Google, Anthropic, or OpenAI. [MIT License](LICENSE)

If g-agy-ya makes your workflow better, consider leaving a star. Bug reports and feature ideas are welcome in [Issues](https://github.com/moneycode11101-svg/g-agy-ya/issues).
