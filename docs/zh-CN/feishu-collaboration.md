# 飞书协作权限

本文先介绍既有单项目授权。群策略使用独立的 HTTPS 或 CLI 路径，配置见下文。一个群只能使用其中一条路径。

在工作台「渠道 → 飞书」添加第二位管理员，保存渠道设置。需要委托操作时，在「协作权限」里逐项指定群、项目、环境、动作和成员。撤销时移除对应授权并保存。移除管理员时同时移除其操作授权。成员可以在群里 @ 机器人发送 `/my-access` 查看当前群的授权。

- 唯一超级管理员由主机配置 `access.superAdmin` 指定。缺省时，只有同时在 `access.admins` 中的发布器绑定负责人能使用个人 Agent。两者均未设置时，没有飞书用户可进入宿主会话。CodeBridge 自身发布还要通过原有发布器的身份检查。
- 普通管理员和成员使用独立文字问答，不能插队、批准或控制宿主任务。按群、话题、发送者隔离，最近六条上下文仅存内存，闲置 30 分钟或重启后不再沿用。使用 `access.collaborationModel` 或 Pi 默认模型，需要该模型已配置授权。私聊仍先检查准入，业务动作只接受已授权群的原生文本。
- 查询可指定个人，也可留空对本群开放。群内查询结果对全群可见，只接入允许在群内公开结果的工具。其他动作要求指定管理员。告警自动采集继续使用已配置的监控来源。原有告警结案和表情规则单独生效，新增管理员不会自动成为新告警群的默认审批人。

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
4. 可在群内发送 `/my-access`。所有者可说“给 @示例成员甲 开一下查工单权限”“这个群全员开通查工单”“暂停本群所有写入”。个人变更使用飞书原生 @，一次一人。先在本群配置别名，按提示在原话题回复完整确认指令。查询授权不会改配置。工作台「渠道 → 飞书 → 协作权限」可查看默认授权、个人例外、近期提案和执行状态，也可暂停群写入或撤销成员权限。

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
