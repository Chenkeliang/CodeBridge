import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { onlyReactionScope, ReactionScopeMissing, readPersonalIM, type PersonalIMQuery } from "./personal-im-read.js";

export const FEISHU_CLI_VERSION = "1.0.98";
const require = createRequire(import.meta.url);
const documentUrl = /^https:\/\/(?:[a-z0-9-]+\.)*(?:feishu\.cn|larksuite\.com)\/(?:docx?|wiki|sheets|base|slides)\/[A-Za-z0-9_-]+\/?$/i;
const commentId = /^\w[\w-]{0,127}$/;

/** Official CLI, isolated from personal profiles; app secrets never enter argv or output. */
export class FeishuCli {
  private plainMessages = false;
  constructor(private readonly options: { dataDir: string; appId: string; appSecret: string; domain: string }) {}

  private execute(args: string[], input?: string, timeout = 120_000, personal = false): Promise<string> {
    const launcher = require.resolve("@larksuite/cli/scripts/run.js");
    const binary = path.resolve(path.dirname(launcher), "../bin", process.platform === "win32" ? "lark-cli.exe" : "lark-cli");
    const native = existsSync(binary);
    return new Promise((resolve, reject) => {
      const child = spawn(native ? binary : process.execPath, native ? args : [launcher, ...args], {
        cwd: this.options.dataDir,
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        env: { ...process.env, USER: process.env.USER || os.userInfo().username,
          TMPDIR: process.env.TMPDIR || os.tmpdir(), LANG: process.env.LANG || "en_US.UTF-8",
          LARKSUITE_CLI_CONFIG_DIR: path.join(this.options.dataDir, "feishu-cli"),
          LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1", LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1" },
      });
      const stdoutStream = child.stdout!, stderrStream = child.stderr!; // Both are always piped.
      const stdoutChunks: Buffer[] = [], stderrChunks: Buffer[] = [];
      const maxBuffer = 4 * 1024 * 1024;
      let failure: "timeout" | "max_buffer" | undefined;
      let spawnError: NodeJS.ErrnoException | undefined;
      const stop = (reason: NonNullable<typeof failure>) => {
        if (failure) return;
        failure = reason;
        child.kill("SIGKILL");
        // The installer launcher can leave a descendant holding its inherited pipes.
        stdoutStream.destroy();
        stderrStream.destroy();
      };
      const timer = setTimeout(() => stop("timeout"), timeout);
      for (const [stream, chunks] of [[stdoutStream, stdoutChunks], [stderrStream, stderrChunks]] as const) {
        let bytes = 0;
        stream.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > maxBuffer) stop("max_buffer");
          else chunks.push(chunk);
        });
      }
      child.once("error", (error: NodeJS.ErrnoException) => { spawnError = error; });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        if (failure || spawnError || code !== 0 || signal) {
          // Personal shortcuts may echo the private text or a document URL even on failure.
          if (personal) {
            if (code===3 && !failure && !spawnError && !signal && args.includes("--no-reactions") &&
                onlyReactionScope(Buffer.concat(stderrChunks).toString("utf8"))) return reject(new ReactionScopeMissing());
            return reject(new Error("个人飞书请求未完成，请检查登录状态和所需权限"));
          }
          const stderr = stripVTControlCharacters(Buffer.concat(stderrChunks).toString("utf8"))
            .replaceAll(this.options.appSecret, "[REDACTED]")
            .slice(0, 4096)
            .replace(/\b(?:bearer|basic)\s+[^\s,;"']+/gi, "[REDACTED]")
            .replace(/\b[\w-]*(?:token|cookie|authorization|secret|password|api[-_]?key|device[-_]?code)[\w-]*["']?\s*[:=][^\r\n]*/gi, "[REDACTED]")
            .replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 300);
          console.warn(JSON.stringify({ event: "feishu_cli_failure", reason: failure ?? spawnError?.code ?? signal ?? code, native, stderr }));
          if (failure === "timeout") return reject(new Error(`飞书查询超过 ${timeout / 1000} 秒，请缩小查询范围后再试`));
          if (failure || spawnError || !stdout.trim().startsWith("{")) return reject(new Error(`飞书 CLI 执行失败（${failure ?? spawnError?.code ?? code ?? "unknown"}），请运行 codebridge feishu-cli install/setup 检查安装与配置`));
        }
        resolve(stdout.replaceAll(this.options.appSecret, "[REDACTED]"));
      });
      if (input !== undefined) {
        child.stdin?.once("error", (error: NodeJS.ErrnoException) => { spawnError ??= error; });
        child.stdin?.end(input);
      }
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

  // Separate from read(): neither the group command endpoint nor a Run can select this identity.
  // Read local grants only. Never probe permission by sending a message.
  async personalCanReply(owner:string, kind:"im"|"comment"):Promise<boolean> {
    try {
      const status=JSON.parse(await this.execute(["--profile","codebridge","auth","status","--json"],undefined,10000,true));
      const user=status?.identities?.user;
      const scope=kind==="im"?"im:message.send_as_user":"docs:document.comment:create";
      return status?.appId===this.options.appId && user?.available===true && user.openId===owner &&
        typeof user.scope==="string" && user.scope.split(/[\s,]+/).includes(scope);
    } catch { return false; }
  }

  async personalAccount(owner: string): Promise<string> {
    const info = JSON.parse(await this.execute(["--profile", "codebridge", "whoami", "--as", "user"], undefined, 10_000, true));
    if (!/^ou_\w+$/.test(owner) || info.profile !== "codebridge" || info.identity !== "user" ||
        info.appId !== this.options.appId || info.available !== true || info.onBehalfOf?.openId !== owner) {
      throw new Error("请用本机所有者的飞书账号授权当前应用");
    }
    return typeof info.onBehalfOf.userName === "string" ? info.onBehalfOf.userName.trim() : "";
  }

  private async personalData(args: string[], input?: string): Promise<Record<string, unknown>> {
    const value = JSON.parse(await this.execute(["--profile", "codebridge", ...args, "--as", "user", "--json"], input, 30_000, true));
    if (value?.ok !== true || value.identity !== "user" || !value.data || typeof value.data !== "object") {
      throw new Error("未获得可验证的飞书用户结果");
    }
    return value.data;
  }

  async personalPage(query:
    | PersonalIMQuery
    | { kind: "comments"; url: string }
    | { kind: "replies"; url: string; comment: string }
    | { kind: "tasks" }, cursor?: string) {
    if (cursor && (cursor.startsWith("-") || /[\x00-\x1f]/.test(cursor) || cursor.length>4096) ||
        ("url" in query && !documentUrl.test(query.url)) || ("comment" in query && !commentId.test(query.comment)) ||
        (query.kind==="message" && !/^om_\w+$/.test(query.id)) ||
        (query.kind==="thread" && !/^omt_\w+$/.test(query.thread)) ||
        (query.kind==="chat" && !/^oc_\w+$/.test(query.chat)) ||
        ("start" in query && (!/^\d{4}-/.test(query.start) || !Number.isFinite(Date.parse(query.start)))) ||
        ("end" in query && (!/^\d{4}-/.test(query.end) || !Number.isFinite(Date.parse(query.end))))) throw new Error("无效的个人查询范围");
    const next = cursor ? ["--page-token", cursor] : [];
    const im = ["--page-size", "50", "--no-reactions", ...next];
    const messages=async(q:PersonalIMQuery,args:string[])=>{
      if(!this.plainMessages) {
        try {return await this.personalData(["im", ...args]);}
        catch(e) {
          if(!(e instanceof ReactionScopeMissing))throw e;
          this.plainMessages=true;
        }
      }
      return readPersonalIM(q,cursor,this.options.domain,args=>this.personalData(args));
    };
    switch (query.kind) {
      case "search": return messages(query,["+messages-search", "--start", query.start, "--end", query.end,
        ...(query.atMe ? ["--is-at-me"] : []),
        ...(query.audience==="people"?["--sender-type","user"]:query.audience==="direct-apps"?["--chat-type","p2p","--sender-type","bot"]:[]), ...im]);
      case "message": return messages(query,["+messages-mget", "--message-ids", query.id, "--no-reactions"]);
      case "chat": return messages(query,["+chat-messages-list", "--chat-id", query.chat,
        "--start", query.start, "--order", "desc", ...im]);
      case "thread": return messages(query,["+threads-messages-list", "--thread", query.thread, "--order", "desc", ...im]);
      case "comments": return this.personalData(["drive", "+list-comments", "--url", query.url,
        "--solved-status", "false", "--page-size", "50", ...next]);
      case "replies": return this.personalData(["drive", "+list-replies", "--url", query.url,
        "--comment-id", query.comment, ...next]);
      case "tasks": {
        const page=await this.personalData(["task", "+get-my-tasks", "--complete=false", ...next]);
        if (page.items===null && page.has_more===false && !page.page_token)page.items=[];
        return page;
      }
    }
  }

  /** Destination is a frozen source from the assistant ledger, never free-form command arguments. */
  async personalReply(target: { message: string; thread: boolean } | { url: string; comment: string },
    text: string, key: string) {
    if (!text.trim() || text.length>240 || !/^\w[\w-]{0,49}$/.test(key) ||
        ("message" in target ? !/^om_\w+$/.test(target.message) :
          !documentUrl.test(target.url) || !commentId.test(target.comment))) throw new Error("无效的个人回复目标");
    if ("message" in target) return this.personalData([
      "im", "+messages-reply", "--message-id", target.message, "--text", "-", "--idempotency-key", key,
      ...(target.thread ? ["--reply-in-thread"] : []),
    ], text);
    return this.personalData(["drive", "+add-reply", "--url", target.url, "--comment-id", target.comment,
      "--content", "-"], JSON.stringify([{ type: "text", text }]));
  }
}
