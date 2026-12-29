import "./resource-pages.css";
import "./task-attention-page.css";
import { Mascot } from "./pixel-mark";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { ArrowUpRight, Check, ChevronRight, Inbox, RefreshCw, X, MessageCircleQuestion, TriangleAlert } from "@/components/icons";
import type { TaskAttentionItem } from "@codebridge/core";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { attentionTypes, TaskError, TaskSelect, taskDate, useTaskResource } from "@/components/task-ui";
const sourceLabel = {case:"接管",operation:"受控操作",personal:"个人助手",alert:"告警",task:"自动化"};
const observedAt=(at:number)=>taskDate(new Date(at).toISOString());

function FollowupPanel({onOpenTask,onOpenSession,onPersonal}:Pick<AttentionProps,"onOpenTask"|"onOpenSession"|"onPersonal">) {
  const [offset,move]=useState(0), [problem,setProblem]=useState("");
  const resource=useTaskResource(useCallback(async()=>({...await api.followups(offset),offset}),[offset]),false);
  const page=resource.data?.offset===offset&&!resource.error?resource.data:undefined;
  return <section aria-label="关联事项" className="resource-panel resource-panel-body grid gap-3">
    <header className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-brand text-base">事项跟进{page?" · "+page.total:""}</h2>
      <Button variant="ghost" size="sm" disabled={resource.loading} onClick={()=>void resource.reload()}>刷新跟进</Button>
    </header>
    <p className="text-xs text-muted">按原消息关联，仅在本机显示。发送回执不代表对方已读。</p>
    <TaskError message={resource.error||problem}/>
    {page?.issues.map(issue=><TaskError key={issue} message={issue}/>)}
    {resource.loading&&<p role="status">读取本机跟进记录…</p>}
    {page&&!page.items.length&&<p>{page.issues.length?"部分来源不可用，请刷新核对。":"当前没有跟进记录。"}</p>}
    {page?.items.map(item=>{
      const recent=item.events[0]!;
      const primary=item.events.find(e=>e.manualClosure && (e.kind==="case" || e.kind==="alert"))??
        item.events.find(e=>e.actionNeeded)??recent;
      return <details className="resource-disclosure" key={item.ref}>
        <summary>
          <span className="break-words text-sm">{primary.title} · {primary.outcome}</span>
          <span className="text-xs text-muted">{[...new Set(item.events.map(e=>sourceLabel[e.kind]))].join(" / ")} · {observedAt(recent.at)}</span>
        </summary>
        <ol className="divide-y divide-line px-4">
          {item.events.map((event,index)=><li className="grid gap-2 py-4 text-xs" key={event.kind+index}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong className="text-sm">{sourceLabel[event.kind]} · {event.owner}</strong>
              <span className="break-words">{event.title}</span>
              <span className="text-muted">{observedAt(event.at)}</span>
            </div>
            <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">{[
              ["执行",event.execution],["核验",event.verification],["投递",event.delivery],["事项",event.outcome],
            ].map(([label,value])=><div key={label}><dt className="mb-1 text-muted">{label}</dt><dd>{value}</dd></div>)}</dl>
            {event.approval&&<p>{event.approval}</p>}
            {event.manualClosure&&<p>保留人工决定，后续观察仅作记录。</p>}
            {event.deadline&&<p>截止时间 {observedAt(event.deadline)}</p>}
            {event.nextCheck&&<p>下次检查 {observedAt(event.nextCheck)}</p>}
            <div className="flex flex-wrap gap-2">
              {event.taskId&&<Button size="sm" variant="outline" onClick={()=>onOpenTask(event.taskId!,event.attemptId)}>查看计划与记录</Button>}
              {event.kind==="personal"&&onPersonal&&<Button size="sm" variant="outline" onClick={onPersonal}>查看个人助手</Button>}
              {event.sessions?.map((session,i)=><Button key={session.turnId} size="sm" variant="outline" onClick={()=>{
                setProblem("");
                void onOpenSession(session.sessionId).catch(()=>setProblem("会话已不可用，请核对原始记录。"));
              }}>打开{event.sessions!.length>1?(i===0?"原始":"跟进"):"关联"}会话</Button>)}
            </div>
          </li>)}
        </ol>
      </details>;
    })}
    {page&&(offset>0||page.nextOffset!==null)&&<div className="flex gap-2">
      <Button size="sm" variant="outline" disabled={!offset} onClick={()=>move(Math.max(0,offset-30))}>上页记录</Button>
      <Button size="sm" variant="outline" disabled={page.nextOffset===null} onClick={()=>move(page.nextOffset!)}>下页记录</Button>
    </div>}
  </section>;
}
export interface AttentionListPosition {
  kind: TaskAttentionItem["kind"] | "";
  offset: number;
  scrollTop: number;
}
interface AttentionProps {
  onPersonal?: () => void;
  personalDue?: number;
  onPending?: (total: number | null) => void;
  initialItem?: TaskAttentionItem;
  initialPosition?: AttentionListPosition;
  onLeave?: (position: AttentionListPosition) => void;
  onOpenSession: (id: string, item?: TaskAttentionItem) => Promise<void>;
  onOpenTask: (taskId: string, attemptId?: string, item?: TaskAttentionItem) => void;
}

function matches(item: TaskAttentionItem, original: TaskAttentionItem) {
  return item.id === original.id && item.kind === original.kind && item.sessionId === original.sessionId
    && item.agentId === original.agentId && item.runId === original.runId && item.approvalId === original.approvalId
    && item.taskId === original.taskId && item.attemptId === original.attemptId
    && (item.kind !== "agent_permission" || (item.summary === original.summary && item.expiresAt === original.expiresAt));
}

// Older Bridges cannot identify the source of a warning. Keep their checks conservative.
function permissionBlocked(page: Awaited<ReturnType<typeof api.pendingTasks>>) {
  return page.permissionsAvailable === false || (page.permissionsAvailable !== true && page.issues.length > 0);
}

export function TaskAttentionPage({ initialItem, initialPosition, onLeave, onOpenSession, onOpenTask, onPending, onPersonal, personalDue }: AttentionProps) {
  const [tracking, showTracking] = useState(false);
  const [kind, setKind] = useState<AttentionListPosition["kind"]>(initialPosition?.kind ?? "");
  const [offset, setOffset] = useState(initialPosition?.offset ?? 0);
  const [selected, select] = useState(initialPosition ? undefined : initialItem);
  const [busy, setBusy] = useState<"open" | "allow" | "deny" | null>(null);
  const [result, setResult] = useState<{ success: string } | { error: string } | null>(null);
  const inFlight = useRef(false);
  const list = useRef<HTMLElement>(null);
  const restore = useRef(initialPosition);
  const modal = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const refresh = useRef<HTMLButtonElement>(null);
  const loader = useCallback(async () => ({
    ...await api.pendingTasks(kind || undefined, offset), kind, offset, readAt: Date.now(),
  }), [kind, offset]);
  const resource = useTaskResource(loader);
  // Ignore the previous filter's rows while a new page is loading.
  const page = resource.data?.kind === kind && resource.data.offset === offset ? resource.data : null;
  useLayoutEffect(() => {
    // The global badge must not shrink to the size of a filtered list.
    if (page && !page.kind) onPending?.(page.total);
  }, [page, onPending]);
  const current = selected && page?.items.find(item => matches(item, selected));
  const item = current ?? selected;
  const target = selected ?? (initialPosition && initialItem);
  const expired = !!item?.expiresAt && !!page && !(Date.parse(item.expiresAt) > page.readAt);
  const permission = current?.kind === "agent_permission";
  const success = result && "success" in result && result.success;
  let problem = result && "error" in result ? result.error : resource.error;
  if (page && selected && !problem) {
    if (expired) problem = "请求已过期，请返回列表查看最新状态。";
    else if ((!current && page.issues.length) || (permission && permissionBlocked(page))) {
      problem = page.issues[0] || "暂时无法核对这条权限请求，请刷新。";
    }
    else if (!current) problem = "当前页已找不到这条待办。它可能已处理、已变更或移至其他页。";
    else if (permission && (!current.runId || !current.approvalId)) problem = "权限请求信息不完整，请重新核对。";
  }

  useLayoutEffect(() => {
    if (!page || !restore.current || !list.current) return;
    list.current.scrollTop = restore.current.scrollTop;
    (trigger.current ?? refresh.current)?.focus({ preventScroll: true });
    restore.current = undefined;
  }, [page]);

  useLayoutEffect(() => {
    const node = modal.current;
    if (!node || !selected || node.open) return;
    node.showModal();
    node.querySelector("button")?.focus({ preventScroll: true });
  }, [selected]);

  useLayoutEffect(() => {
    const node = modal.current;
    if (!node || !result) return;
    node.scrollTop = node.scrollHeight;
    node.querySelector<HTMLButtonElement>("footer button")?.focus({ preventScroll: true });
  }, [result]);

  async function close() {
    const node = modal.current;
    if (inFlight.current || !node?.open || node.inert) return;
    node.inert = true;
    const exit = node.getAnimations?.().find(a => a instanceof CSSAnimation && a.animationName === "attention-dismiss");
    if (exit) await Promise.allSettled([exit.finished]);
    if (node !== modal.current) return;
    node.close();
    (trigger.current ?? refresh.current)?.focus({ preventScroll: true });
    select(undefined);
    setResult(null);
  }

  async function resolve(request: TaskAttentionItem, approve: boolean) {
    if (inFlight.current || request.kind !== "agent_permission" || !request.runId || !request.approvalId || problem || result) return;
    inFlight.current = true;
    setBusy(approve ? "allow" : "deny");
    try {
      // The same run may already be waiting for its next permission.
      const latest = await loader();
      if (!modal.current?.open) return;
      const pending = latest.items.find(candidate => matches(candidate, request));
      if (!pending || permissionBlocked(latest) || (pending.expiresAt && !(Date.parse(pending.expiresAt) > Date.now()))) {
        throw new Error("未能核实原权限请求。本次未提交，请查看最新待办。");
      }
      const response = await api.resolveAgentPermission(request.runId, request.approvalId, approve);
      if (!response.resolved) throw new Error("请求已变化或已处理，请查看最新待办。");
      setResult({ success: approve ? "已允许本次操作" : "已拒绝本次操作" });
    } catch (caught) {
      setResult({ error: caught instanceof Error ? caught.message : "权限处理结果未确认，请核对最新状态。" });
    } finally {
      inFlight.current = false;
      setBusy(null);
      if (list.current) void resource.reload();
    }
  }

  async function openOriginal(request: TaskAttentionItem) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy("open");
    try {
      onLeave?.({ kind, offset, scrollTop: list.current?.scrollTop ?? 0 });
      if (request.taskId) onOpenTask(request.taskId, request.attemptId, request);
      else if (request.sessionId) await onOpenSession(request.sessionId, request);
    } catch (caught) {
      setResult({ error: caught instanceof Error ? caught.message : "暂时无法打开，请稍后重试。" });
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  }

  const DetailIcon = success ? Check : problem ? TriangleAlert : item ? attentionTypes[item.kind].icon : Inbox;
  return <section ref={list} aria-label="待处理总览" className="resource-page flex min-h-0 flex-1 flex-col overflow-y-auto">
    <header className="resource-heading cb-inbox-heading">
      <h1 className="font-brand text-xl font-normal tracking-tight text-ink">待处理</h1>
      <div className="resource-actions">
        <Button size="sm" variant="outline" aria-expanded={tracking} onClick={()=>showTracking(!tracking)}>
          <Inbox size={15}/>{tracking ? "收起事项跟进" : "展开事项跟进"}
        </Button>
        {onPersonal && <Button size="sm" variant="outline" onClick={onPersonal}><MessageCircleQuestion size={15}/>个人工作助手
          {!!personalDue && <span className="attention-count">{personalDue}</span>}</Button>}
      </div>
      <Button ref={refresh} aria-label="刷新待处理" onClick={() => void resource.reload()} size="sm" variant="outline">
        <RefreshCw size={15} />刷新
      </Button>
    </header>
    <div className="resource-content grid gap-4">
      {tracking && <FollowupPanel onOpenTask={onOpenTask} onOpenSession={onOpenSession} onPersonal={onPersonal}/>}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="w-full sm:w-56">
          <TaskSelect label="待处理类型" value={kind} onChange={value => { setKind(value as AttentionListPosition["kind"]); setOffset(0); }}
            options={[{ value: "", label: "全部类型" }, ...Object.entries(attentionTypes).map(([value, {label}]) => ({ value, label }))]} />
        </div>
        {page ? <span className="text-xs text-muted">{page.total} 项 · 最近检查 {taskDate(page.checkedAt)}</span>
          : !resource.error && <span className="cb-loading-line attention-checking" aria-hidden="true"/>}
      </div>
      <TaskError message={resource.error} />
      {page?.issues.map(message => <TaskError key={message} message={message} />)}
      {!page ? !resource.error && <div role="status" aria-label="正在读取待处理事项" className="resource-list divide-y divide-line">
        {[1,2,3].map(n=><div className="attention-row" key={n} aria-hidden="true">
          <i className="attention-label cb-loading-line"/>
          <span className="attention-copy"><i className="cb-loading-line w-2/5"/><i className="cb-loading-line w-4/5"/></span>
          <span className="attention-meta"><i className="cb-loading-line w-20"/></span>
        </div>)}
      </div>
        : !page.items.length ? <div className="resource-panel resource-empty" role="status">
          <Mascot pose={page.issues.length || resource.error ? "hmm" : "sleep"}/><h2 className="text-base font-medium">{page.issues.length || resource.error ? "部分待办暂时无法核实" : offset ? "这一页已没有待办" : kind ? "当前没有这类待办" : "暂无待处理事项"}</h2>
          {kind && <Button size="sm" onClick={() => { setKind(""); setOffset(0); }}>查看全部类型</Button>}
        </div> : <div className="resource-list divide-y divide-line" aria-busy={resource.loading}>
          {page.items.map(entry => {
            const {icon:Icon,label} = attentionTypes[entry.kind];
            const marked = !!target && matches(entry, target);
            return <button key={entry.id} type="button" className="attention-row" data-kind={entry.kind}
              ref={marked ? trigger : undefined} aria-haspopup="dialog" aria-expanded={!!selected && marked}
              data-returned={marked && !selected || undefined} onClick={() => { select(entry); void resource.reload(); }}>
              <span className="attention-label" aria-hidden="true"><Icon size={17} /></span>
              <span className="attention-copy"><strong>{entry.title}</strong><span>{label}{entry.summary && " · " + entry.summary}</span></span>
              <span className="attention-meta">{entry.agentId && <span>{entry.agentId}</span>}<time dateTime={entry.updatedAt}>{taskDate(entry.updatedAt)}</time></span>
              <ChevronRight size={16} className="text-muted" />
            </button>;
          })}
        </div>}
      {page && (offset > 0 || page.nextOffset !== null) && <div className="flex gap-2">
        <Button disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 30))} size="sm" variant="outline">上一页</Button>
        <Button disabled={page.nextOffset === null} onClick={() => setOffset(page.nextOffset!)} size="sm" variant="outline">下一页</Button>
      </div>}
    </div>

    {item && <dialog ref={modal} className="resource-overlay attention-dialog" aria-labelledby="attention-title"
      onCancel={event => { event.preventDefault(); close(); }} onClick={event => { if (event.target === event.currentTarget) close(); }}>
      <div className="attention-details" data-kind={item.kind} data-state={success ? "done" : problem ? "error" : busy ? "busy" : "idle"}>
        <header className="flex items-center">
          <span className="attention-stamp" aria-hidden="true">
            {success ? <Mascot pose="joy"/> : problem ? <Mascot pose="hmm"/> :
              permission || item.kind==="runtime_approval" ? <Mascot pose="wait"/> : <DetailIcon size={22}/>}
          </span>
          <span className="attention-label">{attentionTypes[item.kind].label}</span>
          <Button aria-label="关闭待办详情" disabled={!!busy} size="icon" variant="ghost" onClick={close}><X size={18} /></Button>
        </header>
        <div className="attention-body">
          <h2 id="attention-title">{item.title}</h2>
          <dl>
            {item.agentId && <div><dt>Agent</dt><dd>{item.agentId}</dd></div>}
            <div><dt>更新时间</dt><dd>{taskDate(item.updatedAt)}</dd></div>
            {item.expiresAt && <div><dt>到期时间</dt><dd>{taskDate(item.expiresAt)}</dd></div>}
          </dl>
          <p className="attention-summary">{item.summary}</p>
          {success ? <p className="attention-confirmed" role="status"><Check size={17} />{success}</p>
            : problem ? <TaskError message={problem} />
            : !current ? <p role="status">正在核对这条待办…</p>
            : busy ? <p role="status">{busy === "open" ? "正在打开关联记录…" : "正在处理这次权限请求…"}</p>
            : permission ? <p className="text-sm text-muted">决定只对这次 Agent 请求生效。</p>
            : current.kind === "runtime_approval" && current.approvalId ? <p className="text-sm text-muted">请在原会话核对执行内容和目标后审批。</p>
            : !current.sessionId && !current.taskId && <p role="status">暂时没有可打开的关联记录。</p>}
        </div>
        <footer>
          {success ? <Button onClick={close} variant="secondary">完成</Button>
            : problem ? <Button disabled={!!busy || resource.loading} onClick={() => { setResult(null); void resource.reload(); }}><RefreshCw size={15} />重新核对</Button>
            : current && <>
              {(current.taskId || current.sessionId) && <Button disabled={!!busy} variant={permission ? "ghost" : "secondary"} onClick={() => void openOriginal(current)}>
                {current.taskId ? "查看结果与恢复" : current.kind === "runtime_approval" && current.approvalId ? "进入会话审批" : "进入会话处理"}<ArrowUpRight size={16} />
              </Button>}
              {permission && <>
                <Button variant="outline" disabled={!!busy || resource.loading} onClick={() => void resolve(current, false)}>{busy === "deny" ? "拒绝中…" : "拒绝"}</Button>
                <Button variant="secondary" disabled={!!busy || resource.loading} onClick={() => void resolve(current, true)}>{busy === "allow" ? "处理中…" : "允许本次操作"}</Button>
              </>}
            </>}
        </footer>
      </div>
    </dialog>}
  </section>;
}
