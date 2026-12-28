# 接入本机 ACP Agent 与多机器人

这里介绍源码版的扩展入口。原有五个 Agent、飞书和 Telegram 主连接、Slack 本人私聊仍可独立使用。未添加账号时无需迁移旧配置。发布归档请先核对[交付状态](../release-status.md)。

想在同一个平台接两个机器人时，分别创建两个平台应用，再在 **管理 → 消息渠道 → 多机器人** 各登记一次。例如把一个飞书机器人绑定到代码项目和 Codex，另一个绑定到文档目录和已登记的 Kimi。两边的会话、配对、队列和回信独立。**只绑定你本人。** 这些机器人与本机 Agent 共用宿主身份。目录选择和 ACP 权限拒绝都不提供操作系统级隔离。

## 再接一个 Agent

适用于**已经安装且可信**、提供标准输入输出 [ACP](https://agentclientprotocol.com/protocol/transports) 的本机程序。先核对供应方文档中的实际启动方式。一个模型 API 地址无法直接作为 ACP 程序注册。

1. 在 Runner 所在主机进入允许它工作的项目。在下列示例中，把程序路径和参数换成实际值。使用源码版时，把 `codebridge-runner` 换成 `node "$HOME/CodeBridge/packages/runner-host/dist/cli.js"`，按实际安装位置调整。自定义配置时在 `acp` 之前加 `-c "$HOME/.codebridge/config.yaml"`，与正在使用的 Runner 保持一致。
2. 运行预览。它读取本地程序、固定参数及显式文件依赖，显示 revision，**不启动待登记程序**。禁止在参数中放入密钥、密码或临时授权地址。
3. 核对预览中的程序、工作目录、参数和修订。只在确定来源可信时使用第二条命令，替换完整修订。请勿自动串联两步。

```sh
codebridge-runner acp register acp-local --name "Local ACP" --cwd "$PWD" -- "$HOME/bin/example-agent" acp
codebridge-runner acp register acp-local --name "Local ACP" --cwd "$PWD" --approve "<核对过的完整 revision>" -- "$HOME/bin/example-agent" acp
codebridge-runner acp list
```

实例 ID 使用 `acp-` 前缀。后面是 1 至 48 个小写字母、数字、连字符或下划线，第一个字符须为字母或数字。每次登记的 HOME 与 XDG 目录独立。需要登录时按 CLI 返回的专属环境使用该工具自己的登录方式。账号的宿主文件权限和网络仍然存在。登记校验不能证明动态下载、间接依赖或项目钩子安全。

进入 **Agent 与模型**，刷新已登记实例。点实例的 **检测连接** 才启动握手。成功后选定同一项目目录，发送一条无副作用的测试问题。握手通过只证明协议连接。能否续聊取决于该实例的声明和真实响应。需要恢复但做不到时保留历史，手动新建会话。

- 本人飞书私聊、允许的 Telegram 管理员私聊可显式使用 `/backend acp-local`。确认当前工作目录与批准目录相同。普通群和临时委派不能借此获取新的个人工具。
- 本机定时任务可选择就绪实例，先检查和预览，再保持暂停运行一次。定时结果按原计划投递。新实例不注入宿主控制工具，不支持后台专项只读跟进或权限覆盖。
- 首版专注文本对话。协议声明与实际验证分开展示。没有厂商专用模型设置、原生审查、任意历史导入或自动 Skill 安装承诺。手动许可无法做到仅批准一次时会拒绝。
- 停用时使用 `codebridge-runner acp disable acp-local --revision "<当前完整 revision>"`。替换程序前先停用。再次登记后重新检测，核对依赖该实例的计划和配对。原排队请求不能自动换用同名新版。

### 用预设登记

工作台 **Agent 与模型 → 添加本机 ACP Agent** 和 `codebridge-runner acp presets` 都只查找程序。它们不会安装或启动第三方软件。Runner 的搜索路径可能和本机终端不同。找到程序后仍须核对预览、批准登记、完成必要登录，再检测连接。

```sh
codebridge-runner acp presets
codebridge-runner acp register acp-kimi --preset kimi --cwd "$PWD"
# 先核对上面打印的程序、固定参数、目录和修订，再单独运行下行。
codebridge-runner acp register acp-kimi --preset kimi --cwd "$PWD" --approve "<完整 revision>"
```

可用 `--program` 明确指定已安装的可执行文件绝对路径，用 `--name` 指定名称。给同一个程序登记不同项目时，每个项目用不同的实例 ID。预设参数固定。需要其他参数时使用上面的自定义命令格式。

| 预设 ID | 程序 | 启动参数 |
| --- | --- | --- |
| `agy` | Google Antigravity（AGY） | `agy acp --disable-telemetry` |
| `gemini` | Gemini CLI | `gemini --acp` |
| `kimi` | Kimi CLI | `kimi acp` |
| `qwen` | Qwen Code | `qwen --acp` |
| `goose` | Goose | `goose acp` |
| `copilot` | GitHub Copilot CLI | `copilot --acp --stdio` |
| `hermes` | Hermes Agent | `hermes acp` |
| `kiro` | Kiro CLI | `kiro-cli acp` |
| `openhands` | OpenHands | `openhands acp` |
| `openclaw` | OpenClaw Gateway | `openclaw acp` |
| `vibe` | Mistral Vibe | `vibe-acp` |
| `qoder` | Qoder CLI | `qoder --acp` |
| `auggie` | Augment Code | `auggie --acp` |
| `junie` | JetBrains Junie | `junie --acp true` |

**接入 AGY**　请先用 `agy acp --help` 确认本机提供 [Antigravity 原生 ACP](https://antigravity.google/docs/ide/extensions/acp/)。登记预览命令是 `codebridge-runner acp register acp-agy --preset agy --cwd "$PWD"`。审批时核对程序路径和修订。若需要登录，请使用该实例登记时显示的独立 HOME，按本机 AGY 的帮助完成授权。预设关闭遥测，保留工具授权询问。握手通过后再验证模型、权限和续聊。

启动形式参考 [ACP Agent 列表](https://agentclientprotocol.com/get-started/agents)、[Qwen Code](https://qwenlm.github.io/qwen-code-docs/en/developers/architecture/) 和 [Goose CLI](https://github.com/aaif-goose/goose/blob/main/documentation/docs/guides/goose-cli-commands.md)。各程序的登录、能力和恢复支持取决于本机版本。网关转接类程序还需单独核对其下游账号和会话策略。

## 在工作台添加机器人

1. 先让一个本机 ACP 实例通过检测，确认工作空间已登记。内置 ACP 需使用受支持的启动配置。Pi SDK、任意脚本和未就绪实例不在此入口的可选范围内。
2. 在 **管理 → 消息渠道 → 多机器人** 点击平台名，填一个便于辨认的名称，选择 Agent 和项目。已经用于主连接的机器人不能再作为附加账号使用。每个账号使用各自的平台应用。一个安装最多配置 32 个附加账号。
3. 微信使用单独的扫码授权。其他平台填写下表中的身份和凭据。点 **保存机器人** 后保持暂停。本机系统凭据库保存长期密钥，配置文件只保存引用。仅在本机受信工作台操作。
4. 点击 **启用连接**。核实平台连接后点 **发起本人配对**，用本人账号在目标机器人的私聊里发送一次性配对码。五分钟内回到工作台，逐项核对账号、会话、Agent 和目录，再点 **核对并绑定**。不要把配对码发到群里。
5. 发一句不需要访问业务数据的简单问题，再追问一句。检查原私聊、工作台 **最近会话** 和投递状态。多个机器人应分开续聊。测试时只向获准的专用测试会话发送。
6. **暂停**保留绑定。**解除绑定**阻止原账号继续发起和收取结果，并尝试取消未完成的工作。已经执行的动作不会被撤销。修改 Agent、目录或凭据前先解除绑定并暂停。**移除**只移除连接设置，保留本机历史、凭据库条目和投递证据。

| 平台 | 准备工作 | 范围和限制 |
| --- | --- | --- |
| 飞书 | 独立应用 ID、App Secret、长连接、接收消息事件、读取原消息和发送私聊权限 | 使用飞书国内版。核对原生发送人和原消息。群审批与告警留在原主连接 |
| [Telegram](https://core.telegram.org/bots/api) | 数字机器人 ID 和 Bot Token，独占长轮询 | 保留已有 Webhook 并拒绝冲突连接。拒绝群、转发和代发 |
| Slack | 应用 ID、工作区 ID、Bot Token、App Token，权限见下节 | Socket Mode，本人私聊和原线程 |
| [微信](https://github.com/Tencent/openclaw-weixin) | 选 **微信 → 获取微信二维码**，用本人微信核对并授权，必要时在本机工作台输入手机显示的数字 | 使用 iLink 机器人通道，仅接收发给机器人的单人文本。不会同步好友聊天。仅接受当前支持的固定服务域，跨区重定向等未支持的状态会停止绑定 |
| [企业微信](https://github.com/WecomTeam/aibot-node-sdk) | 智能机器人长连接 Bot ID 和 Secret，允许单聊收发 | 以回调的原生用户 ID 配对，缺少有效时间戳的消息不受理。回复使用平台的 Markdown 通道 |
| [钉钉](https://github.com/open-dingtalk/dingtalk-stream-sdk-go) | 企业内部应用 Client ID 和 Client Secret，开启 Stream 模式和机器人单聊发送权限 | 仅接收同企业的员工消息，回信走官方机器人接口，忽略消息附带的 Webhook |
| [Discord](https://docs.discord.com/developers/events/gateway) | Application ID、Bot Token 和允许接收私信的机器人 | 校验 Gateway 身份和一对一会话，关闭群组、服务器消息及自动提及 |

### 看到异常时

- **待配对** 表示连接已建立，尚未放行个人消息。微信扫码和本人配对分别验证平台凭据与本机使用权，缺一不可。
- **需检查** 时先检查网络、平台事件订阅、使用人、Agent 状态和项目是否仍有效。企业微信与钉钉只核对已认证连接和原生标识，不会主动同步通讯录。换人、离职或账号变更请立即解绑。
- **结果待核实** 时先看原会话和执行记录。没有明确回执时不会自动重发，也不允许直接移除有待核实记录的账号。平台受理和客户端阅读是两件事。离线期间的补发能力取决于平台。
- 新增账号不启用附件、群命令、审批按钮、外发和部署工具。Agent 收到的 ACP 权限询问会自动拒绝。若另一个程序直接使用了主机已有的文件、凭据或网络权限，CodeBridge 无法用该选项实现沙箱。
- 本机模拟覆盖了授权、断线、撤销、去重、投递与恢复。每个平台的真实账号、事件权限、消息送达和各版本 ACP 兼容性仍需分别验证。

## 启用 Slack

准备单个工作区内自己管理的应用。只处理该账号本人和应用的一对一文字消息，支持原私聊及原线程续聊。没有频道、文件、群授权、代本人发信或发布入口。**绑定后对方可使用指定的本机个人 Agent**，只允许绑定你自己。

1. 在 [Slack 应用后台](https://api.slack.com/apps) 启用 [Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/)，创建具有 `connections:write` 的应用级令牌。允许 App Home 接收消息。订阅 [message.im](https://docs.slack.dev/reference/events/message.im/)。
2. 机器人需要 `im:history`、`chat:write` 和 `users:read`。分别用于接收私聊、回复原对话和核实使用人。应用不会主动遍历全工作区聊天或同步通讯录。更新权限后按 Slack 要求重新安装。Socket Mode 不需要向公网暴露 Bridge。
3. 打开 **管理 → 消息渠道 → Slack**。输入应用 ID、应用级令牌与机器人令牌。先验证机器人，再选择就绪的 Agent 与获准目录。保存后单独启用连接。保存使用系统钥匙串。使用启动环境引用时由主机管理令牌，不在网页中改写。
4. 在本机点击 **生成配对码**，仅在本人和该应用的 Slack 私聊中发出。回到本机核对工作区、使用人、私聊和执行范围，点击 **核对并绑定**，确认是本人。配对码过期就重新生成。配对消息不会交给 Agent。
5. 发两条简单问题，检查能否续聊及是否回到原线程。在 **运行总览** 核对消息来源及拓扑。断线期间可能存在缺口，工作台会提示。结果不明时核对原消息，禁止通过再跑一次任务补发。

**暂停连接**保留原配对。**解除绑定**撤销原访问范围，阻止后续回复并尝试取消在途工作。已经执行的操作不会因此复原。工作目录、实例或修订变化时，先单独解除旧绑定，重新核对后配对。更换原生应用或工作区不能直接继承历史权限。首版 Slack 不使用 Pi SDK，不接受被替换过启动命令的内置配置。遇到不支持的权限审批或中途补充，请回到本机重新核实。

## 团队协作与待办

在 Skills 详情里查看关联操作。技能标签 `operation:example.inspect` 只引用同 ID 的已审核操作供展示。安装或更新技能不会给群成员新增权限。**协作 → 群组授权** 可核对成员实际权限、版本失效和停写。保留原有群策略、个人拒绝与私密确认。

对于经审核选择显式申请的操作，先核查，再由原提问人在原话题引用核查回复发「申请处理」。后端按同一目标和参数复查，私聊审批通过后才可能执行。重启、消息变化或超时后请重新核查。旧包不会自动改成这种交互。详见[群协作](feishu-collaboration.md)。

**待处理 → 事项跟进** 依据可信原消息展示接管、审核、计划、告警和个人助手的各自进度。未找到确切关联的记录分开显示。已由本人决定的事项保留原决定。程序结束、业务核验和消息回执分别显示。

## 升级与旧版共存

- 不要把旧 Web、Bridge 或 Runner 的成功启动视作新功能验证。新请求使用带约束的执行入口，不支持时停止。只读检查实例、入口、计划与在途回执再切换。
- 受信渠道适配器可提交平台回贴。普通 Web 或携带共享令牌的 HTTP 请求不能指定渠道回复目标，也不能认领实际投递。需要外发时使用原来独立授权的发布者入口。
- 降级前停新增入口，核对原绑定、待执行、暂停、待审批、未核实投递和计划。保留新的去重凭据及已撤销决定。旧端无法解释时先隔离，不直接用旧服务接管同一目录。受管部署另见[本机安全发布](safe-deployment.md)。
