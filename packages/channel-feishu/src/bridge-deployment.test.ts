import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { defaultConfig } from "@codebridge/core";
import { FeishuBridge, type FeishuMessage } from "./bridge.js";
it("handles deployment before agent submission and gates new tasks during maintenance", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-deploy-"));
  try {
    const hook = vi.fn(async (message: FeishuMessage) => message.content === "发布状态" ? "正在发布" : undefined);
    const instance = new FeishuBridge({ config: defaultConfig(), dataDir: dir, onDeploymentMessage: hook, isMaintenance: () => true });
    const bridge = instance as unknown as {
      handleMessage(message: FeishuMessage): Promise<void>;
      submitAndStream(message: FeishuMessage, prompt: string, topic: undefined): Promise<void>;
      sendMarkdown: ReturnType<typeof vi.fn>;
      streamAgentReply: ReturnType<typeof vi.fn>;
    };
    bridge.sendMarkdown = vi.fn(async () => {}); bridge.streamAgentReply = vi.fn(async () => {});
    const message = { messageId: "om_1", chatId: "oc_1", senderId: "ou_1", chatType: "p2p" as const, content: "发布状态" };
    await bridge.handleMessage(message);
    expect(hook).toHaveBeenCalledWith(message);
    expect(bridge.sendMarkdown).toHaveBeenCalledWith("oc_1", "正在发布", "om_1");
    await bridge.submitAndStream({ ...message, content: "改代码" }, "改代码", undefined);
    expect(bridge.sendMarkdown.mock.calls.at(-1)?.[1]).toContain("请发布完成后重发");
    expect(bridge.streamAgentReply).not.toHaveBeenCalled();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it("waits for pre-admission and chat delivery, including rejected sends", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-inbound-"));
  const sdk = await import("@larksuiteoapi/node-sdk");
  const callbacks = new Map<string, (message: object) => void>();
  const create = vi.spyOn(sdk,"createLarkChannel").mockReturnValueOnce({
    botIdentity: { name:"fixture" }, dispatcher: { register:vi.fn() },
    on: (event:string, callback:(msg:object)=>void) => callbacks.set(event,callback),
    connect:vi.fn(), disconnect:vi.fn(), updatePolicy:vi.fn(),
  } as never);
  let finish!: () => void;
  let sealed = false;
  const hook = vi.fn(async (): Promise<string | undefined> => "准备中");
  const log = vi.fn();
  const bridge = new FeishuBridge({config:defaultConfig(), dataDir, isSealed:()=>sealed,
    isHostOwner: id => id === "ou_example", onDeploymentMessage:hook, onLog:log});
  const send = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  Object.assign(bridge,{sendMarkdown:send});
  try {
    await bridge.connect();
    const message = {messageId:"om_example",chatId:"oc_example",chatType:"p2p",senderId:"ou_example",
      raw:{sender:{sender_type:"user",sender_id:{open_id:"ou_example"}}},rawContentType:"text",
      content:"发布状态",mentionedBot:false};
    callbacks.get("message")!(message);
    expect(bridge.hasPendingWork).toBe(true);
    await vi.waitFor(() => expect(send, JSON.stringify(log.mock.calls)).toHaveBeenCalledTimes(1));
    expect(bridge.hasPendingWork).toBe(true);
    finish();
    await vi.waitFor(() => expect(bridge.hasPendingWork).toBe(false));
    send.mockRejectedValueOnce(new Error("synthetic interrupt"));
    callbacks.get("message")!({...message,messageId:"om_second"});
    await vi.waitFor(() => expect(bridge.hasPendingWork).toBe(false));
    expect(hook).toHaveBeenCalledTimes(2);

    // Ordinary submissions outlive routing. Hold both admission and its error reply.
    let fail!: (error: Error) => void;
    const pending = new Promise<void>((_, reject) => { fail = reject; });
    const submit = vi.fn(() => pending);
    Object.assign(bridge, {submitAndStream:submit});
    hook.mockResolvedValueOnce(undefined);
    send.mockImplementationOnce(()=>new Promise<void>(resolve=>{finish=resolve;}));
    callbacks.get("message")!({...message,messageId:"om_chat",content:"hello"});
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(bridge.hasPendingWork).toBe(true);
    fail(new Error("admission interrupted"));
    await vi.waitFor(()=>expect(send).toHaveBeenCalledTimes(3));
    expect(bridge.hasPendingWork).toBe(true);
    finish();
    await vi.waitFor(()=>expect(bridge.hasPendingWork).toBe(false));
    sealed = true;
    callbacks.get("message")!({...message,messageId:"om_third"});
    await vi.waitFor(() => expect(bridge.hasPendingWork).toBe(false));
    expect(hook).toHaveBeenCalledTimes(3);
  } finally {
    finish?.();
    await bridge.disconnect();
    create.mockRestore();
    fs.rmSync(dataDir,{recursive:true,force:true});
  }
});
