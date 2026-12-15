import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AccessConfigSchema, defaultConfig, type RunRequest } from "@codebridge/core";
import { FeishuBridge, type FeishuMessage } from "@codebridge/channel-feishu";
import { McpServerRegistry, SdkMcpClientFactory } from "@codebridge/mcp-runtime";
import { CapabilityRegistry, PolicyEngine } from "@codebridge/policy";
import { FeishuCollaboration, feishuRole } from "./feishu-collaboration.js";

const cleanup: Array<() => void> = [];
afterEach(() => { vi.restoreAllMocks(); for (const close of cleanup.splice(0)) close(); });
const owner = "ou_example_owner", admin = "ou_example_admin", member = "ou_example_member";
const chat = "oc_example_group", topic = "omt_example_thread";
function message(content: string, senderId = admin, messageId = "om_example_request"): FeishuMessage {
  return { chatId: chat, senderId, senderKind: "user", chatType: "group", threadId: topic, messageId, content, mentionedBot: true, rawContentType: "text" };
}
function fixture(risk: "production_write" | "read_only" = "production_write") {
  const config = defaultConfig();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-feishu-roles-"));
  const registry = new McpServerRegistry();
  const caps = new CapabilityRegistry();
  cleanup.push(() => { registry.close(); caps.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const server = registry.registerServer({ id: "example", transport: "http", url: "https://example.invalid/mcp", revision: "v1" });
  const candidate = registry.recordTools(server.id, [{ name: "example_release" }])[0]!;
  registry.approveCandidate(candidate.id, { risk });
  caps.register({ id: candidate.suggestedCapabilityId, adapter: candidate.adapterId, risk, environments: ["prod"],
    source: { kind: "mcp", ref: "example/example_release", version: "v1", revision: candidate.revision } });
  config.access = { superAdmin: owner, admins: [admin, "ou_example_another"], allowedUsers: [member],
    feishuGrants: [{ chatId: chat, project: "example", environment: "prod", userId: admin, action: "deploy",
      candidateId: candidate.id, serverRevision: "v1", endpoint: server.url }] };
  const callTool = vi.fn(async (_name: string, args: Record<string, unknown>) => ({ structuredContent: { ok: true, ...args } }));
  vi.spyOn(SdkMcpClientFactory.prototype, "connect").mockResolvedValue({ callTool, listTools: async () => [], health: async () => {} });
  const request = message("/action example prod deploy " + "a".repeat(40));
  let confirmText = "";
  const readSource = vi.fn(async (id: string) => id === request.messageId ? request
    : { ...message(confirmText, admin, id), raw: { create_time: "1010000" } });
  const run = vi.fn(async function* (_r: RunRequest) {
    yield { type: "text_delta" as const, text: "示例答复", phase: "final_answer" as const };
    yield { type: "done" as const, exitCode: 0 };
  });
  const options = { config: () => config, dataDir, registry, policy: new PolicyEngine(caps), isOwner: (id: string) => id === owner,
    readSource, runner: { run }, tasks: (): never => { throw new Error("unexpected task"); } };
  const service = new FeishuCollaboration(options);
  const display = (command: string, preview: string) => {
    confirmText = command;
    service.recordReply(request, { messageId: "om_example_preview", displayedThrough: 1000999 }, preview);
  };
  return { service, config, dataDir, options, request, run, readSource, callTool, registry, caps, candidate, display };
}

it("never promotes a second admin, a lookalike, or an allowed user to host owner", () => {
  const f = fixture();
  expect(feishuRole(f.config, admin, () => true)).toBe("admin");
  expect(feishuRole(f.config, member, () => true)).toBe("member");
  expect(feishuRole(f.config, owner, () => false)).toBe("owner");
  delete f.config.access!.superAdmin;
  expect(feishuRole(f.config, admin, () => false)).toBe("admin");
  expect(feishuRole(f.config, admin, f.options.isOwner)).toBe("admin");
  f.config.access!.admins!.push(owner);
  expect(feishuRole(f.config, owner, f.options.isOwner)).toBe("owner");
  expect(AccessConfigSchema.safeParse({ feishuGrants: [{ ...f.config.access!.feishuGrants![0], userId: undefined }] }).success).toBe(false);
});

it("rejects a write tool even when the policy registry calls it read-only", async () => {
  const f = fixture();
  const grant = f.config.access!.feishuGrants![0]!;
  f.config.access!.feishuGrants = [{ ...grant, action: "query", userId: undefined }];
  f.caps.register({ ...f.caps.get(f.candidate.suggestedCapabilityId)!, risk: "read_only" });
  const read = message("/action example prod query example_order", member);
  f.readSource.mockResolvedValue(read);
  await expect(f.service.answer(read, topic)).rejects.toThrow("capability_denied");
  expect(f.callTool).not.toHaveBeenCalled();
});

it("allows an approved group query without allowing another project, a bot or a write", async () => {
  const f = fixture("read_only");
  const grant = f.config.access!.feishuGrants![0]!;
  f.config.access!.feishuGrants = [{ ...grant, action: "query", userId: undefined }];
  const read = message("/action example prod query example_order", member);
  f.readSource.mockResolvedValue(read);
  await f.service.answer({ ...read, senderKind: "bot" }, topic);
  await f.service.answer({ ...read, content: "/action other prod query example_order" }, topic);
  await f.service.answer({ ...read, content: "/action example prod production_write example_order" }, topic);
  expect(f.callTool).not.toHaveBeenCalled();
  await f.service.answer(read, topic);
  expect(f.callTool).toHaveBeenCalledTimes(1);
});

it("isolates natural language by actor before prompt assembly and rejects cross-user steering and approval", async () => {
  const f = fixture();
  const submit = vi.fn(), prepare = vi.fn();
  const reply = vi.fn(async () => ({ code: 0, data: { message_id: "om_example_reply" } }));
  const bridge = new FeishuBridge({ config: f.config, dataDir: f.dataDir, isHostOwner: f.options.isOwner,
    collaborate: (msg, id) => f.service.answer(msg, id), prepareAlertReply: prepare,
    sessionIngress: { submit, listDeliveries: async () => [] } as never });
  const internal = bridge as unknown as { channel: unknown; handleMessage(msg: FeishuMessage): Promise<void> };
  internal.channel = { rawClient: { im: { v1: { message: { reply } } } } };
  await internal.handleMessage(message("示例私有问题", admin));
  await internal.handleMessage(message("帮我发布", member, "om_example_other"));
  expect(f.run.mock.calls[1]![0]).toMatchObject({ sessionKey: { backendId: "feishu-collaboration", cwd: "" } });
  expect(f.run.mock.calls[1]![0].prompt).not.toContain("示例私有问题");
  for (const cmd of ["/steer 继续", "/approve", "/stop", "/model", "/permission", "/new", "/continue"]) {
    await internal.handleMessage(message(cmd, admin, "om_cmd_" + cmd.split(" ")[0]));
  }
  expect(f.run).toHaveBeenCalledTimes(2);
  expect(submit).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
  expect(f.callTool).not.toHaveBeenCalled();
});

it("binds delegated release confirmation to a person, group, topic, project, environment and immutable commit", async () => {
  const f = fixture();
  const preview = await f.service.answer(f.request, topic);
  const command = preview.match(/\/confirm-action [a-f0-9]{24}/)![0];
  const confirmation = message(command, admin, "om_example_confirm");
  await f.service.answer(confirmation, topic);
  expect(f.callTool).not.toHaveBeenCalled();
  f.display(command, preview);
  for (const m of [{ ...confirmation, senderId: member }, { ...confirmation, chatId: "oc_example_other" }, { ...confirmation, senderKind: "bot" as const }]) {
    await f.service.answer(m, topic);
  }
  await f.service.answer(confirmation, "omt_other");
  expect(f.callTool).not.toHaveBeenCalled();
  await Promise.all([f.service.answer(confirmation, topic), f.service.answer(confirmation, topic)]);
  await new FeishuCollaboration(f.options).answer(confirmation, topic);
  expect(f.callTool).toHaveBeenCalledTimes(1);
  expect(f.callTool).toHaveBeenCalledWith("example_release", expect.objectContaining({ project: "example", environment: "prod", target: "a".repeat(40) }), expect.anything());
});

it("accepts the administrator's native confirmation in a newly opened thread after a group preview", async () => {
  const f = fixture();
  const request = { ...f.request, threadId: undefined };
  const reply = vi.fn(async (_request: { data: { content: string } }) => ({
    code: 0, data: { message_id: "om_example_preview", create_time: "1000000" },
  }));
  const bridge = new FeishuBridge({ config: f.config, dataDir: f.dataDir, isHostOwner: f.options.isOwner,
    collaborate: (msg, id) => f.service.answer(msg, id),
    onCollaborationReply: (msg, sent, reply) => f.service.recordReply(msg, sent, reply),
    sessionIngress: { listDeliveries: async () => [] } as never });
  const internal = bridge as unknown as { channel: unknown; handleMessage(msg: FeishuMessage): Promise<void> };
  internal.channel = { rawClient: { im: { v1: { message: { reply } } } } };
  await internal.handleMessage(request);
  const command = reply.mock.calls[0]![0].data.content.match(/\/confirm-action [a-f0-9]{24}/)![0];
  const confirmation = { ...message(command, admin, "om_example_confirm"), rootId: "om_example_preview", mentionedBot: false };
  f.readSource.mockImplementation(async id => id === request.messageId ? request : { ...confirmation, raw: { create_time: "1000999" } });
  await internal.handleMessage(confirmation);
  expect(f.callTool).not.toHaveBeenCalled();
  const later = { ...confirmation, messageId: "om_example_later" };
  f.readSource.mockImplementation(async id => id === request.messageId ? request : { ...later, raw: { create_time: "1001500" } });
  await internal.handleMessage(later);
  expect(f.callTool).toHaveBeenCalledTimes(1);
});

it.each(["revoked", "edited", "expired", "disabled", "redirected", "deleted-confirmation", "negated", "wrong-preview"] as const)("blocks a %s proposal before any external write", async scenario => {
  const f = fixture();
  const preview = await f.service.answer(f.request, topic);
  const command = preview.match(/\/confirm-action [a-f0-9]{24}/)![0];
  f.display(command, scenario === "wrong-preview" ? "临时错误" : preview);
  if (scenario === "deleted-confirmation" || scenario === "negated") {
    f.readSource.mockImplementation(async id => id === f.request.messageId ? f.request : {
      ...message(scenario === "negated" ? "取消 " + command : command, admin, id),
      raw: { deleted: scenario === "deleted-confirmation", create_time: "1010000" },
    });
  }
  if (scenario === "revoked") f.config.access!.admins = [];
  if (scenario === "edited") f.readSource.mockResolvedValue({ ...f.request, content: "新请求" });
  if (scenario === "expired") vi.spyOn(Date, "now").mockReturnValue(Date.now() + 301_000);
  if (scenario === "redirected") f.registry.registerServer({ id: "example", transport: "http", url: "https://other.invalid/mcp", revision: "v1" });
  if (scenario === "disabled") f.registry.registerServer({ id: "example", transport: "http", url: "https://example.invalid/mcp", revision: "v1", enabled: false });
  await f.service.answer(message(command, admin, "om_example_confirm"), topic);
  expect(f.callTool).not.toHaveBeenCalled();
});

it("delivers long collaboration text only to its original topic, once", async () => {
  const f = fixture();
  const full = "示例结果".repeat(9000);
  const deliverOverflow = vi.fn();
  const reply = vi.fn(async () => ({ code: 0, data: { message_id: "om_example_output" } }));
  const bridge = new FeishuBridge({ config: f.config, dataDir: f.dataDir, collaborate: async () => full });
  const internal = bridge as unknown as {
    channel: unknown; getCardKitWriter: () => unknown; handleMessage(msg: FeishuMessage): Promise<void>;
  };
  internal.channel = { rawClient: { im: { v1: { message: { reply } } } } };
  internal.getCardKitWriter = () => ({ deliverOverflow });
  const input = message("示例问题", member);
  await internal.handleMessage(input);
  await internal.handleMessage(input);
  expect(reply).toHaveBeenCalledTimes(1);
  expect(deliverOverflow).toHaveBeenCalledTimes(1);
  expect(deliverOverflow).toHaveBeenCalledWith(expect.any(String), input.messageId, full, { replyInThread: true });
});
