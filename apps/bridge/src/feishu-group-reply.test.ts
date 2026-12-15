import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { defaultConfig } from "@codebridge/core";
import { SessionCatalogStore } from "@codebridge/session-catalog";
import { SqliteEventStore } from "@codebridge/work-items";
import { SessionCoordinator } from "@codebridge/session-coordinator";
import { FeishuBridge, type FeishuMessage } from "../../../packages/channel-feishu/src/bridge.js";
import { createSessionApp } from "./session-api.js";
import { createOutboundApp } from "./outbound-api.js";
import { createChannelSessionIngress } from "./channel-ingress.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cb-group-reply-"));
  const config = defaultConfig();
  config.defaultBackend = "codex";
  config.workspaces = { root };
  config.feishu.policy = { requireMention: true, dmMode: "open", respondToMentionAll: false, groupAllowlist: ["oc_group"] };
  const catalog = new SessionCatalogStore(path.join(root, "catalog.sqlite"));
  const store = new SqliteEventStore(path.join(root, "events.sqlite"));
  const coordinator = new SessionCoordinator(store, { maxQueuedTurns: 100 });
  const app = createSessionApp({ catalog, workItems: store, coordinator, defaultCwd: root,
    agents: [{ agentId: "codex", displayName: "Codex", adapter: "acp", status: "healthy", capabilities: [], models: [], sessionFeatures: [] }],
  }, "test-token");
  const ingress = createChannelSessionIngress(app, "test-token");
  // Keep the real API, database, queue and card writer; no model or network connection.
  ingress.events = async function* (_id, { signal }) {
    if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  };
  let count = 0;
  const cards: object[] = [];
  const updates: object[] = [];
  const reply = vi.fn(async (_request: unknown) => ({ code: 0, data: { message_id: `om_bot_${++count}` } }));
  const reactions = new Map<string, Array<{ reaction_id: string; operator: { operator_type: string; operator_id: string }; reaction_type: { emoji_type: string } }>>();
  const reactionCreate = vi.fn(async (request: { path: { message_id: string }; data: { reaction_type: { emoji_type: string } } }) => {
    const rows = reactions.get(request.path.message_id) ?? [];
    const item = { reaction_id: "reaction_bot", operator: { operator_type: "app", operator_id: config.feishu.appId }, reaction_type: request.data.reaction_type };
    reactions.set(request.path.message_id, [...rows, item]);
    return { code: 0, data: item };
  });
  const reactionDelete = vi.fn(async (request: { path: { message_id: string; reaction_id: string } }) => {
    reactions.set(request.path.message_id, (reactions.get(request.path.message_id) ?? []).filter(row => row.reaction_id !== request.path.reaction_id));
    return { code: 0 };
  });
  const send = vi.fn(async () => ({ messageId: `om_notice_${++count}` }));
  const channel = { send, disconnect: async () => {}, rawClient: {
    im: { v1: { messageReaction: {
      list: vi.fn(async ({ path }: { path: { message_id: string } }) => ({ code: 0, data: { items: reactions.get(path.message_id) ?? [] } })),
      create: reactionCreate, delete: reactionDelete,
    }, message: { reply, get: vi.fn(async ({ path: p }: { path: { message_id: string } }) => ({ code: 0, data: { items: [{ message_id: p.message_id, msg_type: "text", body: { content: JSON.stringify({ text: `原文 ${p.message_id}` }) }, sender: { id: "ou_quoted", sender_type: "user" } }] } })) } } },
    cardkit: { v1: { card: {
      create: vi.fn(async ({ data }: { data: { data: string } }) => { cards.push(JSON.parse(data.data)); return { code: 0, data: { card_id: `entity_${cards.length}` } }; }),
      idConvert: vi.fn(async () => ({ code: 0, data: { card_id: `entity_${cards.length}` } })),
      update: vi.fn(async (request: { data: { card: { data: string } } }) => { updates.push(JSON.parse(request.data.card.data)); return { code: 0 }; }), settings: vi.fn(async () => ({ code: 0 })),
    }, cardElement: { content: vi.fn(async () => ({ code: 0 })), update: vi.fn(async () => ({ code: 0 })) } } },
  } };
  const bridges: FeishuBridge[] = [];
  const tasks = new Map<string, Promise<void>>();
  function restart() {
    const bridge = new FeishuBridge({ config, dataDir: root, sessionIngress: ingress });
    const internal = bridge as unknown as { channel: unknown; handleMessage(msg: FeishuMessage): Promise<void>; dispatchInboundMessage(msg: FeishuMessage): Promise<void>; reconcileDeliveries(): Promise<void>; submitAndStream(msg: FeishuMessage, prompt: string, topic?: string, referenceOnly?: boolean, alert?: boolean): Promise<void> };
    internal.channel = channel;
    const submit = internal.submitAndStream.bind(internal);
    internal.submitAndStream = (...args: Parameters<typeof submit>) => {
      const [msg] = args;
      const pending = submit(...args);
      tasks.set(msg.messageId, pending);
      return pending;
    };
    bridges.push(bridge);
    return { bridge, internal };
  }
  cleanups.push(async () => { for (const bridge of bridges) await bridge.disconnect(); store.close(); catalog.close(); fs.rmSync(root, { recursive: true, force: true }); });
  async function receive(id: string, senderId = "ou_alice", extra: Partial<FeishuMessage> = {}, internal = current.internal) {
    await internal.dispatchInboundMessage({ messageId: id, chatId: "oc_group", chatType: "group", senderId, content: `问题 ${id}`, mentionedBot: true, raw: { sender: { sender_type: "user", sender_id: { open_id: senderId } } }, ...extra });
    await tasks.get(id);
    await vi.waitFor(() => expect(store.listDeliveries("feishu").some((d) => d.replyToMessageId === id)).toBe(true));
    const delivery = store.listDeliveries("feishu").find((d) => d.replyToMessageId === id)!;
    if (delivery.runId && delivery.replyContext?.deliveryMode === "group_post") {
      await vi.waitFor(() => expect(reactionCreate.mock.calls.some(([request]) => request.path.message_id === id)).toBe(true));
    }
    return delivery;
  }
  async function finish(delivery: Awaited<ReturnType<typeof receive>>, internal = current.internal, status: "succeeded" | "failed" | "interrupted" = "succeeded", text?: string) {
    const run = store.getRun(delivery.runId!)!;
    if (text) store.appendEvent({ workItemId: run.workItemId, runId: run.id, type: "AGENT_EVENT", actor: "agent",
      payload: { event: { type: "text_delta", phase: "final_answer", text } } });
    coordinator.finishRun({ sessionId: delivery.sessionId, runId: run.id, status });
    await internal.reconcileDeliveries();
    return store.listDeliveries("feishu", undefined, delivery.replyToMessageId)[0]!;
  }
  const current = restart();
  return { ...current, restart, receive, finish, reactions, reactionCreate, reactionDelete, config, store, catalog, coordinator, ingress, reply, cards, updates, send, app, channel };
}

describe("Feishu shared group conversations through the active adapter", () => {
  it("completes an acknowledged reply even when OnIt cleanup fails", async () => {
    const f = fixture();
    const turn = await f.receive("om_cleanup");
    f.reactionDelete.mockRejectedValueOnce(new Error("示例表情服务不可用"));
    const completed = await f.finish(turn);
    expect(f.reply).toHaveBeenCalledTimes(1);
    expect(completed.surfaceMessageId).toBeTruthy();
    expect(f.reactionDelete).toHaveBeenCalledTimes(1);
    expect(completed.status).toBe("completed");
  });

  it("shows a paused queue notice for group posts while ordinary queueing stays quiet", async () => {
    const f = fixture();
    const turn = await f.receive("om_first", "ou_alice", { threadId: "omt_pause" });
    await f.receive("om_queued", "ou_alice", { threadId: "omt_pause" });
    expect(f.send).not.toHaveBeenCalled();
    f.coordinator.pauseQueue({ sessionId: turn.sessionId, reason: "stale" });
    const queued = await f.receive("om_paused", "ou_alice", { threadId: "omt_pause" });
    expect(queued.replyContext?.deliveryMode).toBe("group_post");
    expect(queued.status).toBe("pending");
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.send).toHaveBeenCalledWith("oc_group", { markdown: expect.stringContaining("已暂停") }, { replyTo: "om_paused" });
    expect(f.reply).not.toHaveBeenCalled();
  });

  it("keeps private turns on the original streaming card", async () => {
    const f = fixture();
    const turn = await f.receive("om_private", "ou_alice", { chatType: "p2p", chatId: "oc_private" });
    expect(turn.surfaceCardId).toBeTruthy();
    expect(turn.replyContext?.deliveryMode).toBeUndefined();
    expect(f.cards).toHaveLength(1);
    expect(f.reactionCreate).not.toHaveBeenCalled();
  });

  it("uses the durable group post receipt after a restart between send and delivery ACK", async () => {
    const f = fixture();
    const turn = await f.receive("om_retry", "ou_alice", { threadId: "omt_example" });
    const ack = vi.spyOn(f.ingress, "ackDelivery").mockResolvedValueOnce(false);
    await f.finish(turn, f.internal, "failed");
    expect(f.reply).toHaveBeenCalledTimes(1);
    expect(f.reactions.get("om_retry")).not.toHaveLength(0);
    ack.mockRestore();
    await f.bridge.disconnect();
    const restarted = f.restart();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 61_000);
      await restarted.internal.reconcileDeliveries();
    } finally { vi.useRealTimers(); }
    expect(f.reply).toHaveBeenCalledTimes(1);
    expect(f.store.listDeliveries("feishu", undefined, "om_retry")[0]?.status).toBe("completed");
    expect(f.reactions.get("om_retry")).toHaveLength(0);
  });

  it("waits for an in-flight OnIt before sending and cleaning up a terminal result", async () => {
    const f = fixture();
    const create = f.reactionCreate.getMockImplementation()!;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    f.reactionCreate.mockImplementationOnce(async request => {
      await pending;
      return create(request);
    });
    const receiving = f.receive("om_fast");
    await vi.waitFor(() => expect(f.reactionCreate).toHaveBeenCalledTimes(1));
    const turn = f.store.listDeliveries("feishu", undefined, "om_fast")[0]!;
    const finishing = f.finish(turn);
    try {
      await Promise.resolve();
      expect(f.reply).not.toHaveBeenCalled();
    } finally { release(); }
    await receiving;
    await finishing;
    expect(f.reply).toHaveBeenCalledTimes(1);
    expect(f.reactions.get("om_fast")).toHaveLength(0);
  });

  it("does not replay an ambiguous native mention after Feishu's deduplication window", async () => {
    const f = fixture();
    const turn = await f.receive("om_uncertain");
    f.reply.mockRejectedValueOnce(new Error("示例传输中断，飞书结果未知"));
    await f.finish(turn);
    expect(f.reply).toHaveBeenCalledTimes(1);
    expect(f.reactions.get("om_uncertain")).not.toHaveLength(0);
    await f.bridge.disconnect();
    const next = f.restart();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 3_601_000);
      await next.internal.reconcileDeliveries();
    } finally { vi.useRealTimers(); }
    expect(f.reply).toHaveBeenCalledTimes(1);
    expect(f.store.listDeliveries("feishu", undefined, "om_uncertain")[0]?.status).not.toBe("completed");
  });
  it("isolates independent questions and replies in the group with each actual sender mentioned", async () => {
    const f = fixture();
    const a = await f.receive("om_a");
    const b = await f.receive("om_b", "ou_bob");
    expect(a.sessionId).not.toBe(b.sessionId);
    expect(a.conversationId).toBe("oc_group|om_a");
    expect(b.conversationId).toBe("oc_group|om_b");
    f.reactions.set("om_a", [...f.reactions.get("om_a")!, { reaction_id: "reaction_person", operator: { operator_type: "user", operator_id: "ou_alice" }, reaction_type: { emoji_type: "OnIt" } }]);
    expect(f.reply).not.toHaveBeenCalled();
    expect(f.reactionCreate).toHaveBeenCalledTimes(2);
    await f.finish(a, f.internal, "succeeded", "测试结论");
    await f.finish(b);
    expect(f.cards).toEqual([]);
    expect(f.reply).toHaveBeenCalledTimes(2);
    for (const [i, who] of ["ou_alice", "ou_bob"].entries()) {
      const request = f.reply.mock.calls[i]![0] as { data: { content: string; msg_type: string; reply_in_thread?: boolean } };
      expect(request.data).toMatchObject({ msg_type: "post" });
      expect(JSON.parse(request.data.content).zh_cn.content[0][0]).toEqual({ tag: "at", user_id: who });
      expect(request.data).not.toHaveProperty("reply_in_thread");
    }
    expect(f.reactions.get("om_a")?.map(r => r.reaction_id)).toEqual(["reaction_person"]);
  });

  it("continues a referenced reply across people and Bridge restart, with a durable per-turn recipient", async () => {
    const f = fixture();
    const a = await f.finish(await f.receive("om_a"));
    await f.bridge.disconnect();
    const restarted = f.restart();
    const b = await f.receive("om_b", "ou_bob", { rootId: "om_a", replyToMessageId: a.surfaceMessageId!, mentionedBot: false }, restarted.internal);
    expect(b.sessionId).toBe(a.sessionId);
    expect(b.status).toBe("dispatched");
    expect(b).toMatchObject({ replyContext: { senderId: "ou_bob" } });
    expect(await f.ingress.listDeliveries("feishu", undefined, a.surfaceMessageId!)).toEqual(expect.arrayContaining([expect.objectContaining({ turnId: a.turnId })]));
    expect(await f.ingress.listDeliveries("feishu", undefined, "om_b")).toEqual(expect.arrayContaining([expect.objectContaining({ turnId: b.turnId })]));
  });

  it("does not trigger for unmentioned chatter or an unrelated human reply", async () => {
    const f = fixture();
    await f.receive("om_a");
    await f.internal.handleMessage({ messageId: "om_noise", chatId: "oc_group", chatType: "group", senderId: "ou_bob", content: "闲聊", rootId: "om_a", replyToMessageId: "om_a" });
    expect(f.store.listDeliveries("feishu")).toHaveLength(1);
  });

  it("fails closed without a collaboration handler and retains private-chat and approval restrictions", async () => {
    const f = fixture();
    f.config.access = { allowedUsers: ["ou_owner"], allowedChats: ["oc_group"], admins: ["ou_owner"] };
    await f.internal.handleMessage({ messageId: "om_member", chatId: "oc_group", chatType: "group", senderId: "ou_bob",
      senderKind: "user", mentionedBot: true, content: "示例问题" });
    const resolvePermission = vi.spyOn(f.ingress, "resolvePermission");
    await f.internal.handleMessage({ messageId: "om_approve", chatId: "oc_group", chatType: "group", senderId: "ou_bob", content: "/approve", mentionedBot: true, replyToMessageId: "om_member" });
    expect(resolvePermission).not.toHaveBeenCalled();
    expect(JSON.stringify(f.reply.mock.calls)).toContain("协作问答暂不可用");
    await f.internal.handleMessage({ messageId: "om_dm", chatId: "oc_dm", chatType: "p2p", senderId: "ou_bob", content: "private" });
    expect(f.store.listDeliveries("feishu")).toHaveLength(0);
  });

  it("opens a queued reply for its own sender and preserves the mention during terminal recovery", async () => {
    const f = fixture();
    const a = await f.receive("om_a");
    const b = await f.receive("om_b", "ou_bob", { replyToMessageId: "om_a", rootId: "om_a" });
    expect(b.status).toBe("pending");
    await f.bridge.disconnect();
    const next = f.restart();
    await f.finish(a, next.internal);
    const active = f.store.listDeliveries("feishu").find((d) => d.turnId === b.turnId)!;
    expect(active.surfaceMessageId).toBeNull();
    await next.bridge.disconnect();
    const final = f.restart();
    const completed = await f.finish(active, final.internal, "interrupted");
    expect(completed.status).toBe("completed");
    const last = f.reply.mock.lastCall?.[0] as { data: { content: string; uuid: string } };
    expect(last.data.content).toContain("ou_bob");
    expect(last.data.content).toContain("任务已中断");
    expect(last.data.uuid).toMatch(/^[0-9a-f]{32}$/);
    await final.internal.reconcileDeliveries();
    expect(f.reply).toHaveBeenCalledTimes(2);
  });

  it("never joins another group's session through a quoted message id", async () => {
    const f = fixture();
    const a = await f.finish(await f.receive("om_a"));
    f.config.feishu.policy!.groupAllowlist!.push("oc_other");
    const b = await f.receive("om_other", "ou_bob", { chatId: "oc_other", replyToMessageId: a.surfaceMessageId! });
    expect(b.sessionId).not.toBe(a.sessionId);
    expect(b.conversationId.startsWith("oc_other|")).toBe(true);
  });

  it("rejects forged per-turn recipients at the channel API boundary", async () => {
    const f = fixture();
    const response = await f.app.request("/v1/channels/feishu/conversations/oc_group%7Com_fake/messages", {
      method: "POST", headers: { authorization: "Bearer test-token", "content-type": "application/json", "idempotency-key": "fake" },
      body: JSON.stringify({ message: "hello", agent_id: "codex", cwd: f.config.workspaces!.root,
        actor_ref: { channel: "feishu", id: "ou_alice" }, reply_to_message_id: "om_fake", show_thinking: false,
        reply_context: { senderId: "ou_bob" },
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_reply_context" });
    expect(f.store.listDeliveries("feishu")).toHaveLength(0);
  });

  it("anchors Agent outbound messages to the current Run despite later queued questions", async () => {
    const f = fixture();
    const a = await f.receive("om_a");
    await f.receive("om_b", "ou_bob", { replyToMessageId: a.surfaceMessageId!, rootId: "om_a" });
    f.store.updateRunControl(a.runId!, { status: "running", leaseOwner: "test", leaseExpiresAt: new Date(Date.now() + 60_000).toISOString() });
    const app = createOutboundApp(f.bridge, "outbound-token", { workItemStore: f.store });
    const response = await app.request("/outbound/markdown", {
      method: "POST", headers: { authorization: "Bearer outbound-token", "content-type": "application/json" },
      body: JSON.stringify({ runId: a.runId, markdown: "本轮结果", chatId: "oc_wrong", topicId: "wrong", sourceMessageId: "om_b" }),
    });
    expect(response.status).toBe(200);
    expect(f.send).toHaveBeenLastCalledWith("oc_group", { markdown: "本轮结果" }, {
      replyTo: "om_a", mentions: [{ key: "requester", openId: "ou_alice", isBot: false }],
    });
  });

  it("recognizes a non-primary bot reply by the official message lookup", async () => {
    const f = fixture();
    const a = await f.receive("om_a");
    f.channel.rawClient.im.v1.message.get.mockResolvedValueOnce({ code: 0, data: { items: [{
      message_id: "om_tool_reply", chat_id: "oc_group", sender: { id: f.config.feishu.appId, sender_type: "app" },
    }] } } as never);
    const b = await f.receive("om_b", "ou_bob", { replyToMessageId: "om_tool_reply", rootId: "om_a", mentionedBot: false });
    expect(b.sessionId).toBe(a.sessionId);
  });

  it("persists recipients across database reopen and uses both exact message indexes", async () => {
    const f = fixture();
    const a = await f.finish(await f.receive("om_a"));
    const reopened = new SqliteEventStore(path.join(f.config.workspaces!.root!, "events.sqlite"));
    try {
      expect(reopened.listDeliveries("feishu", undefined, "om_a")[0]).toMatchObject({ replyContext: { senderId: "ou_alice" } });
      const database = (reopened as unknown as { database: DatabaseSync }).database;
      const prepare = database.prepare.bind(database);
      let lookup = "";
      const spy = vi.spyOn(database, "prepare").mockImplementation((sql) => {
        if (sql.includes("AS reply_context")) lookup = sql;
        return prepare(sql);
      });
      expect(reopened.listDeliveries("feishu", undefined, a.surfaceMessageId!)[0]?.turnId).toBe(a.turnId);
      spy.mockRestore();
      const plan = prepare(`EXPLAIN QUERY PLAN ${lookup}`).all("feishu", a.surfaceMessageId!, "feishu", a.surfaceMessageId!);
      const detail = plan.map((row) => row.detail).join("\n");
      expect(detail).toMatch(/channel_delivery_source_message.*reply_to_message_id=\?/);
      expect(detail).toMatch(/channel_delivery_surface_message.*surface_message_id=\?/);
    } finally { reopened.close(); }
  });

  it("keeps referenced context when a user opens a native thread on an existing answer", async () => {
    const f = fixture();
    const a = await f.finish(await f.receive("om_a"));
    const b = await f.receive("om_b", "ou_bob", { replyToMessageId: a.surfaceMessageId!, rootId: "om_a", threadId: "omt_native" });
    expect(b.sessionId).toBe(a.sessionId);
    expect(b).toMatchObject({ replyContext: { senderId: "ou_bob", threadId: "omt_native" } });
  });

  it("deduplicates input and keeps an existing Feishu thread", async () => {
    const f = fixture();
    const a = await f.receive("om_thread", "ou_alice", { threadId: "omt_real" });
    const duplicate = await f.receive("om_thread", "ou_alice", { threadId: "omt_real" });
    expect(a.turnId).toBe(duplicate.turnId);
    await f.finish(a);
    expect(f.reply).toHaveBeenCalledTimes(1);
    expect(f.reply).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ reply_in_thread: true }) }));
  });
});

it("honors reply mode and ignores a mention addressed to another human inside an active thread", async () => {
  const f = fixture();
  const a = await f.finish(await f.receive("om_first"));
  await f.internal.handleMessage({ messageId: "om_for_human", chatId: "oc_group", chatType: "group", senderId: "ou_alice", content: "1",
    rootId: "om_first", threadId: "om_first", mentionedBot: false, mentions: [{ openId: "ou_bob", isBot: false }] });
  expect(f.store.listDeliveries("feishu")).toHaveLength(0);
  f.config.feishu.policy!.requireMention = false;
  await f.receive("om_auto", "ou_bob", { mentionedBot: false });
  f.config.feishu.policy!.requireMention = true;
  await f.internal.handleMessage({ messageId: "om_silent", chatId: "oc_group", chatType: "group", senderId: "ou_bob", content: "闲聊" });
  expect(f.store.listDeliveries("feishu")).toHaveLength(1);
  const continued = await f.receive("om_direct_reply", "ou_bob", { mentionedBot: false, replyToMessageId: a.surfaceMessageId!, rootId: "om_first" });
  expect(continued.sessionId).toBe(a.sessionId);
});

it("does not download or reply to unaddressed attachments in mentioned-only mode", async () => {
  const f = fixture();
  const get = vi.fn().mockRejectedValue(new Error("Synthetic attachment unavailable"));
  Object.assign(f.channel.rawClient.im.v1, { messageResource: { get } });
  await f.internal.dispatchInboundMessage(Object.assign({ messageId: "om_unaddressed_file", chatId: "oc_group", chatType: "group" as const,
    senderId: "ou_bob", content: "", mentionedBot: false }, { resources: [{ type: "image" as const, fileKey: "img_fixture" }] }));
  expect(f.send).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
  expect(f.store.listDeliveries("feishu")).toHaveLength(0);
  f.config.feishu.policy!.requireMention = false;
  await f.internal.dispatchInboundMessage(Object.assign({ messageId: "om_auto_file", chatId: "oc_group", chatType: "group" as const,
    senderId: "ou_bob", content: "", mentionedBot: false }, { resources: [{ type: "image" as const, fileKey: "img_fixture" }] }));
  expect(get).toHaveBeenCalledTimes(1);
  expect(f.send).toHaveBeenCalledTimes(1);
});
