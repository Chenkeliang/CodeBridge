import type { PersonalAssistantSettings, PersonalItem, PersonalLocalResult, PersonalReview, PersonalSnapshot, PersonalOffer } from "@codebridge/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, request } from "@/lib/api";
import { ArrowLeft, ArrowUpRight, AtSign, Bell, Check, ChevronRight, Clock3, FileText, History, Laptop, ListChecks,
  LoaderCircle, MessageSquare, RefreshCw, Search, Send, Settings2, ShieldCheck, Sparkles, Users, X } from "./icons";
import { Mascot } from "./pixel-mark";
import { useDecision } from "./decision-dialog";
import { PersonalLoading, TaskField, TaskSelect } from "./task-ui";
import { Button } from "./ui/button";

const labels = {direct: "私聊", mention: "@我", related: "与我相关", document: "文档", task: "我的任务"};
const glyph = {direct:MessageSquare, mention:AtSign, related:Users, document:FileText, task:ListChecks};
const status = {open:"待查看", review:"有草稿", following:"本人跟进",waiting:"等对方",watching:"其他助手跟进",sending:"正发送", unknown:"核对回执", handled:"已处理", dismissed:"已忽略", sent:"已回复"};
const opLabel={pending:"等本人确认",executing:"正在提交",unknown:"操作结果待核实",verify_pending:"待回查",verified:"操作已核实",failed:"未提交",cancelled:"已取消"};
const itemLabel=(i:PersonalItem)=>i.operation && ["pending","executing","unknown","verify_pending"].includes(i.operation.state)?
  opLabel[i.operation.state]:i.monitoring&&i.status==="following"?"自动复查中":status[i.status];
const tabs = {now:"现在", review:"待审核", follow:"跟进", later:"稍后", done:"已处理"};
type Tab = keyof typeof tabs;
const base = "/v1/personal-assistant";
const post = <T,>(data: Record<string,unknown>) => request<T>(base+"/actions",{method:"POST",body:JSON.stringify(data)});
const when = (ms:number) => ms ? new Date(ms).toLocaleString("zh-CN",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",hour12:false}) : "时间未知";
function tabFor(item:PersonalItem,now:number):Tab {
  if (item.status==="handled" || item.status==="sent" || item.status==="dismissed") return "done";
  if(item.status==="waiting" || item.status==="following" || item.status==="watching")return item.nextCheck && item.nextCheck<=now?"now":"follow";
  if (item.remindAt && item.remindAt>now) return "later";
  return item.status==="review" ? "review" : "now";
}
const split = (s:string) => [...new Set(s.split(/[\n,，]/).map(t=>t.trim()).filter(Boolean))];
type Props = { onInbox:()=>void; onDirty:(dirty:boolean)=>void; onDue:(enabled:boolean,count:number)=>void };

export default function PersonalPage({onInbox,onDirty,onDue}: Props) {
  const [data,setData]=useState<PersonalSnapshot>();
  const [selected,select]=useState<string>();
  const [tab,setTab]=useState<Tab>("now");
  const [filter,setFilter]=useState("");
  const [search,setSearch]=useState("");
  const [editing,setEditing]=useState(false);
  const [showDigest,toggleDigest]=useState(false);
  const [busy,setBusy]=useState("");
  const [error,setError]=useState("");
  const [note,setNote]=useState("");
  const [clock,setClock]=useState(Date.now);
  const [dirty,mark]=useState(false);
  const [ask,decision]=useDecision();
  const lock=useRef(false);
  const mounted=useRef(true);
  const sequence=useRef(0);
  const panel=useRef<HTMLElement>(null);
  const reload=useCallback(async()=>{
    const n=++sequence.current;
    try {
      const next=await request<PersonalSnapshot>(base+"/inbox");
      if(n===sequence.current){setData(next);setError("");}
    } catch(e){if(n===sequence.current)setError(e instanceof Error?e.message:"无法读取工作助手");}
  },[]);
  useEffect(()=>{
    mounted.current=true;
    let active=true;
    queueMicrotask(()=>{if(active&&!lock.current)void reload();});
    return ()=>{active=false;mounted.current=false;};
  },[reload]);
  useEffect(()=>{
    const timer=window.setInterval(()=>{
      if(document.hidden)return;
      setClock(Date.now());
      if(!lock.current && !dirty && !selected && !editing && data?.settings.enabled) void reload();
    },30_000);
    return ()=>window.clearInterval(timer);
  },[dirty,editing,selected,data?.settings.enabled,reload]);
  useEffect(()=>{
    if(data) onDue(data.settings.enabled,data.items.filter(i=>["now","review"].includes(tabFor(i,clock))).length);
  },[onDue,data,clock]);
  const change=useCallback((v:boolean)=>{if(mounted.current){mark(v);onDirty(v);}},[onDirty]);
  const items=data?.items ?? [];
  const current=items.find(i=>i.id===selected);
  const counts={now:0,review:0,follow:0,later:0,done:0};
  for(const item of items)counts[tabFor(item,clock)]++;
  const visible=items.filter(i=>tabFor(i,clock)===tab && (!filter || i.kind===filter) &&
    [i.title,i.from,i.text].some(s=>s.toLowerCase().includes(search.trim().toLowerCase())))
    .sort((a,b)=>Number(b.status==="unknown")-Number(a.status==="unknown") ||
      Number(!!b.remindAt)-Number(!!a.remindAt) || (tab==="later" ? a.remindAt!-b.remindAt! : b.time-a.time));
  async function leaveDetail() {
    if(lock.current)return false;
    if(dirty && await ask({title:"放弃本次编辑？",detail:"未核实的文字只留在此页。离开后不会发送。",confirmLabel:"放弃编辑",cancelLabel:"继续编辑"})===null) return false;
    change(false);select(undefined);setEditing(false);setError("");setNote("");
    return true;
  }
  async function run(message:string, work:()=>Promise<void>) {
    if(lock.current)return;
    lock.current=true;
    sequence.current++;
    setError("");setNote("");setBusy(message);
    try{await work();}
    catch(e){setError(e instanceof Error?e.message:"请求未完成，请核对当前状态。");}
    finally{lock.current=false;setBusy("");setClock(Date.now());}
  }
  async function refresh() {
    if(!await leaveDetail()) return;
    await run("正在同步飞书",async()=>{
      const next=await post<PersonalSnapshot>({action:"refresh"});
      setData(next); setTab("now"); setFilter(""); setSearch("");
    });
  }
  function changed(item:PersonalItem) {
    setData(prev=>prev && {...prev,items:prev.items.map(i=>i.id===item.id?
      {...item,related:i.related,relatedIds:i.relatedIds,cardStatus:i.revision===item.revision?i.cardStatus:undefined}:i)});
    setTab(tabFor(item,Date.now()));
  }
  const approvals=data?.settings.work?.checks.filter(r=>r.botReply && !data.approvedPins?.includes(r.pin)) ?? [];
  async function requestAuthorization(){
    if(!data || !approvals.length || !await leaveDetail())return;
    if(await ask({title:"私聊确认自动答复范围？",detail:`将给本人发 ${approvals.length} 张范围确认卡。每张只绑定一个内部群和一项已审核查询。确认前不会自动答复。`,
      confirmLabel:"发送授权卡",cancelLabel:"取消"})===null)return;
    await run("核对群和能力",async()=>{
      setData(await post<PersonalSnapshot>({action:"authorize",revision:data.revision}));
      setNote("请在飞书私聊核对授权卡。已请求的卡片不会重复发送，变更设置后旧许可失效。");
    });
  }
  const problems = [error,data?.warning,...data?.lastSync?.issues??[]].filter(Boolean);
  if (!data && !error) return <PersonalLoading onInbox={onInbox}/>;
  return <section className="resource-page pa" aria-label="个人工作助手" data-detail={!!current}>
    <header className="resource-heading">
      <div><h1>个人工作助手</h1>
        <p>{data?.settings.enabled ? data.lastSync ? `${data.account || "本人"} · 上次同步 ${when(data.lastSync.at)}` :
          "已启用，首次同步后显示待办。" : "在本机集中处理飞书里的消息、文档和任务。"}</p>
      </div>
      <div className="pa-actions">
        <Button size="sm" onClick={onInbox} variant="ghost"><ArrowLeft size={15}/>待处理</Button>
        {data?.settings.enabled && !editing && <Button variant="ghost" size="sm" aria-expanded={showDigest}
          onClick={()=>toggleDigest(!showDigest)}><ListChecks size={15}/>工作简报</Button>}
        {data?.settings.enabled && !editing && <Button disabled={!!busy} size="sm" variant="outline" onClick={async()=>{ if(await leaveDetail())setEditing(true); }}><Settings2 size={15}/>助手设置</Button>}
        {data?.settings.enabled && !editing && <Button size="sm" variant="secondary" disabled={!!busy||data.syncing} onClick={()=>void refresh()}>
          <RefreshCw size={15} className={data.syncing || busy==="正在同步飞书" ? "animate-spin":""}/>同步飞书</Button>}
      </div>
    </header>
    <div className="resource-content pa-body">
      {!!problems.length && <div className="pa-problem" role="alert" data-urgent={!!error}><Mascot pose="hmm"/>
        <div>{problems.map((p,i)=><p key={i}>{p}</p>)}</div>
        <Button size="sm" disabled={!!busy} onClick={async()=>{if(await leaveDetail())await reload();}}>刷新状态</Button></div>}
      {(note || (busy && !current) || data?.syncing) && <p className="pa-note" role="status">{busy|| (data?.syncing?"同步中":note)}</p>}
      {!data ? null : editing ?
        <Preferences snapshot={data} busy={!!busy} change={change} onBack={()=>void leaveDetail()}
          save={settings=>run("正在核对账号",async()=>{
            const next=await post<PersonalSnapshot>({action:"configure",revision:data.revision,settings});
            setData(next);change(false);setEditing(false);setNote(settings.enabled?"已保存。本人账号发出的每条回复仍需确认。":"助手已关闭，不再同步。");
          })}/> :
        !data.settings.enabled ?
        <section className="pa-setup">
          <div className="pa-art"><Mascot pose="hello"/><span><AtSign/>群里提到我</span><span><FileText/>文档评论</span><span><ListChecks/>待办任务</span></div>
          <div><h2>今天，哪些事需要我？</h2>
            <p>把私聊、群内提及和指派给你的事项放在一起。你已回复的原话题会单独归类。</p>
            <p>启用后才读取消息。可让专用模型提前核查、拟稿。以你本人身份发送前，逐条确认。</p>
            <Button variant="secondary" onClick={()=>setEditing(true)}>设置个人助手 <ArrowUpRight size={16}/></Button></div>
        </section> :
        <>
          {showDigest && <section aria-label="当前工作简报" className="pa-digest">
            <Mascot pose={counts.now||counts.review?"work":"sleep"}/>
            <div><h3>还有哪些事等我？</h3>
              <p>待查看 {counts.now} · 待审核 {counts.review} · 等对方 {items.filter(i=>i.status==="waiting").length} · 本人跟进 {items.filter(i=>i.status==="following"&&!i.monitoring).length}</p>
              <small>自动复查 {items.filter(i=>i.monitoring).length} · 其他助手 {items.filter(i=>i.status==="watching").length} · 已回复 {items.filter(i=>i.status==="sent"||i.lastReply).length} · 待查证 {items.filter(i=>i.status==="unknown"||i.operation?.state==="unknown"||i.operation?.state==="verify_pending").length}
                {data.lastSync?.since ? " · 本次查自 "+when(data.lastSync.since):""}</small>
            </div>
          </section>}
          {approvals.length>0 && <div className="pa-permit">
            <span>{approvals.length} 项群答复尚未授权。只读核查与本人审核仍可用。</span>
            <Button disabled={!!busy} variant="outline" size="sm" onClick={()=>void requestAuthorization()}>去私聊确认范围</Button>
          </div>}
          <div className="pa-bar">
            <nav aria-label="工作事项筛选">{(Object.keys(tabs) as Tab[]).map(k=>
              <button aria-pressed={k===tab} key={k} disabled={!!busy} onClick={async()=>{if(await leaveDetail()){setTab(k);setFilter("");setSearch("");}}}>
                {tabs[k]}<b>{counts[k]}</b></button>)}</nav>
            <span>{data.lastSync ? `检查了 ${data.lastSync.messages} 条消息 · ${data.lastSync.documents} 份文档 · ${data.lastSync.tasks} 项任务` : "尚未同步"}
              {data.settings.intervalMinutes ? ` · 每 ${data.settings.intervalMinutes} 分钟` : " · 手动同步"}</span>
          </div>
          <div className="pa-grid">
            <section aria-label="飞书事项" className="pa-list">
              <div className="pa-filters">
                <label><Search size={15}/><input type="search" aria-label="搜索个人事项" placeholder="搜索事项" value={search} onChange={e=>setSearch(e.target.value)}/></label>
                <TaskSelect label="来源" value={filter} onChange={setFilter}
                  options={[{value:"",label:"全部来源"},...Object.entries(labels).map(([value,label])=>({value,label}))]}/>
              </div>
              <div className="pa-items">{!visible.length && <p className="pa-list-blank">{search||filter?"没有匹配项":"这一栏暂时没有事项"}</p>}
              {visible.map(i=>{
                const Icon=glyph[i.kind];
                return <button type="button" aria-current={selected===i.id?"true":undefined} disabled={!!busy}
                  key={i.id} className="pa-item" onClick={async()=>{
                    if(selected!==i.id && await leaveDetail()){
                      select(i.id);
                      requestAnimationFrame(()=>{
                        panel.current?.focus({preventScroll:true});
                        if((panel.current?.getBoundingClientRect().top ?? 0)<72) panel.current?.scrollIntoView?.({block:"start"});
                      });
                    }
                  }}>
                  <span className="pa-source" data-kind={i.kind}><Icon size={17}/></span>
                  <span><span className="pa-line"><strong>{i.title}</strong><time>{when(i.remindAt || i.time)}</time></span>
                    <span className="pa-snippet">{i.text}</span>
                    <span className="pa-row-tags">{labels[i.kind]}<i/> {i.possibleReply ? "可能已回复" : i.remindAt ? (i.remindAt>clock?"已设提醒":"提醒到期") : itemLabel(i)}
                      {i.nextCheck && <em>{i.nextCheck>clock ? when(i.nextCheck)+" 跟进":"跟进到期"}</em>}
                      {i.related && <span>关联 {i.related}</span>}
                      {i.due && <em>{when(i.due)} 截止</em>}</span></span>
                </button>;
              })}</div>
            </section>
            <section aria-label="事项详情" className="pa-detail" ref={panel} tabIndex={-1}>
              {!current ? <div className="resource-empty">
                <Mascot pose={busy||data.syncing?"work":visible.length?"wait":"sleep"}/>
                <h2>{busy|| (visible.length?"选一件事，核对上下文":data.lastSync?"这栏已看完":"从一次同步开始")}</h2>
                <p>{data.lastSync?"只有你确认后，回复才会从本人的飞书账号发出。":"同步只读取有权限查看的内容，按已确认的范围核查。"}</p>
              </div> : <Item key={current.id} item={current} clock={clock} model={data.settings.model} work={data.settings.work} busy={busy} run={run}
                related={items.filter(x=>current.relatedIds?.includes(x.id))}
                onRelated={async other=>{if(await leaveDetail()){setSearch("");setFilter("");setTab(tabFor(other,clock));select(other.id);}}}
                onCard={next=>{setData(next);change(false);select(undefined);setNote("已发到本人私聊，请核对目标和正文。");}}
                onOperation={next=>{
                  setData(next);change(false);
                  const updated=next.items.find(i=>i.id===current.id);
                  if(updated)setTab(tabFor(updated,Date.now()));
                }}
                onDirty={change} onUpdate={changed} onBack={()=>void leaveDetail()}
                decision={ask} onDecision={next=>{setData(next);change(false);select(undefined);setNote("已更新本机事项，未修改飞书原文。");}}/>}
            </section>
          </div>
        </>}
    </div>{decision}
  </section>;
}

function Item({item,clock,model,work,related,onRelated,onCard,onOperation,busy,run,onUpdate,onDirty,onDecision,onBack,decision}: {
  item:PersonalItem;clock:number;model:string;busy:string;
  work:PersonalAssistantSettings["work"];related:PersonalItem[];
  onRelated:(item:PersonalItem)=>void;onCard:(data:PersonalSnapshot)=>void;
  onOperation:(data:PersonalSnapshot)=>void;
  run:(s:string,f:()=>Promise<void>)=>Promise<void>;onUpdate:(item:PersonalItem)=>void;
  onDirty:(dirty:boolean)=>void;onDecision:(next:PersonalSnapshot)=>void;onBack:()=>void;
  decision:ReturnType<typeof useDecision>[0];
}) {
  const [view,setView]=useState<PersonalReview>();
  const [facts,setFacts]=useState("");
  const [text,setText]=useState(item.draft??"");
  const [local,setLocal]=useState<PersonalLocalResult[]>();
  const [expired,setExpired]=useState(false);
  const [snooze,toggle]=useState(false);
  const [acknowledged,acknowledge]=useState(false);
  const {id,revision}=item;
  const approval=view?.approval;
  const link=item.link && /^https:\/\/(?:[a-z0-9-]+\.)*(?:feishu\.cn|larksuite\.com)\//i.test(item.link) ? item.link:undefined;
  const op=item.operation;
  const checking=op && ["executing","unknown","verify_pending"].includes(op.state);
  const proposing=op?.state==="pending";
  const pending=!item.delegated && !proposing && !checking && (item.status==="review"||item.status==="open");
  const tracking=item.status==="waiting" || item.status==="following";
  const needsReceipt=item.status==="sending"||item.status==="unknown";
  async function operation(action:"operationCard"|"verifyOperation"|"refresh") {
    if(action==="operationCard" && await decision({title:"发到本人私聊核对？",
      detail:"卡片会显示操作目标、参数、影响和回退办法。只有你在飞书中明确确认才会提交，不会向提问人发消息。",
      confirmLabel:"发送预览",cancelLabel:"取消"})===null)return;
    await run(action==="operationCard"?"正在复核方案并发送到本人私聊":"正在核对本单状态",async()=>{
      const next=action==="refresh"?await request<PersonalSnapshot>(base+"/inbox"):
        await post<PersonalSnapshot>({action,id,revision});
      setView(undefined);setText(next.items.find(i=>i.id===id)?.draft??"");setFacts("");onOperation(next);
    });
  }
  const target=item.kind==="document"?`${item.title} · ${link??"文档"}`:item.kind==="direct"?`私聊 · ${item.from}`:`${item.title} · ${item.from} 的原消息`;
  useEffect(()=>{
    if(!approval)return;
    const timer=setTimeout(()=>setExpired(true),Math.max(0,approval.expiresAt-Date.now()));
    return ()=>clearTimeout(timer);
  },[approval]);

  function invalidate() {
    setView(prev=>prev && {...prev,approval:undefined});
    acknowledge(false);onDirty(true);
  }
  async function decide(action:string,minutes?:number) {
    if ((text!==item.draft && text || facts) && await decision({
      title:"结束本次编辑？",detail:"将丢弃填写的内容，不发送任何消息。",confirmLabel:"继续",cancelLabel:"保留编辑",
    })===null) return;
    await run("更新本机事项",async()=>onDecision(await post<PersonalSnapshot>({id,revision,action,minutes})));
  }
  async function review(mode:"inspect"|"draft"|"edit"|"investigate") {
    if(mode==="investigate" && await decision({title:"只读核查这条消息？",
      detail:"将根据原消息选择你开启的查询。只使用本条消息及核实过的直接引用中的参数。不会执行修复或发送回复。",
      confirmLabel:"开始核查"})===null)return;
    if (mode==="draft" && text && text!==item.draft && await decision({
      title:"重新拟稿？",detail:"当前手动编辑的文字会被新草稿替换。",confirmLabel:"重新拟稿",
    })===null) return;
    await run(mode==="inspect"?"正在核对原话题":mode==="investigate"?"核对权限并查证":mode==="draft"?"正在核实并拟稿":"正在逐项检查回复",async()=>{
      setView(undefined);setExpired(false);acknowledge(false);
      const next=await post<PersonalReview>({id,revision,action:mode==="inspect"||mode==="investigate"?mode:"draft",
        facts:mode==="inspect"?undefined:facts,text:mode==="edit"?text:undefined});
      onUpdate(next.item);setView(next);
      if(["handled","following","waiting","sent"].includes(next.item.status)) {
        setFacts("");setText("");onDirty(false);
      } else if(next.approval){
        setText(next.item.draft??"");onDirty(!!facts);
      } else if(item.draft && !next.item.draft && text===item.draft) {
        setText("");onDirty(!!facts);
      }
    });
  }
  async function sendCard(){
    if (!approval || expired || text!==item.draft)return;
    if(await decision({title:"发送审核卡到本人私聊？",detail:`只发给 ${approval.account}。卡片包含原消息、核实依据及回复草稿。工作台旧许可随即失效。`,
      confirmLabel:"发送审核卡",cancelLabel:"取消"})===null)return;
    await run("正在投递审核卡",async()=>{
      setView(undefined);
      onCard(await post<PersonalSnapshot>({action:"reviewCard",id,revision}));
    });
  }
  async function send() {
    if(!approval?.canSend || expired || text!==item.draft || !acknowledged)return;
    if(await decision({title:"确认用本人身份回复？",detail:
      `发送账号  ${approval.account}\n目标  ${target}\n原文  ${item.text}\n\n将发送以下内容\n${text}`,
      confirmLabel:"确认发送到飞书",cancelLabel:"返回修改"})===null)return;
    await run("正在复查原话题和回执",async()=>{
      setView(undefined);
      const result=await post<PersonalItem>({action:"send",id,revision,text,token:approval.token});
      onUpdate(result);onDirty(false);setFacts("");setText(result.draft??"");
    });
  }
  return <div className="pa-reading">
    <div className="pa-meta">
      <button className="pa-back" onClick={onBack} disabled={!!busy}><ArrowLeft size={16}/>返回</button>
      <span>{labels[item.kind]}</span><time>{when(item.time)}</time>
      {link && <a href={link} title={link} target="_blank" rel="noreferrer noopener">{item.delegated?"查看原话题":"打开原文"}<ArrowUpRight size={14}/></a>}
    </div>
    <h2>{item.title}</h2>
    <div className="pa-quote">
      <div className="pa-line"><strong>{item.from===item.title ? "来自私聊" : item.from}</strong><span>{item.possibleReply?"可能已回复":item.due ? when(item.due)+" 截止" : itemLabel(item)}</span></div>
      <p>{item.text}</p>
    </div>
    <div className="pa-actions">
      <Button size="sm" variant="outline" disabled={!!busy} onClick={()=>void review("inspect")}>
        <History size={15}/>{needsReceipt?"核对发送回执":"核对上下文"}</Button>
      {item.delegated ? item.status!=="handled"&&item.status!=="dismissed" &&
        <Button size="sm" variant="ghost" disabled={!!busy} onClick={()=>void decide("dismissed")}>收起本机提醒</Button> :
      checking||proposing ? null : tracking ? <>
        <Button size="sm" variant="secondary" disabled={!!busy} onClick={()=>void decide("reopen")}>继续处理</Button>
        <Button size="sm" variant="ghost" disabled={!!busy} onClick={()=>void decide("handled")}>确认结束</Button>
      </> : pending ? <>
        <Button size="sm" variant="ghost" disabled={!!busy} onClick={()=>void decide("handled")}><Check size={15}/>我已处理</Button>
        <Button size="sm" variant="ghost" disabled={!!busy} onClick={()=>void decide("following")}>我来跟进</Button>
        <Button size="sm" variant="ghost" disabled={!!busy} onClick={()=>void decide("waiting")}>等对方</Button>
        {item.possibleReply && <Button size="sm" variant="secondary" disabled={!!busy} onClick={()=>void decide("reopen")}>仍需回复</Button>}
        <Button size="sm" variant="ghost" disabled={!!busy} aria-expanded={snooze} onClick={()=>toggle(!snooze)}><Bell size={15}/>稍后提醒</Button>
        <Button size="sm" variant="ghost" disabled={!!busy} onClick={()=>void decide("dismissed")}>忽略</Button>
      </> : !needsReceipt && item.status!=="sent" ?
        <Button size="sm" variant="ghost" disabled={!!busy} onClick={()=>void decide("reopen")}>重新打开</Button> : null}
    </div>
    {op && <section className="pa-operation" data-step={op.state} aria-label="业务操作进度">
      <div className="pa-line"><strong>{op.name}</strong><span>{opLabel[op.state]}</span></div>
      <small>{op.environment} · 预计影响 {op.expectedCount} 项{proposing&&` · ${when(op.expires)} 前有效`}</small>
      <ol>{["核查","私聊授权","提交","回查"].map((label,n)=>{
        const stage=op.state==="pending"?1:op.state==="verified"?4:op.state==="verify_pending"?3:op.state==="cancelled"?0:2;
        return <li key={label} data-done={n<stage} aria-current={n===stage?"step":undefined}>{label}</li>;
      })}</ol>
      {proposing&&<p>{item.cardStatus==="sent"?"请在飞书私聊确认。操作和回复分开授权。":
        op.expires<=clock||item.cardStatus==="expired"?"预览已失效。转为本人跟进后，可重新查证。":
        item.cardStatus==="uncertain"?"未核实卡片送达，请查看本人私聊。":"核对完整预览后，只有你本人能在飞书确认执行。"}</p>}
      {checking&&<p>不会再次提交。只用原操作凭证核对结果。</p>}
      <div className="pa-actions">
        {proposing&&!item.cardStatus&&op.expires>clock&&<Button disabled={!!busy} size="sm" variant="secondary" onClick={()=>void operation("operationCard")}>发到本人私聊核对</Button>}
        {proposing&&<Button variant="outline" size="sm" disabled={!!busy} onClick={()=>void decide("following")}>我来跟进</Button>}
        {(op.state==="unknown"||op.state==="verify_pending")&&<Button disabled={!!busy} size="sm" variant="secondary" onClick={()=>void operation("verifyOperation")}>只读查证结果</Button>}
        {(proposing||checking)&&<Button disabled={!!busy} variant="ghost" size="sm" onClick={()=>void operation("refresh")}>刷新本单</Button>}
      </div>
    </section>}
    {item.lastReply&&<div className="pa-last"><small>{item.lastReply.as==="app"?"机器人":"本人"}上次回复 · {when(item.lastReply.at)}</small><p>{item.lastReply.text}</p></div>}
    {pending && snooze && <div className="pa-remind">
      <Clock3 size={15}/>{work?.reviewCards?"到时通知本人":"工作台内提醒"}
      {[30,120,1440].map((m,i)=><Button size="sm" key={m} disabled={!!busy} onClick={()=>void decide("remind",m)}>
        {["30 分钟后","2 小时后","明天此时"][i]}</Button>)}
    </div>}
    {item.kind==="task" && <p className="pa-explain">这里只更新你的工作清单，任务完成状态以飞书为准。</p>}
    {item.nextCheck && <p className="pa-explain">{item.monitoring?"下次只读复查":"下次提醒"} {when(item.nextCheck)}，期间不会代你回复。</p>}
    {related.length>0 && <details className="pa-thread"><summary>可能相关的事项 · {related.length}</summary>
      {related.map(r=><button key={r.id} disabled={!!busy} className="pa-related" onClick={()=>onRelated(r)}>{r.title} · {when(r.time)}<ChevronRight size={15}/></button>)}
      <small>仅供你查看，不跨会话引用内容或同步结案。</small></details>}
    {view && view.context.length>1 && <details className="pa-thread" open={!approval}>
      <summary>原话题 · {view.context.length} 条</summary>
      {view.context.map((c,i)=><div key={i} className="pa-message" data-mine={c.mine}>
        <strong>{c.from} <time>{when(c.time)}</time></strong><p>{c.text}</p>
      </div>)}
    </details>}
    <div className="pa-summary" role="status">
      <Mascot pose={busy||item.monitoring?"work":item.status==="sent"?"joy":needsReceipt||checking?"hmm":pending||proposing?"wait":"sleep"}/>
      <span>{busy || (expired ? "核对已过期，请重新核验这条回复。" :
        proposing||checking?item.reason:
        !approval && item.cardStatus==="sent" ? "已发本人私聊审核。工作台重新核验后旧卡失效。" :
        !approval && item.cardStatus==="expired" ? "私聊卡已失效，请重新核验。" :
        !approval && item.cardStatus==="uncertain" ? "审核卡送达未确认，请先检查本人私聊。" :
        item.delegated ? item.reason : view?.observation || item.reason)}</span>
    </div>
    {(item.cardStatus==="sent"||item.monitoring)&&!proposing&&!checking&&!approval&&<div className="pa-actions">
      <Button variant="ghost" size="sm" disabled={!!busy||!!facts||text!==(item.draft??"")} onClick={()=>void operation("refresh")}>
        <RefreshCw size={14}/>刷新本单</Button></div>}
    {item.findings?.map((f,i)=><div className="pa-quote" key={i}>
      <strong>{f.name} · {f.verified?"已核验":"需人工核实"}</strong><p>{f.text}</p><small>{when(f.at)}</small>
    </div>)}
    {item.deliveryAs==="app" && <p className="pa-explain">本次由群内机器人以应用身份答复。</p>}
    {item.botCandidate && !item.deliveryAs && <p className="pa-explain">已生成可供核对的应用答复样例。未以机器人身份发出。</p>}
    {pending && item.canReply && !item.possibleReply ? <div className="pa-compose">
      {!!work?.checks.length && item.kind!=="document" &&
        <Button disabled={!!busy||!model} variant="outline" onClick={()=>void review("investigate")}><ShieldCheck size={15}/>用已授权能力查证</Button>}
      <div className="pa-line"><h3>回复依据</h3>
        <Button variant="ghost" size="sm" disabled={!!busy} onClick={()=>local?setLocal(undefined):void run("正在读取本机结果",async()=>{
          setLocal((await post<{results:PersonalLocalResult[]}>({action:"local"})).results);
        })}><Laptop size={15}/>{local?"收起结果":"引用本机结果"}</Button>
      </div>
      {local && <div className="pa-local">
        <p>只列本机 Web 成功轮次的回复。选中的片段会填入下方，请核对后再交给助手。</p>
        {!local.length && <p>没有适合引用的近期结果。</p>}
        {local.map((r,i)=><button key={i} disabled={!!busy||facts.length+r.excerpt.length+1>1600} onClick={()=>{
          setFacts(prev=>[prev,r.excerpt].filter(Boolean).join("\n"));setLocal(undefined);invalidate();
        }}><strong>{r.title}</strong><time>{when(r.time)}</time><span>{r.excerpt}</span></button>)}
      </div>}
      <textarea aria-label="我已核实的事实" value={facts} rows={3} disabled={!!busy} maxLength={1600}
        placeholder="只填已核实的结果、进度或时间。缺少依据时留空。"
        onChange={e=>{setFacts(e.target.value);invalidate();}}/>
      <div className="pa-line">
        <small>{model || "请先在助手设置中指定模型"}</small>
        <Button disabled={!model||!!busy} onClick={()=>void review("draft")} variant="secondary">
          {busy?<LoaderCircle className="animate-spin" size={16}/>:<Sparkles size={16}/>}{text?"重新拟稿":"帮我拟回复"}
        </Button>
      </div>
      <p className="pa-explain">所选模型只接收本条上下文、你提供的依据和核验后的查询摘要，不能操作电脑。</p>
      {(item.draft || text || view) && <div className="pa-preview">
        <h3>回复草稿</h3>
        <textarea aria-label="回复草稿" rows={4} maxLength={240} disabled={!!busy} value={text}
          placeholder="也可以自己写一版，再核验内容。" onChange={e=>{setText(e.target.value);invalidate();}}/>
        {!!item.evidence?.length && !!approval && <div className="pa-evidence">
          <b><ShieldCheck size={15}/>请逐条核实引用</b>
          {item.evidence.map((q,i)=><p key={i}>{q}</p>)}
        </div>}
        {approval && !expired && <div className="pa-approval">
          <p>{approval.account} → {target}</p>
          <small>本次核对有效至 {when(approval.expiresAt)}</small>
          {approval.canSend ? <label><input type="checkbox" checked={acknowledged} disabled={!!busy}
            onChange={e=>acknowledge(e.target.checked)}/>我已核实内容、对象和上下文，仍需回复</label> : <p>仅拟稿或未核实本人发送权限。请核对后在原会话自行回复。</p>}
        </div>}
        <div className="pa-line"><small>{text.length} / 240</small>
          {approval && !expired ? <div className="pa-actions">
            {work?.reviewCards && <Button variant="outline" disabled={!!busy} onClick={()=>void sendCard()}>转私聊审核</Button>}
            {approval.canSend && <Button variant="secondary" disabled={!!busy || !acknowledged || text!==item.draft} onClick={()=>void send()}>
            <Send size={15}/>审核并发送</Button>}</div> :
            <Button disabled={!model||!!busy||!text.trim()} variant="secondary" onClick={()=>void review("edit")}>核验这条回复</Button>}
        </div>
      </div>}
    </div> : item.draft && <section className="pa-quote">
      <strong>{item.status==="sent"?"已发送内容":"待核对内容"}</strong><p>{item.draft}</p>
      {item.receipt && <details><summary>飞书回执</summary><code>{item.receipt}</code></details>}
    </section>}
  </div>;
}

function Preferences({snapshot,busy,change,onBack,save}:{
  snapshot:PersonalSnapshot; busy:boolean;change:(v:boolean)=>void;onBack:()=>void;
  save:(s:PersonalAssistantSettings)=>Promise<void>;
}) {
  const [form,set]=useState(snapshot.settings);
  const [aliases,setAliases]=useState(form.aliases.join("，"));
  const [docs,setDocs]=useState(form.watchDocuments.join("\n"));
  const [models,setModels]=useState<string[]>([]);
  const [offers,setOffers]=useState<PersonalOffer[]>();
  const [loadingRules,setLoadingRules]=useState(false);
  const [ruleIssue,setRuleIssue]=useState("");
  const work=form.work ?? {prepare:false,reviewCards:false,followMinutes:120,digestHour:null,quietStart:22,quietEnd:8,checks:[]};
  type Work=NonNullable<PersonalAssistantSettings["work"]>;
  const hours=Array.from({length:24},(_,h)=>({label:String(h).padStart(2,"0")+":00",value:String(h)}));
  function applyWork(patch:Partial<Work>){
    const next={...work,...patch};
    if(!next.prepare||!next.reviewCards)next.checks=next.checks.map(r=>({...r,botReply:false}));
    if(!next.reviewCards)next.checks=next.checks.map(r=>({...r,actionPin:undefined}));
    if(!next.prepare)next.checks=next.checks.map(r=>r.contacts?.length?{pin:r.pin,botReply:false}:r);
    update({work:next});
  }
  async function listChecks(){
    setLoadingRules(true);setRuleIssue("");
    try {setOffers((await post<{offers:PersonalOffer[]}>({action:"offers"})).offers);}
    catch{setRuleIssue("无法核验当前可用范围，请检查连接后刷新。");}
    finally{setLoadingRules(false);}
  }
  const [ask,dialog]=useDecision();
  useEffect(()=>{
    let alive=true;
    void api.providers().then(providers=>{
      if(alive)setModels(Object.entries(providers).flatMap(([p,v])=>(v.models??[]).map(m=>p+"/"+m.id)));
    }).catch(()=>{if(alive)setModels([]);});
    return ()=>{alive=false;};
  },[]);
  function update(partial:Partial<PersonalAssistantSettings>){set({...form,...partial});change(true);}
  async function commit(enabled:boolean) {
    const behavior=[
      form.checkReplies?"核对本人回复。开启提前核查后，也会分析同一私聊或群聊中的相关上下文，收起已经答完的事项。":"",
      work.prepare?"同步时用专用模型提前分析新事项，按已选范围查证、拟稿。":"",
      work.reviewCards?"将原文、依据和草稿发给本人私聊审核。":"",
      work.checks.length?`已选 ${work.checks.length} 项只读能力。未指定联系人的私聊查询只能手动发起。`:"",
      ...work.checks.filter(c=>c.contacts?.length||c.actionPin).map(c=>{
        const offer=offers?.find(o=>o.pin===c.pin);
        const names=c.contacts?.map(pin=>snapshot.contacts?.find(p=>p.pin===pin)?.name??"需重选");
        const operation=offer?.operations?.find(o=>o.pin===c.actionPin);
        return [offer?.name??"已选查询",names?.join("、")||offer?.group,c.actionPin?"仅预览 "+(operation?.name??"已选操作"):""].filter(Boolean).join(" · ");
      }),
      work.checks.some(c=>c.actionPin)?"提交操作和发送回复分别确认。没有你的操作卡确认就不会执行。":"",
      work.prepare&&work.checks.length?"有待办结果时按原条件只读复查，最多 24 小时。":"",
      work.checks.some(c=>c.botReply)?"群内机器人自动答复须另行在本人私聊按群和能力确认。":"",
      work.digestHour!==null?`每天 ${work.digestHour} 点给本人发工作简报。`:"",
    ].filter(Boolean).join("\n");
    if (enabled && await ask({
      title:"确认个人工作助手的范围？",
      detail:`读取最近 ${form.lookbackHours} 小时内可见的聊天${form.includeDocuments?"、相关文档评论":""}${form.includeTasks?"和本人任务":""}。${form.intervalMinutes?"每 "+form.intervalMinutes+" 分钟同步。":"手动同步。"}持续启用时遇到同步中断，最多补查近 7 天。\n\n${behavior}\n${form.model?"相关消息和依据会交给 "+form.model+"。":"不调用模型。"}本人身份回复逐条确认。保存后旧审核和群答复许可失效。`,
      confirmLabel:"确认设置",cancelLabel:"再看看",
    })===null)return;
    await save(enabled ? {...form,enabled,model:form.model.trim(),aliases:split(aliases),watchDocuments:split(docs)} :
      {...snapshot.settings,enabled,work:snapshot.settings.work?{...snapshot.settings.work,checks:[]}:undefined});
  }
  return <div className="pa-settings">
    <div className="pa-line"><h2>助手设置</h2><Button variant="ghost" size="sm" disabled={busy} onClick={onBack}><X size={16}/>关闭</Button></div>
    {!snapshot.ownerConfigured && <p className="pa-explain">主机尚未绑定飞书应用和唯一所有者。请先完成主机配置，再用本人账号授权飞书 CLI。</p>}
    <TaskField label="专用模型" hint="选择 Pi 模型，或输入 codex-low/模型名使用本机 Codex 无工具会话（low）。留空只整理事项。">
      <input list="pa-models" autoComplete="off" placeholder="provider/model" aria-label="助手专用模型" value={form.model}
        onChange={e=>update({model:e.target.value,checkReplies:!!e.target.value.trim()&&form.checkReplies})}/>
      <datalist id="pa-models">{models.map(m=><option value={m} key={m}/>)}</datalist>
    </TaskField>
    <div className="pa-pair">
      <TaskField label="聊天范围"><TaskSelect label="聊天范围" value={String(form.lookbackHours)}
        options={[...new Set([1,6,12,24,72,168,form.lookbackHours])].map(v=>({label:"最近 "+v+" 小时",value:String(v)}))}
        onChange={v=>update({lookbackHours:Number(v)})}/></TaskField>
      <TaskField label="同步频率"><TaskSelect label="同步频率" value={String(form.intervalMinutes)}
        options={[0,15,30,60].map(v=>({label:v?`每 ${v} 分钟`:"仅手动",value:String(v)}))}
        onChange={v=>update({intervalMinutes:Number(v) as PersonalAssistantSettings["intervalMinutes"]})}/></TaskField>
    </div>
    <TaskField label="群内称呼和关注词" hint="自动识别 @本人、私聊及回复。多个词用逗号分开，每个至少两个字。">
      <input aria-label="群内称呼和关注词" value={aliases} placeholder="例如，项目名、团队里的称呼" onChange={e=>{setAliases(e.target.value);change(true);}}/>
    </TaskField>
    <label><input type="checkbox" disabled={!form.model.trim()} checked={form.checkReplies} onChange={e=>update({checkReplies:e.target.checked})}/>同步时用专用模型判断我是否已经回复</label>
    {form.checkReplies && <p className="pa-explain">配合提前核查，结合原话题和后续消息判断是否已答完、仍在跟进或等对方补资料。存疑时留给你核实。</p>}
    <label><input type="checkbox" checked={form.includeTasks} onChange={e=>update({includeTasks:e.target.checked})}/>读取指派给我的未完成任务</label>
    <label><input type="checkbox" checked={form.includeDocuments} onChange={e=>update({includeDocuments:e.target.checked})}/>从飞书通知和关注文档中查找提及我的评论</label>
    {form.includeDocuments && <TaskField label="关注文档" hint="每行一个飞书文档链接，最多 12 个。仅检查可读取的文档，不能覆盖所有云文档。">
      <textarea aria-label="关注文档" rows={3} value={docs} onChange={e=>{setDocs(e.target.value);change(true);}} placeholder="https://…feishu.cn/docx/…"/>
    </TaskField>}
    <section className="pa-settings-group">
      <h3>查证与回复</h3>
      <label><input type="checkbox" checked={work.prepare} disabled={!form.model&&!work.prepare} onChange={e=>applyWork({prepare:e.target.checked})}/>同步后提前核查、拟稿，并分批复查已启用期间的待办</label>
      <label><input type="checkbox" checked={!!work.draftOnly} onChange={e=>applyWork({draftOnly:e.target.checked})}/>本人账号只拟稿，不代发</label>
      <label><input type="checkbox" checked={work.reviewCards} onChange={e=>applyWork({reviewCards:e.target.checked})}/>在飞书私聊给我发审核卡和跟进提醒</label>
      <p className="pa-explain">联系人不会得到你的工具权限。业务操作只发给本人逐单确认，发送回复另外审核。</p>
      <details className="pa-rules" onToggle={e=>{if(e.currentTarget.open&&!offers&&!loadingRules)void listChecks();}}>
        <summary>已审核的只读查询 · 已选 {work.checks.length}</summary>
        <p className="pa-explain">先选查询，再按需选私聊联系人和配套操作。群内沿用提问人已有权限。多人提及、引用和多编号仅供查证与拟稿。版本或群授权变化后需重新选择。</p>
        {ruleIssue && <p role="alert">{ruleIssue}</p>}
        {loadingRules ? <p>正在核对能力目录…</p> : offers?.length===0 && <p className="pa-explain">暂无适用能力。请先在协作管理中核对能力目录和群授权。</p>}
        {offers?.map(o=>{
          const rule=work.checks.find(r=>r.pin===o.pin);
          const rest=work.checks.filter(r=>r.pin!==o.pin);
          const contacts=rule?.contacts??[];
          const setRule=(patch:Partial<Work["checks"][number]>)=>applyWork({checks:[...rest,{pin:o.pin,botReply:false,...rule,...patch}]});
          return <div className="pa-rule" key={o.pin}>
            <label><input type="checkbox" checked={!!rule} onChange={e=>applyWork({checks:e.target.checked?[...rest,{pin:o.pin,botReply:false}]:rest})}/>
              {o.group} · {o.name}</label>
            <small>{o.environment} · {o.version} · {o.summary}</small>
            {rule&&o.privateChat&&<details className="pa-contacts">
              <summary>自动查证的私聊联系人 · {contacts.length||"未选择"}</summary>
              {!work.prepare?<p>先开启「同步后提前核查、拟稿，并分批复查已启用期间的待办」。</p>:
                !snapshot.contacts?.length?<p>先同步一次飞书。这里只列出收到原生文字的个人会话。</p>:
                <div>{snapshot.contacts.map(c=><label key={c.pin}>
                  <input type="checkbox" checked={contacts.includes(c.pin)} onChange={e=>{
                    const selected=e.target.checked?[...contacts,c.pin]:contacts.filter(v=>v!==c.pin);
                    setRule({contacts:selected,actionPin:selected.length?rule.actionPin:undefined});
                  }}/>
                  <span>{c.name}</span><small>上次来信 {when(c.time)} · {c.pin.slice(-5)}</small>
                </label>)}</div>}
              {contacts.length>0&&<Button size="sm" variant="ghost" onClick={()=>setRule({contacts:[],actionPin:undefined})}>仅手动查证</Button>}
            </details>}
            {rule && !!o.operations?.length && (!o.privateChat || contacts.length>0) && <div className="pa-operation-choice">
              <TaskField label="核实后可提请本人确认" hint={work.reviewCards?"只生成单笔预览。确认前不执行。":"启用私聊审核卡后才能选择操作。"}>
                <TaskSelect label={"配套操作 · "+o.name} value={rule.actionPin??""} disabled={!work.reviewCards}
                  options={[{value:"",label:"仅查证"},...o.operations.map(op=>({value:op.pin,label:op.name+" · "+op.version}))]}
                  onChange={v=>setRule({actionPin:v||undefined})}/>
              </TaskField>
              {rule.actionPin&&<p>{o.operations.find(op=>op.pin===rule.actionPin)?.summary??"原操作已失效，请重选。"}</p>}
            </div>}
            {rule && o.botEligible && <label><input type="checkbox" disabled={!work.prepare||!work.reviewCards}
              checked={rule.botReply} onChange={e=>applyWork({checks:[...rest,{...rule,botReply:e.target.checked}]})}/>
              {snapshot.approvedPins?.includes(o.pin)?"本群应用答复已授权 · 取消勾选后保存可撤回":"申请机器人答复本群明确 @ 我的查询"}</label>}
          </div>;
        })}
        <div className="pa-actions">
          <Button size="sm" disabled={loadingRules} onClick={()=>void listChecks()}>刷新范围</Button>
          {!!work.checks.length && <Button size="sm" variant="outline" onClick={()=>applyWork({checks:[]})}>清空选择</Button>}
          {offers && work.checks.some(r=>!offers.some(o=>o.pin===r.pin)) &&
            <Button size="sm" onClick={()=>applyWork({checks:work.checks.filter(r=>offers.some(o=>o.pin===r.pin))})}>移除失效项</Button>}
        </div>
      </details>
    </section>
    <details className="pa-settings-group">
      <summary>跟进、简报与免打扰</summary>
      <div className="pa-pair">
        <TaskField label="提醒跟进"><TaskSelect label="提醒跟进" value={String(work.followMinutes)}
          options={[...new Set([30,120,240,1440,work.followMinutes])].map(m=>({value:String(m),label:m>=60?m/60+" 小时后":m+" 分钟后"}))}
          onChange={v=>applyWork({followMinutes:Number(v)})}/></TaskField>
        <TaskField label="本人私聊简报"><TaskSelect label="本人私聊简报" value={String(work.digestHour??"")}
          options={[{value:"",label:"不发送"},...hours]} onChange={v=>applyWork({digestHour:v===""?null:Number(v)})}/></TaskField>
        <TaskField label="免打扰开始"><TaskSelect label="免打扰开始" value={String(work.quietStart)} options={hours} onChange={v=>applyWork({quietStart:Number(v)})}/></TaskField>
        <TaskField label="免打扰结束"><TaskSelect label="免打扰结束" value={String(work.quietEnd)} options={hours} onChange={v=>applyWork({quietEnd:Number(v)})}/></TaskField>
      </div>
      <p className="pa-explain">有授权和查询依据时，按跟进间隔只读复查，最长 24 小时。其他情况只提醒。免打扰仅影响主动通知，按主机时间，起止相同表示不静音。</p>
    </details>
    <p className="pa-explain">关闭工作台不会暂停已启用的助手。本机需保持运行。同步受飞书权限、搜索索引和分页限制，中断后最多补查近 7 天。关闭后保留本机记录，清空查询选择并使原审核失效。</p>
    <div className="pa-actions">{snapshot.settings.enabled &&
      <Button variant="outline" disabled={busy} onClick={()=>void commit(false)}>关闭助手</Button>}
      <Button variant="secondary" disabled={busy||!snapshot.ownerConfigured} onClick={()=>void commit(true)}>
        {busy?"核对中…":snapshot.settings.enabled?"保存设置":"核对账号并启用"}<ChevronRight size={16}/></Button></div>
    {dialog}
  </div>;
}
