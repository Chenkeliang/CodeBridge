import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  ModuleKind,
  ScriptTarget,
  transpileModule,
} from "typescript";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  createDeploymentMcpServer,
  createDeploymentMcpServerConfig,
} from "./deployment-mcp-server.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
let childFixtureDir = "";
let builtServerPath = "";

beforeAll(async () => {
  childFixtureDir = await fs.mkdtemp(path.join(
    os.tmpdir(),
    "codebridge-deploy-mcp-child-",
  ));
  childFixtureDir = await fs.realpath(childFixtureDir);
  const compile = (source: string, fileName: string) =>
    transpileModule(source, {
      fileName,
      compilerOptions: {
        module: ModuleKind.ESNext,
        target: ScriptTarget.ES2022,
      },
    }).outputText;
  const serverSourcePath = path.join(
    repoRoot,
    "packages/runner-host/src/deployment-mcp-server.ts",
  );
  const serverSource = await fs.readFile(serverSourcePath, "utf8");
  builtServerPath = path.join(childFixtureDir, "deployment-mcp-server.mjs");
  await fs.writeFile(
    builtServerPath,
    compile(serverSource, serverSourcePath),
  );
  const fixtureNodeModules = path.join(childFixtureDir, "node_modules");
  await fs.mkdir(fixtureNodeModules);
  const requireFromCore = createRequire(path.join(repoRoot, "packages/core/package.json"));
  const zodDir = path.dirname(requireFromCore.resolve("zod/package.json"));
  await fs.symlink(zodDir, path.join(fixtureNodeModules, "zod"), "dir");
  const requireFromRunner = createRequire(path.join(
    repoRoot,
    "packages/runner-host/package.json",
  ));
  const mcpSdkDir = path.dirname(requireFromRunner.resolve(
    "@modelcontextprotocol/sdk/package.json",
  ));
  const mcpScopeDir = path.join(fixtureNodeModules, "@modelcontextprotocol");
  await fs.mkdir(mcpScopeDir);
  await fs.symlink(mcpSdkDir, path.join(mcpScopeDir, "sdk"), "dir");
});

afterAll(async () => {
  if (childFixtureDir) {
    await fs.rm(childFixtureDir, { recursive: true, force: true });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("deployment MCP transport", () => {
  it("binds followup create and observe to its native Run and current revision", async () => {
    const requests: Array<{ url?: string; body: unknown; run?: string; revision?: string }> = [];
    const httpServer = http.createServer(async (req, res) => {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString();
      requests.push({ url: req.url, body: raw ? JSON.parse(raw) : null, run: req.headers["x-codebridge-run-id"] as string, revision: req.headers["if-match"] as string });
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ revision: "followup-revision", task: { id: "task_example" } }));
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const client = new Client({ name: "followup-test", version: "1.0.0" });
    const transport = new StdioClientTransport({ command: process.execPath, args: [builtServerPath], env: {
      FCB_API: `http://127.0.0.1:${(httpServer.address() as { port: number }).port}`, FCB_TOKEN: "fixture-followup", FCB_RUN_ID: "run_example",
    }, stderr: "pipe" });
    try {
      await client.connect(transport);
      expect((await client.callTool({ name: "codebridge_followup", arguments: { action: "create", runId: "run_forged", request: { name: "Example", prompt: "query only" } } })).isError).toBe(true);
      expect(requests).toEqual([]);
      expect((await client.callTool({ name: "codebridge_followup", arguments: { action: "create", request: { name: "Example", prompt: "query only", timeoutMinutes: 30, allowedNotifyNames: ["示例成员乙"] } } })).isError).toBe(false);
      expect(requests.at(-1)).toMatchObject({ url: "/v1/management/followups", run: "run_example", revision: "followup-revision", body: { runId: "run_example", request: { timeoutMinutes: 30 } } });
      expect((await client.callTool({ name: "codebridge_followup", arguments: { action: "observe", observation: { status: "completed", summary: "ready", notifyNames: ["示例成员乙"] } } })).isError).toBe(false);
      expect(requests.at(-1)).toMatchObject({ url: "/v1/management/followup-observation", run: "run_example", revision: "followup-revision", body: { runId: "run_example", observation: { status: "completed" } } });
    } finally { await client.close(); await new Promise<void>((resolve) => httpServer.close(() => resolve())); }
  });
  it("binds each server config to a distinct run", () => {
    const first = createDeploymentMcpServerConfig("/tmp/server.js", { api: "http://127.0.0.1:19790", token: "private", runId: "run_one" });
    const second = createDeploymentMcpServerConfig("/tmp/server.js", { api: "http://127.0.0.1:19790", token: "private", runId: "run_two" });
    expect(first.env.FCB_RUN_ID).toBe("run_one");
    expect(second.env.FCB_RUN_ID).toBe("run_two");
    expect(JSON.stringify(first.env)).not.toBe(JSON.stringify(second.env));
    expect(first.env.CODEBRIDGE_SAMPLE_FLAG).toBeUndefined();
  });
  it("serves a strict deployment tool over stdio using only its trusted environment identity", async () => {
    const requests: { body: unknown; auth?: string }[] = [];
    const routes: string[] = [];
    let status = 200;
    const httpServer = http.createServer(async (req, res) => {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      routes.push(req.url!);
      requests.push({ body: JSON.parse(Buffer.concat(chunks).toString()), auth: req.headers.authorization });
      res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify({ message: status === 200 ? "准备完成" : "explicit_publish_intent_required" }));
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const address = httpServer.address() as { port: number };
    const client = new Client({ name: "deployment-test", version: "1.0.0" });
    const transport = new StdioClientTransport({ command: process.execPath, args: [builtServerPath], env: {
      FCB_API: `http://127.0.0.1:${address.port}`, FCB_TOKEN: "private-token", FCB_RUN_ID: "run_native",
    }, stderr: "pipe" });
    try {
      await client.connect(transport);
      const tools = (await client.listTools()).tools;
      expect(tools.map((tool) => tool.name)).toEqual(["codebridge_feishu", "codebridge_mention", "codebridge_deploy", "codebridge_alert_status", "codebridge_followup"]);
      expect(tools.find(tool => tool.name === "codebridge_deploy")?.inputSchema.additionalProperties).toBe(false);
      expect(Object.keys(tools.find(tool => tool.name === "codebridge_deploy")?.inputSchema.properties ?? {})).toEqual(["action", "ref", "releaseId", "publishAfterPrepare"]);
      const spoof = await client.callTool({ name: "codebridge_deploy", arguments: { action: "status", runId: "forged" } });
      expect(spoof.isError).toBe(true); expect(requests).toHaveLength(0);
      const result = await client.callTool({ name: "codebridge_deploy", arguments: { action: "prepare", publishAfterPrepare: true, ref: "HEAD" } });
      expect(result.isError).toBe(false);
      expect(requests).toEqual([{ body: { action: "prepare", publishAfterPrepare: true, ref: "HEAD", runId: "run_native" }, auth: "Bearer private-token" }]);
      for (const [name,args] of [["codebridge_feishu",{args:["im","+chat-members-list"]}],["codebridge_mention",{ref:["u1","b1"],text:"一起查看"}]] as const) {
        const before=requests.length;
        expect((await client.callTool({name,arguments:{...args,runId:"forged"}})).isError).toBe(true);
        expect(requests).toHaveLength(before);
        expect((await client.callTool({name,arguments:args})).isError).toBe(false);
        expect(requests.at(-1)).toMatchObject({body:{...args,runId:"run_native"},auth:"Bearer private-token"});
        expect(routes.at(-1)).toBe(name === "codebridge_feishu" ? "/v1/feishu-cli/exec" : "/outbound/mention");
        requests.splice(before);
      }
      const alertSpoof = await client.callTool({ name: "codebridge_alert_status", arguments: { status: "waiting", summary: "核账", notify: "示例成员甲", runId: "forged" } });
      expect(alertSpoof.isError).toBe(true);
      expect(requests).toHaveLength(1);
      const alert = await client.callTool({ name: "codebridge_alert_status", arguments: { status: "waiting", summary: "核账", notify: "示例成员甲" } });
      expect(alert.isError).toBe(false);
      expect(requests[1]).toEqual({ body: { status: "waiting", summary: "核账", notify: "示例成员甲", runId: "run_native" }, auth: "Bearer private-token" });
      status = 403;
      const rejected = await client.callTool({ name: "codebridge_deploy", arguments: { action: "publish" } });
      expect(rejected.isError).toBe(true);
      expect(JSON.stringify(rejected.content)).toContain("explicit_publish_intent_required");
    } finally {
      await client.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
  it.each(["FCB_RUN_ID", "FCB_TOKEN", "FCB_API"])("rejects missing %s before any HTTP request", async (missing) => {
    const client = new Client({ name: "deployment-missing-run-test", version: "1.0.0" });
    const transport = new StdioClientTransport({ command: process.execPath, args: [builtServerPath], env: {
      FCB_API: "http://127.0.0.1:1", FCB_TOKEN: "private-token", FCB_RUN_ID: "run_example", [missing]: "",
    }, stderr: "pipe" });
    try {
      await client.connect(transport);
      const result = await client.callTool({ name: "codebridge_deploy", arguments: { action: "status" } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("缺少当前任务身份");
      for (const [name,args] of [["codebridge_feishu",{args:["skills","list"]}],["codebridge_mention",{ref:"u1",text:"test"}]] as const) {
        const missing=await client.callTool({name,arguments:args});
        expect(missing.isError).toBe(true);
        expect(JSON.stringify(missing.content)).toContain("缺少当前任务身份");
      }
    } finally { await client.close(); }
  });
});

it("returns a readable timeout before the MCP deadline for both Feishu tools", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  const fetchMock = vi.spyOn(globalThis, "fetch").mockRejectedValue(new DOMException("simulated deadline", "TimeoutError"));
  const server = createDeploymentMcpServer({ api: "http://127.0.0.1:1", token: "fixture", runId: "run_fixture" });
  const client = new Client({ name: "feishu-timeout-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    for (const [name, args] of [
      ["codebridge_feishu", { args: ["skills", "list"] }],
      ["codebridge_mention", { ref: "b1", text: "示例" }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("超过 35 秒");
      expect(timeout).toHaveBeenLastCalledWith(35_000);
    }
  } finally {
    await client.close();
    await server.close();
    timeout.mockRestore();
    fetchMock.mockRestore();
  }
});

it("offers only topic reads and observation reporting to followups", async () => {
  const context = {api:"http://127.0.0.1:1",token:"fixture",runId:"run_example",backgroundReadOnly:true};
  expect(createDeploymentMcpServerConfig("/fixture/server.js", context).env).toMatchObject({FCB_FOLLOWUP:"1"});
  const server = createDeploymentMcpServer(context);
  const client = new Client({name:"test",version:"1"});
  const [a,b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b); await client.connect(a);
    const tools = (await client.listTools()).tools;
    expect(tools.map(tool => tool.name).sort()).toEqual(["codebridge_feishu","codebridge_followup"]);
    expect((await client.callTool({name:"codebridge_followup",arguments:{action:"stop"}})).isError).toBe(true);
  } finally { await client.close(); await server.close(); }
});
