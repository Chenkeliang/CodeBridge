# 会话命令与权限

[回到首页](../../README.zh-CN.md) · [English](../commands.md) · [文档导航](../README.md)

直接描述任务就能开始。需要找回会话、补充要求或切换模型时再用命令。当前账号能用哪些命令，以实际会话的目录为准。

下表以飞书和 Telegram 为主。Web 输入 `/` 可查看本会话能使用的原生命令，项目管理和模型设置另有独立控件。尖括号表示必填值，方括号表示可选值。缩写沿用完整命令的参数。

## 先找命令

| 命令 | 缩写 | 用途 |
| --- | --- | --- |
| `/help` · `/help full` | `/h` | 打开手机菜单。加 `full` 查看分组和缩写。 |
| `/menu` | `/mn` | 打开手机快捷菜单。 |
| `/commands [text]` | `/cmd` | 列出当前会话的命令。`/cmd review` 搜索审查命令。 |
| `/commands --all` | `/cmd` | 查看待验证条目及原因，每页 10 条。可输入 `/cmd --all review --page 2`。 |

## 回到一个项目

| 命令 | 缩写 | 用途 |
| --- | --- | --- |
| `/status` | `/s` | 看当前 Agent、目录、会话设置和运行状态。 |
| `/new` | `/n` · `/reset` | 从下一条消息开启新会话。群内的 `/reset` 仍要求管理权限。 |
| `/resume` · `/resume all` | `/r` | 列出当前目录的本机会话。加 `all` 跨目录列出。 |
| `/resume 2` · `/resume last` | `/r` | 恢复列表第 2 项或最近一项。先核对目录，编号取自当前列表。 |
| `/session close <id>` | `/sess` | 通过当前后端关闭指定会话。 |
| `/session delete <id>` | `/sess` | **永久删除**指定的后端会话。想保留恢复的机会，请在工作台使用回收站。 |
| `/cd <path>` | `/j` | 切换到本机项目的绝对路径。 |
| `/roots` | `/rs` | 列出额外授权给当前 ACP 会话的目录。 |
| `/root add <path>` · `/root remove <path>` | `/rt` | 添加或移除附加目录。可把 `remove` 写成 `rm`。macOS 可能要求在主机上确认目录权限。 |
| `/ws list` · `/ws save <name>` | `/w` | 列出工作区，或给当前目录起名。 |
| `/ws use <name>` · `/ws remove <name>` | `/w` | 切换到已保存的工作区，或移除名称。 |

## 运行、补充和审批

| 命令 | 缩写 | 用途 |
| --- | --- | --- |
| `/steer <text>` | `/st` | 向运行中的任务补充要求，须适配器支持。 |
| `/stop` | `/x` · `/cancel` | 取消当前运行，保留排队消息。 |
| `/continue` | `/c` | 继续已暂停的队列。 |
| `/command-status` · `/command-cancel` | `/cs` · `/cc` | 引用自己发送的原生命令，查回执或请求取消。按群规则 @ 机器人。 |
| `/approve` · `/deny` | `/a` · `/d` | 处理当前待确认的 Agent 工具权限请求。群授权、告警写入和流程步骤有各自的审批入口。 |

## 选择 Agent 和模型

| 命令 | 缩写 | 用途 |
| --- | --- | --- |
| `/backend [name]` | `/b` | 查看或切换 Agent，例如 `/backend codex`、`/backend pi`。`/backend default` 恢复默认。 |
| `/model [list]` · `/model <name>` | `/m` | 列出可用模型或按名称选择。 |
| `/effort [list]` · `/effort <level>` | `/e` | 查看或切换推理强度。 |
| `/permission [list]` · `/permission <mode>` | `/perm` | 查看或切换当前适配器的权限模式。 |
| `/config` · `/config <id> <value>` | `/cfg` | 查看当前选项或修改单项设置。`/config <id> default` 清除该项覆盖。 |
| `/thinking` · `/thinking on` · `/thinking off` | `/think` | 查看、显示或隐藏推理和工具进度。 |
| `/transport` | `/tr` | 保留兼容提示。ACP 后端不再切换到旧 CLI 传输，Pi 使用 SDK。 |

## 文件与 Git

| 命令 | 缩写 | 用途 |
| --- | --- | --- |
| `/send <path>` | `/sf` | 把 Bridge 可访问的文件发送到当前聊天。发送前请核对内容与收件人。 |
| `/clone <url> [directory]` | `/cl` | 克隆仓库并进入新目录。 |
| `/pull` | `/pl` | 在当前项目执行 `git pull --ff-only`。 |

## 会话数据与原生命令

| 命令 | 缩写 | 用途 |
| --- | --- | --- |
| `/context` · `/usage` | `/ctx` · `/u` | 查看最近上报的上下文占用、用量和可用费用信息。 |
| `/compact [text]` | `/cp` | 压缩当前会话。Codex 和 Claude 使用不带参数的命令，Pi 可附要求。 |
| `/goal` | `/g` | 查看最近上报的 Codex 目标状态、用量或预算。 |
| `/goal set <text>` · `/goal <text>` | `/g` | 设置 Codex 目标，可能启动新一轮执行。 |
| `/goal pause` · `/goal resume` · `/goal clear` | `/g` | 暂停、继续或清除目标。恢复时可能执行任务。 |
| `/review [text]` | `/rv` | 让 Codex 审查未提交改动，或给出具体审查要求。 |
| `/review-branch <branch>` · `/review-commit <sha>` | `/rvb` · `/rvc` | 针对分支或提交运行 Codex 原生审查。 |
| `/review-result [id]` | `/rvr` | 在绑定的 Web 会话查看最近或指定报告。群聊仅返回分级条数和编号。 |

### 如何判断是否执行过

原生命令需要当前服务商会话上报，并通过 Runner 的执行能力验证。群内执行还要核对 `access.admins` 或 `telegram.admins`。`/context`、`/usage` 和 `/goal` 展示已记录的报告。Pi 提供上下文估算和会话累计用量，缺少报告时不能把空值当成零。

托管部署要核对[命令协议 2](safe-deployment.md)。同一请求编号重试会读取已有回执，重启后也适用。重新发命令会产生新请求。结果不明时先引用原命令发 `/command-status`。请求取消后还要等适配器确认终态。

### 飞书会话里的 Agent 工具

在已经授权的飞书会话里，Agent 可通过 `fcb feishu` 或 `codebridge_feishu` 查阅 CLI 用法、当前群目录和消息。需要提醒参与者时，用当前话题返回的有效引用调用 `fcb mention` 或 `codebridge_mention`。`fcb mention --bot <名称> <消息>` 可按名称查找群内机器人并发消息。上述名称是 Agent 工具，用它们发送提醒会产生真实消息。一般用户在聊天中说明需求即可。

## 权限与运行边界

- **会话范围**　聊天、话题、Agent 和工作目录共同决定绑定。普通飞书群任务默认需要 @ 机器人。引用它的回复可以续聊，引用同一条回复的成员可能共享上下文。配置命令、[群协作](feishu-collaboration.md)、[告警审批](feishu-alert-triage.md)和[发布](safe-deployment.md)分别核对权限。
- **并发与恢复**　全局默认同时运行 4 项。每个会话同时运行一项，最多排队 100 条。普通渠道会话空闲 12 小时后，下一条消息可能开启新会话。运行中或有排队时保留原会话。飞书群引用回复和告警另有处理。上下文占用本身不会触发换会话。见[取消与继续](../stop-continue-behavior.md)。
- **模型**　`/model default`、`/effort default` 和 `/permission default` 清除当前会话覆盖。后续任务先用已配置的后端默认值，再用适配器默认值。见[模型与推理强度](model-effort.md)。
- **文件与提醒**　发送文件前核对[投递目标](../outbound-file-routing.md)。需要提醒具体成员时，在当前任务中原生 @ 对方。飞书目录查询、机器人提及和个人助手分别受各自的权限限制。

`runnerHost.acpPermissionPolicy` 决定 Runner 收到 ACP 工具权限请求后如何处理。

| 策略 | 行为 |
| --- | --- |
| `auto_allow` | 自动同意请求。默认值，只适用于可信环境。 |
| `prompt_feishu` | 等待聊天里的 `/approve` 或 `/deny`。超时拒绝。 |
| `prompt_deny` | 自动拒绝。需要先询问权限的只读操作也可能被拒绝。 |

该策略只处理适配器实际发出的权限请求，无法将同一主机账号隔离为多个用户。接入他人前先核对 [Agent 模式与主机权限](../../SECURITY.md)及[配置示例](../../examples/config.full.yaml)。
