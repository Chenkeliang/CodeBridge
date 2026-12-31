import { invocationInput, matchesRoles, clarifyRoles } from "./group-invocation.js";
import {createHash,randomUUID} from "node:crypto";
import {Ajv} from "ajv";
import {enforceOutputGate,resolveSecretRef,type AppConfig,type GroupReplayHistory,type GroupReplayPlan} from "@codebridge/core";
import type {FeishuBridge} from "@codebridge/channel-feishu";
import {CapabilityRuntime,CliCapabilityAdapter,GroupMcpCapabilityAdapter,HttpCapabilityAdapter,type PolicyEngine} from "@codebridge/policy";
import {memberEntries,type GroupDirectory} from "./group-grants.js";
import {resolveMemberPolicy} from "./group-policy-eval.js";
import {nativeBody} from "./group-policy-runtime.js";
import type {CatalogItem} from "./catalog.js";

export type ReplayContext={
  config:()=>AppConfig;
  directory:GroupDirectory;
  policy:PolicyEngine;
  bot:(app:string)=>string|undefined;
  owner:(id:string)=>boolean;
  members:FeishuBridge["listManagedChatMembers"];
  list:FeishuBridge["readAlertMessages"];
  read:FeishuBridge["readAlertUserMessage"];
  infer:(prompt:string,model?:string)=>Promise<string>;
};
type Body=Record<string,unknown>;
const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const windowMs=72*3600000;
export class ReplayError extends Error {}
function ensure(value:unknown,message:string):asserts value {
  if(!value)throw new ReplayError(message);
}
const changed="原消息、成员或授权已变化。请刷新后重新核对。";
const record=(v:unknown):v is Body=>!!v&&typeof v==="object"&&!Array.isArray(v);
const normalize=(text:string)=>text.trim().replace(/\r\n/g,"\n");

// The original identifiers never enter inference. Restore only aliases the operator can review locally.
function mask(text:string){
  ensure(!/https?:\/\/|[\w.+-]+@[\w.-]+|\b(?:ou|om|oc)_\w+|(?:token|cookie|password|secret|验证码|密码)\s*[:=：]/i.test(text),
    "请先移除链接、联系方式或凭据，再粘贴演练。");
  const aliases=new Map<string,string>();
  let n=100001;
  const question=text.replace(/\d{5,}/g,original=>{
    for(const [alias,value] of aliases)if(value===original)return alias;
    while(text.includes(String(n)))n++;
    const alias=String(n++);aliases.set(alias,original);return alias;
  });
  return {question,restore(value:unknown):unknown{
    ensure(typeof value==="string"||typeof value==="number"||typeof value==="boolean","仅支持核对原文中明确提供的简单参数。");
    const s=String(value);
    ensure(s.trim()&&question.includes(s)&&(!/^\d+$/.test(s)||question.match(/\d+/g)?.includes(s)),"模型参数与原文不符，已停止。");
    if(typeof value==="number")ensure(!aliases.has(s),"编号需要由工具以文本接收。");
    return typeof value==="string"?s.replace(/\d{5,}/g,k=>aliases.get(k)??k):value;
  }};
}

function scope(ctx:ReplayContext,chat:string,user:string){
  const cfg=ctx.config(),dir=ctx.directory,app=cfg.feishu.appId,bot=ctx.bot(app);
  ensure(bot&&dir.grants.appId===app&&!ctx.owner(user)&&bot!==user&&
    [cfg.feishu.policy?.groupAllowlist,cfg.access?.allowedChats].every(a=>!a?.length||a.includes(chat))&&
    !cfg.access?.feishuGrants?.some(g=>g.chatId===chat),"仅支持当前机器人已纳管群的普通成员。");
  const g=dir.grants.read(chat);
  ensure(g&&g.chatId===chat&&g.appId===app&&g.platform==="feishu"&&!dir.grants.hasAnyTemporary(chat,user),
    "请确认当前群使用能力目录授权，且成员不在个人临时授权中。");
  const pins=[...memberEntries(g,user),...g.readLeases?.[user]??[],...g.requestableReads??[]];
  const catalog=dir.snapshot(pins.map(x=>x.capabilityId));
  const policies=resolveMemberPolicy(g,catalog,user,Date.now(),{ownerId:cfg.access?.superAdmin});
  const allowed=new Map<string,CatalogItem>();
  const rights:GroupReplayPlan["rights"]=[];
  for(const [id,item] of catalog){
    const p=policies.get(id);
    if(!item||!p){rights.push({name:id,read:"deny",write:"deny",reason:"包已变更或不可用"});continue}
    const m=item.manifest;
    const ready=p.read==="allow"&&m.risk==="read_only"&&!m.sideEffects&&m.supportedPhases.length===1&&m.supportedPhases[0]==="inspect";
    if(ready)allowed.set(id,item);
    rights.push({name:m.displayName,read:p.read,write:p.write,reason:ready?undefined:
      p.read==="ask_owner"?"需先申请":p.read!=="allow"?"无查询权限":"含写入能力，仅显示审批规则"});
  }
  const model=g.agents?.[user]?.model??cfg.access?.collaborationModel;
  return {app,bot,environment:g.environment,model,profile:g.agents?.[user]?.name,allowed,rights,
    stamp:hash([app,chat,user,bot,model,g.environment,g.agents?.[user],rights,[...allowed].map(([id,i])=>[id,i.digest,i.epoch])])};
}

async function member(ctx:ReplayContext,chat:string,user:string){
  const rows=(await ctx.members(chat)).filter(x=>x.id===user);
  ensure(rows.length===1,changed);
  return rows[0]!.name;
}

async function history(ctx:ReplayContext,chat:string,user:string,hours:number):Promise<GroupReplayHistory>{
  const end=Math.floor(Date.now()/1000),start=end-hours*3600;
  const messages:GroupReplayHistory["messages"]=[];
  let token:string|undefined;
  for(let i=0;i<10;i++){
    const page=await ctx.list(chat,start,end,token);
    for(const row of page.messages){
      if(row.chatId===chat&&row.senderId===user&&row.senderType==="user"&&/^om_\w+$/.test(row.messageId)&&
          row.createdAt>=start*1000&&row.createdAt<(end+1)*1000&&row.content.trim())
        messages.push({id:row.messageId,time:row.createdAt,text:row.content.slice(0,2000)});
    }
    if(!page.hasMore)return {messages:messages.reverse(),truncated:false};
    ensure(page.pageToken&&page.pageToken!==token,"历史消息分页不完整，请缩短时间范围。");
    token=page.pageToken;
  }
  return {messages:messages.reverse(),truncated:true};
}
async function original(ctx:ReplayContext,chat:string,user:string,id:string,bot:string){
  const msg=await ctx.read(id),raw=msg?.raw;
  ensure(msg&&msg.chatType==="group"&&msg.messageId===id&&msg.senderId===user&&msg.chatId===chat&&record(raw)&&
    !raw.deleted&&raw.msg_type==="text"&&record(raw.body)&&Number(raw.create_time)>Date.now()-windowMs&&Number(raw.create_time)<=Date.now()+5000,changed);
  const body=nativeBody(raw.body.content,raw.mentions);
  ensure(body&&body.mentions.some(x=>x.id===bot),"请选取该成员在最近 72 小时内原生 @ 当前机器人的文字消息。");
  const text=normalize(body.text.replace(/@_user_\d+\b/g,""));
  const topic=String(raw.thread_id||raw.root_id||id);
  return {text,display:msg.content,topic,stamp:hash([chat,user,id,topic,body])};
}

async function inspect(ctx:ReplayContext,item:CatalogItem,source:{app:string;environment:string;chat:string;user:string;topic:string;id:string},input:Body){
  const {manifest:m,tool}=item;
  const decision=ctx.policy.evaluate(m.id,{catalog:true,phase:"inspect",environment:source.environment,confirmation:"none",approvalGranted:false});
  ensure(decision.allowed&&decision.capability.risk==="read_only"&&decision.capability.source?.revision===m.version&&
    m.risk==="read_only"&&!m.sideEffects&&tool.enabled&&tool.supportedPhases.length===1&&tool.supportedPhases[0]==="inspect",changed);
  const endpoint=tool.endpoint;
  const adapter="command" in endpoint
    ? m.adapter.kind==="mcp"?new GroupMcpCapabilityAdapter(m.id,{command:endpoint.command,groupSha256:endpoint.sha256,tool:m.adapter.tool,timeoutMs:endpoint.timeoutMs??20000})
      :new CliCapabilityAdapter(m.id,{command:endpoint.command,groupSha256:endpoint.sha256,timeoutMs:endpoint.timeoutMs})
    :new HttpCapabilityAdapter(m.id,{groupProtocol:true,url:endpoint.url,headers:{authorization:"Bearer "+resolveSecretRef(endpoint.authSecretRef)},timeoutMs:endpoint.timeoutMs});
  const requestId=hash(["local-replay",source.id,randomUUID()]);
  const envelope={protocolVersion:"1.0",platform:"feishu",appId:source.app,chatId:source.chat,topicId:source.topic,
    actorId:source.user,requestId,environment:source.environment,capabilityId:m.id,revision:m.version,phase:"inspect",
    replay:{sourceMessageId:source.id,initiator:"local"}};
  ctx.directory.catalog.audit("replay_inspect",source.chat,{actor:"local",subject:source.user,requestId,operation:m.id,source:source.id});
  const {output}=await new CapabilityRuntime([adapter]).execute(m.id,{input:invocationInput(item,envelope,input),context:{environment:source.environment}});
  ensure(record(output)&&output.requestId===requestId&&output.phase==="inspect"&&output.ok===true,"未得到可核实的工具响应。");
  const result=enforceOutputGate(m,output.publicSummary);
  ensure(!result.blocked,"查询结果未通过群内输出校验，已拦截。");
  return {summary:result.publicSummary,status:["ready","no_op","blocked","escalate"].includes(String(output.status))?String(output.status):"unknown"};
}

export function groupReplay(ctx:ReplayContext){
  type Ticket={chat:string;user:string;id:string;stamp:string;origin:string;expires:number;tool:string;input:Body};
  const tickets=new Map<string,Ticket>();
  return async (body:Body)=>{
    const {chat,user,action}=body;
    ensure(typeof chat==="string"&&/^oc_\w+$/.test(chat)&&typeof user==="string"&&/^ou_\w+$/.test(user),"请指定群和成员。");
    for(const [key,t] of tickets)if(t.expires<=Date.now())tickets.delete(key);
    if(action==="discard"){
      const t=typeof body.ticket==="string"?tickets.get(body.ticket):undefined;
      if(t&&t.chat===chat&&t.user===user)tickets.delete(String(body.ticket));
      return {discarded:true};
    }
    if(action==="inspect"){
      const key=body.ticket;
      ensure(typeof key==="string",changed);
      const t=tickets.get(key);
      ensure(t&&t.chat===chat&&t.user===user,"预览已过期或使用过，请重新分析。");
      tickets.delete(key);
      const verify=async()=>{
        const bot=ctx.bot(ctx.config().feishu.appId);
        ensure(bot,changed);
        const [source]=await Promise.all([original(ctx,chat,user,t.id,bot),member(ctx,chat,user)]);
        const s=scope(ctx,chat,user),item=s.allowed.get(t.tool);
        ensure(s.stamp===t.stamp&&source.stamp===t.origin&&item,changed);
        return {s,item,source};
      };
      const {s,item,source}=await verify();
      ensure(t.expires>Date.now(),changed);
      ensure(matchesRoles(item,t.input,source.text),clarifyRoles);
      const result=await inspect(ctx,item,{...s,chat,user,id:t.id,topic:source.topic},t.input);
      await verify();
      return result;
    }
    const start=scope(ctx,chat,user);
    const name=await member(ctx,chat,user);
    const hours=Number(body.hours??24);
    ensure([1,6,24,72].includes(hours),"请选择有效的时间范围。");
    if(action==="history"){
      const page=await history(ctx,chat,user,hours);
      await member(ctx,chat,user);
      ensure(scope(ctx,chat,user).stamp===start.stamp,changed);
      return page;
    }
    ensure(action==="plan","未知操作");
    const id=body.messageId;
    ensure(id===undefined||typeof id==="string"&&/^om_\w+$/.test(id),changed);
    const source=id?await original(ctx,chat,user,id,start.bot):undefined;
    if(source)ensure(body.text===undefined||source.display===body.text,changed);
    const text=source?.text??(typeof body.text==="string"?normalize(body.text):"");
    ensure(text&&text.length<=2000&&!text.startsWith("/"),"请提供一条不超过 2000 字的业务问题。");
    const {question,restore}=mask(text);
    const plan:GroupReplayPlan={name,environment:start.environment,question,model:start.model??"协作默认模型",
      source:source?"history":"paste",rights:start.rights,response:"当前成员没有可重放的独立只读工具。"};
    if(!start.allowed.size)return plan;
    ensure(scope(ctx,chat,user).stamp===start.stamp,changed);
    const items=[...start.allowed.values()];
    const prompt=JSON.stringify({groupProtocol:2,...(start.profile?{assistant:{name:start.profile}}:{}),
      canEscalate:false,requestableReads:[],history:[],results:[],question,
      prompts:items.map(x=>({tool:x.manifest.id,skill:x.skill+"\n只读重放：所有参数必须从 question 逐字摘录。报错文字请复制整段原文，保留措辞与标点，禁止改写。无法确定的字段必须追问。"})),
      tools:items.map(x=>({id:x.manifest.id,phase:"inspect",schema:x.manifest.inputSchema,purpose:x.manifest.summary}))});
    const output:unknown=JSON.parse(await ctx.infer(prompt,start.model));
    ensure(record(output),"未识别模型响应。");
    await member(ctx,chat,user);
    ensure(scope(ctx,chat,user).stamp===start.stamp,changed);
    if(typeof output.answer==="string"){
      ensure(items.every(x=>!enforceOutputGate(x.manifest,output.answer).blocked),"模型回复已被输出规则拦截。");
      plan.response="模型回复（未查询） · "+output.answer;
      return plan;
    }
    const item=typeof output.id==="string"&&start.allowed.get(output.id);
    ensure(item&&output.phase==="inspect"&&record(output.input),"模型未选择获准的只读查询，已停止。");
    const input=Object.fromEntries(Object.entries(output.input).map(([k,v])=>[k,restore(v)]));
    const m=item.manifest;
    ensure(new Ajv({strict:true,ownProperties:true}).validate(m.inputSchema,input),"模型参数未通过工具校验。");
    plan.selected={id:m.id,name:m.displayName,adapter:m.adapter.kind,version:m.version,input};
    plan.response="已匹配只读查询，尚未执行。";
    if(source&&typeof id==="string"){
      ensure(tickets.size<32,"待核查事项过多，请稍后重试。");
      plan.ticket=randomUUID();
      const key=plan.ticket;
      tickets.set(key,{chat,user,id,tool:m.id,stamp:start.stamp,origin:source.stamp,
        expires:Date.now()+120000,input});
      setTimeout(()=>tickets.delete(key),120000).unref();
    }else plan.response="粘贴文本可验证路由。要查询真实数据，请选择同一成员的原消息。";
    return plan;
  };
}

