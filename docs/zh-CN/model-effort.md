# 选择 Agent、模型和推理强度

[快速开始](quickstart.md) · [命令参考](commands.md) · [系统设置](system-settings.md) · [版本对照](../release-status.md)

在 **管理 → Agent 与模型** 查看本机检测结果。选一个自己已经配置好账号的 Agent。安装检测只能确认程序和部分配置可用，能否用指定模型完成请求还取决于账号、网络和供应商权限。

## 第一次配置

| Agent | 本机接入方式 | 需要准备什么 |
| --- | --- | --- |
| Codex | ACP，默认由 `npx` 启动 `@agentclientprotocol/codex-acp@1.13.1` | Codex CLI 和账号 |
| Claude Code | ACP，默认由 `npx` 启动 `@agentclientprotocol/claude-agent-acp@0.81.1` | Claude Code CLI 和账号 |
| Cursor | `cursor-agent acp` | Cursor CLI 和账号 |
| OpenCode | `opencode acp` | OpenCode 和可用的模型配置 |
| Pi | Runner 内的 [Pi Node SDK](../orchestration/pi-sdk-adapter.md) | 已配置的模型供应商 |

表中是[当前源码的默认值](../../packages/core/src/config-schema.ts)。显式配置的 `acpCommand`、`acpArgs` 优先。首次由 `npx` 启动可能要联网获取适配器。Codex 联网能力另见[适配器说明](codex-acp-network.md)。

### 设置 Pi 模型供应商

1. 在 **管理 → Agent 与模型 → 模型供应商** 添加或编辑供应商。已有 Pi 配置时先核对当前列表，避免重复登记。
2. 按供应商给出的值填写 ID、服务地址、API 协议、认证方式和模型。模型 ID 以供应商实际提供的值为准。
3. 保存后查看 Pi 的检测结果。如果状态没有更新，回到 Agent 列表重新检测。打开新会话，选 Pi 和对应模型。

> 在工作台填写的 Pi 密钥以明文保存在本机 `models.json`。请只在可信主机上设置，不要提交该文件。「测试连接」会请求供应商，可能产生费用。Bridge 的主要连接密钥另见[安全说明](../../SECURITY.md)。

## 只改当前会话

在工作台的会话中使用输入框旁的模型和权限控件。在飞书或 Telegram 的目标会话中，先发送 `/status` 确认 Agent 和目录，再查可用列表。

| 想做什么 | 先查看 | 选中一个可用值 | 清除本次覆盖 |
| --- | --- | --- | --- |
| 模型 | `/model` | `/model <名称>` | `/model default` |
| 推理强度 | `/effort` | `/effort <级别>` | `/effort default` |
| 权限模式 | `/permission` | `/permission <模式>` | `/permission default` |
| 其他配置 | `/config` | `/config <id> <值>` | `/config <id> default` |

只用当前列表里出现的值。某个 Agent 支持的选项，另一个 Agent 或账号可能没有。聊天命令修改的是当前绑定，后续轮次才会使用新设置。不要靠手工修改 `chat-bindings.json` 迁移会话。

## 修改默认值

会话覆盖优先于后端配置，未指定时采用适配器默认值。要为后续会话改默认值，打开 **管理 → 配置中心 → 模型偏好**，先预览变更，保存后按页面提示重启相应服务。已有会话仍可能保留单独设置。

### 模型没生效时会怎样

ACP 适配器无法采用选中的模型时，默认允许用适配器的默认模型继续，并提示回退情况。如果必须使用指定模型，可以为该后端开启 `strictModel`。下例要求 Claude 模型匹配，同时使用常规权限模式。

```yaml
backends:
  claude:
    type: claude-code
    strictModel: true
    claudePermissionMode: default
```

### 权限要单独核对

Claude 的内建配置保留 `bypassPermissions`。启用前请核对信任范围。适配器模式控制工具自身可以做什么，Runner 的 [ACP 权限策略](commands.md#权限与运行边界)决定如何处理适配器发来的权限请求。它们与飞书确认卡、群能力授权分别生效。

## 排查顺序

1. 核对当前项目、选中的 Agent、账号和会话是否一致。需要恢复原会话时，先在目标聊天里用 `/resume`。
2. 如果列表为空，检查本机安装和登录状态，再在该入口重试。飞书、Telegram、Web 分开验证。
3. 如果新旧会话行为不同，检查会话覆盖和 `~/.codebridge/config.yaml` 中的默认值。需要对比适配器能力时可以运行 `node scripts/acp-probe.mjs --backend codex`。独立探针有自己的版本，可能联网。判断当前会话是否支持某项命令，仍以该会话的命令目录与执行结果为准。
