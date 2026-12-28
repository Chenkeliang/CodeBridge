import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, ChannelDeliveryRow, ChannelSessionEvent, ChannelSessionIngress, ChannelSessionMessage, RunRequest } from "@codebridge/core";
import { SessionCatalogStore } from "@codebridge/session-catalog";
import { SessionCoordinator, SessionLeaseService } from "@codebridge/session-coordinator";
import { SqliteEventStore } from "@codebridge/work-items";
import { RunExecutor } from "@codebridge/run-executor";
import { createSessionApp } from "./session-api.js";
import { createChannelSessionIngress } from "./channel-ingress.js";
import { SlackJournal } from "./slack-journal.js";
import { SlackService, type SlackConfig } from "./slack.js";

const fixtures: Array<() => Promise<void>> = [];
beforeEach(()=>{ vi.useFakeTimers(); vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z")); });
afterEach(async()=>{
  for (const release of fixtures.splice(0)) await release();
  vi.useRealTimers();
});
const tick=async (ms=1)=>vi.advanceTimersByTimeAsync(ms);
const json=(data:unknown)=>new Response(JSON.stringify(data),{status:200});
const stamp=(n:number)=>`${Math.floor(Date.now()/1000)}.${String((Date.now()%1000)*1000+n%1000).padStart(6,"0")}`;

class LocalSocket extends EventTarget {
  acks:string[]=[];
  send(data:string) { this.acks.push(JSON.parse(data).envelope_id); }
  close() { this.dispatchEvent(new Event("close")); }
  feed(data:unknown) { this.dispatchEvent(new MessageEvent("message",{data:JSON.stringify(data)})); }
}

function fixture(bridge?: (service:()=>SlackService)=>ChannelSessionIngress) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),"cb-slack-")));
  const config:SlackConfig={
    enabled:true,appId:"A123",teamId:"T123",botId:"B123",agentId:"test-acp",cwd:root,
    botToken:"xoxb-"+"example",appToken:"xapp-"+"example",
  };
  const cancelled = new Set<string>();
  const sockets:LocalSocket[]=[];
  let serial=0, service:SlackService;
  const options={
    hello:"A123", team:"T123", botApp:"A123", member:true, terminal:true, maintenance:false,
    failAfterCommit:false, result:"hello <@U1> <!channel> & world",
    doPost:undefined as ((part:number)=>Promise<Response>|undefined)|undefined,
  };
  const rows:ChannelDeliveryRow[]=[];
  const replies:Array<Record<string,unknown>>=[];
  const accepted:ChannelSessionMessage[]=[];
  const authChecks:boolean[]=[];
  const fetchImpl=vi.fn(async (url:string|URL|Request,init?:RequestInit)=>{
    expect(init?.redirect).toBe("error");
    const method=String(url).split("/").at(-1);
    if (method==="auth.test") return json({ok:true,team_id:options.team,bot_id:"B123",user_id:"U999"});
    if (method==="apps.connections.open") return json({ok:true,url:"wss://wss-primary.slack.com/link?ticket=local"});
    if (method==="users.info" && new URLSearchParams(String(init?.body)).get("user")==="U999") {
      return json({ok:true,user:{id:"U999",team_id:"T123",is_bot:true,deleted:false,
        profile:{bot_id:"B123",api_app_id:options.botApp}}});
    }
    if (method==="users.info") return json({ok:true,user:{id:new URLSearchParams(String(init?.body)).get("user"),
      team_id:"T123",name:"Alice",is_bot:false,is_app_user:false,deleted:!options.member}});
    if (method==="chat.postMessage") {
      const part=JSON.parse(String(init?.body));
      replies.push(part);
      return options.doPost?.(replies.length)??json({ok:true,channel:part.channel,ts:stamp(++serial),message:{thread_ts:part.thread_ts}});
    }
    throw Error("Unexpected API call");
  });
  const submit=vi.fn(async (message:ChannelSessionMessage)=>{
    const {actorRef,conversationId,replyToMessageId,agentId,cwd}=message;
    const authorized=await service.authorizeRun({actorId:actorRef!.id,conversationId,
      replyToMessageId:replyToMessageId!,agentId:agentId!,cwd:cwd!});
    authChecks.push(authorized);
    if (!authorized) throw Error("Rejected");
    const id=accepted.push(message);
    const sessionId="session-"+conversationId;
    const row:ChannelDeliveryRow={turnId:"turn-"+id,runId:"run-"+id,sessionId,channel:"slack",conversationId,
      replyToMessageId:replyToMessageId!,status:"dispatched",acceptedSequence:id,showThinking:false,claimOwner:null,
      claimExpiresAt:null,surfaceMessageId:null,surfaceCardId:null,runTerminalAt:options.terminal?"now":null,
      createdAt:"now",updatedAt:"now",runSnapshot:null};
    rows.push(row);
    if (options.failAfterCommit) throw Error("Simulated loss of local receipt");
    return {sessionId,turnId:row.turnId,runId:row.runId,acceptance:"dispatched" as const,queueState:"ready" as const,eventSequence:id};
  });
  const ingress={
    submit,
    listDeliveries:async (_channel:string,_surface?:string,ts?:string)=>structuredClone(rows.filter(d=>!ts||d.replyToMessageId===ts)),
    cancelRun:vi.fn(async()=>true),
    replayEvents:async (_id:string,opts:{afterSequence:number})=>{
      const event=(type:string,activity?:unknown,runId="run-"+opts.afterSequence):ChannelSessionEvent=>({
        type,sequence:opts.afterSequence+1,runId,executionKind:"agent",occurredAt:null,target:null,resultRef:null,payload:{event:activity},
      });
      return [event("AGENT_EVENT",{type:"thought_delta",text:"secret"}),
        event("AGENT_EVENT",{type:"text_delta",phase:"commentary",text:"progress only"}),
        event("AGENT_EVENT",{type:"text_delta",text:"another run"},"other"),
        event("AGENT_EVENT",{type:"text_delta",phase:"final_answer",text:options.result}),
        event("RUN_SUCCEEDED")];
    },
    claimDelivery:async (id:string,owner:string)=>{
      const row=rows.find(d=>d.turnId===id)!;
      if (row.status!=="dispatched") return false;
      row.status="delivering";
      row.claimOwner=owner;
      return true;
    },
    ackDelivery:vi.fn(async(id:string,owner:string,ts:string)=>{
      if (!service.canComplete(id,owner)) throw Error("missing fragment");
      rows.find(d=>d.turnId===id)!.surfaceMessageId=ts;
      return true;
    }),
    completeDelivery:vi.fn(async (id:string,owner:string)=>{
      if (!service.canComplete(id,owner)) throw Error("incomplete proof");
      rows.find(d=>d.turnId===id)!.status="completed";
      return true;
    }),
  } satisfies Partial<ChannelSessionIngress>;
  function create() {
    return new SlackService({config:()=>config,dataDir:root,isMaintenance:()=>options.maintenance,
      queueCancelled:(row,revoke)=>{ if(revoke)cancelled.add(row.turnId);return cancelled.has(row.turnId); },
      ingress:bridge?.(()=>service)??ingress,fetch:fetchImpl,socket:()=>{
        const socket=new LocalSocket();
        sockets.push(socket);
        queueMicrotask(()=>socket.feed({type:"hello",connection_info:{app_id:options.hello}}));
        return socket;
      }});
  }
  service=create();
  fixtures.push(async()=>{await service.close();rmSync(root,{recursive:true,force:true});});
  const socket=()=>sockets.at(-1)!;
  function message(text:string,changes:Record<string,unknown>={},body:Record<string,unknown>={}) {
    const id=++serial;
    const msg={type:"message",channel_type:"im",channel:"D123",user:"U1",ts:stamp(id),text,...changes};
    const payload={type:"event_callback",event_id:"Ev"+id,api_app_id:"A123",team_id:"T123",
      authorizations:[{team_id:"T123",is_bot:true,user_id:"U999"}],event:msg,...body};
    socket().feed({type:"events_api",envelope_id:"env"+id,payload});
    return payload;
  }
  async function pair() {
    const {code}=service.startPairing();
    message(code);
    await tick();
    await service.confirmPairing(service.status().candidate!.id);
    return code;
  }
  return {get service(){return service;},config,options,ingress,message,rows,accepted,authChecks,replies,socket,sockets,fetchImpl,pair,root,cancelled,
    async restart(connect=true){await service.close();service=create();if(connect) await service.connect();}};
}

describe("Slack personal channel — isolated Socket, HTTP and session ingress",()=>{
  it("binds the real Bridge session, persists the sender and requires all fragments before completion",async()=>{
    const catalog=new SessionCatalogStore(":memory:");
    const workItems=new SqliteEventStore(":memory:");
    const coordinator=new SessionCoordinator(workItems,{maxQueuedTurns:10});
    const runs:RunRequest[]=[];
    const runner={
      async *run(req:RunRequest):AsyncGenerator<AgentEvent> {
        runs.push(req);
        yield {type:"text_delta",phase:"commentary",text:"internal"};
        yield {type:"text_delta",phase:"final_answer",text:"r".repeat(3600)};
        yield {type:"done",exitCode:0};
      },
    };
    let realApp!:ReturnType<typeof createSessionApp>;
    const f=fixture(service=>{
      const executor=new RunExecutor(workItems,runner,{
        sessionCoordinator:coordinator,sessionLeaseService:new SessionLeaseService(workItems),
        executorOwner:"slack-test",
        resolveRequest:async(item,run)=>{
          const delivery=workItems.listDeliveries("slack").find(d=>d.runId===run.id)!;
          const sender=workItems.getTurn(delivery.turnId)!.message.actorRef!;
          const cwd=item.workspaceScope[0];
          if (sender.channel!=="slack" || !await service().authorizeRun({actorId:sender.id,
            conversationId:delivery.conversationId,replyToMessageId:delivery.replyToMessageId,
            agentId:item.agentId!,cwd})) throw Error("not authorized");
          return {runId:run.id,sessionKey:{chatId:item.conversationId,backendId:item.agentId!,cwd},prompt:"check"};
        },
      });
      realApp=createSessionApp({catalog,workItems,coordinator,executor,slack:service,
        agents:[{agentId:"test-acp",displayName:"Test ACP",adapter:"acp",status:"healthy",capabilities:["session"],models:[],sessionFeatures:[]}]},
        "demo-token");
      return createChannelSessionIngress(realApp,"demo-token");
    });
    fixtures.push(async()=>{workItems.close();catalog.close();});
    await f.service.connect();
    await f.pair();
    const first=f.message("hello");
    await tick(1400);
    expect(runs).toHaveLength(1);
    const initial=workItems.listDeliveries("slack")[0];
    expect(initial.replyToMessageId).toBe(first.event.ts);
    expect(initial.status).toBe("delivering");
    expect(initial.surfaceMessageId).toBeNull();
    expect(workItems.getTurn(initial.turnId)?.message.actorRef).toEqual({channel:"slack",id:"U1"});
    const forged=await realApp.request("/v1/deliveries/"+initial.turnId+"/complete",{
      method:"POST",headers:{authorization:"Bearer demo-token","content-type":"application/json"},
      body:JSON.stringify({owner:initial.claimOwner}),
    });
    expect(forged.status).toBe(403);
    const sentBeforePause=f.replies.length;
    f.options.maintenance=true;
    const second=f.message("another");
    await tick(1900);
    expect(f.replies).toHaveLength(sentBeforePause);
    expect(workItems.listDeliveries("slack",undefined,first.event.ts)[0]?.status).toBe("delivering");
    expect(runs).toHaveLength(1);
    expect(workItems.listDeliveries("slack",undefined,second.event.ts)).toHaveLength(0);
    f.options.maintenance=false;
    await tick(5500);
    expect(f.replies.slice(0,2).map(r=>r.text).join("")).toBe("r".repeat(3600));
    expect(workItems.listDeliveries("slack",undefined,first.event.ts)[0]?.status).toBe("completed");
    expect(runs).toHaveLength(2);
    const delivered=workItems.listDeliveries("slack",undefined,second.event.ts)[0];
    expect(delivered).toMatchObject({sessionId:initial.sessionId,status:"completed"});
  });

  it("settles only a proven cancelled queue entry and never publishes it",async()=>{
    const f=fixture();
    f.options.terminal=false;
    await f.service.connect();
    await f.pair();
    f.message("queued");
    await tick(900);
    expect(f.rows).toHaveLength(1);
    const row=f.rows[0]!;
    Object.assign(row,{status:"pending",runId:null});
    await tick(1500);
    expect(f.service.status().pending).toBe(1);
    f.cancelled.add(row.turnId);
    await tick(1500);
    expect(f.service.status()).toMatchObject({pending:0,unknown:0});
    await f.restart();
    expect(f.replies).toHaveLength(0);
    expect(f.accepted).toHaveLength(1);
    expect(f.ingress.completeDelivery).not.toHaveBeenCalled();
  });

  it("persists before transport ACK in maintenance and resumes the original request only once after restart",async()=>{
    const f=fixture();
    await f.service.connect();
    await f.pair();
    f.options.maintenance=true;
    const source=f.message("continue later");
    expect(f.socket().acks).toHaveLength(2);
    expect(f.service.status().pending).toBe(1);
    await f.restart();
    f.socket().feed({type:"events_api",envelope_id:"duplicate",payload:source});
    expect(f.socket().acks).toEqual(["duplicate"]);
    await tick(2500);
    expect(f.ingress.submit).not.toHaveBeenCalled();
    expect(f.service.status().pending).toBe(1);
    f.options.maintenance=false;
    await tick(3500);
    expect(f.accepted.map(m=>m.message)).toEqual(["continue later"]);
    expect(f.replies).toHaveLength(1);
    expect(f.service.status().pending).toBe(0);
  });

  it("rechecks membership after maintenance and does not resurrect a revoked request",async()=>{
    const f=fixture();
    await f.service.connect();
    await f.pair();
    f.options.maintenance=true;
    f.message("was paired");
    expect(f.service.status().pending).toBe(1);
    await f.service.revoke();
    f.options.maintenance=false;
    await f.pair();
    f.options.maintenance=true;
    f.message("new pairing");
    f.options.member=false;
    f.options.maintenance=false;
    await tick(3000);
    expect(f.ingress.submit).not.toHaveBeenCalled();
    expect(f.service.status()).toMatchObject({pending:0,rejected:1});
  });

  it("never ACKs a request that failed to persist, including during maintenance",async()=>{
    const f=fixture();
    await f.service.connect();
    await f.pair();
    const socket=f.socket();
    const count=socket.acks.length;
    f.options.maintenance=true;
    const record=vi.spyOn(SlackJournal.prototype,"record").mockImplementationOnce(()=>{throw Error("no local space");});
    try {
      f.message("write failed");
      expect(socket.acks).toHaveLength(count);
      expect(f.service.status().gapSince).toBeDefined();
      expect(f.service.status().pending).toBe(0);
      expect(f.ingress.submit).not.toHaveBeenCalled();
    } finally {record.mockRestore();}
  });

  it("holds a received message if maintenance starts during identity lookup",async()=>{
    const f=fixture();
    await f.service.connect();
    await f.pair();
    f.fetchImpl.mockImplementationOnce(async()=>{
      f.options.maintenance=true;
      return json({ok:true,user:{id:"U1",team_id:"T123",name:"Alice",is_bot:false,is_app_user:false,deleted:false}});
    });
    f.message("between checks");
    await tick(1700);
    expect(f.ingress.submit).not.toHaveBeenCalled();
    expect(f.service.status().pending).toBe(1);
    f.options.maintenance=false;
    await tick(3100);
    expect(f.ingress.submit).toHaveBeenCalledOnce();
    expect(f.replies).toHaveLength(1);
  });

  it("ACKs discarded untrusted events without persisting them and marks gaps if the active scope changed",async()=>{
    const f=fixture();
    await f.service.connect();
    await f.pair();
    f.options.maintenance=true;
    f.socket().feed({type:"new_event",envelope_id:"unknown"});
    f.message("wrong user",{user:"U1234"});
    f.message("wrong team",{}, {team_id:"T999"});
    f.message("untrusted app",{}, {api_app_id:"A000"});
    f.message("edited",{subtype:"message_changed"});
    expect(f.socket().acks).toContain("unknown");
    expect(f.socket().acks).toHaveLength(6);
    expect(f.service.status().pending).toBe(0);
    f.config.agentRevision="new";
    f.message("received after binding changed");
    expect(f.service.status().gapSince).toBeDefined();
    f.options.maintenance=false;
    await tick(3500);
    expect(f.ingress.submit).not.toHaveBeenCalled();
  });

  it("is inert when disabled and rejects incomplete or mismatched credentials",async()=>{
    const f=fixture();
    f.config.enabled=false;
    await f.service.connect();
    expect(f.service.status().connected).toBe(false);
    expect(f.fetchImpl).not.toHaveBeenCalled();
    expect(existsSync(join(f.root,"slack.sqlite"))).toBe(false);
    f.config.enabled=true;
    const token=f.config.appToken;
    f.config.appToken=undefined;
    await expect(f.service.connect()).rejects.toThrow();
    f.config.appToken=token;
    f.options.team="T999";
    await expect(f.service.connect()).rejects.toThrow();
    expect(f.sockets).toHaveLength(0);
    f.options.team="T123";
    f.options.botApp="A999";
    await expect(f.service.connect()).rejects.toThrow();
    expect(f.sockets).toHaveLength(0);
    f.options.botApp="A123";
    f.options.hello="A999";
    await expect(f.service.connect()).rejects.toThrow();
    expect(()=>f.service.startPairing()).toThrow();
    expect(f.accepted).toHaveLength(0);
  });

  it("requires local, single-use confirmation, a matching installation, real sender and a plain direct message",async()=>{
    const f=fixture();
    await f.service.connect();
    const challenge=f.service.startPairing();
    f.message(challenge.code,{user:"U999"});
    f.message(challenge.code,{}, {authorizations:[{is_bot:true,user_id:"U456",team_id:"T123"}]});
    f.message(challenge.code,{bot_id:"B456"});
    await tick();
    expect(f.service.status().candidate).toBeUndefined();
    await tick(301_000);
    f.message(challenge.code);
    await tick();
    expect(f.service.status().candidate).toBeUndefined();
    const {code}=f.service.startPairing();
    f.message(code);
    f.message(code,{user:"U2"});
    f.message("before local verification");
    await tick();
    const candidate=f.service.status().candidate!;
    expect(candidate.user).toBe("U1");
    await expect(f.service.confirmPairing("wrong")).rejects.toThrow();
    await f.service.confirmPairing(candidate.id);
    await expect(f.service.confirmPairing(candidate.id)).rejects.toThrow();
    expect(f.service.status().paired?.user).toBe("U1");
    for (const change of [{user:"U2"},{user:"U999"},{app_id:"A123"},{channel:"D888"},{edited:{}},
      {channel_type:"mpim"},{files:[]},{subtype:"message_changed"},{attachments:[{}]},{ts:"0"}]) f.message("bad", change);
    f.message("cross-team",{}, {team_id:"T999"});
    f.message("external",{}, {is_ext_shared_channel:true});
    f.message(code);
    f.message("/approve");
    await tick(2500);
    expect(f.ingress.submit).not.toHaveBeenCalled();
    const state=join(f.root,"slack.sqlite");
    expect(statSync(state).mode & 0o077).toBe(0);
    for (const file of [state,state+"-wal"]) if (existsSync(file)) {
      const content=readFileSync(file);
      for (const secret of [code,f.config.appToken!,f.config.botToken!]) expect(content.includes(secret)).toBe(false);
    }
    expect(JSON.stringify(f.service.status())).not.toContain(code);
  });

  it("deduplicates before routing across restart, separates threads and sends only final visible text",async()=>{
    const f=fixture();
    await f.service.connect();
    await f.pair();
    const source=f.message("first");
    f.socket().feed({type:"events_api",envelope_id:"env-retry",payload:source});
    f.message("same event",{}, {event_id:source.event_id});
    f.message("same source",{ts:source.event.ts});
    f.message("second");
    const thread=source.event.ts;
    f.message("thread reply",{thread_ts:thread});
    expect(f.socket().acks).toContain("env-retry");
    expect(f.accepted).toHaveLength(0);
    await tick(4500);
    expect(f.authChecks).toEqual([true,true,true]);
    expect(f.accepted[0].actorRef).toEqual({channel:"slack",id:"U1"});
    expect(f.accepted[0].conversationId).toBe(f.accepted[1].conversationId);
    expect(f.accepted[0].conversationId).not.toBe(f.accepted[2].conversationId);
    expect(f.replies).toHaveLength(3);
    expect(f.replies[0]).toMatchObject({channel:"D123",mrkdwn:false,unfurl_links:false,unfurl_media:false,
      text:"hello &lt;@U1&gt; &lt;!channel&gt; &amp; world"});
    expect(f.replies[2].thread_ts).toBe(thread);
    expect(f.rows.every(r=>r.status==="completed")).toBe(true);
    await f.restart();
    expect(f.service.status().paired?.dm).toBe("D123");
    f.socket().feed({type:"events_api",envelope_id:"retry-2",payload:source});
    await tick(2000);
    expect(f.accepted).toHaveLength(3);
    expect(f.replies).toHaveLength(3);
  });

  it("recovers an accepted turn without submitting again and waits out a definite rate limit",async()=>{
    const f=fixture();
    await f.service.connect();
    await f.pair();
    f.options.failAfterCommit=true;
    f.options.doPost=n=>n===1?Promise.resolve(new Response("",{status:429,headers:{"retry-after":"4"}})):undefined;
    f.message("go");
    await tick(2200);
    expect(f.replies).toHaveLength(1);
    await f.restart();
    await tick(1100);
    expect(f.replies).toHaveLength(1);
    await tick(3000);
    expect(f.replies).toHaveLength(2);
    expect(f.rows[0].status).toBe("completed");
    expect(f.ingress.submit).toHaveBeenCalledOnce();
  });

  it("freezes an unknown middle fragment even after reconnect and late success",async()=>{
    const f=fixture();
    await f.service.connect();
    await f.pair();
    f.options.result="x".repeat(7200);
    let resolve!:(r:Response)=>void;
    f.options.doPost=n=>n===2?new Promise<Response>(r=>{resolve=r;}):undefined;
    f.message("long");
    await tick(2500);
    expect(f.replies).toHaveLength(2);
    expect(f.service.canComplete(f.rows[0].turnId,f.rows[0].claimOwner!)).toBe(false);
    f.socket().close();
    resolve(json({ok:true,channel:"D123",ts:stamp(91)}));
    await tick(5000);
    expect(f.service.status().unknown).toBe(1);
    await f.restart();
    await tick(10000);
    expect(f.replies).toHaveLength(2);
    expect(f.ingress.ackDelivery).not.toHaveBeenCalled();
    expect(f.ingress.completeDelivery).not.toHaveBeenCalled();
    expect(f.service.status().unknown).toBe(1);
    expect(f.ingress.submit).toHaveBeenCalledOnce();
  });

  it.each(["network","unknown","other DM","denied"] as const)("never retries %s delivery or posts to an alternate target",async failure=>{
    const f=fixture();
    await f.service.connect();
    await f.pair();
    f.options.doPost=async()=>{
      if (failure==="network") throw Error("offline");
      if (failure==="other DM") return json({ok:true,channel:"D567",ts:stamp(20)});
      return json({ok:false,error:failure==="denied"?"missing_scope":"internal_error"});
    };
    f.message("hi");
    await tick(6000);
    const status=f.service.status();
    expect(failure==="denied"?status.rejected:status.unknown).toBe(1);
    expect(f.replies).toHaveLength(1);
    expect(f.ingress.completeDelivery).not.toHaveBeenCalled();
  });

  it("revokes queued and in-flight work and never revives it on identical re-pairing",async()=>{
    const f=fixture();
    await f.service.connect();
    const old=await f.pair();
    f.options.terminal=false;
    const original=f.message("running");
    await tick(50);
    const route=f.accepted[0];
    expect(route).toBeDefined();
    f.message("pending");
    await f.service.revoke();
    expect(f.ingress.cancelRun).toHaveBeenCalledOnce();
    await f.pair();
    f.message(old);
    f.socket().feed({type:"events_api",envelope_id:"late",payload:original});
    f.message("stale",{ts:stamp(0).replace(/\d{6}$/,"000000")});
    f.rows[0].runTerminalAt="now";
    await tick(5000);
    expect(f.ingress.submit).toHaveBeenCalledOnce();
    expect(f.replies).toHaveLength(0);
    expect(f.service.isCurrentRequest({actorId:"U1",conversationId:route.conversationId,replyToMessageId:route.replyToMessageId!,
      cwd:route.cwd!,agentId:route.agentId!})).toBe(false);
    f.message("new");
    await tick();
    expect(f.accepted[1].conversationId).not.toBe(route.conversationId);
  });

  it("pins the launch revision from pairing to ingress, execution, final delivery and cold restart",async()=>{
    const f=fixture();
    f.config.agentRevision="runner-a";
    await f.service.connect();
    await f.pair();
    f.options.terminal=false;
    f.message("first");
    await tick(20);
    const sent=f.accepted[0];
    const origin={conversationId:sent.conversationId,replyToMessageId:sent.replyToMessageId!,actorId:"U1",
      agentId:sent.agentId!,cwd:sent.cwd!};
    expect(await f.service.authorizeRun(origin)).toBe(true);
    f.config.agentRevision="runner-b";
    expect(f.service.isCurrentRequest(origin)).toBe(false);
    expect(await f.service.authorizeRun(origin)).toBe(false);
    expect(()=>f.service.startPairing()).toThrow();
    f.rows[0].runTerminalAt="now";
    f.message("changed");
    await tick(2000);
    expect(f.replies).toHaveLength(0);
    await f.restart(false);
    expect(f.service.status().bindingStored).toBe(true);
    await f.service.connect();
    expect(f.service.status().paired).toBeUndefined();
    expect(()=>f.service.startPairing()).toThrow();
    f.message("new instance, old owner");
    await tick(3000);
    expect(f.ingress.submit).toHaveBeenCalledOnce();
    expect(f.replies).toHaveLength(0);
    await f.service.revoke();
    await f.pair();
    f.message("new binding");
    await tick(1000);
    expect(f.accepted[1].conversationId).not.toBe(sent.conversationId);
    expect(await f.service.authorizeRun(origin)).toBe(false);
  });

  it("rejects a stale candidate and accepts no work before the local save is committed",async()=>{
    const f=fixture();
    f.config.agentRevision="runner-a";
    f.config.pendingActivation=true;
    await f.service.connect();
    expect(f.service.status().connected).toBe(false);
    expect(()=>f.service.startPairing()).toThrow();
    f.config.pendingActivation=false;
    const challenge=f.service.startPairing();
    f.message(challenge.code);
    await tick();
    const candidate=f.service.status().candidate!;
    f.config.agentRevision="runner-b";
    await expect(f.service.confirmPairing(candidate.id)).rejects.toThrow();
    expect(f.service.status().bindingStored).toBe(false);
    expect(f.ingress.submit).not.toHaveBeenCalled();
  });

  it("stops on deactivation or identity change and ignores old socket callbacks",async()=>{
    const f=fixture();
    await f.service.connect();
    await f.pair();
    const old=f.socket();
    const msg=f.message("go");
    await tick(1);
    f.options.member=false;
    await tick(2000);
    expect(f.replies).toHaveLength(0);
    expect(f.service.status().rejected).toBe(1);
    const count=old.acks.length;
    await f.service.disconnect();
    old.feed({type:"events_api",envelope_id:"late",payload:msg});
    await tick(6000);
    expect(f.sockets).toHaveLength(1);
    expect(old.acks).toHaveLength(count);
    f.config.agentId="other";
    await f.service.connect();
    f.message("changed");
    await tick(3000);
    expect(f.ingress.submit).toHaveBeenCalledOnce();
  });
});
