import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ArtifactKind, VerificationStatus } from "@codebridge/work-items";

export type CapabilityAdapterKind = "function" | "skill" | "mcp" | "cli" | "http";

export interface CapabilityInvocationContext {
  cwd?: string;
  environment?: string;
  runId?: string;
  stepId?: string;
  signal?: AbortSignal;
  /** dry-run contract: side-effecting adapters must only validate + describe, not write. */
  dry_run?: boolean;
}

export interface CapabilityInvocation {
  input: Record<string, unknown>;
  context: CapabilityInvocationContext;
}

export interface CapabilityArtifact {
  name: string;
  content: string;
  mimeType?: string;
  kind?: ArtifactKind;
  metadata?: Record<string, unknown>;
}

export interface CapabilityExecutionResult {
  output?: unknown;
  artifacts?: CapabilityArtifact[];
  /** Skill instructions are context for the Agent; other adapters complete the step. */
  forwardToAgent?: boolean;
  retryable?: boolean;
  metadata?: Record<string, unknown>;
  verification?: {
    validator: string;
    status: VerificationStatus;
    summary: string;
  };
  /** dry-run contract: side-effecting adapters return this instead of performing writes. */
  dry_run_report?: {
    would_do: string;
    checks: Array<{ name: string; passed: boolean }>;
  };
}

export class CapabilityExecutionError extends Error {
  readonly retryable: boolean;

  constructor(message: string, options: { retryable?: boolean } = {}) {
    super(message);
    this.name = "CapabilityExecutionError";
    this.retryable = options.retryable ?? false;
  }
}

export interface CapabilityAdapter {
  readonly id: string;
  readonly kind: CapabilityAdapterKind;
  execute(invocation: CapabilityInvocation): Promise<CapabilityExecutionResult>;
}

export class CapabilityRuntime {
  private readonly adapters = new Map<string, CapabilityAdapter>();

  constructor(adapters: CapabilityAdapter[] = []) {
    for (const adapter of adapters) this.register(adapter);
  }

  register(adapter: CapabilityAdapter): void {
    if (!adapter.id.trim()) throw new Error("capability adapter id must not be empty");
    this.adapters.set(adapter.id, adapter);
  }

  get(id: string): CapabilityAdapter | undefined {
    return this.adapters.get(id);
  }

  has(id: string): boolean {
    return this.adapters.has(id);
  }

  list(): CapabilityAdapter[] {
    return [...this.adapters.values()];
  }

  async execute(id: string, invocation: CapabilityInvocation): Promise<CapabilityExecutionResult> {
    const adapter = this.get(id);
    if (!adapter) throw new Error(`Capability adapter not registered: ${id}`);
    return adapter.execute(invocation);
  }
}

export class FunctionCapabilityAdapter implements CapabilityAdapter {
  readonly kind = "function" as const;

  constructor(
    readonly id: string,
    private readonly handler: (
      invocation: CapabilityInvocation,
    ) => Promise<CapabilityExecutionResult> | CapabilityExecutionResult,
  ) {}

  async execute(invocation: CapabilityInvocation): Promise<CapabilityExecutionResult> {
    return this.handler(invocation);
  }
}

export interface McpCall {
  (tool: string, input: Record<string, unknown>, context: CapabilityInvocationContext):
    Promise<unknown>;
}

export class McpCapabilityAdapter implements CapabilityAdapter {
  readonly kind = "mcp" as const;

  constructor(
    readonly id: string,
    private readonly tool: string,
    private readonly call: McpCall,
  ) {}

  async execute(invocation: CapabilityInvocation): Promise<CapabilityExecutionResult> {
    return { output: await this.call(this.tool, invocation.input, invocation.context) };
  }
}

export interface CliCapabilityOptions {
  /** Pin the reviewed group executable and do not inherit host credentials. */
  groupSha256?: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  timeoutMs?: number;
}

export class CliCapabilityAdapter implements CapabilityAdapter {
  readonly kind = "cli" as const;

  constructor(readonly id: string, private readonly options: CliCapabilityOptions) {}

  preflight(): void {
    const { command, args = [], env, groupSha256: digest } = this.options;
    if (digest !== undefined) {
      const stat = fs.lstatSync(command);
      fs.accessSync(command,fs.constants.X_OK);
      if (!path.isAbsolute(command) || !stat.isFile() || (stat.mode & 0o022) || args.length || env ||
        fs.realpathSync(command) !== command || createHash("sha256").update(fs.readFileSync(command)).digest("hex") !== digest) {
        throw Error("Group executable is not approved");
      }
    }
  }

  async execute(invocation: CapabilityInvocation): Promise<CapabilityExecutionResult> {
    this.preflight();
    const { command, args = [], env, timeoutMs = 120_000, groupSha256: digest } = this.options;
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: digest ? path.dirname(command) : invocation.context.cwd,
        env: digest ? {PATH:"/usr/bin:/bin", LANG:"en_US.UTF-8"} : { ...process.env, ...env },
        stdio: ["pipe", "pipe", "pipe"],
        signal: invocation.context.signal,
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        if (digest) reject(Error("Group CLI timed out"));
        child.kill(digest ? "SIGKILL" : "SIGTERM");
      }, timeoutMs);
      if (digest) child.stdin.on("error", () => { child.kill("SIGKILL"); reject(Error("Group CLI input failed")); });
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => { stdout += chunk; if (digest && Buffer.byteLength(stdout)>65536) { child.kill("SIGKILL"); reject(Error("Group CLI output too large")); } });
      child.stderr.on("data", (chunk: string) => { if (!digest) stderr += chunk; });
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        if (code !== 0) {
          reject(new Error(`Capability CLI failed (${code ?? signal ?? "unknown"}): ${stderr.trim()}`));
          return;
        }
        resolve({ output: parseOutput(stdout), metadata: { stderr: stderr.trim() || undefined } });
      });
      child.stdin.end(JSON.stringify(invocation.input));
    });
  }
}

/** One reviewed stdio server and one tool per invocation. No discovery, host credentials or client services. */
export class GroupMcpCapabilityAdapter implements CapabilityAdapter {
  readonly kind = "mcp" as const;

  constructor(
    readonly id: string,
    private readonly options: { command: string; groupSha256: string; tool: string; timeoutMs?: number },
  ) {}

  async execute({ input, context }: CapabilityInvocation): Promise<CapabilityExecutionResult> {
    const { command, groupSha256, tool, timeoutMs = 20000 } = this.options;
    const { signal } = context;
    signal?.throwIfAborted();
    if (!groupSha256) throw Error("Missing MCP executable digest");
    new CliCapabilityAdapter(this.id, { command, groupSha256 }).preflight();
    const callId = randomUUID();
    const call = JSON.stringify({
      jsonrpc: "2.0", id: callId, method: "tools/call", params: { name: tool, arguments: input },
    });
    if (Buffer.byteLength(call) > 65536) throw Error("Group MCP input too large");
    return new Promise((resolve, reject) => {
      const isolatedGroup = process.platform !== "win32";
      const child = spawn(command, [], {
        cwd: path.dirname(command),
        detached: isolatedGroup,
        env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" },
        stdio: ["pipe", "pipe", "ignore"],
      });
      const stopServer = () => {
        if (isolatedGroup && child.pid) {
          try { process.kill(-child.pid, "SIGKILL"); return; }
          catch (err) { if ((err as NodeJS.ErrnoException).code === "ESRCH") return; }
        }
        child.kill("SIGKILL");
      };
      let ready = false;
      let finished = false;
      let bytes = 0;
      let pending = Buffer.alloc(0);
      const finish = (output?: Record<string, unknown>) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", fail);
        child.stdout.destroy();
        if (output) {
          child.stdin.end();
          const stop = setTimeout(stopServer, 250).unref();
          child.once("close", () => {
            clearTimeout(stop);
            if (isolatedGroup) stopServer();
          });
          resolve({ output });
        } else {
          child.stdin.destroy();
          stopServer();
          reject(Error("Group MCP call failed"));
        }
      };
      const fail = () => finish();
      const timer = setTimeout(fail, timeoutMs);
      signal?.addEventListener("abort", fail, { once: true });
      child.once("error", fail);
      child.once("close", fail);
      child.stdin.on("error", fail);
      child.stdout.on("error", fail);
      const object = (v: unknown): v is Record<string, unknown> =>
        !!v && typeof v === "object" && !Array.isArray(v);
      child.stdout.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 65536) return fail();
        pending = Buffer.concat([pending, chunk]);
        for (let end; (end = pending.indexOf(10)) >= 0;) {
          let message: unknown;
          try {
            message = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(pending.subarray(0, end)));
          } catch {
            return fail();
          }
          pending = pending.subarray(end + 1);
          if (!object(message) || message.jsonrpc !== "2.0" || "error" in message) return fail();
          if (typeof message.method === "string" && message.method.startsWith("notifications/") &&
              !("id" in message)) continue;
          const result = message.result;
          if ("method" in message || message.id !== (ready ? callId : 1) || !object(result)) return fail();
          if (ready) {
            if ((result.isError !== undefined && result.isError !== false) || !object(result.structuredContent))
              return fail();
            return finish(result.structuredContent);
          }
          if ((result.protocolVersion !== "2025-11-25" && result.protocolVersion !== "2025-06-18") ||
              !object(result.capabilities) || !object(result.capabilities.tools) || !object(result.serverInfo) ||
              typeof result.serverInfo.name !== "string" || typeof result.serverInfo.version !== "string") return fail();
          ready = true;
          child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n' + call + "\n");
        }
      });
      child.stdin.write(JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "codebridge", version: "1.0" } },
      }) + "\n");
    });
  }
}

export interface HttpCapabilityOptions {
  /** Strict HTTPS POST for reviewed collaboration capabilities only. */
  groupProtocol?: boolean;
  url: string;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export class HttpCapabilityAdapter implements CapabilityAdapter {
  readonly kind = "http" as const;

  constructor(readonly id: string, private readonly options: HttpCapabilityOptions) {}

  async execute(invocation: CapabilityInvocation): Promise<CapabilityExecutionResult> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 30_000);
    const signal = invocation.context.signal
      ? AbortSignal.any([invocation.context.signal, controller.signal])
      : controller.signal;
    try {
      if (this.options.groupProtocol) {
        const url = new URL(this.options.url);
        if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search ||
            (this.options.method && this.options.method !== "POST")) throw Error("Invalid group endpoint");
      }
      const response = await fetch(this.options.url, {
        ...(this.options.groupProtocol ? { redirect: "error" as const } : {}),
        method: this.options.method ?? "POST",
        headers: { "content-type": "application/json", ...this.options.headers },
        body: this.options.method === "GET" ? undefined : JSON.stringify(invocation.input),
        signal,
      });
      if (this.options.groupProtocol && !response.ok) throw Error("Group service failed: "+response.status);
      const text = await response.text();
      if (this.options.groupProtocol && Buffer.byteLength(text)>65536) throw Error("Group result too large");
      if (!response.ok) throw new Error(`Capability HTTP failed (${response.status}): ${text.slice(0, 500)}`);
      return { output: parseOutput(text), metadata: { status: response.status } };
    } finally {
      clearTimeout(timeout);
    }
  }
}

export interface SkillDocument {
  id: string;
  directory: string;
  file: string;
  content: string;
}

/** Discover standard SKILL.md files without imposing a script language or metadata format. */
export function discoverSkillDocuments(roots: string[]): SkillDocument[] {
  const documents: SkillDocument[] = [];
  for (const root of roots) {
    const resolvedRoot = path.resolve(root);
    walkSkillRoot(resolvedRoot, resolvedRoot, documents);
  }
  return documents.sort((a, b) => a.id.localeCompare(b.id));
}

export class SkillCapabilityAdapter implements CapabilityAdapter {
  readonly kind = "skill" as const;

  constructor(readonly id: string, private readonly document: SkillDocument) {}

  async execute(): Promise<CapabilityExecutionResult> {
    return {
      output: { skillId: this.document.id, instructions: this.document.content },
      forwardToAgent: true,
      metadata: { file: this.document.file },
    };
  }
}

function walkSkillRoot(root: string, directory: string, documents: SkillDocument[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      walkSkillRoot(root, fullPath, documents);
    } else if (entry.isFile() && entry.name === "SKILL.md") {
      documents.push({
        id: path.relative(root, directory).replaceAll(path.sep, "/") || path.basename(root),
        directory,
        file: fullPath,
        content: fs.readFileSync(fullPath, "utf8"),
      });
    }
  }
}

function parseOutput(value: string): unknown {
  const trimmed = value.trim();
  if (!trimmed) return "";
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return trimmed;
  }
}
