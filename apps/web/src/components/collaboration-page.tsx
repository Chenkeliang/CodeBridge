import "./resource-pages.css";
import "./collaboration-page.css";
import { useCallback, useRef, useState } from "react";
import { GroupRehearsal } from "./group-rehearsal";
import { GroupReplay } from "./group-replay";
import { GroupSandbox } from "./group-sandbox";
import { MessagesSquare, ArrowLeft, ArrowUpRight, BookOpen, ChevronRight, Clock, History, RefreshCw, Users } from "@/components/icons";
import { api, request } from "@/lib/api";
import { Button } from "./ui/button";
import { useDecision } from "./decision-dialog";
import { AgentScope, GroupAgentEditor } from "./group-agent-editor";
import { TaskError, TaskField, TaskSelect, taskInputClass, useTaskResource } from "./task-ui";
import type { ManagedChannel } from "@codebridge/core";
import type { PanelArea, WorkbenchTarget } from "./workbench-shared";

type Tab = NonNullable<WorkbenchTarget["collaboration"]>;
type Group = NonNullable<ManagedChannel["groupAccess"]>[number];
type Person = {id:string; name:string};
const sections = [
  ["groups","群组授权",Users],["catalog","能力目录",BookOpen],["temporary","临时授权",Clock],["audit","操作记录",History]
] as const;
const labels:Record<string,string> = {
  published:"已上架", disabled:"已停用", stale:"待复核", production:"生产环境",test:"测试环境", local:"本机",
  verified:"已核验", failed:"失败", expired:"已过期", pending:"待确认", executing:"执行中", unknown:"结果待核对",
  verify_pending:"待回查", none:"无需审批", requester:"发起人确认", owner:"所有者确认", designated_approver:"指定人员审批",
  web_grant:"成员或默认能力开通",web_deny:"撤销指定能力",web_inherit:"恢复群默认权限",web_enable:"开启写入",
  web_delivery:"调整申请投递位置",web_requestableReads:"调整可申请查询",web_ownerWriteRequests:"调整只读提写",revoke_read:"收回限时查询",
  web_agent:"配置受限助手",web_removeAgent:"移除受限助手",
  restrict:"暂停写入或撤权",localActor:"本机工作台",temporary_granted:"临时授权",temporary_cancelled:"取消临时授权",
  policy:"群权限变更", escalation:"技术排查", inspect:"核查", preview:"预览",execute:"执行",verify:"回查",
};
const display=(key:string)=>labels[key]??key;
const find=(s:string,q:string)=>s.toLowerCase().includes(q.trim().toLowerCase());
const shorten=(id:string)=>"尾号 "+id.slice(-6);
function Identifier({value}:{value:string}) {
  const [copied,set]=useState(false);
  return <details className="text-xs text-muted"><summary>技术编号</summary>
    <code className="break-all">{value}</code> <button type="button" onClick={()=>void navigator.clipboard?.writeText(value).then(()=>set(true)).catch(()=>set(false))}>{copied?"已复制":"复制"}</button>
  </details>;
}
async function loadMembers(key:string):Promise<Record<string,Person[]>>{
    const ids=key.split(",").filter(Boolean);
    const rows:Record<string,Person[]>={};
    for(let i=0;i<ids.length;i+=4) await Promise.all(ids.slice(i,i+4).map(async id=>{
      try {rows[id]=(await api.managementMembers(id)).members.map(m=>({...m,name:m.name.trim()}));}
      catch { /* Missing directories remain unknown and do not enable authorization. */ }
    }));
    return rows;
}
export function CollaborationPage({initial,navigate}:{initial?:Tab;navigate:(area:PanelArea,target?:WorkbenchTarget)=>void}) {
  const [sandbox,setSandbox]=useState(false),[replay,setReplay]=useState(false);
  const [rehearsing,setRehearsing]=useState(true);
  const [tab,setTab]=useState<Tab>(initial??"groups"), [chat,setChat]=useState(""), [item,setItem]=useState("");
  const [query,search]=useState(""), [busy,lock]=useState(false), [note,show]=useState(""), [error,fail]=useState("");
  const [ask,dialog]=useDecision();
  const resource=useTaskResource(api.management,false);
  const feishu=resource.data?.channels.find(c=>c.channel==="feishu");
  const groups=feishu?.groupAccess??[], catalog=feishu?.catalog??[];
  const chats=useTaskResource(api.managementChats,false);
  const directory=chats.data?.chats??[];
  const key=feishu?.configured ? [...new Set([...groups.map(g=>g.chat),chat].filter(id=>/^oc_\w+$/.test(id)))].join(",") : "";
  const people=useTaskResource(useCallback(()=>loadMembers(key),[key]),false);
  const users=(id:string):Person[]|undefined=>people.loading?undefined:people.data?.[id];
  const groupName=(id:string)=>directory.find(x=>x.id===id)?.name||resource.data?.alerts.find(a=>a.chatId===id)?.name||"群名称待核实 · "+shorten(id);
  const name=(id:string,group?:string)=>{
    const members=group?users(group):Object.values(people.data??{}).flat();
    const title=members?.find(m=>m.id===id)?.name;
    return title ? title+((members??[]).some(x=>x.name===title&&x.id!==id)?" · "+shorten(id):"")
      : id===feishu?.superAdmin?"主机所有者":id==="local"?"本机工作台":"成员待核实 · "+shorten(id);
  };
  const cap=(id:string)=>catalog.find(x=>x.id===id)?.name??display(id);
  const active=groups.find(g=>g.chat===chat);
  const selected=catalog.find(c=>c.id===item);
  const uses=(g:Group,id:string)=>g.defaults.includes(id)||g.users.some(u=>u.effective.includes(id));
  function open(next:Tab,id=""){
    setSandbox(false);setReplay(false);setRehearsing(true);setTab(next); setItem(next==="catalog"?id:"");setChat(next==="groups"?id:"");search("");show("");fail("");
  }
  async function refresh(){await Promise.all([resource.reload(),chats.reload(),people.reload()]);}
  async function change(id:string,body:Record<string,unknown>,message:string,immediate=false){
    if(busy||!resource.data)return;
    if(await ask({title:immediate?"确认调整权限？":"发送授权预览？",detail:groupName(id)+"\n"+message+
      (immediate?"\n立即生效，已提交的业务操作不会被撤回。":"\n需所有者在飞书私聊中确认，五分钟内有效。"),danger:immediate,confirmLabel:immediate?"确认执行":"发送给所有者"})===null)return;
    lock(true);fail("");show("");
    try{
      await request("/v1/management/groups/"+encodeURIComponent(id)+(immediate?(body.action==="revokeRead"?"/revoke-read":"/restrict"):"/propose"),{
        method:"POST",headers:{"If-Match":resource.data.revision},body:JSON.stringify(body)});
      show(immediate?"已更新权限。":"已发送飞书私聊确认卡，确认后请刷新查看。");
      await refresh();
    }catch(e){fail(e instanceof Error?e.message:"未确认操作结果，请刷新核对");}finally{lock(false);}
  }
  async function operate(url:string,body:object,prompt:string,success:string){
    if(!resource.data||busy)return;
    if(prompt&&await ask({title:"确认变更？",detail:prompt,danger:true,confirmLabel:"确认执行"})===null)return;
    lock(true);fail("");show("");
    try{
      await request("/v1/management/"+url,{method:"POST",headers:{"If-Match":resource.data.revision},body:JSON.stringify(body)});
      show(success);await refresh();
    }catch(e){fail(e instanceof Error?e.message:"操作未确认，请刷新核对");}finally{lock(false);}
  }
  const logs=groups.flatMap(g=>g.audit.map(a=>({...a,chat:g.chat}))).sort((a,b)=>b.at-a.at);
  const temporary=groups.flatMap(g=>(g.temporary??[]).map(u=>({...u,chat:g.chat})));
  const groupRow=(g:Group)=><button key={g.chat} className="co-row co-group" onClick={()=>open("groups",g.chat)}>
    <span className="co-mark"><Users size={18}/></span><span className="min-w-0 flex-1"><strong>{groupName(g.chat)}</strong>
    <small>{display(g.environment)} · {users(g.chat)?users(g.chat)!.length+" 位成员":"成员数待核实"}</small>
    <small>群默认 · {g.defaults.map(cap).join("、")||"无"}</small>
    {(g.users.length>0 || !!g.temporary?.length) && <small>{[
      g.users.length ? g.users.length+" 人单独设置" : "",
      g.agents&&Object.keys(g.agents).length ? "其中 "+Object.keys(g.agents).length+" 人使用受限助手" : "",
      g.temporary?.length ? g.temporary.length+" 条使用授权" : "",
    ].filter(Boolean).join(" · ")}</small>}</span>
    <span className="resource-state" data-state={g.writes?"pending":"paused"}>{g.writes?"受控写入":"写入关闭"}</span><ChevronRight size={15}/></button>;
  const visibleGroups=groups.filter(g=>find([g.chat,groupName(g.chat),...(users(g.chat)??[]).map(u=>u.name),...Object.values(g.agents??{}).map(a=>a.name),...g.defaults.map(cap),...g.users.flatMap(u=>u.effective.map(cap))].join(" "),query));
  const visibleCaps=catalog.filter(c=>find([c.name,c.id,c.summary,display(c.status),...c.aliases??[]].join(" "),query));
  const visibleTemporary=temporary.filter(t=>find(groupName(t.chat)+name(t.id,t.chat),query));
  const searchHints={groups:"搜索群名、成员、助手或能力",catalog:"搜索能力名称或用途",temporary:"搜索群名或使用人",audit:"搜索群名、操作或成员"};
  return <section className="resource-page co-page min-h-0 flex-1 overflow-y-auto" aria-label="协作管理">{dialog}
    <header className="resource-heading"><h1 className="font-brand text-xl font-normal tracking-tight text-ink">协作管理</h1>
      <Button variant="outline" size="sm" disabled={busy||resource.loading} onClick={()=>{show("");void refresh()}}><RefreshCw size={14}/>刷新</Button></header>
    <div className="resource-content grid gap-5">
    <nav className="resource-tabs" aria-label="协作管理分类">{sections.map(([id,title,Icon])=><button key={id} aria-pressed={!sandbox&&tab===id} onClick={()=>open(id)}><Icon size={16}/>{title}</button>)}<button aria-pressed={sandbox} onClick={()=>{setSandbox(true);show("");fail("")}}><MessagesSquare size={16}/>群聊沙盒</button></nav>
    <TaskError message={resource.error||error||chats.error}/>{note&&<p role="status">{note}</p>}
    {!resource.data?<p>{resource.loading?"正在读取权限…":"权限暂时不可用，请刷新"}</p>:<>
    {sandbox?<div className="grid min-w-0 gap-4">
      <div className="resource-switcher" aria-label="沙盒模式">
        <button aria-pressed={rehearsing} onClick={()=>setRehearsing(true)}>路由与授权演练</button>
        <button aria-pressed={!rehearsing&&!replay} onClick={()=>{setRehearsing(false);setReplay(false)}}>离线模拟</button>
        <button aria-pressed={!rehearsing&&replay} onClick={()=>{setRehearsing(false);setReplay(true)}}>真实消息重放</button>
      </div>
      {rehearsing?<GroupRehearsal key={resource.data.revision} revision={resource.data.revision}
        appId={feishu?.connection?.appId} bot={feishu?.connection?.identity} groups={directory}/>:
        replay?<GroupReplay key={resource.data.revision} revision={resource.data.revision}
        groups={groups.filter(g=>g.grantVersion!==undefined).map(g=>({
          id:g.chat,name:groupName(g.chat),environment:g.environment,
          people:users(g.chat)?.filter(u=>u.id!==feishu?.superAdmin).map(u=>({id:u.id,name:name(u.id,g.chat)}))
        }))}/>:<GroupSandbox revision={resource.data.revision}/>}
    </div>:<>
    {!chat&&!item&&<div className="co-bar co-find"><input type="search" aria-label="搜索协作管理" className={taskInputClass} placeholder={searchHints[tab]} value={query} onChange={e=>search(e.target.value)}/>
    {tab==="groups"&&<Button disabled={!directory.length} onClick={()=>setChat("new")}>＋ 新增群组</Button>}</div>}
    {tab==="groups"&&!chat&&<>
      <div className="resource-panel">{visibleGroups.map(groupRow)}{!visibleGroups.length&&<p className="p-5">{query?"没有匹配的群组":"暂未授权任何群。先将机器人加入飞书群，再新增群组。"}</p>}</div>
      <div className="co-bar"><p>所有者 · {feishu?.superAdmin?name(feishu.superAdmin):"由主机指定"}</p>
        <button className="co-link" onClick={()=>navigate("channels",{channel:"feishu",section:"members"})}>管理成员准入 <ArrowUpRight size={14}/></button></div>
      <details className="resource-disclosure"><summary>群权限规则与旧版设置</summary>
        <div className="grid gap-3 p-4">
          <p>群默认权限包含未来加入的成员。可为指定成员追加能力，或用受限助手限定工具范围。受限助手不继承群默认权限。个人拒绝优先。开启群写入后，仍须按能力要求确认。</p>
          <button className="co-link" onClick={()=>navigate("channels",{channel:"feishu",section:"grants"})}>查看旧项目授权与问答模型 <ArrowUpRight size={14}/></button>
        </div>
      </details>
    </>}
    {chat&&<><button className="co-link" onClick={()=>open("groups")}><ArrowLeft size={15}/>全部群组</button>
      {chat==="new"?<TaskField label="选择已接入的飞书群"><TaskSelect label="选择群组" value="" onChange={setChat} options={[{value:"",label:"选择群组"},...directory.filter(x=>!groups.some(g=>g.chat===x.id)).map(x=>({value:x.id,label:x.name}))]}/></TaskField>:<>
        <div className="co-bar"><div><h2>{groupName(chat)}</h2><Identifier value={chat}/></div>
        {active?.writes&&<Button variant="outline" disabled={busy} onClick={()=>void change(chat,{user:"*"},"暂停本群所有写入，保留可用的查询能力。",true)}>暂停本群写入</Button>}</div>
        <p>{active?display(active.environment)+" · 默认权限："+(active.defaults.map(cap).join("、")||"无"):"首次授权后，此群将加入管理。"} {active?.writes?"写入需按能力规则确认":"群写入已关闭"}</p>
        {users(chat)?<GroupEditor key={chat+":"+active?.grantVersion} group={active} chat={chat} members={users(chat)!} owner={feishu?.superAdmin} model={feishu?.collaborationModel} catalog={catalog} busy={busy} change={change} name={id=>name(id,chat)} inspect={id=>open("catalog",id)}/>:<p>{people.loading?"正在核对群成员…":"未能获取成员，请确认机器人仍在群内并刷新。无法核实时不允许授权。"}</p>}
        <button className="co-link" onClick={()=>{open("audit");search(groupName(chat))}}>查看本群操作记录 <ArrowUpRight size={14}/></button>
      </>}
    </>}
    {tab==="catalog"&&!item&&<div className="co-grid">{visibleCaps.map(c=>{
      const count=groups.filter(g=>uses(g,c.id)).length;
      const inactive=groups.some(g=>Object.values(g.bindings??{}).some(rows=>rows.some(row=>row.id===c.id && row.reason)));
      const scope=c.visibility==="owner_private"?"仅限所有者私聊":count?count+" 个群已生效"+(inactive?" · 部分授权未生效":""):
        inactive?"授权未生效，查看原因":c.status==="published"?"尚未授权":"暂无生效群组";
      return <button key={c.id} className="co-cap resource-panel" onClick={()=>open("catalog",c.id)}>
        <span className="co-bar"><strong>{c.name}</strong>
          <span className={c.status==="published"?"text-xs text-muted":"text-xs text-warning"}>{display(c.status)}</span></span>
        <small className="co-scope">{scope} <ChevronRight size={14}/></small>
        <p>{c.summary||"当前没有可用的审核说明"}</p>
        <small>{c.version} · {c.risk==="read_only"?"只读":"受控写入"}{c.confirmation && c.confirmation!=="none" && " · "+display(c.confirmation)}{c.groupConfirmation ? " · 发起人原群确认" : c.privatePreview && " · 私聊预览"}</small>
      </button>;
    })}{!visibleCaps.length&&<p>{query?"没有匹配的能力。":"尚未登记能力，可查看下方的接入步骤。"}</p>}</div>}
    {tab==="catalog"&&!item&&<details className="resource-disclosure"><summary>如何接入、更新和上架能力？</summary>
      <div className="grid gap-2 p-4"><p>Skill 描述工作方式，能力包限定可以执行的操作。接入和发布由主机维护者审核。上架后还需在群组授权中选择使用人。</p>
      <p>在主机终端将以下示例目录换成实际的本地能力包目录，检查版本差异和离线测试，通过后确认发布。更新版本后需重新授权。</p>
      <pre className="overflow-auto text-xs">{["codebridge cap validate ./example","codebridge cap test ./example","codebridge cap diff ./example","codebridge cap publish ./example"].join("\n")}</pre>
      <button className="co-link" onClick={()=>navigate("skills")}>查看 Skills <ArrowUpRight size={14}/></button></div>
    </details>}
    {item&&<><button className="co-link" onClick={()=>open("catalog")}><ArrowLeft size={14}/>全部能力</button>
      {selected&&<><article className="resource-panel resource-panel-body grid gap-3"><h2>{selected.name} · {selected.version}</h2><p>{selected.summary||"说明不可用"}</p>
      <p>{display(selected.status)} · {selected.risk==="read_only"?"只读":"受控写入"} · {selected.confirmation?display(selected.confirmation):"确认方式未知"} {selected.privatePreview?" · 私聊预览":""}</p>
      <p>支持环境 · {selected.environments?.map(display).join("、")||"未提供"}</p>
      {selected.expectedCount && <p>{selected.messageRequest
        ? "明确要求处理后直接出卡。" + (selected.groupConfirmation ? "发起人在原群确认。" : "发起人在私聊确认。") + "负责人审批只发私聊。"
        : "发起人须引用本次核查结果申请处理，复查通过后再私聊确认。"}预期影响 {selected.expectedCount} 条，数量不符需人工核实。</p>}
      {selected.requestAccess && <p>支持按群开启查询申请，默认关闭。已明确拒绝的成员不可申请。</p> }
      <details className="co-technical"><summary>查看技术详情</summary>
        <p>调用方式 · {selected.adapter?.toUpperCase()||"未知"} {selected.phases?.map(display).join(" → ")}</p>
        <p>输入字段 · {selected.parameters?.join("、")||"无"}</p>
        <Identifier value={item}/>
      </details>
      {selected.status==="published"&&<div className="flex gap-2 flex-wrap">
        <Button disabled={busy} size="sm" variant="outline" onClick={()=>void operate("catalog/"+encodeURIComponent(item)+"/test",{epoch:selected.epoch},"","离线输入和输出规则校验通过，未调用业务接口。")}>离线校验</Button>
        <Button disabled={busy} size="sm" variant="outline" onClick={()=>void operate("catalog/"+encodeURIComponent(item)+"/disable",{epoch:selected.epoch},"全局停用 "+selected.name+"，相关授权和未确认提案会失效。再次上架需要主机重新审核。","能力已停用。")}>全局停用</Button>
      </div>}
      </article>
      <h2>已生效的群组</h2>{groups.filter(g=>uses(g,item)).map(groupRow)}{!groups.some(g=>uses(g,item))&&<p>尚未在群组生效。</p>}
      {groups.flatMap(g=>Object.entries(g.bindings??{}).flatMap(([actor, rows])=>rows
        .filter(row=>row.id===item && row.reason)
        .map(row=><button className="co-row" key={g.chat+":"+actor} onClick={()=>open("groups",g.chat)}>
          <span><strong>{groupName(g.chat)} · {actor?name(actor,g.chat):"群默认"}</strong>
            <small>授权时 {row.version} · 第 {row.epoch} 次发布 → 当前 {selected.version} · 第 {selected.epoch} 次发布</small>
            <small>{row.reason}</small></span><ChevronRight size={15}/></button>)))}
      <button className="co-link" onClick={()=>{open("audit");search(selected.name)}}>近期调用记录 <ChevronRight size={14}/></button></>}
    </>}
    {tab==="temporary"&&<><p>普通群聊与各话题分别授权，收回一条不影响其他位置。</p>
      {!visibleTemporary.length&&<p>{query?"没有匹配的临时授权。":"暂无有效临时授权。"}</p>}{visibleTemporary.map(t=><div key={t.grantId??t.chat+t.id} className="co-row"><button className="min-w-0 flex-1 text-left" onClick={()=>open("groups",t.chat)}><strong>{name(t.id,t.chat)}</strong> · {groupName(t.chat)}<small>{t.topicId ? "话题 "+t.topicId : "普通群聊"} · {name(t.grantedBy,t.chat)} 授予 · {t.expiresAt===null?"长期":new Date(t.expiresAt).toLocaleString()+" 到期"}</small></button>
      <Button size="sm" variant="outline" disabled={busy} onClick={()=>void operate("groups/"+t.chat+"/revoke-temporary",{user:t.id,grantId:t.grantId,scope:t.scope,topicId:t.topicId},"收回 "+name(t.id,t.chat)+" 在 "+groupName(t.chat)+" · "+(t.topicId?"话题 "+t.topicId:"普通群聊")+" 的 Agent 使用权。","临时授权已收回。")}>收回临时权限</Button></div>)}</>}
    {tab==="audit"&&<><p>每群最近 20 条提案和执行记录。点击记录查看对应群组。</p>
      {logs.filter(a=>find(groupName(a.chat)+name(a.actor,a.chat)+cap(a.action)+display(a.state),query)).map((a,i)=><button className="co-row" key={i} onClick={()=>open("groups",a.chat)}>
        <span className="flex-1"><strong>{cap(a.action)}</strong><small>{groupName(a.chat)} · {name(a.actor,a.chat)} {a.confirmedBy?" · 确认人 "+name(a.confirmedBy,a.chat):""}</small></span>
        <small>{new Date(a.at).toLocaleString()}</small><span>{display(a.state)}</span></button>)}
      {!logs.some(a=>find(groupName(a.chat)+name(a.actor,a.chat)+cap(a.action)+display(a.state),query))&&<p>没有匹配的操作记录。</p>}</>}
    </>}</>}
    </div></section>;
}

function GroupEditor({chat,group,members,owner,model,catalog,busy,change,name,inspect}:{
  chat:string;group?:Group;members:Person[];owner?:string;model?:string;catalog:NonNullable<ManagedChannel["catalog"]>;busy:boolean;
  change:(id:string,body:Record<string,unknown>,message:string,immediate?:boolean)=>Promise<void>;
  name:(id:string)=>string;inspect:(id:string)=>void;
}) {
  const [ids,setIds]=useState<string[]>([]),[all,setAll]=useState(false),[action,setAction]=useState("grant"),[cap,setCap]=useState(""),[env,setEnv]=useState(group?.environment??"");
  const [memberQuery,filterMembers]=useState("");
  const editor=useRef<HTMLElement>(null);
  const filtered=members.filter(member=>find([name(member.id),member.id,group?.agents?.[member.id]?.name].join(" "),memberQuery));
  const usable=catalog.filter(c=>c.visibility==="group"&&c.status==="published");
  const environments=[...new Set(usable.flatMap(c=>c.environments??[]))];
  const options=usable.filter(c=>c.environments?.includes(env));
  const actions=[{label:"增加能力",value:"grant"},...(group?[{label:"撤销指定能力",value:"deny"},...(!all?[{label:"恢复群默认权限",value:"inherit"}]:[])]:[])];
  const who=all?"全群默认（含后续成员）":ids.map(name).join("、");
  const selected=options.find(c=>c.id===cap);
  const editable=!group||group.grantVersion!==undefined;
  const hasAgent=ids.some(id=>group?.agents?.[id]);
  const agentMode=action==="agent";
  const blocked=hasAgent&&action!=="deny";
  const titleOf=(id:string)=>catalog.find(item=>item.id===id)?.name??id;
  const leases=Object.entries(group?.readLeases??{}).flatMap(([user,items])=>
    items.filter(ticket=>ticket.expiresAt>Date.now()).map(ticket=>({...ticket,user})));
  const delivery=group?.accessRequestDelivery??"auto";
  const rules=["requestableReads","ownerWriteRequests"] as const;
  const configure=(id?:string)=>{
    if(id)setIds([id]);
    setAll(false);setAction("agent");
    editor.current?.scrollIntoView?.({block:"start"});
  };
  return <>
    {editable&&group&&<section className="resource-panel resource-panel-body grid gap-3">
      <div className="co-bar"><h2>群协作规则</h2><span>写入{group.writes?"已开启":"已暂停"}</span></div>
      <div>群默认 · {group.defaults.map(titleOf).join("、")||"未授权"}</div>
      {rules.map(rule=>{
        const read=rule==="requestableReads", label=read?"可申请查询":"只读提写";
        const enabled=group[rule]??[];
        const available=options.filter(item=>item.phases?.includes("inspect")&&(read?item.requestAccess:
          item.risk==="production_write"&&item.messageRequest&&item.confirmations?.includes("owner")));
        const items=[...new Set([...enabled,...available.map(item=>item.id)])];
        return <details key={rule}>
          <summary className="cursor-pointer py-2">{label} · {enabled.map(titleOf).join("、")||"未开启"}</summary>
          <small>{read?"仅获批后查询，自动回到原话题。":"长期只读成员可提交单笔修改，须负责人私聊审批。限时查询不适用。"}</small>
          {!items.length&&<p>当前环境没有支持此规则的已上架工具。</p>}
          {items.map(id=>{
            const on=enabled.includes(id), verb=on?"关闭":"开启";
            return <div className="co-bar py-2" key={id}>
              <span>{titleOf(id)}{!available.some(c=>c.id===id)&&" · 不可用"}</span>
              <Button size="sm" variant="outline" disabled={busy} aria-label={verb+label+" "+titleOf(id)}
                onClick={()=>void change(chat,{action:rule,environment:env,users:[],scope:"all",capability:id,enabled:!on},
                  verb+label+" · "+titleOf(id)+(read&&on?"，同步收回此工具的限时查询。":"，不会授予直接写入权限。"))}>{verb}</Button>
            </div>;
          })}
        </details>;
      })}
      <div className="co-bar"><span>权限申请卡</span>
        <div className="resource-switcher">{(["auto","dm"] as const).map(value=>
          <button key={value} aria-pressed={delivery===value} disabled={busy||delivery===value}
            onClick={()=>void change(chat,{action:"delivery",scope:"all",users:[],environment:env,accessRequestDelivery:value},
              value==="auto"?"负责人在群内时原群审批，不在群时转私聊。":"权限申请始终私聊负责人。")}>
            {value==="auto"?"自动":"仅私聊"}</button>)}</div></div>
      <small>{delivery==="auto"?"负责人在群内时原群审批，不在群时转私聊。":"权限申请始终私聊负责人。"}</small>
      <details open={leases.length>0}><summary className="cursor-pointer py-2">限时只读 · {leases.length}</summary>
        {!leases.length&&<small>暂无有效限时查询。</small>}
        {leases.map(l=><div className="co-bar py-2" key={l.user+":"+l.capabilityId}>
          <div>{name(l.user)} · {titleOf(l.capabilityId)}
            <small>{l.grantedBy==="legacy"?"历史授权":name(l.grantedBy)+" 批准"} · {new Date(l.expiresAt).toLocaleString()} 到期</small></div>
          <Button size="sm" variant="outline" disabled={busy} onClick={()=>void change(chat,
            {action:"revokeRead",user:l.user,capability:l.capabilityId,grantedAt:l.grantedAt},
            "收回 "+name(l.user)+" 的限时查询 · "+titleOf(l.capabilityId)+"，保留其他权限。",true)}>收回限时查询</Button>
        </div>)}
      </details>
    </section>}
    <div className="co-bar"><h2>成员权限 · {members.length} 人</h2>
      <div className="flex flex-wrap gap-2">
        {editable&&!all&&<Button variant="outline" disabled={busy||!ids.length} onClick={()=>configure()}>配置受限助手{ids.length?" · "+ids.length+" 人":""}</Button>}
        {editable&&group&&!group.writes&&<Button variant="outline" disabled={busy} onClick={()=>void change(chat,{action:"enable",environment:env,users:[],scope:"all"},"恢复本群全部已授权的受控写入")}>申请开启写入</Button>}
      </div>
    </div>
    <input aria-label="查成员权限" className={taskInputClass} placeholder="按成员名、编号或助手名查看权限" value={memberQuery} onChange={e=>filterMembers(e.target.value)}/>
    {!filtered.length&&<p>未找到匹配的群成员。</p>}
    <div className="resource-panel">{filtered.map(member=>{
      const id=member.id,personal=group?.users.find(user=>user.id===id),effective=personal?.effective??group?.defaults??[];
      const agent=group?.agents?.[id];
      const rules=group?.effectiveRules?.[personal?id:""];
      const temp=group?.temporary?.filter(t=>t.id===id);
      return <div className="co-row" key={id}>
        {editable&&!all&&id!==owner&&<input type="checkbox" aria-label={"选择 "+name(id)} checked={ids.includes(id)} disabled={busy||ids.length>=20&&!ids.includes(id)}
          onChange={e=>setIds(e.target.checked?[...ids,id]:ids.filter(x=>x!==id))}/>}
        <div className="min-w-0 flex-1"><strong>{name(id)}</strong>
          {id!==owner&&agent&&group?
            <AgentScope group={group} agent={agent} id={id} model={model} catalog={catalog} inspect={inspect}/>:
            <small>{id===owner?"主机所有者":group?.denied?.[id]?.includes("*")?"已拒绝继承":personal?"个人配置":"继承群默认"}</small>}
          {group?.denied?.[id]?.filter(key=>key!=="*").map(key=><small key={key}>已拒绝 · {catalog.find(c=>c.id===key)?.name??"历史能力"}</small>)}
          {temp?.map(t=><small key={t.grantId??id}>{t.topicId?"话题 "+t.topicId:"普通群聊"} · {t.expiresAt===null?"长期":new Date(t.expiresAt).toLocaleString()+" 到期"}</small>)}
          {group?.bindings&&!agent&&id!==owner&&<details className="text-xs text-muted"><summary>查看权限依据</summary>
            {["",id].flatMap(actor=>(group.bindings?.[actor]??[]).map(row=>{
              const deny=group.denied?.[id]??[];
              const reason=deny.includes("*")||deny.includes(row.id)?"个人拒绝优先":row.reason;
              return <p key={actor+":"+row.id}>{actor?"个人追加":"群默认"} · {catalog.find(c=>c.id===row.id)?.name??row.id}
                {" · "+row.version+" / 第 "+row.epoch+" 次发布"}{row.expiresAt && " · 截止 "+new Date(row.expiresAt).toLocaleString()}{reason?" · "+reason:""}</p>;
            }))}
            {!group.bindings[id]?.length&&!group.bindings[""]?.length&&<p>没有群默认或个人追加授权。</p>}
            <p>临时授权单独计算。</p>
          </details>}
          <Identifier value={id}/></div>
        {id!==owner&&!agent&&<div className="flex flex-wrap gap-2">{effective.map(key=><button key={key} className="co-link" onClick={()=>inspect(key)}>{catalog.find(c=>c.id===key)?.name??key}{rules?.[key]?" · "+(rules[key].readOnly?"只读":display(rules[key].confirm)):""}</button>)}{!effective.length&&<small>无业务权限</small>}</div>}
        {id!==owner&&agent&&editable&&<Button disabled={busy} variant="outline" size="sm" aria-label={"编辑 "+name(id)+" 的受限助手"} onClick={()=>configure(id)}>编辑助手</Button>}
        {id!==owner&&group&&<Button disabled={busy} variant="ghost" size="sm" onClick={()=>void change(chat,{user:id},(agent?"移除受限助手，":"")+"撤销 "+name(id)+" 在本群的全部业务权限和临时授权，并阻止继承群默认权限。",true)}>全部撤权</Button>}
      </div>;
    })}</div>
    {editable?<section ref={editor} className="resource-panel resource-panel-body grid gap-4">
      <h2>调整权限</h2>
      <div className="resource-switcher">
        <button aria-pressed={!all&&!agentMode} onClick={()=>{setAll(false);setAction("grant")}}>指定成员</button>
        <button aria-pressed={agentMode} onClick={()=>configure()}>受限助手</button>
        <button aria-pressed={all} onClick={()=>{setAll(true);setAction("grant");setIds([])}}>全群默认</button>
      </div>
      <p>{who||"请在上方勾选成员，可一次选择 20 位。"}</p>
      {agentMode&&!owner&&<p role="alert">无法核实所有者，请先在主机设置飞书所有者。</p>}
      {!agentMode&&<p className="text-xs">{all?"群默认权限也适用于以后加入的成员，已设置受限助手的成员除外。":""}个人拒绝优先。核对后，仍需所有者在飞书私聊中确认。</p>}
      <div className="grid gap-3 md:grid-cols-3">
        <TaskField label="环境"><TaskSelect label="环境" value={env} options={group?[{label:display(env),value:env}]:[{value:"",label:"选择环境"},...environments.map(value=>({value,label:display(value)}))]} disabled={!!group} onChange={x=>{setEnv(x);setCap("")}}/></TaskField>
        {!agentMode&&<TaskField label="操作"><TaskSelect label="操作" value={action} onChange={setAction} options={actions}/></TaskField>}
        {!agentMode&&action!=="inherit"&&<TaskField label="能力"><TaskSelect label="能力" value={cap} onChange={setCap} options={[{value:"",label:"选择已审核能力"},...options.map(c=>({value:c.id,label:c.name}))]}/></TaskField>}
      </div>
      {agentMode ? env&&ids.length>0&&<GroupAgentEditor key={env+":"+ids[0]} group={group} users={ids} name={name}
        model={model} catalog={options} busy={busy||!owner||ids.includes(owner)} propose={(agent,summary)=>void change(chat,
          {action:agent?"agent":"removeAgent",environment:env,scope:"members",users:ids,agent},display(env)+" · "+who+"\n"+summary)}/> : <>
      {blocked&&<p>所选成员已有受限助手。请在「受限助手」中编辑或移除，也可以在这里撤销指定能力。</p>}
      {selected&&action!=="inherit"&&<p>{selected.summary} · {display(selected.confirmation??"")} {selected.risk!=="read_only"&&!group?.writes?"· 需另行申请开启群写入":""}</p>}
      <Button className="justify-self-start" disabled={busy||blocked||!who||ids.length>20||!env||(!selected&&action!=="inherit")}
        onClick={()=>void change(chat,{action,environment:env,scope:all?"all":"members",users:ids,capability:action==="inherit"?undefined:cap},
          [display(env),who,actions.find(a=>a.value===action)?.label,action==="inherit"?"":selected?.name].join(" · "))}>核对变更</Button>
      </>}
    </section>:<p>此群沿用旧策略。扩权前需在主机迁移，暂停写入与撤权仍可用。</p>}
  </>;
}
