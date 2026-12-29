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
  const click = (duration?: string) =>
    handlers.get("cardAction")!({
      operator: { openId: "ou_example" },
      chatId: "oc_example",
      messageId: "om_card",
      raw: {action:{form_value:duration ? {duration} : undefined}},
      action: { value: { kind: "group_proposal", decision: "confirm" }, option:duration },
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

it("verifies the new receipt with retained scope and no private payload, even after a late stale update", async () => {
  const f = await fixture();
  const create = vi.fn(async (_req: unknown) => ({code:0,data:{message_id:"om_card",create_time:"3000"}}));
  const channel = (f.bridge as unknown as { channel: { rawClient: { im: { v1: { message: { create: typeof create } } } } } }).channel;
  channel.rawClient.im.v1.message.create = create;
  await f.bridge.sendProposalCard("ou_example", "private-only", {
    kind:"group_proposal",proposalId:"a".repeat(24),token:"one-time",
    view:{ kind:"approval",fields:[["环境","测试环境"],["影响范围","1 条"]], sections:[["操作内容","private-only"]] },
  });
  let n = 0;
  f.get.mockImplementation(async () => {
    const result = f.received(f.text);
    const request = f.patch.mock.calls.at(-1)![0] as {data:{content:string}};
    const card = JSON.parse(request.data.content);
    if (++n === 2) card.elements[0].fields[0].text.content = "过期的字段";
    result.data.items[0]!.body.content = JSON.stringify(card);
    return result;
  });
  f.click();
  await vi.advanceTimersByTimeAsync(30000);
  expect(f.patch).toHaveBeenCalledTimes(2);
  expect(f.reply).not.toHaveBeenCalled();
  const updates = JSON.stringify(f.patch.mock.calls);
  expect(updates).toContain("测试环境");
  expect(updates).not.toMatch(/private-only|button|one-time/);
  expect(f.handleCard).toHaveBeenCalledOnce();
});

it("uses a single reply action row and keeps the approved public message on the final card", async () => {
  const f = await fixture();
  const create = vi.fn(async (_req: unknown) => ({code:0,data:{message_id:"om_preview",chat_id:"oc_private"}}));
  const channel = (f.bridge as unknown as { channel: { rawClient: { im: { v1: { message: { create: typeof create } } } } } }).channel;
  channel.rawClient.im.v1.message.create = create;
  const choices = ["发送并结案","仅结案","取消"].map((label,i) => ({
    label,value:{kind:"case_choice" as const,token:"opaque-"+i},
  }));
  await f.bridge.sendCaseChoices("ou_example", "fallback", choices, {
    kind:"reply", fields:[["目标群","示例群"],["原提问人","示例成员"]],
    summary:"请重新尝试。",sections:[["回群正文","请重新尝试。"]],
  });
  const content = JSON.parse((create.mock.calls[0]![0] as {data:{content:string}}).data.content);
  expect(content.elements.at(-1).actions.map((v:{value:unknown})=>v.value)).toEqual(choices.map(c=>c.value));
  await f.bridge.updateProposalCards(["om_preview"], "已反馈至原群并结案。");
  const done = JSON.parse((f.patch.mock.calls[0]![0] as {data:{content:string}}).data.content);
  expect(done.header.template).toBe("green");
  expect(JSON.stringify(done)).toContain("请重新尝试。");
  expect(JSON.stringify(done)).not.toMatch(/opaque|button|actions/);
});

it("forwards the native option and raw form separately and rejects residual selectors",async()=>{
  const f=await fixture();
  const old=f.received(f.text);
  old.data.items[0]!.body.content=JSON.stringify({elements:[{tag:"div",text:{tag:"lark_md",content:f.text},child:{tag:"select_static"}}]});
  f.get.mockResolvedValueOnce(old);
  f.click("7d");
  expect(f.handleCard).toHaveBeenCalledWith(expect.objectContaining({option:"7d",formValue:{duration:"7d"}}));
  await vi.advanceTimersByTimeAsync(30000);
  expect(f.get.mock.calls.length).toBeGreaterThan(1);
});

it("repairs late access form restoration independently of the original topic receipt",async()=>{
  const f=await fixture();
  const cardText="已批准（1 小时），已完成查询。";
  const old=f.received(cardText);
  old.data.items[0]!.body.content=JSON.stringify({elements:[{tag:"div",text:{content:cardText},child:{tag:"form"}}]});
  f.get.mockResolvedValue(f.received(cardText)).mockResolvedValueOnce(f.received(cardText)).mockResolvedValueOnce(old);
  const outcome={source:"om_source",thread:true,private:true,ids:["om_card"],text:"核查结果",cardText,proposalId:"access"};
  const sent=f.bridge.deliverProposalResult(outcome);
  await vi.advanceTimersByTimeAsync(30000);
  await sent;
  expect(f.patch).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(f.patch.mock.calls)).toContain(cardText);
  expect(f.reply).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(f.reply.mock.calls)).not.toContain(cardText);
});
