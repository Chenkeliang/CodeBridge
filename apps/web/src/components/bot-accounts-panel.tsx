import { useCallback, useEffect, useRef, useState } from "react";
import type { BotAccount, BotProvider, BotSummary } from "@codebridge/core";
import { request } from "@/lib/api";
import { Button } from "./ui/button";
import { WeixinLogin } from "./weixin-login";
import { ChannelIcon } from "./channel-icon";
import { useDecision } from "./decision-dialog";
import { Check, Copy, Plus, RefreshCw, ShieldCheck } from "./icons";
import { TaskField, TaskSelect, taskInputClass } from "./task-ui";

const platforms: Record<BotProvider, {name:string;app:string;secret:string;hint:string}>={
  feishu:{name:"飞书",app:"应用 ID",secret:"App Secret",hint:"开启机器人长连接，订阅接收消息，允许读取和发送单聊消息。"},
  telegram:{name:"Telegram",app:"机器人 ID",secret:"Bot Token",hint:"使用令牌冒号前的数字 ID。请使用独立的长轮询机器人，已绑定 Webhook 的账号无法启用。"},
  slack:{name:"Slack",app:"应用 ID",secret:"Bot Token",hint:"打开 Socket Mode，订阅 message.im。需要工作区 ID、机器人令牌和应用级令牌。"},
  weixin:{name:"微信",app:"微信机器人 ID",secret:"",hint:"仅接收发给微信机器人的文字私聊。不会读取其他聊天。"},
  wecom:{name:"企业微信",app:"Bot ID",secret:"Secret",hint:"选择智能机器人的长连接模式，并开通单聊和主动发消息权限。"},
  dingtalk:{name:"钉钉",app:"Client ID",secret:"Client Secret",hint:"使用企业内部应用的 Stream 模式，开通机器人单聊收发权限。"},
  discord:{name:"Discord",app:"应用 ID",secret:"Bot Token",hint:"请允许用户私信这个应用的机器人。只订阅直接消息，不读取服务器频道。"},
};
const api="/v1/management/bots";
interface Peer { name:string; user:string; dm:string; }
interface Account extends Omit<BotAccount,"agentRevision"|"credentialRef"|"appTokenRef"> {
  pending:number; unknown:number; rejected:number; connected:boolean; connecting?:boolean; changing:boolean;
  environmentManaged:boolean; paired?:Peer; bindingStored:boolean; installationVerified:boolean;
  candidate?:Peer & {id:string;expiresAt:number}; error?:string;gapSince?:number;
}
type Snapshot = {
  providers:BotProvider[];
  accounts:Account[];
  agents:Array<{id:string;name:string;directories:string[]}>;
  revision:string;
};
interface Draft {
  id:string; name:string; provider:BotProvider; appId:string; teamId:string; agentId:string;
  cwd:string; credential:string; appToken:string; revision:string; editing:boolean; loginId?:string;
}
type Challenge={id:string;code:string;expiresAt:number};
type Action="enable"|"pause"|"revoke"|"remove"|"confirm"|"pair"|"save";
interface Props {
  onDirty:(dirty:boolean)=>void;
  onNotify:(text:string,kind?:"info"|"error")=>void;
  onSummary:(value:BotSummary)=>void;
}
function ready(account:Account) {return account.connected && account.installationVerified && !!account.paired;}
function describe(account:Account) {
  if (account.changing || account.connecting) return "正在连接";
  if (!account.enabled) return "已暂停";
  if (account.error || !account.connected) return "需检查";
  if (account.candidate) return "待本人确认";
  if (!account.paired) return "待配对";
  return ready(account) ? "已绑定" : "待核实";
}
const warning="配对人可在指定目录使用本机 Agent 和本机登录态。仅绑定你本人的账号，不开放群聊、审批或发布命令。这项功能不提供系统级隔离。";
const inputClass=taskInputClass+" h-10";

export function BotAccountsPanel({onDirty,onNotify,onSummary}:Props) {
  const [state,setState]=useState<Snapshot>();
  const [draft,setDraft]=useState<Draft>();
  const [challenge,setChallenge]=useState<Challenge>();
  const [problem,setProblem]=useState("");
  const [busy,setBusy]=useState(false);
  const [ask,dialog]=useDecision();
  const reading=useRef<AbortController|undefined>(undefined);
  const alive=useRef(false), pending=useRef(false);
  const savedLogin=useRef<string|undefined>(undefined);
  const apply=useCallback((next:Snapshot)=>{
    if (!next?.revision || !Array.isArray(next.accounts) || !Array.isArray(next.agents) || !next.providers?.length)
      throw Error("读取机器人列表失败，请核对 Bridge 版本。");
    setState(next);
    const enabled=next.accounts.filter(b=>b.enabled);
    onSummary({total:next.accounts.length,enabled:enabled.length,ready:enabled.filter(ready).length,
      attention:enabled.filter(b=>!ready(b)||b.error||b.unknown).length});
    setChallenge(c=>{
      const account=next.accounts.find(b=>b.id===c?.id);
      return account?.connected && !account.candidate && !account.paired && c && c.expiresAt>Date.now() ? c : undefined;
    });
  },[onSummary]);
  const load=useCallback(async()=>{
    if (pending.current) return;
    reading.current?.abort();
    const controller=reading.current=new AbortController();
    try {
      const next=await request<Snapshot>(api,{signal:controller.signal,cache:"no-store"});
      if (!controller.signal.aborted) { apply(next); setProblem(""); }
    } catch {
      if (!controller.signal.aborted) setProblem("机器人状态读取失败，请刷新后核对。");
    } finally { if(reading.current===controller) reading.current=undefined; }
  },[apply]);
  useEffect(()=>{
    alive.current=true;
    void load();
    return ()=>{alive.current=false;reading.current?.abort();};
  },[load]);
  useEffect(()=>{onDirty(!!draft || busy);},[onDirty,draft,busy]);
  const active=state?.accounts.some(a=>a.enabled);
  useEffect(()=>{
    if (!active || draft || busy) return;
    const timer=window.setInterval(()=>{if(!document.hidden && !reading.current) void load();},challenge?2000:6000);
    return ()=>window.clearInterval(timer);
  },[active,draft,busy,challenge,load]);

  function edit(provider:BotProvider,old?:Account) {
    if (!state) return;
    reading.current?.abort();
    const agentId=old?.agentId??(state.agents.length===1 ? state.agents[0]!.id : "");
    const dirs=state.agents.find(a=>a.id===agentId)?.directories;
    setProblem("");
    setDraft({provider,editing:!!old,id:old?.id??"b-"+crypto.randomUUID().slice(0,12),
      name:old?.name??"",appId:old?.appId??"",teamId:old?.teamId??"",agentId,
      cwd:old?.cwd??(dirs?.length===1?dirs[0]!:""),credential:"",appToken:"",revision:state.revision});
  }
  async function submit(id:string,action:Action,data:object={},revision=state?.revision) {
    if (pending.current || !revision || !alive.current) return;
    pending.current=true;setBusy(true);setProblem("");
    reading.current?.abort();
    try {
      const path=api+"/"+encodeURIComponent(id)+(action==="save"?"":"/"+action);
      const next=await request<Snapshot & {pairing?:Omit<Challenge,"id">}>(path,{
        method:action==="save"?"PUT":"POST",body:JSON.stringify(data),headers:{"if-match":revision},
      });
      if (!alive.current) return;
      if (next.pairing) setChallenge({...next.pairing,id});
      else {
        apply(next);
        if (action==="save") savedLogin.current=draft?.loginId;
        setDraft(undefined);
        onNotify(({save:"已保存。启用连接后可配对。",enable:"已连接，请确认配对状态。",pause:"已暂停，保留本人的绑定。",
          revoke:"已解除绑定。",remove:"已移除机器人配置。",confirm:"本人配对成功。",pair:"请完成配对。"})[action]);
      }
    } catch (error) {
      if (alive.current) {
        const text=error instanceof Error?error.message:"操作结果待核实，请刷新后确认。";
        setProblem(text);
        onNotify(text,"error");
      }
    } finally {
      pending.current=false;
      if (alive.current) setBusy(false);
    }
  }
  async function change(b:Account,action:Exclude<Action,"save">) {
    const revision=state?.revision;
    const whom=b.candidate;
    const peer=whom && (whom.name===whom.user ? whom.user : whom.name+" · "+whom.user);
    const confirm={
      enable:["启用连接","将使用保存的凭据联系"+platforms[b.provider].name+"。只有配对成功的本人可以发起会话。"],
      pause:["暂停连接","暂停后不再接收消息，保留本人配对。离线期间的消息可能遗漏。"],
      revoke:["解除绑定","立即停止此账号的配对和后续投递，尝试取消其排队和运行中的任务。已经发生的操作无法撤回。"],
      remove:["移除机器人","仅移除本机的连接配置，平台应用、历史会话、投递记录和钥匙串条目都会保留。"],
      confirm:["确认本人配对",(peer??"")+"，将使用 "+b.agentId+" · "+b.cwd+"。"+warning],
      pair:["发起配对",""],
    }[action];
    if (action!=="pair" && await ask({title:confirm[0]+" · "+b.name,detail:confirm[1]!,confirmLabel:confirm[0]!,
      danger:action==="revoke"||action==="remove"||action==="confirm"} )===null) return;
    await submit(b.id,action,action==="confirm"?{candidateId:whom?.id}:{},revision);
  }
  const identity=draft && platforms[draft.provider];
  const dirs=state?.agents.find(a=>a.id===draft?.agentId)?.directories??[];
  const field=(name:keyof Pick<Draft,"name"|"appId"|"teamId"|"credential"|"appToken">,label:string,secret=false)=>{
    if (!draft) return null;
    return <label className="grid min-w-0 gap-1.5 text-sm font-medium text-ink">{label}
      <input type={secret?"password":"text"} className={inputClass} required={!secret||!draft.editing}
        disabled={busy||draft.editing&&(name==="appId"||name==="teamId")} autoComplete={secret?"new-password":"off"}
        maxLength={secret?4096:name==="name"?48:128} value={draft[name]}
        placeholder={secret&&draft.editing?"留空保留原凭据":name==="name"?"例如，产品工作台":undefined}
        onChange={e=>setDraft({...draft,[name]:e.target.value})}/>
    </label>;
  };

  return <section aria-label="多机器人管理" className="resource-panel resource-panel-body grid min-w-0 gap-5">
    {dialog}
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h2 className="text-base font-semibold text-ink">{draft && identity ?
          (draft.editing ? "编辑" : "添加") + " · " + identity.name : "机器人账号"}</h2>
        <p className="mt-1 text-xs leading-5 text-muted">{draft ? identity?.hint : "仅支持本人文字私聊"}</p>
      </div>
      {!draft && <Button size="sm" variant="outline" disabled={busy} onClick={()=>void load()}><RefreshCw size={14}/>刷新状态</Button>}
    </div>
    {problem && <p className="break-words text-sm text-danger" role="alert">{problem}</p>}
    {!state && !problem && <p className="text-sm text-muted" role="status">正在读取机器人设置…</p>}
    {state && draft && identity && <form className="grid min-w-0 gap-4" onSubmit={e=>{
      e.preventDefault();
      const {name,provider,appId,teamId,agentId,cwd,credential,appToken}=draft;
      if (!appId.trim() || !name.trim() || !dirs.includes(cwd) || busy) return;
      void submit(draft.id,"save",{name:name.trim(),provider,appId:appId.trim(),agentId,cwd,
        ...(provider==="weixin"?{loginId:draft.loginId}:{credential}),
        ...(provider==="slack"?{teamId:teamId.trim(),appToken}:{})},draft.revision);
    }}>
      <div className="grid min-w-0 gap-4 md:grid-cols-2">
        {field("name","机器人名称")}
        {draft.provider==="weixin" ? <WeixinLogin saved={savedLogin} id={draft.id} revision={draft.revision} locked={busy}
          previous={state.accounts.find(a=>a.id===draft.id)?.appId}
          onReady={(appId,loginId)=>setDraft(current=>current && current.id===draft.id ? {...current,appId,loginId} : current)}/>
          : <>{field("appId",identity.app)}{field("credential",identity.secret,true)}</>}
        {draft.provider==="slack" && <>{field("teamId","工作区 ID")}{field("appToken","App Token",true)}</>}
        <TaskField label="使用的 Agent">
          <TaskSelect label="使用的 Agent" disabled={busy} value={draft.agentId} onChange={agentId=>{
            const options=state.agents.find(a=>a.id===agentId)?.directories;
            setDraft({...draft,agentId,cwd:options?.length===1?options[0]!:""});
          }} options={[{label:"请选择已就绪的 Agent",value:""},...state.agents.map(a=>({value:a.id,label:a.name}))]}/>
        </TaskField>
        <div className="min-w-0 md:col-span-2">
          <TaskField label="项目目录" hint="只能使用已登记的目录。不同账号的会话和回执分别保存。">
            <TaskSelect label="项目目录" disabled={busy||!dirs.length} value={draft.cwd}
              onChange={cwd=>setDraft({...draft,cwd})}
              options={[{label:"请选择项目目录",value:""},...dirs.map(path=>({label:path,value:path}))]}/>
          </TaskField>
        </div>
      </div>
      {!state.agents.length && <p role="status" className="text-sm text-muted">暂无可用选项。请先在「Agent 与模型」检测本机 ACP，并配置工作空间。</p>}
      <p className="text-sm leading-6 text-muted">凭据保存在本机系统凭据库。保存后保持暂停，启用时才会连接平台。</p>
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" type="submit" disabled={busy||!draft.name.trim()||!draft.appId.trim()||!dirs.includes(draft.cwd)}>
          <Check size={15}/>保存机器人
        </Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={()=>{setDraft(undefined);setProblem("");}}>取消</Button>
      </div>
    </form>}
    {state && !draft && <>
      {!!state.accounts.length && <div className={"grid min-w-0 items-start gap-3"+(state.accounts.length>1?" lg:grid-cols-2":"")}>
        {state.accounts.map(b=>{
          const disabled=busy||b.changing;
          const agent=state.agents.find(a=>a.id===b.agentId)?.name??b.agentId;
          const project=b.cwd.split("/").filter(Boolean).at(-1)??"/";
          const waiting=challenge?.id===b.id ? challenge : undefined;
          return <article aria-label={b.name} className="grid min-w-0 gap-3 rounded-2xl border border-line p-4" key={b.id}>
            <div className="flex flex-wrap items-center gap-3">
              <div className="resource-icon shrink-0"><ChannelIcon channel={b.provider}/></div>
              <div className="min-w-0 flex-1">
                <h3 className="truncate font-semibold text-ink" title={b.name}>{b.name}</h3>
                <p className="truncate text-xs leading-5 text-muted" title={agent+" · "+b.cwd}>{platforms[b.provider].name} · {agent} · {project}</p>
              </div>
              <span className="resource-state" data-state={b.error?"error":ready(b)?"connected":"pending"}>{describe(b)}</span>
            </div>
            {b.paired && <p className="break-words text-sm text-muted">使用人 {b.paired.name && b.paired.name!==b.paired.user ? b.paired.name : "账号尾号 "+b.paired.user.slice(-6)}</p>}
            {b.bindingStored && !b.paired && <p className="text-sm text-muted">已保存本人绑定。更换设置前请先解绑。</p>}
            {b.candidate && <div className="grid gap-2 rounded-xl bg-surface-soft p-3 text-sm">
              <strong className="break-all text-ink">{b.candidate.name}{b.candidate.name!==b.candidate.user && " · "+b.candidate.user}</strong>
              <p className="text-muted">确认这是你本人的账号。有效至 {new Date(b.candidate.expiresAt).toLocaleTimeString()}。</p>
              <Button className="w-fit" disabled={disabled} variant="secondary" onClick={()=>void change(b,"confirm")}>
                <ShieldCheck size={15}/>核对并绑定
              </Button>
            </div>}
            {waiting && <div className="grid gap-2 rounded-xl bg-surface-soft p-3 text-sm">
              <p className="text-ink">请在 {new Date(waiting.expiresAt).toLocaleTimeString()} 前，用本人账号私聊「{b.name}」发送下面的配对码。不要发到群里。</p>
              <code className="select-all break-all text-muted">{waiting.code}</code>
              <Button className="w-fit" size="sm" onClick={async()=>{
                try {await navigator.clipboard.writeText(waiting.code); onNotify("已复制本次配对码");}
                catch {onNotify("请手动选择并复制配对码","error");}
              }}><Copy size={14}/>复制配对码</Button>
            </div>}
            {b.error && <p className="text-sm text-danger">{b.error}</p>}
            {b.gapSince && <p className="text-sm text-muted">连接曾中断，请核对原私聊是否有遗漏。</p>}
            {b.unknown>0 && <p role="status" className="text-sm text-danger">{b.unknown} 条结果待核实，系统不会自动重发。</p>}
            {(b.pending>0||b.rejected>0) && <p className="text-sm text-muted">处理中 {b.pending} · 未受理 {b.rejected}</p>}
            <div className="flex flex-wrap gap-2">
              {!b.connected && <Button size="sm" variant="secondary" disabled={disabled||b.connecting} onClick={()=>void change(b,"enable")}>
                {b.enabled ? "重新连接" : "启用连接"}</Button>}
              {b.connected && !b.bindingStored && <Button size="sm" variant="secondary" disabled={disabled} onClick={()=>void change(b,"pair")}>
                {waiting||b.candidate ? "更换配对码" : "发起本人配对"}</Button>}
              {b.enabled && <Button size="sm" variant="outline" disabled={disabled} onClick={()=>void change(b,"pause")}>暂停</Button>}
              {(b.bindingStored || b.candidate || waiting) && <Button size="sm" variant="outline" disabled={disabled} onClick={()=>void change(b,"revoke")}>
                {b.bindingStored?"解除绑定":"取消配对"}</Button>}
              {!b.enabled && !b.bindingStored && <>
                <Button size="sm" variant="outline" disabled={disabled} onClick={()=>edit(b.provider,b)}>编辑设置</Button>
                <Button size="sm" variant="ghost" disabled={disabled||b.unknown>0} onClick={()=>void change(b,"remove")}>移除</Button>
              </>}
            </div>
            <details className="min-w-0 text-xs text-muted"><summary className="cursor-pointer">连接详情</summary>
              {b.paired && <p className="mt-2 break-all">使用人账号 {b.paired.user}</p>}
              <p className="mt-2 break-all leading-5">Agent {b.agentId}<br/>项目目录 {b.cwd}<br/>应用 ID {b.appId} {b.teamId && " · 工作区 "+b.teamId}<br/>账号标识 {b.id} · 凭据来源 {b.environmentManaged?"启动环境":"系统凭据库"}</p>
            </details>
          </article>;
        })}
      </div>}
      <div className="grid gap-3">
        <h3 className="text-sm font-semibold text-ink">添加机器人</h3>
        <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
          {state.providers.map(id=><button key={id} aria-label={"添加"+platforms[id].name+"机器人"} disabled={busy}
            className="flex min-h-14 min-w-0 items-center gap-2 rounded-xl border border-line px-3 text-sm font-medium text-ink transition-colors hover:border-line-strong hover:bg-surface-soft"
            onClick={()=>edit(id)}><ChannelIcon channel={id} size={18}/>{platforms[id].name}<Plus size={14} className="ml-auto"/></button>)}
        </div>
        <p className="text-xs leading-5 text-muted">{warning}</p>
      </div>
    </>}
  </section>;
}
