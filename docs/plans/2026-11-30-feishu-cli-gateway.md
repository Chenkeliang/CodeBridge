# 飞书 CLI 接入实施记录

已确认顺序为 FCLI-0 独立发布，FCLI-1 开放 L0/L1，FCLI-2 在请求人与个人授权账号绑定后开放，FCLI-3 按具体写命令核实预览、绑定审批并保存执行回执。

## 接口与边界

Agent 使用 codebridge_feishu MCP 或 fcb feishu，统一进入 POST /v1/feishu-cli/exec。当前 Run 必须运行中。L0 接受 schema、内置 skills list/read 及命令 help；L1 仅接受 im +chat-members-list、im +chat-messages-list，固定 bot 身份并自动绑定当前群。拒绝跨群、管理参数、个人身份和下载参数。输出递归脱敏，超过 64KB 返回错误。

完整目录通过当前群、分页完整性和身份检查后才登记引用。codebridge_mention 与 fcb mention 共用原消息绑定和原生多人提醒。业务名称和联系人均由查询结果决定。

## Surface Matrix

| Surface | entry / read / write | event / error / recovery / feedback | 状态与后续 |
| --- | --- | --- | --- |
| Agent | MCP 与生成的 fcb，读取官方 CLI、当前群目录和消息；通知使用既有出站接口 | 当前 Run 绑定；跨群和权限错误明示；取消后不登记引用；MCP 返回结构化结果 | implemented，真实 stdio MCP 与 HTTP 本地测试 reachable，模拟飞书回执内 closed-loop |
| 飞书 | 群消息进入原会话，查询成员/机器人后按返回引用提醒 | 原消息投递，名单不完整不登记；引用持久化；结果完整回复 | implemented，本地模拟发送 closed-loop；FCLI-0/1 真实群验收待发布和专用群验证 |
| Web | 复用会话工具调用展示，L0 无需聊天来源，L1 要求原飞书群绑定 | 既有事件显示结果和拒绝原因 | implemented，既有事件合同；本次没有新增 Web 页面，视觉验收尚未执行 |
| Telegram | L0 命令发现，L1 返回“当前会话不是飞书群聊” | 无飞书群读取，拒绝结果返回当前任务 | implemented，独立跨渠道拒绝测试通过 |

## 后续阶段

FCLI-2 需要核实请求人的飞书身份等于个人授权账号，并明确结果投递范围。尚未开放 L2。
FCLI-3 先选定具体写命令，验证 dry-run 无副作用，再绑定操作者、目标和完整参数审批，持久化执行回执。超时查询实际结果。当前未开放 L3 真实写入。
codebridge_mention 已随 FCLI-1 实现。按名称提醒的 FCLI-0 命令保留到通用入口真实群验收完成后清理。

本地通用 SKILL 位于仓库外的标准 skills 目录。真实账号、群、消息、业务流程不进入此文档。


## L1 调用者边界与回归

L1 使用应用 bot 身份，只读取当前 Run 唯一投递来源绑定的飞书群。真人、机器人及后台告警任务均按这一群范围执行；L1 不授予人工结案、业务写或个人账号权限。当前阶段没有新增“仅真人可读取群历史”的限制。L2 的个人账号绑定和投递范围仍为后续任务。

策略参数、越群、输出脱敏和体积、API 调用来源与任务终态、完整目录与引用隔离、取消后不登记，以及两个新 MCP 的原生 Run 绑定和缺少连接身份，均由对应原有测试文件新增持久回归覆盖。
