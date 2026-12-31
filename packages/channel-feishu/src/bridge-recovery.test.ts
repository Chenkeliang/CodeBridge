import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { defaultConfig, type ChannelSessionIngress, type ChannelSessionEvent } from "@codebridge/core";

const channel = vi.hoisted(() => ({
  botIdentity: { name: "Test Bot" },
  dispatcher: { register: vi.fn() },
  on: vi.fn(),
  connect: vi.fn().mockResolvedValue(undefined),
  disconnect: vi.fn().mockResolvedValue(undefined),
  updateCard: vi.fn().mockResolvedValue(undefined),
  rawClient: {
    request: vi.fn(),
    im:{v1:{message:{create:vi.fn()}}},
    cardkit: {
      v1: {
        card: {
          idConvert: vi.fn().mockResolvedValue({
            code: 0,
            data: { card_id: "cardkit-resolved" },
          }),
          update: vi.fn().mockResolvedValue({ code: 0 }),
          settings: vi.fn().mockResolvedValue({ code: 0 }),
        },
        cardElement: {
          content: vi.fn().mockResolvedValue({code: 0}),
          update: vi.fn().mockResolvedValue({code: 0}),
        },
      },
    },
  },
}));

vi.mock("@larksuiteoapi/node-sdk", () => ({
  LoggerLevel: { info: "info" },
  defaultHttpInstance: {request: vi.fn()},
  createLarkChannel: () => channel,
}));

import { FeishuBridge } from "./bridge.js";

describe("FeishuBridge interrupted stream recovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(["开通","看一下处理一下","给我看下权限","深入排查一下","/steer 开通"])("keeps owner text on its original route: %s",async content=>{
    const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),"cb-owner-route-"));
    const groupCommand=vi.fn(()=>true),routeOwner=vi.fn(async()=>true),collaborate=vi.fn(async()=>null);
    const prepareAlertReply=vi.fn(()=>({allowed:true,handled:true,topicId:"om_alert",instructions:""}));
    const bridge=new FeishuBridge({config:defaultConfig(),dataDir,isHostOwner:id=>id==="ou_owner",
      groupCommand,routeOwner,collaborate,prepareAlertReply,isAlertMessage:()=>true});
    const entry=bridge as unknown as {dispatchInboundMessage:(m:unknown)=>Promise<void>};
    const msg={messageId:"om_reply",chatType:"group",chatId:"oc_alerts",rootId:"om_alert",
      rawContentType:"text",senderId:"ou_owner",mentionedBot:false,content,
      raw:{sender:{sender_type:"user",sender_id:{open_id:"ou_owner"}}}};
    try {
      await entry.dispatchInboundMessage(msg);
      expect(prepareAlertReply).toHaveBeenCalledWith(expect.objectContaining({content}),"om_alert");
      expect(groupCommand).not.toHaveBeenCalled();
      expect(routeOwner).not.toHaveBeenCalled();
      expect(collaborate).not.toHaveBeenCalled();
    } finally {fs.rmSync(dataDir,{recursive:true,force:true});}
  });

  it("reads native rehearsal fields, strips only the bot mention and never downloads or sends",async()=>{
    const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),"cb-read-sample-"));
    const bridge=new FeishuBridge({config:defaultConfig(),dataDir});
    const row={message_id:"om_b",chat_id:"oc_room",create_time:"1000",root_id:"om_a",parent_id:"om_a",
      sender:{sender_type:"user",id:"ou_person"},msg_type:"text",body:{content:JSON.stringify({text:"@_user_1 /takeover @_user_2"})},
      mentions:[{key:"@_user_1",id:"ou_bot",name:"Bot"},{key:"@_user_2",id:"ou_person",name:"甲"}]};
    const forbidden=vi.fn(()=>{throw Error("unexpected delivery");});
    const get=vi.fn(async()=>({code:0,data:{items:[row]}}));
    const list=vi.fn(async()=>({code:0,data:{items:[{...row,thread_id:"omt_thread",msg_type:"image",
      body:{content:JSON.stringify({image_key:"fixture-key"})}}],has_more:false}}));
    Object.assign(bridge,{inboundWebSocketState:"connected",channel:{
      botIdentity:{openId:"ou_bot"},send:forbidden,downloadResource:forbidden,rawClient:{
        im:{v1:{message:{get,list,create:forbidden,reply:forbidden},messageResource:{get:forbidden}}}}}});
    try {
      const detail=await bridge.rehearsalMessages("oc_room",{messageId:"om_b"});
      expect(detail.messages[0]).toMatchObject({threadId:null,rootId:"om_a",parentId:"om_a",text:"/takeover @甲"});
      row.msg_type="post";
      row.body.content=JSON.stringify({content:[[{tag:"at",user_id:"ou_bot",user_name:"Bot"},
        {tag:"text",text:" /takeover "},{tag:"at",user_id:"ou_person",user_name:"Bot"}]]});
      const rich=await bridge.rehearsalMessages("oc_room",{messageId:"om_b"});
      expect(rich.messages[0]?.text).toBe("/takeover @Bot");
      get.mockResolvedValueOnce({code:0,data:{items:[
        {...row,message_id:"om_root",sender:{sender_type:"app",id:"cli_other"},body:{content:""}},
        row,
      ]}});
      const mixed=await bridge.rehearsalMessages("oc_room",{messageId:"om_b"});
      expect(mixed.messages.map(m=>m.text)).toEqual(["[post]","/takeover @Bot"]);
      get.mockResolvedValueOnce({code:0,data:{items:[{...row,body:{content:""}}]}});
      await expect(bridge.rehearsalMessages("oc_room",{messageId:"om_b"})).rejects.toThrow("正文");
      const page=await bridge.rehearsalMessages("oc_room",{start:0,end:10,thread:"omt_thread"});
      expect(page.messages[0]).toMatchObject({threadId:"omt_thread",attachments:[{type:"image"}]});
      expect(JSON.stringify(page)).not.toContain("fixture-key");
      expect(forbidden).not.toHaveBeenCalled();
    } finally {fs.rmSync(dataDir,{recursive:true,force:true});}
  });

  it("keeps the reviewed run and exact permission through the native slash-command path",async()=>{
    const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),"codebridge-native-approval-"));
    let run="run1";
    const resolvePermission=vi.fn().mockResolvedValue(true);
    const sessionIngress={getSlotCommandContext:async()=>({activeRunId:run,sessionId:"sess",providerSessionId:null}),
      listDeliveries:async()=>[],resolvePermission};
    const bridge=new FeishuBridge({config:defaultConfig(),dataDir,sessionIngress:sessionIngress as unknown as ChannelSessionIngress,
      listAlertPermissions:async()=>[{runId:run,requestId:"req1",title:"一步"}],
      prepareAlertReply:()=>({allowed:true,instructions:"",topicId:"om_root",permission:{runId:"run1",requestId:"req1"}})});
    const entry=bridge as unknown as {handleMessage:(m:import("./bridge.js").FeishuMessage)=>Promise<void>};
    Object.assign(bridge,{channel:{send:vi.fn()}});
    const input={messageId:"om_cmd",chatType:"group" as const,chatId:"oc_test",rootId:"om_root",senderKind:"user" as const,
      senderId:"ou_owner",mentionedBot:true,content:"/approve"};
    try{
      await entry.handleMessage(input);
      expect(resolvePermission).toHaveBeenCalledWith("run1",true,"req1");
      run="run2";
      await entry.handleMessage({...input,messageId:"om_cmd_two"});
      expect(resolvePermission).toHaveBeenCalledOnce();
    }finally{fs.rmSync(dataDir,{recursive:true,force:true});}
  });

  it("creates an owner-only interactive daily card and patches that same receipt without fallback",async()=>{
    const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),"codebridge-center-"));
    const config=defaultConfig();
    config.feishu.appId="cli_example";
    const bridge=new FeishuBridge({config,dataDir,isHostOwner:id=>id==="ou_owner"});
    try {
      await bridge.connect();
      const create=channel.rawClient.im.v1.message.create;
      create.mockResolvedValueOnce({code:0,data:{message_id:"om_center",chat_id:"oc_dm"}});
      const value={kind:"work_view_v1" as const,token:"pc_"+"x".repeat(32)};
      const view={day:"2026-4-7",time:"12:03",page:1,pages:2,count:4,entries:[{title:"群里提到我",body:"10:03"}],
        note:"本机清单",buttons:[{label:"查看 1",row:0,value}]};
      await expect(bridge.workCard("ou_other",view,undefined,config.feishu)).rejects.toThrow();
      await expect(bridge.workCard("ou_owner",view,undefined,{appId:"cli_other"})).rejects.toThrow();
      const target=await bridge.workCard("ou_owner",view,undefined,config.feishu);
      expect(create).toHaveBeenCalledOnce();
      const sent=create.mock.calls[0]![0];
      expect(sent.params.receive_id_type).toBe("open_id");
      expect(sent.data.receive_id).toBe("ou_owner");
      expect(sent.data.msg_type).toBe("interactive");
      const json=JSON.parse(sent.data.content);
      expect(json.elements.find((e:{extra?:unknown})=>e.extra).extra.value).toEqual(value);
      expect(json.config.update_multi).toBe(true);
      channel.rawClient.request.mockResolvedValueOnce({code:0});
      const body='<at id="all">**资料**';
      await bridge.workCard("ou_owner",{...view,entries:[{title:"原文",body}],buttons:[
        {label:"已处理",value:{...value,kind:"work_action_v1"}}]},target,config.feishu);
      const update=channel.rawClient.request.mock.calls.at(-1)![0];
      expect(update).toMatchObject({method:"PATCH",url:"open-apis/im/v1/messages/om_center"});
      const elements=JSON.parse(update.data.content).elements;
      expect(elements[2].text).toEqual({tag:"plain_text",content:"原文\n"+body});
      expect(elements[3].actions[0].value.kind).toBe("work_action_v1");
      channel.rawClient.request.mockResolvedValueOnce({code:230001});
      await expect(bridge.workCard("ou_owner",view,target,config.feishu)).rejects.toThrow();
      expect(create).toHaveBeenCalledOnce();
    } finally {fs.rmSync(dataDir,{recursive:true,force:true});}
  });

  it("preserves alert source failures and checks delivery receipts before recheck",async()=>{
    const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),"codebridge-review-"));
    try {
      const listDeliveries=vi.fn().mockResolvedValueOnce([{status:"completed"}]).mockResolvedValue([]);
      const bridge=new FeishuBridge({config:defaultConfig(),dataDir,
        sessionIngress:{listDeliveries,getSlotCommandContext:async()=>({})} as unknown as ChannelSessionIngress});
      Object.assign(bridge,{channel});
      const item={sender:{sender_type:"user",id:"ou_me"},chat_id:"oc_t",msg_type:"text",
        message_id:"om_text",root_id:"om_root",body:{content:'{"text":"看一下"}'}};
      const read=()=>bridge.readAlertUserMessage("om_text",true);
      for (const code of [99991400,99991672]) {
        channel.rawClient.request.mockResolvedValueOnce({code});
        await expect(read()).rejects.toMatchObject({code});
      }
      for(const [extra,code] of [[{deleted:true},"withdrawn"],[{updated:true},"changed"],
        [{sender:{sender_type:"app"}},"mismatch"],[{message_id:"om_other"},"mismatch"]] as const) {
        channel.rawClient.request.mockResolvedValueOnce({code:0,data:{items:[{...item,...extra}]}});
        await expect(read()).rejects.toMatchObject({code});
      }
      channel.rawClient.request.mockResolvedValueOnce({code:0,data:{items:[item]}});
      expect(await read()).toMatchObject({content:"看一下",senderId:"ou_me"});
      expect(await bridge.alertInputState("oc_t","om_root","om_text")).toBe("recorded");
      expect(await bridge.alertInputState("oc_t","om_root","om_text")).toBe("not_started");
    } finally {fs.rmSync(dataDir,{recursive:true,force:true});}
  });

  it("replaces an unfinished streaming card after reconnecting", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codebridge-recovery-"));
    const pendingPath = path.join(dataDir, "feishu-pending-streams.json");
    fs.writeFileSync(
      pendingPath,
      JSON.stringify({
        "card-message-1": {
          chatId: "chat-1",
          sourceMessageId: "source-message-1",
          startedAt: "2026-08-06T11:27:14.423Z",
        },
      }),
    );
    const bridge = new FeishuBridge({
      config: defaultConfig(),
      dataDir,
    });

    await bridge.connect();

    expect(channel.updateCard).toHaveBeenCalledWith(
      "card-message-1",
      expect.objectContaining({ schema: "2.0" }),
    );
    expect(JSON.stringify(channel.updateCard.mock.calls[0]?.[1])).toContain(
      "服务重启",
    );
    expect(JSON.stringify(channel.updateCard.mock.calls[0]?.[1])).toContain("勿重复操作");
    expect(JSON.parse(fs.readFileSync(pendingPath, "utf8"))).toEqual({});
  });

  it("restores a terminal Run card and completes only after terminal event replay", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codebridge-recovery-"));
    const completeDelivery = vi.fn(async () => true);
    const terminal: ChannelSessionEvent = {
      type: "RUN_SUCCEEDED",
      sequence: 10,
      runId: "run_1",
      executionKind: "agent",
      occurredAt: new Date(5_000).toISOString(),
      target: null,
      resultRef: null,
      payload: {},
    };
    const ingress = {
      listDeliveries: vi.fn(async () => [{
        turnId: "turn_1",
        sessionId: "sess_1",
        channel: "feishu",
        conversationId: "chat-1|",
        replyToMessageId: "source-1",
        showThinking: false,
        surfaceMessageId: "card-terminal",
        surfaceCardId: "cardkit-terminal",
        claimOwner: "feishu:old:run_1",
        claimExpiresAt: null,
        acceptedSequence: 0,
        runId: "run_1",
        runTerminalAt: new Date(5_000).toISOString(),
        status: "delivering" as const,
        createdAt: new Date(1_000).toISOString(),
        updatedAt: new Date(5_000).toISOString(),
        runSnapshot: {
          status: "succeeded" as const,
          createdAt: new Date(1_000).toISOString(),
          updatedAt: new Date(5_000).toISOString(),
          leaseExpiresAt: null,
          terminalReason: null,
          sessionActiveRunId: null,
          sessionQueueState: "ready" as const,
        },
      }]),
      events: vi.fn(async function* (
        _sessionId: string,
        options: { signal: AbortSignal },
      ) {
        yield {
          type: "AGENT_EVENT",
          sequence: 6,
          runId: "run_1",
          occurredAt: new Date(3_000).toISOString(),
          target: null,
          resultRef: null,
          payload: { event: { type: "thought_delta", text: "private reasoning" } },
        };
        yield {
          type: "AGENT_EVENT",
          sequence: 7,
          runId: "run_1",
          occurredAt: new Date(4_000).toISOString(),
          target: null,
          resultRef: null,
          payload: { event: { type: "tool_start", name: "SecretTool", toolCallId: "tool-1" } },
        };
        yield {
          type: "AGENT_EVENT",
          sequence: 8,
          runId: "run_1",
          occurredAt: new Date(4_500).toISOString(),
          target: null,
          resultRef: null,
          payload: { event: { type: "text_delta", text: "public result" } },
        };
        yield {
          type: "LEGACY_UNKNOWN_EVENT",
          sequence: 9,
          runId: "run_1",
          executionKind: "agent",
          occurredAt: new Date(4_750).toISOString(),
          target: "fsr_1",
          resultRef: null,
          payload: {
            request_id: "fsr_1",
            request_run_id: "run_1",
            source_run_id: "run_previous",
          },
        };
        yield terminal;
        await new Promise<void>((resolve) =>
          options.signal.addEventListener("abort", () => resolve()),
        );
      }),
      completeDelivery,
    } as unknown as ChannelSessionIngress;
    const bridge = new FeishuBridge({
      config: defaultConfig(),
      dataDir,
      sessionIngress: ingress,
    });

    await bridge.connect();
    const startedAt = Date.now();
    while (completeDelivery.mock.calls.length === 0) {
      if (Date.now() - startedAt > 2_000) throw new Error("completion timed out");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(JSON.stringify(
      channel.rawClient.cardkit.v1.card.update.mock.calls[0]?.[0],
    )).toContain(
      "本轮回复已结束",
    );
    const writes = JSON.stringify(
      [channel.rawClient.cardkit.v1.card.update.mock.calls,
       channel.rawClient.cardkit.v1.cardElement.update.mock.calls],
    );
    expect(writes).toContain("public result");
    expect(writes).not.toContain("private reasoning");
    expect(writes).not.toContain("SecretTool");
    expect(channel.rawClient.cardkit.v1.card.update).toHaveBeenCalledWith(
      expect.objectContaining({
        path: { card_id: "cardkit-terminal" },
      }),
    );
    expect(completeDelivery).toHaveBeenCalledWith(
      "turn_1",
      "feishu:old:run_1",
    );
    await bridge.disconnect();
  });

  it("treats a nonzero CardKit response as a failed surface write", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codebridge-recovery-"));
    const bridge = new FeishuBridge({
      config: defaultConfig(),
      dataDir,
    });
    await bridge.connect();
    channel.rawClient.cardkit.v1.card.update.mockResolvedValueOnce({
      code: 999,
      msg: "rejected",
    });
    const host = (bridge as unknown as {
      cardHost(): { updateCard(cardId: string, card: object): Promise<void> };
    }).cardHost();

    await expect(host.updateCard("cardkit-1", { schema: "2.0" }))
      .rejects.toThrow("CardKit write failed (999): rejected");

    await bridge.disconnect();
  });

  it("continues reconciling live deliveries after a historical card fails", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codebridge-recovery-"));
    const rows = ["old", "live"].map((id) => ({
      sessionId: `session-${id}`, turnId: `turn-${id}`, runId: `run-${id}`,
      acceptedSequence: 1, conversationId: "chat|", replyToMessageId: "source",
      surfaceMessageId: `message-${id}`, surfaceCardId: `card-${id}`, showThinking: false,
    }));
    const log = vi.fn();
    const bridge = new FeishuBridge({config: defaultConfig(), dataDir, onLog: log,
      sessionIngress: {listDeliveries: async () => rows} as unknown as ChannelSessionIngress,
    });
    const internal = bridge as unknown as {
      channel: unknown;
      ensureSessionWatcher(id: string): unknown;
      reconcileDeliveries(): Promise<void>;
    };
    internal.channel = channel;
    const live = {reconcileDelivery: vi.fn(async () => {}), start: vi.fn()};
    const old = {reconcileDelivery: vi.fn(async () => {throw new Error("300307");}), start: vi.fn()};
    vi.spyOn(internal, "ensureSessionWatcher").mockImplementation((id) => id === "session-old" ? old : live);
    await internal.reconcileDeliveries();
    expect(live.reconcileDelivery).toHaveBeenCalledTimes(1);
    expect(live.start).toHaveBeenCalledWith(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('"cardId":"card-old"'));
    await internal.reconcileDeliveries();
    expect(old.reconcileDelivery).toHaveBeenCalledTimes(1);
    expect(live.reconcileDelivery).toHaveBeenCalledTimes(2);
  });

  it("stops retrying a delivery after the reconcile attempt cap and logs an abandonment event", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codebridge-recovery-"));
    const rows = [{
      sessionId: "session-stuck", turnId: "turn-stuck", runId: "run-stuck",
      acceptedSequence: 1, conversationId: "chat|", replyToMessageId: "source",
      surfaceMessageId: "message-stuck", surfaceCardId: "card-stuck", showThinking: false,
    }];
    const log = vi.fn();
    const bridge = new FeishuBridge({config: defaultConfig(), dataDir, onLog: log,
      sessionIngress: {listDeliveries: async () => rows} as unknown as ChannelSessionIngress,
    });
    const internal = bridge as unknown as {
      channel: unknown;
      ensureSessionWatcher(id: string): unknown;
      reconcileDeliveries(): Promise<void>;
      deliveryRetries: Map<string, { attempts: number; after: number }>;
    };
    internal.channel = channel;
    const stuck = {reconcileDelivery: vi.fn(async () => {throw new Error("300307");}), start: vi.fn()};
    vi.spyOn(internal, "ensureSessionWatcher").mockReturnValue(stuck);

    // Fast-forward past every backoff window instead of waiting for real time to pass.
    for (let i = 0; i < 20; i++) {
      await internal.reconcileDeliveries();
      const retry = internal.deliveryRetries.get("turn-stuck");
      if (retry) retry.after = 0;
    }

    expect(stuck.reconcileDelivery.mock.calls.length).toBe(20);
    expect(internal.deliveryRetries.has("turn-stuck")).toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("feishu_delivery_reconcile_abandoned"));

    // One more tick must not retry the abandoned delivery again.
    await internal.reconcileDeliveries();
    expect(stuck.reconcileDelivery.mock.calls.length).toBe(20);
  });

  it("uses a monotonic 32-bit sequence for CardKit recovery writes", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codebridge-recovery-"));
    const bridge = new FeishuBridge({
      config: defaultConfig(),
      dataDir,
    });
    await bridge.connect();
    const host = (bridge as unknown as {
      cardHost(): { updateCard(cardId: string, card: object): Promise<void> };
    }).cardHost();

    await host.updateCard("cardkit-sequence", { schema: "2.0" });
    await host.updateCard("cardkit-sequence", { schema: "2.0" });

    const calls = channel.rawClient.cardkit.v1.card.update.mock.calls.slice(-2);
    const first = calls[0]?.[0].data.sequence as number;
    const second = calls[1]?.[0].data.sequence as number;
    expect(first).toBeLessThanOrEqual(2_147_483_647);
    expect(second).toBe(first + 1);
    await bridge.disconnect();

    const restarted = new FeishuBridge({config: defaultConfig(), dataDir});
    await restarted.connect();
    const restartedHost = (restarted as unknown as {
      cardHost(): {updateCard(cardId: string, card: object): Promise<void>};
    }).cardHost();
    await restartedHost.updateCard("cardkit-sequence", {schema: "2.0"});
    expect(channel.rawClient.cardkit.v1.card.update.mock.calls.at(-1)?.[0].data.sequence).toBeGreaterThan(second);
    await restarted.disconnect();
  });
});
