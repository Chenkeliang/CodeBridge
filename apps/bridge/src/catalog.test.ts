import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultConfig, enforceOutputGate, CapabilityPackageSchema, AccessConfigSchema } from "@codebridge/core";
import { CapabilityRegistry, PolicyEngine } from "@codebridge/policy";
import { FeishuBridge, probeGroupAccess, type FeishuMessage } from "@codebridge/channel-feishu";
import { GroupDirectory } from "./group-grants.js";
import { computePackageDigest } from "./catalog.js";
import { GroupPolicyRuntime, groupReviewDigest } from "./group-policy-runtime.js";
import { Command } from "commander";
import { registerCapCommand, migrationPlan, catalogCheck } from "./cap-command.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const cleanup of cleanups.splice(0)) cleanup();
});
const chat = "oc_example_group",
  owner = "ou_example_owner",
  a = "ou_example_a",
  b = "ou_example_b",
  c = "ou_example_c",
  topic = "om_topic";
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "catalog-")));
  const config = defaultConfig();
  config.feishu.appId = "cli_example";
  const dir = new GroupDirectory(root, config.feishu.appId);
  const reg = new CapabilityRegistry();
  cleanups.push(() => {
    reg.close();
    dir.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const publish = (id = "repair", write = true, extra = {}) => {
    const folder = path.join(root, id);
    fs.mkdirSync(folder, { mode: 0o700 });
    const m = {
      id,
      version: "v1",
      displayName: write ? "示例查询修复" : "示例查询",
      summary: "示例说明",
      visibility: "group",
      risk: write ? "production_write" : "read_only",
      sideEffects: write,
      requirePrivatePreview: write,
      allowedConfirmations: write ? ["requester", "designated_approver", "owner"] : ["none"],
      defaultConfirmation: write ? "requester" : "none",
      supportedPhases: write ? ["inspect", "preview", "execute", "verify"] : ["inspect"],
      inputSchema: { type: "object", additionalProperties: false },
      outputGate: { maxPublicSummaryChars: 100, forbiddenPublicPatterns: [{ pattern: "internal", flags: "i" }] },
      adapter: { kind: "http", url: "https://example.invalid/api", authSecretRef: "env:CODEBRIDGE_GROUP_EXAMPLE" },
      ...extra,
    };
    fs.writeFileSync(path.join(folder, "capability.yaml"), JSON.stringify(m), { mode: 0o600 });
    fs.writeFileSync(path.join(folder, "SKILL.md"), "示例核查", { mode: 0o600 });
    const item = computePackageDigest(folder);
    dir.catalog.publish(folder, item.digest);
    return item;
  };
  reg.bindGroupCapabilities((id, catalog) => {
    const tool = catalog ? dir.catalog.get(id)?.tool : undefined;
    if (!tool || !("url" in tool.endpoint)) return;
    return {
      ...tool,
      id,
      adapter: "group-http",
      source: { kind: "http", ref: tool.endpoint.url, revision: tool.revision },
    };
  });
  let seq = 0;
  const messages = new Map<string, FeishuMessage>();
  function message(content: string, senderId = owner, targets: string[] = [], chatId = chat) {
    const mentions = targets.map((id, i) => ({ key: "@_user_" + (i + 1), id }));
    const value = JSON.stringify({ text: [content, ...mentions.map((m) => m.key)].join(" ") });
    const m: FeishuMessage = {
      chatId,
      senderId,
      messageId: "om_" + ++seq,
      chatType: "group",
      senderKind: "user",
      mentionedBot: true,
      mentions: targets.map((openId) => ({ openId })),
      content,
      rawContentType: "text",
      raw: {
        message: { content: value, mentions: mentions.map(({ key, id }) => ({ key, id: { open_id: id } })) },
      },
    };
    messages.set(m.messageId, {
      ...m,
      raw: { create_time: "4000", msg_type: "text", mentions, body: { content: value } },
    });
    return m;
  }
  const people = [a, b, c, owner];
  const infer = vi.fn<(prompt: string) => Promise<string>>();
  const sendPrivateCard = vi.fn(async (actor: string, _text: string, _value: unknown) => ({
    messageId: "om_private_" + actor,
    displayedThrough: 1500,
  }));
  const finishCards = vi.fn(async () => {});
  const options: ConstructorParameters<typeof GroupPolicyRuntime>[0] = {
    directory: dir,
    config: () => config,
    owner: (id) => id === owner,
    ownerId: () => owner,
    dataDir: root,
    policy: new PolicyEngine(reg),
    members: async () => people.map((id, i) => ({ id, name: "示例成员" + i })),
    read: async (id) => messages.get(id),
    save: () => {
      throw Error("legacy");
    },
    infer,
    sendPrivateCard,
    finishCards,
  };
  const rt = new GroupPolicyRuntime(options);
  const phases: string[] = [];
  vi.stubEnv("CODEBRIDGE_GROUP_EXAMPLE", "fixture");
  vi.stubGlobal("fetch", async (_url: string, opts: RequestInit) => {
    const { envelope: e } = JSON.parse(String(opts.body));
    phases.push(e.phase);
    return Response.json({
      ok: true,
      status: "ready",
      requestId: e.requestId,
      phase: e.phase,
      publicSummary: "公开结果",
      summary: "ignored",
      auditDetail: { note: "audit-only" },
      privatePreview: "private-only",
      checks: [{ passed: true }],
      targetRef: "example",
      expiresInSec: 200,
      freezeHash: "frozen",
      verified: true,
      idempotencyKey: e.idempotencyKey,
      receiptId: "receipt",
      affectedCount: 1,
    });
  });
  async function proposal(text = "这个群开通示例查询修复，其他人只能查询", targets = [a, b, a], chatId = chat) {
    const m = message(text, owner, targets, chatId);
    const reply = await rt.answer(m, topic);
    const buttons = rt.buttons(m, reply);
    expect(buttons, reply).toBeDefined();
    rt.record(m, 1000, reply, "om_card");
    return { actor: owner, messageId: "om_card", chatId, value: { ...buttons!, decision: "confirm" } };
  }
  async function preview() {
    for (const phase of ["inspect", "preview"])
      infer.mockResolvedValueOnce(JSON.stringify({ phase, id: "repair", input: {} }));
    const m = message("请修复示例", a);
    const reply = await rt.answer(m, topic);
    expect(reply).toContain("公开结果");
    expect(reply).not.toMatch(/private-only|audit-only|ignored/);
    expect(rt.buttons(m, reply)).toBeUndefined();
    rt.record(m, 2000, reply, "om_ack");
    const [actor, text, buttons] = sendPrivateCard.mock.calls[0]!;
    expect(text).toContain("private-only");
    expect(text).not.toContain("audit-only");
    expect(JSON.stringify(infer.mock.calls)).not.toMatch(/private-only|audit-only|execute|verify/);
    return {
      actor,
      messageId: "om_private_" + actor,
      chatId: "oc_private",
      value: { ...(buttons as object), decision: "confirm" },
    };
  }
  return {
    root,
    options,
    config,
    dir,
    publish,
    message,
    messages,
    rt,
    phases,
    people,
    sendPrivateCard,
    finishCards,
    infer,
    proposal,
    preview,
  };
}
it("pins files and blocks undeclared changes, unsafe modes and unreviewed upgrades", () => {
  const f = fixture(),
    x = f.publish();
  expect(fs.statSync(path.join(f.root, "catalog.sqlite")).mode & 0o777).toBe(0o600);
  expect(f.dir.catalog.get("repair")?.digest).toBe(x.digest);
  for (const s of ["INTERNAL", "SELECT 1", "<at id='example'>", "a".repeat(101)])
    expect(enforceOutputGate(x.manifest, s).blocked).toBe(true);
  expect(
    CapabilityPackageSchema.safeParse({ ...x.manifest, supportedPhases: ["preview", "execute"] }).success,
  ).toBe(false);
  const grant = f.dir.grants.save(f.dir.plan(chat, "全群开通示例查询修复", [], f.config), owner);
  fs.appendFileSync(path.join(x.dir, "SKILL.md"), "变更");
  expect(catalogCheck(f.root).status).toBe("FAIL");
  expect(() => f.dir.catalog.publish(x.dir, x.digest)).toThrow();
  f.dir.catalog.publish(x.dir, computePackageDigest(x.dir).digest);
  expect(f.dir.effective(grant, a).size).toBe(0);
  fs.chmodSync(path.join(x.dir, "SKILL.md"), 0o644);
  expect(() => computePackageDigest(x.dir)).toThrow();
});
it("keeps private listings private, refuses invalid batches and ambiguous scopes", async () => {
  const f = fixture();
  f.publish();
  f.publish("other", false, { visibility: "owner_private", displayName: "个人目录" });
  const q = f.message("有哪些能力可以授权");
  expect(await f.rt.answer(q, topic)).not.toContain("个人目录");
  expect(await f.rt.answer({ ...q, chatType: "p2p" }, topic)).toContain("个人目录");
  for (const m of [
    f.message("本群开通示例查询修复", owner, [a, "ou_missing"]),
    f.message("本群给 @示例 开通示例查询修复，只查不能修"),
  ])
    expect(await f.rt.answer(m, topic)).toMatch(/未授权|未变更/);
  expect(f.dir.grants.read(chat)).toBeUndefined();
});
it("opens a new group by owner card, then binds private approval to actor, message and one use", async () => {
  const f = fixture();
  f.publish();
  f.publish("lookup", false);
  const event = await f.proposal();
  expect(await f.rt.handleCardAction({ ...event, actor: a })).toBeUndefined();
  expect((await f.rt.handleCardAction(event))?.text).toContain("已更新");
  const g = f.dir.grants.read(chat)!;
  expect(g.grantVersion).toBe(1);
  expect([...f.dir.effective(g, a).keys()]).toEqual(["repair"]);
  expect(f.dir.effective(g, c).get("repair")?.readOnly).toBe(true);
  expect(() => f.dir.grants.save({ ...g, grantVersion: 0 }, owner)).toThrow();
  const click = await f.preview();
  for (const bad of [{ actor: b }, { messageId: "om_wrong" }, { value: { ...click.value, token: "wrong" } }])
    expect(await f.rt.handleCardAction({ ...click, ...bad })).toBeUndefined();
  const results = await Promise.all([f.rt.handleCardAction(click), f.rt.handleCardAction(click)]);
  expect(results.filter((r) => r?.text.includes("回查通过"))).toHaveLength(1);
  expect(f.phases).toEqual(["inspect", "preview", "execute", "verify"]);
  expect(JSON.stringify(f.dir.catalog.history(chat))).toContain("audit-only");
  expect(JSON.stringify(f.dir.catalog.history(chat))).not.toContain("private-only");
});
it.each(["disable", "revoke", "depart", "cancel", "fallback", "other group"])(
  "rechecks %s after preview",
  async (variant) => {
    const f = fixture();
    f.publish();
    await f.rt.handleCardAction(await f.proposal());
    const event = await f.preview();
    if (variant === "disable") f.dir.catalog.disable("repair");
    if (variant === "revoke") f.dir.grants.revoke(chat, a);
    if (variant === "depart") f.rt.departed(chat, [a]);
    if (variant === "cancel") event.value.decision = "cancel";
    if (variant === "other group") {
      await f.rt.handleCardAction(await f.proposal("全群开通示例查询修复", [], "oc_other"));
      f.dir.grants.revoke("oc_other");
    }
    if (variant === "fallback") {
      const command = f.sendPrivateCard.mock.calls[0]![1].split("\n").at(-1)!;
      expect(await f.rt.answer(f.message(command, a), topic)).toContain("回查通过");
      expect(f.finishCards).toHaveBeenLastCalledWith([event.messageId], expect.stringContaining("回查通过"));
    }
    f.rt.reconcilePending();
    await f.rt.handleCardAction(event);
    expect(f.phases.includes("execute")).toBe(["fallback", "other group"].includes(variant));
  },
);
it("migrates reviewed legacy grants paused and enables a separate read-only flow", async () => {
  const f = fixture(),
    x = f.publish("lookup", false);
  const folder = path.join(f.root, "group-skills", "example");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(
    path.join(folder, "SKILL.md"),
    "---\nid: example\nmode: collaboration\ncapabilities: [lookup]\n---\n示例",
  );
  f.config.access = AccessConfigSchema.parse({
    groupCapabilities: { lookup: x.tool },
    groupPolicies: [
      {
        platform: "feishu",
        chatId: chat,
        environment: "local",
        skills: ["example"],
        allow: { default: [{ id: "lookup", revision: "v1" }] },
      },
    ],
  });
  const p = f.config.access.groupPolicies![0]!;
  p.reviewedDigest = groupReviewDigest(f.config, f.root, p);
  const g = migrationPlan(f.config, f.root, f.dir, chat);
  expect(g.writeEnabled).toBe(false);
  f.dir.grants.save(g, owner);
  await f.rt.handleCardAction(await f.proposal("全群开通示例查询", [], "oc_second"));
  f.infer
    .mockResolvedValueOnce(JSON.stringify({ id: "lookup", input: {}, phase: "inspect" }))
    .mockResolvedValueOnce('{"answer":"ok"}');
  expect(await f.rt.answer(f.message("查询", c, [], "oc_second"), topic)).toBe("公开结果");
  expect(f.phases).toEqual(["inspect"]);
  expect(f.dir.catalog.history("oc_second").some((r) => r.action === "inspect")).toBe(true);
});
it("keeps offline checks honest", async () => {
  const f = fixture();
  f.config.feishu.appSecret = "";
  expect((await probeGroupAccess(f.config)).map((x) => x.status)).toEqual([
    "FAIL",
    "UNKNOWN",
    "UNKNOWN",
    "UNKNOWN",
    "UNKNOWN",
  ]);
});

it("routes a native group grant card and binds a private card to its delivery receipt", async () => {
  const f = fixture();
  f.publish();
  const reply = vi.fn(async (_req: { data: { msg_type: string; content: string } }) => ({
    code: 0,
    data: { message_id: "om_native_card", create_time: "1000" },
  }));
  const create = vi.fn(async (_req: unknown) => ({
    code: 0,
    data: { message_id: "om_private", create_time: "3000" },
  }));
  const patch = vi.fn(async (_req: unknown) => ({ code: 0 }));
  const submit = vi.fn();
  const bridge = new FeishuBridge({
    config: f.config,
    dataDir: f.root,
    isHostOwner: (id) => id === owner,
    groupCommand: (m) => f.rt.handles(m),
    proposalButtons: (m, text) => f.rt.buttons(m, text),
    collaborate: (m, t) => f.rt.answer(m, t ?? m.messageId),
    onCollaborationReply: (m, s, text) => f.rt.record(m, s.displayedThrough, text, s.messageId),
    sessionIngress: { submit, listDeliveries: async () => [] } as never,
  });
  const internal = bridge as unknown as {
    channel: unknown;
    dispatchInboundMessage(m: FeishuMessage): Promise<void>;
  };
  internal.channel = { rawClient: { request: patch, im: { v1: { message: { reply, create } } } } };
  const m = f.message("全群开通示例查询修复");
  m.raw = { ...(m.raw as object), sender: { sender_type: "user", sender_id: { open_id: owner } } };
  await internal.dispatchInboundMessage({ ...m, threadId: topic, rootId: topic });
  const data = reply.mock.calls[0]![0].data;
  expect(data.msg_type).toBe("interactive");
  const value = JSON.parse(data.content).elements[1].actions[0].value;
  expect(Object.keys(value).sort()).toEqual(["decision", "kind", "proposalId", "token"]);
  const result = await f.rt.handleCardAction({ actor: owner, chatId: chat, messageId: "om_native_card", value });
  expect(result?.text).toContain("已更新");
  expect(submit).not.toHaveBeenCalled();
  expect((await bridge.sendProposalCard(a, "private-only", value)).messageId).toBe("om_private");
  await bridge.updateProposalCards(["om_private"], "已处理");
  expect(patch).toHaveBeenCalledOnce();
  expect(JSON.stringify(patch.mock.calls)).not.toMatch(/private-only|button/);
});
it("pins executable bytes and all declared assets", () => {
  const f = fixture(),
    binary = path.join(f.root, "fixture");
  fs.writeFileSync(binary, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const item = f.publish("tool", false, { adapter: { kind: "cli", command: binary } });
  fs.appendFileSync(binary, "# changed");
  expect(f.dir.catalog.get("tool")).toBeUndefined();
  const manifest = path.join(item.dir, "capability.yaml");
  fs.mkdirSync(path.join(item.dir, "assets"), { mode: 0o700 });
  const file = path.join(item.dir, "assets", "sample.txt");
  fs.writeFileSync(file, "one", { mode: 0o600 });
  expect(() => computePackageDigest(item.dir)).toThrow();
  fs.writeFileSync(
    manifest,
    JSON.stringify({ ...item.manifest, adapter: { ...item.manifest.adapter, assets: ["assets/sample.txt"] } }),
  );
  f.dir.catalog.publish(item.dir, computePackageDigest(item.dir).digest);
  fs.writeFileSync(file, "two");
  expect(f.dir.catalog.list()[0]?.status).toBe("stale");
});

it("reports callback evidence for this app only and never claims remote settings are known", async () => {
  const f = fixture();
  f.publish();
  for (const action of ["card.action.trigger", "im.chat.member.user.deleted_v1", "privateDelivery"])
    f.dir.catalog.audit(action, chat, { appId: f.config.feishu.appId });
  const report = catalogCheck(f.root, f.config.feishu.appId);
  expect(report.requiresPrivate).toBe(true);
  expect(catalogCheck(f.root, "cli_other").events).toEqual([]);
  const checks = await probeGroupAccess(f.config, { events: report.events, requiresPrivate: true });
  expect(checks.slice(-2).map((x) => x.status)).toEqual(["WARN", "WARN"]);
});

it("supports designated approval and rejects a source outside the configured allowlist", async () => {
  const f = fixture();
  f.publish();
  const grant = f.dir.plan(chat, "全群开通示例查询修复，由指定审批人审批", [a, b], f.config);
  expect(grant.defaultCapabilities[0]).toMatchObject({ confirm: "designated_approver", approvers: [a, b] });
  const restricted = f.dir.plan(chat, "本群开通示例查询修复，只查不能修", [c], f.config);
  expect(restricted.writeEnabled).toBe(false);
  expect(restricted.userAllows[c]?.[0]?.readOnly).toBe(true);
  const event = await f.proposal();
  f.config.access = { ...f.config.access, allowedChats: ["oc_other"] };
  expect(await f.rt.handleCardAction(event)).toBeUndefined();
  expect(f.dir.grants.read(chat)).toBeUndefined();
});

it.each(["unchanged", "text", "recipient", "deleted", "missing", "identity", "type"] as const)(
  "rechecks native source and mention bindings on card confirmation: %s",
  async (variant) => {
    const f = fixture();
    f.publish("ping", false);
    const msg = f.message("本群开通示例查询", owner, [a]);
    const original = f.messages.get(msg.messageId)!;
    const raw = original.raw as {
      updated?: boolean;
      deleted?: boolean;
      body: { content: string };
      mentions: { id: string }[];
      msg_type: string;
    };
    raw.updated = true;
    const reply = await f.rt.answer(msg, topic);
    const buttons = f.rt.buttons(msg, reply);
    expect(buttons, reply).toBeDefined();
    f.rt.record(msg, 1000, reply, "om_card");
    const event = {
      actor: owner,
      chatId: chat,
      messageId: "om_card",
      value: { ...buttons!, decision: "confirm" },
    };
    if (variant === "text") raw.body.content = JSON.stringify({ text: "不同的文字 @_user_1" });
    if (variant === "recipient") raw.mentions[0]!.id = b;
    if (variant === "deleted") raw.deleted = true;
    if (variant === "missing") f.messages.delete(msg.messageId);
    if (variant === "identity") original.senderId = c;
    if (variant === "type") raw.msg_type = "post";
    const result = await f.rt.handleCardAction(event);
    expect(!!f.dir.grants.read(chat)).toBe(variant === "unchanged");
    if (variant === "unchanged") expect(result?.text).toContain("已更新");
    if (["text", "recipient", "deleted"].includes(variant)) expect(result?.text).toContain("失效");
  },
);
it("distinguishes malformed, changed, missing and non-text authorization sources", async () => {
  const f = fixture();
  f.publish("ping", false);
  const msg = f.message("本群开通示例查询", owner, [a]);
  const original = f.messages.get(msg.messageId)!;
  const raw = original.raw as { body: { content: string }; mentions: { id: string }[] };
  expect(await f.rt.answer({ ...msg, rawContentType: "post" }, topic)).toContain("纯文字");
  raw.mentions[0]!.id = b;
  expect(await f.rt.answer(msg, topic)).toContain("变更");
  raw.body.content = "not json";
  expect(await f.rt.answer(msg, topic)).toContain("无法核实");
  f.messages.delete(msg.messageId);
  expect(await f.rt.answer(msg, topic)).toContain("无法核实");
  expect(f.rt.proposals.read()).toEqual({});
});

it("atomically rolls back a decision and grant if persisting the result fails", async () => {
  const f = fixture();
  f.publish();
  const event = await f.proposal();
  const spy = vi.spyOn(f.rt.proposals, "update").mockImplementationOnce(() => {
    throw Error("disk failure");
  });
  await expect(f.rt.handleCardAction(event)).rejects.toThrow("disk failure");
  spy.mockRestore();
  expect(f.dir.grants.hasDecision(chat, event.value.proposalId)).toBe(false);
  expect(f.dir.grants.read(chat)).toBeUndefined();
  await f.rt.handleCardAction(event);
  expect(f.dir.grants.read(chat)?.grantVersion).toBe(1);
});
it("recovers undelivered public outcomes without replaying approvals or business writes", async () => {
  const f = fixture();
  f.publish();
  await f.rt.handleCardAction(await f.proposal());
  const event = await f.preview();
  const deliver = vi.fn(async () => {
    throw Error("disconnected");
  });
  const options = { ...f.options, deliver };
  await new GroupPolicyRuntime(options).handleCardAction(event);
  expect(deliver).toHaveBeenCalledOnce();
  const id = event.value as unknown as { proposalId: string };
  const stored = f.rt.proposals.read()[id.proposalId]!;
  expect(stored.state).toBe("verified");
  expect(JSON.stringify(stored.feedback)).not.toMatch(/private-only|audit-only|tokenHash/);
  const second = new GroupDirectory(f.root, f.config.feishu.appId);
  cleanups.unshift(() => second.close());
  const send = vi.fn(async () => {});
  const runtime = new GroupPolicyRuntime({ ...options, directory: second, deliver: send });
  runtime.proposals.update((rows) => {
    rows[id.proposalId]!.feedback!.next = 0;
    return rows;
  });
  await Promise.all([runtime.deliverPending(), runtime.deliverPending()]);
  expect(send).toHaveBeenCalledOnce();
  await new GroupPolicyRuntime({ ...options, deliver: send }).deliverPending();
  expect(send).toHaveBeenCalledOnce();
  expect(f.phases).toEqual(["inspect", "preview", "execute", "verify"]);
});
it("imports old proposals once, reports interrupted writes and never dispatches them again", async () => {
  const f = fixture();
  const root = path.join(f.root, "legacy");
  const directory = new GroupDirectory(root, f.config.feishu.appId);
  cleanups.unshift(() => directory.close());
  const file = path.join(root, "group-proposals.json");
  const proposal = { state: "executing", chat, actor: a, source: "om_example", binding: { id: "repair" } };
  fs.writeFileSync(
    file,
    JSON.stringify({
      a: proposal,
      b: { ...proposal, state: "pending" },
      c: { ...proposal, state: "verify_pending" },
    }),
  );
  directory.grants.claim(chat, "b", a, "confirm");
  const deliver = vi.fn(async () => {});
  const options = { ...f.options, dataDir: root, directory, deliver };
  const r = new GroupPolicyRuntime(options);
  expect(r.proposals.read().a?.state).toBe("unknown");
  expect(r.proposals.read().b?.state).toBe("unknown");
  await r.deliverPending();
  expect(deliver).toHaveBeenCalledTimes(3);
  await new GroupPolicyRuntime(options).deliverPending();
  expect(deliver).toHaveBeenCalledTimes(3);
  expect(f.phases).toEqual([]);
});

it("checks a competing business key inside the transaction using a fresh SQLite snapshot", async () => {
  const f = fixture();
  f.publish();
  await f.rt.handleCardAction(await f.proposal());
  const event = await f.preview();
  const id = (event.value as unknown as { proposalId: string }).proposalId;
  const second = new GroupDirectory(f.root, f.config.feishu.appId);
  cleanups.unshift(() => second.close());
  const other = second.grants.proposals<ReturnType<typeof f.rt.proposals.read>[string]>(() => ({}));
  const tx = f.dir.grants.transaction.bind(f.dir.grants);
  // Another connection commits the same business key after preflight, just before BEGIN.
  vi.spyOn(f.dir.grants, "transaction").mockImplementationOnce((fn) => {
    other.update((rows) => ({ ...rows, other: { ...rows[id]!, source: "om_other", state: "executing" } }));
    return tx(fn);
  });
  const result = await f.rt.handleCardAction(event);
  expect(result?.text).toContain("同一业务操作");
  expect(f.phases).toEqual(["inspect", "preview"]);
  expect(f.dir.grants.hasDecision(chat, id)).toBe(false);
  expect(f.rt.proposals.read()[id]!.state).toBe("failed");
});

it("previews local switches, pins changes and explains permissions without contacting Feishu", async () => {
  const f = fixture();
  f.publish();
  fs.writeFileSync(path.join(f.root, "config.yaml"), JSON.stringify(f.config));
  await f.rt.handleCardAction(await f.proposal());
  const click = await f.preview();
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  async function call(...args: string[]) {
    log.mockClear();
    const cli = new Command().exitOverride();
    registerCapCommand(cli);
    await cli.parseAsync(["cap", ...args, "--chat", chat, "--data-dir", f.root], { from: "user" });
    return JSON.parse(log.mock.calls.at(-1)![0]);
  }
  const explain = (user: string) => call("explain", "--user", user, "--capability", "repair");
  const off = ["disable-write", "--environment", "local"];
  const on = ["enable-write", "--environment", "local"];
  try {
    expect((await call("grants"))[0].grantVersion).toBe(1);
    expect((await explain(a)).effective).toBe("controlled_write");
    expect((await explain(c)).effective).toBe("read_only");
    const preview = await call(...off, "--dry-run");
    expect(f.dir.grants.read(chat)?.writeEnabled).toBe(true);
    await expect(call(...off, "--approve", "wrong")).rejects.toThrow("digest");
    expect((await call(...off, "--approve", preview.digest)).grantVersion).toBe(2);
    expect((await explain(a)).reason).toContain("暂停");
    await f.rt.handleCardAction(click);
    expect(f.phases).not.toContain("execute");
    await expect(call("enable-write", "--environment", "other", "--dry-run")).rejects.toThrow("环境");
    const stale = await call(...on, "--dry-run");
    f.dir.grants.revoke(chat, b);
    expect((await explain(b)).reason).toContain("拒绝");
    await expect(call(...on, "--approve", stale.digest)).rejects.toThrow("digest");
    const next = await call(...on, "--dry-run");
    expect((await call(...on, "--approve", next.digest)).writeEnabled).toBe(true);
    expect(f.dir.catalog.history(chat).some((r) => r.action === "enable-write")).toBe(true);
    const mixed = f.dir.grants.read(chat)!;
    mixed.userAllows[a]![0]!.approvedEpoch--;
    f.dir.grants.save(mixed, "local");
    expect(await explain(a)).toMatchObject({ effective: "read_only", reason: "只读授权" });
    f.dir.catalog.disable("repair");
    const disable = await call(...off, "--dry-run");
    await call(...off, "--approve", disable.digest);
    await expect(call(...on, "--dry-run")).rejects.toThrow("停用");
  } finally {
    log.mockRestore();
  }
});

it("routes an explicit owner request through group permissions and never the host", async () => {
  const f = fixture();
  f.publish();
  await f.rt.handleCardAction(await f.proposal("全群开通示例查询修复", []));
  expect(f.rt.groupCommand(f.message("日常排查"))).toBe(false);
  const submit = vi.fn();
  const reply = vi.fn(async (_request: unknown) => ({
    code: 0,
    data: { message_id: "om_example_reply", create_time: "1000" },
  }));
  const bridge = new FeishuBridge({
    config: f.config,
    dataDir: f.root,
    isHostOwner: f.options.owner,
    groupCommand: (m) => f.rt.groupCommand(m),
    collaborate: (m, t) => f.rt.respond(m, t ?? m.messageId),
    onCollaborationReply: (m, s, text) => f.rt.record(m, s.displayedThrough, text, s.messageId),
    sessionIngress: { submit, listDeliveries: async () => [] } as never,
  });
  const entry = bridge as unknown as { channel: unknown; dispatchInboundMessage(m: FeishuMessage): Promise<void> };
  entry.channel = { rawClient: { im: { v1: { message: { reply } } } } };
  const msg = f.message("/group-run 查授权记录并修复示例");
  msg.raw = { ...(msg.raw as object), sender: { sender_type: "user", sender_id: { open_id: owner } } };
  for (const phase of ["inspect", "preview"])
    f.infer.mockResolvedValueOnce(JSON.stringify({ id: "repair", input: {}, phase }));
  await entry.dispatchInboundMessage(msg);
  expect(submit).not.toHaveBeenCalled();
  expect(f.phases).toEqual(["inspect", "preview"]);
  expect(JSON.parse(f.infer.mock.calls[0]![0]).question).toBe("查授权记录并修复示例");
  expect(f.sendPrivateCard.mock.calls[0]![0]).toBe(owner);
  const button = f.sendPrivateCard.mock.calls[0]![2] as object;
  await f.rt.handleCardAction({
    actor: owner,
    messageId: "om_private_" + owner,
    chatId: "oc_private",
    value: { ...button, decision: "confirm" },
  });
  expect(f.phases).toEqual(["inspect", "preview", "execute", "verify"]);
  expect(f.dir.grants.read(chat)?.grantVersion).toBe(1);
});
it("rejects untrusted or ungranted group-run commands and hides preview when writes are paused", async () => {
  const f = fixture();
  f.publish();
  const request = () => f.message("/group-run 示例排查");
  expect(f.rt.groupCommand(request())).toBe(true);
  expect(await f.rt.answer(request(), topic)).toContain("未启用");
  await f.rt.handleCardAction(await f.proposal("本群开通示例查询修复", [a]));
  for (const msg of [
    request(),
    f.message("/group-run"),
    f.message("/group-run /group-confirm abc"),
    f.message("/group-run 示例排查", a),
    { ...request(), chatType: "p2p" as const },
    { ...request(), senderKind: "bot" as const },
    { ...request(), rawContentType: "merge_forward" },
  ]) {
    expect(f.rt.groupCommand(msg)).toBe(true);
    await f.rt.answer(msg, topic);
  }
  expect(f.infer).not.toHaveBeenCalled();
  await f.rt.handleCardAction(await f.proposal("全群开通示例查询修复", []));
  f.rt.restrict(chat, "*");
  f.infer.mockResolvedValueOnce(JSON.stringify({ id: "repair", input: {}, phase: "preview" }));
  expect(await f.rt.answer(request(), topic)).toContain("未授权");
  expect(JSON.parse(f.infer.mock.calls[0]![0]).tools.map((x: { phase: string }) => x.phase)).toEqual(["inspect"]);
  expect(f.phases).toEqual([]);
});
