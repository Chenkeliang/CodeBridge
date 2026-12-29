import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeploymentService, hasPublishIntent, mountDeploymentRoutes, parseDeploymentCommand } from "./deployment.js";
import { createOutboundApp } from "./outbound-api.js";
import { createManagementApp } from "./management-api.js";
import { LocalTaskManager } from "./managed-local-tasks.js";
import { ManagedRunbooks } from "./managed-runbooks.js";
import type { SqliteEventStore } from "@codebridge/work-items";
import { ConfigStore, defaultConfig } from "@codebridge/core";
import { FeishuBridge, type FeishuMessage } from "@codebridge/channel-feishu";
const directories: string[] = [];
afterEach(() => directories.splice(0).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
function setup(config: object = { token: "secret", ownerOpenId: "ou_owner" }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-test-")); directories.push(dir);
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify(config));
  const request = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({ message: "正在准备" })));
  return { dir, configPath, request, service: new DeploymentService({ configPath, fetch: request }) };
}
const message = { senderId: "ou_owner", messageId: "om_native", chatId: "oc_chat", chatType: "p2p" as const, content: "CodeBridge 准备发布" };
describe("deployment ingress", () => {
  it("keeps management revisions off authenticated deployment commands in production mount order", async () => {
    const { dir, service, request } = setup();
    const token = "fixture-runner";
    const app = createOutboundApp({} as never, token);
    app.route("/", createManagementApp({
      token, dataDir: dir, store: new ConfigStore({ dataDir: dir }),
      local: new LocalTaskManager({ dataDir: dir, home: dir, platform: "darwin", run: vi.fn(() => "") }),
      runbooks: new ManagedRunbooks(dir),
    }));
    const store = {
      getRun: () => ({ id: "run_1", turnId: "turn_1", status: "running" }),
      getTurn: () => ({ turnId: "turn_1", message: { actorRef: { channel: "feishu", id: message.senderId } } }),
      listDeliveries: () => [{ turnId: "turn_1", runId: "run_1", conversationId: message.chatId + "|", replyToMessageId: message.messageId }],
    } as unknown as SqliteEventStore;
    mountDeploymentRoutes(app, service, store);
    const ref = "a".repeat(40);
    const post = (url: string, action: string, extra: Record<string, string> = {}) => app.request(url, {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json", ...extra },
      body: JSON.stringify({ runId: "run_1", action, ...(action === "prepare" ? { ref, publishAfterPrepare: true } : {}) }),
    });
    for (const headers of [undefined, { "if-match": "stale" }]) {
      const blocked = await post("/v1/management/connections/feishu/test", "test", headers);
      expect(blocked.status).toBe(409);
      expect(await blocked.json()).toMatchObject({ error: "management_revision_conflict" });
    }
    const path = "/deploy/command";
    expect((await post(path, "status", { authorization: "" })).status).toBe(401);
    expect((await post(path, "status", { origin: "https://example.invalid" })).status).toBe(403);
    await service.handleFeishuMessage({ ...message, content: "仅准备，不要上线" });
    const denied = await post(path, "prepare");
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: "explicit_publish_intent_required" });
    expect(request).not.toHaveBeenCalled();
    await service.handleFeishuMessage({ ...message, content: "发布示例版本，测试通过后上线" });
    expect((await post(path, "prepare")).status).toBe(200);
    expect(JSON.parse(request.mock.calls[0]![1]!.body as string)).toMatchObject({
      action: "prepare", ref, publishAfterPrepare: true, actorId: message.senderId, messageId: message.messageId,
    });
    expect((await post(path, "status")).status).toBe(200);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each(["上线吧", "准备发布", "发布这次修改", "上线了吗？", "取消这次发布", "退回上一个版本", "测好后上线"])("leaves unqualified project intent to the current agent: %s", async (content) => {
    const { service, request } = setup();
    const native = { ...message, content };
    expect(await service.handleFeishuMessage(native)).toBeUndefined();
    expect(service.nativeContext(native.messageId)).toEqual(native);
    expect(request).not.toHaveBeenCalled();
  });
  it("routes project intent through the active Feishu entry while keeping explicit self-deploy commands", async () => {
    const f = setup();
    const instance = new FeishuBridge({ config: defaultConfig(), dataDir: f.dir, onDeploymentMessage: native => f.service.handleFeishuMessage(native) });
    const bridge = instance as unknown as { handleMessage(message: FeishuMessage): Promise<void>; submitAndStream: ReturnType<typeof vi.fn>; sendMarkdown: ReturnType<typeof vi.fn> };
    bridge.submitAndStream = vi.fn(async () => {}); bridge.sendMarkdown = vi.fn(async () => {});
    await bridge.handleMessage({ ...message, content: "上线吧" });
    expect(bridge.submitAndStream).toHaveBeenCalledWith(expect.objectContaining({ content: "上线吧" }), expect.stringContaining("上线吧"), undefined, false);
    expect(f.request).not.toHaveBeenCalled();
    bridge.submitAndStream.mockClear();
    await bridge.handleMessage({ ...message, messageId: "om_explicit", content: "CodeBridge 上线吧" });
    expect(bridge.submitAndStream).not.toHaveBeenCalled();
    expect(JSON.parse(f.request.mock.calls[0]![1]!.body as string)).toMatchObject({ action: "publish", messageId: "om_explicit" });
  });
  it.each(["不要上线", "先别发布", "解释一下‘上线’", "把提示词改成上线", "修改菜单，测好后上线", '"上线"', "constructor", "toString", "请不要上线吧", "帮我解释上线", "上线后改菜单", "‘上线’？"])("preserves ordinary text %s", (text) => {
    expect(parseDeploymentCommand(text)).toBeUndefined();
  });
  it("parses only standalone commands", () => {
    expect(parseDeploymentCommand("测好后上线")).toEqual({ action: "prepare", publishAfterPrepare: true });
    expect(parseDeploymentCommand("上线了吗")).toEqual({ action: "status" });
    expect(parseDeploymentCommand("退回上一个版本")).toEqual({ action: "rollback" });
  });
  it("requires owner and sends native sender identity", async () => {
    const { service, request } = setup();
    expect(await service.handleFeishuMessage({ ...message, senderId: "ou_other" })).toContain("负责人");
    expect(request).not.toHaveBeenCalled();
    expect(await service.handleFeishuMessage(message)).toBe("正在准备");
    expect(JSON.parse(request.mock.calls[0]![1]!.body as string)).toMatchObject({ actorId: "ou_owner", chatId: "oc_chat", messageId: "om_native" });
  });
  it("authenticates the controller with a resolved reference, never the literal reference", async () => {
    const f = setup({ token: "keychain:codebridge.deployer.token", ownerOpenId: "ou_owner" });
    const service = new DeploymentService({ configPath: f.configPath, fetch: f.request, secrets: { platform: "darwin", run: () => "fixture-controller" } });
    await service.handleFeishuMessage(message);
    expect(f.request.mock.calls[0]?.[1]?.headers).toMatchObject({ authorization: "Bearer fixture-controller" });
    expect(fs.readFileSync(f.configPath, "utf8")).toContain("keychain:codebridge.deployer.token");
  });
  it("lazily loads config and leaves unrelated messages alone", async () => {
    const { service, configPath } = setup(); fs.unlinkSync(configPath);
    expect(await service.handleFeishuMessage({ ...message, content: "你好" })).toBeUndefined();
    expect(await service.handleFeishuMessage(message)).toContain("没有配置");
    fs.writeFileSync(configPath, JSON.stringify({ token: "secret", ownerOpenId: "ou_owner" }));
    expect(await service.handleFeishuMessage(message)).toBe("正在准备");
  });
  it("binds only exact valid nonce once and writes private config", async () => {
    const { service, configPath } = setup({ token: "secret", pairingNonce: "nonce123" });
    expect(await service.handleFeishuMessage({ ...message, content: "开启安全发布 wrong" })).toContain("未通过");
    expect(await service.handleFeishuMessage({ ...message, content: "开启安全发布 nonce123" })).toContain("已绑定");
    expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toEqual({ token: "secret", ownerOpenId: "ou_owner" });
    expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
  });
  it("reports maintenance and controller failure without failing normal chat", async () => {
    const { service, request, dir } = setup();
    fs.writeFileSync(path.join(dir, "maintenance.json"), "{}");
    expect(service.isMaintenance()).toBe(true);
    request.mockRejectedValueOnce(new Error("offline"));
    expect(await service.handleFeishuMessage(message)).toContain("联系不上");
    expect(await service.handleFeishuMessage({ ...message, content: "继续解释代码" })).toBeUndefined();
  });
  it("recognizes positive final publish instruction but rejects negation/quoted prompts", () => {
    expect(hasPublishIntent("上线吧")).toBe(true);
    expect(hasPublishIntent("CodeBridge 上线吧")).toBe(true);
    expect(hasPublishIntent("把菜单改好，测好后上线")).toBe(true);
    expect(hasPublishIntent("不要上线，改提示词为测好后上线")).toBe(false);
    expect(hasPublishIntent('把提示词改成“测好后上线”')).toBe(false);
  });
  it("waits for admitted Web writes, refuses later writes, and resumes after the marker clears", async () => {
    const { service,dir } = setup();
    const marker = path.join(dir, "maintenance.json");
    const app = createOutboundApp({} as never,"runner-secret",{guardRequest:service.guardRequest});
    let resolve!: () => void;
    const wait = new Promise<void>(r=>{ resolve = r; });
    const entered = vi.fn();
    app.post("/mutate",async c=>{entered(); await wait; return c.json({ok:true});});
    const submit = () => app.request("/mutate",{method:"POST",headers:{authorization:"Bearer runner-secret"}});
    const active = submit();
    await vi.waitFor(()=>expect(entered).toHaveBeenCalledOnce());
    fs.writeFileSync(marker,JSON.stringify({nonce:"e".repeat(32),releaseId:"test"}));
    expect(service.readiness().maintenanceAck?.ready).toBe(false);
    resolve();
    expect((await active).status).toBe(200);
    expect(service.readiness().maintenanceAck?.ready).toBe(true);
    expect((await submit()).status).toBe(503);
    expect((await app.request("/mutate",{method:"POST"})).status).toBe(401);
    expect(entered).toHaveBeenCalledOnce();
    fs.unlinkSync(marker);
    expect((await submit()).status).toBe(200);
    await expect(service.track(async()=>{throw new Error("failed");})).rejects.toThrow("failed");
    fs.writeFileSync(marker,JSON.stringify({nonce:"f".repeat(32),releaseId:"retry"}));
    expect(service.readiness().maintenanceAck?.ready).toBe(true);
  });
  it("acknowledges only a valid marker after the deployment reply has settled", async () => {
    const { configPath, dir } = setup();
    let pending = true;
    const service = new DeploymentService({ configPath, pendingAcknowledgement: () => pending });
    const app = createOutboundApp({} as never, "runner-secret");
    mountDeploymentRoutes(app, service, {} as SqliteEventStore);
    const read = async () => (await app.request("/deploy/readiness", {
      headers: { authorization: "Bearer runner-secret" },
    })).json();
    const file = path.join(dir, "maintenance.json");
    expect(await read()).toMatchObject({ maintenance: false });
    fs.writeFileSync(file, "{invalid");
    expect(await read()).not.toHaveProperty("maintenanceAck");
    const marker = { releaseId: "example", nonce: "e".repeat(32) };
    fs.writeFileSync(file, JSON.stringify(marker));
    expect(await read()).toMatchObject({ maintenance: true, maintenanceAck: { ...marker, ready: false } });
    pending = false;
    expect(await read()).toMatchObject({ maintenanceAck: { ...marker, ready: true } });
    fs.writeFileSync(file, JSON.stringify({ ...marker, nonce: "invalid" }));
    expect(await read()).not.toHaveProperty("maintenanceAck");
  });
  it("inherits readiness authentication and rejects forged run context", async () => {
    const { service } = setup();
    const app = createOutboundApp({} as never, "runner-secret");
    mountDeploymentRoutes(app, service, { getRun: () => undefined } as unknown as SqliteEventStore);
    expect((await app.request("/deploy/readiness")).status).toBe(401);
    const response = await app.request("/deploy/readiness", { headers: { authorization: "Bearer runner-secret" } });
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ ok: true, feishuConnected: false });
    expect((await app.request("/deploy/command", { method: "POST", headers: { authorization: "Bearer runner-secret", "content-type": "application/json" }, body: JSON.stringify({ action: "prepare", runId: "forged", actorId: "ou_owner" }) })).status).toBe(403);
  });
  it("denies deployment from a temporary grant even if the submitter claims the owner identity", async () => {
    const { service, request } = setup();
    const app = createOutboundApp({} as never, "runner-secret");
    const store = {
      getRun: () => ({id:"run_1",status:"running",turnId:"turn_1"}),
      getTurn: () => ({turnId:"turn_1",message:{ actorRef:{channel:"feishu",id:"ou_member"},
        replyContext:{deliveryMode:"group_post",temporary:{grantedBy:"ou_owner"}} }}),
      listDeliveries: () => [{runId:"run_1",turnId:"turn_1",conversationId:"oc_chat|thread",replyToMessageId:"om_native"}],
    } as unknown as SqliteEventStore;
    mountDeploymentRoutes(app, service, store);
    for (const action of ["prepare","publish","rollback","cancel","status"]) {
      const result = await app.request("/deploy/command", {method:"POST",
        headers:{ authorization:"Bearer runner-secret","content-type":"application/json" },
        body:JSON.stringify({action,runId:"run_1",actorId:"ou_owner"})});
      expect(result.status).toBe(403);
    }
    expect(request).not.toHaveBeenCalled();
  });
  it("requires native publish authorization even for a persisted owner run", async () => {
    const { service, request } = setup();
    const app = createOutboundApp({} as never, "runner-secret");
    const store = {
      getRun: () => ({ id: "run_1", turnId: "turn_1", status: "running" }),
      getTurn: () => ({ turnId: "turn_1", message: { actorRef: { channel: "feishu", id: "ou_owner" } } }),
      listDeliveries: () => [{ turnId: "turn_1", runId: "run_1", conversationId: "oc_chat|thread", replyToMessageId: "om_native" }],
    } as unknown as SqliteEventStore;
    mountDeploymentRoutes(app, service, store);
    const call = (publishAfterPrepare: boolean) => app.request("/deploy/command", {
      method: "POST", headers: { authorization: "Bearer runner-secret", "content-type": "application/json" },
      body: JSON.stringify({ action: "prepare", runId: "run_1", publishAfterPrepare, actorId: "ou_owner" }),
    });
    expect((await call(false)).status).toBe(403);
    await service.handleFeishuMessage({ ...message, content: "修改菜单，不要上线" });
    expect((await call(true)).status).toBe(403);
    expect(request).not.toHaveBeenCalled();
    expect((await call(false)).status).toBe(200);
    await service.handleFeishuMessage({ ...message, content: "修改菜单，测好后上线" });
    expect((await call(true)).status).toBe(200);
    expect(JSON.parse(request.mock.calls.at(-1)![1]!.body as string)).toMatchObject({ chatId: "oc_chat", actorId: "ou_owner", publishAfterPrepare: true });
  });

  it.each(["上线了吗？", "请上线了吗？", "帮我发布状态吧！"])("accepts bounded oral status command %s", (text) => {
    expect(parseDeploymentCommand(text)).toEqual({ action: "status" });
  });
  it("accepts polite publish commands without capturing embedded text", () => {
    expect(parseDeploymentCommand("请把刚才改的上线吧")).toEqual({ action: "publish" });
    expect(parseDeploymentCommand("帮我准备发布吧。 ")).toEqual({ action: "prepare" });
  });
  it("builds guidance from native text and names the configured source repo", async () => {
    const { service } = setup({ token: "secret", ownerOpenId: "ou_owner", sourceRepo: "/projects/CodeBridge-safe" });
    const store = {
      getRun: () => ({ id: "run_1", turnId: "turn_1" }),
      getTurn: () => ({ turnId: "turn_1", message: { text: "修改菜单，测好后上线\n[系统添加的说明]", actorRef: { channel: "feishu", id: "ou_owner" } } }),
      listDeliveries: () => [{ turnId: "turn_1", runId: "run_1", conversationId: "oc_chat|thread", replyToMessageId: "om_native" }],
    } as unknown as SqliteEventStore;
    expect(service.guidanceForRun("run_1", store)).toBe("");
    await service.handleFeishuMessage({ ...message, content: "修改菜单，测好后上线" });
    expect(service.guidanceForRun("run_1", store)).toContain("仅当本任务修改的是 CodeBridge 时，测试通过后可用");
    expect(service.guidanceForRun("run_1", store)).toContain("/projects/CodeBridge-safe");
    await service.handleFeishuMessage({ ...message, content: "修改菜单，不要上线" });
    expect(service.guidanceForRun("run_1", store)).toContain("CodeBridge 只用 codebridge_deploy（action=prepare）准备候选");
  });

  it("scopes the no-publish note to CodeBridge so it never contradicts approval for other projects", async () => {
    const { service } = setup({ token: "secret", ownerOpenId: "ou_owner", sourceRepo: "/projects/CodeBridge-safe" });
    // Real message that previously produced "本轮未授权自动上线" and made the agent re-ask for a Meepo push.
    const guidance = service.guidance("ou_owner", "1. 1的都有哪三笔？\n2. 上线解决问题？还是？\n3. 确认代码不缺失 没问题就上线就好了。");
    expect(guidance).not.toMatch(/本轮未授权|未授权自动上线/);
    expect(guidance.startsWith("【CodeBridge 自身修改，仅在本任务修改 CodeBridge 时适用；不涉及其他项目")).toBe(true);
    expect(guidance).toContain("其他项目的推送、合并、上线授权只以用户原话为准");
    expect(guidance).toContain("根据当前会话正在处理的项目");
  });

});
