# CodeBridge 群聊权限与执行隔离方案

设计稿 · 2026-12-15 · 基线 0db7e44 · 尚未实施

## 1. 目标

任何群都可以通过 @ 提问。成员可以描述需求、补充材料和提交建议。只有经后端验证的授权可以改变系统。能提问、能查什么、能改什么、能看到哪些结果分别判定。

## 2. 已核实的现状

- 飞书普通命令有角色判断，告警话题另走分支。公开命令包含 /steer、/stop、/continue、/new。自然语言提交仍取会话权限。见 packages/channel-feishu/src/bridge.ts:669、1226 和 packages/router/src/command-help.ts:95。
- apps/bridge/src/cli.ts:282–303 从关联会话取后端、目录与权限。packages/runner-host/src/server.ts:293–311 向 Agent 注入服务级 FCB_TOKEN，packages/backends/src/acp/acp-session-runner.ts:501 合并父进程环境。单改命令名单无法限制普通自然语言任务。
- apps/bridge/src/deployment.ts:153–178 对自身发布核验负责人、原消息、Run 与意图。其他项目和业务工具有各自的授权边界。未做线上写入探测。

## 3. 推荐默认权限

| 来源 | 允许 | 限制 |
|---|---|---|
| 新群、外部群 | 首次 @、原话题续聊、公开问答 | 禁止内部查询、宿主工具、个人账户和任意发信 |
| 已授权内部群成员 | 按业务范围查脱敏数据、补充事实、提出变更 | 不可代批、执行写入或控制他人的任务 |
| 被提醒的跟进人 | 反馈进展，按授权确认当前待办 | 被 @ 本身不授予额外权限 |
| 已核验负责人本人 | 在获准项目和环境内明确发起操作 | 引用、转发和他人指令不能替代授权 |
| 告警采集器 | 读取已配置来源、原卡表情、规定的提醒和受控流程 | 禁止从告警正文新增权限或扩展范围 |
| 其他机器人 | 直接 @ 才接入，可在原话题受限接力 | 无审批、私有数据和写工具 |
| 身份未知或验证失败 | 必要的身份提示 | 不进入特权执行 |

身份以应用、租户及稳定的用户标识绑定。私聊准入、群管理员、业务审批人、发布负责人独立管理。姓名、群主身份、邀请人和自称均不能授权。发起人有权查不代表全群有权看。

## 4. GitNexus 调用链

普通消息与自动告警共用 submitAndStream，图谱识别两个直接入口。执行侧 executeRunInner 调用 buildAgentEnv。通道负责验证事件，Bridge 统一判断，Runner 隔离，工具服务执行前再查。动态图谱未覆盖的外部服务需要独立验收。

## 5. 语句依赖

对 buildAgentEnv 第 296 行的 PDG 切片命中方法入口。结合第 300 行确认凭据来源。此结果不能证明子进程之外的授权有效，须以真实隔离进程和模拟资源分别验证环境、网络和文件边界。

## 6. 设计

### 6.1 每轮身份与上下文

1. 飞书事件校验来源、类型、租户、应用、群、原消息、话题、版本及发送者。区分本人、成员、自动监控、外部机器人、未知。服务端生成回合来源，不接受模型自报。网页、转发、文件、日志、记忆和引用只作为证据。Web 与 Telegram 独立认证。
2. 每个 Turn 保存主体、来源、策略版本和初始权限上限。每次执行取初始上限、当前角色、群策略、项目、环境、目标、工具与数据权限的交集。撤权立即生效，新授予权限不能追溯旧任务。缺失或冲突默认拒绝。
3. 同话题共享公开内容，执行会话按租户、群、话题、主体、权限域、项目和后端隔离。通过脱敏话题摘要承接多人讨论，保留发言来源。隔离模型历史、记忆、进程池、附件、临时目录及恢复 ID。敏感结果只送允许的接收者，无法验证目的地时只返回受限提示。
4. 只允许本人控制本人任务，跨人 /steer、停止、继续、重置、压缩、换模型、换目录和审批均在转发前拒绝。其他成员可创建自己的补充回合。本人插队改变动作或目标需重新核验，超时不得恢复旧授权。普通群、告警群、菜单、别名、卡片按钮、引用回复、私聊均遵循同一后端策略。

### 6.2 执行环境与工具

- 公开问答使用无工具推理。受限查询运行在独立系统身份或隔离容器，空工作目录、最小环境、只读授权材料、网络默认拒绝。禁止访问宿主浏览器、SSH、钥匙串、日常账号、本机管理端口、项目密钥及个人配置。模型认证由可信代理持有。无法验证隔离的后端拒绝受限任务。
- 受限 Agent 不持有共用服务令牌。工具仅接收短时可撤销凭证，绑定调用者、运行、动作、对象、参数范围和目的地。服务端从凭证还原身份；不可凭请求体改 runId、群或身份。禁用任意命令、通用 HTTP、SQL、浏览器、插件安装及高权限 MCP。权限弹窗不能升级受限会话。
- 用受控查询接口限定项目、订单、店铺、字段、条数和频率，结果在入模前裁剪。只读文件系统无法约束网络写入。查询自身有副作用的接口按写处理。群成员不可批量导出、跨群发送、读取全群历史或任意 @。发文件只允许当前任务的授权产物。
- Codex、Claude、Pi、OpenCode、通用进程分别实测。嵌入式工具也需隔离。对任何未验证适配器禁止继承宿主身份。默认高权限用户也使用独立执行环境，避免网页或引用内容引导泄露。

### 6.3 有权限的写入

- 成员只可提出请求，按群策略决定是否允许创建待办。合并重复提案，限频，禁止未经确认的批量催办。负责人可从可信私聊或管理工作台审阅预览。同一动作本人已经明确授权并覆盖预览时复用，避免重复确认。
- 冻结操作者、原消息版本、动作、项目、环境、目标、完整参数、前置状态、影响、回退方案、期限及策略版本。发布固定提交和产物摘要。审批人变化、撤回、编辑、撤权、新决定或参数变化即失效。“收到”不触发执行。“是的”只能确认已展示、唯一绑定且允许简短确认的提案，使用服务端时间判先后。
- 批准后派发独立受控任务，原会话不提权。工具执行前重新验证授权和目标状态。原子占用授权，保存幂等键，外部调用后回读并保存回执。超时、断线、重启先核实结果，未知时暂停。批量写先预览、单条试跑、回读后分批，异常立即停。
- 代码编辑、提交、远端推送、合并、发布、回滚、业务改数、配置和 SKILL 修改分开授权。工具许可、业务步骤审批、长期流程审批互不替代。现有本机发布认证保留。

### 6.4 告警和后台

- 自动监控独立于群聊，校验群、发送应用及原卡。保留去重、原卡状态、待办提醒和普通“收到”恢复等待。被提醒人没有业务写权。建议普通成员 DONE 仅作为反馈，授权跟进人可关本单，批量仅审批人通过冻结清单确认。此项改变现行成员结案规则，需另行决定。结案不等同业务恢复。
- 保留已有可验证的长期授权。动作、环境、来源、单据、次数、金额上限、有效期及业务条件都由可信工具核实。仅有文字说明或模型推断就只读并交审批。重大写入默认逐单确认。不得从群聊自行扩大长期规则。
- 后台跟进冻结创建者、权限上限、原群、收件人、截止时间和任务类型。每次调度重验，离群、撤权、到期或案件终止即停。成员只可获准创建有期限的只读跟进。普通定时任务、修改他人任务、任意命令默认禁止。旧任务无可信来源先暂停，禁止以本机管理员身份补跑。机器人接力限轮、限频、去重。

## 7. 上线顺序

P0 封住未授权入口。先限制跨人控制和历史会话恢复，分离服务凭据。没有隔离执行器时只提供无工具问答，无法提供则明确提示暂停。先在模拟环境验收，再选一个群试点。

P1 按群开放业务查询。逐个接入脱敏工具，核对原话题、结果可见范围、调用额度和旧告警规则。权限不齐的写动作转待确认。

P2 接入独立审批与执行。首批选一种可预览、可回读、可去重的动作，再分别验收发布和业务写操作。先升级能拒绝旧请求的工具服务和 Runner，再启用 Bridge。版本不兼容禁止高权限操作。紧急停写保留采集与只读。回退先撤销令牌，禁止回退到全员共享高权限。

## 8. 验收矩阵

| 表面 | 入口与读取 | 写入和事件 | 异常、恢复与终态 | 阶段 |
|---|---|---|---|---|
| 飞书 | 普通群、外部群、私聊、告警、机器人 | 按人分权，原生 @ 只投原话题 | 插队、离群、旧回复、重复事件无提权，明确反馈 | P0–P2 |
| Agent | 后端、池、工具、记忆 | 实测拿不到宿主权限和控制凭据 | 换后端、超时、恢复不升级，拒绝留审计 | P0–P2 |
| Web | 独立登录与审批 | 变更绑定预览和账号 | 伪造来源、旧令牌、重复确认拒绝 | P0–P2 |
| Telegram | 独立身份与群策略 | 不继承飞书授权 | 缺授权拒绝，原通道反馈 | P0–P2 |

新机制均为 planned。实施后每项分别记录 implemented、reachable、closed-loop。模拟测试覆盖同名、假冒、附件、跨群、转发、并发审批、断线、混合版本、旧任务恢复和机器人循环。拒绝时验证执行器调用次数为零及外部状态不变。允许时验证只执行一次、回读一致、反馈范围正确。真实群与生产操作另行授权。

## 9. 风险与观测

记录来源、主体、策略版本、目标、动作摘要、拒绝依据、审批和核验结果。审计不含密钥及原始群消息。统计越权拒绝、未知写入、等待时长、重复通知。策略服务故障时停用受保护操作。已发出的请求转对账。限制每人和每群并发，为自动告警预留资源。

## 10. 涉及文件

下节列出已核实的实施入口与测试。优先复用现有真实来源、审批、队列和投递记录。具体隔离运行环境、凭证协议和存储迁移按阶段单独复核。

## 11. 实施上下文

<details><summary>代码位置、测试与版本依据</summary>

~~~json
{
  "implementation_context": {
    "task_summary": "按真实主体隔离执行和结果投递",
    "acceptance_criteria": [
      "未授权写入零执行",
      "不跨人继承权限",
      "已授权动作不重放"
    ],
    "evidence_provenance": {
      "schema_version": 2,
      "head_commit": "0db7e44f5d578f22e537e75acae3906fa5a5817e",
      "generated_plan_path": "docs/plans/2026-12-15-gitnexus-plan-feishu-group-permission-boundaries.md",
      "global_dirty_digest": {
        "algorithm": "sha256",
        "canonicalization": "gitnexus-evidence-provenance-v2 NUL-framed UTF-8 records",
        "value": "0a9c85780067d9afcd0764f307b60891e3cee927ee11eaeb5ec7826d10fd82cd"
      },
      "cited_path_manifest": [
        {
          "path": "apps/bridge/src/agent-task-followups.test.ts",
          "object_kind": {
            "head": "regular",
            "index": "regular",
            "worktree": "regular",
            "untracked": "absent"
          },
          "state": "clean",
          "rename_from": null,
          "rename_to": null,
          "head_digest": "sha256:ea86e5a0e80a49299bc783e59348aa03386c53499aede24e24cd56ccddb569f6",
          "index_digest": "sha256:ea86e5a0e80a49299bc783e59348aa03386c53499aede24e24cd56ccddb569f6",
          "worktree_digest": "sha256:ea86e5a0e80a49299bc783e59348aa03386c53499aede24e24cd56ccddb569f6",
          "untracked_digest": "absent"
        },
        {
          "path": "apps/bridge/src/agent-tasks.ts",
          "object_kind": {
            "head": "regular",
            "index": "regular",
            "worktree": "regular",
            "untracked": "absent"
          },
          "state": "clean",
          "rename_from": null,
          "rename_to": null,
          "head_digest": "sha256:2841af7b938e726251787b7e000ffdd000f61ed48d9e8540f78965a6f47bfbaf",
          "index_digest": "sha256:2841af7b938e726251787b7e000ffdd000f61ed48d9e8540f78965a6f47bfbaf",
          "worktree_digest": "sha256:2841af7b938e726251787b7e000ffdd000f61ed48d9e8540f78965a6f47bfbaf",
          "untracked_digest": "absent"
        },
        {
          "path": "apps/bridge/src/cli.ts",
          "object_kind": {
            "head": "regular",
            "index": "regular",
            "worktree": "regular",
            "untracked": "absent"
          },
          "state": "clean",
          "rename_from": null,
          "rename_to": null,
          "head_digest": "sha256:2f054320f1003fa6b0ae95a9105907628f83c5531827fb574efa11c044eb4114",
          "index_digest": "sha256:2f054320f1003fa6b0ae95a9105907628f83c5531827fb574efa11c044eb4114",
          "worktree_digest": "sha256:2f054320f1003fa6b0ae95a9105907628f83c5531827fb574efa11c044eb4114",
          "untracked_digest": "absent"
        },
        {
          "path": "apps/bridge/src/deployment.test.ts",
          "object_kind": {
            "head": "regular",
            "index": "regular",
            "worktree": "regular",
            "untracked": "absent"
          },
          "state": "clean",
          "rename_from": null,
          "rename_to": null,
          "head_digest": "sha256:7fb5756392ff336280a0f0d3b01abe231bc458fea4851dda6f4b367cc535e217",
          "index_digest": "sha256:7fb5756392ff336280a0f0d3b01abe231bc458fea4851dda6f4b367cc535e217",
          "worktree_digest": "sha256:7fb5756392ff336280a0f0d3b01abe231bc458fea4851dda6f4b367cc535e217",
          "untracked_digest": "absent"
        },
        {
          "path": "apps/bridge/src/deployment.ts",
          "object_kind": {
            "head": "regular",
            "index": "regular",
            "worktree": "regular",
            "untracked": "absent"
          },
          "state": "clean",
          "rename_from": null,
          "rename_to": null,
          "head_digest": "sha256:631ddc570417965d73c972f7e398a164bd8197ee8b0cdcce1eb374087b152e78",
          "index_digest": "sha256:631ddc570417965d73c972f7e398a164bd8197ee8b0cdcce1eb374087b152e78",
          "worktree_digest": "sha256:631ddc570417965d73c972f7e398a164bd8197ee8b0cdcce1eb374087b152e78",
          "untracked_digest": "absent"
        },
        {
          "path": "apps/bridge/src/feishu-alert-monitor.ts",
          "object_kind": {
            "head": "regular",
            "index": "regular",
            "worktree": "regular",
            "untracked": "absent"
          },
          "state": "clean",
          "rename_from": null,
          "rename_to": null,
          "head_digest": "sha256:25d4eb4650a929ea0b631cec2880441eee4a72936c414db59f3961de784f6646",
          "index_digest": "sha256:25d4eb4650a929ea0b631cec2880441eee4a72936c414db59f3961de784f6646",
          "worktree_digest": "sha256:25d4eb4650a929ea0b631cec2880441eee4a72936c414db59f3961de784f6646",
          "untracked_digest": "absent"
        },
        {
          "path": "apps/bridge/src/feishu-alert-status.test.ts",
          "object_kind": {
            "head": "regular",
            "index": "regular",
            "worktree": "regular",
            "untracked": "absent"
          },
          "state": "clean",
          "rename_from": null,
          "rename_to": null,
          "head_digest": "sha256:c5bab7b3522e1b15a8cdff40eba7b9d89da8f93e29608adb26c4a7d8f5bfe3a6",
          "index_digest": "sha256:c5bab7b3522e1b15a8cdff40eba7b9d89da8f93e29608adb26c4a7d8f5bfe3a6",
          "worktree_digest": "sha256:c5bab7b3522e1b15a8cdff40eba7b9d89da8f93e29608adb26c4a7d8f5bfe3a6",
          "untracked_digest": "absent"
        },
        {
          "path": "apps/bridge/src/feishu-group-reply.test.ts",
          "object_kind": {
            "head": "regular",
            "index": "regular",
            "worktree": "regular",
            "untracked": "absent"
          },
          "state": "clean",
          "rename_from": null,
          "rename_to": null,
          "head_digest": "sha256:c3a42660a80881f39a7dc730f8b634a2f4ac62fb706918a9615d2fc1404671d0",
          "index_digest": "sha256:c3a42660a80881f39a7dc730f8b634a2f4ac62fb706918a9615d2fc1404671d0",
          "worktree_digest": "sha256:c3a42660a80881f39a7dc730f8b634a2f4ac62fb706918a9615d2fc1404671d0",
          "untracked_digest": "absent"
        },
        {
          "path": "apps/bridge/src/outbound-api.test.ts",
          "object_kind": {
            "head": "regular",
            "index": "regular",
            "worktree": "regular",
            "untracked": "absent"
          },
          "state": "clean",
          "rename_from": null,
          "rename_to": null,
          "head_digest": "sha256:bd96ee3f54eb3b4dadd9169d64e3b684f73f6d8c8b749173665c3f34d27cff1c",
          "index_digest": "sha256:bd96ee3f54eb3b4dadd9169d64e3b684f73f6d8c8b749173665c3f34d27cff1c",
          "worktree_digest": "sha256:bd96ee3f54eb3b4dadd9169d64e3b684f73f6d8c8b749173665c3f34d27cff1c",
          "untracked_digest": "absent"
        },
        {
          "path": "apps/bridge/src/outbound-api.ts",
          "object_kind": {
            "head": "regular",
            "index": "regular",
            "worktree": "regular",
            "untracked": "absent"
          },
          "state": "clean",
          "rename_from": null,
          "rename_to": null,
          "head_digest": "sha256:671fc44cc4f6f8a55dd31939b402cc4cd23c071b5b69267c56c687020b3806c0",
          "index_digest": "sha256:671fc44cc4f6f8a55dd31939b402cc4cd23c071b5b69267c56c687020b3806c0",
          "worktree_digest": "sha256:671fc44cc4f6f8a55dd31939b402cc4cd23c071b5b69267c56c687020b3806c0",
          "untracked_digest": "absent"
        },
        {
          "path": "apps/bridge/src/session-api.test.ts",
          "object_kind": {
            "head": "regular",
            "index": "regular",
            "worktree": "regular",
            "untracked": "absent"
          },
          "state": "clean",
          "rename_from": null,
          "rename_to": null,
          "head_digest": "sha256:0286ae0c5ce65ac89881a7fae84ab8d8e67d219c593dcde9352bebcb302a0c0e",
          "index_digest": "sha256:0286ae0c5ce65ac89881a7fae84ab8d8e67d219c593dcde9352bebcb302a0c0e",
          "worktree_digest": "sha256:0286ae0c5ce65ac89881a7fae84ab8d8e67d219c593dcde9352bebcb302a0c0e",
          "untracked_digest": "absent"
        },
        {
          "path": "apps/bridge/src/session-api.ts",
          "object_kind": {
            "head": "regular",
            "index": "regular",
            "worktree": "regular",
            "untracked": "absent"
          },
          "state": "clean",
          "rename_from": null,
          "rename_to": null,
          "head_digest": "sha256:a7c0100cfbed9fd0822a862cac901e59fc2817c9f5e0da62dbb4f0b0d27332e3",
          "index_digest": "sha256:a7c0100cfbed9fd0822a862cac901e59fc2817c9f5e0da62dbb4f0b0d27332e3",
          "worktree_digest": "sha256:a7c0100cfbed9fd0822a862cac901e59fc2817c9f5e0da62dbb4f0b0d27332e3",
          "untracked_digest": "absent"
        },
        {
          "path": "apps/bridge/src/session-runtime-api.ts",
          "object_kind": {
            "head": "regular",
            "index": "regular",
            "worktree": "regular",
            "untracked": "absent"
          },
          "state": "clean",
          "rename_from": null,
          "rename_to": null,
          "head_digest": "sha256:6c0a2e90b41f26320d0a9cb0c946b05c51cdcd9e3d80b84af2da15d20011ceb6",
          "index_digest": "sha256:6c0a2e90b41f26320d0a9cb0c946b05c51cdcd9e3d80b84af2da15d20011ceb6",
          "worktree_digest": "sha256:6c0a2e90b41f26320d0a9cb0c946b05c51cdcd9e3d80b84af2da15d20011ceb6",
          "untracked_digest": "absent"
        },
        {
          "path": "apps/bridge/src/task-followup.ts",
          "object_kind": {
            "head": "regular",
            "index": "regular",
            "worktree": "regular",
            "untracked": "absent"
          },
          "state": "clean",
          "rename_from": null,
          "rename_to": null,
          "head_digest": "sha256:22812670e5c8297f1a37d84e1cc4a23060d00d5b9a2bd7a13194e149a2033479",
          "index_digest": "sha256:22812670e5c8297f1a37d84e1cc4a23060d00d5b9a2bd7a13194e149a2033479",
          "worktree_digest": "sha256:22812670e5c8297f1a37d84e1cc4a23060d00d5b9a2bd7a13194e149a2033479",
          "untracked_digest": "absent"
        },
        {
          "path": "packages/backends/src/acp/acp-session-runner.ts",
          "object_kind": {
            "head": "regular",
            "index": "regular",
            "worktree": "regular",
            "untracked": "absent"
          },
          "state": "clean",
          "rename_from": null,
          "rename_to": null,
          "head_digest": "sha256:9d9724a73028592b5a5a744fdecd68caaccb1f037ef429a6927c867ae355d5a7",
          "index_digest": "sha256:9d9724a73028592b5a5a744fdecd68caaccb1f037ef429a6927c867ae355d5a7",
          "worktree_digest": "sha256:9d9724a73028592b5a5a744fdecd68caaccb1f037ef429a6927c867ae355d5a7",
          "untracked_digest": "absent"
        },
        {
          "path": "packages/backends/src/acp/headless-client.ts",
          "object_kind": {
            "head": "regular",
            "index": "regular",
            "worktree": "regular",
            "untracked": "absent"
          },
          "state": "clean",
          "rename_from": null,
          "rename_to": null,
          "head_digest": "sha256:f8cda7e4f079e657e606fc039d533d23cd29cb0af4198939960f729791aeed0c",
          "index_digest": "sha256:f8cda7e4f079e657e606fc039d533d23cd29cb0af4198939960f729791aeed0c",
          "worktree_digest": "sha256:f8cda7e4f079e657e606fc039d533d23cd29cb0af4198939960f729791aeed0c",
          "untracked_digest": "absent"
        },
        {
          "path": "packages/channel-feishu/src/bridge.ts",
          "object_kind": {
            "head": "regular",
            "index": "regular",
            "worktree": "regular",
            "untracked": "absent"
          },
          "state": "clean",
          "rename_from": null,
          "rename_to": null,
          "head_digest": "sha256:b3e68357632b2fc03a7ae4da11839d87499f7cb8b2c1fae0c7684222ea365c6f",
          "index_digest": "sha256:b3e68357632b2fc03a7ae4da11839d87499f7cb8b2c1fae0c7684222ea365c6f",
          "worktree_digest": "sha256:b3e68357632b2fc03a7ae4da11839d87499f7cb8b2c1fae0c7684222ea365c6f",
          "untracked_digest": "absent"
        },
        {
          "path": "packages/router/src/command-help.ts",
          "object_kind": {
            "head": "regular",
            "index": "regular",
            "worktree": "regular",
            "untracked": "absent"
          },
          "state": "clean",
          "rename_from": null,
          "rename_to": null,
          "head_digest": "sha256:10107747f4599fb3f47f75db064051c736a923749796bf80ce0de9b427822123",
          "index_digest": "sha256:10107747f4599fb3f47f75db064051c736a923749796bf80ce0de9b427822123",
          "worktree_digest": "sha256:10107747f4599fb3f47f75db064051c736a923749796bf80ce0de9b427822123",
          "untracked_digest": "absent"
        },
        {
          "path": "packages/runner-host/src/server.test.ts",
          "object_kind": {
            "head": "regular",
            "index": "regular",
            "worktree": "regular",
            "untracked": "absent"
          },
          "state": "clean",
          "rename_from": null,
          "rename_to": null,
          "head_digest": "sha256:349ef9211a3927f84579d5cb6d6171c468708b5efad126e7e43a05d8f0eec1f6",
          "index_digest": "sha256:349ef9211a3927f84579d5cb6d6171c468708b5efad126e7e43a05d8f0eec1f6",
          "worktree_digest": "sha256:349ef9211a3927f84579d5cb6d6171c468708b5efad126e7e43a05d8f0eec1f6",
          "untracked_digest": "absent"
        },
        {
          "path": "packages/runner-host/src/server.ts",
          "object_kind": {
            "head": "regular",
            "index": "regular",
            "worktree": "regular",
            "untracked": "absent"
          },
          "state": "clean",
          "rename_from": null,
          "rename_to": null,
          "head_digest": "sha256:a8e64e34c5b23c63b91fba82cb4b37efdf603647c7ca7e6bcb989d27e1f59603",
          "index_digest": "sha256:a8e64e34c5b23c63b91fba82cb4b37efdf603647c7ca7e6bcb989d27e1f59603",
          "worktree_digest": "sha256:a8e64e34c5b23c63b91fba82cb4b37efdf603647c7ca7e6bcb989d27e1f59603",
          "untracked_digest": "absent"
        }
      ]
    },
    "primary_symbols": [
      {
        "symbol": "submitAndStream",
        "file": "packages/channel-feishu/src/bridge.ts",
        "lines": "1190–1233",
        "role": "回合来源"
      },
      {
        "symbol": "buildAgentEnv",
        "file": "packages/runner-host/src/server.ts",
        "lines": "293–311",
        "role": "进程凭据"
      }
    ],
    "related_symbols": [
      {
        "symbol": "executeRunInner",
        "relationship": "CALLS",
        "relevance": "启动校验"
      }
    ],
    "execution_path": [
      "通道",
      "Bridge",
      "Runner",
      "工具",
      "投递"
    ],
    "pdg_constraints": [
      {
        "description": "子进程环境在启动路径生成",
        "affected_statements": [
          "packages/runner-host/src/server.ts:296"
        ],
        "implementation_consequence": "隔离前禁止注入服务令牌"
      }
    ],
    "architectural_patterns": [
      {
        "pattern": "回读原生来源",
        "example_location": "apps/bridge/src/deployment.ts mountDeploymentRoutes",
        "usage_guidance": "绑定目标和参数"
      }
    ],
    "files_to_modify": [
      {
        "file": "packages/channel-feishu/src/bridge.ts",
        "symbols": [],
        "intended_change": "入口身份"
      },
      {
        "file": "packages/runner-host/src/server.ts",
        "symbols": [],
        "intended_change": "执行隔离"
      },
      {
        "file": "packages/router/src/command-help.ts",
        "symbols": [],
        "intended_change": "命令权限"
      },
      {
        "file": "packages/backends/src/acp/acp-session-runner.ts",
        "symbols": [],
        "intended_change": "进程分池"
      },
      {
        "file": "packages/backends/src/acp/headless-client.ts",
        "symbols": [],
        "intended_change": "权限请求"
      },
      {
        "file": "apps/bridge/src/session-api.ts",
        "symbols": [],
        "intended_change": "插队和控制"
      },
      {
        "file": "apps/bridge/src/session-runtime-api.ts",
        "symbols": [],
        "intended_change": "回合持久化"
      },
      {
        "file": "apps/bridge/src/cli.ts",
        "symbols": [],
        "intended_change": "运行请求"
      },
      {
        "file": "apps/bridge/src/outbound-api.ts",
        "symbols": [],
        "intended_change": "工具鉴权"
      },
      {
        "file": "apps/bridge/src/feishu-alert-monitor.ts",
        "symbols": [],
        "intended_change": "告警状态"
      },
      {
        "file": "apps/bridge/src/task-followup.ts",
        "symbols": [],
        "intended_change": "跟进来源"
      },
      {
        "file": "apps/bridge/src/agent-tasks.ts",
        "symbols": [],
        "intended_change": "后台重验"
      },
      {
        "file": "apps/bridge/src/deployment.ts",
        "symbols": [],
        "intended_change": "发布授权"
      }
    ],
    "tests": [
      {
        "file": "apps/bridge/src/feishu-group-reply.test.ts",
        "scenarios": [
          "跨人续聊"
        ]
      },
      {
        "file": "apps/bridge/src/session-api.test.ts",
        "scenarios": [
          "队列和插队"
        ]
      },
      {
        "file": "apps/bridge/src/feishu-alert-status.test.ts",
        "scenarios": [
          "人工结案"
        ]
      },
      {
        "file": "apps/bridge/src/deployment.test.ts",
        "scenarios": [
          "目标替换"
        ]
      },
      {
        "file": "apps/bridge/src/outbound-api.test.ts",
        "scenarios": [
          "跨任务访问"
        ]
      },
      {
        "file": "apps/bridge/src/agent-task-followups.test.ts",
        "scenarios": [
          "撤权后跟进"
        ]
      },
      {
        "file": "packages/runner-host/src/server.test.ts",
        "scenarios": [
          "凭据和网络隔离"
        ]
      }
    ],
    "verification_commands": [
      "pnpm build",
      "pnpm test --no-file-parallelism apps/bridge/src/feishu-group-reply.test.ts apps/bridge/src/session-api.test.ts apps/bridge/src/feishu-alert-status.test.ts apps/bridge/src/deployment.test.ts apps/bridge/src/outbound-api.test.ts apps/bridge/src/agent-task-followups.test.ts packages/runner-host/src/server.test.ts",
      "pnpm lint",
      "pnpm secrets:check",
      "git diff --check"
    ],
    "risks": [
      "共享凭据",
      "混合会话",
      "只读泄露"
    ],
    "assumptions": [
      "上线前复核实际运行版本及群授权"
    ],
    "open_questions": [
      "人工结案范围",
      "群可见字段"
    ],
    "avoid": [
      "不用姓名授权",
      "不靠提示词拦截",
      "不重放旧操作"
    ]
  }
}
~~~

</details>

## 12. 待定事项

建议新群默认公开问答，内部数据按群授权，生产写默认只认独立绑定的本人。普通成员 DONE 是否继续结案、哪些群能查哪些字段、哪些旧规则可以自动执行，均需在对应功能开放前确认。

## 13. 验收完成条件

所有入口和后端均验证不能借用他人权限。写入可追溯、拒绝无副作用、结果不明不重放。旧数据迁移、撤权、恢复和客户端反馈均完成验收。
