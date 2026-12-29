# npm 安装与发布

2026-12-28 核对的 npm `latest` 为 `@graychennpm/codebridge@0.1.0`，发布于 2026-10-10。后续源码构建也可能显示 `0.1.0`。想使用新版工作台、飞书群能力或个人助手，请按[源码启动说明](https://github.com/Chenkeliang/CodeBridge/blob/main/docs/zh-CN/quickstart.md)安装。各版范围见[交付状态](https://github.com/Chenkeliang/CodeBridge/blob/main/docs/release-status.md)。

## 安装

需要 Node.js 22.19 或更高版本，无需源码、TypeScript 或 pnpm：

```bash
npm install -g @graychennpm/codebridge@0.1.0
codebridge --version
codebridge-runner --version
codebridge init
```

也可以使用 `npm install -g /absolute/path/graychennpm-codebridge-0.1.0.tgz` 安装已下载的 tarball。

完成向导后，在两个终端分别执行：

```bash
codebridge-runner
```

```bash
codebridge start
```

检查连接：`codebridge doctor`。需要 Web 工作台时，设置配置中的 `web.enabled: true`，然后访问启动日志中的 `/workbench/` 地址。Agent CLI 的安装、登录和模型提供方认证仍需按各工具要求完成；安装此 npm 包不会替你创建外部账号或发送消息。

`codebridge init --defaults` 只创建缺失的配置文件，不校验渠道。使用前请为 `RUNNER_TOKEN` 设置长随机值，确保 Bridge 与 Runner 都能读取它。

| 初始化方式 | npm 0.1.0 | 当前源码 |
| --- | --- | --- |
| 交互向导 | 优先用钥匙串。不可用时会询问是否允许明文保存，可取消。 | 无法安全保存时中止。 |
| 无终端或 `--defaults` | 未设置 `RUNNER_TOKEN` 时会在权限为 0600 的配置文件中写入随机明文令牌。 | 缺少 `RUNNER_TOKEN` 时中止，有值时保存环境变量引用。 |

npm 包提供前台 CLI。后台运行脚本和独立发布器由源码仓库提供。

## 构建与安装验收

在源码仓库运行：

```bash
pnpm install --frozen-lockfile
pnpm version:check
pnpm package:release
pnpm test:package
```

输出位于 `dist/graychennpm-codebridge-0.1.0.tgz`。`package:release` 先完整构建，再调用 npm 原生 `pack`。脚本仅暂存内部包的编译输出和 Web 静态资源，去掉测试、源码映射、开发脚本及开发依赖；不复制用户配置、凭据、源代码或工具目录。

内部包通过 `bundleDependencies` 随 tarball 分发，不需要单独发布 `@codebridge/*`。第三方依赖同时声明在发行包顶层，并固定为源码工作区本次安装实际解析到的版本；发现同一依赖在工作区有不同解析版本时拒绝打包，要求先核对 lockfile。第三方依赖的安装仍需要 npm 网络访问，tarball 并非完整离线安装包。

官网、影片和完整文档树不随 npm 包分发。生成归档时，两份 README 和更新记录保留随包文件的相对链接，其他指南和官网素材指向公开仓库。图片需要联网查看。发布前检查主分支已包含对应素材。

`test:package` 在临时目录安装 tarball，使用临时 HOME / DATA_DIR 和本地空闲端口：检查两个 bin 的版本和帮助、初始化权限与幂等、内部模块导入、Runner 鉴权与健康版本、Workbench 页面和 JavaScript 静态资源。测试不连接真实机器人，不提交 Agent 任务，最后只关闭自己创建的进程并删除临时目录。

## 版本与变更记录

根 `package.json` 是版本源；内部 workspace 包通过同步脚本保持一致。运行时 `VERSION` 从 core 包自己的 `package.json` 读取，CLI 和 Runner `/health` 不再各自维护版本字符串。

```bash
npm version patch --no-git-tag-version
pnpm version:check
```

`npm version` 的 version 生命周期调用同步脚本，更新所有 workspace 元数据，不自动创建提交或 tag。若手动改根版本，运行 `pnpm version:sync`。同步后将 `CHANGELOG.md` 的对应 `Unreleased` 内容归入新版本，更新中英文 README、配置示例和 `docs/release-status.md`，重新构建并跑全部检查。不要在发布成功前把候选能力标为 npm 已交付。

## 公开发布门槛

1. 审查最终 diff，完成 build、lint、全量测试和 `test:package`。
2. 核实 npm 包名及账号权限。正式包名为 `@graychennpm/codebridge`；npm 拒绝无前缀名称 `codebridge`，因为它与已有包 `homebridge` 太相似。若以后改名，需先修改根包名并重新打包验收。
3. 取得对具体包名、版本及外部发布动作的授权。发布凭据由发布者保管，本地构建无需读取 token。
4. 发布者运行下列命令。仅对已验收的 tarball 发布，源码仓库仍保留 `private: true`，防止误把整个仓库上传。

```bash
npm publish /absolute/path/graychennpm-codebridge-0.1.0.tgz --access public
```

Git tag、GitHub Release、推送和本机线上部署是独立动作，不能因为本地打包通过就视为已完成或已授权。每次发布后都应核对 registry 版本和 tarball 完整性，再更新 README 的安装版本。

## 验收状态

首次交付的历史验证记录见 [npm delivery](https://github.com/Chenkeliang/CodeBridge/blob/main/docs/plans/2026-10-10-npm-delivery.md)；当前功能可用范围以[交付状态](https://github.com/Chenkeliang/CodeBridge/blob/main/docs/release-status.md)为准。安装包验收覆盖本地安装与隔离启动；真实通道、真实 Agent 任务、全局安装及后台常驻部署均未在本次测试中操作。

依据：[npm bundleDependencies](https://docs.npmjs.com/cli/v11/configuring-npm/package-json/#bundledependencies)。
