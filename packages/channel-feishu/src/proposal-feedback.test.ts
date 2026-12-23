import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { defaultConfig, type ChannelSessionIngress } from "@codebridge/core";
import { FeishuBridge } from "./bridge.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function fixture(isPrivate = false) {
  vi.useFakeTimers();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "proposal-feedback-"));
  const sdk = await import("@larksuiteoapi/node-sdk");
  const handlers = new Map<string, (event: unknown) => unknown>();
  const text = "已更新本群授权。";
  const received = (content: string, buttons = false) => ({
    code: 0,
    data: {
      items: [
        {
          message_id: "om_card",
          msg_type: "interactive",
          body: {
            content: JSON.stringify({
              elements: [
                { tag: "div", text: { tag: "lark_md", content } },
                ...(buttons ? [{ tag: "action", actions: [{ tag: "button" }] }] : []),
              ],
            }),
          },
        },
      ],
    },
  });
  const patch = vi.fn(async (_request: unknown) => ({ code: 0 }));
  const get = vi.fn(async (_request: unknown) => received(text));
  const reply = vi.fn(async (_request: unknown) => ({ code: 0, data: { message_id: "om_receipt" } }));
  const channel = {
    dispatcher: { register: vi.fn() },
    rawClient: {
      request: (req: { method: string }) => (req.method === "PATCH" ? patch(req) : get(req)),
      im: { v1: { message: { patch, get, reply } } },
    },
    on: (name: string, handler: (event: unknown) => unknown) => handlers.set(name, handler),
    connect: vi.fn(),
    disconnect: vi.fn(),
  };
  vi.spyOn(sdk, "createLarkChannel").mockReturnValue(channel as never);
  const result = {
    ids: ["om_card"],
    source: "om_source",
    thread: true,
    text,
    private: isPrivate,
    proposalId: "example",
  };
  const handleCard = vi.fn(async () => result);
  const onLog = vi.fn();
  const bridge = new FeishuBridge({
    config: defaultConfig(),
    dataDir: root,
    handleCard,
    onLog,
    sessionIngress: { listDeliveries: async () => [] } as unknown as ChannelSessionIngress,
  });
  cleanups.push(async () => {
    await bridge.disconnect();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await bridge.connect();
  const click = () =>
    handlers.get("cardAction")!({
      operator: { openId: "ou_example" },
      chatId: "oc_example",
      messageId: "om_card",
      action: { value: { kind: "group_proposal", decision: "confirm" } },
    });
  return { bridge, click, handleCard, onLog, text, received, get, reply, patch };
}

it("acknowledges the SDK before waiting for the approval result", async () => {
  const f = await fixture();
  expect(f.click()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(20000);
  expect(f.patch).toHaveBeenCalledTimes(1);
  expect(f.get).toHaveBeenCalled();
  expect(f.reply).not.toHaveBeenCalled();
});
it("repairs a preview restored after a successful initial read without replaying the action", async () => {
  const f = await fixture();
  f.get.mockResolvedValueOnce(f.received(f.text)).mockResolvedValueOnce(f.received("旧预览", true));
  f.click();
  await vi.advanceTimersByTimeAsync(30000);
  expect(f.handleCard).toHaveBeenCalledTimes(1);
  expect(f.patch).toHaveBeenCalledTimes(2);
  expect(f.reply).not.toHaveBeenCalled();
});
it.each(["stale", "buttons", "error", "unreadable", "private"])(
  "delivers one scoped receipt for %s",
  async (mode) => {
    const f = await fixture(mode === "private");
    if (mode === "error") f.patch.mockRejectedValue(new Error("private-example"));
    if (mode === "unreadable") f.get.mockRejectedValue(new Error("private-example"));
    if (mode !== "unreadable") f.get.mockResolvedValue(f.received(mode === "buttons" ? f.text : "旧预览", true));
    f.click();
    await vi.advanceTimersByTimeAsync(30000);
    expect(f.handleCard).toHaveBeenCalledTimes(1);
    expect(f.patch.mock.calls.length).toBeLessThanOrEqual(3);
    expect(f.reply).toHaveBeenCalledTimes(1);
    expect(f.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        path: { message_id: "om_source" },
        data: expect.objectContaining({
          reply_in_thread: true,
          uuid: expect.stringMatching(/^[a-f0-9]{32}$/),
          content: expect.stringContaining(f.text),
        }),
      }),
    );
    expect(JSON.stringify([f.reply.mock.calls, f.onLog.mock.calls])).not.toMatch(/private-example|旧预览/);
  },
);

it("uses the same reply UUID after an uncertain send and deduplicates repeated outcomes", async () => {
  const f = await fixture(true);
  f.reply.mockRejectedValueOnce(new Error("network failure"));
  f.click();
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.reply).toHaveBeenCalledTimes(2);
  expect(f.reply.mock.calls[0]).toEqual(f.reply.mock.calls[1]);
  expect(f.handleCard).toHaveBeenCalledTimes(1);
  f.click();
  await vi.advanceTimersByTimeAsync(20000);
  expect(f.reply).toHaveBeenCalledTimes(2);
});
it("does not send a fallback for an unaccepted callback", async () => {
  const f = await fixture();
  f.handleCard.mockResolvedValueOnce(undefined as never);
  f.click();
  await vi.advanceTimersByTimeAsync(30000);
  expect(f.patch).not.toHaveBeenCalled();
  expect(f.reply).not.toHaveBeenCalled();
});
it("accepts a verified update even when PATCH lost its response", async () => {
  const f = await fixture();
  f.patch.mockRejectedValueOnce(new Error("timeout"));
  f.click();
  await vi.advanceTimersByTimeAsync(20000);
  expect(f.get).toHaveBeenCalledTimes(2);
  expect(f.reply).not.toHaveBeenCalled();
});

it("stops checking a card when its channel disconnects", async () => {
  const f = await fixture();
  f.click();
  await vi.advanceTimersByTimeAsync(500);
  expect(f.get).toHaveBeenCalledTimes(1);
  await f.bridge.disconnect();
  await vi.advanceTimersByTimeAsync(20000);
  expect(f.get).toHaveBeenCalledTimes(1);
  expect(f.reply).not.toHaveBeenCalled();
});

it("serializes concurrent private outcomes into one public receipt", async () => {
  const f = await fixture(true);
  f.click();
  f.click();
  await vi.advanceTimersByTimeAsync(20000);
  expect(f.reply).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(f.reply.mock.calls)).toContain(f.text);
  expect(JSON.stringify(f.reply.mock.calls)).not.toContain("om_card");
});
