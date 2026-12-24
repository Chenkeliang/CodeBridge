import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { defaultConfig } from "@codebridge/core";
import { FeishuBridge, type FeishuMessage } from "./bridge.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function setup(options: { alert?: boolean; failure?: boolean; delayed?: boolean } = {}) {
  const config = defaultConfig();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "collaboration-progress-"));
  roots.push(dataDir);
  const reaction_type = { emoji_type: "OnIt" };
  const human = {
    reaction_id: "human",
    operator: { operator_id: "ou_example", operator_type: "user" },
    reaction_type,
  };
  const other = {
    reaction_id: "other",
    operator: { operator_id: "cli_peer", operator_type: "app" },
    reaction_type,
  };
  const mine = {
    reaction_id: "mine",
    operator: { operator_id: config.feishu.appId, operator_type: "app" },
    reaction_type,
  };
  let added = false;
  let release = () => {};
  const wait = options.delayed
    ? new Promise<void>((resolve) => {
        release = resolve;
      })
    : Promise.resolve();
  const list = vi.fn(async () => ({ code: 0, data: { items: added ? [human, other, mine] : [human, other] } }));
  const create = vi.fn(async () => {
    await wait;
    added = true;
    return { code: 0, data: { reaction_id: "mine" } };
  });
  const remove = vi.fn(async () => ({ code: 0 }));
  const reply = vi.fn(async (_req: unknown) => ({
    code: options.failure ? 1 : 0,
    data: { message_id: "om_receipt", create_time: "2000" },
  }));
  const collaborate = vi.fn(async () => "查询结束");
  const bridge = new FeishuBridge({
    config,
    dataDir,
    collaborate,
    isHostOwner: () => false,
    isAlertMessage: () => !!options.alert,
    sessionIngress: { listDeliveries: async () => [] } as never,
  });
  const internal = bridge as unknown as { channel: unknown; handleMessage(m: FeishuMessage): Promise<void> };
  internal.channel = {
    rawClient: { im: { v1: { messageReaction: { list, create, delete: remove }, message: { reply } } } },
  };
  const send = (changes: Partial<FeishuMessage> = {}) =>
    internal.handleMessage({
      senderKind: "user",
      senderId: "ou_example",
      chatId: "oc_example",
      messageId: "om_example",
      chatType: "group",
      content: "查一下",
      mentionedBot: true,
      ...changes,
    });
  return { send, create, list, remove, reply, release, collaborate };
}

it("starts OnIt before inference, posts once and cleans only our own reaction", async () => {
  const f = setup();
  await f.send({ threadId: "om_thread" });
  await vi.waitFor(() => expect(f.remove).toHaveBeenCalledOnce());
  expect(f.list.mock.invocationCallOrder[0]).toBeLessThan(f.collaborate.mock.invocationCallOrder[0]!);
  expect(f.create).toHaveBeenCalledWith({
    path: { message_id: "om_example" },
    data: { reaction_type: { emoji_type: "OnIt" } },
  });
  expect(f.reply).toHaveBeenCalledOnce();
  expect(f.remove).toHaveBeenCalledWith({ path: { message_id: "om_example", reaction_id: "mine" } });
});
it("does not block a reply on the reaction, even when cleanup must wait", async () => {
  const f = setup({ delayed: true });
  await f.send();
  expect(f.reply).toHaveBeenCalledOnce();
  expect(f.remove).not.toHaveBeenCalled();
  f.release();
  await vi.waitFor(() => expect(f.remove).toHaveBeenCalledOnce());
});
it("cleans up on delivery errors and tolerates reaction outages", async () => {
  const f = setup({ failure: true });
  await expect(f.send()).rejects.toThrow();
  await vi.waitFor(() => expect(f.remove).toHaveBeenCalledOnce());
  const second = setup();
  second.create.mockRejectedValueOnce(Error("offline"));
  await second.send();
  expect(second.reply).toHaveBeenCalledOnce();
});
it.each(["dm", "alert", "bot", "unmentioned"])("leaves %s reactions alone", async (variant) => {
  const f = setup({ alert: variant === "alert" });
  await f.send(
    variant === "dm"
      ? { chatType: "p2p" }
      : variant === "bot"
        ? { senderKind: "bot" }
        : variant === "unmentioned"
          ? { mentionedBot: false }
          : {},
  );
  expect(f.list).not.toHaveBeenCalled();
});
