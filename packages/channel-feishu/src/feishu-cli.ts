import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

export const FEISHU_CLI_VERSION = "1.0.98";
const require = createRequire(import.meta.url);

/** Official CLI, isolated from personal profiles; app secrets never enter argv or output. */
export class FeishuCli {
  constructor(private readonly options: { dataDir: string; appId: string; appSecret: string; domain: string }) {}

  private execute(args: string[], input?: string, timeout = 120_000): Promise<string> {
    const launcher = require.resolve("@larksuite/cli/scripts/run.js");
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, [launcher, ...args], {
        timeout, maxBuffer: 4 * 1024 * 1024, cwd: this.options.dataDir,
        env: { ...process.env, LARKSUITE_CLI_CONFIG_DIR: path.join(this.options.dataDir, "feishu-cli"),
          LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1", LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1" },
      }, (error, stdout) => {
        if (error?.killed && error.signal === "SIGTERM") return reject(new Error(`飞书查询超过 ${timeout / 1000} 秒，请缩小查询范围后再试`));
        if (error && !stdout.trim().startsWith("{")) return reject(new Error(`飞书 CLI 执行失败（${error.code ?? "unknown"}），请运行 codebridge feishu-cli install/setup 检查安装与配置`));
        resolve(stdout.replaceAll(this.options.appSecret, "[REDACTED]"));
      });
      child.stdin?.end(input ?? "");
    });
  }

  private async json(args: string[], input?: string): Promise<unknown> {
    const result = JSON.parse(await this.execute(args, input)) as unknown;
    // CLI owns tokens in its keychain. Never return them to the Agent or terminal.
    return JSON.parse(JSON.stringify(result, (key, value) => /(?:secret|cookie|authorization)|^(?!page_token$).*token$/i.test(key) ? "[REDACTED]" : value));
  }

  async read(args: string[], chatId?: string): Promise<{ output: unknown; members: boolean }> {
    if (!Array.isArray(args) || !args.length || args.length > 40 || args.some(arg => typeof arg !== "string" || !arg || arg.length > 1000 || /[\x00-\x1f]/u.test(arg))) throw new Error("CLI 参数无效");
    const command = args.slice(0, 2).join(" ");
    const values = [...args];
    let members = false;
    if (args[0] === "schema" || args[0] === "skills") {
      if (args[0] === "schema") {
        if (args.length > 4 || args.slice(1).some(arg => !/^[A-Za-z0-9_.+/-]+$/.test(arg) || arg.startsWith("-"))) throw new Error("schema 只接受 API 路径");
      } else if (!["skills list", "skills read"].includes(command) || args.length > 4
        || args.slice(2).some(arg => !/^[A-Za-z0-9_./-]+$/.test(arg) || arg.startsWith("-") || arg.includes(".."))) throw new Error("仅支持读取 CLI 内置技能");
    } else if (args.length >= 1 && args.at(-1) === "--help" && args.slice(0, -1).every(arg => /^[A-Za-z0-9_.+-]+$/.test(arg) && !arg.startsWith("-"))) {
      // --help is parsed locally and cannot carry flags or credential overrides.
    } else {
      const policies: Record<string, string[]> = {
        "im +chat-members-list": ["--chat-id", "--member-types"],
        "im +chat-messages-list": ["--chat-id", "--start", "--end", "--order", "--page-size", "--page-token"],
      };
      const flags = policies[command];
      if (!flags || !chatId) throw new Error("本阶段仅开放命令发现和当前飞书群只读查询");
      members = command === "im +chat-members-list";
      let requestedChat: string | undefined;
      const seen = new Set<string>();
      for (let index = 2; index < args.length; index += 2) {
        const flag = args[index]!, value = args[index + 1];
        if (!flags.includes(flag) || !value || value.startsWith("-") || seen.has(flag)) throw new Error("不支持或重复的 CLI 参数");
        seen.add(flag);
        if (flag === "--chat-id") requestedChat = value;
        if (flag === "--member-types" && !["user", "bot", "user,bot", "bot,user"].includes(value)) throw new Error("成员类型无效");
        if (flag === "--page-size" && (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 50)) throw new Error("消息页大小应为 1–50");
        if (flag === "--order" && !["asc", "desc"].includes(value)) throw new Error("消息顺序无效");
      }
      if (requestedChat !== undefined && requestedChat !== chatId) throw Object.assign(new Error("不能读取其他群的信息"), { status: 403 });
      if (requestedChat === undefined) values.push("--chat-id", chatId);
      values.unshift("--profile", "codebridge");
      values.push("--as", "bot", "--json");
      if (members) values.push("--page-all", "--page-limit", "20");
    }
    const raw = await this.execute(values, undefined, 30_000);
    let output: unknown;
    try { output = JSON.parse(raw); } catch { output = raw; }
    const safe = JSON.stringify(output, (key, value) => /(?:secret|cookie|authorization)|^(?!page_token$).*token$/i.test(key) ? "[REDACTED]" : value);
    if (Buffer.byteLength(safe) > 65536) throw new Error("结果超过 64KB，请缩小时间范围或消息页大小");
    const result = JSON.parse(safe) as unknown;
    if (result && typeof result === "object" && "ok" in result && result.ok === false) throw new Error(safe);
    return { output: result, members };
  }

  async install(): Promise<{ version: string }> {
    return { version: (await this.execute(["--version"])).trim() };
  }

  async setup(): Promise<unknown> {
    return this.json(["config", "init", "--name", "codebridge", "--app-id", this.options.appId,
      "--app-secret-stdin", "--brand", new URL(this.options.domain).hostname === "open.larksuite.com" ? "lark" : "feishu"], this.options.appSecret);
  }

  async authStatus(): Promise<unknown> {
    return this.json(["--profile", "codebridge", "auth", "status", "--verify", "--json"]);
  }

  async beginAuthorization(scope = "contact:user:search"): Promise<unknown> {
    if (!/^[a-z][a-z0-9_:., -]{0,1000}$/i.test(scope) || /\b(?:all|offline_access)\b/.test(scope)) throw new Error("请明确指定所需业务 scope，不申请全量权限");
    return this.json(["--profile", "codebridge", "auth", "login", "--scope", scope, "--no-wait", "--json"]);
  }

  async authorizationQr(verificationUrl: string): Promise<{ url: string; qrCodePath: string }> {
    const url = new URL(verificationUrl);
    if (url.protocol !== "https:" || !["feishu.cn", "larksuite.com"].some((domain) => url.hostname === domain || url.hostname.endsWith("." + domain))) throw new Error("请使用飞书 CLI 返回的官方授权链接");
    const output = `feishu-cli/authorization-${Date.now()}.png`;
    await this.execute(["auth", "qrcode", verificationUrl, "--output", output]);
    return { url: verificationUrl, qrCodePath: path.join(this.options.dataDir, output) };
  }

  async completeAuthorization(deviceCode: string): Promise<unknown> {
    if (!deviceCode.trim() || deviceCode.length > 4096) throw new Error("授权码无效");
    return this.json(["--profile", "codebridge", "auth", "login", "--device-code", deviceCode, "--json"]);
  }

  async members(chatId: string, kind: "user" | "bot" = "user"): Promise<unknown> {
    if (!/^oc_[A-Za-z0-9_]+$/.test(chatId)) throw new Error("飞书群 ID 无效");
    return this.json(["--profile", "codebridge", "im", "+chat-members-list", "--chat-id", chatId,
      "--member-types", kind, "--page-all", "--page-limit", "20", "--as", "bot"]);
  }

  async searchUser(query: string): Promise<unknown> {
    if (!query.trim() || query.length > 50) throw new Error("请提供明确姓名（最多50字）");
    return this.json(["--profile", "codebridge", "contact", "+search-user", "--query", query, "--as", "user"]);
  }
}
