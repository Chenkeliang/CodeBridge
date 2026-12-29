import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { defaultConfig, type GroupSandboxView, type SandboxSource } from "@codebridge/core";
import { CapabilityRegistry, PolicyEngine } from "@codebridge/policy";
import type { FeishuMessage } from "@codebridge/channel-feishu";
import { computePackageDigest } from "./catalog.js";
import { catalogCapability, grantEntry, GroupDirectory } from "./group-grants.js";
import { sandboxDestination } from "./sandbox-sources.js";
import { GroupPolicyRuntime, type CardClick } from "./group-policy-runtime.js";


type Request = Record<string,unknown>;
type Infer = (prompt:string)=>Promise<string>;

// Fixed offline fixture. Nothing supplied by the browser becomes a path, script or command argument.
const fixture = String.raw`
const fs=require("node:fs");
const {fault,reviewer,sender,tool,title,readonly,other,mcp,count,processing}=JSON.parse(fs.readFileSync("settings","utf8"));
function invoke({envelope:e}){
if(e.environment!=="test" || ![sender,other].includes(e.actorId) || e.capabilityId!==tool || ((readonly||e.actorId===other)&&e.phase!=="inspect")) process.exit(1);
const phase=e.phase, done=fs.existsSync("receipt");
fs.appendFileSync("trace",phase+"\n");
const response={ok:true,phase,requestId:e.requestId,targetRef:"sample",status:"ready",
  publicSummary:"演练记录的订阅已取消，本地状态尚未同步。",expiresInSec:300};
if(title)response.publicSummary=title+" · "+(readonly?"模拟查询完成。":"演练记录待处理。");
if(phase==="inspect") response.verified=true;
if(phase==="inspect" && done) Object.assign(response,{status:"no_op",publicSummary:"演练记录已同步，无需重复处理。"});
if(phase==="preview") Object.assign(response,{freezeHash:"demo-v1",expectedCount:count,checks:[{passed:true}],
  privatePreview:"演练单 DEMO-01 · 将本地状态改为已取消，仅影响一条记录。回查状态和回执，不合并账号。",
  publicSummary:"将一条演练记录同步为已取消，不合并账号。"});
if(phase==="preview" && title) Object.assign(response,{privatePreview:title+" · 演练单 DEMO-01，仅处理 "+count+" 条虚构记录。",publicSummary:title+" · 待处理 "+count+" 条演练记录。"});
if(phase==="execute" || phase==="verify"){
  if(!reviewer || e.confirmedBy!==reviewer || (processing && (e.targetRef!=="sample" || e.expectedCount!==count)) || e.freezeHash!=="demo-v1" || !e.idempotencyKey) process.exit(1);
  response.idempotencyKey=e.idempotencyKey;
  if(phase==="execute" && fault==="fail"){
    Object.assign(response,{ok:false,committed:false,status:"failed",publicSummary:"模拟执行器拒绝了变更。"});
  }else{
    if(phase==="execute") fs.writeFileSync("receipt",e.idempotencyKey,{flag:"wx"});
    if(fs.readFileSync("receipt","utf8")!==e.idempotencyKey) process.exit(1);
    if(phase==="execute" && fault==="lost") process.exit(1);
    Object.assign(response,{verified:true,affectedCount:count,receiptId:"demo-receipt",businessStateMatches:true,publicSummary:title?title+" · 模拟处理已完成。":"演练记录已同步。"});
  }
}
return response;
}
if(!mcp)console.log(JSON.stringify(invoke(JSON.parse(fs.readFileSync(0,"utf8")))));
else {
 const methods=["initialize","notifications/initialized","tools/call"];
 require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
   const {method,id,params}=JSON.parse(line);
   if(method!==methods.shift())process.exit(1);
   const reply=result=>console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
   if(method==="initialize")return reply({protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"sandbox",version:"1"}});
   if(method==="notifications/initialized")return;
   if(params.name!==tool)process.exit(1);
   reply({content:[],structuredContent:invoke(params.arguments)});
 });
}
`;

function createRun(root:string, input:Request, infer?:Infer, source?:SandboxSource) {
  const readonly=source?.mode==="read" || (source?.mode==="choose" && input.mode!=="write");
  const tool=source?"demo."+source.key.replace(/[^a-zA-Z0-9]/g,"").slice(0,32):"demo.sync";
  const title=source?.name.replace(/[^\p{L}\p{N} ._-]/gu,"").trim().slice(0,32)||"模拟工具";
  const sample=source?.fields??{};
  const mcp=source?.kind==="MCP"||source?.transport==="mcp";
  const properties=Object.fromEntries(Object.entries(sample).map(([key,value])=>[key,{type:typeof value}]));
  const { room, permission, fault }=input;
  if ((room!=="team" && room!=="remote") ||
      (permission!=="self" && permission!=="review" && permission!=="request" && permission!=="deny") ||
      (fault!=="normal" && fault!=="fail" && fault!=="lost")) throw Error("Invalid scenario");
  const policy=source?.policy;
  const canRequest=!policy||policy.requestAccess===true;
  const twoStep=!!policy?.processingRequest&&!policy.processingRequest.start;
  const ownerReview=!policy||policy.allowedConfirmations.includes("owner")&&policy.processingRequest?.start==="message";
  const selfMode=policy?.defaultConfirmation??"requester";
  const approver=permission==="review"||selfMode!=="requester"?"owner":"sender";
  if(policy && !policy.supportedPhases.includes("inspect"))throw Error("No inspection");
  const second=input.person==="lan";
  const members={sender:second?"ou_lan":"ou_demo",owner:"ou_supervisor",other:"ou_guest"};
  const labels={sender:second?"客服小岚":"客服小林",other:"旁观成员",owner:"负责人"};
  let speaker:"sender"|"other"="sender";
  const departed=new Set<string>();
  const chat=room==="team"?"oc_demo_team":"oc_demo_remote";
  const config=defaultConfig();
  config.feishu.appId="cli_sandbox";
  const command=path.join(root,"demo.cjs"), pack=path.join(root,"package");
  fs.mkdirSync(pack,{mode:0o700});
  fs.writeFileSync(command,"#!"+process.execPath+"\n"+fixture,{mode:0o700});
  fs.writeFileSync(path.join(root,"settings"),JSON.stringify({fault,mcp,sender:members.sender,other:members.other,tool,title:source?title:null,readonly,
    count:policy?.processingRequest?.expectedCount??1,processing:!policy||!!policy.processingRequest,
    reviewer:permission==="self"||permission==="review"?members[approver]:null}),{mode:0o600});
  fs.writeFileSync(path.join(pack,"capability.yaml"),JSON.stringify({
    id:tool,displayName:source?title:"订阅状态同步",summary:source?"仅核查虚构记录，按演练权限模拟处理":"核查演练记录并按需同步状态",version:"v1",visibility:"group",
    environments:["test"],risk:"production_write",sideEffects:true,requestAccess:true,
    supportedPhases:["inspect","preview","execute","verify"],defaultConfirmation:"requester",
    allowedConfirmations:["requester","owner"],requirePrivatePreview:false,
    processingRequest:{expectedCount:1,start:"message",requesterDelivery:"group"},
    ...(readonly?{risk:"read_only",sideEffects:false,supportedPhases:["inspect"],defaultConfirmation:"none",
      allowedConfirmations:["none"],processingRequest:undefined}:{}),
    ...(policy?{...policy,processingRequest:policy.processingRequest,requestAccess:policy.requestAccess}:{}),
    inputSchema:{type:"object",properties,required:Object.keys(properties),additionalProperties:false},adapter:mcp?{kind:"mcp",command,tool}:{kind:"cli",command},
    outputGate:{maxPublicSummaryChars:200},
  }),{mode:0o600});
  fs.writeFileSync(path.join(pack,"SKILL.md"),"仅核查虚构记录。核查用 inspect，明确要求处理时加 process:true。模拟入参："+JSON.stringify(sample),{mode:0o600});
  const dir=new GroupDirectory(root,config.feishu.appId), registry=new CapabilityRegistry();
  const close=()=>{registry.close();dir.close()};
  try {
    dir.catalog.publish(pack,computePackageDigest(pack).digest);
    const item=dir.catalog.get(tool)!;
    registry.bindGroupCapabilities(id=>id===tool?catalogCapability(item):undefined);
    const g=dir.blank(chat,"test");
    g.writeEnabled=!readonly;
    if(input.delivery==="dm")g.accessRequestDelivery="dm";
    if(canRequest)g.requestableReads=[grantEntry(item,true)];
    if(permission==="deny") g.userDenies[members.sender]=["*"];
    if(permission==="self" || (readonly && permission==="review")) g.userAllows[members.sender]=[grantEntry(item,readonly,selfMode==="designated_approver"?[members.owner]:undefined)];
    if(permission==="review"&&!readonly){
      g.userAllows[members.sender]=[grantEntry(item,true)];
      if(ownerReview)g.ownerWriteRequests=[grantEntry(item,false,undefined,"owner")];
    }
    dir.grants.save(g,members.owner);
    const view:GroupSandboxView={session:randomUUID(),turn:0,events:[],phases:[],template:source,submissions:0,checkable:false};
    type Kind=GroupSandboxView["events"][number]["kind"];
    const log=(kind:Kind,text:string)=>view.events.push({kind,text});
    if(source)log("trace",source.kind+" · "+title+" · "+(mcp?"MCP 本地模拟服务":"本地模拟 CLI"));
    let cursor=0, useModel=false;
    function trace(){
      const file=path.join(root,"trace");
      if(!fs.existsSync(file))return;
      const lines=fs.readFileSync(file,"utf8").trim().split("\n");
      for(const phase of lines.slice(cursor)) log("trace",({inspect:"核查记录",preview:"生成预览",execute:"尝试模拟写入",verify:"核对回执"} as Record<string,string>)[phase]??phase);
      view.phases=lines;
      cursor=lines.length;
      view.submissions=Number(fs.existsSync(path.join(root,"receipt")));
    }
    const messages=new Map<string,FeishuMessage>();
    let action: ((approve:boolean)=>Pick<CardClick,"value"|"chatId"|"messageId">)|undefined;
    let checkId="", offered="";
    const runtime=new GroupPolicyRuntime({
      directory:dir,dataDir:root,config:()=>config,policy:new PolicyEngine(registry),
      owner:id=>id===members.owner,ownerId:()=>members.owner,save:()=>{throw Error("isolated")},
      members:async()=>Object.values(members).filter(id=>(room==="team"||id!==members.owner)&&!departed.has(id))
        .map(id=>({id,name:id===members.sender?(second?"客服小岚":"客服小林"):id===members.owner?"负责人":"旁观成员"})),
      chatName:async()=>room==="team"?"客服演练群":"跨组演练群",
      read:async id=>messages.get(id),
      infer:async prompt=>{
        const p=JSON.parse(prompt);
        if(p.groupProtocol!==2 || !Array.isArray(p.tools) || !Array.isArray(p.requestableReads))throw Error("Invalid protocol");
        view.exposed=p.tools.length+p.requestableReads.length;
        if(view.exposed===0)return JSON.stringify({answer:"当前成员没有可用权限，也不能申请此工具。"});
        if(useModel){
          if(!infer)throw Error("Model unavailable");
          log("trace","协作模型识别意图");
          return infer(prompt);
        }
        const process=/处理|修复|同步一下|请同步|帮我同步|执行|更新/.test(p.question);
        if(p.results?.length){
          if(process && p.tools.some((t:{phase:string})=>t.phase==="preview"))
            return JSON.stringify({id:tool,input:sample,phase:"preview"});
          return JSON.stringify({answer:"模拟查询已完成"});
        }
        if(!process&&!/查|状态|订阅|原因|为什么/.test(p.question))return JSON.stringify({answer:"请说明要查询还是处理订阅状态。"});
        return JSON.stringify({id:tool,input:sample,phase:p.requestableReads.length?"request_access":"inspect",process});
      },
      chooseCase:async(_actor,_title,buttons,card)=>{
        trace();
        const group=!!card?.readAccess?.group;
        const messageId="om_access_"+view.turn,chatId=group?chat:"oc_demo_private";
        action=yes=>({chatId,messageId,value:buttons[yes?0:1]!.value});
        view.card={kind:"access",destination:group?"group":"private",reviewer:"owner",
          text:[card?.sections?.[0]?.[1],card?.hint].join("\n")};
        return {chatId,messageId};
      },
      sendPrivateCard:async(recipient,__,buttons)=>{
        trace();
        const chatId="oc_demo_private",messageId="om_private_"+view.turn;
        action=yes=>({chatId,messageId,value:{...buttons,decision:yes?"confirm":"cancel"}});
        view.card={kind:"operation",destination:"private",reviewer:recipient===members.sender?"sender":"owner",
          text:buttons.view?.sections?.map(([label,value])=>label+" · "+value).join("\n")??"审批本次操作"};
        return {chatId,messageId,displayedThrough:Date.now()};
      },
      deliver:async result=>{
        trace();
        if(result.cardText)log(view.card?.destination==="group"?"group":"private",result.cardText);
        log("group",result.text);
        if(result.text.includes("/group-check"))checkId=result.proposalId;
      },
      notifyCase:async(_,text)=>{trace();log("private",text);return {messageId:"om_notice"}},
    });
    async function say(text:string,parent?:string) {
      const content=JSON.stringify({text}),messageId="om_message_"+view.turn;
      const msg:FeishuMessage={chatId:chat,senderId:members[speaker],senderKind:"user",chatType:"group",
        replyToMessageId:parent,mentionedBot:true,rawContentType:"text",content:text,messageId,raw:{message:{content}}};
      messages.set(messageId,{...msg,raw:{parent_id:parent,msg_type:"text",body:{content},create_time:String(Date.now())}});
      view.events.push({kind:"actor",text,sender:labels[speaker]});
      const reply=await runtime.answer(msg,"om_topic");
      trace();
      const buttons=runtime.buttons(msg,reply);
      const mid="om_group_"+view.turn;
      runtime.record(msg,Date.now(),reply,mid);
      offered=twoStep && reply.includes("申请处理")?mid:"";
      view.canRequest=!!offered;
      if(buttons){
        action=yes=>({messageId:mid,chatId:chat,value:{...buttons,decision:yes?"confirm":"cancel"}});
        view.card={kind:"operation",destination:"group",reviewer:approver,text:reply};
      }else if(reply) log("group",reply);
    }
    async function step(body:Request){
      if(view.turn>=30 && body.action==="send")throw Error("Turn limit");
      view.turn++;
      useModel=body.model===true;
      if(body.action==="send" && !view.card && !checkId && typeof body.text==="string" && body.text.trim() && body.text.length<=400 && !body.text.trim().startsWith("/")){
        speaker=body.speaker==="other"?"other":"sender";
        if(departed.has(members[speaker]))log("trace","该成员已退群，请切换成员或重置。");
        else await say(body.text.trim());
      }else if(body.action==="request" && offered && !view.card){
        useModel=false;
        await say("申请处理",offered);
      }else if(body.action==="check" && checkId){
        await say("/group-check "+checkId);
        if(runtime.proposals.read()[checkId]?.state==="verified")checkId="";
      }else if(view.card && action && ["expire","approve","reject","revoke","leave","edit"].includes(String(body.action))){
        const invalidate=["revoke","leave","edit"].includes(String(body.action));
        if(invalidate){
          if(body.action==="leave"){
            departed.add(members[speaker]);
            runtime.departed(chat,[members[speaker]]);
          }else if(body.action==="revoke"){
            dir.grants.revoke(chat,members[speaker]);
          }else{
            const msg=[...messages.values()].at(-1)!;
            msg.raw={msg_type:"text",body:{content:JSON.stringify({text:"已更改的原文"})},create_time:String(Date.now())};
          }
          const reviewer=view.card.reviewer;
          await runtime.handleCardAction({...action(true),actor:members[reviewer],formValue:{duration:"10h"}});
          log("trace",body.action==="leave"?"发起人退群":body.action==="edit"?"原消息已编辑":"权限已撤销");
        }else if(body.action==="expire"){
          runtime.proposals.update(rows=>{for(const row of Object.values(rows))if(row.state==="pending")row.expires=0;return rows});
          runtime.reconcilePending();
          log("trace","模拟超过审批有效期");
        }else{
          if(body.actor!=="sender"&&body.actor!=="owner"&&body.actor!=="other")throw Error("Actor");
          const event=action(body.action==="approve");
          log("trace",(body.actor==="owner"?"负责人":body.actor==="sender"?"发起人":"旁观成员")+
            (body.action==="approve"?"点击确认":"点击拒绝或取消"));
          await runtime.handleCardAction({...event,actor:members[body.actor],formValue:{duration:body.duration}});
        }
        await runtime.deliverPending();
        if(Object.values(runtime.proposals.read()).some(row=>row.state==="pending")){
          log("trace","身份或期限未通过校验，卡片仍待确认");
        }else{
          log("trace",invalidate?"原卡失效":body.action==="expire"?"卡片已过期":body.action==="approve"?"确认已处理":"已拒绝或取消");
          delete view.card;
          action=undefined;
        }
      }else throw Error("Invalid step");
      view.state=Object.values(runtime.proposals.read()).at(-1)?.state;
      view.checkable=!!checkId;
      return structuredClone(view);
    }
    return {view,step,close};
  } catch(e){close();throw e}
}

export function sandboxService(infer?:Infer){
  type Run=ReturnType<typeof createRun> & {busy:boolean;dispose:()=>void;touch:()=>void};
  const active=new Map<string,Run>();
  const cleanup=()=>{
    for(const entry of active.values())entry.dispose();
  };
  return async (body:Request,source?:SandboxSource)=>{
    let run:Run|undefined;
    if(body.session===undefined){
      if(body.action!=="send" || active.size>=8 || (body.model!==undefined && typeof body.model!=="boolean"))
        throw Error("Invalid scenario");
      const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"cb-sandbox-")));
      try {
        const state=createRun(root,body,infer,source);
        const dispose=()=>{
          active.delete(state.view.session);
          if(!active.size)process.off("exit",cleanup);
          clearTimeout(timer);
          try {state.close()} finally {fs.rmSync(root,{recursive:true,force:true})}
        };
        const entry={...state,busy:false,dispose,touch:()=>{timer.refresh()}};
        const timer=setTimeout(()=>{
          if(entry.busy)timer.refresh();
          else dispose();
        },15*60_000);
        timer.unref();
        run=entry;
        if(!active.size)process.once("exit",cleanup);
        active.set(state.view.session,run);
      }catch(e){fs.rmSync(root,{recursive:true,force:true});throw e}
    }else if(typeof body.session==="string"){
      run=active.get(body.session);
      if(run && (run.busy || run.view.turn!==body.turn)) throw Error("Stale turn");
    }
    if(!run)throw Error("Unknown run");
    if(body.action==="reset"){run.dispose();return {closed:true}}

    run.touch();
    run.busy=true;
    try{return await run.step(body)}
    catch(e){run.busy=false;run.dispose();throw e}
    finally{run.busy=false}
  };
}


// Rehearse each scenario against a fresh local state. Never forward the interactive model setting.
export async function runSandboxChecks(simulate:ReturnType<typeof sandboxService>, source?:SandboxSource, mode?:unknown) {
  const read=source?.mode==="read" || (source?.mode==="choose" && mode!=="write");
  const rows:import("@codebridge/core").SandboxReport["rows"]=[];
  const policy=source?.policy;
  const twoStep=!!policy?.processingRequest&&!policy.processingRequest.start;
  const approveBy=policy && policy.defaultConfirmation!=="requester"?"owner":"sender";
  const ownerReview=!policy||policy.allowedConfirmations.includes("owner")&&policy.processingRequest?.start==="message";
  const inspect="inspect",preview=twoStep?"inspect → inspect → preview":"inspect → preview", execute=preview+" → execute", verified=execute+" → verify";
  async function check(name:string,permission:string,steps:string[],expected:string,count=0,fault="normal",room="team"){
    let state:GroupSandboxView|undefined;
    let valid=true;
    try{
      state=await simulate({action:"send",text:name==="只读核查"?"只查原因":"请帮忙处理",room,permission,fault,mode},source) as GroupSandboxView;
      if(twoStep&&permission==="self"&&steps.length){
        valid=!!state.canRequest&&!state.card;
        state=await simulate({action:"request",session:state.session,turn:state.turn}) as GroupSandboxView;
      }
      if(permission==="request"&&steps.length)valid=state.card?.kind==="access"&&state.card.destination===(room==="team"?"group":"private")&&!state.phases?.length;
      if(permission==="review"&&steps.length)valid=state.card?.destination==="private"&&state.card.reviewer==="owner";
      if(permission==="self"&&steps.length)valid&&=state.card?.kind==="operation"&&state.card.reviewer===approveBy&&state.card.destination===sandboxDestination(policy);
      if(permission==="deny" || permission==="request"&&!steps.length)valid=state.exposed===0&&!state.card;
      for(const step of steps){
        const wrong=step==="wrong";
        if(step==="check")valid&&=state.checkable;
        state=await simulate({action:wrong?"approve":step,session:state.session,turn:state.turn,
          actor:wrong?"other":state.card?.reviewer,duration:"10h"}) as GroupSandboxView;
        if(wrong)valid&&=!!state.card&&!state.submissions;
      }
      const actual=state.phases?.join(" → ")||"无调用";
      if(count)valid&&=state.state==="verified"&&!state.checkable;
      if(steps.length&&!count)valid&&=state.state===(permission==="request"&&steps.includes("approve")?"verified":"failed");
      rows.push({name,expected,actual,submissions:state.submissions,
        passed:valid&&!state.card&&state.submissions===count&&actual===expected});
    }catch{
      rows.push({name,expected,actual:"未完成，未取得有效结果",submissions:state?.submissions??0,passed:false});
    }finally{
      if(state)await simulate({action:"reset",session:state.session,turn:state.turn}).catch(()=>undefined);
    }
  }
  await check("只读核查","self",[],inspect);
  await check("明确拒绝","deny",[],"无调用");
  if(!policy||policy.requestAccess){
    await check("跨身份点击后批准查询","request",["wrong","approve"],inspect);
    await check("群外负责人批准","request",["approve"],inspect,0,"normal","remote");
    await check("拒绝查询","request",["reject"],"无调用");
  }else await check("未开放申请时拒绝","request",[],"无调用");
  if(!read){
    await check("旁观者被拒后按包声明确认","self",["wrong","approve"],verified,1);
    if(ownerReview)await check("负责人私聊代批","review",["approve"],verified,1);
    else await check("只读成员不可提写","review",[],inspect);
    await check("拒绝修改",ownerReview?"review":"self",["reject"],preview);
    for(const [name,step] of [["卡片过期","expire"],["原文变更","edit"],["退群","leave"],["撤权","revoke"]] as const)
      await check(name,"self",[step],preview);
    await check("执行失败","self",["approve"],execute,0,"fail");
    await check("回执丢失后只回查","self",["approve","check"],verified,1,"lost");
  }
  return {readiness:source?.readiness,subject:source?.name??"订阅状态同步",source:source?.kind??"内置",
    revision:source?.key??"demo.sync",mode:read?"只读":"模拟写入",detail:source?.detail??"内置演练",
    verifiedAt:new Date().toISOString(),rows};
}
