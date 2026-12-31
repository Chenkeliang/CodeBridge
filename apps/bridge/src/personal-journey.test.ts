import {afterEach,expect,it,vi} from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {createRequire} from "node:module";
import {defaultConfig,type AppConfig,type PersonalItem} from "@codebridge/core";
import {CapabilityRegistry,PolicyEngine} from "@codebridge/policy";
import {GroupDirectory} from "./group-grants.js";
import {computePackageDigest} from "./catalog.js";
import {PersonalChecks} from "./personal-checks.js";
import {PersonalAssistant} from "./personal-assistant.js";
import type {AssistantChannel} from "./personal-notices.js";
import type {PersonalTransport} from "./personal-sources.js";

const clean:Array<()=>void>=[];
const owner="ou_owner",peer="ou_peer";
afterEach(()=>{vi.useRealTimers();while(clean.length)clean.pop()!();});

async function journey() {
  vi.useFakeTimers({toFake:["Date"]});
  const dataDir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"cb-private-")));
  const file=(name:string)=>path.join(dataDir,name);
  const set=(mode:string)=>fs.writeFileSync(file("scenario"),mode,{mode:0o600});
  set("initial");
  const phases=()=>fs.existsSync(file("events"))?fs.readFileSync(file("events"),"utf8").trim().split("\n"):[];
  const bin=file("fixture");
  fs.writeFileSync(bin,`#!${process.execPath}
const fs=require("node:fs"), assert=require("node:assert/strict");
const {envelope:e,input}=JSON.parse(fs.readFileSync(0,"utf8"));
const mode=fs.readFileSync(__dirname+"/scenario","utf8"),phase=e.phase;
fs.appendFileSync(__dirname+"/events",phase+"\\n");
assert.equal(e.actorId,"ou_owner");
assert.equal(e.requesterId,"ou_peer");
assert.equal(input.ref,"T425");
if(phase==="execute"||phase==="verify") {
  assert.equal(e.confirmedBy,"ou_owner");
  assert.equal(e.freezeHash,"freeze");
  assert(e.idempotencyKey);
}
if(phase==="execute" && mode==="lost")process.exit(7);
const done=mode==="delivered", check=phase==="inspect";
const answer={phase,ok:true,requestId:e.requestId,publicSummary:done?"已完成交付。":check?"申请已审核，尚未提交。":"已提交，等待业务结果。",
 ...(mode.startsWith("by:")?{deadlineAt:mode.slice(3)}:{}),
 status:mode==="exists"?"no_op":"ready",verified:mode!=="notverified",businessComplete:done,
 ...(check&&!done&&mode!=="exists"?{nextAction:{capabilityId:"submit",targetRef:"T425",expectedCount:1}}:{}),
 targetRef:mode==="other"?"T426":"T425",expectedCount:1,checks:[{passed:true}],expiresInSec:180,
 privatePreview:"PRIVATE-PLAN-T425",freezeHash:mode==="drift"?"new":"freeze",
 verifyPlan:"查原单",rollbackPlan:"申请撤回",idempotencyKey:e.idempotencyKey,
 receiptId:mode==="receipt"?"other":"commit-1",affectedCount:mode==="multiple"?2:1};
console.log(JSON.stringify(answer));
`,{mode:0o700});
  let config=defaultConfig();config.feishu.appId="cli_local";config.access={superAdmin:owner};
  const directory=new GroupDirectory(dataDir,"cli_local"),registry=new CapabilityRegistry();
  clean.push(()=>{registry.close();directory.close();fs.rmSync(dataDir,{recursive:true,force:true});});
  for (const id of ["lookup","submit"]) {
    const folder=file(id),write=id==="submit";
    fs.mkdirSync(folder,{mode:0o700});
    const manifest={id,version:"v1",displayName:id,summary:"测试能力",visibility:"owner_private",
      risk:write?"production_write":"read_only",sideEffects:write,requirePrivatePreview:write,
      defaultConfirmation:write?"owner":"none",allowedConfirmations:[write?"owner":"none"],
      supportedPhases:write?["preview","execute","verify"]:["inspect"],
      inputSchema:{type:"object",additionalProperties:false,required:["ref"],properties:{ref:{type:"string"}}},
      outputGate:{maxPublicSummaryChars:90},adapter:{kind:"cli",command:bin}};
    fs.writeFileSync(path.join(folder,"capability.yaml"),JSON.stringify(manifest),{mode:0o600});
    fs.writeFileSync(path.join(folder,"SKILL.md"),"核对一单",{mode:0o600});
    directory.catalog.publish(folder,computePackageDigest(folder).digest);
  }
  registry.bindGroupCapabilities((id,catalog)=>{
    const tool=catalog && directory.catalog.get(id)?.tool;
    if(!tool||!("command"in tool.endpoint))return;
    return {...tool,id,adapter:"group-cli",source:{kind:"cli",ref:tool.endpoint.command,revision:tool.revision}};
  });
  const store={path:file("settings"),get:()=>config,update:(f:(c:AppConfig)=>AppConfig)=>(config=f(config))};
  const checks=new PersonalChecks({config:()=>config,directory,policy:new PolicyEngine(registry),channel:()=>undefined});
  const infer=vi.fn(async(_m:string,q:string)=>{
    const data=JSON.parse(q);
    if(data.stage==="inspect")return JSON.stringify({intent:"action",queries:[{pin:"c0",input:{ref:"T425"}}]});
    return JSON.stringify(data.stage==="draft"?{reply:data.verifiedFacts}:
      {complete:true,safe:true,supported:true,alreadyHandled:false,progress:"handled",quotes:[data.verifiedFacts]});
  });
  const msg=(id:string,content:string,actor=peer,chat="oc_pair")=>({message_id:id,content,chat_id:chat,chat_type:"p2p",msg_type:"text",
    sender:{id:actor,sender_type:"user",name:"同事"},create_time:Date.now()});
  const messages:Array<ReturnType<typeof msg> & {reply_to?:string}>=[msg("om_known","先前的会话")];
  const personalReply=vi.fn<PersonalTransport["personalReply"]>(async()=>({message_id:"om_out",chat_id:"oc_pair"}));
  const transport:PersonalTransport={personalCanReply:async()=>true,personalAccount:async()=>"Owner",personalReply,personalPage:async q=>{
    if(q.kind==="tasks")return{items:[]};
    if(q.kind==="message")return{messages:messages.filter(r=>r.message_id===q.id)};
    if(q.kind==="chat")return{messages:messages.filter(r=>r.chat_id===q.chat)};
    return{messages:q.kind==="search"&&q.atMe?[]:messages};
  }};
  const sendCaseChoices=vi.fn<AssistantChannel["sendCaseChoices"]>();
  let serial=0;
  sendCaseChoices.mockImplementation(async()=>({messageId:"om_card"+(++serial),chatId:"oc_dm"}));
  const channel:AssistantChannel={sendCaseChoices,updateProposalCards:vi.fn(async()=>{}),
    sendCaseNotice:vi.fn(async()=>({messageId:"om_note",chatId:"oc_dm",displayedThrough:Date.now()})),
    replyAsPersonalAssistant:vi.fn(async()=>"om_group")};
  const make=()=>{
    const s=new PersonalAssistant({dataDir,store,isOwner:id=>id===owner,maintenance:()=>false,checks,
      channel:()=>channel,transport:()=>transport,infer,catalog:{listSessions:()=>[]},workItems:{listContextTurns:()=>[]}});
    clean.push(()=>s.close());
    return s;
  };
  const service=make();
  const advance=(seconds:number)=>vi.setSystemTime(Date.now()+seconds*1000);
  const configure=async (settings:object)=>service.configure({enabled:true,model:"test/private",...settings},service.snapshot().revision);
  await configure({});
  await service.refresh();
  const contact=service.snapshot().contacts![0]!.pin;
  const read=(await service.offers())[0]!;
  const work={prepare:true,reviewCards:true,followMinutes:15,digestHour:null,quietStart:0,quietEnd:0,
    checks:[{pin:read.pin,botReply:false,contacts:[contact],actionPin:read.operations![0]!.pin}]};
  advance(5);
  await configure({work});
  const ask=async(id="om_case",actor=peer,chat="oc_pair",text="请处理 T425")=>{
    advance(120);
    const request=msg(id,text+" "+id,actor,chat);
    messages.push(request);
    await service.refresh();
    return service.snapshot().items.find(x=>x.text===request.content)!;
  };
  const click=(index:number,label:string)=>({actor:owner,chatId:"oc_dm",messageId:"om_card"+(index+1),
      value:sendCaseChoices.mock.calls[index]![2].find(c=>c.label===label)!.value});
  const get=(x:PersonalItem,s=service)=>s.snapshot().items.find(r=>r.id===x.id)!;
  return {get,ask,configure,make,work,service,click,set,advance,phases,messages,msg,infer,channel,personalReply,sendCaseChoices,bin,dataDir};
}

it("runs the full private path while keeping business approval, sender consent and completion distinct",async()=>{
  const f=await journey(),row=await f.ask();
  expect(row.operation?.state).toBe("pending");
  expect(f.phases()).toEqual(["inspect","preview"]);
  expect(f.sendCaseChoices.mock.calls[0]![3]?.kind).toBe("personal_action");
  expect(JSON.stringify(f.sendCaseChoices.mock.calls[0]![3])).toContain("PRIVATE-PLAN");
  expect(JSON.stringify(row)).not.toMatch(/PRIVATE-PLAN|freeze|idempotency|ou_peer/);
  expect(JSON.stringify(f.infer.mock.calls)).not.toContain("submit");
  const approve=f.click(0,"确认执行此单");
  for(const change of [{actor:"ou_wrong"},{messageId:"om_else"},{chatId:"oc_else"},{value:{kind:"personal_review",token:"fake"}}])
    await f.service.handleCard({...approve,...change});
  expect(f.phases()).toHaveLength(2);
  await Promise.all([f.service.handleCard(approve),f.service.handleCard(approve)]);
  expect(f.phases()).toEqual(["inspect","preview","preview","execute","verify"]);
  expect(f.get(row).operation?.state).toBe("verified");
  expect(f.personalReply).not.toHaveBeenCalled();
  expect(f.sendCaseChoices.mock.calls[1]?.[3]?.kind).toBe("personal_reply");
  await f.service.handleCard(f.click(1,"确认本人发送"));
  const waiting=f.get(row);
  expect(waiting).toMatchObject({monitoring:true,status:"following",lastReply:{text:"已提交，等待业务结果。"}});
  f.messages.push({...f.msg("om_out",waiting.lastReply!.text,owner),...{reply_to:"om_case"}});
  f.service.close();
  const restarted=f.make();
  f.advance(901);f.set("delivered");
  await restarted.refresh();
  expect(f.phases()).toEqual(["inspect","preview","preview","execute","verify","inspect"]);
  expect(f.get(row,restarted)).toMatchObject({status:"review",draft:"已完成交付。",monitoring:false});
  expect(f.personalReply).toHaveBeenCalledTimes(1);
  await restarted.handleCard(f.click(2,"确认本人发送"));
  expect(f.get(row,restarted).status).toBe("sent");
  expect(f.personalReply).toHaveBeenCalledTimes(2);
  expect(f.channel.replyAsPersonalAssistant).not.toHaveBeenCalled();
  expect(JSON.stringify(f.infer.mock.calls)).not.toContain("PRIVATE-PLAN");
},20000);

it.each(["drift","other","revoked","timeout","manual","change","tamper","cancel"])("prevents stale owner execution on %s",async mode=>{
  const f=await journey(),row=await f.ask();
  if(mode==="manual")f.messages.push(f.msg("om_intercept","我已经处理好了",owner));
  else if(mode==="change")f.messages.at(-1)!.content="原文已改";
  else if(mode==="revoked")await f.configure({work:{...f.work,checks:[]}});
  else if(mode==="timeout")f.advance(301);
  else if(mode==="tamper")fs.appendFileSync(f.bin,"\n");
  else if(mode==="cancel")await f.service.handleCard(f.click(0,"取消操作"));
  else f.set(mode);
  await f.service.handleCard(f.click(0,"确认执行此单"));
  expect(f.phases()).not.toContain("execute");
  expect(f.get(row).operation?.state).not.toBe("verified");
  expect(f.personalReply).not.toHaveBeenCalled();
},15000);
it.each(["lost","multiple","notverified"])("only verifies the same key after %s and never repeats execute",async mode=>{
  const f=await journey(),row=await f.ask();
  f.set(mode);
  await f.service.handleCard(f.click(0,"确认执行此单"));
  const uncertain=f.get(row);
  expect(uncertain.operation?.state).toBe(mode==="notverified"?"verify_pending":"unknown");
  expect(f.personalReply).not.toHaveBeenCalled();
  f.service.close();
  const service=f.make();
  f.set("delivered");
  await service.verifyOperation(row.id,uncertain.revision);
  expect(f.get(row,service).operation?.state).toBe("verified");
  expect(f.phases().filter(s=>s==="execute")).toHaveLength(1);
},15000);
it("reconciles an approved operation across preference changes, never under revoked authority",async()=>{
  const f=await journey(),row=await f.ask();
  const card=f.click(0,"确认执行此单");
  f.set("lost");
  await f.service.handleCard(card);
  const unknown=f.get(row);
  expect(unknown.operation?.state).toBe("unknown");
  f.set("delivered");
  await f.configure({work:{...f.work,checks:[]}});
  await f.service.verifyOperation(row.id,unknown.revision);
  expect(f.phases()).not.toContain("verify");
  expect(f.get(row).operation?.state).toBe("unknown");
  await f.configure({work:f.work,aliases:["新称呼"]});
  await f.service.handleCard(card);
  await f.service.verifyOperation(row.id,f.get(row).revision);
  expect(f.get(row).operation?.state).toBe("verified");
  f.advance(2);
  f.messages.push({...f.msg("om_native","已处理，已完成交付。",owner),reply_to:"om_case"});
  await f.service.refresh();
  expect(f.get(row)).toMatchObject({status:"following",operation:{state:"verified"},reason:expect.stringContaining("尚未核实")});
  expect(f.phases()).toEqual(["inspect","preview","preview","execute","verify"]);
  expect(f.personalReply).not.toHaveBeenCalled();
  const {DatabaseSync}=createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const db=new DatabaseSync(path.join(f.dataDir,"personal-assistant.sqlite"),{readOnly:true});
  try {
    expect(db.prepare("SELECT count(*) AS n FROM personal_notices WHERE json_extract(data,'$.operation')=? AND json_extract(data,'$.receipt')=?")
      .get(row.id,"commit-1")).toMatchObject({n:1});
  }finally{db.close();}
},15000);

it("hands a pending follow-up back to the owner when automatic checks are switched off",async()=>{
  const f=await journey(),row=await f.ask();
  await f.service.handleCard(f.click(0,"确认执行此单"));
  await f.service.handleCard(f.click(1,"确认本人发送"));
  const next=f.get(row).nextCheck;
  expect(f.get(row).monitoring).toBe(true);
  await f.configure({work:{...f.work,checks:[],prepare:false}});
  expect(f.get(row)).toMatchObject({monitoring:false,status:"following",nextCheck:next});
  f.service.close();
  const restarted=f.make();
  f.advance(901);
  await restarted.refresh();
  expect(f.get(row,restarted).monitoring).toBe(false);
  expect(f.channel.sendCaseNotice).toHaveBeenCalledTimes(1);
  f.advance(86401);
  await restarted.refresh();
  expect(f.channel.sendCaseNotice).toHaveBeenCalledTimes(1);
  expect(f.phases()).toEqual(["inspect","preview","preview","execute","verify"]);
  expect(f.personalReply).toHaveBeenCalledTimes(1);
},15000);

it("does not transfer a private check to a different contact, chat or unselected conversation",async()=>{
  const f=await journey();
  await f.ask("om_another","ou_other");
  await f.ask("om_other",peer,"oc_other");
  await f.configure({work:{...f.work,checks:[{pin:f.work.checks[0]!.pin,botReply:false}]}});
  await f.ask();
  expect(f.phases()).toEqual([]);
  expect(f.personalReply).not.toHaveBeenCalled();
});
it("does not propose an operation for an existing record",async()=>{
  const f=await journey();
  f.set("exists");
  const row=await f.ask();
  expect(row.operation).toBeUndefined();
  expect(f.phases()).toEqual(["inspect"]);
  expect(f.personalReply).not.toHaveBeenCalled();
});
it("never issues an operation for an overdue target",async()=>{
  const f=await journey();
  f.set("by:"+new Date(Date.now()-60_000).toISOString());
  const row=await f.ask();
  expect(row.reason).toContain("已过业务截止时间");
  expect(f.phases()).toEqual(["inspect"]);
  expect(f.sendCaseChoices).not.toHaveBeenCalled();
});
it("limits private approval to the business deadline and warns the owner once",async()=>{
  const f=await journey(),deadline=Date.now()+180_000;
  f.set("by:"+new Date(deadline).toISOString());
  const row=await f.ask();
  expect(row.operation?.expires).toBe(deadline);
  expect(f.channel.sendCaseNotice).toHaveBeenCalledTimes(1);
  await f.service.refresh();
  expect(f.channel.sendCaseNotice).toHaveBeenCalledTimes(1);
  f.advance(61);
  await f.service.handleCard(f.click(0,"确认执行此单"));
  expect(f.phases()).not.toContain("execute");
});
it("checks earlier near a deadline and stops at expiry without claiming completion",async()=>{
  const f=await journey(),deadline=Date.now()+37*60_000;
  f.set("by:"+new Date(deadline).toISOString());
  const row=await f.ask();
  await f.service.handleCard(f.click(0,"确认执行此单"));
  await f.service.handleCard(f.click(1,"确认本人发送"));
  expect(f.get(row).nextCheck).toBe(deadline-30*60_000);
  f.advance(301);
  await f.service.refresh();
  expect(f.channel.sendCaseNotice).toHaveBeenCalledTimes(1);
  expect(f.get(row).status).toBe("following");
  f.advance(1800);
  await f.service.refresh();
  expect(f.get(row)).toMatchObject({status:"open",monitoring:false});
  expect(f.get(row).reason).toContain("期限");
  expect(f.phases().filter(p=>p==="execute")).toHaveLength(1);
},15000);
it("keeps a query-only message read-only and does not propose even if the tool suggests an action",async()=>{
  const f=await journey();
  f.infer.mockResolvedValueOnce(JSON.stringify({intent:"read",queries:[{pin:"c0",input:{ref:"T425"}}]}));
  const row=await f.ask("om_lookup",peer,"oc_pair","只查 T425，不用操作。");
  expect(row.operation).toBeUndefined();
  expect(f.phases()).toEqual(["inspect"]);
  expect(f.personalReply).not.toHaveBeenCalled();
});
it("treats missing information and a request to pause as normal holds, never as a tool failure",async()=>{
  const f=await journey();
  f.infer.mockResolvedValueOnce(JSON.stringify({missing:true}));
  const first=await f.ask("om_missing",peer,"oc_pair","帮我看看进度。");
  expect(first.reason).toContain("缺少");
  f.infer.mockResolvedValueOnce(JSON.stringify({intent:"pause"}));
  const pause=await f.ask("om_pause",peer,"oc_pair","数量要改，先别发。");
  expect(pause.reason).toContain("暂停");
  expect(f.service.snapshot().warning).toBeUndefined();
  expect(f.phases()).toEqual([]);
  expect(f.sendCaseChoices).not.toHaveBeenCalled();
});
it("releases neither a second preview nor a stale submit after the sender changes the request",async()=>{
  const f=await journey();
  const first=await f.ask();
  const duplicate=await f.ask("om_repeated");
  expect(duplicate.operation).toBeUndefined();
  expect(f.sendCaseChoices).toHaveBeenCalledTimes(1);
  await f.service.handleCard(f.click(0,"确认执行此单"));
  expect(f.get(first).operation?.state).toBe("cancelled");
  expect(f.phases()).not.toContain("execute");
},15000);
it("consumes the original approval on continue and freezes the newly checked result",async()=>{
  const f=await journey();
  const first=await f.ask();
  await f.service.handleCard(f.click(0,"继续核查"));
  expect(f.get(first).operation?.state).toBe("pending");
  expect(f.sendCaseChoices).toHaveBeenCalledTimes(2);
  await f.service.handleCard(f.click(0,"确认执行此单"));
  expect(f.phases()).not.toContain("execute");
  await f.service.handleCard(f.click(1,"我来处理"));
  expect(f.get(first).status).toBe("following");
  expect(f.get(first).monitoring).toBe(false);
},15000);
it.each(["changed","expired","revoked","taken"])("stops read-only monitoring when %s",async end=>{
  const f=await journey(),row=await f.ask();
  await f.service.handleCard(f.click(0,"确认执行此单"));
  await f.service.handleCard(f.click(1,"确认本人发送"));
  const tracked=f.get(row);
  expect(tracked.monitoring).toBe(true);
  if(end==="taken")f.service.decide(row.id,tracked.revision,"handled");
  if(end==="changed")f.messages.push(f.msg("om_cancel","先不要操作了"));
  if(end==="revoked")await f.configure({work:{...f.work,checks:[]}});
  f.advance(end==="expired"?86401:901);
  await f.service.refresh();
  expect(f.get(row).monitoring).toBe(false);
  expect(f.phases().filter(p=>p==="execute")).toHaveLength(1);
  expect(f.phases().filter(p=>p==="inspect")).toHaveLength(1);
  expect(f.personalReply).toHaveBeenCalledTimes(1);
},15000);
