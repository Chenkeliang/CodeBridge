# Session commands and permissions

[Back to CodeBridge](../README.md) · [简体中文](zh-CN/commands.md) · [Documentation](README.md)

Start with a request in plain language. Use commands to resume work, steer a running turn or switch models. The available commands depend on your account, session and adapter.

These tables focus on Feishu and Telegram. Type `/` in the Workbench for supported native commands. Projects and models have separate controls. Angle brackets mark required arguments, square brackets mark optional ones and aliases take the same arguments as their long forms.

## Find a command

| Command | Alias | Effect |
| --- | --- | --- |
| `/help` · `/help full` | `/h` | Open mobile shortcuts. Add `full` for all groups and aliases. |
| `/menu` | `/mn` | Open the mobile command menu. |
| `/commands [text]` | `/cmd` | List commands for the current chat. Try `/cmd review` to filter. |
| `/commands --all` | `/cmd` | Inspect unverified commands and their reasons, ten per page. Try `/cmd --all review --page 2`. |

## Return to a project

| Command | Alias | Effect |
| --- | --- | --- |
| `/status` | `/s` | Check the current agent, directory, session settings and active run. |
| `/new` | `/n` · `/reset` | Start a fresh session on the next message. The `/reset` alias still requires operator access in groups. |
| `/resume` · `/resume all` | `/r` | List local sessions in the current directory. Add `all` to search across directories. |
| `/resume 2` · `/resume last` | `/r` | Bind the second result or the latest session. Check the directory and use a number from the current list. |
| `/session close <id>` | `/sess` | Close a session through the selected backend. |
| `/session delete <id>` | `/sess` | **Permanently delete** a backend session. For recoverable removal, use the Workbench trash. |
| `/cd <path>` | `/j` | Switch to an absolute path on the host. |
| `/roots` | `/rs` | List additional directories available to this ACP session. |
| `/root add <path>` · `/root remove <path>` | `/rt` | Add or remove a directory. `rm` is short for `remove`. macOS may ask for permission on the host. |
| `/ws list` · `/ws save <name>` | `/w` | List named workspaces or save a name for the current directory. |
| `/ws use <name>` · `/ws remove <name>` | `/w` | Open a saved workspace or remove its saved name. |

## Control work and handle approvals

| Command | Alias | Effect |
| --- | --- | --- |
| `/steer <text>` | `/st` | Add instructions to an active turn if the adapter supports steering. |
| `/stop` | `/x` · `/cancel` | Cancel the active run and keep queued messages. |
| `/continue` | `/c` | Resume a paused queue. |
| `/command-status` · `/command-cancel` | `/cs` · `/cc` | Reply to your original native command to inspect the receipt or request cancellation. Mention the bot if required. |
| `/approve` · `/deny` | `/a` · `/d` | Decide the pending agent permission request. Group grants, incident writes and workflow steps each have separate approval paths. |

## Choose an agent and model

| Command | Alias | Effect |
| --- | --- | --- |
| `/backend [name]` | `/b` | Check or select an agent, e.g. `/backend codex` or `/backend pi`. Use `/backend default` to return to the default. |
| `/model [list]` · `/model <name>` | `/m` | List or select a model. |
| `/effort [list]` · `/effort <level>` | `/e` | View or change the reasoning level. |
| `/permission [list]` · `/permission <mode>` | `/perm` | View or change the permission mode offered by the adapter. |
| `/config` · `/config <id> <value>` | `/cfg` | Inspect options or set one value. `/config <id> default` clears that override. |
| `/thinking` · `/thinking on` · `/thinking off` | `/think` | Check, show or hide reasoning and tool activity. |
| `/transport` | `/tr` | Show compatibility information. ACP adapters no longer switch to the legacy CLI transport. Pi uses its SDK. |

## Files and Git

| Command | Alias | Effect |
| --- | --- | --- |
| `/send <path>` | `/sf` | Send a file accessible to Bridge to the current chat. Check the contents and recipients first. |
| `/clone <url> [directory]` | `/cl` | Clone a repository and switch to its directory. |
| `/pull` | `/pl` | Run `git pull --ff-only` in the current project. |

## Session data and native commands

| Command | Alias | Effect |
| --- | --- | --- |
| `/context` · `/usage` | `/ctx` · `/u` | Check reported context utilization, usage and cost when available. |
| `/compact [text]` | `/cp` | Compact the bound session. Leave out the argument for Codex and Claude. Pi accepts instructions. |
| `/goal` | `/g` | Show the latest reported Codex goal, usage and budget. |
| `/goal set <text>` · `/goal <text>` | `/g` | Set a Codex goal. This can start a new turn. |
| `/goal pause` · `/goal resume` · `/goal clear` | `/g` | Pause, resume or clear the goal. Resuming can start work. |
| `/review [text]` | `/rv` | Ask Codex to review uncommitted changes or supply review instructions. |
| `/review-branch <branch>` · `/review-commit <sha>` | `/rvb` · `/rvc` | Ask Codex to review a branch or a specific commit. |
| `/review-result [id]` | `/rvr` | Open the latest or a named report in the bound Web session. Groups receive severity counts and a reference. |

### Check the outcome before retrying

A native command needs a bound provider session that advertises it and execution support verified by the Runner. Group execution also checks `access.admins` or `telegram.admins`. The `/context`, `/usage` and `/goal` commands use recorded reports. Pi estimates context usage and reports cumulative session usage. Missing data does not mean zero.

Managed deployments require [command protocol 2](zh-CN/safe-deployment.md). Retrying with the same request ID reads the existing receipt, even after a restart. A new message creates a new request. If the outcome is unclear, reply to the original command with `/command-status`. Cancellation stays pending until the adapter confirms the outcome.

### Agent tools inside a Feishu session

Where authorized, an agent can use `fcb feishu` or `codebridge_feishu` to read CLI help, the current chat directory and messages. It can pass scoped references from the current topic to `fcb mention` or `codebridge_mention`. The command `fcb mention --bot <name> <message>` looks up a group bot by name and sends a message. These tools belong to the agent. People can ask in plain language. Sending a mention creates a real message.

## Permissions and runtime limits

- **Scope.** Chat, thread, agent and working directory determine the session binding. Ordinary Feishu group requests normally start with a mention. Members quoting the same bot reply can share context. Check the separate rules for [group grants](zh-CN/feishu-collaboration.md), [incident approvals](zh-CN/feishu-alert-triage.md) and [deployment](zh-CN/safe-deployment.md).
- **Queues and recovery.** Defaults allow four concurrent runs across sessions, one active turn per session and 100 queued turns per session. After 12 idle hours, the next channel message may start a fresh session. Busy or queued sessions stay bound. Feishu group replies and incidents have separate rules. Context use alone does not rotate sessions. See [stop and continue](stop-continue-behavior.md).
- **Models.** `/model default`, `/effort default` and `/permission default` clear session overrides. Later turns use the configured backend default when present, then the adapter default. See [models and reasoning](zh-CN/model-effort.md).
- **Files and mentions.** Check the [destination](outbound-file-routing.md) before sending a file. Mention the participant in your request to ask for a notification. Feishu directory lookup, bot mentions and the personal assistant have separate access checks.

`runnerHost.acpPermissionPolicy` governs ACP permission requests received by the Runner.

| Policy | Behavior |
| --- | --- |
| `auto_allow` | Automatically approve requests. This default is suitable only for trusted environments. |
| `prompt_feishu` | Wait for `/approve` or `/deny` in chat. Timeouts reject the request. |
| `prompt_deny` | Automatically reject requests. This can also block operations that ask permission to read. |

This policy only covers permissions an adapter requests. It cannot isolate people sharing a host account. Check [agent modes and host permissions](../SECURITY.md) and the [sample configuration](../examples/config.full.yaml) before granting access.
