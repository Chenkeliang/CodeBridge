# 快速开始

[回到首页](../../README.zh-CN.md) · [常用命令](commands.md) · [文档导航](../README.md)

正式支持 macOS、Node.js ≥22.19。npm `0.1.0` 与后续源码能力有区别，先看[交付状态](../release-status.md)。本地运行仍会按 Agent 的配置访问模型供应商和工具，不代表离线推理。

## 从源码体验工作台

想看到官网演示的新版工作台、项目会话或个人助手，请使用这条路径。需要 macOS、Node.js ≥22.19、pnpm 10.34.1、Git 和 curl。先安装并登录一个支持的 Agent。已经有同一套服务在运行时，请直接打开现有工作台。

**第一步，初始化。** 在新目录中执行，按向导选择项目位置、Agent 和密钥存储。只体验工作台可以先跳过聊天渠道。

```bash
git clone https://github.com/Chenkeliang/CodeBridge.git
cd CodeBridge
pnpm install --frozen-lockfile
pnpm build
node apps/bridge/dist/cli.js init
```

**第二步，启动。** 在 CodeBridge 仓库根目录打开两个终端，保留第一个终端运行。

```bash
# 终端 1
pnpm run runner
```

```bash
# 终端 2
pnpm run start --web
```

**第三步，完成第一次会话。** 在本机打开第二个终端输出的工作台地址，默认是 `http://127.0.0.1:19790/workbench/`。选一个已就绪的 Agent 和一个允许它读取的示例项目，试发「只读查看这个项目的 README，告诉我从哪一个文件开始读」。如果没有可用的 Agent，先去 **管理 → Agent 与模型** 设置供应商或检查本机命令和登录状态。

`pnpm run runner` 对应 `node packages/runner-host/dist/cli.js`，`pnpm run start --web` 对应 `node apps/bridge/dist/cli.js start --web`。两组命令任选一组即可。

体验结束并确认没有在途任务后，在两个终端分别按 `Ctrl+C`。需要长期运行时再选下方一种后台方式。要从手机继续，在 **管理 → 消息渠道** 接入飞书或 Telegram。飞书接管、回群预览和[个人助手](personal-assistant.md)需要另外配置相应权限。

## npm 安装：两个前台进程

不需要源码、pnpm 或 curl：

```bash
npm install -g @graychennpm/codebridge@0.1.0
codebridge init
```

向导选择通道、目录与 Agent。Agent CLI 的安装与账号登录需单独完成；首次保存飞书长连接配置时，需要 Bridge 已连接。两个终端分别运行：

```bash
codebridge-runner
```

```bash
codebridge start
```

运行 `codebridge doctor` 检查。npm 包不包含 `scripts/start.sh` 或独立发布控制器；需要下述后台管理方式，请使用源码安装。详细发行步骤见 [npm 说明](npm-release.md)。

## 源码安装：后台运行或 launchd

另需 Git、pnpm 10.34.1 和 curl。在源码根目录运行：

```bash
pnpm install --frozen-lockfile
./scripts/start.sh setup
./scripts/start.sh status
./scripts/start.sh doctor
```

`setup` 检查依赖、构建、调用初始化向导，并提供后台启动选项；没有选择启动时再运行 `./scripts/start.sh start`。初始化不会覆盖已有配置，修改的具体项目以向导确认项为准。

仅选择一种进程管理方式：

| 方式 | 操作 |
| --- | --- |
| 脚本后台与 watchdog | `./scripts/start.sh start`、`status`、`stop`、`restart` |
| macOS 开机启动与 KeepAlive | `./scripts/start.sh install-launchd all`；之后用 `status`、`restart`，退出该方式用 `uninstall-launchd all` |
| 手工前台调试 | 两个终端分别运行 `node packages/runner-host/dist/cli.js` 和 `node apps/bridge/dist/cli.js start` |

不要在 launchd 已管理同一服务时再启动第二份手工进程。更新源码后应重新安装依赖并构建；发布控制器管理的安装改走[安全发布](safe-deployment.md)，不要覆盖冻结的运行目录。

### 从旧名称升级

如果你还在使用 `feishu-code-bridge`，脚本的 `restart` 或 `install-launchd` 会处理默认目录迁移和旧版 launchd 任务。默认目录从 `~/.feishu-code-bridge` 迁至 `~/.codebridge`，已存在的目标文件保留，显式配置的 `DATA_DIR` 不会随默认目录迁移。升级前备份自己的数据目录。

旧版 `Feishu Code Runner.app` 获得的 macOS 目录权限不会自动交给新的应用身份。需要固定身份时，在源码根目录执行 `./scripts/start.sh install-macos-runner`，再按 macOS 提示授权。

## 密钥与无终端初始化

配置默认位于 `~/.codebridge/config.yaml`，支持 `keychain:` 和 `env:`。npm 0.1.0 的交互向导可询问明文回退，无终端初始化缺少 `RUNNER_TOKEN` 时会保存明文随机 token。当前源码的初始化向导禁止新明文写入：交互流程须使用钥匙串，无终端流程须预先设置 `RUNNER_TOKEN`；安全存储不可用即中止。两者均不覆盖已有文件。

建议事先设置长随机 `RUNNER_TOKEN`，并保证启动 Bridge、Runner 的环境均可读取它。`env:` 不会把变量自动传给 launchd；后台环境或钥匙串读取须单独验证。`codebridge secrets status` 查看主配置密钥来源，`codebridge secrets migrate` 迁移主配置后按提示重启相关服务。控制器与发布者凭据尚不由当前命令统一迁移，见[安全策略](../../SECURITY.md)。

## Web 可独立开启

Web 不要求配置飞书或 Telegram，默认关闭。npm 用 `codebridge start --web`；源码用：

```bash
node apps/bridge/dist/cli.js start --web
```

要持久启用，在配置中增加：

```yaml
web:
  enabled: true
```

默认打开 `http://127.0.0.1:19790/workbench/`，端口以 `bridge.apiPort` 为准。Web 没有独立登录，请保持本机访问。不要为查看 Web 临时扩大 Runner 的监听范围。

打开「会话」后可在左侧添加项目目录，点项目旁的加号新建对话。手机从会话标题旁的按钮打开目录。运行总览、计划和权限入口见[工作台使用说明](system-settings.md#管理会话与计划)。

## 通道与第一次任务

源码版支持 Agent 定时任务和「待处理」总览。新计划建议先暂停保存，检查参数和通知目标，再选择是否试跑。具体操作见[任务说明](agent-tasks.md)。

源码版可从工作台的「管理 → 消息渠道」填写、验证并安全保存飞书或 Telegram 凭据，再单独应用连接；也可继续使用初始化向导。Telegram 首次应用前须设置用户或聊天允许名单。两者可同时启用。完整流程与环境变量限制见[渠道管理](channel-automation-roadmap.md)，飞书平台权限见[应用配置](feishu-app-setup.md)。

先在单聊发送 `/status`，核对目录和 Agent，再发一个不需要外部写操作的任务，例如“解释这个项目的 README”。使用前核对 Agent 权限策略，配置说明见[示例](../../examples/config.full.yaml)。

当前源码的飞书群聊可 @ 机器人发新任务、引用机器人回复续聊，并在回复中 @ 本轮提问者；npm `0.1.0` 尚未包含这组修复。不要用源码说明推断已安装 npm 包的群聊行为。

### 通过配置文件接入 Telegram

也可以在已有配置中加入下列片段。先让 Bridge 进程能读取 `TELEGRAM_BOT_TOKEN`，再把示例编号替换为允许使用的用户 ID。另设 `allowedChats` 时，两类限制共同生效。不要把真实凭据或成员 ID 提交到仓库。

```yaml
telegram:
  botToken: env:TELEGRAM_BOT_TOKEN
  allowedUsers: ["123456789"]
  pollingTimeoutSec: 25
```

## 遇到问题

| 现象 | 先检查什么 |
| --- | --- |
| 浏览器打不开 | 确认 Bridge 正在运行，启动时加了 `--web` 或保存了 `web.enabled: true`。按启动日志里的端口访问。 |
| 页面能打开，无法开始会话 | 确认 Runner 终端还在运行，两个进程使用同一份配置。到「管理 → Agent 与模型」检查安装与登录。 |
| 本机工作台可用，聊天没有收到回复 | 到「管理 → 消息渠道」检查连接和准入。飞书群还要检查机器人是否入群、是否需要 @，以及是否配置了对应事件。 |
| 切换聊天后看不到旧会话 | 在原聊天中发送 `/status` 核对目录，用 `/resume` 列出可用会话。绑定规则见[会话命令](commands.md#权限与运行边界)。 |

在源码根目录可运行 `node apps/bridge/dist/cli.js doctor` 检查配置。检查真实渠道前请使用专门的测试会话。

## Docker / 远程边界

当前完整安装路径是同一台 Mac 的 Bridge + Runner。容器与远程部署的反向出站链路存在限制，见 [Docker 说明](deploy/docker-host-runner.md)，不要据此承诺全部文件发送、通知与安全发布可用。
