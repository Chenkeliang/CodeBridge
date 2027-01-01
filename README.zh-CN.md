# CodeBridge 码桥

**在手机上发消息，让 Mac 上的编程 Agent 查代码、跑测试。** 码桥是开源的自托管网关，把飞书、Telegram 和本机工作台连到同一套项目和工具。

[English](README.md) · [快速开始](#快速开始) · [看演示](site/assets/codebridge.mp4 "观看 56 秒中文演示") · [命令](docs/zh-CN/commands.md) · [文档](docs/README.md)

[![码桥，电脑留在桌上，Agent 随你走。桥仔站在终端、消息和回车三颗键帽后。](site/assets/cover.jpg)](site/README.md)

## 快速开始

源码版支持 [14 种 ACP 启动预设和多机器人](docs/zh-CN/agent-and-channel-extensions.md)。在 **Agent 与模型** 中可以选择 Google Antigravity（AGY）。进入 **管理 → 消息渠道 → 多机器人**，可以给不同账号分别指定 Agent 和项目。飞书、Telegram、Slack、微信、企业微信、钉钉和 Discord 的附加账号只接受本人文字私聊。默认关闭，请逐个核对、启用并配对。

先在一台 Mac 上跑通工作台。飞书和 Telegram 都可以稍后接入。

- **环境**　macOS、Node.js 22.19 或更高版本、pnpm 10.34.1、Git、curl。
- **Agent**　Codex、Claude Code、Cursor、OpenCode、Pi，任选一个。先按对应工具的要求安装和登录，或[配置 Pi 的模型供应商](docs/zh-CN/model-effort.md#设置-pi-模型供应商)。

> **推荐源码版。** [npm 0.1.0](docs/zh-CN/npm-release.md) 不含新版工作台、飞书群协作和个人助手。版本号相同也可能功能不同，详见[版本对照](docs/release-status.md)。

### 1. 安装并选择项目

```bash
git clone https://github.com/Chenkeliang/CodeBridge.git
cd CodeBridge
pnpm install --frozen-lockfile
pnpm build
node apps/bridge/dist/cli.js init
```

在向导里选择一个允许 Agent 读取的项目目录。首次试用可以跳过两个消息渠道。配置默认保存在 `~/.codebridge/config.yaml`。

### 2. 启动工作台

在 CodeBridge 仓库根目录打开两个终端。如果这台 Mac 已经通过脚本或系统服务启动了码桥，请直接打开现有工作台。

**终端 1** 启动 Runner。它在 Mac 上运行 Agent，沿用所选工具可访问的项目、Git、Skills 和 MCP 服务。请保持这个终端运行。

```bash
pnpm run runner
```

**终端 2** 启动 Bridge。它接收消息、核对权限，把请求交给 Runner。`--web` 只为本次启动开启工作台。

```bash
pnpm run start --web
```

打开终端显示的工作台地址，默认是 [127.0.0.1:19790/workbench/](http://127.0.0.1:19790/workbench/)。看到至少一个 Agent 就绪即可继续。没有可用的 Agent 时，先到 **管理 → Agent 与模型** 检查安装和登录状态。

### 3. 发出第一条请求

打开 **会话**，在左侧添加项目目录。点项目旁的 **＋**，选好 Agent，试着发出一个只读请求。

> 请查看项目的 README 和配置文件，告诉我如何在本地启动，列出依据的文件路径。不要改文件、安装依赖或启动服务。

核对回复中的路径，再追问「如果只跑一个测试呢？」。同一会话会保留上下文。下面是用演示项目核对两个文档链接的例子。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/assets/session.webp">
  <img src="site/assets/session-day.webp" alt="工作台会话。左侧按工作空间和项目整理会话，右侧对比旧链接的 404 和新链接的 200 响应。" width="100%">
</picture>

试用结束后，等正在运行的任务完成，在两个终端分别按 `Ctrl+C`。需要常驻时，请看[后台运行指南](docs/zh-CN/quickstart.md#源码安装后台运行或-launchd)。

## 从手机继续

在工作台打开 **管理 → 消息渠道**，验证并保存凭据，再应用连接。手机上从 **更多** 进入管理功能。

- **[飞书](docs/zh-CN/feishu-app-setup.md)**　创建企业自建应用，开启机器人和长连接，设置访问范围。群内按规则 @ 机器人发起任务，引用它的回复继续原会话。
- **[Telegram](docs/zh-CN/quickstart.md#通过配置文件接入-telegram)**　填入 Bot Token，指定允许访问的用户或聊天。连接后即可提问和查看进度。

第一次连接后，在私聊发送 `/status` 核对当前 Agent 和目录。`/resume` 列出可恢复的会话，`/stop` 停止当前运行。聊天里用 `/cmd` 查命令，回到[本机工作台](docs/zh-CN/system-settings.md)按 `⌘K` 或 `Ctrl+K` 查找会话和功能。

## 把一件事跟到底

> 同事在飞书群里说「明早演示的链接打不开了，转技术看看。」

1. **接手**　在已启用[群协作](docs/zh-CN/feishu-collaboration.md#专项接管)的群里，负责人引用登记消息回复 `/takeover`。
2. **查证**　在私聊核对旧地址和新入口。准备回群时，先预览目标群、提问人和回复全文。
3. **反馈**　点 **发送并结案**，答案回到原话题。想亲自回复，就选 **仅结案**。

| [自动化任务](docs/zh-CN/agent-tasks.md) | [个人工作助手 · 飞书](docs/zh-CN/personal-assistant.md) |
| --- | --- |
| 定时检查，也可跟进 Git 提交或飞书话题变化。执行记录与通知回执分开显示。 | 按需汇总私聊、群提及、文档评论和待办。助手默认关闭，以你名义回复前需逐条确认。 |
| <a href="site/assets/tasks-day.webp"><picture><source media="(prefers-color-scheme: dark)" srcset="site/assets/tasks.webp"><img src="site/assets/tasks-day.webp" alt="自动化任务列表，显示下次运行时间和暂停开关"></picture></a> | <a href="site/assets/assistant-day.webp"><picture><source media="(prefers-color-scheme: dark)" srcset="site/assets/assistant.webp"><img src="site/assets/assistant-day.webp" alt="个人工作助手，按现在、待审核、跟进、稍后和已处理整理事项"></picture></a> |

上面的工作台截图使用示例数据，点小图可放大。[本机交互演示](site/README.md)可以体验两种结案方式，无需连接飞书。

## 开放给他人之前

- **主机权限**　Runner 沿用本机账号和工具的权限。默认 `auto_allow` 会自动批准 ACP 权限请求。先核对 [Agent 权限策略](docs/zh-CN/commands.md#权限与运行边界)，只开放可信目录。
- **群协作**　可信同事 @ 机器人即可申请[使用你的 Agent](docs/zh-CN/feishu-collaboration.md#群内临时使用个人-agent)。你在私聊卡片选择位置和时长。普通群聊和各话题分别授权。Agent 使用你的本机登录态，可能以你的账号写入生产。
- **[路由与授权演练](docs/zh-CN/feishu-collaboration.md#群聊沙盒)**　在工作台「协作 → 群聊沙盒」选择群和时间，在 macOS 验证身份后读取消息。可预览申请、模拟授权和快进时间，不启动 Agent。
- **个人工作助手**　可结合后续对话分批核对待办。复用已确认的方法时仍需重新查证，发送权限保持不变。　启用飞书私聊审核和提醒后，可在[每日工作卡](docs/zh-CN/personal-assistant.md#在飞书私聊处理清单)查看详情、标记已处理、稍后提醒或忽略。业务审批保留在原卡。仅拟稿或缺少发送权限时隐藏本人发送按钮。关闭工作台后助手仍按设置运行，要停止后台查证请在助手设置中关闭。
- **网络与数据**　远程使用时请保持 Mac 唤醒、联网。聊天平台、模型供应商和已配置的工具可能收到消息或上下文。工作台没有独立登录，请勿直接暴露到公网。[安全说明](SECURITY.md)

## 更新已运行的服务

符合条件的工作台更新可以保持聊天连接。后端切换前会等待正在处理的工作完成，并核对实际运行的 Runner。恢复接单后仍可能处于观察期，请等到 `published` 并核对目标提交。已有安装首次升级前，需单独审核发布器和会话库迁移。详见[安全发布指南](docs/zh-CN/safe-deployment.md)。

## 深入了解

已在其他流程核实的告警可通过[本机回执对账](docs/zh-CN/feishu-alert-triage.md#本机回执对账)退出待派发队列。机器人表情本身不授予审批权。

[文档导航](docs/README.md) · [配置示例](examples/config.full.yaml) · [架构与扩展](docs/orchestration/architecture.md) · [贡献指南](CONTRIBUTING.md) · [更新记录](CHANGELOG.md) · [MIT 许可](LICENSE)
