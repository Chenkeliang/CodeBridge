import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import {createRequire} from "node:module";
import os from "node:os";
import path from "node:path";
import { defaultConfig, type AppConfig, type PersonalItem, type AlertIncidentView } from "@codebridge/core";
import { assignedCase, type Assignment } from "./personal-followup.js";
import { personalAssignments } from "./work-links.js";
import { Hono } from "hono";
import { registerPersonalAssistant } from "./personal-api.js";
import { isRetiredReview, PersonalAssistant } from "./personal-assistant.js";
import { verifiedDraft } from "./personal-draft.js";
import type { PersonalTransport } from "./personal-sources.js";
import type { AssistantChannel } from "./personal-notices.js";
import type { PersonalChecks } from "./personal-checks.js";

const cleanup: Array<()=>void> = [];
afterEach(()=>{while(cleanup.length) cleanup.pop()!(); vi.useRealTimers();});
const owner="ou_owner", question="复核结果出来了吗？", fact="抽样 12 条均通过。";
function message(id:string, text:string, who="ou_peer", extra: Record<string,unknown>={}) {
  return {message_id:"om_"+id,chat_id:"oc_demo",chat_name:"工作讨论",chat_type:"group",msg_type:"text",
    sender:{id:who,name:who===owner?"我":"同事"},content:text,create_time:Date.now()-30000,...extra};
}
function fixture(assignment?:(source:import("./personal-sources.js").Source,owner:string)=>Assignment|undefined,
  scanAssignments?:ReturnType<typeof personalAssignments>["scanAssignments"]) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),"cb-personal-"));
  let config:AppConfig=defaultConfig();
  config.feishu.appId="cli_demo";
  config.access={superAdmin:owner};
  const store={path:path.join(dataDir,"config.yaml"),get:()=>config,update:(f:(c:AppConfig)=>AppConfig)=>(config=f(config))};
  const input=message("demo",question,"ou_peer",{mentions:[{id:owner}]});
  const records=[input];
  const tasks:Array<Record<string,unknown>>=[],comments:Array<Record<string,unknown>>=[];
  const personalCanReply=vi.fn(async()=>true);
  const personalAccount=vi.fn(async (id:string)=>{if (id!==owner)throw Error("identity");return "本人";});
  const personalPage=vi.fn<PersonalTransport["personalPage"]>(async query=>{
    if(query.kind==="tasks")return {items:tasks};
    if(query.kind==="comments")return {items:comments};
    if(query.kind==="replies")return {items:[],comment_id:query.comment};
    if(query.kind==="message")return {messages:records.filter(r=>r.message_id===query.id)};
    if(query.kind==="thread")return {messages:records,thread_id:query.thread};
    return {messages:query.kind==="search" && query.atMe ? [input] : records};
  });
  const personalReply=vi.fn<PersonalTransport["personalReply"]>(async ()=>({message_id:"om_reply",chat_id:"oc_demo"}));
  const infer=vi.fn(async (_model:string,s:string)=>JSON.stringify(JSON.parse(s).stage==="draft" ? {reply:fact} :
    {complete:true,supported:true,safe:true,alreadyHandled:false,publicReply:true,progress:"handled",quotes:[fact]}));
  const context=vi.fn(()=>[]);
  const channel={
    sendCaseChoices:vi.fn<AssistantChannel["sendCaseChoices"]>(),
    sendCaseNotice:vi.fn<AssistantChannel["sendCaseNotice"]>(),
    updateProposalCards:vi.fn<AssistantChannel["updateProposalCards"]>(async()=>{}),
    replyAsPersonalAssistant:vi.fn<AssistantChannel["replyAsPersonalAssistant"]>(async()=>"om_public"),
  };
  let counter=0;
  channel.sendCaseChoices.mockImplementation(async()=>({messageId:"om_card"+(++counter),chatId:"oc_owner"}));
  channel.sendCaseNotice.mockImplementation(async()=>({messageId:"om_note"+(++counter),chatId:"oc_owner",displayedThrough:Date.now()}));
  const pin="c".repeat(64);
  const checks={
    current:vi.fn(()=>true),
    offers:vi.fn(async()=>[{name:"核实",group:"测试群",version:"v1",pin,summary:"只读",environment:"test",botEligible:true}]),
    investigate:vi.fn<PersonalChecks["investigate"]>(async()=>[{pin,name:"核实",text:fact,at:Date.now(),verified:true,publishable:true}]),
    recheck:vi.fn(async()=>{}),
  };
  const card=(n:number,label:string)=>({actor:owner,chatId:"oc_owner",messageId:"om_card"+(n+1),
    value:channel.sendCaseChoices.mock.calls[n]![2].find(x=>x.label===label)!.value});
  const work={prepare:true,reviewCards:true,quietStart:0,quietEnd:0,digestHour:null,followMinutes:60,checks:[{pin,botReply:false}]};
  const create=()=>{
    const service=new PersonalAssistant({dataDir,store,assignment,scanAssignments,isOwner:x=>x===owner,maintenance:()=>false,
      channel:()=>channel,checks,
      catalog:{listSessions:()=>[]},workItems:{listContextTurns:context},infer,
      transport:()=>({personalCanReply,personalAccount,personalPage,personalReply})});
    cleanup.push(()=>service.close());
    return service;
  };
  cleanup.push(()=>fs.rmSync(dataDir,{recursive:true,force:true}));
  const assistant=create();
  const enable=async (extra={})=>{
    await assistant.configure({enabled:true,model:"test/assistant",...extra},assistant.snapshot().revision);
    await assistant.refresh();
    return assistant.snapshot().items;
  };
  const draft=async(item:PersonalItem)=>
    assistant.review(item.id,item.revision,{facts:fact});
  return {dataDir,assistant,store,personalCanReply,personalAccount,personalReply,personalPage,enable,infer,records,tasks,comments,context,create,draft,channel,checks,pin,work,card};
}

describe("Personal work inbox",()=>{
  it("uses one fresh group snapshot per scan and never reuses it for a send", async()=>{
    let claimed=false;
    const cases=vi.fn<Parameters<typeof personalAssignments>[0]["caseAssignments"]>(
      rows=>rows.map(()=>claimed?"executing":undefined));
    const alerts=vi.fn(()=>[]), tasks=vi.fn(()=>()=>false);
    const probe=personalAssignments({caseAssignments:cases},alerts,tasks);
    const f=fixture(probe.assignment,probe.scanAssignments);
    f.records.push(message("next",question,"ou_peer",{mentions:[{id:owner}]}));
    const items=await f.enable();
    expect(cases.mock.calls.some(([queries])=>queries.length===2)).toBe(true);
    expect(alerts).toHaveBeenCalledTimes(1);
    expect(tasks).toHaveBeenCalledTimes(1);
    const {item,approval}=await f.draft(items[0]!);
    claimed=true;
    await expect(f.assistant.send(item.id,item.revision,approval!.token,item.draft!)).rejects.toThrow("已有人跟进");
    expect(cases.mock.calls.at(-1)?.[0]).toHaveLength(1);
    expect(f.personalReply).not.toHaveBeenCalled();
  });
  it("reports active synchronization to the maintenance barrier even before a model starts",async()=>{
    const f=fixture();
    await f.enable();
    let finish!:()=>void;
    const wait=new Promise<void>(r=>{finish=r;});
    f.personalPage.mockImplementationOnce(async()=>{await wait;return {messages:[]};});
    const sync=f.assistant.refresh();
    expect(f.assistant.hasPendingWork).toBe(true);
    finish();
    await sync;
    expect(f.assistant.hasPendingWork).toBe(false);
  });
  it.each([true,false])("keeps drafts but suppresses unapproved Web and card sends, draft-only=%s",async draftOnly=>{
    const f=fixture();
    f.personalCanReply.mockResolvedValue(draftOnly);
    const [row]=await f.enable({work:{...f.work,prepare:false,draftOnly}});
    const r=await f.draft(row!);
    expect(r.approval?.canSend).toBe(false);
    expect(r.item.draft).toBeTruthy();
    await f.assistant.requestCard(row!.id,r.item.revision);
    expect(JSON.stringify(f.channel.sendCaseChoices.mock.calls)).not.toContain("确认本人发送");
    expect(f.personalReply).not.toHaveBeenCalled();
  });
  it("refuses a revoked scope before claiming an uncertain send",async()=>{
    const f=fixture();
    const r=await f.draft((await f.enable())[0]!);
    f.personalCanReply.mockResolvedValue(false);
    await expect(f.assistant.send(r.item.id,r.item.revision,r.approval!.token,r.item.draft!)).rejects.toThrow("未发送");
    expect(f.assistant.snapshot().items[0]?.status).toBe("review");
    expect(f.personalReply).not.toHaveBeenCalled();
  });
  it("joins a later proposal outside the incremental search window, including after expiry",async()=>{
    let state:Assignment|undefined;
    const f=fixture(()=>state);
    await f.enable();
    f.personalPage.mockImplementation(async()=>({messages:[]}));
    for(const next of ["approval",undefined,"requester","closed"] as const){
      state=next;
      await f.assistant.refresh();
      expect(f.assistant.snapshot().items[0]).toMatchObject({delegated:!!next,
        status:next==="requester"?"watching":next==="closed"?"handled":"open"});
    }
  });
  it("follows the original approval and returns stopped work for manual review without auto drafting",async()=>{
    let state:Assignment|undefined="inspecting";
    const f=fixture(()=>state);
    await f.enable({work:f.work});
    for (const [next,status] of [["requester","watching"],["approval","open"],["access","open"],
        ["executing","watching"],["unknown","open"],[undefined,"open"]] as const){
      state=next;
      await f.assistant.refresh();
      expect(f.assistant.snapshot().items[0]).toMatchObject({status,delegated:!!next});
    }
    expect(f.infer).not.toHaveBeenCalled();
    expect(f.personalReply).not.toHaveBeenCalled();
  });
  it.each(["dismissed","handled"] as const)("keeps manual %s after a late version or assignment and restart",async action=>{
    let assigned=false;
    const f=fixture(()=>assigned?"active":undefined);
    const [row]=await f.enable();
    f.assistant.decide(row!.id,row!.revision,action);
    f.records[0]!.content="后来补充的原文";
    assigned=true;
    await f.assistant.refresh();
    const restored=f.create();
    const current=restored.snapshot().items[0]!;
    expect(current.status).toBe(action);
    expect(current.text).toBe(row!.text);
    expect(current.reason).toContain("保留原决定");
    await restored.refresh();
    expect(restored.snapshot().items[0]!.revision).toBe(current.revision);
    const count=f.personalPage.mock.calls.length;
    const trace=restored.followups();
    expect(trace[0]?.event).toMatchObject({kind:"personal",manualClosure:true,actionNeeded:false});
    expect(JSON.stringify(trace)).not.toContain("后来补充的原文");
    expect(f.personalPage).toHaveBeenCalledTimes(count);
    expect(f.personalReply).not.toHaveBeenCalled();
    expect(f.infer).not.toHaveBeenCalled();
    f.store.update(c=>({...c,feishu:{...c.feishu,appId:"cli_changed"}}));
    expect(restored.followups()).toEqual([]);
  });
  it("groups repeated notifications under one original incident and never treats its bot as a human",async()=>{
    const f=fixture((source)=>source.target.kind==="im" && source.target.root==="om_root"?"active":undefined);
    Object.assign(f.records[0]!,{root_id:"om_root",sender:{id:"cli_alert",sender_type:"app"}});
    f.records.push(message("next","请关注进展","cli_alert",{root_id:"om_root",mentions:[{id:owner}],
      sender:{id:"cli_alert",sender_type:"app"}}));
    const rows=await f.enable({work:f.work});
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({status:"watching",canReply:false});
    expect(f.infer).not.toHaveBeenCalled();
  });
  it("holds a model-identified promise even if the wording has no fixed trigger",async()=>{
    const f=fixture(),row=(await f.enable())[0]!;
    f.infer.mockResolvedValue(JSON.stringify({complete:true,supported:true,safe:true,alreadyHandled:false,progress:"following",quotes:[fact]}));
    const text="等我这边的消息。";
    const next=await f.assistant.review(row.id,row.revision,{facts:fact,edit:text});
    const sent=await f.assistant.send(row.id,next.item.revision,next.approval!.token,text);
    expect(sent).toMatchObject({status:"following",lastReply:{text}});
  });
  it("keeps a complete chat eligible if a wiki comment lane is inaccessible, but pauses on missing messages",async()=>{
    vi.useFakeTimers({toFake:["Date"]});
    const f=fixture(),read=f.personalPage.getMockImplementation()!;
    const extra={work:f.work,watchDocuments:["https://example.feishu.cn/wiki/abc"]};
    await f.enable(extra);
    let broken=false;
    f.personalPage.mockImplementation(async q=>{
      if(q.kind==="comments"||broken&&q.kind==="search"&&q.atMe)throw Error("unavailable");
      return read(q);
    });
    vi.setSystemTime(Date.now()+90_000);
    f.records.push(message("first","帮忙核查", "ou_peer",{mentions:[{id:owner}]}));
    await f.assistant.refresh();
    expect(f.assistant.snapshot().lastSync?.issues.join("")).toContain("文档");
    expect(f.checks.investigate).toHaveBeenCalledTimes(1);
    broken=true;
    vi.setSystemTime(Date.now()+90_000);
    f.records.push(message("later","另一条核查","ou_peer",{mentions:[{id:owner}]}));
    await f.assistant.refresh();
    expect(f.checks.investigate).toHaveBeenCalledTimes(1);
  });
  it("defers to the original bot/task, resurfaces an owner decision and mirrors closure without a second run",async()=>{
    const incident:AlertIncidentView={id:"om_alert",chatId:"oc_demo",status:"waiting",senderAppId:"cli_other",
      summary:"private",content:"private",firstSeenAt:"",lastSeenAt:"",repeatCount:1,sourceMessageIds:["om_alert"],
      responsibleOpenIds:[owner],approverOpenIds:[],sessionId:null,dismissal:null};
    let active=true;
    const f=fixture((source,user)=>assignedCase(source,user,[incident],(_chat,id)=>active&&id==="om_alert"));
    Object.assign(f.records[0]!,{root_id:"om_alert",sender:{id:"cli_bot",sender_type:"app",name:"通知"}});
    const [initial]=await f.enable({work:f.work});
    expect(initial).toMatchObject({status:"watching",delegated:true,canReply:false});
    active=false;
    await f.assistant.refresh();
    expect(f.assistant.snapshot().items[0]).toMatchObject({status:"open",delegated:true,canReply:false});
    incident.responsibleOpenIds=["ou_other"];
    await f.assistant.refresh();
    expect(f.assistant.snapshot().items[0]?.status).toBe("watching");
    incident.status="resolved";
    await f.assistant.refresh();
    expect(f.assistant.snapshot().items[0]?.status).toBe("handled");
    expect(f.infer).not.toHaveBeenCalled();
    expect(f.personalReply).not.toHaveBeenCalled();
    expect(f.channel.sendCaseChoices).not.toHaveBeenCalled();
  });
  it("does not send an already approved reply if a native task claims the same source",async()=>{
    let delegated=false;
    const f=fixture(()=>delegated?"active":undefined);
    const {item,approval}=await f.draft((await f.enable())[0]!);
    delegated=true;
    await expect(f.assistant.send(item.id,item.revision,approval!.token,item.draft!)).rejects.toThrow("已有人跟进");
    expect(f.personalReply).not.toHaveBeenCalled();
  });
  it("does not run a second investigation after a bot replied to this exact question",async()=>{
    const f=fixture();
    f.records.push(message("external","正在处理","cli_other",{sender:{id:"cli_other",sender_type:"app"},reply_to:"om_demo",create_time:Date.now()}));
    const row=(await f.enable({work:f.work}))[0]!;
    const result=await f.assistant.review(row.id,row.revision,{facts:"",investigate:true});
    expect(result.item).toMatchObject({status:"watching",canReply:false});
    expect(f.checks.investigate).not.toHaveBeenCalled();
    expect(f.infer).not.toHaveBeenCalled();
  });
  it.each(["我先查一下，稍后同步。","已提交，等仓库回执。","我会核对这批记录。"])(
    "retains an open promise after confirmed delivery of %s",async text=>{
      const f=fixture();
      const row=(await f.enable({checkReplies:true,work:f.work}))[0]!;
      f.infer.mockResolvedValueOnce(JSON.stringify({complete:true,supported:true,safe:true,alreadyHandled:false,progress:"following",quotes:[fact]}));
      const {item,approval}=await f.assistant.review(row.id,row.revision,{facts:fact,edit:text});
      const ack=await f.assistant.send(item.id,item.revision,approval!.token,text);
      expect(ack).toMatchObject({status:"following",lastReply:{text,as:"user"},monitoring:false});
      expect(ack.nextCheck).toBeGreaterThan(Date.now());
      f.records.push(message("reply",text,owner,{reply_to:"om_demo",create_time:Date.now()}));
      await f.assistant.refresh();
      expect(f.assistant.snapshot().items[0]?.status).toBe("following");
      f.infer.mockResolvedValue(JSON.stringify({status:"handled",index:1,quote:"已处理完毕"}));
      f.records.push(message("final","已处理完毕",owner,{reply_to:"om_demo",create_time:Date.now()+2000}));
      await f.assistant.refresh();
      expect(f.assistant.snapshot().items[0]?.status).toBe("handled");
      expect(f.personalReply).toHaveBeenCalledTimes(1);
    });
  it("links an answer to the exact waiting request sent through a card and never to another person",async()=>{
    const f=fixture();
    const text="请把申请编号发我。";
    f.infer.mockResolvedValue(JSON.stringify({complete:true,supported:true,safe:true,alreadyHandled:false,progress:"waiting",quotes:[fact]}));
    const row=(await f.enable({work:f.work}))[0]!;
    const {item}=await f.assistant.review(row.id,row.revision,{facts:fact,edit:text});
    await f.assistant.requestCard(item.id,item.revision);
    await f.assistant.handleCard(f.card(0,"确认本人发送"));
    expect(f.assistant.snapshot().items[0]?.status).toBe("waiting");
    const at=Date.now();
    f.records.push(message("reply",text,owner,{reply_to:"om_demo",create_time:at}));
    f.records.push(message("wrong","其他人回复","ou_other",{reply_to:"om_reply",create_time:at+1000}));
    await f.assistant.refresh();
    expect(f.assistant.snapshot().items.find(i=>i.id===item.id)?.status).toBe("waiting");
    f.records.push(message("details","补充编号 T511","ou_peer",{reply_to:"om_reply",create_time:at+2000}));
    await f.assistant.refresh();
    expect(f.assistant.snapshot().items.find(i=>i.id===item.id)).toMatchObject({status:"handled",reason:expect.stringContaining("关联消息")});
    expect(f.personalReply).toHaveBeenCalledTimes(1);
  });
  it("supports only the verified host binding on managed installations with no explicit superAdmin",async()=>{
    const f=fixture();
    f.store.update(c=>({...c,access:{admins:["ou_admin"]}}));
    expect(f.assistant.snapshot().ownerConfigured).toBe(false);
    f.store.update(c=>({...c,access:{admins:["ou_admin",owner]}}));
    expect((await f.enable()).length).toBeGreaterThan(0);
    f.store.update(c=>({...c,access:{admins:[owner],superAdmin:"ou_admin"}}));
    expect(f.assistant.snapshot().settings.enabled).toBe(false);
  });
  it.each(["native reply","same thread","unknown order","someone else replied"])(
    "never answers from a stale minute-resolution search when the live list contains %s",async scenario=>{
      vi.useFakeTimers({toFake:["Date"]});
      vi.setSystemTime(new Date(2026,4,5,9,30));
      const f=fixture();
      await f.enable({work:{...f.work,checks:[{pin:f.pin,botReply:true}]}});
      await f.assistant.requestAuthority(f.assistant.snapshot().revision);
      await f.assistant.handleCard(f.card(0,"允许本群这项答复"));
      vi.setSystemTime(new Date(2026,4,5,9,32,45));
      const thread=scenario==="same thread"?"omt_same":undefined;
      const ask=message("minute","请核查这条记录","ou_peer",{mentions:[{id:owner}],thread_id:thread,
        create_time:"2026-05-05 09:32",thread_message_position:thread?"200":undefined});
      const answer=message("mine","收到，我看下",scenario==="someone else replied"?"ou_colleague":owner,
        {reply_to:scenario==="native reply"?"om_minute":undefined,thread_id:thread,
          create_time:"2026-05-05 09:32",thread_message_position:thread?"201":undefined});
      f.records.push(ask);
      const before=f.personalPage.getMockImplementation()!;
      f.personalPage.mockImplementation(async q=>q.kind==="thread"||q.kind==="chat"?
        {messages:[answer,ask],thread_id:thread}:before(q));
      await f.assistant.refresh();
      expect(f.channel.replyAsPersonalAssistant).not.toHaveBeenCalled();
      expect(f.channel.sendCaseChoices).toHaveBeenCalledTimes(1);
      expect(f.checks.investigate).not.toHaveBeenCalled();
      expect(f.assistant.snapshot().items.find(i=>i.text===ask.content)?.status).toBe(
        scenario==="same thread"||scenario==="native reply"?"following":"open");
    });
  it("keeps an earlier same-minute reply out of a later message using Feishu position numbers",async()=>{
    const f=fixture();
    Object.assign(f.records[0]!,{create_time:"2026-05-05 09:33",message_position:"101"});
    f.records.push(message("prior","上一件事处理完了",owner,{create_time:"2026-05-05 09:33",message_position:"99"}));
    const [row]=await f.enable();
    const read=await f.assistant.review(row!.id,row!.revision);
    expect(read.observation).toContain("未找到");
    expect(read.context).toHaveLength(1);
  });

  it("does not promote an untrusted citation to a verified fact when the owner edits a card",async()=>{
    const f=fixture();
    f.infer.mockResolvedValue(JSON.stringify({complete:true,supported:true,safe:true,alreadyHandled:false,progress:"waiting",requiresFacts:false,quotes:[question]}));
    const [row]=await f.enable({work:f.work});
    const ready=await f.assistant.review(row!.id,row!.revision,{facts:"",edit:"需要核对哪一批？"});
    await f.assistant.requestCard(ready.item.id,ready.item.revision);
    f.infer.mockResolvedValue(JSON.stringify({complete:true,supported:true,safe:true,alreadyHandled:false,progress:"handled",requiresFacts:true,quotes:[question]}));
    const quote={messageId:"om_edit",chatId:"oc_owner",replyToMessageId:"om_card1",senderId:owner,
      senderKind:"user" as const,chatType:"p2p" as const,content:"已经处理完成。",rawContentType:"text"};
    f.records.push(message("edit",quote.content,owner,{chat_id:"oc_owner",chat_type:"p2p",reply_to:"om_card1"}));
    expect(await f.assistant.editFromQuote(quote)).toBe(true);
    expect(JSON.parse(f.infer.mock.calls.at(-1)![1]).verifiedFacts).toBe("");
    expect(f.channel.sendCaseChoices).toHaveBeenCalledTimes(1);
    expect(f.personalReply).not.toHaveBeenCalled();
  });

  it("notifies once for a blocked investigation and does not remind again when a sibling is closed",async()=>{
    vi.useFakeTimers({toFake:["Date"]});
    const f=fixture();
    await f.enable({work:f.work});
    f.checks.investigate.mockRejectedValue(Error("unable to verify"));
    vi.setSystemTime(Date.now()+60_000);
    f.records.push(message("blocked","需核查","ou_peer",{mentions:[{id:owner}]}),
      message("another","请帮看一下","ou_another",{mentions:[{id:owner}],thread_id:"omt_second"}));
    await f.assistant.refresh();
    expect(f.channel.sendCaseNotice).toHaveBeenCalledTimes(1);
    expect(f.channel.sendCaseNotice.mock.calls[0]![1]).toContain("2 件");
    expect(f.channel.sendCaseNotice.mock.calls[0]![1]).not.toContain("需核查");
    const first=f.assistant.snapshot().items.find(i=>i.text==="需核查")!;
    f.assistant.decide(first.id,first.revision,"handled");
    await f.assistant.refresh();
    expect(f.channel.sendCaseNotice).toHaveBeenCalledTimes(1);
    expect(f.channel.sendCaseChoices).not.toHaveBeenCalled();
    expect(f.personalReply).not.toHaveBeenCalled();
  });

  it("moves waiting to the requester's new message without closing the new issue or using a different chat",async()=>{
    const f=fixture();
    const now=Date.now();
    f.records.push(message("ask","请把编号发我",owner,{reply_to:"om_demo",create_time:now-10000}));
    f.infer.mockResolvedValue(JSON.stringify({status:"waiting",index:1,quote:"请把编号"}));
    const [initial]=await f.enable({checkReplies:true,work:f.work});
    expect(initial?.status).toBe("waiting");
    f.records.push(message("other","另一个群","ou_peer",{reply_to:"om_ask",chat_id:"oc_other",create_time:now-4000}));
    await f.assistant.refresh();
    expect(f.assistant.snapshot().items.find(r=>r.id===initial!.id)?.status).toBe("waiting");
    f.records.push(message("details","补充资料 SAMPLE-240403","ou_peer",{reply_to:"om_ask",create_time:now-1000}));
    await f.assistant.refresh();
    const rows=f.assistant.snapshot().items;
    const next=rows.find(r=>r.text.includes("SAMPLE-240403"))!;
    expect(next).toMatchObject({status:"open",relatedIds:[initial!.id]});
    expect(rows.find(r=>r.id===initial!.id)).toMatchObject({status:"handled",relatedIds:[next.id]});
    expect(f.personalReply).not.toHaveBeenCalled();
  });
  it("continues a request across a rolling window via the native reply without transmitting older history",async()=>{
    vi.useFakeTimers({toFake:["Date"]});
    const f=fixture();
    f.records.push(message("request","能否提供编号？",owner,{reply_to:"om_demo",create_time:Date.now()-1000}));
    f.infer.mockResolvedValue(JSON.stringify({status:"waiting",index:1,quote:"提供编号"}));
    const [old]=await f.enable({lookbackHours:1,checkReplies:true,work:f.work});
    f.infer.mockClear();
    expect(old?.status).toBe("waiting");
    vi.setSystemTime(Date.now()+86400_000);
    f.records.splice(0);
    const all=f.personalPage.getMockImplementation()!;
    f.personalPage.mockImplementation(async q=>q.kind==="search" ? {messages:q.atMe?[]:f.records} : all(q));
    await f.assistant.refresh();
    f.records.push(message("elsewhere","另一群的消息","ou_peer",{chat_id:"oc_other",reply_to:"om_request"}),
      message("reply","补充编号 SAMPLE-5427","ou_peer",{reply_to:"om_request"}));
    await f.assistant.refresh();
    const rows=f.assistant.snapshot().items;
    expect(rows).toHaveLength(2);
    expect(rows.find(i=>i.id!==old?.id)).toMatchObject({relatedIds:[old!.id],status:"open",text:"补充编号 SAMPLE-5427"});
    expect(rows.find(i=>i.id===old!.id)?.status).toBe("handled");
    expect(f.infer).not.toHaveBeenCalled();
  });
  it("recognizes a later native owner response to an older item, without matching a different group",async()=>{
    vi.useFakeTimers({toFake:["Date"]});
    const f=fixture();
    const [old]=await f.enable({lookbackHours:1});
    vi.setSystemTime(Date.now()+86400_000);
    f.records.splice(0);
    f.personalPage.mockImplementation(async q=>q.kind==="search" ? {messages:q.atMe?[]:f.records} : {items:[]});
    f.records.push(message("wrong","已解决",owner,{chat_id:"oc_other",reply_to:"om_demo"}));
    await f.assistant.refresh();
    expect(f.assistant.snapshot().items[0]?.status).toBe("open");
    f.records.push(message("late","已解决",owner,{reply_to:"om_demo"}));
    await f.assistant.refresh();
    expect(f.assistant.snapshot().items[0]).toMatchObject({id:old!.id,status:"following",reason:expect.stringContaining("尚未核实")});
    expect(f.personalReply).not.toHaveBeenCalled();
  });
  it("holds duplicate approved results for the same object across message ids and never repeats an uncertain app post",async()=>{
    vi.useFakeTimers({toFake:["Date"]});
    const f=fixture();
    f.checks.investigate.mockResolvedValue([{pin:f.pin,name:"核实",text:fact,at:Date.now(),verified:true,publishable:true,subject:"object-one"}]);
    await f.enable({work:{...f.work,checks:[{pin:f.pin,botReply:true}]}});
    await f.assistant.requestAuthority(f.assistant.snapshot().revision);
    await f.assistant.handleCard(f.card(0,"允许本群这项答复"));
    f.channel.replyAsPersonalAssistant.mockRejectedValueOnce(Error("lost"));
    for(let i=1;i<=2;i++){
      vi.setSystemTime(Date.now()+60000);
      f.records.push(message("same"+i,"再查一次"+i,"ou_peer",{mentions:[{id:owner}]}));
      await f.assistant.refresh();
    }
    expect(f.channel.replyAsPersonalAssistant).toHaveBeenCalledTimes(1);
    expect(f.personalReply).not.toHaveBeenCalled();
    const rows=f.assistant.snapshot().items;
    const uncertain=rows.find(i=>i.status==="unknown")!;
    expect(uncertain.deliveryAs).toBe("app");
    expect(rows.some(i=>i.reason.includes("相同事项"))).toBe(true);
    const lostAt=Date.now();
    vi.setSystemTime(lostAt+2*3600_000);
    f.records.push(message("same3","还有结果吗","ou_peer",{mentions:[{id:owner}]}));
    await f.assistant.refresh();
    expect(f.channel.replyAsPersonalAssistant).toHaveBeenCalledTimes(1);
    f.records.push(message("receipt",fact,"cli_demo",{reply_to:"om_same1",create_time:Date.now()}));
    expect((await f.assistant.review(uncertain.id,uncertain.revision)).item.status).toBe("sent");
    expect(f.channel.replyAsPersonalAssistant).toHaveBeenCalledTimes(1);
  });
  it("declines private cards with stale settings and refuses to send past a late revocation",async()=>{
    const f=fixture();
    const [row]=await f.enable({work:f.work});
    const first=await f.draft(row!);
    await f.assistant.requestCard(row!.id,first.item.revision);
    const old=f.card(0,"确认本人发送");
    await f.assistant.configure(f.assistant.snapshot().settings,f.assistant.snapshot().revision);
    await f.assistant.handleCard(old);
    expect(f.personalReply).not.toHaveBeenCalled();
    const held=f.assistant.snapshot().items[0]!;
    const next=await f.assistant.review(held.id,held.revision,{facts:"",investigate:true});
    f.checks.current.mockReturnValueOnce(false);
    await expect(f.assistant.send(held.id,next.item.revision,next.approval!.token,fact)).rejects.toThrow();
    expect(f.personalReply).not.toHaveBeenCalled();
  });
  it("allows fresh private approval after a previous request expires without accepting a stale code",async()=>{
    vi.useFakeTimers({toFake:["Date"]});
    const f=fixture();
    await f.enable({work:{...f.work,checks:[{pin:f.pin,botReply:true}]}});
    const version=f.assistant.snapshot().revision;
    await f.assistant.requestAuthority(version);
    const expired=f.card(0,"允许本群这项答复");
    vi.setSystemTime(Date.now()+310000);
    await f.assistant.requestAuthority(version);
    const current=f.card(1,"允许本群这项答复");
    await f.assistant.handleCard(expired);
    expect(f.assistant.snapshot().approvedPins).toEqual([]);
    await f.assistant.handleCard(current);
    expect(f.assistant.snapshot().approvedPins).toEqual([f.pin]);
  });
  it("honors quiet hours including across midnight, defers a daily digest and delivers it once",async()=>{
    vi.useFakeTimers({toFake:["Date"]});
    const f=fixture();
    vi.setSystemTime(new Date(2026,3,7,6,30));
    await f.enable({work:{...f.work,quietStart:22,quietEnd:8,digestHour:6}});
    expect(f.channel.sendCaseNotice).not.toHaveBeenCalled();
    vi.setSystemTime(new Date(2026,3,7,8,1));
    await f.assistant.refresh();
    await f.assistant.refresh();
    expect(f.channel.sendCaseNotice).toHaveBeenCalledTimes(1);
    expect(f.channel.sendCaseNotice.mock.calls[0]?.[1]).toContain("本人确认发送");
    expect(f.channel.sendCaseNotice.mock.calls[0]?.[1]).not.toContain(question);
  });

  it.each([
    ["收到，我看下","following"], ["请把订单号私发我","waiting"], ["抽样 12 条均通过。","handled"],
    ["尚不确定是否已经处理，我再跟进。","following"], ["还不确定是否已恢复","following"],
  ])("distinguishes acknowledgement, waiting and completion for %s",async(text,expected)=>{
    const f=fixture();
    f.records.push(message("answer",text,owner,{reply_to:"om_demo",create_time:Date.now()}));
    f.infer.mockResolvedValue(JSON.stringify({status:expected,index:1,quote:text}));
    const [item]=await f.enable({work:f.work,checkReplies:true});
    expect(item!.status).toBe(expected);
    expect(!!item!.nextCheck).toBe(expected!=="handled");
    await f.assistant.refresh();
    expect(f.assistant.snapshot().items[0]!.revision).toBe(item!.revision);
    expect(f.channel.sendCaseChoices).not.toHaveBeenCalled();
    expect(f.personalReply).not.toHaveBeenCalled();
  });
  it("requires this private message and the real owner and accepts only one choice, even after restart",async()=>{
    const f=fixture();
    const [item]=await f.enable({work:f.work});
    const draft=await f.draft(item!);
    const sent=await f.assistant.requestCard(item!.id,draft.item.revision);
    expect(sent.items[0]?.cardStatus).toBe("sent");
    const event=f.card(0,"确认本人发送");
    expect(JSON.stringify(f.channel.sendCaseChoices.mock.calls[0]?.[3])).toContain(fact);
    for(const bad of [{actor:"ou_fake"},{chatId:"oc_wrong"},{messageId:"om_wrong"},{value:{...event.value,token:"fake"}}]){
      await f.assistant.handleCard({...event,...bad});
    }
    await expect(f.assistant.send(item!.id,draft.item.revision,draft.approval!.token,fact)).rejects.toThrow();
    expect(f.personalReply).not.toHaveBeenCalled();
    f.assistant.close();
    const reopened=f.create();
    await Promise.all([reopened.handleCard(event),reopened.handleCard(event)]);
    expect(f.personalReply).toHaveBeenCalledTimes(1);
    expect(reopened.snapshot().items[0]?.status).toBe("sent");
  });
  it("recognizes a retired review card after restart without reactivating the inbox",async()=>{
    const f=fixture();
    const proposal=await f.draft((await f.enable({work:f.work}))[0]!);
    await f.assistant.requestCard(proposal.item.id,proposal.item.revision);
    const card=f.card(0,"修改回复");
    await f.assistant.configure({enabled:false},f.assistant.snapshot().revision);
    f.assistant.close();
    const db=path.join(f.dataDir,"personal-assistant.sqlite");
    const next=f.create();
    f.personalAccount.mockClear();
    const quote={messageId:"om_normal",chatId:"oc_owner",replyToMessageId:"om_other",senderId:owner,
      senderKind:"user" as const,chatType:"p2p" as const,content:"继续",rawContentType:"text"};
    expect(await next.editFromQuote(quote)).toBe(false);
    expect(await next.editFromQuote({...quote,replyToMessageId:card.messageId})).toBe(true);
    const binding=f.store.get().personalAssistant!.binding;
    expect(isRetiredReview(f.dataDir,binding,{...quote,replyToMessageId:card.messageId})).toBe(true);
    expect(isRetiredReview(f.dataDir,undefined,quote)).toBe(false);
    expect(isRetiredReview(f.dataDir,binding,quote)).toBe(false);
    expect(f.personalAccount).not.toHaveBeenCalled();
    fs.chmodSync(db,0o644);
    await expect(next.editFromQuote(quote)).rejects.toThrow("Unsafe database file");
    expect(fs.statSync(db).mode&0o777).toBe(0o644);
    expect(f.personalReply).not.toHaveBeenCalled();
  });
  it("requires a native parent check when a bound inbox is missing or a review card lacks its receipt",async()=>{
    const f=fixture();
    const proposal=await f.draft((await f.enable({work:f.work}))[0]!);
    f.channel.sendCaseChoices.mockRejectedValueOnce(Error("lost"));
    await expect(f.assistant.requestCard(proposal.item.id,proposal.item.revision)).rejects.toThrow();
    const quote={messageId:"om_body",chatId:"oc_owner",replyToMessageId:"om_unknown",senderId:owner,
      senderKind:"user" as const,chatType:"p2p" as const,content:"修改后的草稿",rawContentType:"text"};
    await expect(f.assistant.editFromQuote(quote)).rejects.toThrow();
    f.assistant.close();
    const file=path.join(f.dataDir,"personal-assistant.sqlite");
    fs.renameSync(file,file+".offline");
    const next=f.create();
    await expect(next.editFromQuote(quote)).rejects.toThrow();
    expect(fs.existsSync(file)).toBe(false);
    expect(f.personalReply).not.toHaveBeenCalled();
  });
  it("makes a new owner card for a quoted edit, verifies the native parent, and never sends on edit alone",async()=>{
    const f=fixture();
    const proposal=await f.draft((await f.enable({work:f.work}))[0]!);
    await f.assistant.requestCard(proposal.item.id,proposal.item.revision);
    const editing=f.card(0,"修改回复");
    await f.assistant.handleCard(editing);
    const quote={messageId:"om_edit",chatId:"oc_owner",replyToMessageId:editing.messageId,senderId:owner,
      senderKind:"user" as const,chatType:"p2p" as const,content:"复核的 12 条都通过了。",rawContentType:"text"};
    expect(await f.assistant.editFromQuote({...quote,replyToMessageId:"om_other"})).toBe(false);
    f.records.push(message("edit",quote.content,owner,{chat_id:"oc_owner",chat_type:"p2p",reply_to:"om_card1"}));
    const resolve=f.personalPage.getMockImplementation()!;
    f.personalPage.mockImplementation(async q=>q.kind==="chat" ? {messages:f.records.filter(r=>r.chat_id===q.chat)} : resolve(q));
    expect(await f.assistant.editFromQuote(quote)).toBe(true);
    expect(f.channel.sendCaseChoices).toHaveBeenCalledTimes(2);
    await f.assistant.handleCard(f.card(0,"确认本人发送"));
    expect(f.personalReply).not.toHaveBeenCalled();
    await f.assistant.handleCard(f.card(1,"确认本人发送"));
    expect(f.personalReply).toHaveBeenCalledWith(expect.objectContaining({message:"om_demo"}),quote.content,expect.any(String));
  });
  it("rechecks a card, supports takeover and refuses to act when the owner already spoke",async()=>{
    const f=fixture();
    const draft=await f.draft((await f.enable({work:f.work}))[0]!);
    await f.assistant.requestCard(draft.item.id,draft.item.revision);
    await f.assistant.handleCard(f.card(0,"继续核查"));
    expect(f.checks.investigate).toHaveBeenCalledTimes(1);
    expect(f.channel.sendCaseChoices).toHaveBeenCalledTimes(2);
    await f.assistant.handleCard(f.card(1,"我来处理"));
    expect(f.assistant.snapshot().items[0]?.status).toBe("following");
    await f.assistant.handleCard(f.card(1,"确认本人发送"));
    expect(f.personalReply).not.toHaveBeenCalled();
  });
  it("requires separate owner consent for the exact group pin and delivers a future verified answer once as the app",async()=>{
    vi.useFakeTimers({toFake:["Date"]});
    const f=fixture();
    await f.enable({work:{...f.work,checks:[{pin:f.pin,botReply:true}]}});
    expect(f.checks.investigate).not.toHaveBeenCalled();
    const revision=f.assistant.snapshot().revision;
    await f.assistant.requestAuthority(revision);
    const event=f.card(0,"允许本群这项答复");
    await f.assistant.handleCard({...event,actor:"ou_wrong"});
    expect(f.assistant.snapshot().approvedPins).toEqual([]);
    await f.assistant.handleCard(event);
    expect(f.assistant.snapshot().approvedPins).toEqual([f.pin]);
    vi.setSystemTime(Date.now()+60_000);
    f.records.push(message("second","请帮忙核查这组记录","ou_peer",{mentions:[{id:owner}]}));
    await f.assistant.refresh();
    await f.assistant.refresh();
    expect(f.channel.replyAsPersonalAssistant).toHaveBeenCalledTimes(1);
    expect(f.channel.replyAsPersonalAssistant).toHaveBeenCalledWith("cli_demo",owner,"om_second",false,fact,expect.any(String),"oc_demo");
    expect(f.assistant.snapshot().items.find(i=>i.status==="sent")?.deliveryAs).toBe("app");
    expect(f.personalReply).not.toHaveBeenCalled();
    await f.assistant.configure(f.assistant.snapshot().settings,revision);
    expect(f.assistant.snapshot().approvedPins).toEqual([]);
  });
  it("leaves auto-sends disabled for an old message, new context, manually handled item or missing business verification",async()=>{
    vi.useFakeTimers({toFake:["Date"]});
    const f=fixture();
    const [old]=await f.enable({work:{...f.work,checks:[{pin:f.pin,botReply:true}]}});
    await f.assistant.requestAuthority(f.assistant.snapshot().revision);
    await f.assistant.handleCard(f.card(0,"允许本群这项答复"));
    f.assistant.decide(old!.id,old!.revision,"following");
    vi.setSystemTime(Date.now()+60_000);
    f.checks.investigate.mockResolvedValueOnce([{pin:f.pin,name:"核查",text:"待核实",at:Date.now(),verified:false,publishable:false}]);
    f.records.push(message("second","有进展吗？","ou_peer",{mentions:[{id:owner}]}));
    await f.assistant.refresh();
    expect(f.assistant.snapshot().items.some(r=>r.reason.includes("缺少明确核验"))).toBe(true);
    expect(f.channel.replyAsPersonalAssistant).not.toHaveBeenCalled();
    expect(f.personalReply).not.toHaveBeenCalled();
  });
  it("persists the successful scan frontier and does not flood the owner when catching up or restarting",async()=>{
    vi.useFakeTimers({toFake:["Date"]});
    const f=fixture(),now=Date.now();
    const [row]=await f.enable({lookbackHours:1,work:{...f.work,digestHour:new Date(now).getHours()}});
    expect(f.channel.sendCaseNotice).toHaveBeenCalledTimes(1);
    await f.assistant.refresh();
    expect(f.channel.sendCaseNotice).toHaveBeenCalledTimes(1);
    f.assistant.decide(row!.id,row!.revision,"waiting");
    vi.setSystemTime(now+4*3600000);
    f.personalPage.mockRejectedValueOnce(Error("missing page"));
    await f.assistant.refresh();
    expect(f.assistant.snapshot().lastSync?.completeThrough).toBe(now);
    await f.assistant.refresh();
    await f.assistant.refresh();
    expect(f.channel.sendCaseNotice).toHaveBeenCalledTimes(2);
    expect(f.personalPage.mock.calls.some(([q])=>q.kind==="search"&&Date.parse(q.start)<=now-100_000&&Date.parse(q.end)>now)).toBe(true);
    vi.setSystemTime(now+9*86400000);
    await f.assistant.refresh();
    expect(f.assistant.snapshot().lastSync?.issues.join("")).toContain("离线间隔超过");
  });
  it("does not expand a new reading scope into a gap while the assistant was disabled",async()=>{
    vi.useFakeTimers({toFake:["Date"]});
    const f=fixture();
    await f.enable({lookbackHours:24});
    await f.assistant.configure({enabled:false},f.assistant.snapshot().revision);
    vi.setSystemTime(Date.now()+2*86400_000);
    await f.enable({lookbackHours:1});
    expect(f.assistant.snapshot().lastSync?.since).toBe(Date.now()-3600_000);
  });
  it("groups matching references locally without copying a different chat's content to the model",async()=>{
    const f=fixture();
    f.records[0]!.content="核查 SAMPLE-10086";
    f.records.push(message("other","另一个私聊 SAMPLE-10086","ou_other",{chat_type:"p2p",chat_id:"oc_other"}));
    const rows=await f.enable();
    expect(rows.every(r=>r.related===1)).toBe(true);
    expect(rows[0]!.relatedIds).toContain(rows[1]!.id);
    expect(f.infer).not.toHaveBeenCalled();
    f.assistant.decide(rows[0]!.id,rows[0]!.revision,"handled");
    expect(f.assistant.snapshot().items.find(i=>i.id===rows[1]!.id)?.status).toBe("open");
  });
  it("optionally checks unquoted DM follow-ups, only from this conversation, and never sends or closes by inference",async()=>{
    const f=fixture();
    f.records.push(message("dm","验收结论如何？","ou_contact",{chat_type:"p2p",chat_id:"oc_private"}),
      message("sibling","别的私聊",owner,{chat_type:"p2p",chat_id:"oc_other",create_time:Date.now()}),
      message("my_reply","已经验收完成。",owner,{chat_type:"p2p",chat_id:"oc_private",create_time:Date.now()}));
    await f.enable();
    expect(f.infer).not.toHaveBeenCalled();
    f.infer.mockResolvedValue(JSON.stringify({status:"handled",index:1,quote:"验收完成"}));
    const row=(await f.enable({checkReplies:true})).find(r=>r.kind==="direct")!;
    expect(row).toMatchObject({status:"review",possibleReply:true});
    const payload=JSON.parse(f.infer.mock.calls[0]![1]);
    expect(payload).toMatchObject({stage:"context",context:[{mine:false,text:"验收结论如何？"},{mine:true,text:"已经验收完成。"}]});
    expect(payload.context.length).toBe(2);
    await expect(f.draft(row)).rejects.toThrow();
    f.assistant.decide(row.id,row.revision,"reopen");
    await f.assistant.refresh();
    expect(f.infer).toHaveBeenCalledTimes(1);
    expect(f.assistant.snapshot().items.find(i=>i.id===row.id)?.status).toBe("open");
    expect(f.personalReply).not.toHaveBeenCalled();
  });
  it("uses the authoritative original even when the chat list omits chat_id and mentions",async()=>{
    const f=fixture();
    const [row]=await f.enable();
    const full=f.personalPage.getMockImplementation()!;
    f.personalPage.mockImplementation(async q=>q.kind==="chat"
      ? {messages:f.records.map(r=>({...r,chat_id:undefined,mentions:undefined}))}
      : full(q));
    const {item,approval}=await f.draft(row!);
    expect(item.status).toBe("review");
    Object.assign(f.records[0]!,{thread_id:"omt_new"});
    const moved=await f.assistant.send(item.id,item.revision,approval!.token,fact);
    expect(moved.reason).toContain("未发送");
    expect(f.personalReply).not.toHaveBeenCalled();
    await f.assistant.refresh();
    const next=await f.draft(f.assistant.snapshot().items[0]!);
    await f.assistant.send(next.item.id,next.item.revision,next.approval!.token,fact);
    expect(f.personalReply).toHaveBeenCalledWith({message:"om_demo",thread:true},fact,expect.any(String));
  });
  it("treats a committed but unfinished claim as unknown on another process even after inspection",async()=>{
    const f=fixture();
    const {item,approval}=await f.draft((await f.enable())[0]!);
    let complete!:(r:Record<string,unknown>)=>void;
    f.personalReply.mockImplementationOnce(()=>new Promise(resolve=>{complete=resolve;}));
    const sending=f.assistant.send(item.id,item.revision,approval!.token,fact);
    await vi.waitFor(()=>expect(f.personalReply).toHaveBeenCalledTimes(1));
    const next=f.create(), unresolved=next.snapshot().items[0]!;
    expect(unresolved.status).toBe("unknown");
    expect(next.followups()[0]?.facts?.factState).toBe("unknown");
    expect(f.assistant.followups()[0]?.facts?.execution).toBe("running");
    expect((await next.review(item.id,unresolved.revision)).item.status).toBe("unknown");
    await expect(next.send(item.id,item.revision,approval!.token,fact)).rejects.toThrow();
    complete({message_id:"om_result",chat_id:"oc_demo"});
    expect((await sending).status).toBe("sent");
    expect(f.assistant.followups()[0]?.facts).toMatchObject({execution:"ended",factState:"unverified"});
    expect(f.personalReply).toHaveBeenCalledTimes(1);
  });
  it("continues a filtered Feishu search without trusting other notices or bad cursors",async()=>{
    const f=fixture(),second=message("later","second DM","ou_friend",{chat_type:"p2p"});
    let notice="Some restricted messages were filtered from the search results; use page_token to continue when has_more is true.";
    let token="next";
    f.personalPage.mockImplementation(async (q,cursor)=>{
      if(q.kind==="tasks")return {items:[]};
      if(q.kind!=="search" || q.audience!=="people")return {messages:[]};
      return cursor?{messages:[second],has_more:false}:{messages:[],has_more:true,page_token:token,notice};
    });
    expect(await f.enable()).toHaveLength(1);
    expect(f.assistant.snapshot().lastSync?.issues.join("")).toContain("受限消息");
    token="-bad";
    await f.assistant.refresh();
    expect(f.assistant.snapshot().lastSync?.issues.join("")).toContain("未读全");
    token="next";
    notice="unavailable";
    await f.assistant.refresh();
    expect(f.assistant.snapshot().lastSync?.issues.join("")).toContain("未读全");
  });
  it("reads the second page, keeps document/IM scopes separate and aborts an invalid cursor",async()=>{
    const f=fixture();
    const second=message("second","second DM","ou_friend",{chat_type:"p2p"});
    f.personalPage.mockImplementation(async (q,cursor)=>{
      if(q.kind==="tasks")return {items:[]};
      if(q.kind==="search" && q.atMe)return {messages:f.records};
      return cursor ? {messages:[second],has_more:false} : {messages:f.records,has_more:true,page_token:"cursor2"};
    });
    expect(await f.enable()).toHaveLength(2);
    f.personalPage.mockResolvedValue({messages:[],has_more:true,page_token:"-invalid"});
    await f.assistant.refresh();
    expect(f.assistant.snapshot().lastSync?.issues).toContain("聊天未读全，请检查飞书搜索权限后重试");
    expect(f.assistant.snapshot().items).toHaveLength(2);
  });
  it("does not read, infer or start jobs by default; blocks unbound or different owners",async()=>{
    const f=fixture();
    f.assistant.schedule();
    expect(f.assistant.snapshot().items).toEqual([]);
    await expect(f.assistant.refresh()).rejects.toThrow("启用");
    expect(f.personalAccount).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(f.dataDir,"personal-assistant.sqlite"))).toBe(false);
    f.personalAccount.mockRejectedValueOnce(Error("mismatch"));
    await expect(f.enable()).rejects.toThrow("账号");
    expect(f.personalPage).not.toHaveBeenCalled();
    expect(f.infer).not.toHaveBeenCalled();
    await f.enable();
    expect(fs.statSync(path.join(f.dataDir,"personal-assistant.sqlite")).mode&0o777).toBe(0o600);
    f.store.get().feishu.appId="cli_changed";
    expect(f.assistant.snapshot().items).toEqual([]);
    await expect(f.assistant.refresh()).rejects.toThrow("启用");
  });
  it("merges duplicate pages, recognizes DMs, name matches and replies to my messages but skips other chats",async()=>{
    const f=fixture();
    f.records.push(message("dm","私聊","ou_other",{chat_type:"p2p"}),message("group","测试组请核实"),
      message("unused","天气不错"),message("mine","我发的",owner),message("reply","回复","ou_other",{reply_to:"om_mine"}));
    const rows=await f.enable({aliases:["测试组"]});
    expect(rows.map(r=>r.kind).sort()).toEqual(["direct","mention","related","related"]);
    await f.assistant.refresh();
    expect(f.assistant.snapshot().items).toHaveLength(4);
    expect(f.context).not.toHaveBeenCalled();
    expect(f.infer).not.toHaveBeenCalled();
  });
  it("requires evidence, rechecks the exact proposal and sends one native reply across concurrent confirmations",async()=>{
    const f=fixture();
    const [row]=await f.enable();
    const proposal=await f.draft(row!);
    expect(f.infer.mock.calls.map(([m])=>m)).toEqual(["test/assistant","test/assistant"]);
    expect(proposal.item.evidence).toEqual([fact]);
    expect(f.personalReply).not.toHaveBeenCalled();
    const {item,approval}=proposal;
    const send=(text=fact,key=approval!.token)=>f.assistant.send(item.id,item.revision,key,text);
    await expect(send("改成另一句")).rejects.toThrow("变化");
    await expect(send(fact,"wrong")).rejects.toThrow("变化");
    await expect(f.assistant.send(item.id,row!.revision,approval!.token,fact)).rejects.toThrow();
    const both=await Promise.allSettled([send(),send()]);
    expect(both.filter(r=>r.status==="fulfilled")).toHaveLength(1);
    expect(f.personalReply).toHaveBeenCalledTimes(1);
    expect(f.personalReply.mock.calls[0]).toEqual([{message:"om_demo",thread:false},fact,expect.any(String)]);
    expect(f.assistant.snapshot().items[0]).toMatchObject({status:"sent",receipt:"om_reply"});
    await f.assistant.refresh();
    await expect(send()).rejects.toThrow();
    expect(f.personalReply).toHaveBeenCalledTimes(1);
  });
  it.each(["manual","context","edit","deleted","expired","identity","disabled"])("blocks stale consent on %s",async reason=>{
    const f=fixture();
    const {item,approval}=await f.draft((await f.enable())[0]!);
    if(reason==="manual")f.records.push(message("mine","已经回了",owner,{reply_to:"om_demo",create_time:Date.now()}));
    if(reason==="context")f.records.push(message("later","补充一个问题","ou_other",{create_time:Date.now()}));
    if(reason==="edit")f.records[0]!.content="修改原文";
    if(reason==="deleted")f.records.length=0;
    if(reason==="expired")vi.useFakeTimers().setSystemTime(Date.now()+301_000);
    if(reason==="identity")f.personalAccount.mockRejectedValueOnce(Error("mismatch"));
    if(reason==="disabled")await f.assistant.configure({enabled:false},f.assistant.snapshot().revision);
    const response=f.assistant.send(item.id,item.revision,approval!.token,fact);
    if(["expired","identity","disabled"].includes(reason))await expect(response).rejects.toThrow();
    else expect((await response).status).toBe(reason==="manual"?"following":"open");
    expect(f.personalReply).not.toHaveBeenCalled();
  });
  it("does not silently complete a different request in the same group; respects confirmed, snoozed and ignored items",async()=>{
    const f=fixture();
    f.records.push(message("other","另一件事",owner,{reply_to:"om_unrelated",create_time:Date.now()}));
    const [row]=await f.enable();
    expect(row!.status).toBe("open");
    const snoozed=f.assistant.decide(row!.id,row!.revision,"remind",30).items[0]!;
    expect(snoozed.remindAt).toBeGreaterThan(Date.now());
    f.assistant.decide(row!.id,snoozed.revision,"dismissed");
    await f.assistant.refresh();
    expect(f.assistant.snapshot().items[0]!.status).toBe("dismissed");
    f.assistant.decide(row!.id,f.assistant.snapshot().items[0]!.revision,"reopen");
    f.records.push(message("answer",fact,owner,{reply_to:"om_demo",create_time:Date.now()+1}));
    await f.assistant.refresh();
    expect(f.assistant.snapshot().items[0]!.status).toBe("following");
    expect(f.infer).not.toHaveBeenCalled();
  });
  it("only reconciles a lost IM receipt against one exact, later native reply", async () => {
    const f=fixture();
    const thread_id="omt_same";
    Object.assign(f.records[0]!,{thread_id});
    f.personalReply.mockRejectedValueOnce(Error("lost"));
    const {item,approval}=await f.draft((await f.enable())[0]!);
    const unknown=await f.assistant.send(item.id,item.revision,approval!.token,fact);
    const review=async()=> (await f.assistant.review(item.id,unknown.revision)).item;
    const match=(id:string,parent:string,when=Date.now())=>message(id,fact,owner,{thread_id,reply_to:parent,create_time:when});
    f.records.push(match("sibling","om_other"),match("no_parent",""),match("old","om_demo",Date.now()-10_000));
    expect((await review()).status).toBe("unknown");
    f.records.push(match("intended","om_demo"),match("ambiguous","om_demo"));
    expect((await review()).status).toBe("unknown");
    f.records.pop();
    expect(await review()).toMatchObject({status:"sent",receipt:"om_intended"});
    expect(f.personalReply).toHaveBeenCalledTimes(1);
  });

  it("leaves a lost receipt unknown across restart, then checks the original reply without another write",async()=>{
    const f=fixture();
    f.personalReply.mockRejectedValueOnce(Error("lost"));
    const {item,approval}=await f.draft((await f.enable())[0]!);
    const result=await f.assistant.send(item.id,item.revision,approval!.token,fact);
    expect(result.status).toBe("unknown");
    f.assistant.close();
    const next=f.create();
    expect(next.snapshot().items[0]!.status).toBe("unknown");
    await expect(next.send(item.id,item.revision,approval!.token,fact)).rejects.toThrow();
    f.records.push(message("found",fact,owner,{reply_to:"om_demo",create_time:Date.now()}));
    expect((await next.review(item.id,result.revision)).item.receipt).toBe("om_found");
    expect(f.personalReply).toHaveBeenCalledTimes(1);
  });
  it("resurfaces a task that returns to the assigned list without undoing manual decisions",async()=>{
    const f=fixture();
    const rows=["auto","manual","ignored"].map(guid=>({guid,summary:guid,completed:false}));
    f.tasks.push(...rows);
    const items=await f.enable();
    for(const [name,action] of [["manual","handled"],["ignored","dismissed"]] as const) {
      const item=items.find(i=>i.text===name)!;
      f.assistant.decide(item.id,item.revision,action);
    }
    const current=()=>f.assistant.snapshot().items.filter(i=>i.kind==="task");
    const state=(name:string)=>current().find(i=>i.text===name)!;
    const original=state("auto").id;
    const page=f.personalPage.getMockImplementation()!;
    f.personalPage.mockImplementation(async q=>{if(q.kind==="tasks")throw Error("offline");return page(q);});
    await f.assistant.refresh();
    expect(state("auto").status).toBe("open");
    f.personalPage.mockImplementation(page);
    f.tasks.length=0;
    await f.assistant.refresh();
    expect(state("auto").status).toBe("handled");
    f.tasks.push(...rows);
    await f.assistant.refresh();
    const restored=state("auto");
    expect(restored).toMatchObject({id:original,status:"open"});
    expect(restored.reason).not.toContain("已不在");
    await f.assistant.refresh();
    expect(current()).toHaveLength(3);
    expect(state("auto").revision).toBe(restored.revision);
    expect(state("manual").status).toBe("handled");
    expect(state("ignored").status).toBe("dismissed");
    expect(f.personalReply).not.toHaveBeenCalled();
  });
  it("recognizes legacy auto-closures even if the owner had set a reminder",async()=>{
    const f=fixture();
    const task={guid:"legacy",summary:"Review note",completed:false};
    f.tasks.push(task);
    const item=(await f.enable()).find(i=>i.kind==="task")!;
    f.assistant.decide(item.id,item.revision,"remind",30);
    f.tasks.length=0;
    await f.assistant.refresh();
    const {DatabaseSync}=createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const db=new DatabaseSync(path.join(f.dataDir,"personal-assistant.sqlite"));
    try {
      db.prepare("UPDATE items SET body=json_remove(body,'$.taskLeftList') WHERE id=?").run(item.id);
    } finally {db.close();}
    f.tasks.push(task);
    await f.assistant.refresh();
    expect(f.assistant.snapshot().items.find(i=>i.id===item.id)).toMatchObject({status:"open"});
  });
  it("resolves document mentions and assigned tasks, and keeps unresolved items on partial failure",async()=>{
    const f=fixture();
    const url="https://example.feishu.cn/docx/Project";
    f.tasks.push({guid:"t1",summary:"复核",due_at:"2026-12-26T15:00:00Z",completed:false});
    f.comments.push({comment_id:"123",quote:"记录",reply_list:{replies:[
      {reply_id:"456",user_id:"ou_peer",create_time:Date.now()/1000,content:{elements:[
        {type:"person",person:{user_id:owner}},{type:"text_run",text_run:{text:question}},
      ]}},
    ]}});
    const rows=await f.enable({watchDocuments:[url]});
    const doc=rows.find(r=>r.kind==="document")!;
    expect(doc.text).toContain(question);
    expect(rows.find(r=>r.kind==="task")?.canReply).toBe(false);
    f.personalReply.mockResolvedValueOnce({created:true,comment_id:"123",reply_id:"888"});
    const {item,approval}=await f.draft(doc);
    await f.assistant.send(item.id,item.revision,approval!.token,fact);
    expect(f.personalReply).toHaveBeenCalledWith({url,comment:"123"},fact,expect.any(String));
    f.personalPage.mockRejectedValue(Error("denied"));
    await f.assistant.refresh();
    expect(f.assistant.snapshot().lastSync?.issues.length).toBeGreaterThan(0);
    expect(f.assistant.snapshot().items.find(r=>r.kind==="task")?.status).toBe("open");
  });
  it("never authorizes fragmentary model replies, fabricated citations or secret content",async()=>{
    for(const output of [{complete:false}, {quotes:["not in evidence"]}, {safe:false},{alreadyHandled:true}]) {
      const result=await verifiedDraft(async()=>JSON.stringify({complete:true,supported:true,safe:true,alreadyHandled:false,publicReply:true,progress:"handled",quotes:[fact],...output}),
        "test/assistant",{question,verifiedFacts:fact,edited:fact,context:[]});
      expect(result.text).toBeUndefined();
    }
    const infer=vi.fn();
    await verifiedDraft(infer,"test/assistant",{question,verifiedFacts:"验证码：1234",context:[]});
    expect(infer).not.toHaveBeenCalled();
  });
  it("does not expose the new API to Runs, cross-origin pages or malformed requests",async()=>{
    const f=fixture(),app=new Hono();
    registerPersonalAssistant(app,f.assistant);
    const endpoint="http://localhost/v1/personal-assistant/actions";
    const headers={"content-type":"application/json",origin:"http://localhost","sec-fetch-site":"same-origin"};
    const invalidHeaders:Record<string,string>[]=[{"x-codebridge-run-id":"run_x"},{"sec-fetch-site":"cross-site"},{origin:"https://example.com"}];
    for(const extra of invalidHeaders) {
      expect((await app.request(endpoint,{method:"POST",headers:{...headers,...extra},body:'{"action":"refresh"}'})).status).toBe(403);
    }
    expect((await app.request(endpoint,{method:"POST",headers,body:'{"action":"send","id":"x"}'})).status).toBe(400);
    expect(f.personalPage).not.toHaveBeenCalled();
  });
});

describe("private daily work card",()=>{
  const start=(assignment?:Parameters<typeof fixture>[0])=>{
    vi.useFakeTimers({toFake:["Date"]});
    vi.setSystemTime(new Date(2026,3,7,10,0));
    const f=fixture(assignment);
    const workCard=vi.fn<NonNullable<AssistantChannel["workCard"]>>().mockResolvedValue({chatId:"oc_owner",messageId:"om_center"});
    Object.assign(f.channel,{workCard});
    const work={...f.work,prepare:false,draftOnly:true,digestHour:8};
    const latest=()=>workCard.mock.calls.at(-1)![1];
    const click=(label:string)=>({actor:owner,chatId:"oc_owner",messageId:"om_center",
      value:latest().buttons.find(b=>b.label===label)!.value});
    return {...f,work,workCard,latest,click};
  };
  it("merges 28/1/3/1/1 into one private card, refreshes in place and rolls over at midnight",async()=>{
    const f=start();
    let serial=0;
    const add=(n:number)=>{for(let i=0;i<n;i++)f.tasks.push({guid:"task"+(++serial),summary:"任务 "+serial,completed:false});};
    add(27);await f.enable({work:f.work});
    expect(f.latest().count).toBe(28);
    for(const n of [1,3,1,1]) {add(n);vi.setSystemTime(Date.now()+60_000);await f.assistant.refresh();}
    expect(f.workCard).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now()+26*60_000);
    await f.assistant.refresh();
    expect(f.workCard).toHaveBeenCalledTimes(2);expect(f.latest().count).toBe(34);
    expect(f.workCard.mock.calls[1]![2]).toMatchObject({messageId:"om_center",chatId:"oc_owner"});
    await f.assistant.handleWorkCard(f.click("下一页"));
    expect(f.latest().page).toBe(2);
    const old=f.click("查看 1");
    vi.setSystemTime(Date.now()+86400_000);
    await f.assistant.handleWorkCard(old);
    expect(f.workCard).toHaveBeenCalledTimes(3);
    await f.assistant.refresh();
    expect(f.workCard.mock.calls.filter(call=>!call[2])).toHaveLength(2);
    expect(f.channel.sendCaseNotice).not.toHaveBeenCalled();
  });
  it.each(["已处理","忽略","稍后 30 分钟"])("applies %s only once across restarts, never sends",async label=>{
    const f=start();
    const [initial]=await f.enable({work:f.work});
    const view=f.click("查看 1");
    expect(view.value.kind).toBe("work_view_v1");
    await f.assistant.handleWorkCard(view);
    expect(f.latest().buttons.map(b=>b.label)).not.toContain("发送");
    const event=f.click(label);
    expect(event.value.kind).toBe("work_action_v1");
    const before=f.workCard.mock.calls.length;
    for(const change of [{actor:"ou_other"},{chatId:"oc_group"},{messageId:"om_wrong"},
      {value:{...event.value,kind:"work_view_v1"}},{value:{...event.value,approve:true}}])
      await f.assistant.handleWorkCard({...event,...change});
    expect(f.workCard).toHaveBeenCalledTimes(before);
    f.assistant.close();
    const app=f.create();
    await Promise.all([app.handleWorkCard(event),app.handleWorkCard(event)]);
    const [row]=app.snapshot().items;
    expect(row!.revision).toBe(initial!.revision+1);
    expect(row!.status).toBe(label==="已处理"?"handled":label==="忽略"?"dismissed":"open");
    if(label.startsWith("稍后")){
      expect(row!.remindAt).toBe(Date.now()+1800_000);
      vi.setSystemTime(Date.now()+1800_000);await app.refresh();
      expect(f.latest().count).toBe(1);
    }
    expect(f.personalReply).not.toHaveBeenCalled();
    expect(f.channel.replyAsPersonalAssistant).not.toHaveBeenCalled();
  });
  it("never applies an old card over a newer Web decision or a changed consent",async()=>{
    const f=start();const [row]=await f.enable({work:f.work});
    await f.assistant.handleWorkCard(f.click("查看 1"));
    const action=f.click("忽略");
    f.assistant.decide(row!.id,row!.revision,"handled");
    await f.assistant.handleWorkCard(action);
    expect(f.assistant.snapshot().items[0]!.status).toBe("handled");
    const before=f.workCard.mock.calls.length;
    f.store.update(c=>({...c,personalAssistant:{...c.personalAssistant!,enabled:false}}));
    await f.assistant.handleWorkCard(action);
    expect(f.workCard).toHaveBeenCalledTimes(before);
  });
  it("keeps the daily page anonymous, renders details only after a view and never treats a quote as an edit",async()=>{
    const f=start();
    await f.enable({work:{...f.work,digestHour:null}});
    const first=f.latest();
    expect(JSON.stringify(first)).not.toContain(question);
    expect(first.buttons.every(b=>b.value.kind==="work_view_v1")).toBe(true);
    const event=f.click("查看 1");
    expect(event.value.token).toMatch(/^pc_[A-Za-z0-9_-]{32}$/);
    await f.assistant.handleWorkCard(event);
    expect(JSON.stringify(f.latest())).toContain(question);
    expect(await f.assistant.editFromQuote({messageId:"om_edit_center",chatId:"oc_owner",chatType:"p2p",senderId:owner,
      senderKind:"user",rawContentType:"text",replyToMessageId:"om_center",content:"同意"})).toBe(true);
    expect(f.channel.sendCaseChoices).not.toHaveBeenCalled();
    expect(f.personalReply).not.toHaveBeenCalled();
  });
  it("hides local actions when group work starts after the detail was shown",async()=>{
    let assignment:Assignment|undefined;
    const f=start(()=>assignment);
    await f.enable({work:f.work});
    await f.assistant.handleWorkCard(f.click("查看 1"));
    const event=f.click("已处理");
    assignment="approval";
    await f.assistant.handleWorkCard(event);
    expect(f.assistant.snapshot().items[0]!.status).toBe("open");
    expect(f.latest().buttons.every(b=>b.value.kind==="work_view_v1")).toBe(true);
    expect(JSON.stringify(f.latest())).toContain("原审批卡");
    expect(f.channel.sendCaseChoices).not.toHaveBeenCalled();
  });
  it("leaves personal review cards independent of the daily list in draft-only mode",async()=>{
    const f=start();const [row]=await f.enable({work:f.work});
    const draft=await f.draft(row!);
    await f.assistant.requestCard(row!.id,draft.item.revision);
    expect(f.channel.sendCaseChoices).toHaveBeenCalledOnce();
    const privateChoices=f.channel.sendCaseChoices.mock.calls[0]![2];
    expect(privateChoices.every(b=>b.value.kind==="personal_review")).toBe(true);
    expect(privateChoices.some(b=>b.label.includes("发送"))).toBe(false);
    await f.assistant.handleWorkCard(f.click("查看 1"));
    expect(f.latest().buttons.every(b=>b.value.kind==="work_view_v1")).toBe(true);
    expect(f.channel.updateProposalCards).not.toHaveBeenCalled();
    expect(f.personalReply).not.toHaveBeenCalled();
  });
  it("expires detail actions and invalidates the old settings generation",async()=>{
    const f=start();const [row]=await f.enable({work:f.work});
    await f.assistant.handleWorkCard(f.click("查看 1"));
    const event=f.click("已处理");
    vi.setSystemTime(Date.now()+300001);
    await f.assistant.handleWorkCard(event);
    expect(f.latest().note).toContain("过期");
    const current=f.click("忽略");
    f.store.update(c=>({...c,personalAssistant:{...c.personalAssistant!,model:"test/other"}}));
    await f.assistant.handleWorkCard(current);
    expect(f.assistant.snapshot().items[0]!.revision).toBe(row!.revision);
  });
  it("recovers a failed update by patching the known message and never repeats a local decision",async()=>{
    const f=start();const [row]=await f.enable({work:f.work});
    await f.assistant.handleWorkCard(f.click("查看 1"));
    const event=f.click("已处理");
    f.workCard.mockRejectedValueOnce(Error("timeout"));
    await expect(f.assistant.handleWorkCard(event)).rejects.toThrow("timeout");
    const next=f.create();
    await next.handleWorkCard(event);
    expect(next.snapshot().items[0]!.revision).toBe(row!.revision+1);
    vi.setSystemTime(Date.now()+61000);
    await next.refresh();
    expect(f.workCard.mock.calls.filter(c=>!c[2])).toHaveLength(1);
    expect(f.latest().count).toBe(0);
    expect(f.workCard.mock.calls.at(-1)![2]?.messageId).toBe("om_center");
  });
  it("does not send details to a changed account while checking access",async()=>{
    const f=start();await f.enable({work:f.work});
    f.personalAccount.mockImplementationOnce(async()=>{
      f.store.update(c=>({...c,feishu:{...c.feishu,appId:"cli_switched"}}));
      return "本人";
    });
    await expect(f.assistant.handleWorkCard(f.click("查看 1"))).rejects.toThrow();
    expect(f.workCard).toHaveBeenCalledOnce();
  });

  it("accepts a fast click on a patched detail before its acknowledgement and ignores the late receipt",async()=>{
    const f=start();await f.enable({work:f.work});
    let ack!:()=>void,ready!:()=>void;
    const visible=new Promise<void>(ok=>{ready=ok;});
    f.workCard.mockImplementationOnce(async()=>{
      await new Promise<void>(ok=>{ack=ok;ready();});
      return {messageId:"om_center",chatId:"oc_owner"};
    });
    const first=f.assistant.handleWorkCard(f.click("查看 1"));
    await visible;
    const fast=f.click("已处理");
    const restarted=f.create();
    await restarted.handleWorkCard(fast);
    const beforeAck=restarted.snapshot().items[0]!.status;
    ack();await first;
    expect(beforeAck).toBe("handled");
    await restarted.handleWorkCard(fast);
    expect(restarted.snapshot().items[0]!.status).toBe("handled");
    expect(f.workCard).toHaveBeenCalledTimes(3);
    await restarted.handleWorkCard(f.click("刷新"));
    expect(f.latest().count).toBe(0);
  });
  it("lets an old page recover immediately after a lost patch but never revives its old decisions",async()=>{
    const f=start();await f.enable({work:f.work});
    await f.assistant.handleWorkCard(f.click("查看 1"));
    const old=f.click("忽略"),back=f.click("返回清单");
    f.workCard.mockRejectedValueOnce(Error("uncertain"));
    await expect(f.assistant.handleWorkCard(back)).rejects.toThrow("uncertain");
    const restarted=f.create();
    await restarted.handleWorkCard(old);
    expect(restarted.snapshot().items[0]!.status).toBe("open");
    await restarted.handleWorkCard(back);
    expect(f.workCard).toHaveBeenCalledTimes(4);
    expect(f.latest().buttons.some(b=>b.label==="查看 1")).toBe(true);
    await restarted.handleWorkCard(old);
    expect(restarted.snapshot().items[0]!.status).toBe("open");
  });
  it("patches the summary at its configured hour even when the daily card was just opened",async()=>{
    const f=start();
    vi.setSystemTime(new Date(2026,3,7,9,55));
    await f.enable({work:{...f.work,digestHour:10}});
    expect(f.latest().summary).toBeUndefined();
    vi.setSystemTime(new Date(2026,3,7,10,0));
    await f.assistant.refresh();
    expect(f.latest().summary).toContain("今日已核查");
    expect(f.workCard.mock.calls.filter(c=>!c[2])).toHaveLength(1);
  });
  it("binds a click that overlaps the previous PATCH acknowledgement during identity verification",async()=>{
    const f=start();await f.enable({work:f.work});
    let ack!:()=>void,visible!:()=>void,verify!:()=>void,reading!:()=>void;
    const ready=new Promise<void>(ok=>{visible=ok;});
    const checking=new Promise<void>(ok=>{reading=ok;});
    f.workCard.mockImplementationOnce(async()=>{
      await new Promise<void>(ok=>{ack=ok;visible();});
      return {messageId:"om_center",chatId:"oc_owner"};
    });
    const first=f.assistant.handleWorkCard(f.click("查看 1"));
    await ready;
    f.personalAccount.mockImplementationOnce(async()=>{
      await new Promise<void>(ok=>{verify=ok;reading();});
      return "本人";
    });
    const action=f.assistant.handleWorkCard(f.click("忽略"));
    await checking;
    ack();await first;
    verify();await action;
    expect(f.assistant.snapshot().items[0]!.status).toBe("dismissed");
    expect(f.latest().count).toBe(0);
  });
  it("discards a click when the item is handled on Web during verification",async()=>{
    const f=start();const [item]=await f.enable({work:f.work});
    await f.assistant.handleWorkCard(f.click("查看 1"));
    f.personalAccount.mockImplementationOnce(async()=>{
      f.assistant.decide(item!.id,item!.revision,"handled");
      return "本人";
    });
    await f.assistant.handleWorkCard(f.click("忽略"));
    expect(f.assistant.snapshot().items[0]!.status).toBe("handled");
    expect(f.latest().count).toBe(0);
    expect(f.latest().note).toContain("未操作");
  });
  it.each([["稍后 30 分钟",30],["2 小时后",120],["明天此时",1440]] as const)(
    "keeps the original %s deadline through refresh, restart and duplicate clicks",async(label,minutes)=>{
      const f=start();
      await f.enable({work:f.work});
      await f.assistant.handleWorkCard(f.click("查看 1"));
      const event=f.click(label);
      expect(Object.keys(event.value).sort()).toEqual(["kind","token"]);
      const dueAt=Date.now()+minutes*60_000;
      await f.assistant.handleWorkCard({...event,value:{...event.value,minutes:5}});
      expect(f.assistant.snapshot().items[0]!.remindAt).toBeUndefined();
      await f.assistant.handleWorkCard(event);
      expect(f.assistant.snapshot().items[0]!.remindAt).toBe(dueAt);
      expect(f.latest().count).toBe(0);
      f.assistant.close();
      const next=f.create();
      vi.setSystemTime(dueAt-60_000);
      if(minutes!==1440)await next.handleWorkCard(f.click("刷新"));
      await next.handleWorkCard(event);
      expect(next.snapshot().items[0]!.remindAt).toBe(dueAt);
      vi.setSystemTime(dueAt);
      await next.refresh();
      expect(f.latest().count).toBe(1);
      expect(f.latest().entries[0]!.body).toContain("提醒到期");
      const calls=f.workCard.mock.calls.length;
      await next.refresh();
      expect(f.workCard).toHaveBeenCalledTimes(calls);
    });
  it("does not postpone a reminder behind a more recent ordinary update",async()=>{
    const f=start();await f.enable({work:f.work});
    vi.setSystemTime(Date.now()+21*60_000);
    await f.assistant.handleWorkCard(f.click("查看 1"));
    await f.assistant.handleWorkCard(f.click("稍后 30 分钟"));
    f.tasks.push({guid:"another",summary:"其他工作",completed:false});
    vi.setSystemTime(Date.now()+10*60_000);
    await f.assistant.refresh();
    expect(f.latest().count).toBe(1);
    vi.setSystemTime(Date.now()+20*60_000);
    await f.assistant.refresh();
    expect(f.latest().count).toBe(2);
  });
  it("does not recreate a card on uncertain transport or bypass quiet hours",async()=>{
    const f=start();const work={...f.work,quietStart:8,quietEnd:11};
    await f.enable({work});expect(f.workCard).not.toHaveBeenCalled();
    vi.setSystemTime(new Date(2026,3,7,11,1));
    f.workCard.mockRejectedValueOnce(Error("unknown"));
    await f.assistant.refresh().catch(()=>undefined);
    await f.create().refresh();
    expect(f.workCard).toHaveBeenCalledTimes(1);
    expect(f.channel.sendCaseNotice).not.toHaveBeenCalled();
  });
});

describe("personal context reconciliation",()=>{
  const setup=()=>{
    vi.useFakeTimers({toFake:["Date"]});
    const f=fixture();
    vi.setSystemTime(Date.now()-60000);
    // The item arrives after activation, during the next scan.
    return f;
  };
  it.each(["handled","following","waiting"] as const)("links an unquoted owner response as %s without replying",async status=>{
    const f=setup();
    f.infer.mockImplementation(async(_,s)=>JSON.stringify(JSON.parse(s).stage==="context"
      ? {status,index:1,quote:"抽样结果"} : {answeredBy:0,quote:"抽样结果"}));
    await f.enable({work:f.work,checkReplies:true});
    vi.setSystemTime(Date.now()+90000);
    f.records.push(message("mine",status==="handled"?"抽样结果已全部核实，均通过。":status==="waiting"?"请提供抽样结果。":"抽样结果我再确认。",owner));
    await f.assistant.refresh();
    expect(f.assistant.snapshot().items[0]?.status).toBe(status);
    expect(f.channel.replyAsPersonalAssistant).not.toHaveBeenCalled();
  });
  it("uses context to draft despite unrelated later conversation, without auto-send",async()=>{
    const f=setup();
    f.infer.mockImplementation(async(_,s)=>JSON.stringify(({context:{status:"draft"},draft:{reply:fact},
      check:{complete:true,supported:true,safe:true,alreadyHandled:false,publicReply:true,progress:"handled",quotes:[fact]}} as Record<string,unknown>)[JSON.parse(s).stage]));
    await f.enable({work:f.work,checkReplies:true});
    vi.setSystemTime(Date.now()+90000);
    f.records.push(message("later","会议改到下午",owner));
    await f.assistant.refresh();
    expect(f.assistant.snapshot().items[0]).toMatchObject({draft:fact,status:"review",botCandidate:false});
    expect(f.personalReply).not.toHaveBeenCalled();
  });
});

it("learns only a verified method from an exact owner reply and rechecks new input after consent",async()=>{
  vi.useFakeTimers({toFake:["Date"]});
  const f=fixture();
  const rule={...f.work,draftOnly:true,checks:[{pin:f.pin,botReply:true}]};
  await f.enable({work:rule,checkReplies:true});
  const ask=(id:string,n:string,result:string)=>{
    vi.setSystemTime(Date.now()+60_000);
    f.records.push(message(id,"核查批次 "+n,"ou_peer",{mentions:[{id:owner}]}));
    f.checks.investigate.mockResolvedValueOnce([{pin:f.pin,input:{batch:n},name:"核实",text:result,at:Date.now(),
      verified:true,publishable:true,businessComplete:true}]);
  };
  ask("first","123456","抽样 12 条均通过。");
  await f.assistant.refresh();
  expect(f.channel.replyAsPersonalAssistant).not.toHaveBeenCalled();
  expect(fs.existsSync(path.join(f.dataDir,"personal-replies"))).toBe(false);
  f.infer.mockResolvedValue(JSON.stringify({status:"handled",index:1,quote:fact}));
  f.records.push(message("native",fact,owner,{reply_to:"om_first",create_time:Date.now()+1000,sender:{id:owner,sender_type:"user"}}));
  vi.setSystemTime(Date.now()+2000);
  await f.assistant.refresh();
  const root=path.join(f.dataDir,"personal-replies");
  const skill=fs.readFileSync(path.join(root,fs.readdirSync(root)[0]!,"SKILL.md"),"utf8");
  expect(skill).toContain("personal-verified-replies");
  expect(skill).not.toMatch(/123456|抽样|oc_demo|ou_peer|核查批次/);
  await f.assistant.requestAuthority(f.assistant.snapshot().revision);
  await f.assistant.handleCard(f.card(f.channel.sendCaseChoices.mock.calls.length-1,"允许本群这项答复"));
  const fresh="抽样 18 条均通过。";
  ask("secondBatch","765432",fresh);
  f.infer.mockImplementation(async(_,s)=>JSON.stringify(JSON.parse(s).stage==="check"
    ? {complete:true,supported:true,safe:true,alreadyHandled:false,publicReply:true,progress:"handled",quotes:[fresh]} : {missing:true}));
  await f.assistant.refresh();
  expect(f.channel.replyAsPersonalAssistant).toHaveBeenCalledWith("cli_demo",owner,"om_secondBatch",false,fresh,expect.any(String),"oc_demo");
  expect(f.personalReply).not.toHaveBeenCalled();
});

it("does not close an unrelated question in the same topic or accept fabricated evidence",async()=>{
  vi.useFakeTimers({toFake:["Date"]});
  const f=fixture();
  const thread_id="omt_conversation";
  await f.enable({work:f.work,checkReplies:true});
  vi.setSystemTime(Date.now()+60000);
  f.records.push(message("ask","这个批次查完了吗","ou_peer",{thread_id,mentions:[{id:owner}]}),
    message("other","别的事已完成",owner,{thread_id,reply_to:"om_sibling",create_time:Date.now()}));
  f.infer.mockResolvedValue(JSON.stringify({status:"handled",index:1,quote:"别的事已完成"}));
  await f.assistant.refresh();
  expect(f.assistant.snapshot().items.find(i=>i.text==="这个批次查完了吗")?.status).toBe("open");
  expect(f.channel.replyAsPersonalAssistant).not.toHaveBeenCalled();
});

it("revisits a paused backlog item after a new answer, even outside search, without sending cards",async()=>{
  vi.useFakeTimers({toFake:["Date"]});
  const f=fixture();
  await f.enable({work:f.work,checkReplies:true});
  vi.setSystemTime(Date.now()+60_000);
  const item=message("work","验收结果？","ou_peer",{mentions:[{id:owner}]});
  f.records.push(item,message("note","说的是上周那次","ou_peer",{create_time:Date.now()}));
  f.infer.mockResolvedValue(JSON.stringify({status:"uncertain"}));
  await f.assistant.refresh();
  expect(f.assistant.snapshot().items.find(i=>i.text===item.content)?.status).toBe("open");
  const before=f.personalPage.getMockImplementation()!;
  vi.setSystemTime(Date.now()+120_000);
  const answered=message("conclusion","上周的验收已完成，全部通过。",owner);
  f.records.push(answered);
  f.personalPage.mockImplementation(async q=>q.kind==="search"?{messages:q.atMe?[]:[answered]}:before(q));
  f.infer.mockResolvedValue(JSON.stringify({status:"handled",index:2,quote:"验收已完成"}));
  await f.assistant.refresh();
  expect(f.assistant.snapshot().items.find(i=>i.text===item.content)?.status).toBe("handled");
  expect(f.channel.sendCaseChoices).not.toHaveBeenCalled();
  expect(f.personalReply).not.toHaveBeenCalled();
});

it("keeps the newest duplicate as the only active question with a link to its predecessor",async()=>{
  vi.useFakeTimers({toFake:["Date"]});
  const f=fixture();
  await f.enable({work:f.work,checkReplies:true});
  vi.setSystemTime(Date.now()+60000);
  const first=message("one","核实这批？","ou_peer",{mentions:[{id:owner}]});
  const second=message("two","再问一次，核实这批？","ou_peer",{mentions:[{id:owner}],create_time:Date.now()});
  f.records.push(first,second);
  f.infer.mockImplementation(async(_,raw)=>JSON.stringify(JSON.parse(raw).stage==="context"?
    {status:"superseded",index:1,quote:"再问一次"}:{missing:true}));
  await f.assistant.refresh();
  const items=f.assistant.snapshot().items;
  const newest=items.find(i=>i.text===second.content)!;
  expect(newest.status).toBe("open");
  expect(items.find(i=>i.text===first.content)).toMatchObject({status:"handled",relatedIds:[newest.id]});
});

it("does not expand a manual review with adjacent unquoted group text when context matching is off",async()=>{
  const f=fixture();
  f.records.push(message("another","不要放进拟稿",owner,{create_time:Date.now()}));
  const [row]=await f.enable({checkReplies:false});
  expect((await f.assistant.review(row!.id,row!.revision)).context.map(l=>l.text)).toEqual([question]);
});

it("stops tracking a native acknowledgement when the owner later gives an unquoted conclusion",async()=>{
  vi.useFakeTimers({toFake:["Date"]});
  const f=fixture();
  await f.enable({work:f.work,checkReplies:true});
  vi.setSystemTime(Date.now()+60000);
  f.records.push(message("start","有结论了吗","ou_peer",{mentions:[{id:owner}]}),
    message("ack","我看一下",owner,{reply_to:"om_start",create_time:Date.now()}));
  f.infer.mockResolvedValue(JSON.stringify({status:"following",index:1,quote:"我看一下"}));
  await f.assistant.refresh();
  expect(f.assistant.snapshot().items.find(i=>i.text==="有结论了吗")?.status).toBe("following");
  vi.setSystemTime(Date.now()+60000);
  f.records.push(message("done","样本验收已完成，均通过。",owner));
  f.infer.mockResolvedValue(JSON.stringify({status:"handled",index:2,quote:"均通过"}));
  await f.assistant.refresh();
  await f.assistant.refresh();
  expect(f.assistant.snapshot().items.find(i=>i.text==="有结论了吗")?.status).toBe("handled");
  expect(f.checks.investigate).not.toHaveBeenCalled();
});

describe("context decisions are grounded in the whole conversation",()=>{
  it("does not let a completion phrase close a reopened conversation, and only drafts the remaining question",async()=>{
    vi.useFakeTimers({toFake:["Date"]});
    const f=fixture();
    await f.enable({work:f.work,checkReplies:true});
    vi.setSystemTime(Date.now()+90_000);
    f.records.push(message("incident","昨天的故障解决了吗？","ou_peer",{mentions:[{id:owner}]}),
      message("fixed","已解决，可以重试。",owner,{reply_to:"om_incident",create_time:Date.now()-20000}),
      message("again","今天又出现了，能再看下吗？","ou_peer",{create_time:Date.now()-10000}));
    f.infer.mockImplementation(async(_,raw)=>{
      const data=JSON.parse(raw);
      if(data.stage==="context")return JSON.stringify({status:"draft"});
      return JSON.stringify(data.stage==="draft"?{reply:fact}:
        {complete:true,supported:true,safe:true,alreadyHandled:false,progress:"handled",requiresFacts:true,quotes:[fact]});
    });
    await f.assistant.refresh();
    const calls=f.infer.mock.calls.map(c=>JSON.parse(c[1]));
    expect(calls.find(c=>c.stage==="context").context.map((l:{text:string})=>l.text)).toEqual(f.records.slice(1).map(m=>m.content));
    expect(calls.some(c=>["progress","match"].includes(c.stage))).toBe(false);
    expect(f.assistant.snapshot().items.find(i=>i.text==="昨天的故障解决了吗？")).toMatchObject({status:"review",draft:fact,botCandidate:false});
    expect(f.channel.replyAsPersonalAssistant).not.toHaveBeenCalled();
    expect(f.personalReply).not.toHaveBeenCalled();
  });
  it.each(["handled","following","waiting"] as const)("uses a grounded %s decision even with identical words",async status=>{
    const f=fixture();
    f.records.push(message("answer","已完成",owner,{reply_to:"om_demo",create_time:Date.now()}));
    f.infer.mockResolvedValue(JSON.stringify({status,index:1,quote:"已完成"}));
    const [item]=await f.enable({work:f.work,checkReplies:true});
    expect(item!.status).toBe(status);
    expect(f.infer.mock.calls.map(c=>JSON.parse(c[1]).stage)).toContain("context");
  });
  it("does not infer completion from a native reply when the model is offline",async()=>{
    const f=fixture();
    f.records.push(message("answer","已解决。",owner,{reply_to:"om_demo",create_time:Date.now()}));
    f.infer.mockRejectedValue(Error("offline"));
    const [item]=await f.enable({work:f.work,checkReplies:true});
    expect(item).toMatchObject({status:"following",reason:expect.stringContaining("尚未核实")});
    expect(f.personalReply).not.toHaveBeenCalled();
  });
});

it.each(["handled","following","waiting"])("reopens %s only for a grounded later follow-up across scans",async status=>{
  vi.useFakeTimers({toFake:["Date"]});
  const f=fixture();
  await f.enable({work:f.work,checkReplies:true});
  vi.setSystemTime(Date.now()+90000);
  f.records.push(message("primary","昨天的报告呢？","ou_peer",{mentions:[{id:owner}]}),
    message("initial","已处理。",owner,{reply_to:"om_primary",create_time:Date.now()}));
  f.infer.mockResolvedValue(JSON.stringify({status,index:1,quote:"已处理"}));
  await f.assistant.refresh();
  const item=()=>f.assistant.snapshot().items.find(i=>i.text==="昨天的报告呢？");
  expect(item()?.status).toBe(status);
  vi.setSystemTime(Date.now()+90000);
  f.records.push(message("later","报告还有个数字有误，能再核实吗？"));
  f.infer.mockImplementation(async(_,raw)=>{
    const data=JSON.parse(raw);
    if(data.stage==="context")return JSON.stringify({status:"draft",index:2,quote:"数字有误"});
    return JSON.stringify(data.stage==="draft"?{reply:fact}:
      {complete:true,supported:true,safe:true,alreadyHandled:false,progress:"handled",requiresFacts:true,quotes:[fact]});
  });
  await f.assistant.refresh();
  expect(item()).toMatchObject({status:"review",draft:fact,botCandidate:false});
  expect(f.personalReply).not.toHaveBeenCalled();
  expect(f.channel.replyAsPersonalAssistant).not.toHaveBeenCalled();
});

it.each([true,false])("requires evidence through the last message after an owner response (grounded %s)",async grounded=>{
  const f=fixture();
  f.records.push(message("answer","结论已经发你。",owner,{reply_to:"om_demo",create_time:Date.now()-1000}),
    message("thanks","谢谢！","ou_peer",{create_time:Date.now()}));
  f.infer.mockResolvedValue(JSON.stringify({status:"handled",index:1,quote:"结论已经发你",reviewedThrough:2,
    tailQuote:grounded?"谢谢":"不存在"}));
  const [row]=await f.enable({work:f.work,checkReplies:true});
  expect(row?.status).toBe(grounded?"handled":"following");
});

it("does not classify a shortened conversation when the original reply is followed by too many messages",async()=>{
  const f=fixture();
  f.records.push(message("answer","已完成",owner,{reply_to:"om_demo",create_time:Date.now()-2000}));
  for(let i=0;i<32;i++)f.records.push(message("more"+i,"新信息 "+i,"ou_peer",{create_time:Date.now()-1000+i}));
  f.infer.mockResolvedValue(JSON.stringify({status:"handled",index:1,quote:"已完成"}));
  const [row]=await f.enable({work:f.work,checkReplies:true});
  expect(row?.status).toBe("following");
  expect(f.infer).not.toHaveBeenCalled();
});
