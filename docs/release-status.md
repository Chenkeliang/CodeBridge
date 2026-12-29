# Release availability / 交付状态

本分支新增的 [ACP 启动预设、多机器人本人私聊与协作跟进](zh-CN/agent-and-channel-extensions.md) 仅在包含该实现的源码构建中提供。原 npm 0.1.0 归档不因此改变。以下历史版本对照保留原核验口径。

The [managed release changes](zh-CN/safe-deployment.md#工作方式) are source-only. Installing the application does not replace the host controller. Existing session databases need a separate upgrade review. 发布提速功能仅随包含这些改动的源码提供，未更新已发布的 npm 归档。普通应用发布不会替换独立控制器，已有会话库首次升级需要单独审核。

Verified on 2026-12-27. This compares the published archive with a specific Git revision. Check a running system separately.

核对日期为 2026-12-27。下表分别记录 npm 实际发行文件和已核对的主分支提交。具体实例是否升级，以它的运行记录为准。

| Track / 状态 | Evidence / 依据 | Meaning / 含义 |
| --- | --- | --- |
| Published / npm 已发布 | `@graychennpm/codebridge@0.1.0`, 2026-10-10 | Verified the npm `latest` tag and archive inventory. 已核对版本标签与发行文件。 |
| Public source / 公开源码 | [main at `2dd11b6`](https://github.com/Chenkeliang/CodeBridge/commit/2dd11b66053bb74e2df57fd4416d318dd21bd1a3) | Includes the Workbench, channel management, agent tasks, Feishu collaboration and the opt-in personal assistant. 以源码安装使用这些能力。 |
| Unreleased changes / 后续改动 | [Changelog](../CHANGELOG.md) | Check the exact checkout before relying on changes listed under Unreleased. 该栏目可能包含尚未合入的改进。 |

## Capability matrix / 能力矩阵

Source column based on `2dd11b6`. 第三列以该提交为准。用户本机是否已配置相关账号与权限要单独核对。

| Capability / 能力 | npm 0.1.0 | Current source / 当前源码 |
| --- | --- | --- |
| Foreground Bridge + Runner, initialization wizard / 前台启动与初始化向导 | Available / 已有 | Available / 已有 |
| Main-config `keychain:` / `env:` references / 主配置密钥引用 | Available / 已有 | Available / 已有 |
| Init plaintext fallback on explicit confirmation / 交互初始化确认后可回退明文 | Present / 存在 | Rejected / 禁止明文回退 |
| No-TTY init: `RUNNER_TOKEN` reference if set, otherwise plaintext random token / 无终端初始化 | Present / 存在 | Requires environment token / 必须提供环境变量 |
| Queue default 100, opt-in Web, idle/context rotation / 队列默认100、Web可选、会话轮换 | Available / 已有 | Available / 已有 |
| ACP defaults: Claude 0.81.1, Codex 1.13.1 / 内建适配器默认版本 | Included / 已包含 | Same defaults / 相同 |
| Feishu independent ordinary group requests, quoted bot reply continuation, requester @ / 群消息隔离、引用续聊与提问者提醒 | Not included / 未包含 | Available / 已有 |
| Preserve idle group replies and restore archived Codex sessions / 群回复保留闲置会话、恢复Codex归档 | Not included / 未包含 | Available / 已有 |
| Projection/lease and startup-timeout fixes / 投影、租约及启动超时修复 | Not included / 未包含 | Available / 已有 |
| Feishu image/delivery fixes and boolean ACP configuration / 图片投递修复与布尔ACP配置 | Not included / 未包含 | Available / 已有 |
| Standard Codex `network_access` adapter option / 标准Codex联网选项 | Not delivered / 未交付 | Bridge integration requires a separate adapter patch. 不能直接在原版适配器上开启。 |
| Fixed recipients for the publisher CLI and Feishu alert group configuration / 定向推送与告警配置 | Included / 已包含 | Also configurable in the Workbench / 可从工作台管理 |
| Channel credentials, connection status and local Host/Origin checks / 渠道凭据、连接状态与本机来源校验 | Not included / 未包含 | [Channels and Tasks / 渠道与任务](zh-CN/channel-automation-roadmap.md) |
| Controller and publisher secret references, no plaintext initialization fallback / 控制器与发布者密钥引用、初始化禁止明文回退 | Not included / 未包含 | [Security / 安全策略](../SECURITY.md) |
| Agent schedules, pending work, delivery recovery and Feishu follow-ups / Agent 计划、待处理、通知恢复与跟进 | Not included / 未包含 | [Agent tasks / 任务说明](zh-CN/agent-tasks.md) |
| Workspace tree, session and task trash, provider and channel settings / 项目树、回收站和配置中心 | Not included / 未包含 | [Workbench / 工作台](zh-CN/system-settings.md) |
| Feishu grants, reviewed capabilities, owner takeover and reply preview / 飞书群授权、能力包、接管与回群预览 | Not included / 未包含 | [Collaboration / 群协作](zh-CN/feishu-collaboration.md) |
| Personal Feishu assistant / 个人工作助手 | Not included / 未包含 | [Opt-in / 按需开启](zh-CN/personal-assistant.md) |

`package.json` and `--version` still say `0.1.0` for later source builds. For source use, also record `git rev-parse HEAD`; managed deployments expose commit/release ID through authenticated readiness. 包版本、提交、部署记录是不同事实，合并不等于已部署。

## Support boundaries / 支持边界

- Supported host / 正式宿主机：macOS, Node.js ≥22.19. Linux service management is outside scope / 不提供Linux服务管理支持。
- npm provides foreground CLIs and Web assets; it does not ship `scripts/start.sh`, the host deployer or the full documentation tree. npm用户请通过仓库网页查看完整文档。
- Bridge + Runner on one Mac is the complete documented setup. Docker/remote reverse outbound delivery is not closed-loop by the current networking configuration / Docker或远程部署的反向出站链路尚不完整。
- Web has no independent login and exposes local API configuration; it is not a multi-user authorization boundary / Web不是多用户权限隔离边界。
- Tests or one host’s acceptance do not certify every channel/account. Follow the per-channel acceptance steps / 真实部署需逐渠道验收。

## Maintaining this record / 维护规则

Before a release, inspect the registry version and the exact tarball, update [CHANGELOG](../CHANGELOG.md), both READMEs and this matrix, then verify installation instructions. Before merging a candidate, reclassify its features only after inspecting the resulting source. 从“计划”改成“已交付”须有对应源码、入口与验收依据。

Read-only checks / 只读核实：

```bash
npm view @graychennpm/codebridge version dist-tags time --json
git ls-remote origin refs/heads/main
git rev-parse HEAD
```
