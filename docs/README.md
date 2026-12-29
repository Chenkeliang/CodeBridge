# CodeBridge 文档导航

[简体中文首页](../README.zh-CN.md) · [English home](../README.md) · [产品演示 / Product tour](../site/README.md)

第一次使用，从[本机启动](zh-CN/quickstart.md#从源码体验工作台)开始。已有安装，先看[源码和 npm 版的区别](release-status.md)。只想查命令，打开[中文速查](zh-CN/commands.md)或 [English reference](commands.md)。

## 按你要做的事找

| 目标 | 工作台里从哪里开始 | 说明 |
| --- | --- | --- |
| 启动本机服务，确认 Agent 就绪 | 总览 → Agent 状态 | [前台试用与后台常驻](zh-CN/quickstart.md) · [安装包](zh-CN/npm-release.md) |
| 添加项目、恢复会话或找回已移除的会话 | 会话 → 工作空间 | [会话与回收站](zh-CN/system-settings.md#管理会话与计划) · [取消后继续](stop-continue-behavior.md) |
| 切换模型、推理强度和工具权限 | 管理 → Agent 与模型，或当前会话 | [模型与权限](zh-CN/model-effort.md) · [Codex 联网](zh-CN/codex-acp-network.md) |
| 连接飞书或 Telegram | 管理 → 消息渠道 | [渠道设置](zh-CN/channel-automation-roadmap.md#渠道) · [飞书应用](zh-CN/feishu-app-setup.md) · [机器人菜单](zh-CN/feishu-bot-menu.md) |
| 在聊天里发送文件或提醒参与者 | 原会话 | [文件发送](outbound-file-routing.md) · [飞书附件](zh-CN/feishu-attachments.md) · [收件人恢复](mention-restart-recovery.md) |
| 定时检查、跟进变化、核对通知 | 任务 → 定时任务，或待处理 | [任务与投递](zh-CN/agent-tasks.md) · [跟进到期怎么办](zh-CN/agent-tasks.md#有截止时间的后台跟进) |
| 授权群成员，或由负责人接手 | 协作 → 群组授权、能力目录 | [能力包与群授权](zh-CN/feishu-collaboration.md#能力包和群授权) · [私聊接管与回群](zh-CN/feishu-collaboration.md#专项接管) |
| 整理飞书收件箱、核查和拟稿 | 待处理 → 个人工作助手 | [开启助手](zh-CN/personal-assistant.md) · [发送前审核](zh-CN/personal-assistant.md#查证拟稿和本人确认) |
| 配置告警、审批人和结案规则 | 任务 → 告警 | [飞书告警](zh-CN/feishu-alert-triage.md) · [结案规则](alert-closure-rule-maintenance.md) |
| 查看运行版本、调整主机参数 | 管理 → 配置中心 | [系统设置](zh-CN/system-settings.md) · [完整配置样例](../examples/config.full.yaml) |

## 如何读总览

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../site/assets/home.webp">
  <img src="../site/assets/home-day.webp" alt="运行总览的示例画面，包含 Agent 状态、活跃会话、自动化任务和消息来源" width="100%">
</picture>

左起先看能用哪些 Agent，再看活跃会话、已启用计划和消息来源。示例中的 **3 / 4** 表示四个计划中启用了三个。要核对某一轮是否执行、结果是否发出，打开对应任务的运行详情。

## 维护和开发

| 主题 | 入口 |
| --- | --- |
| 版本、升级与回滚 | [交付状态](release-status.md) · [变更记录](../CHANGELOG.md) · [安全发布](zh-CN/safe-deployment.md) |
| 密钥、权限与部署范围 | [安全策略](../SECURITY.md) · [Docker 与远程部署的限制](zh-CN/deploy/docker-host-runner.md) |
| 架构与开发 | [贡献指南](../CONTRIBUTING.md) · [架构](orchestration/architecture.md) · [引擎与适配器](orchestration/README.md) · [规范索引](spec/README.md) |
| 工作台与公开网站 | [工作台设计](orchestration/DESIGN.md) · [独立网站和影片](../site/README.md) |
| 历史资料 | [早期验收、方案与草稿](archive/README.md) |

## 项目目录 / Where the code lives

| 目录 / Path | 用途 | Responsibility |
| --- | --- | --- |
| [apps/bridge](../apps/bridge) | 命令行、管理接口、鉴权与任务调度 | CLI, authenticated APIs, channel wiring, access checks and scheduling |
| [apps/web](../apps/web) | 本机工作台 | The optional Workbench for the local user |
| [packages](../packages) | 执行器、适配器、会话和共享类型 | Runner, agent adapters, channel adapters, session state and shared types |
| [scripts](../scripts) | 开发检查、启动与打包 | Development checks, local startup, packaging and release tools |
| [examples](../examples) | 示例配置与工作流 | Portable sample configuration and workflow examples |
| [site](../site) | 独立官网，不需要连接工作台 | The public product tour. It runs without a connection to your Workbench. |
