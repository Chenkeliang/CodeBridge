# CodeBridge

**Ask your coding agent to check a branch or run tests from your phone.** CodeBridge is an open-source gateway you host on your Mac. It connects Feishu, Telegram and a local Workbench to the projects and tools you already use.

[中文](README.zh-CN.md) · [Start](#quick-start) · [Demo](site/assets/codebridge-en.mp4 "Watch the 56-second film") · [Commands](docs/commands.md) · [Docs](docs/README.md)

[![CodeBridge. Leave your desk. Keep building. Qiao stands behind terminal, chat and return keys.](site/assets/cover-en.jpg)](site/README.md)

## Quick start

In this source build, [register a local ACP agent or add a personal bot](docs/zh-CN/agent-and-channel-extensions.md). Pick from 14 launch presets including Google Antigravity (AGY) or enter a custom command. **Channels → Multiple bots** can run several accounts per platform, each paired to your own direct messages, one agent and one project. Connections start disabled. Test your specific agent version and platform before relying on them.

Start with the Workbench on one Mac. You can connect a chat app later.

- **Host** — macOS, Node.js 22.19 or later, pnpm 10.34.1, Git and curl.
- **Agent** — Choose one of Codex, Claude Code, Cursor, OpenCode or Pi. Install and sign in to your chosen CLI, or [set up a model provider for Pi](docs/zh-CN/model-effort.md#设置-pi-模型供应商).

> **Use the source build.** [npm 0.1.0](docs/zh-CN/npm-release.md) predates the current Workbench, Feishu group collaboration and the personal assistant. Builds with the same version can differ. [Compare releases](docs/release-status.md).

### 1. Install and choose a project

```bash
git clone https://github.com/Chenkeliang/CodeBridge.git
cd CodeBridge
pnpm install --frozen-lockfile
pnpm build
node apps/bridge/dist/cli.js init
```

Choose a project directory the agent may read. You can skip both messaging channels in the setup wizard. The default configuration file is `~/.codebridge/config.yaml`.

### 2. Start the Workbench

Open two terminals at the root of the CodeBridge checkout. If a script or system service already runs CodeBridge on this Mac, open that instance instead of starting a second one.

**Terminal 1** starts the Runner. It runs the agent on your Mac with the projects, Git, Skills and MCP servers that agent can access. Leave this terminal open.

```bash
pnpm run runner
```

**Terminal 2** starts Bridge. It receives messages, checks permissions and routes requests to the Runner. The `--web` flag enables the Workbench for this run.

```bash
pnpm run start --web
```

Open the URL printed by Bridge. The default is [127.0.0.1:19790/workbench/](http://127.0.0.1:19790/workbench/). Once one agent is ready, you can start a session. If none are ready, check **Manage → Agents & models** (管理 → Agent 与模型) for setup and sign-in issues.

### 3. Ask your first question

Open **Sessions** (会话), add a project directory on the left, then click **+** beside it and choose an agent. Try a request that leaves your project unchanged.

> Read the README and project configuration. How do I run this project locally? Cite the files you used. Don't edit files, install dependencies or start any services.

Check the paths in the answer. Ask “How do I run just one test?” in the same session to keep the context. This example shows the Workbench checking an old documentation link against its replacement.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/assets/session.webp">
  <img src="site/assets/session-day.webp" alt="Project sessions on the left. The agent compares the old link returning 404 with the new link returning 200. The interface is in Chinese." width="100%">
</picture>

To stop after the trial, wait for running work to finish and press `Ctrl+C` in both terminals. For a persistent installation, choose one [background setup](docs/zh-CN/quickstart.md#源码安装后台运行或-launchd).

## Pick up work from your phone

In the Workbench, go to **Manage → Channels** (管理 → 消息渠道). Select a channel, validate and save its credentials, then apply the connection. On narrow screens, find management under **More** (更多).

- **[Feishu](docs/zh-CN/feishu-app-setup.md)** — Create an internal app, enable its bot and long connection, and restrict access. Mention the bot in an allowed group and quote its reply to continue the conversation.
- **[Telegram](docs/zh-CN/quickstart.md#通过配置文件接入-telegram)** — Supply a bot token and allow specific users or chats. Ask questions or check progress in an authorized chat.

Send `/status` in a direct message to check the agent and directory. Use `/resume` to list sessions, `/stop` to cancel the active run and `/cmd` to see available commands. In the [Workbench](docs/zh-CN/system-settings.md), press `⌘K` or `Ctrl+K` to search sessions and actions.

## Follow a request through to a reply

> “The link for tomorrow’s demo is broken. Can someone take a look?”

1. **Take over.** In a [configured Feishu group](docs/zh-CN/feishu-collaboration.md#专项接管), the owner replies to the case notice with `/takeover` to start an investigation.
2. **Check privately.** Compare the old link with the new one in a DM. Preview the destination, requester and full reply.
3. **Decide.** Choose **Send & close** to reply in the original thread or **Close only** to respond yourself.

| [Scheduled tasks](docs/zh-CN/agent-tasks.md) | [Personal assistant for Feishu](docs/zh-CN/personal-assistant.md) |
| --- | --- |
| Schedule a follow-up or watch a Git branch or Feishu thread. Review execution and delivery separately. | Triage DMs, mentions, document comments and assigned tasks. Opt in first. Review each reply before it goes out under your name. |
| <a href="site/assets/tasks-day.webp"><picture><source media="(prefers-color-scheme: dark)" srcset="site/assets/tasks.webp"><img src="site/assets/tasks-day.webp" alt="Schedules with next run times and pause switches"></picture></a> | <a href="site/assets/assistant-day.webp"><picture><source media="(prefers-color-scheme: dark)" srcset="site/assets/assistant.webp"><img src="site/assets/assistant-day.webp" alt="Personal inbox organized by what needs attention, review or follow-up"></picture></a> |

Screenshots use sample data. Select a thumbnail to enlarge it. [Try the interactive tour](site/README.md) locally to explore both outcomes without connecting Feishu.

## Before you share access

- **Host permissions.** The Runner uses your local account and tools. The default `auto_allow` policy approves ACP permission requests automatically. Check [agent permissions](docs/commands.md#permissions-and-runtime-limits) and choose trusted projects.
- **Group access.** A trusted colleague can ask to [use your agent](docs/zh-CN/feishu-collaboration.md#群内临时使用个人-agent) by mentioning the bot. Approve the person, location and duration in a private card. Ordinary group chat and each topic have separate grants. The agent can use your local credentials, including production write access.
- **[Rehearse Feishu routing](docs/zh-CN/feishu-collaboration.md#群聊沙盒).** In Collaboration → Group sandbox, select a group and verify your macOS identity before reading messages. Preview a grant or advance a local clock without submitting an Agent run.
- **Personal assistant.** Reconcile follow-ups and revisit outstanding messages in batches. Reusable checks require fresh evidence and never grant sending rights. Enable Feishu private reviews and reminders to open details, mark items handled, snooze or dismiss them on the [daily card](docs/zh-CN/personal-assistant.md#在飞书私聊处理清单). Use the original card for approvals. Draft-only mode and missing reply permissions hide the personal send action. Turning off the Workbench leaves the assistant running. Disable it in assistant settings to stop background checks.
- **Connectivity and privacy.** Keep the Mac awake and online for remote use. Chat platforms, model providers and configured tools may receive messages or context. The Workbench has no separate login. Keep it off the public internet. [Security details](SECURITY.md).

## Managed updates

The [macOS deployment guide](docs/zh-CN/safe-deployment.md) explains how to update a running host. Eligible Web updates keep chat connected. Backend updates drain active work and verify which Runner is serving requests. Wait for `published` and check the target commit, even if the service has started accepting work. Existing installations need a separately reviewed controller update and session database migration before the first switch.

## Learn more

For alerts handled outside the running agent, see [reconciling reviewed Feishu receipts](docs/zh-CN/feishu-alert-triage.md#本机回执对账). A bot reaction alone never grants approval.

[Documentation](docs/README.md) · [Example configuration](examples/config.full.yaml) · [Architecture](docs/orchestration/architecture.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)
