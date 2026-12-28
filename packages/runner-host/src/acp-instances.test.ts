import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { defaultConfig, type AgentEvent, type RunRequest } from "@codebridge/core";
import { RunnerClient } from "@codebridge/runner-client";
import { createRunnerApp, RunnerHost } from "./server.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  while (cleanup.length) cleanup.pop()!();
});

// A real local JSON-RPC peer. The server always returns the same provider id so
// accidental reuse between installations or bridge sessions is observable.
const peer = String.raw`
const fs = require("node:fs");
const role = process.argv[2];
const log = entry => fs.appendFileSync("wire", JSON.stringify(entry) + "\n");
const send = data => process.stdout.write(JSON.stringify({jsonrpc:"2.0",...data})+"\n");
const result = (id,result) => send({id,result});
const text = t => send({method:"session/update",params:{sessionId:"same",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:t}}}});
let wait;
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
  const r=JSON.parse(line);
  const method=r.method;
  log({role,method,controls:["RUNNER_TOKEN","FCB_TOKEN","SLACK_BOT_TOKEN","PARENT_SHOULD_NOT_PASS"].filter(k=>process.env[k]), tools:r.params?.mcpServers?.length});
  if (r.id === undefined) return;
  if (method === "initialize") return result(r.id,{protocolVersion:role==="wrong"?2:1,_meta:{steering:{supported:true}},agentCapabilities:{
    loadSession:["load","both"].includes(role),
    sessionCapabilities:["resume","both","liar"].includes(role)?{resume:{}}:{}
  }});
  if (method === "session/new") return result(r.id,{sessionId:"same"});
  if (method === "session/resume" && role==="liar") return send({id:r.id,error:{code:-32601,message:"Unsupported"}});
  if (method === "session/load" || method === "session/resume") {
    if (method==="session/load") text("history not for delivery");
    return result(r.id,{});
  }
  if (method === "session/prompt") {
    if (role === "wait") return setTimeout(() => result(r.id,{stopReason:"end_turn"}),750);
    if (role==="ask" || role==="permanent" || role==="acp") {
      wait=r.id;
      return send({id:99,method:"session/request_permission",params:{sessionId:"same",
        toolCall:{toolCallId:"action-1",title:"Test permission"},options:[
          {optionId:"allow",name:"Allow",kind:role==="permanent"?"allow_always":"allow_once"}
        ]}});
    }
    text(role);
    return result(r.id,{stopReason:"end_turn"});
  }
  if (r.id===99) {
    text(r.result?.outcome?.outcome);
    return result(wait,{stopReason:"end_turn"});
  }
  return send({id:r.id,error:{code:-32601,message:"Unsupported"}});
});
`;

function fixture(pool = true) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runner-acp-")));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const command = path.join(root, "peer.cjs");
  fs.writeFileSync(command, "#!" + process.execPath + "\n" + peer, { mode: 0o700 });
  const base = defaultConfig();
  const config = { ...base, backends: {
      sample: { type: "generic-spawn" as const, acpCommand: command, acpArgs: ["ask"] },
      cursor: { type: "cursor-cli" as const, acpCommand: command, acpArgs: ["ask"] },
      opencode: base.backends.opencode!,
    },
    runnerHost: { ...base.runnerHost!, acpPermissionPolicy: "prompt_feishu" as const, acpSessionPool: pool } };
  const host = new RunnerHost({ config, token: "test-only", dataDir: root });
  cleanup.push(() => host.shutdown());
  const app = createRunnerApp(host, "test-only");
  const runner = new RunnerClient({ baseUrl: "http://local.invalid", token: "test-only" });
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => app.request(url, init));
  vi.stubEnv("PARENT_SHOULD_NOT_PASS", "private");
  const log = path.join(root, "wire");
  const calls = () => fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as {method?:string; role:string; controls:string[]; tools?:number}) : [];
  async function register(role: string) {
    const id = "acp-" + role;
    const registry = host.acpInstances;
    const preview = await registry.register(id, id, root, [command, role]);
    await registry.register(id, id, root, [command, role], preview.revision);
    const request: RunRequest = {
      runId: randomUUID(), prompt: "local test", sessionKey: { backendId: id, chatId: "local", cwd: root },
      acpInstance: { actor: "web:owner", revision: preview.revision, sessionId: "session-1" },
    };
    return { id, request, revision: preview.revision, probe: () => runner.probeAcpInstance(id, preview.revision) };
  }
  async function run(req: RunRequest, overrides: Partial<RunRequest> = {}) {
    const events: AgentEvent[] = [];
    for await (const event of runner.run({ ...req, runId: randomUUID(), ...overrides })) events.push(event);
    return { events,
      text: events.map(event => event.type === "text_delta" ? event.text : "").join(""),
      code: events.find(event => event.type === "done")?.exitCode };
  }
  return { root, host, register, runner, run, command, calls, app, config };
}

it("only spawns after local approval and explicit detection; rejects stale definitions and untrusted scope", async () => {
  const { command, register, calls, runner, host, root, run, app } = fixture();
  const reg = host.acpInstances;
  await expect(reg.register("codex", "Codex", root, [command])).rejects.toThrow();
  await expect(reg.register("acp-test", "test", root, [command], "old")).rejects.toThrow("acp_preview_changed");
  const item = await register("load");
  expect(await runner.listAcpInstances()).toMatchObject([{ agentId: item.id, status: "unverified" }]);
  expect((await run(item.request)).code).toBe(1);
  expect(await host.listConfigOptions(item.id, root)).toEqual({ options: [] });
  expect(await host.listSessions(item.id, root)).toEqual({ sessions: [] });
  expect(calls()).toHaveLength(0);
  expect(await item.probe()).toMatchObject({ status: "ready", features: ["initialize", "load"] });
  expect(calls().map(c => c.method)).toEqual(["initialize"]);
  const raw = await app.request("/runs", { method: "POST", headers: { authorization: "Bearer test-only" }, body: JSON.stringify(item.request) });
  expect(raw.status).toBe(400);
  expect((await run(item.request, { delegated: true })).code).toBe(1);
  expect((await run(item.request, { additionalDirectories: [root] })).code).toBe(1);
  expect((await run(item.request, { acpInstance: { ...item.request.acpInstance!, revision: "old" } })).code).toBe(1);
  expect((await run(item.request, { sessionKey: { ...item.request.sessionKey, cwd: path.dirname(root) } })).code).toBe(1);
  fs.appendFileSync(command, "\n");
  expect((await runner.listAcpInstances())[0]?.status).toBe("changed");
  expect((await run(item.request)).code).toBe(1);
  expect(calls()).toHaveLength(1);
  reg.disable(item.id,item.revision);
  await expect(reg.register(item.id, item.id, root, [command,"load"], item.revision)).rejects.toThrow("acp_preview_changed");
  await expect(item.probe()).rejects.toThrow();
  expect((await run(item.request)).code).toBe(1);
  expect(calls()).toHaveLength(1);
}, 20_000);

it.each(["load", "resume", "both", "none", "liar"])("cold continuation %s never guesses or retries", async role => {
  const { register, calls, run } = fixture(false);
  const { request, probe } = await register(role);
  expect((await probe()).status).toBe("ready");
  expect(await run(request)).toMatchObject({ code: 0, text: role });
  expect((await run(request, { resumeSessionId: "same", acpInstance: { ...request.acpInstance!, actor: "other" } })).code).toBe(1);
  const next = await run(request, { resumeSessionId: "same" });
  const supported = !["none","liar"].includes(role);
  expect(next.code).toBe(supported ? 0 : 1);
  expect(next.text).toBe(supported ? role : "");
  const methods = calls().map(c => c.method);
  expect(methods.filter(m => m === "session/new")).toHaveLength(1);
  expect(methods.filter(m => m === "session/prompt")).toHaveLength(supported ? 2 : 1);
  expect(methods.filter(m => m === "session/load")).toHaveLength(role === "load" ? 1 : 0);
  expect(methods.filter(m => m === "session/resume")).toHaveLength(["resume","both","liar"].includes(role) ? 1 : 0);
  for (const call of calls()) {
    expect(call.controls).toEqual([]);
    expect(call.tools ?? 0).toBe(0);
  }
}, 20_000);

it("keeps two no-history agents with the same provider id alive independently", async () => {
  const { register, calls, run } = fixture();
  const a = await register("red"), b = await register("blue");
  for (const item of [a,b]) {
    await item.probe();
    expect((await run(item.request)).code).toBe(0);
  }
  for (const item of [a,b]) expect((await run(item.request, {resumeSessionId:"same"})).text).toBe(item.id.slice(4));
  expect(calls().filter(c => c.method === "initialize")).toHaveLength(4);
}, 20_000);

it("binds approvals to the exact request; never elevates a single click or offers Slack host permissions", async () => {
  const { register, calls, runner, run, host } = fixture(false);
  const { request, probe } = await register("ask");
  await probe();
  const output = run(request);
  await vi.waitFor(async () => expect((await runner.listPendingPermissions()).length).toBe(1), { timeout: 5000 });
  const [pending] = await runner.listPendingPermissions();
  expect(await host.steer(pending!.runId, "unbound")).toMatchObject({ok:false});
  expect(calls().some(c => c.method === "_session/steering")).toBe(false);
  expect(await runner.resolvePermission(pending!.runId, true)).toBe(false);
  expect(await runner.resolvePermission(pending!.runId, true, "old")).toBe(false);
  expect(await runner.resolvePermission(pending!.runId, true, pending!.requestId)).toBe(true);
  expect(await runner.resolvePermission(pending!.runId, true, pending!.requestId)).toBe(false);
  expect((await output).text).toBe("selected");
  const permanent = await register("permanent");
  await permanent.probe();
  expect((await run(permanent.request)).text).toBe("cancelled");
  expect(calls().every(c => !c.controls.length && !(c.tools ?? 0))).toBe(true);
}, 20_000);

it("rejects legacy or overwritten Slack commands and unpinned revisions before spawn", async () => {
  const { register, run, root, calls, config, command } = fixture(false);
  const { request, revision, probe } = await register("ask");
  await probe();
  const slack = {
    slackPersonal: true, slackAgentRevision: revision, acpInstance: { ...request.acpInstance!, actor: "slack:U123" },
  };
  await expect(run(request, { ...slack, slackPersonal: false })).rejects.toThrow("runner_scope_mismatch");
  expect((await run(request, { acpInstance: slack.acpInstance })).code).toBe(1);
  expect((await run(request, { ...slack, slackAgentRevision: "stale" })).code).toBe(1);
  expect((await run(request, { ...slack, acpInstance: request.acpInstance })).code).toBe(1);
  expect((await run(request, { ...slack, acpInstance: {...slack.acpInstance,actor:"slack:"} })).code).toBe(1);
  const builtin = (id: keyof typeof config.backends) => ({
    slackPersonal: true, acpInstance: undefined, sessionKey: { ...request.sessionKey, backendId: id },
    slackAgentRevision: createHash("sha256").update(JSON.stringify([id,config.backends[id]])).digest("hex"),
  });
  for (const id of ["sample","cursor"] as const) {
    expect((await run(request,builtin(id))).code).toBe(1);
  }
  // Only the fixture directory is available for the approved built-in's command lookup.
  fs.symlinkSync(command,path.join(root,"opencode"));
  vi.stubEnv("PATH",root);
  expect((await run(request, { ...builtin("opencode"), slackAgentRevision: "old" })).code).toBe(1);
  expect(calls()).toHaveLength(1);
  expect((await run(request, slack)).text).toBe("cancelled");
  expect((await run(request, builtin("opencode"))).text).toBe("cancelled");
  expect(calls().every(c => !c.controls.length && !(c.tools ?? 0))).toBe(true);
},20_000);

it("denies steer for a Slack run even when the adapter supports it", async () => {
  const { register, run, host, calls } = fixture();
  const { request, revision, probe } = await register("wait");
  await probe();
  const runId = randomUUID();
  const output = run(request, {
    runId, slackPersonal: true, slackAgentRevision: revision,
    acpInstance: { ...request.acpInstance!, actor: "slack:W123" },
  });
  await vi.waitFor(() => expect(calls().some(c => c.method === "session/prompt")).toBe(true), { timeout: 5000 });
  expect(await host.steer(runId, "unbound")).toMatchObject({ok:false});
  expect((await output).code).toBe(0);
  expect(calls().some(c => c.method === "_session/steering")).toBe(false);
},20_000);

it("the built Runner CLI previews, registers and disables without executing the program or changing config", () => {
  const { root, command, calls } = fixture();
  const file = path.join(root, "config.yaml");
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const run = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [
    cli, "-c", file, "acp", ...args,
  ], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: root }, stdio: ["ignore","pipe","pipe"] }));
  const registration = ["register", "acp-demo", "--name", "Demo", "--cwd", root];
  const args = ["--", command, "both"];
  const { revision } = run(...registration, ...args);
  expect(revision).toMatch(/^[0-9a-f]{64}$/);
  expect(run("list")).toEqual([]);
  expect(run(...registration, "--approve", revision, ...args)).toMatchObject({ registered: "acp-demo", revision });
  expect(run("list")).toMatchObject([{ agentId: "acp-demo", revision, status: "unverified" }]);
  expect(run("disable", "acp-demo", "--revision", revision)).toMatchObject({ enabled: false });
  expect(fs.existsSync(file)).toBe(false);
  expect(calls()).toHaveLength(0);
}, 30_000);

it("pins each named bot to the paired wire protocol, actor and approved Agent without exposing controls",async()=>{
  const { register, run, calls, app, runner, root, config, command }=fixture(false);
  const { request, revision, probe }=await register("ask");
  await probe();
  const personalBot={channel:"bot-wecom-office" as const,actorId:"operator",agentRevision:revision};
  const scoped={...request,personalBot,acpInstance:{...request.acpInstance!,actor:"bot-wecom-office:operator"}};
  const raw=(url:string,body:unknown)=>app.request(url,{method:"POST",headers:{authorization:"Bearer test-only"},body:JSON.stringify(body)});
  for (const [url,body] of [
    ["/runs",scoped],["/runs/scoped-v1",scoped],["/runs/paired-v1",request],
    ["/runs/paired-v1",{...scoped,personalBot:null}],["/runs/scoped-v1",{...scoped,personalBot:undefined}],
    ["/runs/paired-v1",{...scoped,personalBot:{...personalBot,channel:"bot-telegram-other"}}],
    ["/runs/paired-v1",{...scoped,personalBot:{...personalBot,actorId:"another"}}],
    ["/runs/paired-v1",{...scoped,slackPersonal:true}],["/runs/paired-v1",{...scoped,delegated:true}],
  ] as const) expect((await raw(url,body)).status).toBe(400);
  expect((await run(scoped,{personalBot:{...personalBot,agentRevision:"0".repeat(64)}})).code).toBe(1);
  expect((await run(scoped,{additionalDirectories:[root]})).code).toBe(1);
  expect(calls()).toHaveLength(1);
  expect((await run(scoped)).text).toBe("cancelled");
  fs.symlinkSync(command,path.join(root,"opencode"));
  vi.stubEnv("PATH",root);
  const builtin={...scoped,acpInstance:undefined,sessionKey:{...request.sessionKey,backendId:"opencode"},
    personalBot:{...personalBot,agentRevision:createHash("sha256").update(JSON.stringify(["opencode",config.backends.opencode])).digest("hex")}};
  expect((await run(builtin)).text).toBe("cancelled");
  expect(calls().every(c=>!c.controls.length && !(c.tools??0))).toBe(true);
  expect(await runner.listPendingPermissions()).toHaveLength(0);
  const routes:string[]=[];
  vi.stubGlobal("fetch",async (url:string)=>{routes.push(String(url));return new Response(null,{status:404});});
  await expect(run(scoped)).rejects.toThrow();
  expect(routes).toEqual(["http://local.invalid/runs/paired-v1"]);
},20000);

it("never retries a scoped request at the old /runs route or retries a denied approval on the next request", async () => {
  const { runner, register, host, run, calls } = fixture();
  const wrong = await register("wrong");
  expect(await wrong.probe()).toMatchObject({status:"failed"});
  expect((await run(wrong.request)).code).toBe(1);
  const ask = await register("ask");
  await ask.probe();
  const pending = run(ask.request);
  await vi.waitFor(async () => expect(await runner.listPendingPermissions()).toHaveLength(1), {timeout:5000});
  const [p] = await runner.listPendingPermissions();
  host.acpInstances.disable(ask.id, ask.revision);
  expect(await runner.resolvePermission(p!.runId, true, p!.requestId)).toBe(false);
  expect(await runner.resolvePermission(p!.runId, false, p!.requestId)).toBe(true);
  expect((await pending).text).toBe("cancelled");
  expect(calls().filter(row=>row.method==="session/prompt")).toHaveLength(1);
  const paths: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    paths.push(new URL(url).pathname);
    return new Response("unknown", { status: 404 });
  });
  await expect(run(ask.request)).rejects.toThrow();
  await expect(run(ask.request, {acpInstance: undefined, slackPersonal: true})).rejects.toThrow();
  expect(paths).toEqual(["/runs/scoped-v1", "/runs/scoped-v1"]);
},20_000);
