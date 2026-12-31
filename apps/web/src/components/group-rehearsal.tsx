import { useEffect, useRef, useState } from "react";
import { request } from "@/lib/api";
import { Button } from "./ui/button";
import { TaskError, TaskField, taskInputClass } from "./task-ui";

type Row = {id:string; time:number; user:string; userId:string; text:string; threadId:string|null;
  quoted:boolean; updated:boolean; attachments:{type:string;name?:string;size?:number}[]};
type View = {route:string; reason:string; messageId:string; threadId:string|null; destination?:string;
  cardId?:string; requestId?:string; card?:{fields:[string,string][];sections:[string,string][];deadline:number}};
type Grant = {grantId:string; user:string; topicId:string; expiresAt:number|null};
type Result = {revision:string; expires:number; nowMs:number; grants:Grant[]; messages?:Row[]; truncated?:boolean;
  view?:View; wouldResume?:boolean; parent?:{time:number;type:string}};
type Session = {sessionId:string; revision:string; expires:number};
const url="/v1/management/group-sandbox/sessions";
const date=(ms:number)=>new Date(ms).toLocaleString("zh-CN",{hour12:false});
const position=(id:string|null)=>id ? "话题 · "+id : "普通群聊";

export function GroupRehearsal({revision,appId,bot,groups}:{
  revision:string;appId?:string;bot?:string;groups:{id:string;name:string}[];
}) {
  const [chat,selectChat]=useState(""), [hours,setHours]=useState("1");
  const [member,selectMember]=useState(""), [filter,setFilter]=useState("");
  const [rows,setRows]=useState<Row[]>(), [truncated,setTruncated]=useState(false);
  const [result,setResult]=useState<Result>(), [error,setError]=useState(""), [busy,setBusy]=useState(false);
  const [scope,setScope]=useState("chat"), [duration,setDuration]=useState("10h");
  const [minutes,setMinutes]=useState("600"), [notice,setNotice]=useState("");
  const [mobileDetail,setMobileDetail]=useState(false);
  const [client]=useState(()=>crypto.randomUUID());
  const session=useRef<Session|undefined>(undefined);
  const alive=useRef(true);
  const view=result?.view;
  const selected=rows?.find(m=>m.id===view?.messageId);
  const visible=rows?.filter(m=>(!member||m.userId===member)&&(!filter||filter===(m.threadId?"topic":"chat")));
  const people=new Map(rows?.map(m=>[m.userId,m.user]));
  const headers=(rev:string)=>({"If-Match":rev,"Idempotency-Key":crypto.randomUUID(),"X-Rehearsal-Client":client});
  useEffect(()=>{
    alive.current=true;
    return ()=>{
      alive.current=false;
      const old=session.current;
      if(old) void request(url+"/"+old.sessionId,{method:"DELETE",headers:{"If-Match":old.revision,
        "Idempotency-Key":crypto.randomUUID(),"X-Rehearsal-Client":client},keepalive:true})
        .catch(()=>{ /* The server independently expires closed browser sessions. */ });
    };
  },[client]);
  function clear() {
    session.current=undefined;setExpires(undefined);
    setRows(undefined);setResult(undefined);setTruncated(false);setMobileDetail(false);
    setNotice("");selectMember("");setFilter("");
  }
  const [expires,setExpires]=useState<number>();
  useEffect(()=>{
    if (!expires) return;
    const timer=setTimeout(()=>{clear();setError("演练已过期，请重新读取。");},Math.max(0,expires-Date.now()));
    return ()=>clearTimeout(timer);
  },[expires]);
  async function run(step:"messages"|"inspect"|"actions"|"report"|"reset",body:Record<string,unknown>={}) {
    if(busy||!chat||!appId)return;
    setBusy(true);setError("");setNotice("");
    try {
      let current=session.current;
      if(!current && step==="messages"){
        current=await request<Session>(url,{method:"POST",headers:headers(revision),body:JSON.stringify({chatId:chat,appId,hours:Number(hours)})});
        if(!alive.current) {
          await request(url+"/"+current.sessionId,{method:"DELETE",headers:headers(current.revision)});
          return;
        }
        session.current=current;setExpires(current.expires);
      }
      if(!current) return;
      const endpoint=url+"/"+current.sessionId;
      if(step==="reset"){
        try {await request(endpoint,{method:"DELETE",headers:headers(current.revision)});}
        finally {clear();}
        return;
      }
      if(step==="report"){
        const report=await request(endpoint+"/report",{headers:headers(current.revision)});
        const link=document.createElement("a");
        link.href=URL.createObjectURL(new Blob([JSON.stringify(report,null,2)],{type:"application/json"}));
        link.download="rehearsal-report.json";link.click();setTimeout(()=>URL.revokeObjectURL(link.href),1000);
        return;
      }
      const data=await request<Result>(endpoint+"/"+step,{method:"POST",headers:headers(current.revision),body:JSON.stringify(body)});
      if(!alive.current||current!==session.current)return;
      Object.assign(current,{revision:data.revision,expires:data.expires});
      setExpires(data.expires);
      if(data.messages) {setRows(data.messages);setTruncated(!!data.truncated);selectMember("");setFilter("");}
      if(data.view) {setScope(data.view.threadId?"topic":"chat");setDuration("10h");setMobileDetail(true);}
      if(step==="actions") {
        setNotice(body.action==="approve" ? data.wouldResume?"模拟批准，原题预计恢复一次。未启动 Agent。":"模拟批准普通群聊，原话题不会执行。":
          body.action==="reject"?"已模拟拒绝，未授权。":body.action==="revoke"?"已撤销演练授权。":"演练时间已推进，请重新检查消息。");
      }
      setResult(data);
    } catch(e) {
      const status=e && typeof e==="object" && "status" in e ? Number(e.status) : undefined;
      if (step!=="report" || status===403 || status===410) {
        const old=session.current;
        clear();
        if (old && step!=="reset" && status!==410) {
          try {await request(url+"/"+old.sessionId,{method:"DELETE",headers:headers(old.revision)});}
          catch {setError("来源核验失败。本机预览已清除，服务端最迟在闲置 15 分钟后清理。");return;}
        }
      }
      setError(e instanceof Error?e.message:"操作失败，请重置演练。");
    } finally {setBusy(false);}
  }
  const act=(action:string,extra:Record<string,unknown>={})=>run("actions",{action,...extra});
  const read=()=>run("messages",{hours:Number(hours)});
  return <section aria-label="路由与授权演练" className="grid min-w-0 gap-4">
    <div className="co-bar"><h2>{bot||"飞书"} · 路由与授权演练</h2><small>本地预览 · 不发消息，不调用模型，不改正式授权</small></div>
    <div className="grid min-w-0 gap-3 sm:grid-cols-[minmax(0,1fr)_9rem_auto] sm:items-end">
      <TaskField label="来源群"><select className={taskInputClass} value={chat} disabled={busy||!!expires}
        onChange={e=>selectChat(e.target.value)}><option value="">选择机器人可读的群</option>
        {groups.map(g=><option key={g.id} value={g.id}>{g.name} · {g.id.slice(-6)}</option>)}</select></TaskField>
      <TaskField label="时间窗口"><select className={taskInputClass} value={hours} disabled={busy||!!expires}
        onChange={e=>setHours(e.target.value)}>{["1","6","24","72"].map(h=><option key={h} value={h}>最近 {h} 小时</option>)}</select></TaskField>
      <Button disabled={!chat||busy||!appId} onClick={()=>void read()}>{busy?"处理中…":expires?"重新读取":"读取消息"}</Button>
    </div>
    {!expires&&<p>{appId?"首次读取需验证本机身份。仅读取所选范围，附件只看元数据。":"飞书机器人尚未配置或未连接。"}</p>}
    <TaskError message={error||null}/>
    {notice&&<p role="status">{notice}</p>}
    {expires&&<div className="co-bar">
      <small>{result?"演练时间 "+date(result.nowMs):"本轮已创建"} · 闲置 15 分钟清除</small>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={()=>void run("report")} disabled={busy}>导出脱敏报告</Button>
        <Button size="sm" variant="outline" onClick={()=>void run("reset")} disabled={busy}>重置演练</Button>
      </div>
    </div>}
    {rows&&<>
      <div className="flex flex-wrap gap-2">
        <select aria-label="筛选成员" className={taskInputClass+" max-w-56"} value={member} onChange={e=>{selectMember(e.target.value);setMobileDetail(false);}}>
          <option value="">全部发言人</option>{[...people].map(([id,name])=><option value={id} key={id}>{name} · {id.slice(-6)}</option>)}</select>
        <select aria-label="筛选位置" className={taskInputClass+" max-w-44"} value={filter} onChange={e=>{setFilter(e.target.value);setMobileDetail(false);}}>
          <option value="">全部位置</option><option value="chat">普通群聊</option><option value="topic">话题</option></select>
      </div>
      {truncated&&<p role="alert">达到读取上限，列表不完整。请重置后缩短时间窗口。</p>}
      <div className="flex gap-3 md:hidden"><button aria-pressed={!mobileDetail} onClick={()=>setMobileDetail(false)}>对话</button>
        <button aria-pressed={mobileDetail} onClick={()=>setMobileDetail(true)}>处理详情</button></div>
      <div className="grid min-w-0 items-start gap-4 md:grid-cols-2">
        <div className={"resource-panel max-h-[55vh] min-w-0 overflow-y-auto "+(mobileDetail?"hidden md:block":"")}>
          {!visible?.length&&<p className="p-5">{rows.length?"没有符合筛选条件的消息。":"所选窗口未返回可见的真人消息。"}</p>}
          {visible?.map(m=><button className="co-row" key={m.id} disabled={busy} aria-pressed={selected?.id===m.id}
            onClick={()=>void run("inspect",{messageId:m.id})}><div className="min-w-0 flex-1">
              <strong>{m.user}</strong><small>{date(m.time)} · {position(m.threadId)}{m.quoted?" · 引用":""}</small>
              <div className="line-clamp-3 whitespace-pre-wrap">{m.text}</div>
              {m.attachments.map((attachment,i)=><small key={i}>{attachment.type} · {attachment.name||"附件"} {attachment.size??""}</small>)}
              {m.updated&&<small>已编辑 · 需重新核实</small>}
            </div><span className="co-link">检查路由</span></button>)}
        </div>
        <div className={"resource-panel grid min-w-0 gap-3 p-4 "+(!mobileDetail?"hidden md:grid":"")} aria-live="polite">
          {!view?<p>选一条消息，查看路由、授权范围和预计回复位置。</p>:<>
            <strong>{view.reason}</strong>
            <small>{selected?.user} · {position(view.threadId)} · 原消息尾号 {view.messageId.slice(-6)}</small>
            {result?.parent&&<small>引用已核实 · {result.parent.type} · {date(result.parent.time)}</small>}
            {view.route==="pending"&&<p>请回到本轮首次申请的原消息查看模拟卡片。</p>}
            {view.destination==="source"&&<p>预计回复原消息。未运行 Agent，正文未生成。</p>}
            {view.card&&<div className="grid min-w-0 gap-3 rounded-xl border border-line-strong p-4">
              <strong>机主私聊 · 使用申请预览</strong>
              {[...view.card.fields,...view.card.sections].map(([label,value])=><p key={label}><b>{label}</b> {value}</p>)}
              <small>卡片有效至 {date(view.card.deadline)}</small>
              <TaskField label="模拟范围"><select className={taskInputClass} value={scope} onChange={e=>setScope(e.target.value)}>
                {view.threadId&&<option value="topic">当前话题</option>}<option value="chat">普通群聊（不含话题）</option></select></TaskField>
              {view.threadId&&scope==="chat"&&<p>只开通普通群聊，原话题不会执行。</p>}
              <TaskField label="有效期"><select className={taskInputClass} value={duration} onChange={e=>setDuration(e.target.value)}>
                <option value="1h">1 小时</option><option value="10h">10 小时</option><option value="7d">7 天</option><option value="long">长期</option>
              </select></TaskField>
              <div className="flex flex-wrap gap-2"><Button disabled={busy} onClick={()=>void act("approve",{scope,duration,requestId:view.requestId,cardId:view.cardId})}>模拟批准</Button>
                <Button variant="outline" disabled={busy} onClick={()=>void act("reject",{requestId:view.requestId,cardId:view.cardId})}>模拟拒绝</Button></div>
            </div>}
          </>}
        </div>
      </div>
      <div className="co-bar"><h2>本轮授权副本</h2>
        <div className="flex items-center gap-2"><select className={taskInputClass} aria-label="快进时长" value={minutes} onChange={e=>setMinutes(e.target.value)}>
          {[["1","1 分钟"],["60","1 小时"],["600","10 小时"],["1440","24 小时"],["10080","7 天"]].map(([v,t])=><option key={v} value={v}>{t}</option>)}</select>
        <Button disabled={busy} variant="outline" onClick={()=>void act("advance",{milliseconds:Number(minutes)*60000})}>快进</Button></div></div>
      {!result?.grants.length&&<p>本轮暂无授权。</p>}
      {result?.grants.map(g=><div key={g.grantId} className="co-bar"><p>{g.user} · {position(g.topicId)} · {g.expiresAt===null?"长期":
        g.expiresAt<=result.nowMs?"已到期":date(g.expiresAt)+" 到期"}</p>
        <Button size="sm" variant="outline" disabled={busy||g.expiresAt!==null&&g.expiresAt<=result.nowMs} onClick={()=>void act("revoke",{grantId:g.grantId})}>模拟撤销</Button></div>)}
    </>}
  </section>;
}
