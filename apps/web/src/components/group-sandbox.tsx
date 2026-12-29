import { useEffect, useRef, useState } from "react";
import type { GroupSandboxView, SandboxInventory, SandboxReport } from "@codebridge/core";
import { request } from "@/lib/api";
import { Bot, RotateCcw, Send, ShieldCheck } from "./icons";
import { Button } from "./ui/button";
import { useDecision } from "./decision-dialog";
import { TaskError, TaskField, TaskSelect } from "./task-ui";
import "./group-sandbox.css";

const demo=["帮我查一下订阅状态","订阅已取消，请帮我处理一下"];
const names={group:"群内回复",private:"负责人私聊",actor:"客服小林",trace:"处理过程"};
const options=(pairs:string[][])=>pairs.map(([value,label])=>({value,label}));
const endpoint="/v1/management/group-sandbox";

export function GroupSandbox({revision}:{revision:string}){
  const [person,setPerson]=useState("lin");
  const sender=person==="lan"?"客服小岚":"客服小林";
  const [room,setRoom]=useState("team"),[permission,setPermission]=useState("self"),[fault,setFault]=useState("normal");
  const [model,setModel]=useState(false),[actor,setActor]=useState("sender"),[duration,setDuration]=useState("10h");
  const [inventory,setInventory]=useState<SandboxInventory>(),[source,select]=useState("");
  const [query,search]=useState(""),[cli,setCli]=useState(""),[agent,setAgent]=useState("");
  const [mode,setMode]=useState("read"),[speaker,setSpeaker]=useState("sender");
  const [report,setReport]=useState<SandboxReport>(),[checking,setChecking]=useState(false);
  const [view,setView]=useState<GroupSandboxView>(),[text,setText]=useState(demo[1]);
  const selected=inventory?.sources.find(item=>item.key===source);
  const manual=source==="manual", choose=manual||selected?.mode==="choose";
  const read=choose?mode==="read":selected?.mode==="read";
  const policy=selected?.policy;
  const ownerReview=!policy||policy.allowedConfirmations.includes("owner")&&policy.processingRequest?.start==="message";
  const confirmation=policy?.defaultConfirmation==="owner"?"负责人确认":policy?.defaultConfirmation==="designated_approver"?"指定人确认":"本人确认";
  const title=manual?cli:selected?.name;
  const examples=source?["帮我核查这条演练记录","请处理这条演练记录"]:demo;
  const invalid=manual&&(!agent||!/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/.test(cli));
  const target=manual?{cli,agent,mode}:{source,mode};
  async function loadSources(){
    setBusy(true);setError("");
    try{
      const list=await request<SandboxInventory>(endpoint+"/sources");
      setInventory(list);setAgent(list.agents[0]??"");setReport(undefined);
      if(source&&!manual&&!list.sources.some(x=>x.key===source))pick("");
    }catch{setError("未能读取工具清单，请刷新重试。")}
    finally{setBusy(false)}
  }
  function pick(key:string){
    select(key);setMode("read");setReport(undefined);setPermission("self");setFault("normal");
    setText(key?"帮我核查这条演练记录":demo[1]);search("");setError("");
  }
  async function checks(){
    setChecking(true);setReport(undefined);setError("");
    try{
      setReport(await request<SandboxReport>(endpoint,{method:"POST",headers:{"If-Match":revision},
        body:JSON.stringify({...target,action:"checks"})}));
    }catch(e){setError(e instanceof Error?e.message:"自动验收未完成")}
    finally{setChecking(false)}
  }
  function download(){
    const link=document.createElement("a");
    link.href=URL.createObjectURL(new Blob([JSON.stringify({scope:"仅本地模拟，不代表实际调用",...report},null,2)],{type:"application/json"}));
    link.download="sandbox-report.json";link.click();setTimeout(()=>URL.revokeObjectURL(link.href),1000);
  }
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const [ask,dialog]=useDecision();
  const last=useRef<{session:string;turn:number;revision:string}|undefined>(undefined);
  useEffect(()=>()=>{const current=last.current;
    if(current)void request(endpoint,{method:"POST",headers:{"If-Match":current.revision},
      body:JSON.stringify({action:"reset",session:current.session,turn:current.turn})}).catch(()=>{ /* expires on the server */ });
  },[]);
  const scroll=useRef<HTMLDivElement>(null);
  const card=view?.card, locked=!!view||busy||checking;
  useEffect(()=>{
    if(scroll.current)scroll.current.scrollTop=scroll.current.scrollHeight;
  },[view,busy]);

  async function run(action:string){
    if(busy)return;
    if(action==="send"&&model&&await ask({title:"使用已配置的协作模型？",
      detail:"本轮文字、工具名称、模拟字段和演练上下文会发给模型服务，可能产生费用。请只使用虚构内容。工具仍为本地模拟。",
      confirmLabel:"发送给模型"})===null)return;
    setBusy(true);setError("");
    try{
      const result=await request<GroupSandboxView>(endpoint,{method:"POST",headers:{"If-Match":revision,...(action==="send"&&model?{"x-sandbox-model":"confirmed"}:{})},
        body:JSON.stringify({...target,speaker,session:view?.session,turn:view?.turn,person,room,permission,fault,actor,duration,action,
          model:action==="send"&&model,text:action==="send"?text.trim():undefined})});
      if(action!=="reset"){
        last.current={session:result.session,turn:result.turn,revision};
        setView(result);
        if(result.card&&!card){setActor(result.card.reviewer);setDuration("10h")}
        if(action==="send")setText("");
      }
    }catch(e){
      if(action!=="reset")setError(e instanceof Error?e.message:"演练未完成，请重试。");
    }finally{
      if(action==="reset"){last.current=undefined;setView(undefined);setSpeaker("sender");setModel(false);setText(examples[read?0:1]);setError("")}
      setBusy(false);
    }
  }

  return <section className="sandbox grid min-w-0 gap-4" aria-label="群聊沙盒">{dialog}
    <div className="co-bar">
      <div><h2>群聊沙盒</h2><small>虚构成员与测试数据 · 不发飞书，不运行真实工具</small></div>
      <Button variant="outline" size="sm" disabled={busy||!view&&!error} onClick={()=>void run("reset")}><RotateCcw size={15}/>重置演练</Button>
    </div>
    <section className="resource-panel resource-panel-body grid gap-3">
      <div className="co-bar">
        <div><strong>{title|| (manual?"按名称验证 CLI":"订阅状态同步")}</strong>
          <small>{view?.template?.detail??selected?.detail??(manual?"只验证命令是否可见，不读取登录态":"内置演练")} · {read?"只读":"模拟写入"}</small></div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={locked} onClick={()=>void loadSources()}>{inventory?"刷新清单":"选择本机工具"}</Button>
          <Button variant="secondary" size="sm" disabled={busy||checking||invalid||!!view} onClick={()=>void checks()}>
            {checking?"正在逐项验证…":"一键验收 "+((read?5:14)-(policy&&!policy.requestAccess?2:0))+" 项"}</Button>
        </div>
      </div>
      {inventory&&!view&&<>
        <div className="grid gap-3 sm:grid-cols-2">
          <TaskField label="查找本机工具"><input type="search" value={query} className="sb-source" disabled={locked}
            placeholder="搜索名称、类型或服务" onChange={e=>search(e.target.value)}/></TaskField>
          <TaskField label="演练对象"><TaskSelect label="演练对象" value={source} onChange={pick} disabled={locked}
            options={[{value:"",label:"内置 · 订阅状态同步"},{value:"manual",label:"CLI · 输入命令名"},
              ...inventory.sources.filter(x=>x.key===source||[x.kind,x.name,x.detail].join(" ").toLowerCase().includes(query.trim().toLowerCase()))
                .map(x=>({value:x.key,label:x.kind+" · "+x.name+" · "+x.detail}))]}/></TaskField>
          {manual&&<>
            <TaskField label="Agent"><TaskSelect label="CLI 所在 Agent" value={agent} onChange={value=>{setAgent(value);setReport(undefined)}} disabled={locked}
              options={inventory.agents.map(value=>({value,label:value}))}/></TaskField>
            <TaskField label="命令名"><input className="sb-source" aria-label="命令名" value={cli} disabled={locked}
              placeholder="仅填命令名，不含路径或参数" maxLength={64} onChange={e=>{setCli(e.target.value);setReport(undefined)}}/></TaskField>
          </>}
          {choose&&<TaskField label="模拟类型"><TaskSelect label="模拟类型" value={mode} disabled={locked}
            onChange={value=>{setMode(value);setReport(undefined);setText(examples[value==="write"?1:0]);setPermission("self");setFault("normal")}}
            options={options([["read","只读查询"],["write","受控写入"]])}/></TaskField>}
        </div>
        {inventory.warnings.map(w=><small key={w}>{w}</small>)}
        <small>仅根据工具元数据生成演练。字段使用示例值，不加载技能原文，不验证真实业务结果。</small>
      </>}
      {policy&&<small>{policy.requestAccess?"允许申请查询":"未开放查询申请"}{!read&&" · "+confirmation+
        (selected?.previewDestination==="private"?" · 私聊预览":" · 群内预览")+(policy.processingRequest&&!policy.processingRequest.start?" · 需引用申请":"")}</small>}
      {selected&&Object.keys(selected.fields).length>0&&<details><summary>查看模拟参数</summary>
        <pre className="overflow-auto text-xs">{JSON.stringify(selected.fields,null,2)}</pre></details>}
      {report&&<details open className="sb-report">
        <summary>{report.subject} · {report.readiness==="missing"?"依赖缺失 · ":report.readiness==="unknown"?"依赖未核实 · ":""}模拟通过 {report.rows.filter(x=>x.passed).length} / {report.rows.length}</summary>
        <small>{report.detail} · 仅验证模拟流程，真实调用未验证</small>
        {report.rows.map(row=><div className="co-bar" key={row.name}>
          <span>{row.passed?"通过":"失败"} · {row.name}</span>
          <small>{row.actual.replaceAll("inspect","核查").replaceAll("preview","预览").replaceAll("execute","执行").replaceAll("verify","回查")} · 模拟写入 {row.submissions} 次{!row.passed&&" · 预期 "+row.expected}</small>
        </div>)}
        <Button variant="outline" size="sm" onClick={download}>导出验收报告</Button>
      </details>}
    </section>
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <TaskField label="模拟群"><TaskSelect label="模拟群" disabled={locked} value={room} onChange={setRoom}
        options={options([["team","客服群 · 负责人在群"],["remote","跨组群 · 负责人不在群"]])}/></TaskField>
      <TaskField label="发起人"><TaskSelect label="发起人" disabled={locked} value={person} onChange={setPerson}
        options={options([["lin","客服小林"],["lan","客服小岚"]])}/></TaskField>
      <TaskField label="客服权限"><TaskSelect label="客服权限" disabled={locked} value={permission} onChange={setPermission}
        options={options([["self",read?"已获查询权":"有处理权 · "+confirmation],...(!read?[["review",ownerReview?"长期只读 · 可提请审批":"长期只读 · 不可提写"]]:[]),["request",policy&&!policy.requestAccess?"无权限 · 不可申请":"无权限 · 可申请查询"],["deny","已明确拒绝"]])}/></TaskField>
      <TaskField label="执行情景"><TaskSelect label="执行情景" disabled={locked||!!read} value={fault} onChange={setFault}
        options={options([["normal","正常处理"],["fail","模拟执行失败"],["lost","提交后丢失回执"]])}/></TaskField>
    </div>
    <TaskError message={error}/>
    <div className="sb-layout">
      <section className="resource-panel sb-chat">
        <div className="co-bar sb-head"><strong>{room==="team"?"客服演练群":"跨组演练群"}</strong>
          <small>{model?"协作模型":"本地模拟"} · {title||"订阅状态同步"}</small></div>
        <div className="sb-feed" ref={scroll} aria-live="polite">
          {!view&&<div className="sb-empty"><Bot size={36}/><strong>试试让客服发起一次{read?"核查":"处理"}</strong>
            <p>选择一条示例，或输入自己的演练消息。</p></div>}
          {view?.events.map((event,i)=>event.kind!=="trace"&&<div className="sb-line" key={i} data-kind={event.kind}>
            <small>{event.kind==="actor"?event.sender??sender:names[event.kind]}</small><div>{event.text}</div></div>)}
          {busy&&<small role="status">正在演练…</small>}
        </div>
        {card?<section className="sb-decision grid gap-3" data-kind={card.kind}>
          <strong><ShieldCheck size={17}/> {card.destination==="group"?"原群":card.reviewer==="owner"?"负责人私聊":"发起人私聊"} · {card.kind==="access"?"申请只读权限":"确认处理"}</strong>
          <div className="whitespace-pre-wrap break-words">{card.text}</div>
          <div className="flex flex-wrap gap-3">
            <TaskField label="模拟点击人"><TaskSelect label="模拟点击人" value={actor} onChange={setActor} disabled={busy}
              options={options([["sender",sender],["owner","负责人"],["other","旁观成员"]])}/></TaskField>
            {card.kind==="access"&&<TaskField label="只读期限"><TaskSelect label="只读期限" value={duration} onChange={setDuration} disabled={busy}
              options={options([["once","仅查本次"],["1h","1 小时"],["10h","10 小时"],["7d","7 天"],["permanent","永久只读"]])}/></TaskField>}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button disabled={busy} onClick={()=>void run("approve")}>{card.kind==="access"?"同意":card.reviewer==="owner"?"仅批准本次":"确认处理"}</Button>
            <Button variant="outline" disabled={busy} onClick={()=>void run("reject")}>{card.reviewer==="owner"?"拒绝":"取消"}</Button>
            <Button variant="ghost" disabled={busy} onClick={()=>void run("expire")}>模拟过期</Button>
          </div>
          <div className="flex flex-wrap gap-2">
            {Object.entries({edit:"编辑原文",leave:"发起人退群",revoke:"撤销权限"}).map(([key,label])=>
              <Button key={key} size="sm" variant="outline" disabled={busy} onClick={()=>void run(key)}>{label}后试批</Button>)}
          </div>
        </section>:view?.checkable?<div className="sb-head"><Button disabled={busy} onClick={()=>void run("check")}>仅回查，不重复提交</Button></div>:
        <form className="sb-compose grid gap-3" onSubmit={e=>{e.preventDefault();void run("send")}}>
          <div className="co-bar"><div className="resource-switcher">
            <button type="button" disabled={busy||checking} aria-pressed={speaker==="sender"} onClick={()=>setSpeaker("sender")}>{sender}</button>
            <button type="button" disabled={busy||checking} aria-pressed={speaker==="other"} onClick={()=>setSpeaker("other")}>旁观成员</button>
          </div><div className="flex flex-wrap gap-2">{examples.map((q,i)=><button type="button" key={q} disabled={busy} onClick={()=>setText(q)}>{i?"请求处理":"只查原因"}</button>)}</div></div>
          {view?.canRequest&&<Button type="button" disabled={busy} onClick={()=>void run("request")}>引用核查结果申请处理</Button>}
          <textarea rows={2} maxLength={400} aria-label="演练消息" disabled={busy} placeholder={"以"+(speaker==="sender"?sender:"旁观成员")+"的身份发消息…"} value={text} onChange={e=>setText(e.target.value)}/>
          <div className="co-bar">
            <label className="flex items-center gap-2"><input type="checkbox" checked={model} disabled={busy} onChange={e=>setModel(e.target.checked)}/>使用协作模型</label>
            <Button type="submit" disabled={busy||checking||invalid||!text.trim()}><Send size={15}/>模拟发送</Button>
          </div>
        </form>}
      </section>
      <section className="resource-panel resource-panel-body">
        <div className="co-bar"><h2>处理过程</h2><small>模拟写入 {view?.submissions??0} 次</small></div>
        {!view&&<p>发送后可查看核查、审批和回执。重置后可以更换群和权限。</p>}
        <ol className="sb-log" aria-live="polite">{view?.events.filter(e=>e.kind==="trace").map((e,i)=>
          <li key={i}><span>{String(i+1).padStart(2,"0")}</span>{e.text}</li>)}</ol>
        {card&&<p role="status">等待{card.reviewer==="owner"?"负责人":sender}确认。可切换点击人测试越权。</p>}
      </section>
    </div>
  </section>;
}
