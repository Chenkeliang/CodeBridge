import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Check, Copy, KeyRound, Pause, Plug, RefreshCw, Save, ShieldCheck } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { request } from "@/lib/api";
import { useDecision } from "./decision-dialog";

interface Peer { user: string; name: string; dm: string }
interface Connection {
  revision: string;
  agents: Array<{ id: string; name: string; directories: string[] }>;
  configured: boolean;
  environmentManaged: boolean;
  enabled: boolean;
  applying: boolean;
  revisionChanged?: boolean;
  connected: boolean;
  installationVerified: boolean;
  bindingStored: boolean;
  app?: string;
  team?: string;
  bot?: string;
  agentId?: string;
  cwd?: string;
  paired?: Peer;
  candidate?: Peer & {id: string; expiresAt: number};
  pending: number;
  rejected: number;
  unknown: number;
  error?: string;
  gapSince?: number;
}
interface Draft {appId: string; appToken: string; botToken: string; agentId: string; cwd: string}
interface Challenge {code: string; expiresAt: number}
interface Props {
  onDirty: (dirty: boolean) => void;
  onSaved: () => Promise<void>;
  onNotify: (text: string, kind?: "info" | "error") => void;
}
type Action = "save"|"test"|"apply"|"pair"|"confirm"|"pause"|"revoke";
const url = "/v1/management/connections/slack";
const input = "h-10 w-full min-w-0 rounded-md border border-line-strong bg-surface px-3 py-2 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-muted disabled:opacity-50";
const label = "grid min-w-0 gap-1.5 text-sm font-medium text-ink";
const help = "text-sm leading-6 text-muted";
const when = (time:number) => new Date(time).toLocaleTimeString("zh-CN", {hour12:false});

function defaults(state: Connection): Draft {
  const agentId = state.agentId ?? (state.agents.length === 1 ? state.agents[0].id : "");
  const paths = state.agents.find(a=>a.id===agentId)?.directories ?? [];
  return {appId:state.app ?? "", agentId, cwd:state.cwd ?? (paths.length===1 ? paths[0] : ""), appToken:"", botToken:""};
}

function Choice({ title, value, choices, onChange, disabled }: {
  title:string; value:string; choices:[string,string][]; onChange:(value:string)=>void; disabled:boolean;
}) {
  return <div className={label}>
    <span>{title}</span>
    <Select value={value} disabled={disabled || !choices.length} onValueChange={onChange}>
      <SelectTrigger aria-label={title} className={input}>
        <SelectValue placeholder={`请选择${title}`} />
      </SelectTrigger>
      <SelectContent className="max-w-[calc(100vw-2rem)] border-line-strong bg-surface text-ink">
        {choices.map(([key,text])=><SelectItem className="break-all" key={key} value={key}>{text}</SelectItem>)}
      </SelectContent>
    </Select>
  </div>;
}

function failure(error:unknown) {
  if (error instanceof Error && /[\u4e00-\u9fff]/.test(error.message) && !/xapp-|xox\w-|CB-PAIR-|wss:|bearer /i.test(error.message)) {
    return error.message;
  }
  return "未能核实本次操作，请刷新连接状态后再决定是否重试。";
}

export function SlackConnection({onDirty,onSaved,onNotify}: Props) {
  const [state,setState] = useState<Connection>();
  const [draft,setDraft] = useState<Draft>();
  const [challenge,setChallenge] = useState<Challenge>();
  const [error,setError] = useState("");
  const [unavailable,setUnavailable] = useState(false);
  const [notice,setNotice] = useState("");
  const [busy,setBusy] = useState<Action>();
  const [ask,dialog] = useDecision();
  const scopeId = useId();
  const alive = useRef(false);
  const working = useRef(false);
  const reading = useRef<AbortController | undefined>(undefined);
  const stopRead = () => { reading.current?.abort(); reading.current=undefined; };
  const load = useCallback(async () => {
    stopRead();
    const controller=new AbortController();
    reading.current=controller;
    try {
      const value=await request<Connection>(url,{signal:controller.signal,cache:"no-store"});
      if (controller.signal.aborted) return;
      if (!value?.revision || !Array.isArray(value.agents)) throw Error("连接状态不完整，请刷新后重试。");
      setState(value);
      setUnavailable(false);
      if (!value.connected || value.paired || value.candidate) setChallenge(undefined);
    } catch {
      if (!controller.signal.aborted) setUnavailable(true);
    } finally {
      if (reading.current===controller) reading.current=undefined;
    }
  },[]);
  useEffect(()=>{
    alive.current=true;
    let current=true;
    void Promise.resolve().then(()=>{ if (current) return load(); });
    return ()=>{current=false;alive.current=false;stopRead();};
  },[load]);

  const initial=state && defaults(state);
  const fields=draft ?? initial;
  const dirty=!!draft && !!initial && (Object.keys(initial) as (keyof Draft)[]).some(key=>initial[key]!==draft[key]);
  useEffect(()=>{onDirty(dirty);},[onDirty,dirty]);
  const waiting=!!challenge || !!state?.candidate;
  useEffect(()=>{
    if (!state?.enabled || draft || busy) return;
    const timer=window.setInterval(()=>{
      if (!document.hidden && !working.current && !reading.current) void load();
    },waiting ? 2000 : 5000);
    return ()=>window.clearInterval(timer);
  },[busy,draft,state?.enabled,waiting,load]);
  useEffect(()=>{
    const deadline=challenge?.expiresAt ?? state?.candidate?.expiresAt;
    if (!deadline) return;
    const timer=window.setTimeout(()=>{
      setChallenge(undefined);
      setState(s=>s && {...s,candidate:undefined});
      setNotice("配对已过期，请生成新的配对码。");
    },Math.max(0,deadline-Date.now()));
    return ()=>window.clearTimeout(timer);
  },[challenge,state?.candidate?.expiresAt]);

  async function discard() {
    if (dirty && await ask({title:"放弃 Slack 修改？", detail:"未保存的项目选择和令牌输入将被清除，原配置保持不变。", confirmLabel:"放弃并刷新",danger:true})===null) return;
    if (!alive.current) return;
    setDraft(undefined);setNotice("");setError("");
    await load();
  }

  async function run(action:Action) {
    if (!state || !fields || working.current || unavailable || state.applying) return;
    const candidate=state.candidate;
    const project=`${state.agentId} · ${state.cwd}`;
    const prompts={
      confirm:{title:"确认这是你的 Slack 账号？",confirmLabel:"确认绑定本人",
        detail:`工作区 ${state.team}，使用人 ${candidate?.name}（${candidate?.user}），私聊 ${candidate?.dm}。绑定后，此人可通过私聊使用 ${project} 和本机已有登录态。请只绑定你本人。`},
      revoke:{title:"解除 Slack 本人绑定？",confirmLabel:"确认解除",danger:true,
        detail:"立即阻止新请求、排队执行和后续回复，尝试取消进行中的任务。已执行的操作不会自动撤销。再次使用需要重新配对。"},
      pause:{title:"暂停 Slack 连接？",confirmLabel:"确认暂停",
        detail:"停止接收消息和后续投递，保留原绑定。暂停期间可能遗漏消息，已开始的操作仍需核实。"},
      apply:{title:"启用 Slack 私聊？",confirmLabel:"确认启用",
        detail:`将连接工作区 ${state.team} 中的机器人 ${state.bot}，使用 ${project}。${state.revisionChanged?"这次确认将采用当前 Agent 版本。启用后需要重新配对。":"已有的本人绑定和待处理请求会按原范围恢复。"}`},
    };
    const confirm=action==="confirm" || action==="revoke" || action==="pause" || action==="apply" ? prompts[action] : undefined;
    working.current=true;
    stopRead();
    setError("");setNotice("");setBusy(action);
    try {
      if (confirm && await ask(confirm)===null) return;
      if (!alive.current) return;
      if (action==="confirm" && (!candidate || candidate.expiresAt<=Date.now())) throw Error("配对已过期，请重新配对。");
      const body=action==="test" || action==="save" ? {appId:fields.appId.trim(),appToken:fields.appToken.trim(),
        botToken:fields.botToken.trim(),...(action==="save"?{agentId:fields.agentId,cwd:fields.cwd}:{})}
        : action==="confirm" ? {candidateId:candidate?.id} : {};
      const result=await request<{identity:string;message:string} & Challenge>(action==="save" ? url : url+"/"+action,{
        method:action==="save" ? "PUT" : "POST",headers:{"If-Match":state.revision},body:JSON.stringify(body),
      });
      if (!alive.current) return;
      if (action==="test") {
        setNotice(`已验证机器人 ${result.identity}。启用时核验应用连接，本次未保存。`);
        return;
      }
      if (action==="pair") {
        if (!result?.code || !result.expiresAt) throw Error("没有收到有效配对码，请重试。");
        setChallenge({code:result.code,expiresAt:result.expiresAt});
        return;
      }
      setChallenge(undefined);
      setDraft(undefined);
      onDirty(false);
      const message={save:"已保存 Slack 设置，请单独启用连接。",apply:"已启用 Slack，请核对本人绑定。",confirm:"本人已绑定，可在 Slack 私聊机器人。",revoke:"已解除 Slack 绑定。",pause:"已暂停 Slack 连接。"}[action];
      setNotice(message);onNotify(message);
      await load();
      if (alive.current) await onSaved().catch(()=>setError("操作已成功，请刷新工作台查看最新设置。"));
    } catch (e) {
      if (!alive.current) return;
      if (e && typeof e==="object" && "status" in e && e.status===409) {
        setError(dirty?"配置可能已变化。输入已保留，请核对后放弃修改并刷新。":"配置已变化或正在切换，请刷新连接状态。");
      } else setError(failure(e));
    } finally {
      working.current=false;
      if (alive.current) setBusy(undefined);
    }
  }

  if (!state || !fields) return <section aria-label="Slack 连接" className="resource-panel resource-panel-body grid gap-4">
    <h2>Slack 私聊</h2>
    {unavailable ? <><p role="alert">未能读取连接状态。请确认服务可用后重试。</p><Button className="w-fit" onClick={()=>void load()}>重新读取</Button></>
      : <p role="status">正在读取连接状态…</p>}
  </section>;

  const showForm=!state.configured || !!draft;
  const agent=state.agents.find(item=>item.id===fields.agentId);
  const validRoute=!!agent?.directories.includes(fields.cwd);
  const locked=!!busy || state.applying;
  const blocked=locked || unavailable;
  const bindingConflict=!!state.revisionChanged && state.bindingStored;
  const validCredentials=/^A[A-Z0-9]+$/.test(fields.appId.trim()) &&
    (state.configured || !!(fields.appToken.trim() && fields.botToken.trim()));
  const candidate=state.candidate;
  const status=unavailable ? "状态未知" : state.applying ? "正在切换" : !state.configured ? "待配置" : !state.enabled ? "已暂停"
    : !state.connected ? "连接中断" : state.paired ? "本人已绑定" : candidate ? "待你核对" : state.bindingStored ? "需要重新绑定" : "等待配对";
  function update(next:Partial<Draft>) {
    stopRead();setError("");setNotice("");
    setDraft({...fields!,...next});
  }
  return <section aria-label="Slack 连接" className="resource-panel resource-panel-body grid min-w-0 gap-5">
    {dialog}
    <div className="resource-section-title">
      <h2 className="inline-flex items-center gap-2"><Plug size={17}/>Slack 私聊</h2>
      <p className="resource-state" data-state={unavailable || state.error?"error":state.applying?"applying":state.paired?"connected":"pending"}>{status}</p>
    </div>
    <p className={help}>仅接收一个工作区内你本人的文字私聊，在原对话或线程回复。频道、文件和审批未开放。</p>
    {unavailable && <p role="alert" className="text-sm text-danger">暂时无法刷新连接状态，已停用操作。请重新读取。</p>}
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    {notice && <p role="status" className="flex items-start gap-2 text-sm text-success"><Check className="mt-0.5 size-4 shrink-0"/>{notice}</p>}
    {state.error && <p role="status" className="text-sm text-danger">{state.error}</p>}
    {state.configured && <>
      <dl className="resource-connection-summary">
        <div><dt>工作区</dt><dd>{state.team}</dd></div>
        <div><dt>运行环境</dt><dd>{state.agents.find(a=>a.id===state.agentId)?.name ?? state.agentId}</dd></div>
        <div><dt>私聊使用人</dt><dd>{state.paired?.name ?? (state.bindingStored?"已保存绑定":"未绑定")}</dd></div>
        <div><dt>凭据来源</dt><dd>{state.environmentManaged?"环境变量":"系统钥匙串"}</dd></div>
      </dl>
      <div className="grid min-w-0 gap-1 break-all text-xs leading-5 text-muted">
        <p>当前项目 {state.cwd}</p>
        <p>应用 {state.app} · 机器人 {state.bot}{state.paired && ` · 用户 ${state.paired.user} · 私聊 ${state.paired.dm}`}</p>
        {state.environmentManaged && <p>此连接由启动环境管理。更换令牌请在服务环境中操作。</p>}
        {state.bindingStored && <p>更换 Agent、版本或项目之前，请先单独解除本人绑定。更新令牌不会解除绑定。</p>}
        {!!state.pending && <p>{state.pending} 条待处理</p>}
        {!!state.unknown && <p className="text-danger">{state.unknown} 条结果待核实，请检查原记录，避免重复提交。</p>}
        {!!state.rejected && <p>已停止处理 {state.rejected} 条请求，请核对身份与权限。</p>}
        {state.gapSince && <p>连接在 {new Date(state.gapSince).toLocaleString("zh-CN")} 中断过，期间可能遗漏消息。</p>}
      </div>
    </>}
    {showForm ? <form aria-label="Slack 配置" className="resource-credentials min-w-0"
      onSubmit={event=>{event.preventDefault();if(!blocked && !bindingConflict && dirty && validCredentials && validRoute) void run("save");}}>
      <details className="text-sm leading-6 text-muted">
        <summary className="cursor-pointer font-medium text-ink">准备应用和权限</summary>
        <p className="mt-2">在 <a className="underline underline-offset-4" href="https://api.slack.com/apps" target="_blank" rel="noreferrer">Slack 应用后台</a> 开启 Socket Mode 和 App Home 消息入口，订阅 message.im，安装到目标工作区。</p>
        <p>应用级令牌需要 connections:write。机器人需要 im:history 接收私聊、chat:write 回复消息、users:read 核对本人身份。</p>
      </details>
      <label className={label}>应用 ID
        <input className={input} autoComplete="off" spellCheck={false} placeholder="A…" value={fields.appId}
          disabled={locked || state.configured} onChange={e=>update({appId:e.target.value})}/>
      </label>
      <div className="grid min-w-0 gap-4 md:grid-cols-2">
        {(["appToken","botToken"] as const).map(key=><label key={key} className={label}>{key==="appToken"?"应用级令牌":"机器人令牌"}
          <input type="password" autoComplete="new-password" spellCheck={false} className={input} disabled={locked}
            value={fields[key]} placeholder={state.configured?"留空沿用当前令牌":key==="appToken"?"xapp-…":"xoxb-…"}
            onChange={e=>update({[key]:e.target.value})} aria-describedby={scopeId}/>
        </label>)}
      </div>
      <p id={scopeId} className="text-xs leading-5 text-muted">验证后安全保存到本机钥匙串。保存不会启动连接。</p>
      <div className="grid min-w-0 gap-4 md:grid-cols-2">
        <Choice title="个人 Agent" value={fields.agentId} disabled={locked || state.bindingStored}
          choices={state.agents.map(a=>[a.id,a.name])} onChange={id=>{
            const paths=state.agents.find(a=>a.id===id)?.directories??[];
            update({agentId:id,cwd:paths.length===1 ? paths[0] : ""});
          }}/>
        <Choice title="授权项目" value={fields.cwd} disabled={locked || state.bindingStored}
          choices={agent?.directories.map(p=>[p,p])??[]} onChange={cwd=>update({cwd})}/>
      </div>
      {!state.agents.length && <p role="status" className={help}>请先在「Agent 与模型」启用可用的 ACP Agent，并添加已授权的项目目录。</p>}
      {fields.cwd && <p className="break-all text-xs text-muted">私聊使用此目录 {fields.cwd}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="secondary" disabled={blocked || bindingConflict || !dirty || !validRoute || !validCredentials}>
          <Save size={15}/>{busy==="save"?"正在保存…":"验证并保存"}</Button>
        <Button type="button" variant="outline" disabled={blocked || !validCredentials} onClick={()=>void run("test")}>
          <Check size={15}/>{busy==="test"?"验证中…":"仅验证机器人"}</Button>
        {draft && <Button type="button" variant="ghost" disabled={locked} onClick={()=>void discard()}>取消修改</Button>}
      </div>
    </form> : <>
      {state.connected && !state.bindingStored && !state.paired && <div className="grid min-w-0 gap-3 rounded-xl bg-surface-soft p-4">
        {candidate ? <>
          <h3 className="font-medium">核对私聊身份</h3>
          <p className="break-all text-sm">{candidate.name}（{candidate.user}） · 私聊 {candidate.dm} · {when(candidate.expiresAt)} 前有效</p>
          <p className={help}>确认后，该账号将使用本机 Agent 和现有登录态。请只绑定你本人。</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" disabled={blocked} onClick={()=>void run("confirm")}><ShieldCheck size={15}/>核对并绑定</Button>
            <Button variant="outline" disabled={blocked} onClick={()=>void run("pair")}>换一个配对码</Button>
          </div>
        </> : <>
          <h3 className="font-medium">绑定本人</h3>
          {challenge ? <>
            <p className={help}>在 {when(challenge.expiresAt)} 前，用本人账号将下方整段文字私聊发给机器人，再回来确认。不要发到群里。</p>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <code className="min-w-0 select-all break-all rounded-md bg-surface px-3 py-2 font-mono text-sm">{challenge.code}</code>
              <Button variant="outline" size="sm" disabled={blocked} onClick={async()=>{
                try {await navigator.clipboard.writeText(challenge.code);onNotify("配对码已复制，请仅发送给机器人。");}
                catch {onNotify("复制失败，请选中配对码手动复制。","error");}
              }}><Copy size={14}/>复制配对码</Button>
            </div>
          </> : <p className={help}>生成一次性配对码后，用自己的 Slack 账号私聊机器人。收到后会在这里显示待核对的身份。</p>}
          <Button className="w-fit" variant={challenge?"outline":"secondary"} disabled={blocked} onClick={()=>void run("pair")}>
            <KeyRound size={15}/>{challenge?"重新生成":"生成配对码"}</Button>
        </>}
      </div>}
      <div className="flex min-w-0 flex-wrap gap-2">
        {!state.connected && <Button disabled={blocked || bindingConflict || !validRoute} variant="secondary" onClick={()=>void run("apply")}><Plug size={15}/>{busy==="apply"?"正在连接…":state.enabled?"重新连接":"启用连接"}</Button>}
        {state.enabled && <Button disabled={blocked} variant="outline" onClick={()=>void run("pause")}><Pause size={15}/>暂停连接</Button>}
        {(state.bindingStored || state.paired || candidate || challenge) &&
          <Button disabled={blocked} variant="destructive" onClick={()=>void run("revoke")}>{state.bindingStored || state.paired?"解除绑定":"取消配对"}</Button>}
        {!state.enabled && !state.environmentManaged &&
          <Button disabled={blocked || bindingConflict} variant="outline" onClick={()=>{stopRead();setNotice("");setError("");setDraft(fields);}}><KeyRound size={15}/>修改配置</Button>}
        <Button variant="outline" disabled={blocked} onClick={()=>void run("test")}><Check size={15}/>{busy==="test"?"验证中…":"仅验证机器人"}</Button>
      </div>
      {!validRoute && <p role="status" className={help}>原 Agent 或目录当前不可用。请先在工作台恢复原环境，或暂停连接后重新配置。</p>}
    </>}
    <div className="resource-actions">
      <p className="text-xs text-muted">{dirty?"尚未保存，刷新将放弃修改。":waiting?"等待配对时将自动刷新。":"仅在本机管理连接与绑定。"}</p>
      <Button type="button" size="sm" variant="ghost" disabled={locked} onClick={()=>void discard()}>
        <RefreshCw size={14}/>{unavailable?"重新读取":"刷新连接状态"}</Button>
    </div>
  </section>;
}
