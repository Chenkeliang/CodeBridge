import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultConfig, type ChannelSessionIngress } from "@codebridge/core";
import { FeishuBridge } from "./bridge.js";
import { MissedMentions } from "./missed-mentions.js";

afterEach(() => vi.restoreAllMocks());
const now = Date.parse("2026-10-11T09:33:41Z");
function setup() {
  vi.spyOn(Date, "now").mockReturnValue(now);
  const config = defaultConfig();
  config.interaction = { checkMissed: true };
  config.feishu.alertMonitor = { pollIntervalMs: 60_000, lookbackMs: 600_000, dedupWindowMs: 1_800_000, maxConcurrent: 1,
    incidentRetentionMs: 604_800_000, groups: [{ chatId: "oc_demo", senderAppIds: ["cli_fixture"], ownerOpenId: "ou_owner" }] };
  const list = vi.fn(), handled = vi.fn(async () => false);
  const channel = { botIdentity: { name: "demo", openId: "ou_bot" }, rawClient: { im: { v1: { message: { list } } } } };
  const check = new MissedMentions();
  const resume = () => check.reconnected({ channel: channel as never, current: () => config, handled });
  return { check, resume, config, list, handled, channel };
}

function message(id: string) {
  return { message_id: id, chat_id: "oc_demo", create_time: String(now), sender: { sender_type: "user", id: "ou_user" },
    deleted: false, mentions: [{ id_type: "open_id", id: "ou_bot" }], body: { content: "sensitive message" } };
}

describe("Feishu missed mentions after a connection gap", () => {
  it("checks only admitted configured groups, matches the bot open ID and discards deleted, unrelated and late-delivered messages", async () => {
    const f = setup();
    f.config.feishu.alertMonitor!.groups.push(...["oc_denied", "oc_excluded", "oc_disabled"].map(chatId => ({
      chatId, senderAppIds: ["cli_fixture"], ownerOpenId: "ou_owner", enabled: chatId !== "oc_disabled",
    })));
    f.config.access = { allowedChats: ["oc_demo", "oc_excluded", "oc_disabled", "oc_collab", "oc_other"], groupPolicies: [{
      platform: "feishu", chatId: "oc_collab", environment: "test", skills: ["example"], allow: { default: [] },
    }] };
    f.config.feishu.policy = { requireMention: true, dmMode: "open", respondToMentionAll: false,
      groupAllowlist: ["oc_demo", "oc_denied", "oc_disabled", "oc_collab", "oc_other"] };
    f.list.mockResolvedValue({ code: 0, data: { items: [
      message("one"), message("one"), message("seen"),
      { ...message("gone"), deleted: true },
      { ...message("bot"), sender: { sender_type: "app", id: "cli_other" } },
      { ...message("unrelated"), mentions: [{ id_type: "open_id", id: "ou_other" }] },
      { ...message("other"), chat_id: "oc_wrong" },
      { ...message("type"), mentions: [{ id_type: "user_id", id: "ou_bot" }] },
      { ...message("old"), create_time: String(now - 600_001) },
    ] } });
    f.check.reconnecting(f.config);
    f.check.receivedMessage("oc_demo", "seen");
    await Promise.all([f.resume(), f.resume()]);
    expect(f.list.mock.calls.map(([arg]) => arg.params.container_id)).toEqual(["oc_demo", "oc_collab"]);
    expect(f.handled).toHaveBeenCalledTimes(1);
    expect(f.check.issues(f.config)).toEqual([expect.stringContaining("疑似漏收 1 条")]);
    expect(f.check.issues(f.config).join()).not.toMatch(/sensitive|ou_user/);
    f.check.receivedMessage("oc_demo", "one");
    expect(f.check.issues(f.config)).toEqual([]);
  });

  it("performs no reads without an observed gap, an enabled policy, or a verified bot identity", async () => {
    const f = setup();
    await f.resume();
    f.config.interaction = undefined;
    f.check.reconnecting(f.config);
    await f.resume();
    f.config.interaction = { checkMissed: true };
    f.check.reconnecting(f.config);
    f.channel.botIdentity.openId = "";
    await f.resume();
    expect(f.list).not.toHaveBeenCalled();
    expect(f.check.issues(f.config)[0]).toContain("无法核实");
  });

  it("bounds the history window, group count and pagination and surfaces incomplete checks without SDK errors or bodies", async () => {
    const f = setup();
    f.config.feishu.alertMonitor!.groups = Array.from({ length: 10 }, (_, i) => ({
      chatId: "oc_" + i, senderAppIds: ["cli_fixture"], ownerOpenId: "ou_owner",
    }));
    f.list.mockRejectedValueOnce(new Error("private details")).mockResolvedValue({ code: 0, data: { items: [], has_more: true, page_token: "next" } });
    f.check.reconnecting(f.config);
    vi.spyOn(Date, "now").mockReturnValue(now + 4_000_000);
    await f.resume();
    expect(f.list).toHaveBeenCalledTimes(15);
    expect(f.list.mock.calls[0][0].params.start_time).toBe(String((now + 3_400_000) / 1000));
    expect(f.check.issues(f.config).join()).toMatch(/核对失败/);
    expect(f.check.issues(f.config).join()).toMatch(/未读完/);
    expect(f.check.issues(f.config).join()).not.toMatch(/private details|oc_8/);
  });

  it("drops in-flight results when disabled, disconnected or a newer reconnect supersedes the request", async () => {
    for (const action of ["disable", "disconnect", "supersede"]) {
      const f = setup();
      f.check.reconnecting(f.config);
      f.list.mockImplementationOnce(async () => {
        if (action === "disable") f.config.interaction = undefined;
        else if (action === "disconnect") f.check.reset();
        else f.check.reconnecting(f.config);
        return { code: 0, data: { items: [message("stale")], has_more: true, page_token: "next" } };
      });
      await f.resume();
      expect(f.list).toHaveBeenCalledTimes(1);
      expect(f.handled).not.toHaveBeenCalled();
      expect(f.check.issues(f.config)).toEqual([]);
    }
  });

  it("uses real reconnect listeners and local records, never submits a turn or sends a message", async () => {
    const f = setup(), handlers = new Map<string, () => void>();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-mentions-"));
    const submit = vi.fn(), send = vi.fn();
    const sdk = await import("@larksuiteoapi/node-sdk");
    vi.spyOn(sdk, "createLarkChannel").mockReturnValue({
      ...f.channel, on: (name: string, handler: () => void) => handlers.set(name, handler), dispatcher: { register: vi.fn() },
      connect: vi.fn(), disconnect: vi.fn(), updatePolicy: vi.fn(), send,
    } as never);
    f.list.mockResolvedValue({ code: 0, data: { items: ["agent", "collab", "command", "unknown"].map(message) } });
    const listDeliveries = vi.fn(async (_channel, _surface, id) => id === "agent"
      ? [{ channel: "feishu", replyToMessageId: id, conversationId: "oc_demo|root", status: "completed" }] : []);
    const bridge = new FeishuBridge({ dataDir, config: f.config, sessionIngress: { listDeliveries, submit } as unknown as ChannelSessionIngress });
    try {
      fs.writeFileSync(path.join(dataDir, "feishu-collaboration-replies.json"), JSON.stringify({ "oc_demo|collab": { source: "collab" } }));
      fs.writeFileSync(path.join(dataDir, "feishu-outbound-reply-targets.json"), JSON.stringify({ "oc_demo|root": "command" }));
      await bridge.connect();
      handlers.get("reconnecting")!();
      handlers.get("reconnected")!();
      await vi.waitFor(() => expect(bridge.missedMentionIssues).toEqual([expect.stringContaining("疑似漏收 1 条")]));
      expect(listDeliveries.mock.calls.filter(row => row[2]).map(row => row[2])).toEqual(["agent", "unknown"]);
      expect(send).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
      bridge.updateConfig({ ...f.config, interaction: { checkMissed: false } });
      expect(bridge.missedMentionIssues).toEqual([]);
    } finally {
      await bridge.disconnect();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
