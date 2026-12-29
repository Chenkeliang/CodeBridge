import { useEffect, useState } from "react";
import type { GroupReplayHistory, GroupReplayPlan } from "@codebridge/core";
import {request} from "@/lib/api";
import {TaskSelect,TaskField,TaskError,taskInputClass} from "./task-ui";
import {useDecision} from "./decision-dialog";
import {Button} from "./ui/button";

type Group={id:string;name:string;environment:string;people?:{id:string;name:string}[]};
const labels:Record<string,string>={allow:"可查",deny:"无权",ask_owner:"可申请查询",ask_owner_dm:"负责人私聊确认",
  ask_requester_group:"发起人群内确认",ask_requester_dm:"发起人私聊确认",ask_designated_dm:"指定人确认",
  blocked:"工具已停止",no_op:"无需操作",ready:"核查完成",unknown:"状态未确认",escalate:"需要人工核对"};
type Result={status:string;summary:string};

export function GroupReplay({groups,revision}:{groups:Group[];revision:string}){
  const [chat,setChat]=useState(""),[user,setUser]=useState(""),[hours,setHours]=useState("24");
  const [paste,setPaste]=useState(false),[text,setText]=useState(""),[message,setMessage]=useState("");
  const [page,setPage]=useState<GroupReplayHistory>(),[plan,setPlan]=useState<GroupReplayPlan>();
  const [result,setResult]=useState<Result>(),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const [ask,dialog]=useDecision();
  const group=groups.find(g=>g.id===chat);
  const member=group?.people?.find(p=>p.id===user);
  const selected=page?.messages.find(m=>m.id===message);
  const ticket=plan?.ticket;
  useEffect(()=>()=>{
    if(ticket)void request("/v1/management/group-replay",{method:"POST",headers:{"If-Match":revision},
      body:JSON.stringify({chat,user,ticket,action:"discard"})}).catch(()=>{ /* server expires the ticket */ });
  },[chat,user,ticket,revision]);
  function clear(){
    setResult(undefined);setPlan(undefined);setError("");
  }
  function reset(){
    clear();setMessage("");setText("");setPage(undefined);
  }
  async function run(action:"history"|"plan"|"inspect"){
    if(busy||!member||!group)return;
    if(action==="plan"&&await ask({title:"交给实际协作模型分析？",detail:"将发送所选消息和获准只读工具的技能说明。连续五位及以上数字会替换，姓名等其他文字可能保留。可能产生模型费用。本步不查询业务数据。",
      confirmLabel:"分析消息"})===null)return;
    if(action==="inspect"&&(!plan?.ticket||await ask({title:"执行一次真实只读查询？",
      detail:[group.name+" · "+member.name+" · "+plan.environment,plan.selected?.name,JSON.stringify(plan.selected?.input,null,2),
        "请核对对象和方向。使用本机登录态，记录查询审计，不提交修改，不发飞书。"].join("\n"),confirmLabel:"确认只读查询"})===null))return;
    setBusy(true);setError("");
    try{
      const call=<T,>(body:object,headers:Record<string,string>={})=>request<T>("/v1/management/group-replay",{
        method:"POST",headers:{"If-Match":revision,...headers},body:JSON.stringify({action,chat,user,hours,...body})});
      if(action==="history"){
        clear();setMessage("");setPage(undefined);
        setPage(await call<GroupReplayHistory>({}));
      }else if(action==="plan"){
        clear();
        setPlan(await call<GroupReplayPlan>(paste?{text}:{messageId:selected?.id,text:selected?.text},{"x-sandbox-model":"confirmed"}));
      }else{
        setResult(await call<Result>({ticket:plan?.ticket},{"x-replay-read":"confirmed"}));
      }
    }catch(e){setError(e instanceof Error?e.message:"无法完成重放，请重新核对。")}
    finally{
      if(action==="inspect")setPlan(current=>current?{...current,ticket:undefined,response:"本次查询凭据已使用。"}:current);
      setBusy(false);
    }
  }
  return <section className="grid min-w-0 gap-4" aria-label="真实消息重放">{dialog}
    <div className="co-bar"><div><h2>真实消息重放</h2>
      <small>按当前群授权核查。不会发送消息、创建审批卡或执行修改。</small></div>
      <Button size="sm" variant="outline" disabled={busy} onClick={()=>{reset();setChat("");setUser("")}}>清空重放</Button>
    </div>
    {!groups.length?<p>当前没有可重放的已纳管群。</p>:<div className="grid gap-3 sm:grid-cols-2">
      <TaskField label="已纳管群"><TaskSelect label="已纳管群" value={chat} disabled={busy}
        options={[{label:"选择群",value:""},...groups.map(g=>({value:g.id,label:g.name+" · "+g.environment}))]}
        onChange={id=>{reset();setUser("");setChat(id)}}/></TaskField>
      <TaskField label="当前群成员"><TaskSelect label="当前群成员" value={user} disabled={busy||!group?.people?.length}
        options={[{label:chat&&!group?.people?.length?"成员不可用，请刷新":"选择成员",value:""},...(group?.people??[]).map(p=>({value:p.id,label:p.name}))]}
        onChange={id=>{reset();setUser(id)}}/></TaskField>
    </div>}
    {member&&<div className="resource-panel resource-panel-body grid min-w-0 gap-3">
      <div className="resource-switcher">
        <button disabled={busy} aria-pressed={!paste} onClick={()=>{reset();setPaste(false)}}>历史消息</button>
        <button disabled={busy} aria-pressed={paste} onClick={()=>{reset();setPaste(true)}}>粘贴原话</button>
      </div>
      {paste?<><textarea aria-label="粘贴原话" className={taskInputClass} rows={4} maxLength={2000} value={text} disabled={busy}
        placeholder="粘贴用于意图分析的文字，真实查询须核对原消息" onChange={e=>{clear();setText(e.target.value)}}/>
        <small>粘贴只分析。可在历史消息中匹配原文后继续真实查询。</small>
        <Button variant="outline" disabled={!text.trim()||busy} onClick={()=>{setPaste(false);setHours("72");clear()}}>去匹配原消息</Button></>:<>
        <div className="flex flex-wrap items-end gap-3">
          <TaskField label="时间范围"><TaskSelect label="时间范围" disabled={busy} value={hours}
            options={["1","6","24","72"].map(h=>({value:h,label:"最近 "+h+" 小时"}))}
            onChange={h=>{setHours(h);setPage(undefined);clear();setMessage("")}}/></TaskField>
          <Button disabled={busy} variant="outline" onClick={()=>void run("history")}>读取此人消息</Button>
        </div>
        <small>只可重放原生 @ 当前机器人的文字。读取后只显示所选成员的消息。</small>
        {text&&<input aria-label="匹配原话" className={taskInputClass} value={text} onChange={e=>{clear();setText(e.target.value);setMessage("")}}/>}
        {page?.truncated&&<p>消息较多，列表不完整，请缩短时间范围。</p>}
        {page&&<div className="grid max-h-64 gap-2 overflow-auto">
          {!page.messages.some(x=>x.text.replace(/\s/g,"").includes(text.replace(/\s/g,"")))&&<p>没有匹配消息，请核对时间或原话。</p>}
          {page.messages.filter(x=>x.text.replace(/\s/g,"").includes(text.replace(/\s/g,""))).map(x=>
            <button key={x.id} disabled={busy} aria-pressed={message===x.id} className="co-row min-w-0 text-left aria-pressed:ring-2 aria-pressed:ring-inset"
              onClick={()=>{clear();setMessage(x.id)}}><span className="min-w-0 whitespace-pre-wrap break-words">
              <small>{message===x.id?"已选 · ":""}{new Date(x.time).toLocaleString()}</small>{x.text}</span></button>)}
        </div>}
      </>}
      <Button disabled={busy||!(paste?text.trim():selected)} onClick={()=>void run("plan")}>分析原话与权限</Button>
    </div>}
    {busy&&<p role="status">正在核对，请稍候…</p>}<TaskError message={error}/>
    {plan&&<div className="sb-layout">
      <section className="resource-panel resource-panel-body grid min-w-0 gap-3">
        <h2>{plan.name} · {plan.source==="paste"?"粘贴分析":"原消息已核实"}</h2>
        <small>{plan.model} · 模型收到的正文</small>
        <div className="whitespace-pre-wrap break-words">{plan.question}</div>
        {plan.selected&&<><strong>{plan.selected.name} · {plan.selected.adapter.toUpperCase()} · {plan.selected.version}</strong>
          <pre className="whitespace-pre-wrap break-all text-sm">{JSON.stringify(plan.selected.input,null,2)}</pre></>}
        {!result&&<p>{plan.response}</p>}
        {plan.ticket&&<Button disabled={busy} onClick={()=>void run("inspect")}>核对参数并只读查询</Button>}
        {result&&<div role="status"><strong>{labels[result.status]} · 工具原始公开结论</strong>
          <p className="whitespace-pre-wrap">{result.summary}</p><small>仅本机展示 · 未回群 · 未修改</small></div>}
      </section>
      <section className="resource-panel resource-panel-body grid gap-3"><h2>当前权限 · {plan.environment}</h2>
        {plan.rights.map((r,i)=><div key={i}><strong>{r.name}</strong><small>{labels[r.read]} · {r.write==="deny"?"不可写":labels[r.write]}</small>
          {r.reason&&<small>{r.reason}</small>}</div>)}
        {!plan.rights.length&&<p>未授权任何群工具。</p>}
      </section>
    </div>}
  </section>;
}
