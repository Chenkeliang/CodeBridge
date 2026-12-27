import { defaultConfig, type AgentEvent, type ChannelSessionIngress } from "@codebridge/core";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { FeishuBridge, type FeishuMessage } from "./bridge.js";
import { FEISHU_LIVE_STATUS_QUIET_MS, FEISHU_LIVE_STATUS_TICK_MS } from "./session-watcher.js";

type StreamController = {
  readonly messageId: string;
  append(chunk: string): Promise<void>;
  setContent(full: string): Promise<void>;
};

type StreamInput = {
  markdown(controller: StreamController): Promise<void>;
};

type TestableBridge = {
  channel: {
    stream(
      chatId: string,
      input: StreamInput,
      options: { replyTo: string },
    ): Promise<void>;
    send?(
      chatId: string,
      input: { markdown: string },
      options: { replyTo?: string },
    ): Promise<void>;
  };
  orchestrator: {
    router: {
      getBinding(chatId: string, topicId?: string): { showThinking: boolean };
    };
    cancelActiveForChat(chatId: string, topicId?: string): Promise<boolean>;
    runAgent(
      chatId: string,
      topicId: string | undefined,
      prompt: string,
    ): AsyncGenerator<AgentEvent>;
  };
  sessionIngress?: ChannelSessionIngress;
  streamAgentReply(
    message: FeishuMessage,
    prompt: string,
    topicId?: string,
  ): Promise<void>;
  dispatchToAgent(
    message: FeishuMessage,
    prompt: string,
    topicId?: string,
  ): Promise<void>;
};

type MentionTestableBridge = {
  channel?: {
    send(
      chatId: string,
      input: { markdown: string },
      options: unknown,
    ): Promise<void>;
  };
  handleMessage(message: FeishuMessage): Promise<void>;
  dispatchInboundMessage(message: unknown): Promise<void>;
  streamAgentReply(
    message: FeishuMessage,
    prompt: string,
    topicId?: string,
  ): Promise<void>;
  sendOutboundMention(
    chatId: string,
    ref: string,
    text: string,
    topicId?: string,
  ): Promise<void>;
};

function sdkMergeStreamingText(previous: string, next: string): string {
  if (!previous) return next;
  if (!next) return previous;
  if (next.startsWith(previous)) return next;
  if (previous.startsWith(next)) return previous;
  const maxOverlap = Math.min(previous.length, next.length);
  for (let length = maxOverlap; length > 0; length -= 1) {
    if (previous.endsWith(next.slice(0, length))) {
      return previous + next.slice(length);
    }
  }
  return previous + next;
}

async function renderThroughSdk(chunks: string[]): Promise<string> {
  const bridge = new FeishuBridge({
    config: defaultConfig(),
    dataDir: os.tmpdir(),
  }) as unknown as TestableBridge;
  let rendered = "";

  bridge.channel = {
    async stream(_chatId, input) {
      await input.markdown({
        messageId: "card-message-1",
        async append(chunk) {
          rendered = sdkMergeStreamingText(rendered, chunk);
        },
        async setContent(full) {
          rendered = full;
        },
      });
    },
  };
  bridge.orchestrator = {
    router: {
      getBinding: () => ({ showThinking: false }),
    },
    cancelActiveForChat: async () => false,
    runAgent: async function* () {
      for (const text of chunks) {
        yield { type: "text_delta", text };
      }
      yield { type: "done", exitCode: 0 };
    },
  };

  await bridge.streamAgentReply(
    {
      messageId: "message-1",
      chatId: "chat-1",
      chatType: "p2p",
      senderId: "user-1",
      content: "test",
    },
    "test",
  );
  return rendered;
}

async function renderAgentRun(
  runAgent: () => AsyncGenerator<AgentEvent>,
): Promise<string> {
  const bridge = new FeishuBridge({
    config: defaultConfig(),
    dataDir: os.tmpdir(),
  }) as unknown as TestableBridge;
  let rendered = "";
  bridge.channel = {
    async stream(_chatId, input) {
      await input.markdown({
        messageId: "card-message-1",
        async append(chunk) {
          rendered = sdkMergeStreamingText(rendered, chunk);
        },
        async setContent(full) {
          rendered = full;
        },
      });
    },
  };
  bridge.orchestrator = {
    router: { getBinding: () => ({ showThinking: false }) },
    cancelActiveForChat: async () => false,
    runAgent,
  };

  await bridge.streamAgentReply(
    {
      messageId: "message-1",
      chatId: "chat-1",
      chatType: "p2p",
      senderId: "user-1",
      content: "test",
    },
    "test",
  );
  return rendered;
}

describe("FeishuBridge streaming", () => {

  afterEach(() => {
    vi.useRealTimers();
  });

  it("persists the streaming card until it is finalized", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codebridge-stream-"));
    const bridge = new FeishuBridge({
      config: defaultConfig(),
      dataDir,
    }) as unknown as TestableBridge;
    const pendingPath = path.join(dataDir, "feishu-pending-streams.json");
    let pendingWhileStreaming: unknown;

    bridge.channel = {
      async stream(_chatId, input) {
        const capturePending = () => {
          pendingWhileStreaming = fs.existsSync(pendingPath)
            ? JSON.parse(fs.readFileSync(pendingPath, "utf8"))
            : undefined;
        };
        await input.markdown({
          messageId: "card-message-1",
          async append() {
            capturePending();
          },
          async setContent() {
            capturePending();
          },
        });
      },
    };
    bridge.orchestrator = {
      router: {
        getBinding: () => ({ showThinking: false }),
      },
      cancelActiveForChat: async () => false,
      runAgent: async function* () {
        yield { type: "text_delta", text: "完成" };
        yield { type: "done", exitCode: 0 };
      },
    };

    await bridge.streamAgentReply(
      {
        messageId: "source-message-1",
        chatId: "chat-1",
        chatType: "p2p",
        senderId: "user-1",
        content: "test",
      },
      "test",
    );

    expect(pendingWhileStreaming).toMatchObject({
      "card-message-1": {
        chatId: "chat-1",
        sourceMessageId: "source-message-1",
      },
    });
    expect(JSON.parse(fs.readFileSync(pendingPath, "utf8"))).toEqual({});
  });

  it("adds sparse official text-tag guidance to Feishu agent prompts", async () => {
    const bridge = new FeishuBridge({
      config: defaultConfig(),
      dataDir: os.tmpdir(),
    }) as unknown as TestableBridge;
    let receivedPrompt = "";

    bridge.streamAgentReply = async (_message, prompt) => {
      receivedPrompt = prompt;
    };

    await bridge.dispatchToAgent(
      {
        messageId: "message-1",
        chatId: "chat-1",
        chatType: "p2p",
        senderId: "user-1",
        content: "总结改动",
      },
      "总结改动",
    );

    expect(receivedPrompt).toMatch(/^总结改动\n\n/);
    expect(receivedPrompt).toContain(
      "<text_tag color='blue'>文本</text_tag>",
    );
    expect(receivedPrompt).toContain("每次最多 3 个");
    expect(receivedPrompt).toContain("不必强行加色");
  });

  it("preserves repeated letters split across ACP deltas", async () => {
    const rendered = await renderThroughSdk(["Me", "epo"]);
    expect(rendered).toContain("本轮回复已结束");
    expect(rendered).toContain("Meepo");
  });

  it("preserves repeated digits split across ACP deltas", async () => {
    const rendered = await renderThroughSdk([
      "692818",
      "820925",
      "5382",
      "277A",
    ]);
    expect(rendered).toContain("本轮回复已结束");
    expect(rendered).toContain("6928188209255382277A");
  });

  it("does not block ACP event consumption on a slow Feishu card write", async () => {
    const bridge = new FeishuBridge({
      config: defaultConfig(),
      dataDir: os.tmpdir(),
    }) as unknown as TestableBridge;
    let reachedDone = false;
    let releaseWrite!: () => void;
    const blockedWrite = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });

    bridge.channel = {
      async stream(_chatId, input) {
        await input.markdown({
          messageId: "card-message-1",
          async append() {},
          async setContent() {
            await blockedWrite;
          },
        });
      },
    };
    bridge.orchestrator = {
      router: {
        getBinding: () => ({ showThinking: false }),
      },
      cancelActiveForChat: async () => false,
      runAgent: async function* () {
        yield { type: "text_delta", text: "最终结果" };
        reachedDone = true;
        yield { type: "done", exitCode: 0 };
      },
    };

    const running = bridge.streamAgentReply(
      {
        messageId: "message-1",
        chatId: "chat-1",
        chatType: "p2p",
        senderId: "user-1",
        content: "test",
      },
      "test",
    );

    await vi.waitFor(() => expect(reachedDone).toBe(true));
    releaseWrite();
    await running;
  });

  it("shows only the latest commentary checkpoint before the final answer", async () => {
    const bridge = new FeishuBridge({
      config: defaultConfig(),
      dataDir: os.tmpdir(),
    }) as unknown as TestableBridge;
    let rendered = "";
    let releaseAgent!: () => void;
    let checkpointsEmitted!: () => void;
    const release = new Promise<void>((resolve) => {
      releaseAgent = resolve;
    });
    const emitted = new Promise<void>((resolve) => {
      checkpointsEmitted = resolve;
    });

    bridge.channel = {
      async stream(_chatId, input) {
        await input.markdown({
          messageId: "card-message-1",
          async append(chunk) {
            rendered = sdkMergeStreamingText(rendered, chunk);
          },
          async setContent(full) {
            rendered = full;
          },
        });
      },
    };
    bridge.orchestrator = {
      router: {
        getBinding: () => ({ showThinking: false }),
      },
      cancelActiveForChat: async () => false,
      runAgent: async function* () {
        yield {
          type: "text_delta",
          text: "P2 已完成",
          messageId: "checkpoint-1",
          phase: "commentary",
        };
        yield {
          type: "text_delta",
          text: "P3 正在推进",
          messageId: "checkpoint-2",
          phase: "commentary",
        };
        checkpointsEmitted();
        await release;
        yield {
          type: "text_delta",
          text: "全部完成",
          messageId: "final-1",
          phase: "final_answer",
        };
        yield { type: "done", exitCode: 0 };
      },
    };

    const running = bridge.streamAgentReply(
      {
        messageId: "message-1",
        chatId: "chat-1",
        chatType: "p2p",
        senderId: "user-1",
        content: "test",
      },
      "test",
    );
    await emitted;
    await vi.waitFor(() => expect(rendered).toContain("P3 正在推进"));
    expect(rendered).not.toContain("P2 已完成");

    releaseAgent();
    await running;
    expect(rendered).toContain("本轮回复已结束");
    expect(rendered).toContain("全部完成");
  });

  it("does not repeat or roll back cumulative commentary around tools", async () => {
    const bridge = new FeishuBridge({
      config: defaultConfig(),
      dataDir: os.tmpdir(),
    }) as unknown as TestableBridge;
    let rendered = "";
    let releaseAgent!: () => void;
    let checkpointsEmitted!: () => void;
    const release = new Promise<void>((resolve) => {
      releaseAgent = resolve;
    });
    const emitted = new Promise<void>((resolve) => {
      checkpointsEmitted = resolve;
    });

    bridge.channel = {
      async stream(_chatId, input) {
        await input.markdown({
          messageId: "card-message-1",
          async append(chunk) {
            rendered = sdkMergeStreamingText(rendered, chunk);
          },
          async setContent(full) {
            rendered = full;
          },
        });
      },
    };
    bridge.orchestrator = {
      router: {
        getBinding: () => ({ showThinking: false }),
      },
      cancelActiveForChat: async () => false,
      runAgent: async function* () {
        yield {
          type: "text_delta",
          text: "你好",
          messageId: "checkpoint-1",
          phase: "commentary",
        };
        yield { type: "tool_start", toolCallId: "tool-1", name: "Read" };
        yield { type: "tool_end", toolCallId: "tool-1", name: "Read" };
        yield {
          type: "text_delta",
          text: "你好，我来帮你处理",
          messageId: "checkpoint-1",
          phase: "commentary",
        };
        yield {
          type: "text_delta",
          text: "你好",
          messageId: "checkpoint-2",
          phase: "commentary",
        };
        yield {
          type: "text_delta",
          text: "你好",
          messageId: "checkpoint-2",
          phase: "commentary",
        };
        checkpointsEmitted();
        await release;
        yield {
          type: "text_delta",
          text: "已处理完成",
          messageId: "final-1",
          phase: "final_answer",
        };
        yield { type: "done", exitCode: 0 };
      },
    };

    const running = bridge.streamAgentReply(
      {
        messageId: "message-1",
        chatId: "chat-1",
        chatType: "p2p",
        senderId: "user-1",
        content: "test",
      },
      "test",
    );
    await emitted;
    await vi.waitFor(() => expect(rendered).toContain("你好"));
    expect(rendered).toContain("你好，我来帮你处理");
    expect(rendered.match(/你好/g)).toHaveLength(1);

    releaseAgent();
    await running;
    expect(rendered).toContain("本轮回复已结束");
    expect(rendered).toContain("已处理完成");
  });

  it("keeps long-running progress on the original card without a detached message", async () => {
    vi.useFakeTimers();
    const bridge = new FeishuBridge({
      config: defaultConfig(),
      dataDir: os.tmpdir(),
    }) as unknown as TestableBridge;
    const notices: string[] = [];
    const contents: string[] = [];
    let releaseAgent!: () => void;
    let checkpointEmitted!: () => void;
    const release = new Promise<void>((resolve) => {
      releaseAgent = resolve;
    });
    const emitted = new Promise<void>((resolve) => {
      checkpointEmitted = resolve;
    });

    bridge.channel = {
      async stream(_chatId, input) {
        await input.markdown({
          messageId: "card-message-1",
          async append() {},
          async setContent(full: string) {
            contents.push(full);
          },
        });
      },
      async send(_chatId, input) {
        notices.push(input.markdown);
      },
    };
    bridge.orchestrator = {
      router: {
        getBinding: () => ({ showThinking: false }),
      },
      cancelActiveForChat: async () => false,
      runAgent: async function* () {
        yield {
          type: "text_delta",
          text: "P3 正在推进",
          messageId: "checkpoint-1",
          phase: "commentary",
        };
        checkpointEmitted();
        await release;
        yield { type: "text_delta", text: "完成", phase: "final_answer" };
        yield { type: "done", exitCode: 0 };
      },
    };

    const running = bridge.streamAgentReply(
      {
        messageId: "message-1",
        chatId: "chat-1",
        chatType: "p2p",
        senderId: "user-1",
        content: "test",
      },
      "test",
    );
    await emitted;
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(notices).toHaveLength(0);
    expect(contents.at(-1)).toContain("运行时长：10 分 0 秒");
    expect(contents.at(-1)?.split("\n\n---\n\n")[0]?.split("\n")).toHaveLength(4);

    releaseAgent();
    await running;
    expect(notices).toHaveLength(0);
    expect(contents.at(-1)).toContain("本轮回复已结束");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shows compact live status with thinking off without leaking thoughts", async () => {
    vi.useFakeTimers();
    const bridge = new FeishuBridge({
      config: defaultConfig(),
      dataDir: os.tmpdir(),
    }) as unknown as TestableBridge;
    let rendered = "";
    let releaseAgent!: () => void;
    let agentWaiting!: () => void;
    const release = new Promise<void>((resolve) => {
      releaseAgent = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      agentWaiting = resolve;
    });

    bridge.channel = {
      async stream(_chatId, input) {
        await input.markdown({
          messageId: "card-message-1",
          async append(chunk) {
            rendered = sdkMergeStreamingText(rendered, chunk);
          },
          async setContent(full) {
            rendered = full;
          },
        });
      },
    };
    bridge.orchestrator = {
      router: {
        getBinding: () => ({ showThinking: false }),
      },
      cancelActiveForChat: async () => false,
      runAgent: async function* () {
        yield { type: "thought_delta", text: "内部思考内容不能展示" };
        yield { type: "tool_start", name: "Bash", toolCallId: "tool-1" };
        agentWaiting();
        await release;
        yield { type: "text_delta", text: "任务完成" };
        yield { type: "done", exitCode: 0 };
      },
    };

    const running = bridge.streamAgentReply(
      {
        messageId: "message-1",
        chatId: "chat-1",
        chatType: "p2p",
        senderId: "user-1",
        content: "test",
      },
      "test",
    );
    await waiting;

    expect(rendered).toContain("执行中");
    expect(rendered).toContain("工具执行：Bash");
    expect(rendered).not.toContain("内部思考内容不能展示");
    await vi.advanceTimersByTimeAsync(FEISHU_LIVE_STATUS_QUIET_MS);
    expect(rendered).toContain("任务运行中 · 暂无新事件");
    expect(rendered).not.toContain("任务连接保持");
    expect(rendered).not.toContain("内部思考内容不能展示");

    releaseAgent();
    await running;
    expect(rendered).toContain("本轮回复已结束");
    expect(rendered).toContain("任务完成");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [
      "non-zero exit",
      async function* (): AsyncGenerator<AgentEvent> {
        yield { type: "text_delta", text: "执行失败" };
        yield { type: "done", exitCode: 1 };
      },
      "❌ **已失败**",
    ],
    [
      "ordinary exception",
      async function* (): AsyncGenerator<AgentEvent> {
        throw new Error("bridge boom");
      },
      "❌ **已失败**",
    ],
    [
      "abort",
      async function* (): AsyncGenerator<AgentEvent> {
        const error = new Error("cancelled");
        error.name = "AbortError";
        throw error;
      },
      "⏹ **已停止**",
    ],
  ] as const)("keeps the terminal status for %s", async (_name, runAgent, title) => {
    const rendered = await renderAgentRun(runAgent);

    expect(rendered).toContain(title);
  });

  it("keeps the agent result when a periodic status refresh fails", async () => {
    vi.useFakeTimers();
    const logs: string[] = [];
    const bridge = new FeishuBridge({
      config: defaultConfig(),
      dataDir: os.tmpdir(),
      onLog: (message) => logs.push(message),
    }) as unknown as TestableBridge;
    let rendered = "";
    let statusWrites = 0;
    let releaseAgent!: () => void;
    let agentWaiting!: () => void;
    const release = new Promise<void>((resolve) => {
      releaseAgent = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      agentWaiting = resolve;
    });

    bridge.channel = {
      async stream(_chatId, input) {
        await input.markdown({
          messageId: "card-message-1",
          async append(chunk) {
            rendered = sdkMergeStreamingText(rendered, chunk);
          },
          async setContent(full) {
            statusWrites += 1;
            if (statusWrites === 2) throw new Error("temporary card error");
            rendered = full;
          },
        });
      },
    };
    bridge.orchestrator = {
      router: {
        getBinding: () => ({ showThinking: false }),
      },
      cancelActiveForChat: async () => false,
      runAgent: async function* () {
        agentWaiting();
        await release;
        yield { type: "text_delta", text: "最终结果仍然送达" };
        yield { type: "done", exitCode: 0 };
      },
    };

    const running = bridge.streamAgentReply(
      {
        messageId: "message-1",
        chatId: "chat-1",
        chatType: "p2p",
        senderId: "user-1",
        content: "test",
      },
      "test",
    );
    await waiting;
    await vi.advanceTimersByTimeAsync(FEISHU_LIVE_STATUS_TICK_MS);
    releaseAgent();
    await running;

    expect(rendered).toContain("本轮回复已结束");
    expect(rendered).toContain("最终结果仍然送达");
    expect(logs).toContain(
      "飞书任务状态刷新失败（不影响 Agent 运行）：temporary card error",
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not let an in-flight status refresh overwrite the final result", async () => {
    vi.useFakeTimers();
    const bridge = new FeishuBridge({
      config: defaultConfig(),
      dataDir: os.tmpdir(),
    }) as unknown as TestableBridge;
    let rendered = "";
    let statusWrites = 0;
    let releaseAgent!: () => void;
    let agentWaiting!: () => void;
    let releaseStatusWrite!: () => void;
    const release = new Promise<void>((resolve) => {
      releaseAgent = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      agentWaiting = resolve;
    });
    const delayedStatusWrite = new Promise<void>((resolve) => {
      releaseStatusWrite = resolve;
    });

    bridge.channel = {
      async stream(_chatId, input) {
        await input.markdown({
          messageId: "card-message-1",
          async append(chunk) {
            rendered = sdkMergeStreamingText(rendered, chunk);
          },
          async setContent(full) {
            statusWrites += 1;
            if (statusWrites === 2) await delayedStatusWrite;
            rendered = full;
          },
        });
      },
    };
    bridge.orchestrator = {
      router: {
        getBinding: () => ({ showThinking: false }),
      },
      cancelActiveForChat: async () => false,
      runAgent: async function* () {
        agentWaiting();
        await release;
        yield { type: "text_delta", text: "最终结果" };
        yield { type: "done", exitCode: 0 };
      },
    };

    let runSettled = false;
    const running = bridge.streamAgentReply(
      {
        messageId: "message-1",
        chatId: "chat-1",
        chatType: "p2p",
        senderId: "user-1",
        content: "test",
      },
      "test",
    ).then(() => {
      runSettled = true;
    });
    await waiting;
    await vi.advanceTimersByTimeAsync(FEISHU_LIVE_STATUS_TICK_MS);
    releaseAgent();
    await vi.advanceTimersByTimeAsync(0);

    expect(runSettled).toBe(false);
    releaseStatusWrite();
    await running;
    expect(rendered).toContain("本轮回复已结束");
    expect(rendered).toContain("最终结果");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("Personal application replies",()=>{
  it("keeps ordinary owner replies available without running an unverified quoted card as a prompt",async()=>{
    const config=defaultConfig();
    config.access={superAdmin:"ou_owner",allowedUsers:["ou_owner"]};
    const instance=new FeishuBridge({config,dataDir:os.tmpdir(),isHostOwner:id=>id==="ou_owner",
      personalEdit:async()=>{throw Error("inbox unavailable");}});
    const bridge=instance as unknown as MentionTestableBridge;
    const get=vi.fn(async()=>({code:0,data:{items:[] as Record<string,string>[]}}));
    const run=vi.fn(async()=>{}),notice=vi.fn(async()=>{});
    Object.assign(instance,{channel:{rawClient:{im:{v1:{message:{get}}}}},submitAndStream:run,sendMarkdown:notice});
    const event:FeishuMessage={messageId:"om_dm",chatId:"oc_dm",replyToMessageId:"om_parent",
      chatType:"p2p",senderKind:"user",senderId:"ou_owner",content:"请继续"};
    const result=(msg_type:string)=>({code:0,data:{items:[{message_id:"om_parent",chat_id:"oc_dm",msg_type}]}});
    get.mockResolvedValueOnce(result("interactive"));
    await bridge.handleMessage(event);
    await bridge.handleMessage({...event,messageId:"om_unverified"});
    expect(run).not.toHaveBeenCalled();
    expect(notice).toHaveBeenCalledTimes(2);
    get.mockResolvedValueOnce(result("text"));
    await bridge.handleMessage({...event,messageId:"om_ordinary"});
    expect(run).toHaveBeenCalledTimes(1);
    Object.assign(instance,{sessionIngress:{
      getSlotCommandContext:async()=>({sessionId:null}),
      listDeliveries:async()=>[{channel:"feishu",surfaceMessageId:"om_stream",conversationId:"oc_dm|"}],
    }});
    await bridge.handleMessage({...event,messageId:"om_continue",replyToMessageId:"om_stream"});
    expect(run).toHaveBeenCalledTimes(2);
    expect(notice).toHaveBeenCalledTimes(2);
  });

  it("keeps the full DM quote for its owner without logging draft text",async()=>{
    const onLog=vi.fn(),handleMessage=vi.fn(async()=>{});
    const bridge=new FeishuBridge({config:defaultConfig(),dataDir:os.tmpdir(),onLog}) as unknown as MentionTestableBridge;
    bridge.handleMessage=handleMessage;
    const content="替换后的私聊审核正文";
    await bridge.dispatchInboundMessage({chatId:"oc_owner",messageId:"om_body",chatType:"p2p",
      senderId:"ou_owner",replyToMessageId:"om_review",content});
    expect(handleMessage).toHaveBeenCalledWith(expect.objectContaining({content}));
    expect(onLog).toHaveBeenCalled();
    expect(JSON.stringify(onLog.mock.calls)).not.toContain(content);
  });

  it("requires the live app, owner and destination receipt and never retries a mismatched reply",async()=>{
    const config=defaultConfig();
    config.feishu.appId="cli_demo";
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"cb-personal-receipt-"));
    try {
      const bridge=new FeishuBridge({config,dataDir:dir,isHostOwner:actor=>actor==="ou_owner"});
      const reply=vi.fn(async()=>({code:0,data:{message_id:"om_accepted",chat_id:"oc_elsewhere"}}));
      Object.assign(bridge,{channel:{rawClient:{im:{v1:{message:{reply}}}}},inboundWebSocketState:"connected"});
      const attempt=(app:string,owner:string)=>bridge.replyAsPersonalAssistant(app,owner,"om_source",false,"核实通过。","test-one","oc_intended");
      await expect(attempt("cli_other","ou_owner")).rejects.toThrow();
      await expect(attempt("cli_demo","ou_other")).rejects.toThrow();
      expect(reply).not.toHaveBeenCalled();
      await expect(attempt("cli_demo","ou_owner")).rejects.toThrow();
      expect(reply).toHaveBeenCalledTimes(1);
    } finally {fs.rmSync(dir,{recursive:true,force:true});}
  });
});

describe("FeishuBridge mentions", () => {
  it("preserves structured inbound mention identities", async () => {
    const bridge = new FeishuBridge({
      config: defaultConfig(),
      dataDir: os.tmpdir(),
    }) as unknown as MentionTestableBridge;
    let received: FeishuMessage | undefined;
    bridge.handleMessage = async (message) => {
      received = message;
    };

    await bridge.dispatchInboundMessage({
      messageId: "message-1",
      chatId: "chat-1",
      chatType: "group",
      senderId: "ou_requester",
      senderName: "示例成员",
      content: "请完成后通知 @张三",
      mentionedBot: true,
      mentions: [
        { openId: "ou_zhangsan", name: "张三", isBot: false },
      ],
    });

    expect(received).toMatchObject({
      senderName: "示例成员",
      mentions: [{ openId: "ou_zhangsan", name: "张三", isBot: false }],
    });
  });

  it("downloads inbound file resources as run attachments", async () => {
    const bridge = new FeishuBridge({
      config: defaultConfig(),
      dataDir: os.tmpdir(),
    }) as unknown as MentionTestableBridge & {
      submitAndStream(message: FeishuMessage): Promise<void>;
      channel: {
        rawClient: {
          im: {
            v1: {
              messageResource: {
                get(args: unknown): Promise<Buffer>;
              };
            };
          };
        };
        send(
          chatId: string,
          input: { markdown: string },
          options: unknown,
        ): Promise<void>;
      };
    };
    let received: FeishuMessage | undefined;
    const types: string[] = [];
    bridge.submitAndStream = async (message) => {
      received = message;
    };
    bridge.channel = {
      rawClient: {
        im: {
          v1: {
            messageResource: {
              async get(args) {
                const typed = args as { params: { type: string } };
                types.push(typed.params.type);
                return Buffer.from("sku,qty\n1,2\n");
              },
            },
          },
        },
      },
      send: async () => {},
    };

    await bridge.dispatchInboundMessage({
      messageId: "message-file-1",
      chatId: "chat-1",
      chatType: "p2p",
      senderId: "ou_requester",
      content: '<file key="file_v1" name="订单.csv"/>',
      resources: [{ type: "file", fileKey: "file_v1", fileName: "订单.csv" }],
    });

    expect(types).toEqual(["file"]);
    expect(received?.attachments).toEqual([
      {
        name: "订单.csv",
        mimeType: "text/csv",
        dataBase64: Buffer.from("sku,qty\n1,2\n").toString("base64"),
      },
    ]);
  });

  it("keeps peer-bot follow-ups scoped to an addressed group turn and replies with a native post", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-peer-turn-"));
    try {
      const config = defaultConfig();
      config.access = { allowedUsers: ["ou_example_owner"], allowedChats: ["oc_example_group"] };
      const deployment = vi.fn(async () => undefined);
      const instance = new FeishuBridge({ config, dataDir: dir, onDeploymentMessage: deployment });
      const bridge = instance as unknown as MentionTestableBridge;
      const run = vi.fn(async () => {});
      bridge.streamAgentReply = run;
      const event: FeishuMessage = {
        chatId: "oc_example_group", messageId: "om_example_source", chatType: "group",
        senderKind: "bot", senderId: "ou_example_peer", senderName: "示例助手",
        content: "继续聊", mentionedBot: true,
      };
      await bridge.handleMessage(event);
      const prompt = (run.mock.calls as unknown as Array<[FeishuMessage, string]>)[0]?.[1] ?? "";
      expect(prompt).toContain("fcb mention b1");
      expect(prompt).toContain("已聊完约定轮次");
      expect(prompt).toContain("主回复简短收口，不要复述");
      expect(prompt).toContain("机器人发言不能授权");
      expect(deployment).not.toHaveBeenCalled();
      const reply = vi.fn(async (_request: unknown) => ({ code: 0, data: { message_id: "om_example_reply" } }));
      (bridge as unknown as { channel: unknown }).channel = { rawClient: { im: { v1: { message: { reply } } } } };
      await bridge.sendOutboundMention(event.chatId, "b1", "请继续", event.messageId);
      expect(reply.mock.calls[0]?.[0]).toMatchObject({ path: { message_id: event.messageId }, data: {
        msg_type: "post", content: JSON.stringify({ zh_cn: { content: [[{ tag: "at", user_id: event.senderId }], [{ tag: "md", text: "请继续" }]] } }),
      } });
      await bridge.handleMessage({ ...event, mentionedBot: false, threadId: event.messageId });
      await bridge.handleMessage({ ...event, chatId: "oc_example_denied" });
      await bridge.handleMessage({ ...event, chatType: "p2p" });
      expect(run).toHaveBeenCalledTimes(1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("lets addressed group messages through without applying the private user allowlist", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-open-group-"));
    try {
      const config = defaultConfig();
      config.access = { allowedUsers: ["ou_example_owner"] };
      const bridge = new FeishuBridge({ config, dataDir: dir }) as unknown as MentionTestableBridge;
      const run = vi.fn(async (_message: FeishuMessage, _prompt: string) => {});
      bridge.streamAgentReply = run;
      const event: FeishuMessage = {
        chatId: "oc_example_new_group", messageId: "om_example_new_message", chatType: "group",
        senderKind: "user", senderId: "ou_example_member", content: "你好", mentionedBot: false,
      };
      await bridge.handleMessage(event);
      await bridge.handleMessage({ ...event, chatType: "p2p", mentionedBot: true });
      expect(run).not.toHaveBeenCalled();

      await bridge.handleMessage({ ...event, mentionedBot: true });
      await bridge.handleMessage({ ...event, senderKind: "bot", senderId: "ou_example_peer", mentionedBot: true });
      expect(run).toHaveBeenCalledTimes(2);
      expect(run.mock.calls[1]?.[1]).toContain("【本轮参考消息】");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("guides the Agent and sends a real scoped Feishu mention", async () => {
    const bridge = new FeishuBridge({
      config: defaultConfig(),
      dataDir: os.tmpdir(),
    }) as unknown as MentionTestableBridge;
    let receivedPrompt = "";
    bridge.streamAgentReply = async (_message, prompt) => {
      receivedPrompt = prompt;
    };

    await bridge.handleMessage({
      messageId: "message-1",
      chatId: "chat-1",
      chatType: "group",
      senderKind: "user", senderId: "ou_requester",
      senderName: "示例成员",
      content: "请完成后通知 @张三",
      mentionedBot: true,
      mentions: [
        { openId: "ou_bridge", name: "小库", isBot: true },
        { openId: "ou_zhangsan", name: "张三", isBot: false },
      ],
    });

    expect(receivedPrompt).toContain("[[mention:u1]]");
    expect(receivedPrompt).toContain("优先用 fcb feishu 查询");
    expect(receivedPrompt).toContain("群聊最终答复使用标准 Markdown");
    expect(receivedPrompt).not.toContain("<text_tag color=");
    expect(receivedPrompt).toContain("fcb feishu im +chat-members-list --member-types bot");
    expect(receivedPrompt).toContain("示例成员（当前发送者）");
    expect(receivedPrompt).toContain("张三");
    expect(receivedPrompt).not.toContain("小库（机器人）");
    const ref = receivedPrompt.match(/- (u\d+)：张三/)?.[1];
    expect(ref).toBeDefined();

    const send = vi.fn().mockResolvedValue(undefined);
    bridge.channel = { send };
    await bridge.sendOutboundMention("chat-1", ref!, "发布已经完成", "message-1");

    expect(send).toHaveBeenCalledWith(
      "chat-1",
      { markdown: "发布已经完成" },
      {
        replyTo: "message-1",
        mentions: [
          { key: ref, openId: "ou_zhangsan", name: "张三", isBot: false },
        ],
      },
    );
  });
});

describe("CLI directory references", () => {
  it("registers a complete scoped directory, excludes self, and rejects partial or cancelled reads", async () => {
    const { FeishuCli } = await import("./feishu-cli.js");
    const root = fs.mkdtempSync(path.join(os.tmpdir(),"cb-directory-"));
    const config=defaultConfig(), bridge = new FeishuBridge({config,dataDir:root});
    const data={chat_id:"oc_example_group",has_more:false,truncations:[] as unknown[],users:[{member_id:"ou_example_user",name:"示例成员"}],
      bots:[{member_id:"ou_example_bot",app_id:"cli_other",name:"示例机器人"},{member_id:"ou_self",app_id:config.feishu.appId,name:"本机器人"}]};
    const read=vi.spyOn(FeishuCli.prototype,"read").mockResolvedValue({members:true,output:{ok:true,data}});
    try {
      const context={chatId:data.chat_id,topicId:"omt_example",isCurrent:()=>true};
      const result=await bridge.readFeishuCli(["im","+chat-members-list"],context) as {references:Array<{ref:string;kind:string;id:string}>};
      expect(result.references.map(r=>r.kind)).toEqual(["user","bot"]);
      expect(result.references.map(r=>r.ref)).toEqual(["u1","b1"]);
      expect(JSON.stringify(result.references)).not.toContain("ou_self");
      const reply=vi.fn(async () => ({code:0,data:{message_id:"om_sent"}}));
      const harness=bridge as unknown as { channel: unknown; sessionIngress: unknown };
      harness.channel={rawClient:{im:{v1:{message:{reply}}}}};
      harness.sessionIngress={listDeliveries:async()=>[{conversationId:"oc_example_group|omt_example",replyToMessageId:"om_source",replyContext:{threadId:"omt_example",senderId:"ou_example_user"}}]};
      await bridge.sendOutboundMention(data.chat_id,result.references.map(r=>r.ref),"请一起查看",context.topicId,"om_source");
      expect(reply).toHaveBeenCalledTimes(1);
      const request=reply.mock.calls[0] as unknown as [{path:{message_id:string};data:{content:string;reply_in_thread:boolean}}];
      expect(request[0].path.message_id).toBe("om_source");
      expect(request[0].data.reply_in_thread).toBe(true);
      expect(JSON.parse(request[0].data.content).zh_cn.content[0]).toEqual([{tag:"at",user_id:"ou_example_user"},{tag:"at",user_id:"ou_example_bot"}]);
      const registry=(bridge as unknown as {mentionRegistry:import("@codebridge/core").MentionRegistry}).mentionRegistry;
      expect(registry.list({chatId:data.chat_id,topicId:"other"})).toEqual([]);
      for(const partial of [{...data,has_more:true},{...data,truncations:["capped"]}]){
        read.mockResolvedValueOnce({members:true,output:{ok:true,data:partial}});
        await expect(bridge.readFeishuCli(["im","+chat-members-list"],{...context,topicId:"partial"})).rejects.toThrow("完整群目录");
        expect(registry.list({chatId:data.chat_id,topicId:"partial"})).toEqual([]);
      }
      await expect(bridge.readFeishuCli(["im","+chat-members-list"],{...context,topicId:"cancelled",isCurrent:()=>false})).rejects.toThrow("已结束");
      expect(registry.list({chatId:data.chat_id,topicId:"cancelled"})).toEqual([]);
    } finally {read.mockRestore();fs.rmSync(root,{recursive:true,force:true});}
  });
});
