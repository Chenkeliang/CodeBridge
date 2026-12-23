import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { AccessConfigSchema, defaultConfig, groupBindings, type GroupTool } from "@codebridge/core";
import { CapabilityRegistry, PolicyEngine } from "@codebridge/policy";
import { FeishuBridge, type FeishuMessage } from "@codebridge/channel-feishu";
import { groupReviewDigest, GroupPolicyRuntime, policyIntent } from "./group-policy-runtime.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const f of cleanups.splice(0)) f();
});
const actor = "ou_example_agent",
  lead = "ou_example_lead",
  owner = "ou_example_owner",
  chat = "oc_example",
  topic = "om_example";
function setup(designated = false) {
  const config = defaultConfig();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "group-policy-"));
  const dir = path.join(dataDir, "group-skills", "example");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    "---\nid: example\nmode: collaboration\ncapabilities: [lookup, repair]\n---\n示例核查",
  );
  const reg = new CapabilityRegistry();
  cleanups.push(() => {
    reg.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const tool: GroupTool = {
    endpoint: { url: "https://example.invalid/tools", authSecretRef: "env:CODEBRIDGE_GROUP_EXAMPLE" },
    enabled: true,
    environments: ["test"],
    revision: "v1",
    risk: "read_only",
    side_effects: false,
    inputSchema: {
      type: "object",
      properties: { from: { type: "string" }, to: { type: "string" } },
      required: ["from", "to"],
      additionalProperties: false,
    },
    supportedPhases: ["inspect"],
    allowedConfirmations: ["none"],
  };
  config.access = AccessConfigSchema.parse({
    groupCapabilities: {
      lookup: tool,
      repair: {
        ...tool,
        risk: "production_write",
        side_effects: true,
        inspectCapabilityId: "lookup",
        supportedPhases: ["preview", "execute", "verify"],
        allowedConfirmations: ["requester", "designated_approver"],
      },
    },
    capabilityPresets: {
      support: [
        { id: "lookup", revision: "v1" },
        {
          id: "repair",
          revision: "v1",
          confirm: designated ? "designated_approver" : "requester",
          ...(designated ? { approvers: [lead] } : {}),
        },
      ],
    },
    groupPolicies: [
      {
        platform: "feishu",
        chatId: chat,
        environment: "test",
        aliases: { 工单排查: "support" },
        skills: ["example"],
        allow: { default: ["support"] },
        writeEnabled: true,
      },
    ],
  });
  const policy = config.access.groupPolicies![0]!;
  policy.reviewedDigest = groupReviewDigest(config, dataDir, policy);
  reg.bindGroupCapabilities((id) => {
    const t = config.access!.groupCapabilities![id]!;
    return {
      ...t,
      id,
      adapter: "group-http",
      source: "url" in t.endpoint ? { kind: "http", ref: t.endpoint.url, revision: t.revision }
        : { kind: "cli", ref: t.endpoint.command, revision: t.revision },
    };
  });
  const messages = new Map<string, FeishuMessage>();
  let seq = 0;
  function message(content: string, senderId = actor) {
    const m: FeishuMessage = {
      senderId,
      chatId: chat,
      chatType: "group",
      messageId: "om_" + ++seq,
      senderKind: "user",
      rawContentType: "text",
      mentionedBot: true,
      content,
      raw: { message: { content: JSON.stringify({ text: content }) } },
    };
    messages.set(m.messageId, {
      ...m,
      raw: { create_time: "2000", msg_type: "text", body: { content: JSON.stringify({ text: content }) } },
    });
    return m;
  }
  const input = { from: "100001", to: "200002" };
  const infer = vi.fn(async (prompt: string) =>
    JSON.stringify(
      JSON.parse(prompt).results.length
        ? { id: "repair", phase: "preview", input }
        : { id: "lookup", phase: "inspect", input },
    ),
  );
  const people = [actor, lead, owner];
  const options = {
    dataDir,
    policy: new PolicyEngine(reg),
    config: () => config,
    owner: (id: string) => id === owner,
    save: (p: NonNullable<typeof config.access.groupPolicies>[number]) => {
      config.access!.groupPolicies = [{ ...p, version: (p.version ?? 0) + 1 }];
    },
    members: async () => people.map((id, i) => ({ id, name: "示例成员" + i })),
    read: async (id: string) => messages.get(id),
    infer,
  };
  const runtime = new GroupPolicyRuntime(options);
  const phases: string[] = [];
  const errors = new Set<string>();
  vi.stubEnv("CODEBRIDGE_GROUP_EXAMPLE", "test-only");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const { envelope: e } = JSON.parse(String(init.body));
      phases.push(e.phase);
      expect(url).toBe("url" in tool.endpoint && tool.endpoint.url);
      expect(e.actorId).toBe(actor);
      expect(init.redirect).toBe("error");
      if (errors.has(e.phase)) throw Error("timeout");
      return Response.json({
        ok: true,
        requestId: e.requestId,
        phase: e.phase,
        summary: "示例结果",
        status: errors.has("blocked") ? "blocked" : "ready",
        checks: [{ passed: true }],
        targetRef: "example",
        freezeHash: "v1-freeze",
        expiresInSec: 300,
        affectedCount: 1,
        receiptId: "example-receipt",
        idempotencyKey: e.idempotencyKey,
        verified: true,
      });
    }),
  );
  async function stage(m = message("核查并修复")) {
    const reply = await runtime.answer(m, topic);
    runtime.record(m, 1000, reply);
    const cmd = reply.match(/\/group-confirm [a-f0-9]{24}/)?.[0];
    if (!cmd) throw Error(reply);
    return cmd;
  }
  return { runtime, options, config, stage, message, people, phases, errors, messages, infer };
}

it("scopes two inputs and deduplicates competing confirmations, including restart", async () => {
  const f = setup();
  const cmd = await f.stage();
  await f.runtime.answer(f.message(cmd, lead), topic);
  await f.runtime.answer(f.message(cmd), "om_elsewhere");
  expect(f.phases).toEqual(["inspect", "preview"]);
  await Promise.all([f.runtime.answer(f.message(cmd), topic), f.runtime.answer(f.message(cmd), topic)]);
  await new GroupPolicyRuntime(f.options).answer(f.message(cmd), topic);
  expect(f.phases).toEqual(["inspect", "preview", "execute", "verify"]);
});
it.each(["deny", "left", "revoked", "edited", "stale", "too-early", "expired", "changed-tool"])(
  "blocks %s confirmations",
  async (reason) => {
    const f = setup(true);
    const proposal = f.message("示例修复");
    const cmd = await f.stage(proposal);
    const m = f.message(cmd, lead);
    if (reason === "deny") f.config.access!.groupPolicies![0]!.deny = { users: { [lead]: ["*"] } };
    if (reason === "left") f.people.splice(1, 1);
    if (reason === "revoked") f.runtime.restrict(chat, actor);
    if (reason === "edited") f.messages.get(proposal.messageId)!.raw = { updated: true };
    if (reason === "stale") f.config.access!.groupPolicies![0]!.version = 5;
    if (reason === "too-early") Object.assign(f.messages.get(m.messageId)!.raw!, { create_time: "1000" });
    if (reason === "expired") vi.spyOn(Date, "now").mockReturnValueOnce(Date.now() + 400000);
    if (reason === "changed-tool")
      (f.config.access!.groupCapabilities!.repair!.endpoint as {url:string}).url = "https://other.invalid";
    await f.runtime.answer(m, topic).catch(() => undefined);
    expect(f.phases).toEqual(["inspect", "preview"]);
    vi.restoreAllMocks();
  },
);
it("checks a denied designated approver even on new proposals after rejoining", async () => {
  const f = setup(true);
  f.runtime.departed(chat, [lead]);
  const cmd = await f.stage();
  await f.runtime.answer(f.message(cmd, lead), topic);
  expect(f.phases).toEqual(["inspect", "preview"]);
});
it.each(["execute", "verify"])("recovers %s timeout only through readback", async (phase) => {
  const f = setup();
  const cmd = await f.stage();
  f.errors.add(phase);
  await f.runtime.answer(f.message(cmd), topic);
  f.errors.clear();
  const resumed = new GroupPolicyRuntime(f.options);
  expect(await resumed.answer(f.message(cmd.replace("confirm", "check")), topic)).toContain("回查通过");
  expect(f.phases.filter((x) => x === "execute")).toHaveLength(1);
});
it("checks the source and membership of a natural language authorization", async () => {
  const f = setup();
  const text = "给刚进群的成员开一下工单排查";
  expect(policyIntent(text)).toBe(true);
  f.config.access!.groupPolicies![0]!.allow.default = [];
  const m = { ...f.message(text, owner), mentions: [{ openId: lead }] };
  const key = "@_user_1", content = JSON.stringify({ text: text + " " + key });
  m.raw = { message: { content, mentions: [{ key, id: { open_id: lead } }] } };
  Object.assign(f.messages.get(m.messageId)!.raw!, { body: { content }, mentions: [{ key, id: lead }] });
  const cmd = await f.stage(m);
  await f.runtime.answer(f.message(cmd, actor), topic);
  expect(f.config.access!.groupPolicies![0]!.allow.users).toBeUndefined();
  await f.runtime.answer(f.message(cmd, owner), topic);
  expect(f.config.access!.groupPolicies![0]!.allow.users?.[lead]).toEqual(["support"]);
  f.runtime.departed(chat, [lead]);
  expect(f.config.access!.groupPolicies![0]!.allow.users?.[lead]).toBeUndefined();
});
it("does not grant tools from text, a bot, a blocked check or a model-supplied phase", async () => {
  const f = setup();
  f.infer.mockResolvedValueOnce(JSON.stringify({ id: "repair", phase: "execute", input: {} }));
  await f.runtime.answer(f.message("执行"), topic);
  await f.runtime.answer({ ...f.message("执行"), senderKind: "bot" }, topic);
  expect(f.phases).toEqual([]);
  f.errors.add("blocked");
  await f.runtime.answer(f.message("核查"), topic);
  expect(f.phases).toEqual(["inspect"]);
});
it("rejects incompatible policy definitions and defaults writes to off", () => {
  const f = setup(),
    a = f.config.access!,
    p = a.groupPolicies![0]!;
  delete p.writeEnabled;
  expect([...groupBindings(a, p, actor).keys()]).toEqual(["lookup"]);
  expect(
    AccessConfigSchema.safeParse({
      ...a,
      feishuGrants: [{ chatId: chat, action: "task_pause", userId: actor, project: "demo", environment: "local" }],
    }).success,
  ).toBe(false);
  a.groupCapabilities!.repair!.allowedConfirmations = ["owner"];
  expect(AccessConfigSchema.safeParse(a).success).toBe(false);
});
it("allows a second read-only scenario without core changes", async () => {
  const f = setup();
  f.config.access!.groupPolicies![0]!.allow.default = [{ id: "lookup", revision: "v1" }];
  f.infer.mockImplementation(async (prompt) =>
    JSON.parse(prompt).results.length
      ? JSON.stringify({ answer: "完成" })
      : JSON.stringify({ id: "lookup", phase: "inspect", input: { from: "100003", to: "200004" } }),
  );
  expect(await f.runtime.answer(f.message("查询"), topic)).toBe("示例结果");
  expect(f.phases).toEqual(["inspect"]);
});

it("uses the active group adaptor, captures native preview delivery and isolates the host", async () => {
  const f = setup(),
    submit = vi.fn();
  const reply = vi.fn(async (_req: unknown) => ({
    code: 0,
    data: { message_id: "om_example_result", create_time: "1" },
  }));
  const bridge = new FeishuBridge({
    config: f.config,
    dataDir: f.options.dataDir,
    isHostOwner: f.options.owner,
    groupCommand: (m) => policyIntent(m.content),
    collaborate: (m, t) => f.runtime.answer(m, t ?? m.messageId),
    onCollaborationReply: (m, s, reply) => f.runtime.record(m, s.displayedThrough, reply),
    sessionIngress: { submit, listDeliveries: async () => [] } as never,
  });
  const internal = bridge as unknown as {
    channel: unknown;
    dispatchInboundMessage(m: FeishuMessage): Promise<void>;
  };
  internal.channel = { rawClient: { im: { v1: { message: { reply } } } } };
  const dispatch = async (content: string) => {
    const m = f.message(content);
    m.raw = { ...(m.raw as object), sender: { sender_type: "user", sender_id: { open_id: actor } } };
    await internal.dispatchInboundMessage({ ...m, threadId: topic, rootId: topic });
  };
  await dispatch("示例业务修复");
  const cmd = JSON.stringify(reply.mock.calls).match(/\/group-confirm [a-f0-9]{24}/)?.[0];
  expect(cmd).toBeTruthy();
  await dispatch(cmd!);
  expect(f.phases).toEqual(["inspect", "preview", "execute", "verify"]);
  expect(submit).not.toHaveBeenCalled();
});

it("rejects untrusted fields, a missing delivery of the preview, and permission lost after preview", async () => {
  const f = setup();
  f.infer.mockResolvedValueOnce(
    JSON.stringify({ id: "lookup", phase: "inspect", input: { from: "100001", to: "100002", actorId: owner } }),
  );
  await expect(f.runtime.answer(f.message("查询"), topic)).rejects.toThrow("invalid invocation");
  expect(f.phases).toEqual([]);
  const m = f.message("修复");
  const preview = await f.runtime.answer(m, topic);
  const cmd = preview.match(/\/group-confirm [a-f0-9]{24}/)![0];
  await f.runtime.answer(f.message(cmd), topic);
  f.runtime.record(m, 1000, preview);
  f.runtime.restrict(chat, "*");
  await f.runtime.answer(f.message(cmd), topic);
  expect(f.phases).toEqual(["inspect", "preview"]);
});

it.each(["endpoint", "schema", "preset", "skill", "risk"])(
  "invalidates old reviews after %s changes",
  async (change) => {
    const f = setup();
    const access = f.config.access!;
    const tool = access.groupCapabilities!.lookup!;
    if (change === "endpoint") (tool.endpoint as {url:string}).url = "https://other.invalid/inspect";
    if (change === "schema") tool.inputSchema.required = [];
    if (change === "preset") access.capabilityPresets!.support!.push({ id: "lookup", revision: "v1" });
    if (change === "skill")
      fs.appendFileSync(path.join(f.options.dataDir, "group-skills/example/SKILL.md"), "changed");
    if (change === "risk") tool.risk = "production_write";
    expect(await f.runtime.answer(f.message("核查"), topic)).toContain("重新核对");
    expect(f.phases).toEqual([]);
  },
);

it.each(["这个群全员只能查 support，不能修", "全员不授权 support", "先不开通 support 全群处理"])(
  "never offers a write grant for a restrictive request: %s", async (text) => {
    const f = setup();
    f.config.access!.groupPolicies![0]!.allow.default = [];
    expect(policyIntent(text)).toBe(true);
    expect(await f.runtime.answer(f.message(text,owner), topic)).not.toContain("/group-confirm");
    expect(f.runtime.proposals.read()).toEqual({});
  },
);

it("uses an approved local executable for all four phases without inheriting host secrets", async () => {
  const f = setup();
  const {createHash} = await import("node:crypto");
  const dir = fs.realpathSync(f.options.dataDir);
  const command = path.join(dir, "fixture-tool");
  const body = `#!${process.execPath}
const fs = require("node:fs");
const {envelope:e,input} = JSON.parse(fs.readFileSync(0,"utf8"));
if (process.env.CODEBRIDGE_GROUP_EXAMPLE || process.argv.length!==2 || input.from!=="100001") process.exit(1);
fs.appendFileSync("phases", e.phase+" ");
console.log(JSON.stringify({ok:true,phase:e.phase,requestId:e.requestId,status:"ready",summary:"示例核查",
  checks:[{passed:true}],targetRef:"example",freezeHash:"frozen",expiresInSec:120,
  receiptId:"example",idempotencyKey:e.idempotencyKey,verified:true,affectedCount:1}));
`;
  fs.writeFileSync(command,body,{mode:0o700});
  const a = f.config.access!;
  for (const t of Object.values(a.groupCapabilities!)) {
    t.endpoint={command,sha256:createHash("sha256").update(body).digest("hex")};
  }
  const policy=a.groupPolicies![0]!;
  policy.reviewedDigest=groupReviewDigest(f.config,dir,policy);
  expect(AccessConfigSchema.safeParse(a).success).toBe(true);
  const cmd=await f.stage();
  expect(await f.runtime.answer(f.message(cmd),topic)).toContain("回查通过");
  expect(fs.readFileSync(path.join(dir,"phases"),"utf8")).toBe("inspect preview execute verify ");
  fs.appendFileSync(command,"//changed");
  await expect(f.runtime.answer(f.message("核查"),topic)).rejects.toThrow("not approved");
  expect(f.phases).toHaveLength(0);
});

it("requires a usable independent verifier before preview and again before execution", async () => {
  const f = setup();
  const {createHash} = await import("node:crypto");
  const command = path.join(fs.realpathSync(f.options.dataDir), "fixture-verify");
  const body = "#!/bin/sh\nexit 1\n";
  const a = f.config.access!;
  a.groupCapabilities!.verify = {
    ...a.groupCapabilities!.lookup!, supportedPhases: ["verify"],
    endpoint:{command,sha256:createHash("sha256").update(body).digest("hex")},
  };
  a.groupCapabilities!.repair!.verifyCapabilityId = "verify";
  const p=a.groupPolicies![0]!;
  p.reviewedDigest=groupReviewDigest(f.config,f.options.dataDir,p);
  await expect(f.runtime.answer(f.message("核查"),topic)).rejects.toThrow();
  fs.writeFileSync(command,body,{mode:0o700});
  const cmd=await f.stage();
  fs.chmodSync(command,0o600);
  expect(await f.runtime.answer(f.message(cmd),topic)).toContain("未执行操作");
  expect(f.phases).not.toContain("execute");
});

it.each(["accepted", "delivery-failed", "missing-preview", "wrong-person", "early", "short"])(
  "requires a delivered private proposal and requester proof (%s)", async variant => {
    const f=setup();
    const tool=f.config.access!.groupCapabilities!.repair!;
    tool.allowedConfirmations=["requester"];
    tool.privatePreview=true;
    const p=f.config.access!.groupPolicies![0]!;
    p.reviewedDigest=groupReviewDigest(f.config,f.options.dataDir,p);
    const send=vi.fn(async(_actor:string,_text:string)=>{
      if(variant==="delivery-failed")throw Error("undelivered");
      return variant==="early"?3000:1100;
    });
    const original=globalThis.fetch;
    vi.stubGlobal("fetch",async(url:string,init:RequestInit)=>{
      const result=await (await original(url,init)).json() as Record<string,unknown>;
      if(result.phase!=="inspect")result.summary="PRIVATE-SQL";
      if(result.phase==="preview" && variant!=="missing-preview")result.privatePreview="PRIVATE-SQL";
      return Response.json(result);
    });
    const runtime=new GroupPolicyRuntime({...f.options,privatePreview:send});
    const request=f.message("示例专项处理");
    const reply=await runtime.answer(request,topic);
    expect(reply).not.toMatch(/PRIVATE-SQL|group-confirm/);
    runtime.record(request,1000,reply);
    if(variant==="delivery-failed"||variant==="missing-preview"){
      expect(runtime.proposals.read()).toEqual({});
      return;
    }
    expect(send).toHaveBeenCalledWith(actor,expect.stringContaining("PRIVATE-SQL"));
    const command=send.mock.calls[0]![1].match(/\/group-confirm [a-f0-9]{24} [a-f0-9]{32}/)![0];
    const confirmation=f.message(variant==="short"?command.split(" ").slice(0,2).join(" "):command,variant==="wrong-person"?lead:actor);
    const result=await runtime.answer(confirmation,topic);
    expect(result).not.toContain("PRIVATE-SQL");
    await runtime.answer(confirmation,topic);
    expect(f.phases.filter(x=>x==="execute")).toHaveLength(variant==="accepted"?1:0);
  },
);

it.each(["first", "last", "member", "legacy"])("binds text confirmation to the original native message: %s", async variant => {
  const f = setup();
  const source = f.message("示例修复");
  const cmd = await f.stage(source);
  const m = f.message(cmd);
  const key = "@_user_1", id = variant === "member" ? lead : "ou_example_bot";
  const content = JSON.stringify({ text: variant === "first" ? key + "  " + cmd : cmd + " " + key });
  m.mentions = [{ openId: id, isBot: variant !== "member" }];
  m.raw = { message: { content, mentions: [{ key, id: { open_id: id } }] } };
  Object.assign(f.messages.get(m.messageId)!.raw!, { updated: true, body: { content }, mentions: [{ key, id }] });
  if (variant === "legacy") {
    const old = createHash("sha256").update(JSON.stringify([actor, chat, JSON.stringify({ text: source.content })])).digest("hex");
    f.runtime.proposals.update(rows => {
      rows[cmd.split(" ")[1]!]!.sourceHash = old;
      return rows;
    });
  }
  await f.runtime.answer(m, topic);
  expect(f.phases.includes("execute")).toBe(variant === "first" || variant === "last");
  if (variant === "legacy") expect(Object.values(f.runtime.proposals.read())[0]!.state).toBe("failed");
});
