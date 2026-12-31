# 飞书协作权限

主机所有者的群内普通消息直接进入当前 Agent 或原告警话题。“开通”“查看权限”“我来处理”不会被当作群管理或工单指令。管理群权限请用 `/group-policy` 加具体要求，查看目录用 `/cap`，接管已登记的技术单用 `/takeover`。普通成员可在群里申请使用个人 Agent，已配置受限助手的成员继续使用该助手。

已登记的专项排查请在原话题发送 `/takeover`，多笔待办时按私聊提示选择。普通群聊不会送入工单分类器。已接管事项的私聊跟进保持原有身份和消息核验。受限助手和真实消息重放使用群协作协议 2，升级旧部署时请先核对 Bridge 和 Runner 的协议版本。

## 群聊沙盒

### 路由与授权演练

在「协作 → 群聊沙盒」选择当前机器人可访问的群，选择最近 1、6、24 或 72 小时，点「读取消息」。本机通过 macOS 身份验证后才读取所选窗口，需有可运行 Swift 的命令行工具。验证失败时不会自动改用个人登录。此功能使用 Bot 的群历史和成员读取权限。

群列表发现话题后再读取回复，最多读取 10 页。仅显示本群可核实的真人消息。跨窗口引用、在窗口前创建的话题和缺少参与证据的消息可能无法还原。点击「检查路由」按 ID 复核，普通引用不继承话题授权。即使列表中存在消息，也可能因未 @ 或证据不足而无法触发。

申请卡只在浏览器预览。模拟批准、拒绝、撤销和快进只影响演练副本。真实消息的当前判定不能证明当时走过的路径。这里不运行 Agent，不查询业务，不发送飞书消息。附件只显示可核实的元数据。临时状态闲置 15 分钟清除，切换群或时间窗请先重置。报告不包含正文、真实消息 ID 和审批令牌。没有独立观测证据的计数显示未验证。

### 离线模拟与受限助手重放

在工作台打开「协作 → 群聊沙盒」。选择虚构群、客服、权限和执行情景，输入演练消息。选择「请求处理」可以测试本人群内确认或负责人私聊代批。可切换为旁观成员试点按钮，观察拒绝记录。模拟提交后丢失回执时，点击「仅回查」核对结果，模拟写入次数应保持一次。

点「选择本机工具」可从已核验的群能力包、Runner 可见的 Skill、任务声明的 CLI 和已缓存的 MCP 工具中选取演练对象。也可以输入 CLI 命令名并选择 Agent，只检查命令是否可见，不传命令行参数。Skill 按当前可见的 Agent 核对声明的依赖，工具清单只读取元数据。清单变化后请刷新。未声明读写性质的工具默认只读，可切换模拟写入。

演练使用简化字段生成示例参数，不复制真实值、Skill 指令、服务地址或凭据。MCP 通过独立的标准输入输出模拟服务运行，其他模板使用本地模拟 CLI。实际跑的是群授权、审批及回执流程。通过演练不能证明原工具能登录、符合全部参数约束或能执行业务。测试权限只在演练中生效。

「一键验收」按当前对象新建独立场景，不使用协作模型。已上架群能力包沿用其查询申请、审批人、私聊预览、预计影响条数和两步申请声明。只读验收覆盖查询、拒绝、越权、负责人在群和群外的审批。未开放申请的包改为检查无权成员无法申请。不支持核查的包会跳过并提示。模拟写入还覆盖本人确认、负责人代批、取消、过期、原文变更、退群、撤权、执行失败和丢失回执后的只读回查。可导出 JSON 对照预期、实际阶段及模拟写入次数。手动演练时可在同一话题切换发起人和旁观成员，或在审批期间模拟权限变化。

每场演练只使用独立临时目录、虚构记录和隔离工具。群消息、负责人私聊及卡片只在当前工作台展示，不能证明真实渠道送达。模拟写入只记录在测试目录。默认用本地规则识别意图，勾选「使用协作模型」后，每次发送都要确认是否将本轮文字和演练上下文交给配置的模型服务。不要输入真实客户信息。点击「重置演练」清除当前状态并更换场景，空闲 15 分钟后自动失效。

## 真实消息重放

在「协作 → 群聊沙盒」切换到「真实消息重放」。选择已纳管群和当前成员，读取最近 1、6、24 或 72 小时的历史消息。范围较大时最多读取 500 条群消息再筛选该成员。列表不完整时请缩短时间范围。只能对原生提及当前机器人的文字消息发起真实查询。粘贴原话可分析路由和权限，不能替代原消息。要继续核查，可用粘贴内容筛选历史消息并选中原文。

1. 确认分析后，协作模型接收选中的消息、可用工具的参数定义与已审核的 Skill。连续五位及以上数字在本机替换，其他文字可能含个人信息。请核对内容及模型服务的数据使用范围。
2. 工作台展示当前有效授权、模型选择和本机还原的参数。这里使用当前权限和业务状态，不还原消息发送当时的数据。受限助手沿用其模型配置。主机所有者、个人临时授权和旧项目授权不走该入口。
3. 核对查询的环境、对象及方向后，可在两分钟内确认一次只读查询。后端重新读取成员和消息、重验授权及包指纹。仅运行单独声明为只读且只有 inspect 阶段的能力包，沿用本机的执行身份。审核包本身须遵守只读契约。重放在本地审计中标记，业务工具可能保留访问记录。
4. 只显示工具允许公开的结论。若结果不明确，按提示核对。重放不发送消息、不创建审批卡、不进入业务预览或执行阶段。若需实际处理，请通过原群正常流程发起。

## 管理真实群授权

进入 **协作 → 群组授权**，选定群后先核对环境和群默认权限。群协作规则需要所有者在飞书私聊确认，五分钟内有效。变更后刷新工作台查看结果。

| 需要做什么 | 在哪里设置 | 谁确认 |
|---|---|---|
| 允许未授权成员申请查询 | 群协作规则 → 可申请查询。仅开放已审核且声明 `requestAccess: true` 的工具 | 负责人选择仅查本次、1 小时、10 小时、7 天或永久只读 |
| 让长期只读成员申请单笔修改 | 群协作规则 → 只读提写，另行申请开启群写入 | 负责人私聊核对完整操作后仅批准本次 |
| 允许受限助手申请额外查询 | 编辑助手，勾选「允许申请本群已开放的查询」 | 仍需符合本群可申请清单，成员拒绝优先 |
| 提前结束查询权限 | 限时只读 → 收回限时查询 | 本机确认后立即收回对应票据，不影响其他工具 |

权限申请卡默认在负责人所在的原群发出。负责人不在群或选了「仅私聊」时，转发负责人私聊。申请有效期为 24 小时，10 小时仅为预选值。批准后重新查询原单，结果回原话题，绝不自动修改。限时只读不能提写，重复批准同一工具的限时授权会重置到期时间。编辑助手时可把该工具选为长期只读，生效后移除重复票据。关闭工具的查询申请会收回对应限时权限。

支持直接处理的包声明 `processingRequest.start: message` 和预计影响条数。原群确认还需 `requesterDelivery: group`，只公开脱敏摘要。强制私聊预览的包始终私聊确认。旧两步包继续由原提问人在原话题引用核查结果回复「申请处理」。执行后核对影响条数、回执与业务状态，结果不明时用 `/group-check <提案编号>` 只读核实，勿重复提交。详见[扩展与升级](agent-and-channel-extensions.md)。

对于允许原群确认的直接处理包，如果脱敏后无法区分已核实的对象，工具可在本次 `preview` 返回布尔值 `privateOnly: true` 和完整的 `privatePreview`。此时发起人只在私聊确认，群内只显示进度。缺少私聊预览或无法确认送达时停止，不重新向群里发卡。仅返回 `privatePreview` 不切换投递位置。`privateOnly: false` 不能覆盖强制私聊或改变审批人。如果工具本身无法确定对象，停止并请求补充信息。

这些策略复用群授权库。存在申请投递设置、申请清单或限时票据时，发布器会阻止切换到不支持 `group-review-v1` 的版本。

管理群协作时，从工作台顶部的 **协作** 进入。手机端从 **更多** 进入。群权限与聊天准入分别设置。

| 想做什么 | 入口 |
| --- | --- |
| 查看某个群或成员能用什么，收回授权或停写 | 协作 → 群组授权 |
| 查看已审核的包、版本和可用范围 | 协作 → [能力目录](#能力包和群授权) |
| 核对谁能临时使用个人 Agent，何时失效 | 协作 → [临时授权](#群内临时使用个人-agent) |
| 复查操作过程与结果 | 协作 → 操作记录 |
| 设置连接、聊天准入或维护旧项目授权 | 管理 → 消息渠道 → 飞书 |
| 选择告警审批人 | [任务 → 告警](feishu-alert-triage.md) |
| 接手一次非标准请求，再把结论发回原群 | [原话题接管与私聊预览](#专项接管) |

下文先介绍旧的单项目授权。新群策略使用 HTTPS 或 CLI 能力包。同一个群只使用其中一条授权路径。

在工作台「管理 → 消息渠道 → 飞书」添加第二位管理员，保存渠道设置。需要委托操作时，在「协作权限」里逐项指定群、项目、环境、动作和成员。撤销时移除对应授权并保存。移除管理员时同时移除其操作授权。成员可以在群里 @ 机器人发送 `/my-access` 查看当前群的授权。

- 唯一超级管理员由主机配置 `access.superAdmin` 指定。缺省时，只有同时在 `access.admins` 中的发布器绑定负责人是所有者。两者均未设置时，没有飞书用户可进入宿主会话。CodeBridge 自身发布还要通过原有发布器的身份检查。
- 普通管理员和成员默认使用独立文字问答，不能插队、批准或控制所有者的任务。按群、话题、发送者隔离，最近六条上下文仅存内存，闲置 30 分钟或重启后不再沿用。使用 `access.collaborationModel` 或 Pi 默认模型，需要该模型已配置授权。私聊仍先检查准入，业务动作只接受已授权群的原生文本。
- 查询可指定个人，也可留空对本群开放。群内查询结果对全群可见，只接入允许在群内公开结果的工具。其他动作要求指定管理员。告警自动采集继续使用已配置的监控来源。原有告警结案和表情规则单独生效，新增管理员不会自动成为新告警群的默认审批人。

## 受控 CLI 的调用凭据

已审核的 CLI 可显式声明 `adapter.invocationProof: hmac-v1`。不声明时仍用原来的 JSON。启用前由维护者为独立的工具目录（0700）准备只允许本机用户读取的 32 字节随机密钥文件 `.invocation-key`（0600），不能放入能力包、版本库或日志。Bridge 在策略检查后将原始 envelope、input、毫秒过期时刻 expires、随机 nonce 和包 digest、epoch 序列化为 payload 字符串，对其 UTF-8 原始字节计算 HMAC-SHA256，发送 payload 与十六进制 mac。工具必须先验签，再核实应用、群、版本、操作、有效期和成员边界，原子消费 nonce，拒绝重放。凭据有效 30 秒。共享主机账号仍是信任边界，不能隔离同一用户下可读密钥的进程。

可同时声明 `adapter.numericRoles`，将多个必填字段映射到各自认可的原文标签。编号须能唯一对应标签，不按出现顺序猜测。权限申请获批之后，查询只有返回 `verified: true` 且状态为 `ready` 或 `no_op` 才会标为查询完成。未核实或需升级时请查看原话题，勿重复提交。

## 核对飞书确认卡

蓝色卡头用于操作审批、回群预览或事项选择，橙色用于授权。先看环境、目标群或使用人，再核对操作正文。临时授权的截止时间和本次确认按钮的有效期分别显示。多笔工单逐行选择，选择一项不代表批准执行。

处理后原卡移除按钮。请以结果文字为准，执行中或结果待核实时不要重复提交。私聊里的完整参数和确认码不会再出现在结果卡。最近 256 张卡片的展示摘要只保留在当前飞书连接实例的内存里，重启或缓存淘汰后仍会显示处理结果。普通群聊和话题继续使用原生富文本回复。

## 群内临时使用个人 Agent

同事在已允许的群里 @ 机器人提问，机主在飞书私聊选择授权位置和时长。可选 1 小时、10 小时（默认）、7 天或长期，从批准时起算。申请卡 24 小时内有效。同一位置重复申请只恢复卡片中的原问题。

| 获批位置 | 可以使用 | 需要另外申请 |
|---|---|---|
| 普通群聊 | 在普通聊天中换任务、换工具或继续提问 | 进入任何话题 |
| 话题 A | 在 A 内处理多个问题 | 普通群聊、其他话题或新话题 |

机主从话题申请改选普通群聊时，原话题中的问题不会执行。引用其他位置的消息不会改变使用范围。Agent 可以按需读取本群可见历史，分别回复各自的原消息。其他群和私聊不继承授权。管理员命令、已有告警审批及发布仍需对应身份。

**只授权给可信成员。** Agent 复用你的 Skill 和 CLI 登录态，可能读取本机文件或以你的账号写入生产。CodeBridge 不另做逐笔业务审批。工具自身需要交互确认时由当前使用者按原有规则处理。群聊隐私提示不能保证文件隔离。只在确认能接受此风险时批准。

在工作台「协作 → 临时授权」按人和位置撤销。过期、退群或撤销后系统拒绝新的任务并请求停止在途运行。已提交的外部操作无法自动撤销，先核对回执。

**升级与回退。** Runner 至少需要两个并发位置，给机主保留一个。停用同事入口、排空旧实例并一致性备份 `group-grants.sqlite` 后，同步升级 Bridge 和 Runner。启动时在事务内把旧 `temporary_agents` 记录迁到普通群聊，保留原到期和撤销时间。新旧实例不能共用迁移后的表。回退前停用同事入口，保留最新数据并核对备份和撤销记录。真实群测试、并发登录与隐私样本验收完成前不向同事开放。

## 使用示例

在已授权的群里发送 `/action example prod query example_item` 查询。在群主聊天流按群策略 @ 机器人。使用 `/action example local task_pause example_task` 暂停任务时，该任务必须同时属于当前群和项目对应的绝对工作目录。预览后由本人在原话题或直接回复预览，五分钟内发送预览中的 `/confirm-action` 指令。预览未送达、无法证明先后顺序、来源已修改或当前授权失效时不执行。执行结果不明时先核实目标状态，避免再次发起。

除暂停本地任务外，必须登记已审核的 HTTPS MCP 工具 ID、服务版本和精确地址。查询要求只读，业务审批、业务写入、发布和回滚要求生产写入级别。发布和回滚目标为完整的 40 位小写提交哈希。授权只允许调用指定工具，不能传入脚本或任意参数。工具接收 `project`、`environment`、`action`、`target`、`idempotencyKey`，须自行校验范围、实现幂等，并在 `structuredContent` 中回传相同字段和 `ok: true`。查询可附加群内可见的 `publicSummary`。没有匹配工具时保持关闭。

## 交互验证范围

| 入口 | 读写路径 | 事件和失败反馈 | 恢复与终态 | 验证状态 |
| --- | --- | --- | --- | --- |
| Web | 渠道页读取和保存管理员、项目授权 | 版本冲突或无效配置拒绝保存 | 配置持久化后重新读取 | implemented，模拟 API 和浏览器交互 |
| Agent | Runner 独立模型调用，仅传文字 | 最终文本、失败、结束事件 | 重启丢弃问答历史，不恢复个人会话 | implemented，本地模拟模型 |
| 飞书 | 消息分流、本人命令、原消息复核 | 回传预览、拒绝原因或执行回执 | 持久化预览和执行状态，重复确认不重复调用 | implemented，模拟 SDK 和业务工具 |
| Telegram | 保持原渠道入口和读写逻辑 | 原事件和错误路径 | 原恢复和反馈逻辑 | 不接入本次飞书授权 |

未在生产验证可达性及完整闭环。上线前先核对超级管理员和协作模型，分别用普通成员、第二管理员和本人检查权限，再启用已审核的项目工具。

## 能力包和群授权

源码构建提供 `codebridge cap`。在宿主机上用运行 Bridge 的系统账号操作。审核与启停由本地文件权限保护，持有该账号权限的进程也能修改审核库。技能只提供意图和话术，不能替代业务端的数据范围校验。

在数据目录的 `capabilities/example.lookup/` 下准备非空的 `SKILL.md`、`capability.yaml` 和可选的 `assets/`。目录权限为 0700，文件为 0600，不使用符号链接。以下是只读示例，地址和凭据引用需换成受信任的服务与本地配置。

```yaml
id: example.lookup
version: v1
displayName: 示例查询
summary: 查询指定记录的状态
visibility: group
environments: [test]
risk: read_only
sideEffects: false
supportedPhases: [inspect]
allowedConfirmations: [none]
defaultConfirmation: none
inputSchema:
  type: object
  additionalProperties: false
  required: [ref]
  properties:
    ref: {type: string, maxLength: 40}
adapter:
  kind: http
  url: https://example.invalid/lookup
  authSecretRef: env:CODEBRIDGE_GROUP_EXAMPLE
outputGate:
  maxPublicSummaryChars: 500
  forbiddenPublicPatterns:
    - {pattern: 'internal', flags: i}
```

本地工具改用 `adapter.kind: cli` 和 `command` 绝对路径，移除 URL 和授权引用。可执行文件放在包外且禁止其他用户修改。将所有静态资源逐项列入 `adapter.assets`，例如 `[assets/rules.json]`。运行态数据和凭据留在包外，驱动负责固定额外依赖和业务范围。审核会固定规范化配置、技能原文、资源路径和内容、可执行文件内容或 HTTPS 端点与凭据引用。

```sh
codebridge cap discover
codebridge cap validate "$DATA_DIR/capabilities/example.lookup"
codebridge cap publish "$DATA_DIR/capabilities/example.lookup" --data-dir "$DATA_DIR"
codebridge cap list --data-dir "$DATA_DIR"
codebridge cap inspect example.lookup --data-dir "$DATA_DIR"
codebridge cap audit --limit 50 --data-dir "$DATA_DIR"
```

先将 `DATA_DIR` 设为目标实例的数据目录。发现命令只列候选名称和类型，不执行工具或自动上架。上架须核对文件和摘要，交互输入 yes，非交互使用已独立审核的 `--approve <digest>`。每次重新发布都会使旧授权失效，包括同版重发。每次调用重新核对审核库，文件变化后须重新发布并确认群授权。

所有者在群里发送 `/cap`只能看到公开目录，私聊还可查看 `owner_private`。该类能力不能授予群成员。新群可发送“/group-policy 全群开通示例查询”，也可以原生选择多位群成员，例如“/group-policy 这个群开通示例查询和示例修复，给 @示例甲、@示例乙 开通修复权限，其他人只能查询”。示例修复需单独上架。首批能力须能确定唯一共同环境。核对群默认权限、个人例外、影响人数及写入开关后由所有者确认。全群默认权限包含以后入群的人。个人拒绝优先，恢复默认会移除个人例外。

写能力用 `risk: production_write`、`sideEffects: true` 和 `supportedPhases: [inspect, preview, execute, verify]`，按需指定 `allowedConfirmations` 和 `defaultConfirmation`。可选发起人 requester、所有者 owner 或指定审批人 designated_approver。后者需明确“/group-policy 全群开通示例修复，由 @示例甲 审批”。写入默认关闭，首次授予写能力须在授权预览确认开启。已暂停的写入需另行确认恢复。模型只提议 inspect 和 preview，执行与回查由 Bridge 控制。

沿用下方接口合同，**能力包响应使用 publicSummary 替代旧 summary**，只填适合在群里公开的纯文本。超长或命中禁用规则时替换成通用提示并停止生成提案。可选的 auditDetail 只入本地审计，不得含凭据。开启 `requirePrivatePreview: true` 后预览必须返回 privatePreview，完整预览只发给确认人。按钮绑定消息、确认人和一次性令牌。普通交互卡片直接点选。只有明确提供备用文字指令的兼容消息才按提示使用 `/group-confirm`。以卡片更新和回执为准，SDK 的 cardAction 不转发即时弹窗。超时或结果不明使用 `/group-check` 核实，不能重放写入。

- `codebridge cap revoke --chat <chat> [--user <id>]` 撤销整群或指定成员，`codebridge cap disable <id>` 全局停用。可在工作台「协作」查看版本和操作记录，在「群组授权」停写或撤权。独立的 catalog.sqlite 与 group-grants.sqlite 需与数据目录一起保护。停用、撤权使待确认提案失效，已提交的业务请求不会被撤回。
- 旧 groupPolicies 继续按原配置执行。先为各项旧能力准备对应版本的包，核对原技能和业务校验，再执行 `codebridge cap migrate --chat <chat>`。确认后该群以独立授权库为准，默认停写。不会删除旧配置，回退旧版前须检查旧配置是否会恢复已撤销权限。与旧 feishuGrants 冲突时拒绝开通。更换应用身份后需重新加载 Bridge，并按新应用重新授权。
- `codebridge doctor` 包含本地检查。仅在获准测试群使用 `codebridge doctor --group-access --probe-chat <chat> --probe-message <message>` 读取机器人、成员及原消息。自检不发送消息。PASS 表示实测可用，FAIL 表示确认失败，WARN 表示存在限制，UNKNOWN 表示未核实。近一天的私聊送达和事件记录不能证明所有成员可达或后台仍已订阅。

### 以所有者身份验证群协作

在已授权群里原生 @ 机器人，说“按群里的流程查一下示例记录”，也可输入 `/group-run 查询示例记录`。只接受所有者本人发送的群内纯文字。使用本人在该群获得的能力和审批要求，不代入其他成员。若只给其他成员授权，所有者也无法调用。暂停写入期间只提供仍获准的只读能力。该入口不能嵌套其他命令。未关联专项工单的普通对话仍可使用个人 Agent。意图不清时会要求补充说明。

普通真人群协作在开始处理时异步添加 OnIt，完成或失败后只清理本应用的表情。表情接口故障不阻塞回复。告警话题保留原有状态表情，私聊不添加群表情。

### 本机检查与开停写

以本机服务所属账号运行，先指定本实例的数据目录、已登记的群、环境和用户。以下命令使用虚构的测试环境。只处理 Catalog 群授权，不操作旧项目授权。

```sh
codebridge cap grants --data-dir "$DATA_DIR" --chat oc_example
codebridge cap explain --data-dir "$DATA_DIR" --chat oc_example --user ou_example --capability example.lookup
codebridge cap disable-write --data-dir "$DATA_DIR" --chat oc_example --environment test --dry-run
codebridge cap enable-write --data-dir "$DATA_DIR" --chat oc_example --environment test --dry-run
```

根据当前状态选择一个开关命令。去掉 `--dry-run` 后需在终端核对并确认，非交互模式传入独立审核的 `--approve <digest>`。摘要绑定应用、群、环境、当前版本和变更范围。开写前检查所有绑定和审批方式，遇到失效或停用的包时仍允许停写。操作记录在本地，群内不发送开关通知。生效后版本递增，旧待确认请求作废。查询结果只说明本地策略，实际调用还需重新核对成员和数据权限。

### 审批恢复与升级

首次启用时在 `group-grants.sqlite` 新建 `proposal_journal` 并一次性导入原 `group-proposals.json`。部署前单独审核已有库的结构变更，确保旧实例已停止接收审批，保护原 JSON、授权库及关联 WAL 文件。原文件保留，仅用于核对。新旧版本不可并发写入，回退前须核对迁移后的决策、在途请求和未送达回执，避免使用旧快照继续审批。

目录授权变更在同一事务中记录确认、提案状态和授权。业务工具在事务外执行，已知终态与公开回执一起保存。启动时恢复未送达结果，执行中断标为结果不明，使用原话题的 `/group-check <提案编号>` 只读核实。重启不自动重试业务写入。飞书消息发送结果不明且超过去重窗口时须人工核实。旧配置文件写入和独立审计库不在该事务内。

## 专项接管

所有者可以直接在群里引用成员的原提问或机器人对这条提问的回复，@ 机器人继续核查。系统只关联同群的原生消息。有待确认、执行中或结果不明的操作时，先核对原卡和回执。没有技术排查单的普通追问走当前对话，引用内容不授予写入权限。只有实际登记的技术排查单才能接管。

仅限已迁入 Catalog 的飞书群。每张单绑定应用、群、话题、原消息正文和提及对象、发起人及群权限版本。Owner 须在原群内。升级不授予成员新的权限，也不启动私人宿主会话。

所有者在原话题接管后，系统按当前应用、群和环境选择排查方式。

- **没有匹配的已审核专项包**时，默认转交所有者自己的飞书私聊个人 Agent。系统使用私聊通知的发送回执定位会话，把已复核的群原文、关联提问和已有查询结果标记为不可信线索。个人 Agent 可用本机已有的只读工具和技能排查，结果留在私聊。直接追问即可，同时有其他专项单时请引用这条通知。私聊通知发送失败时可重新接管。通知发出后若自动转交失败，接管仍保留，请先在私聊核对任务是否已启动，再补充问题。
- **有匹配的 `owner_private` 专项包**时，沿用下方的专项工具和私聊审批流程。即使只有只读包，也不会同时启动个人 Agent。已接管的专项单不会因为工具调用失败而切换到个人 Agent。

轻量接管沿用个人会话的工具权限。交接提示要求只读排查，生产写入、改库或对外发送前，必须在私聊列出目标、影响范围、具体操作、回查和回退方案，等所有者针对该方案明确确认。群消息和接管动作均不构成授权。此要求由个人 Agent 和本机工具执行，提示词本身无法强制隔离宿主权限。需要系统强制审批时请使用专项包。

### 直接说出你的要求

| 场景 | 可以这样说 | 系统行为 |
|---|---|---|
| 成员求助 | “这个问题转技术看看” | 可直接描述问题，或引用机器人刚才的回复。模型可建议升级，已审核查询返回 `escalate` 也会登记。不会自动启动宿主 Agent |
| 所有者接管 | `/takeover` | 在原话题使用，必要时附上升级单编号。接管不批准写入 |
| 私聊续查 | “再核对一下之前的记录” | 轻量接管可直接追问个人 Agent。专项单可引用私聊消息或审批卡，或在只有一笔活跃单时直接提问 |
| 拟定方案 | “给我出个修复方案” | 个人 Agent 先提供方案待本人确认。专项单须群已开写且有已审核的执行服务，点击私聊卡片确认后才会写入，取消和继续排查均作废旧卡 |
| 轻量接管后反馈 | “帮我拟一条群回复” | 核对私聊卡片中的来源群、提问人和正文，再选择「发送并结案」「仅结案」或「取消」 |
| 沉淀经验 | “把这次处理整理成标准流程” | 对本人已完成并通过回查的专项操作，在私聊中点按钮后才生成本机草稿，不自动上架或授权 |

单据有效期为 30 分钟。私聊选择卡单张最多四项，可翻页。明确引用无关或已失效的消息不会改用其他单。选择仅绑定本轮请求。请勿在群里粘贴私聊预览。


### 在私聊确认回群

私聊卡片底部的“本轮回复已结束”只表示这轮 Agent 已经返回结果。业务进度请查看接管通知和回群确认卡。

轻量接管后直接与个人 Agent 对话。Agent 用 `fcb case preview` 在接管通知所在的私聊会话生成预览，无需手工输入命令。只写简短业务结论和下一步，不含提及、链接、SQL、凭据或个人资料。过滤只能拦截部分敏感内容，发送前请核对全文。更改文案后请核对新卡，旧卡失效。卡片最多 5 分钟有效，不能超过工单期限。

- **发送并结案** 会引用原提问并提醒提问人。收到飞书回执后才结案。投递失败时在有效期内使用同一消息标识重试，不重新执行排查或修复。
- **仅结案** 保留私聊结果，不发群消息。**取消** 只作废预览，可以继续排查。
- 口头同意不会触发这条回群通道。发送和结案都不证明生产操作已执行。升级前已接管且没有私聊回执绑定的旧单不能补用新按钮。

专项路由只接受枚举意图，不接受模型给出的单号、审批决定或授权参数。引用的原提问仅作待核实线索，只关联同一成员在本群的协作消息。保留本人原生文字、群成员、话题与消息复核。模型会收到该轮请求、必要的上下文和已审核查询描述，请提前确认数据使用范围。未接入个人 Agent 转交回调的适配器仍沿用原专项流程，没有专项查询工具时只能分析线索。

相同群和相同审核版本的专项操作第二次回查通过后，私聊提示所有者评估是否沉淀。重复操作不能证明根因相同。结果不明时先核实执行服务和本地审计，禁止重新发起写操作。

<details>
<summary>高级用户可用的原有入口</summary>

保留 `/escalate 问题描述`、`/takeover 编号`、`/case 编号 排查要求`、`/case 编号 提案 目标及范围` 和 `/case 编号 生成草稿`。原有纯文字确认机制仅用于适用的标准能力和兼容消息，专项执行必须使用 Owner 私聊卡片。

</details>

### 专项工具接入

Bridge 与 Runner 须同时升级。专项运行时使用独立的无工具推理分支，不启动 ACP，也不把终端、浏览器、个人凭据交给模型。只有明确标记 `owner_private`、声明 `caseScope` 且在接管时已审核的 HTTPS 包可用。凭据由部署方提供，必须在业务服务端实际区分查询、预览、回查和执行权限。服务须独立校验身份、数据对象和幂等性。未实现这些约束时不要接入。这里只提供通用协议，不内置业务接口、数据库账号或任意 SQL 执行器。

只读查询示例使用虚构地址，凭据只允许 inspect。接入时核对实际应用、群和环境，禁止复用写凭据。

```yaml
id: example.case.lookup
version: v1
displayName: 示例专项查询
summary: 只读查询指定记录的当前状态
visibility: owner_private
caseScope:
  appId: cli_example
  chats: [oc_example]
environments: [test]
risk: read_only
sideEffects: false
supportedPhases: [inspect]
allowedConfirmations: [none]
defaultConfirmation: none
inputSchema:
  type: object
  additionalProperties: false
  required: [ref]
  properties:
    ref: {type: string, maxLength: 40}
adapter:
  kind: http
  url: https://example.invalid/inspect
  authSecretRef: env:CODEBRIDGE_GROUP_CASE_READ_LOOKUP
outputGate:
  maxPublicSummaryChars: 500
```

专项执行包单独声明 `production_write`、`sideEffects: true`、`supportedPhases: [preview, execute, verify]`、`allowedConfirmations: [owner]`、`defaultConfirmation: owner`、`requirePrivatePreview: true`。为 `caseScope.readSecretRef` 配置独立的预览和回查身份，如 `env:CODEBRIDGE_GROUP_CASE_READ_PLAN`。执行专用身份放在 `adapter.authSecretRef`，如 `env:CODEBRIDGE_GROUP_CASE_WRITE_ACTION`。也可分别用 `keychain:codebridge.group.case-read.` 和 `keychain:codebridge.group.case-write.` 前缀。

沿用四阶段协议。信封额外包含 escalationId 和 requesterId。预览须提供完整 privatePreview、targetRef、freezeHash、expiresInSec、正整数 expectedCount、全部通过的 checks、verifyPlan 和 rollbackPlan。执行前服务须重算并核验目标及参数快照。执行回执的 affectedCount 必须等于预期值，回查须核实相同操作及其业务不变量。只允许通过 Owner 的私聊卡片批准专项操作。群成员看不到专项查询和私密预览，标准能力的审批策略保持不变。

### 脱敏经验与草稿

```sh
codebridge cap experiences --data-dir "$DATA_DIR"
codebridge cap scaffold --experience "$SIGNATURE" --data-dir "$DATA_DIR"
codebridge cap test "$DATA_DIR/case-drafts/$SIGNATURE"
codebridge cap diff "$CANDIDATE_DIR" --data-dir "$DATA_DIR"
```

从本机经验列表取得 SIGNATURE。生成目录包含 `capability.yaml.draft`、`SKILL.md` 和 `cases.json`。草稿是待补全的测试模板，只引用经验编号与次数，不复制真实参数或执行服务。重复生成不会覆盖。离线测试只验证输入样例和输出规则，不请求真实端点。准备独立的候选目录 CANDIDATE_DIR，补齐业务条件、输入约束、授权和独立回归用例后运行 validate 和 diff。旧审核包不可读时 diff 仅列可核对的元数据。上架与群授权仍须分别审核。

## 群策略与 HTTPS 或本地 CLI 工具

仅在源码版本中提供。默认关闭，不继承个人 Agent、浏览器或终端权限。部署方先登记经过审核的工具，准备群技能和确认人，核对配置后再启用。群内消息不能注册工具、修改地址或替换身份。请先用独立测试群验证。

```yaml
access:
  groupCapabilities:
    example.lookup:
      enabled: true
      revision: v1
      environments: [test]
      endpoint:
        url: https://example.invalid/lookup
        authSecretRef: env:CODEBRIDGE_GROUP_LOOKUP
      risk: read_only
      side_effects: false
      supportedPhases: [inspect]
      allowedConfirmations: [none]
      inputSchema:
        type: object
        additionalProperties: false
        required: [ticket]
        properties:
          ticket: {type: string, pattern: '^[A-Z0-9]{6,30}$'}
  capabilityPresets:
    lookup:
      - {id: example.lookup, revision: v1, confirm: none}
  groupPolicies:
    - platform: feishu
      chatId: oc_example_group
      environment: test
      writeEnabled: false
      skills: [ticket-support]
      aliases: {查工单: lookup}
      allow: {default: [], users: {ou_example_member: [lookup]}}
```

在数据目录的 `group-skills/ticket-support/SKILL.md` 放置以下内容。只读取指定目录的正文，禁止软链跳转。不要存入凭据或真实样本。

```markdown
---
id: ticket-support
mode: collaboration
capabilities: [example.lookup]
---
收集工单号 ticket，缺失时追问，调用 example.lookup 核查，只反馈可公开的核查结论。
```

### 审核和使用

1. 网络工具只允许绑定明确的 HTTPS 地址。凭据使用专用 `env:CODEBRIDGE_GROUP_...` 或 `keychain:codebridge.group....` 引用。业务服务负责身份映射、工单归属、数据范围和结果脱敏。禁止把授权码、SQL、内部调试信息放进群可见的 summary。
2. 审核技能正文、别名、预设、工具版本、目标地址、环境和输入 Schema。完成构建后可在仓库根目录运行下列离线检查，核对输出后将对应摘要填入群策略的 `reviewedDigest`。缺失或不匹配时群工具停用。摘要包含整个能力目录和预设，改变共享配置后需逐群重新核对。摘要用于检测变化，保护配置及审批权仍依赖操作系统权限。
3. 在飞书订阅成员退群事件 `im.chat.member.user.deleted_v1`，允许读取群成员、读取原消息和回复。退群事件会清理个人放行、作废旧提案。实时查成员只能判断当前在群，未收到退群事件时无法证明中间是否退过群。出现订阅中断，先暂停写入并复核名单。
4. 可在群内发送 `/my-access`。所有者可发送“/group-policy 给 @示例成员甲 开一下查工单权限”“/group-policy 这个群全员开通查工单”“/group-policy 暂停本群所有写入”。个人变更使用飞书原生 @，一次一人。先在本群配置别名，按提示在原话题回复完整确认指令。查询授权不会改配置。工作台「协作 → 群组授权」可查看默认授权和个人例外，也可暂停群写入或撤销成员权限。近期操作见「协作 → 操作记录」。

```bash
node --input-type=module <<'JS'
import fs from 'node:fs';
import { parse } from './apps/bridge/node_modules/yaml/dist/index.js';
import { ConfigSchema } from './packages/core/dist/index.js';
import { groupReviewDigest } from './apps/bridge/dist/group-policy-runtime.js';
const dir = process.env.DATA_DIR || process.env.HOME + '/.codebridge';
const cfg = ConfigSchema.parse(parse(fs.readFileSync(dir + '/config.yaml', 'utf8')));
for (const p of cfg.access?.groupPolicies ?? []) console.log(p.chatId, groupReviewDigest(cfg, dir, p));
JS
```

### 接口合同

网络请求使用 POST JSON，禁止重定向。本地 CLI 使用相同的 JSON 请求和响应，分别通过标准输入和标准输出传递。只读和预览请求由模型提议，Bridge 验证后注入 envelope。模型不能指定调用人、环境、阶段执行权或请求编号。服务端独立认证 Bridge 并复核数据范围。input 仅允许已审核 Schema 字段。所有响应包含 ok、原 requestId、phase 和允许在该群公开的 summary。

| 阶段 | 接口要求 |
| --- | --- |
| inspect | 只读。返回 status，只有 ready 允许继续，其他状态立即反馈 |
| preview | 必须无副作用。ready 还需 targetRef、freezeHash、expiresInSec、非空且全部通过的 checks。预览要让确认人能识别对象与影响 |
| execute | 后端复核权限、预览和确认来源，业务端核对版本与幂等键。成功返回 receiptId、idempotencyKey、affectedCount。明确未提交时返回 ok=false、status=failed、committed=false 和原幂等键 |
| verify | 按回执或幂等键只读核实。返回 verified 和对应 receiptId，未拿到回执时还须返回原幂等键。未通过不宣称成功 |

写能力必须声明 production_write、side_effects 为 true、preview 和 execute、支持的确认模式，以及 verify 或另一个只读 verifyCapabilityId。可指定 inspectCapabilityId 要求先以同一输入核查。群配置需显式启用写入。绑定的 confirm 可为 requester、owner 或 designated_approver，最后一种还需 approvers。确认人回复预览中的 `/group-confirm` 指令，最长五分钟。未确定是否提交或回查失败时只允许 `/group-check` 查询，不重新写入。

业务幂等键按环境、动作、业务目标与冻结版本计算。服务端应为同一对象同一版本提供稳定标识，落实事务条件和持久化幂等约束。请将数据目录限定为本机服务用户可读写。提案记录包含业务参数和原始身份，不得公开或提交仓库。

### 本地 CLI 适配

将某项能力的 endpoint 整体替换为下列结构。例子使用虚构路径和无效的示例摘要。保持其他能力和群策略字段不变，重新审核来源和群策略摘要。

```yaml
endpoint:
  command: /opt/example/bin/ticket-check
  sha256: '0000000000000000000000000000000000000000000000000000000000000000'
  timeoutMs: 20000
```

- 使用固定绝对路径的专用可执行文件，禁止软链、组写及其他人写。核对源码和依赖后，用 `shasum -a 256 /opt/example/bin/ticket-check` 取得文件摘要。保护安装目录、解释器、下游程序和数据源配置，文件摘要只覆盖入口文件。
- 启动时不拼 shell 命令，不接收额外参数，工作目录为程序所在目录，环境只传 PATH 和 LANG。不要注册通用终端、数据库客户端或通用脚本解释器。进程仍以 Bridge 的系统身份运行，最小环境无法替代操作系统隔离。
- CLI 从标准输入读取一个包含 envelope 和 input 的 JSON 对象，向标准输出写一个不超过 64 KiB 的 JSON 响应。程序需要独立限制身份、数据范围、查询模板和子进程生命周期。不要在响应中回传原始日志、个人信息或凭据。
- 预览和写入之前核对回查入口。执行超时后只读查证，禁止用再次写入探测结果。接入前验证底层服务的确认和审计要求，群授权不能替代原有系统的执行授权。
