import "./resource-pages.css";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowUpRight, CalendarClock, Check, Clock3, ClipboardList, FileCheck2, ListChecks, Paperclip, ChevronRight, Copy, Download, FileText, Pause, Pencil, Play, Plus, RefreshCw, RotateCcw, Save, Search, Send, Settings2, MoreHorizontal } from "@/components/icons";
import type { AgentTaskDefinition, AgentTaskDraft, AgentTaskOptions, AgentTaskTarget, TaskPreflight } from "@codebridge/core";
import { useDecision } from "./decision-dialog";
import { api, request } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Markdown } from "@/components/conversation";
import { TaskError, TaskField, TaskSelect, taskDate, taskDeliveryLabels, taskInputClass, taskStatusLabels, useTaskResource } from "@/components/task-ui";

type View = {kind:"copy";task:AgentTaskDefinition} | { kind: "list" } | { kind: "new" } | { kind: "edit"; task: AgentTaskDefinition; revision: string } | { kind: "task"; id: string } | { kind: "attempt"; id: string; attemptId: string };
export interface TaskLocation { taskId: string; attemptId?: string }
type Notify = (message: string, kind?: "info" | "error") => void;
const targetKey = (target: AgentTaskTarget) => `${target.channel}:${target.chatId ?? ""}`;
const followupLabels = { waiting: "后台跟进中", completed: "跟进已完成", blocked: "跟进受阻", expired: "跟进已超时", cancelled: "跟进已停止" };
const watchLabels = { git_head: "Git HEAD", feishu_topic: "飞书原话题" };
const probeLabels = { changed: "触发分析", unchanged: "未触发分析", error: "读取失败" };
const folders = ["当前", "运行中", "暂停", "已结束", "已归档", "回收站"];
function taskState(task: AgentTaskDefinition, scheduleNote: string) {
  if (task.lifecycle) return task.lifecycle === "trash" ? "回收站" : "已归档";
  if (task.pendingReviewAttemptId !== undefined) return "需要核对结果";
  if (task.followup?.deadlineResult === "window_elapsed") return "观察期已结束";
  if (task.followup && task.followup.status !== "waiting") return followupLabels[task.followup.status];
  if (task.activeAttemptId) return "本轮尚未结束";
  if (!task.enabled) return "已暂停";
  if (scheduleNote && task.nextRunAt) return scheduleNote;
  if (task.followup) return followupLabels.waiting;
  if (task.watch && task.nextRunAt) return "条件监控中";
  return task.nextRunAt ? "按计划执行" : "一次性计划已触发";
}
function taskSignal(task: AgentTaskDefinition, suspended = false) {
  if (task.pendingReviewAttemptId !== undefined) return "pending";
  if (task.followup?.deadlineResult === "window_elapsed") return "paused";
  if (task.followup?.status === "blocked" || task.followup?.status === "expired") return "error";
  if (task.activeAttemptId) return "applying";
  return !suspended && task.enabled && task.nextRunAt ? "connected" : "paused";
}
function useTaskMutation() {
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const running = useRef(false), intent = useRef<{ signature: string; key: string } | null>(null);
  async function perform<T>(signature: string, action: (key: string) => Promise<T>): Promise<T | null> {
    if (running.current) return null;
    running.current = true; setBusy(true); setError(null);
    if (intent.current?.signature !== signature) intent.current = { signature, key: crypto.randomUUID() };
    try { const result = await action(intent.current.key); intent.current = null; return result; }
    catch (caught) { setError(caught instanceof Error ? caught.message : "操作未完成，请刷新状态后重试"); return null; }
    finally { running.current = false; setBusy(false); }
  }
  return { busy, error, perform };
}
function draftFor(options: AgentTaskOptions, task?: AgentTaskDefinition): AgentTaskDraft {
  return { name: task?.name ?? "", prompt: task?.prompt ?? "", agentId: task?.agentId ?? options.agents.find((agent) => agent.ready)?.id ?? options.agents[0]?.id ?? "",
    cwd: task?.cwd ?? options.defaultCwd, dependencies: task?.dependencies, skills: task?.skills ?? [], model: task?.model ?? null, effort: task?.effort ?? null, permissionMode: task?.permissionMode ?? null,
    schedule: task?.schedule ?? "每天09:00", timezone: task?.timezone ?? options.timezone, catchUp: task?.catchUp ?? "once", notification: task?.notification ?? "result",
    target: task?.target ?? { channel: "local" }, enabled: task?.enabled ?? false, watch: task?.watch };
}
function ScheduleTimeline({ tasks, onSelect }: { tasks: AgentTaskDefinition[]; onSelect: (taskId: string) => void }) {
  const scheduled = tasks.flatMap(task => {
    const at = task.enabled && task.pendingReviewAttemptId === undefined && task.nextRunAt ? Date.parse(task.nextRunAt) : NaN;
    return Number.isFinite(at) ? [{ task, at }] : [];
  }).sort((a, b) => a.at - b.at);
  if (!scheduled.length) return null;
  const today = new Date().toDateString();
  return <section className="resource-schedule" aria-label="下次执行时间线">
    <header>
      <h2><Clock3 size={16}/>下次执行</h2>
      <span>每项取最近一次计划，按本机时间显示</span>
    </header>
    <ol>{scheduled.slice(0, 4).map(({task, at}) => {
      const date = new Date(at);
      const day = date.toDateString() === today ? "今天" : `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
      return <li key={task.id}>
        <button type="button" onClick={() => onSelect(task.id)} title={taskDate(task.nextRunAt)}>
          <i className="resource-signal" aria-hidden="true" />
          <time dateTime={task.nextRunAt ?? undefined}>
            {date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })}<span>{day}</span>
          </time>
          <strong>{task.name}</strong><span>{task.agentId}</span>
        </button>
      </li>;
    })}</ol>
  </section>;
}

function TaskOrganizer({items,revision,done}:{items:AgentTaskDefinition[];revision:string;done:()=>void}) {
  const [ask,dialog]=useDecision(),mutation=useTaskMutation();
  if(!items.length)return null;
  const locked=items.some(t=>t.activeAttemptId||t.pendingReviewAttemptId!==undefined||t.followup?.status==="waiting");
  const action=async(key:string,title:string)=>{
    if(key==="purge" && await ask({title:"永久删除任务？",detail:"该操作无法恢复，请核对任务名称。",danger:true,confirmLabel:"下一步"})===null)return;
    const detail=items.map(t=>t.name).join("、")+"。"+(key==="purge"?"将永久清除计划、任务运行记录及附件索引。保留独立会话、原文件和本机归档文件。":key==="restore"?"恢复后保持暂停，需手动启用。":"将停止后续调度，保留历史运行、附件和关联会话，可恢复。");
    if(await ask({title:title+" "+items.length+" 项任务？",detail,danger:key==="trash"||key==="purge",confirmLabel:title})===null)return;
    const result=await mutation.perform(key,()=>request<{ok:true}>("/v1/management/agent-tasks/organize",{method:"POST",headers:{"If-Match":revision},body:JSON.stringify({action:key,confirm:key==="purge"?items[0]?.id:undefined,items:items.map(({id,version})=>({id,version}))})}));
    if(result)done();
  };
  const commands=items[0]?.lifecycle?[["restore","恢复"]]:[["archive","归档"]];
  if(items.length===1&&items[0]?.lifecycle==="trash")commands.push(["purge","永久删除"]);
  if(items[0]?.lifecycle!=="trash")commands.push(["trash","移到回收站"]);
  return <div className="flex flex-wrap gap-2 items-center">{dialog}
    {commands.map(([key,title])=><Button key={key} variant="outline" size="sm" disabled={locked||mutation.busy} onClick={()=>void action(key!,title!)}>{title}</Button>)}
    {locked&&<small className="text-muted">请先结束运行或跟进，并核对未知结果。</small>}
    <TaskError message={mutation.error}/>
  </div>;
}

export function AgentTasksPage({ initial, onCount, onNotify, onOpenSession, navigation, onScheduleSettings, onDirtyChange }: {
  initial?: TaskLocation | null; onCount?: (count: number) => void; onNotify: Notify; onOpenSession: (id: string) => Promise<void>;
  navigation?: ReactNode; onScheduleSettings?: () => void; onDirtyChange?: (dirty: boolean) => void;
}) {
  const readPlans = useCallback(async () => ({...await api.agentTasks(), readAt: Date.now()}), []);
  const list = useTaskResource(readPlans), choices = useTaskResource(api.agentTaskOptions, false);
  const [view, setView] = useState<View>(() => initial ? initial.attemptId ? { kind: "attempt", id: initial.taskId, attemptId: initial.attemptId } : { kind: "task", id: initial.taskId } : { kind: "list" });
  const [query, setQuery] = useState("");
  const [folder,openFolder]=useState("当前"),[picked,pick]=useState<string[]>([]);
  const [manage,setManage]=useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [ask, decision] = useDecision();
  const toggle = useTaskMutation();
  async function switchPlan(task: AgentTaskDefinition) {
    if (!list.data || task.lifecycle || task.followup || task.pendingReviewAttemptId !== undefined || toggle.busy) return;
    const label = task.enabled ? "暂停" : "恢复";
    if (await ask({
      title: label + "未来调度？",
      detail: task.name + " · " + task.schedule + "（" + task.timezone + "）" +
        (task.enabled ? "。不影响正在运行的任务。" : "。按原设置运行，结果交付至" + destination(task.target) + "。"),
      confirmLabel: label + "调度",
    }) === null) return;
    const action = task.enabled ? "pause" : "resume";
    const result = await toggle.perform(action+":"+task.id+":"+task.version, key=>
      api.agentTaskAction(task.id,action,list.data!.revision,{version:task.version},key));
    await list.reload();
    if (result) onNotify(task.enabled ? "未来调度已暂停" : suspended ? "计划已启用，后台调度仍处于关闭状态" : "未来调度已恢复");
  }
  useEffect(()=>{
    if (view.kind !== "new" && view.kind !== "edit" && view.kind !== "copy") onDirtyChange?.(false);
  },[view.kind, onDirtyChange]);
  useEffect(() => {
    if (list.data) onCount?.(list.data.tasks.filter(t=>!t.lifecycle).length);
  }, [list.data, onCount]);
  const destination=(target:AgentTaskTarget)=>choices.data?.targets.find(t=>targetKey(t.target)===targetKey(target))?.label
    ?? (target.channel==="local"?"仅本地":target.channel==="feishu"?"飞书 · 名称待核实（尾号 "+target.chatId?.slice(-6)+"）":"Telegram");
  const scheduler = list.data?.scheduler;
  const suspended = scheduler?.enabled === false;
  const scheduleNote = suspended ? "调度已关闭" : scheduler?.maintenance ? "维护中" :
    !scheduler || list.error ? "调度状态待核对" : !scheduler.running ? "调度器未启动" :
    scheduler.lastError ? "最近检查失败" : "";
  const blocked = suspended || !!scheduler?.maintenance;
  const openAttempt = (id: string, attemptId: string) => setView({ kind: "attempt", id, attemptId });
  if(view.kind==="copy"&&choices.data&&list.data) return <AgentTaskEditor onDirtyChange={onDirtyChange} options={choices.data} revision={list.data.revision} copyFrom={view.task}
    onCancel={()=>setView({kind:"list"})} onSaved={task=>{void list.reload();openFolder("当前");setView({kind:"task",id:task.id})}}/>;
  if ((view.kind === "new" || view.kind === "edit") && choices.data && list.data) return <AgentTaskEditor onDirtyChange={onDirtyChange}
    key={view.kind === "edit" ? view.task.id : "new"} options={choices.data} revision={view.kind === "edit" ? view.revision : list.data.revision}
    task={view.kind === "edit" ? view.task : undefined} onCancel={() => setView(view.kind === "edit" ? { kind: "task", id: view.task.id } : { kind: "list" })}
    onSaved={(task) => { void list.reload(); setView({ kind: "task", id: task.id }); onNotify(task.enabled ? suspended ? "任务已保存，后台调度仍处于关闭状态" : "任务已保存，将按计划执行" : "任务已保存为暂停状态"); }} />;
  if (view.kind === "task") return <AgentTaskDetail destination={destination} onCopy={task=>setView({kind:"copy",task})} onOrganized={()=>{pick([]);void list.reload();setView({kind:"list"})}} suspended={blocked} maintenance={!!scheduler?.maintenance} scheduleNote={scheduleNote} key={view.id} id={view.id} onBack={() => setView({ kind: "list" })} onEdit={(task, revision) => setView({ kind: "edit", task, revision })}
    canEdit={Boolean(choices.data)} onNotify={onNotify} onAttempt={openAttempt} />;
  if (view.kind === "attempt") return <AgentTaskRun suspended={blocked} key={view.attemptId} id={view.id} attemptId={view.attemptId} onBack={() => setView({ kind: "task", id: view.id })}
    onNotify={onNotify} onAttempt={openAttempt} onOpenSession={onOpenSession} />;
  const search = query.trim().toLowerCase();
  const tasks=(list.data?.tasks??[]).filter(t=>{
    if(folder==="已归档")return t.lifecycle==="archived";
    if(folder==="回收站")return t.lifecycle==="trash";
    if(t.lifecycle)return false;
    if(folder==="运行中")return !!t.activeAttemptId;
    if(folder==="已结束")return t.followup?t.followup.status!=="waiting":t.enabled&&!t.activeAttemptId&&!t.nextRunAt;
    if(folder==="暂停")return !t.enabled&&(!t.followup||t.followup.status==="waiting");
    return true;
  });
  tasks.sort((a,b) => {
    const when = (t: AgentTaskDefinition) => t.enabled && t.nextRunAt ? Date.parse(t.nextRunAt) : Infinity;
    return when(a)-when(b);
  });
  const schedulerIssue = !!scheduleNote;
  function selectFolder(value: string) {
    openFolder(value);
    pick([]);
    setQuery("");
  }
  const filtered = search ? tasks.filter((task) => [task.name, task.agentId, choices.data?.agents.find(a=>a.id===task.agentId)?.name ?? "", destination(task.target), taskState(task,scheduleNote), task.watch ? watchLabels[task.watch.source] : ""].some((text) => text.toLowerCase().includes(search))) : tasks;
  const scheduling = scheduler && (
    <div className="resource-section-title cb-plan-scheduler" data-issue={!!schedulerIssue}>
      <details className="cb-schedule-summary" open={!!schedulerIssue}>
        <summary><Clock3 size={15}/>{suspended?"后台调度已关闭":scheduleNote || "调度正常"} <ChevronRight size={13}/></summary>
      <div className="text-xs leading-6 text-muted" role="status">
        <p className="resource-state" data-state={scheduler.maintenance || scheduler.enabled === false ? "pending" : scheduler.running ? "connected" : "disconnected"}>
          {scheduler.enabled === false ? "后台调度已关闭。可在配置中心的自动化调度中开启。" : scheduler.maintenance ? "服务正在维护，暂不触发新任务。" : scheduler.running ? "调度器已启动，每 15 秒检查计划。" : "调度器尚未启动，当前不会自动执行。"}
          {scheduler.lastCheckAt ? ` 上次检查 · ${taskDate(scheduler.lastCheckAt)}` : " 等待首次调度检查。"}
        </p>
        {scheduler.active !== undefined && scheduler.maxConcurrent !== undefined && <p>运行中 {scheduler.active} 项 · 后台并发上限 {scheduler.maxConcurrent} 项</p>}
        {scheduler.lastError && <p className="text-danger">最近调度检查未完成 · {scheduler.lastError}</p>}</div>
        {folder==="当前"&&!manage&&!schedulerIssue && !search &&
          <ScheduleTimeline tasks={tasks} onSelect={id => setView({kind:"task",id})}/>}
      </details>
      {!manage && filtered.length>0 && <Button variant="ghost" size="sm" onClick={()=>setManage(true)}>批量管理</Button>}
    </div>
  );
  return <section aria-label="Agent定时任务" className="resource-page resource-task-list flex min-h-0 flex-1 flex-col overflow-y-auto">
    <header className="resource-heading">
      <h1 className="font-brand text-xl font-normal tracking-tight text-ink">自动化任务</h1>
      <Button disabled={!choices.data || !list.data} onClick={() => setView({kind:"new"})} size="sm" variant="secondary"><Plus size={16}/>新建任务</Button>
    </header>
    {decision}
    <div className="resource-content grid gap-5">
      {navigation}
      <TaskError message={toggle.error}/><TaskError message={list.error} /><TaskError message={choices.error ? `任务列表仍可查看；新建和编辑所需的可选项未读到：${choices.error}` : null} />
      <div className="cb-plan-tools">
        <div className="resource-switcher" role="group" aria-label="任务状态">{folders.map(s=>
          <button key={s} type="button" aria-pressed={folder===s} onClick={()=>selectFolder(s)}>{s}</button>)}</div>
        <label className="cb-plan-search"><Search size={15} aria-hidden="true"/>
          <input aria-label="搜索定时任务" placeholder="搜索任务" type="search" value={query}
            onChange={e=>{setQuery(e.target.value);pick([]);}}/>
        </label>
        <div className="cb-plan-filter">
          <TaskSelect label="任务状态" options={folders.map(value=>({value,label:value}))} value={folder} onChange={selectFolder}/>
        </div>
        <Popover open={optionsOpen} onOpenChange={setOptionsOpen}>
          <PopoverTrigger asChild><Button aria-label="任务列表选项" size="icon" variant="outline"><MoreHorizontal size={18}/></Button></PopoverTrigger>
          <PopoverContent align="end" aria-label="任务列表选项" className="cb-plan-menu">
            <button type="button" onClick={()=>{setOptionsOpen(false);void list.reload();void choices.reload();}}><RefreshCw size={15}/>刷新定时任务</button>
            {onScheduleSettings && <button type="button" onClick={()=>{setOptionsOpen(false);onScheduleSettings();}}><Settings2 size={15}/>调度设置</button>}
            <button type="button" onClick={()=>{setOptionsOpen(false);setManage(!manage);pick([]);}}><ListChecks size={15}/>{manage?"完成管理":"批量管理"}</button>
          </PopoverContent>
        </Popover>
      </div>
      {manage&&list.data&&<div className="resource-panel resource-panel-body flex flex-wrap gap-3 items-center">
      <Button size="sm" variant="outline" onClick={()=>{setManage(false);pick([]);}}>完成管理</Button>
      <Button size="sm" variant="ghost" disabled={!filtered.length} onClick={()=>pick(picked.length?[]:filtered.slice(0,100).map(t=>t.id))}>{picked.length?"取消选择":filtered.length>100?"选择前 100 项":"全选当前结果"}</Button>
      <TaskOrganizer revision={list.data.revision} items={filtered.filter(t=>picked.includes(t.id))} done={()=>{pick([]);void list.reload()}}/></div>}
      {schedulerIssue && scheduling}
      {!list.data ? list.loading && <div role="status" aria-label="正在读取定时任务" className="resource-list cb-plan-list">
        {[1,2,3].map(i=><div className="cb-plan-row cb-plan-placeholder" key={i} aria-hidden="true"><span/><span/></div>)}
      </div> : !list.data.tasks.length ? <div className="resource-panel resource-empty"><CalendarClock className="size-6 text-muted" /><h2 className="text-base font-medium text-ink">还没有定时任务</h2><p className="text-sm text-muted">新任务默认暂停。创建后可以先运行一次，再决定是否启用。</p></div>
        : !filtered.length ? <div className="resource-panel resource-empty" role="status"><p>{search?"没有匹配的任务":folder==="回收站"?"回收站为空":folder==="当前"?"暂无当前任务":"暂无"+folder+"的任务"}</p>
          {search ? <Button onClick={()=>setQuery("")} variant="outline">清空搜索</Button> : folder!=="当前" && <Button onClick={()=>selectFolder("当前")} variant="outline">查看当前任务</Button>}</div>
        : <div className="resource-list cb-plan-list">{filtered.map(task => {
          const status = taskState(task, scheduleNote);
          const ended = task.parsedSchedule?.kind === "once" && (!task.nextRunAt && task.enabled ||
            Date.parse(task.parsedSchedule.at) <= (list.data?.readAt ?? 0));
          const canToggle = !ended && !task.lifecycle && !task.followup && task.pendingReviewAttemptId===undefined;
          const Icon = !task.enabled ? Pause : task.watch ? ListChecks : Clock3;
          const next = !schedulerIssue && task.enabled && !task.lifecycle && task.pendingReviewAttemptId === undefined &&
            task.nextRunAt && Number.isFinite(Date.parse(task.nextRunAt)) ? task.nextRunAt : null;
          const checked = picked.includes(task.id);
          const limitReached = picked.length>=100 && !checked;
          const selectTask = () => pick(checked ? picked.filter(id=>id!==task.id) : [...picked, task.id]);
          const openTask = () => setView({kind:"task",id:task.id});
          const summary = <>
              <span className="resource-icon"><Icon size={18}/></span>
              <span className="cb-plan-copy"><strong>{task.name}</strong>
                <small>{choices.data?.agents.find(a=>a.id===task.agentId)?.name || task.agentId}
                  <span className="cb-plan-rule"> · {task.watch ? watchLabels[task.watch.source] : task.parsedSchedule?.label || task.schedule}</span>
                  {task.target.channel!=="local" && <span> · {destination(task.target)}</span>}
                </small>
              </span>
              {next && <time dateTime={next} title={taskDate(next,task.timezone)+(task.timezone?" · "+task.timezone:"")}>下次 {taskDate(next,task.timezone,list.data!.readAt)}</time>}
              <span className="resource-state" data-routine={!!next && !task.watch && !task.activeAttemptId && !task.followup} data-state={taskSignal(task,schedulerIssue)}>{status}</span>
          </>;
          return <div key={task.id} className="cb-plan-row">
            {manage ? <label className="cb-plan-select">
              <input type="checkbox" aria-label={"选择 "+task.name} checked={checked} disabled={limitReached} onChange={selectTask}/>
              <span className="cb-plan-main">{summary}</span>
            </label> : <button type="button" className="cb-plan-main" onClick={openTask}>{summary}</button>}
            {canToggle && !manage && <button type="button" role="switch" aria-checked={task.enabled} disabled={toggle.busy || !!scheduler?.maintenance}
              className="cb-switch" title={task.enabled?"暂停未来调度":"恢复未来调度"} aria-label={"启用计划 "+task.name}
              onClick={()=>void switchPlan(task)}><span/></button>}
            {!manage && <Popover>
              <PopoverTrigger asChild><button type="button" className="cb-plan-more" aria-label={task.name+" · 管理任务"} title="更多操作">
                <MoreHorizontal size={18}/>
              </button></PopoverTrigger>
              <PopoverContent align="end" className="cb-plan-menu" aria-label={task.name+" 的操作"}>
                <button type="button" onClick={openTask}><ClipboardList size={15}/>查看运行记录</button>
                {!task.followup && !task.lifecycle && <button type="button" disabled={!choices.data}
                  onClick={()=>setView({kind:"edit",task,revision:list.data!.revision})}><Pencil size={15}/>编辑任务</button>}
                {!task.followup && <button type="button" disabled={!choices.data}
                  onClick={()=>setView({kind:"copy",task})}><Copy size={15}/>复制为新任务</button>}
              </PopoverContent>
            </Popover>}
          </div>;
        })}</div>}
      {!schedulerIssue && scheduling}
    </div>
  </section>;
}
export function AgentTaskEditor({ options, revision, task, copyFrom, onCancel, onSaved, onDirtyChange }: { onDirtyChange?: (dirty:boolean)=>void; copyFrom?:AgentTaskDefinition; options: AgentTaskOptions; revision: string; task?: AgentTaskDefinition; onCancel: () => void; onSaved: (task: AgentTaskDefinition) => void }) {
  const [draft, setDraft] = useState(() => copyFrom?{...draftFor(options,copyFrom),name:copyFrom.name+" 副本",enabled:false,target:{channel:"local" as const}}:draftFor(options, task)), [preview, setPreview] = useState<TaskPreflight | null>(null);
  const [ask, dialog] = useDecision();
  const [initialDraft] = useState(draft);
  const modified = JSON.stringify(draft)!==JSON.stringify(initialDraft);
  useEffect(()=>onDirtyChange?.(modified),[modified,onDirtyChange]);
  async function cancelEdit() {
    if (modified && await ask({ title:"放弃本次任务修改？", detail:"返回后会丢弃尚未保存的修改，现有计划不会改变。",
      confirmLabel:"放弃修改",cancelLabel:"继续编辑",danger:true })===null) return;
    onCancel();
  }
  const alternate = useRef<Pick<AgentTaskDraft, "schedule" | "watch">>({
    schedule: task?.parsedSchedule.kind === "interval" ? task.schedule : "每30分钟",
    watch: task?.watch ? undefined : { source: "git_head" },
  });
  const [openedRevision] = useState(revision), [openedTask] = useState(task);
  const mutation = useTaskMutation();
  const change = (patch: Partial<AgentTaskDraft>) => { setDraft((current) => ({ ...current, ...patch })); setPreview(null); };
  function switchMode() {
    const next = alternate.current;
    alternate.current = { schedule: draft.schedule, watch: draft.watch };
    change(next);
  }
  const targetOptions = options.targets.map((choice) => ({ value: targetKey(choice.target), label: choice.label }));
  if (!targetOptions.some((choice) => choice.value === targetKey(draft.target))) targetOptions.push({ value: targetKey(draft.target), label: `${draft.target.channel} · ${draft.target.chatId ?? ""}（当前不可用）` });
  async function check() {
    const result = await mutation.perform(`check:${JSON.stringify(draft)}`, () => api.preflightAgentTask(draft, openedRevision, openedTask?.id)); if (result) setPreview(result);
  }
  async function save() {
    const result = await mutation.perform(`save:${JSON.stringify(draft)}`, (key) => api.saveAgentTask(draft, openedRevision, key, openedTask)); if (result) onSaved(result.task);
  }
  return <section aria-label="编辑Agent定时任务" className="resource-page min-h-0 flex-1 overflow-y-auto"><div className="resource-content resource-detail resource-editor grid gap-5">
    {dialog}<div><Button className="mb-2" disabled={mutation.busy} onClick={()=>void cancelEdit()} size="sm" variant="ghost"><ArrowLeft className="mr-1.5 size-4" />返回</Button><h1 className="font-brand text-xl font-normal text-ink">{task ? "编辑定时任务" : "新建定时任务"}</h1><p className="mt-2 text-sm leading-6 text-muted">每次运行使用独立会话，沿用 Agent 的权限设置。可先预览运行时间，再决定是否启用。</p></div>
    <form aria-label="定时任务设置" className="resource-builder" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <section className="resource-panel resource-panel-body resource-builder-body">
        <h2><ClipboardList/>任务内容</h2>
      <div className="grid gap-2">
        <div className="resource-switcher" role="group" aria-label="触发方式">
          <button type="button" aria-pressed={!draft.watch} disabled={mutation.busy} onClick={()=>{ if (draft.watch) switchMode(); }}>按时执行</button>
          <button type="button" aria-pressed={!!draft.watch} disabled={mutation.busy} onClick={()=>{ if (!draft.watch) switchMode(); }}>条件监控</button>
        </div>
        <p className="text-xs leading-5 text-muted">{draft.watch
          ? "定期检查项目根目录的 Git HEAD。首次采样后，提交变化时触发分析。不会拉取远端代码或监控未提交的修改。"
          : "每次到达计划时间时调用 Agent。支持单次和重复执行。"}</p>
      </div>
      <TaskField label="任务名称"><input aria-label="任务名称" className={taskInputClass} disabled={mutation.busy} maxLength={100} onChange={(event) => change({ name: event.target.value })} required value={draft.name} /></TaskField>
      <TaskField hint="写清输入、要做的事和完成标准。业务规则继续引用现有Skill。" label="执行指令"><textarea aria-label="执行指令" className={`${taskInputClass} min-h-32 resize-y leading-6`} disabled={mutation.busy} maxLength={64000} onChange={(event) => change({ prompt: event.target.value })} required value={draft.prompt} /></TaskField>
      <div className="grid min-w-0 grid-cols-1 gap-5 sm:grid-cols-2"><TaskField label="执行Agent"><TaskSelect disabled={mutation.busy} label="执行Agent" onChange={(agentId) => change({ agentId })} options={options.agents.map((agent) => ({ value: agent.id, label: `${agent.name}${agent.ready ? "" : "（尚未就绪）"}` }))} value={draft.agentId} /></TaskField>
        <TaskField hint="须为Runner可以访问的绝对目录。" label="项目目录"><input aria-label="项目目录" className={taskInputClass} disabled={mutation.busy} onChange={(event) => change({ cwd: event.target.value })} required spellCheck={false} value={draft.cwd} /></TaskField></div>
      <details className="resource-disclosure" open={Boolean(task?.dependencies || task?.skills.length)}>
        <summary>工具与 Skill<span>已选 {draft.skills.length} 个 Skill</span></summary>
        <div className="grid min-w-0 gap-5">
      <div className="grid min-w-0 gap-5 sm:grid-cols-2">
        {(["cli", "mcp"] as const).map(kind => {
          const label = kind === "cli" ? "CLI 命令" : "MCP 服务";
          return <TaskField key={kind} label={label} hint={kind === "mcp" ? "可选，目前仅支持 codebridge-internal。填写其他服务将阻止启用或运行。" : "可选，最多 20 项。只填名称，多个用逗号分隔。"}>
            <input aria-label={label} className={taskInputClass} disabled={mutation.busy} defaultValue={draft.dependencies?.[kind]?.join(", ")} spellCheck={false} onChange={event => {
              const names = event.target.value.split(/[,，]/).map(name => name.trim()).filter(Boolean);
              const dependencies = { ...draft.dependencies };
              if (names.length) dependencies[kind] = names;
              else delete dependencies[kind];
              change({ dependencies: Object.keys(dependencies).length ? dependencies : undefined });
            }} />
          </TaskField>;
        })}
      </div>
      {options.skills.length > 0 && <fieldset className="grid gap-2"><legend className="mb-2 text-sm font-medium text-ink">本次使用的已有Skill（可选）</legend><div className="grid max-h-52 auto-rows-max gap-2 overflow-y-auto">{options.skills.filter((skill) => skill.agentIds.includes(draft.agentId) || draft.skills.includes(skill.id)).map((skill) => <label className="flex min-h-10 items-start gap-3 text-sm text-ink" key={skill.id}><input aria-label={`使用Skill ${skill.name}`} checked={draft.skills.includes(skill.id)} className="mt-1" disabled={mutation.busy} onChange={(event) => change({ skills: event.target.checked ? [...draft.skills, skill.id] : draft.skills.filter((id) => id !== skill.id) })} type="checkbox" /><span className="min-w-0"><span className="block font-medium">{skill.name}{!skill.agentIds.includes(draft.agentId) ? "（未对当前Agent启用）" : ""}</span><span className="mt-1 block text-xs leading-5 text-muted">{skill.description}</span></span></label>)}</div></fieldset>}
        </div>
      </details>
      </section>
      <section className="resource-panel resource-panel-body resource-builder-body">
        <h2><Clock3/>调度与通知</h2>
      <div className="grid min-w-0 grid-cols-1 gap-5 sm:grid-cols-2"><TaskField hint={draft.watch?"使用间隔计划，例如每 30 分钟填写「每30分钟」。":"支持自然时间、ISO 时间戳或五段 Cron 表达式。"} label={draft.watch?"基础检查间隔":"执行时间"}><input aria-label={draft.watch?"基础检查间隔":"执行时间"} className={taskInputClass} disabled={mutation.busy} onChange={(event) => change({ schedule: event.target.value })} required spellCheck={false} value={draft.schedule} /></TaskField>
        <TaskField hint="使用IANA时区，例如Asia/Shanghai。预览和执行使用同一时区。" label="时区"><input aria-label="时区" className={taskInputClass} disabled={mutation.busy} onChange={(event) => change({ timezone: event.target.value })} required spellCheck={false} value={draft.timezone} /></TaskField></div>
      <div className="resource-presets" aria-label="常用时间">
        {(draft.watch ? ["每5分钟", "每15分钟", "每30分钟", "每1小时"] : ["每天09:00", "工作日09:30", "每30分钟", "30分钟后"]).map(schedule => <button key={schedule} type="button" disabled={mutation.busy} aria-pressed={draft.schedule === schedule} onClick={() => change({ schedule })}>{schedule}</button>)}
      </div>
      {draft.watch && <div className="grid min-w-0 gap-5 sm:grid-cols-2">
        <TaskField label="最大检查间隔（分钟）" hint="留空使用固定间隔。设置上限后，无变化时检查间隔逐次翻倍，有变化时恢复基础间隔。上限须不小于基础间隔。">
          <input className={taskInputClass} aria-label="最大检查间隔" type="number" min={1} max={525600} step={1} placeholder="固定间隔"
            disabled={mutation.busy} value={draft.watch.maxIntervalMinutes ?? ""} onChange={event => change({
              watch:{...draft.watch!,maxIntervalMinutes:event.target.value ? event.target.valueAsNumber : undefined},
            })}/>
        </TaskField>
        <label className="resource-setting self-start"><input type="checkbox" aria-label="首次仅记录基线" disabled={mutation.busy}
          checked={!!draft.watch.skipInitial} onChange={event => change({ watch:{...draft.watch!,skipInitial:event.target.checked} })}/>
          <span>首次仅记录基线<span className="mt-1 block text-xs leading-5 text-muted">勾选后，第一次采样不调用 Agent。</span></span>
        </label>
      </div>}
      <div className="grid min-w-0 grid-cols-1 gap-5 sm:grid-cols-2"><TaskField hint="只决定服务停止期间错过的时间；多个错过周期不会逐个积压执行。" label="错过执行时间"><TaskSelect disabled={mutation.busy} label="错过执行时间" onChange={(catchUp) => change({ catchUp: catchUp as "once" | "skip" })} options={[{ value: "once", label: "恢复后合并补一次" }, { value: "skip", label: "跳过错过的计划" }]} value={draft.catchUp} /></TaskField>
        <TaskField hint="控制网关自动发送的运行反馈；Skill或脚本主动发送的业务内容仍按其原规则执行。" label="通知方式"><TaskSelect disabled={mutation.busy} label="通知方式" onChange={(notification) => change({ notification: notification as AgentTaskDraft["notification"] })} options={[{ value: "result", label: "仅最终结果" }, { value: "errors", label: "仅异常通知" }, { value: "progress", label: "开始、关键进度与结果" }]} value={draft.notification} /></TaskField></div>
      <TaskField hint="审批请求始终可见。发送失败可补发已保存结果，无需重新调用Agent。" label="结果发送到"><TaskSelect disabled={mutation.busy} label="结果发送到" onChange={(value) => { const selected = options.targets.find((choice) => targetKey(choice.target) === value); if (selected) change({ target: selected.target }); }} options={targetOptions} value={targetKey(draft.target)} /></TaskField>
      </section>
      <details className="resource-disclosure"><summary>模型、权限和话题设置（可选）</summary><div className="grid gap-5 sm:grid-cols-2">
        <TaskField hint="留空沿用Agent配置；不会更改其他会话。" label="模型"><input aria-label="任务模型" className={taskInputClass} disabled={mutation.busy} onChange={(event) => change({ model: event.target.value || null })} value={draft.model ?? ""} /></TaskField>
        <TaskField label="推理强度"><TaskSelect disabled={mutation.busy} label="推理强度" onChange={(effort) => change({ effort: effort || null })} options={[{ value: "", label: "沿用Agent配置" }, ...["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].map((value) => ({ value, label: value }))]} value={draft.effort ?? ""} /></TaskField>
        <TaskField hint="留空沿用Agent配置。填写当前Agent实际支持的模式，任务不会自动批准权限请求。" label="权限模式"><input aria-label="任务权限模式" className={taskInputClass} disabled={mutation.busy} onChange={(event) => change({ permissionMode: event.target.value || null })} value={draft.permissionMode ?? ""} /></TaskField>
        {draft.target.channel !== "local" && <TaskField hint={draft.target.channel === "feishu" ? "可填写已有飞书话题根消息ID，留空发送到群。" : "可填写已有Telegram话题编号，留空发送到聊天。"} label="目标话题"><input aria-label="目标话题" className={taskInputClass} disabled={mutation.busy} onChange={(event) => change({ target: { ...draft.target, topicId: event.target.value || undefined } })} value={draft.target.topicId ?? ""} /></TaskField>}
      </div></details>
      <label className="resource-setting"><input aria-label="启用未来调度" checked={draft.enabled} className="mt-1" disabled={mutation.busy || openedTask?.pendingReviewAttemptId !== undefined} onChange={(event) => change({ enabled: event.target.checked })} type="checkbox" /><span>保存后启用未来调度<span className="mt-1 block text-xs leading-5 text-muted">{openedTask?.pendingReviewAttemptId !== undefined ? "请返回任务详情核对上次结果，再恢复调度。" : "新任务默认暂停，可保存后先运行一次验证。"}</span></span></label>
      {preview && <section aria-label="运行前检查" className="resource-panel resource-panel-body resource-checks"><h2><ListChecks/>{preview.valid ? "运行前检查通过" : "还有项目需要处理"}</h2><ul className="grid gap-2">{preview.checks.map((check) => <li className={`flex items-start gap-2 text-sm leading-6 ${check.ok ? "text-ink-soft" : "text-danger"}`} key={check.name}>{check.ok && <Check className="mt-1 size-4 shrink-0 text-success" />}<span>{check.name}：{check.message}</span></li>)}</ul><div className="grid gap-1 text-xs leading-6 text-muted"><p>接下来{preview.nextRuns.length}次计划时间 · {draft.timezone}</p>{preview.nextRuns.map((at) => <time dateTime={at} key={at}>{taskDate(at, draft.timezone)}</time>)}</div><p className="text-xs text-muted">本次检查没有运行Agent或发送消息。执行时会再次检查。</p></section>}
      {draft.watch && preview && <p className="text-xs leading-5 text-muted">预览按基础间隔估算检查时间。实际分析取决于检查结果，动态间隔会调整后续检查时间。</p>}
      <div className="resource-sticky-actions"><TaskError message={mutation.error} />
        <div className="flex flex-wrap gap-2"><Button disabled={mutation.busy || !draft.agentId} type="submit" variant="secondary"><Save className="mr-1.5 size-4" />{mutation.busy ? "处理中…" : "保存定时任务"}</Button><Button disabled={mutation.busy || !draft.name.trim() || !draft.prompt.trim() || !draft.cwd.trim()} onClick={() => void check()} type="button" variant="outline"><Check className="mr-1.5 size-4" />检查并预览</Button><Button disabled={mutation.busy} onClick={()=>void cancelEdit()} title="取消编辑" type="button" variant="ghost">取消</Button></div></div>
    </form>
  </div></section>;
}
function AgentTaskDetail({ destination,id, onBack, onEdit, onAttempt, onNotify, canEdit, suspended, maintenance, scheduleNote, onCopy,onOrganized }: {destination:(t:AgentTaskTarget)=>string; onCopy:(task:AgentTaskDefinition)=>void;onOrganized:()=>void;suspended: boolean; maintenance:boolean; scheduleNote: string; id: string; onBack: () => void; onEdit: (task: AgentTaskDefinition, revision: string) => void; onAttempt: (id: string, attemptId: string) => void; onNotify: Notify; canEdit: boolean }) {
  const [offset, setOffset] = useState(0), [acknowledgedId, setAcknowledgedId] = useState<string>();
  const loader = useCallback(async () => ({ ...await api.agentTask(id, offset), checkedAt: Date.now() }), [id, offset]), resource = useTaskResource(loader), mutation = useTaskMutation();
  const data = resource.data, task = data?.task;
  async function act(action: "pause" | "resume" | "run", requestedAt?: number) {
    if (!data) return;
    if (data.task.followup && (data.task.followup.status !== "waiting" || action === "run" || (action === "resume" && (!canResumeFollowup || !acknowledged)))) return;
    if (action === "resume" && data.task.followup && (!requestedAt || Date.parse(data.task.followup.deadlineAt) <= requestedAt)) {
      onNotify("跟进已到截止时间，无法恢复", "error");
      await resource.reload();
      return;
    }
    const result = await mutation.perform(`${action}:${data.task.version}:${reviewId ?? ""}`, (key) => api.agentTaskAction(id, action, data.revision, { version: data.task.version, ...(action !== "pause" && acknowledged ? { acknowledgedAttemptId: reviewId } : {}) }, key));
    if (!result) return;
    if (result.attempt) onAttempt(id, result.attempt.id); else { await resource.reload(); onNotify(action === "pause" ? data.task.followup ? "跟进已停止，不再查询或自动提醒" : "未来调度已暂停，进行中的任务继续运行" : data.task.followup ? "已按原截止时间恢复跟进" : "未来调度已恢复"); }
  }
  const unknown = task?.pendingReviewAttemptId !== undefined;
  const reviewId = task?.pendingReviewAttemptId;
  const completedReview = reviewId && data?.runs.find(row=>row.id===reviewId)?.status==="succeeded";
  const acknowledged = Boolean(reviewId && acknowledgedId === reviewId);
  const followup = task?.followup;
  const canResumeFollowup = followup?.status === "waiting" && !task?.enabled && !task?.activeAttemptId && Boolean(reviewId) && data && Date.parse(followup.deadlineAt) > data.checkedAt;
  const coverage = data?.coverage;
  const status = task && taskState(task,scheduleNote);
  return <section aria-label="定时任务详情" className="resource-page min-h-0 flex-1 overflow-y-auto">
    <div className="resource-content resource-detail grid gap-5">
      <header>
        <div className="mb-3 flex items-center justify-between">
          <Button onClick={onBack} size="sm" variant="ghost"><ArrowLeft size={15}/>所有定时任务</Button>
          <Button aria-label="刷新任务详情" onClick={()=>void resource.reload()} size="sm" variant="ghost"><RefreshCw size={16}/></Button>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <h1 className="min-w-0 break-words text-xl font-semibold text-ink">{task?.name ?? "定时任务详情"}</h1>
          {task && <span className="resource-state" data-state={task.lifecycle?"paused":taskSignal(task,!!scheduleNote)}>{status}</span>}
        </div>
      </header>
      <TaskError message={resource.error ?? mutation.error} />
    {!data ? <p className="text-sm text-muted" role="status">{resource.loading ? "正在读取任务…" : "任务尚未读到，请刷新后重试。"}</p> : <>
      <div className="resource-toolbar">
        {!data.task.lifecycle&&<>
        <Button disabled={suspended || mutation.busy || Boolean(data.task.activeAttemptId || followup) || (unknown && !acknowledged)} onClick={() => void act("run")} size="sm" variant="secondary"><Play className="mr-1.5 size-4" />运行一次</Button>
        <Button disabled={mutation.busy || !canEdit || Boolean(followup)} onClick={() => onEdit(data.task, data.revision)} size="sm" variant="outline"><Pencil className="mr-1.5 size-4" />编辑任务</Button>
        {followup ? <>
          {canResumeFollowup && <Button disabled={mutation.busy || !acknowledged} onClick={() => void act("resume", Date.now())} size="sm" variant="outline"><Play className="mr-1.5 size-4" />恢复跟进</Button>}
          <Button disabled={mutation.busy || followup.status !== "waiting"} onClick={() => void act("pause")} size="sm" variant="outline"><Pause className="mr-1.5 size-4" />{followup.status === "waiting" ? "停止跟进" : "已结束"}</Button>
        </> : !data.task.enabled && <Button disabled={maintenance || mutation.busy || (unknown && !acknowledged)} onClick={() => void act("resume")} size="sm" variant="outline"><Play className="mr-1.5 size-4" />恢复未来调度</Button>}
        </>}
        <details className="cb-plan-actions">
          <summary><MoreHorizontal size={16}/>更多操作</summary>
          <div className="flex flex-wrap gap-2">
            {!followup && !data.task.lifecycle && data.task.enabled &&
              <Button disabled={maintenance || mutation.busy} onClick={()=>void act("pause")} size="sm" variant="outline"><Pause size={15}/>暂停未来调度</Button>}
            {!followup&&<Button size="sm" variant="outline" disabled={!canEdit} onClick={()=>onCopy(data.task)}>复制为新任务</Button>}
            <TaskOrganizer items={[data.task]} revision={data.revision} done={onOrganized}/>
          </div>
        </details>
      </div>
      {suspended && <p className="text-sm leading-6 text-muted" role="status">{status===scheduleNote ? "" : scheduleNote+"，"}暂时无法启动新任务，仍可查看历史记录。</p>}
      {data.task.pausedReason && <p className="text-sm leading-6 text-muted">{completedReview ?
        "上次运行已完成，实际效果仍需核对。调度已暂停，请先查看运行记录。" : data.task.pausedReason}</p>}
      {data.task.watch && <section aria-label="条件监控" className="resource-report text-sm leading-6">
        <h2><Clock3/>条件监控 · {watchLabels[data.task.watch.source]}</h2>
        <p>{data.task.watch.skipInitial ? "首次只记录基线" : "首次即分析"} · {data.task.watch.maxIntervalMinutes
          ? "无变化时逐次延长间隔，最长 "+data.task.watch.maxIntervalMinutes+" 分钟" : "按固定间隔检查"}</p>
        {data.task.watchState ? <p>最近检查 {taskDate(data.task.watchState.lastCheckedAt,data.task.timezone)} · 当前间隔 {data.task.watchState.intervalMinutes} 分钟 · 连续失败 {data.task.watchState.failures} 次</p>
          : <p className="text-muted">尚未完成首次检查。</p>}
        {coverage?.probes && <p>触发分析 {coverage.probes.changed} 次 · 未触发分析 {coverage.probes.unchanged} 次 · 读取失败 {coverage.probes.errors} 次</p>}
        {!followup&&<p className="text-xs text-muted">手动运行或重试会直接调用 Agent，无需等待变化。</p>}
      </section>}
      {followup && <section aria-label="有界跟进" className="resource-panel resource-panel-body grid gap-2 break-words text-sm leading-6 text-ink">
        <h2 className="font-medium">持续跟进 · {taskState(data.task,scheduleNote)}</h2>
        {followup.condition && <p>完成条件：{followup.condition}</p>}
        {followup.lastObservedAt && <p>上次观察：{taskDate(followup.lastObservedAt, data.task.timezone)}</p>}
        {followup.checkpoint && <p>检查点：{followup.checkpoint}</p>}
        <p>截止时间：{taskDate(followup.deadlineAt, data.task.timezone)}</p><p>默认通知：{followup.defaultRecipientIds.length ? followup.defaultRecipientIds.map(id => followup.recipients.find(r => r.id === id)?.name ?? (id === followup.origin.creatorId ? "原发起人" : "原定负责人")).join("、") : "不 @ 任何人"}</p><p>可选通知对象：{followup.recipients.map(r => r.name).join("、") || "未指定"}。被通知人不因此获得管理或审批权限。</p>{followup.lastSummary && <p className="whitespace-pre-wrap">{followup.lastSummary}</p>}<p className="text-xs text-muted">来源、截止时间和通知范围固定；结束后不会补跑查询。需要继续时请在原会话重新发起。</p></section>}
      {followup && coverage && <section aria-label="观察覆盖" className="resource-report text-sm leading-6">
        <h2><ListChecks/>观察覆盖</h2>
        <p>已到计划时间 {coverage.planned} 次 · 有效观察 {coverage.observed} 次 · 跳过 {coverage.skipped} 次 · 失败、取消或中断 {coverage.failed} 次</p>
        <p>最近覆盖至 {taskDate(coverage.coveredThrough, data.task.timezone)} · {data.task.timezone}</p>
        {coverage.sources?.map(source => <details key={source.source} className="resource-disclosure">
          <summary>{source.source}<span>有效观察 {source.observed} 次 · 缺口 {source.gaps.length} 段</span></summary>
          <div>
            <p>{source.coveredThrough ? "最近覆盖至 "+taskDate(source.coveredThrough,data.task.timezone) : "暂无已核实的覆盖区间。"}</p>
            <ul className="max-h-56 overflow-y-auto text-muted">{source.gaps.map(gap =>
              <li key={gap.from}>缺少证据 · {taskDate(gap.from,data.task.timezone)} 至 {taskDate(gap.through,data.task.timezone)}</li>)}</ul>
          </div>
        </details>)}
        {coverage.gaps.length ? <details className="resource-disclosure">
          <summary>有 {coverage.gaps.length} 段时间缺少覆盖证据</summary>
          <ul className="max-h-56 overflow-y-auto px-4 pb-4">{coverage.gaps.map(gap => <li key={gap.from}>{taskDate(gap.from, data.task.timezone)} 至 {taskDate(gap.through, data.task.timezone)}</li>)}</ul>
        </details> : <p className="text-muted">{coverage.coveredThrough ? "当前未发现覆盖缺口。" : "暂无已核实的覆盖区间。"}</p>}
      </section>}
      {unknown && <div className="grid gap-2">
        {reviewId && <Button className="justify-self-start" onClick={() => onAttempt(id, reviewId)} size="sm" variant="outline">查看待核对的运行</Button>}
        {followup && !canResumeFollowup ? <p className="resource-confirm">本次跟进无法恢复。请核对实际结果，需要继续时在原话题重新发起。</p> :
          <label className="resource-confirm break-all"><input aria-label="已核对上次执行结果" checked={acknowledged} disabled={!reviewId || mutation.busy} className="mt-1" onChange={(event) => setAcknowledgedId(event.target.checked ? reviewId! : undefined)} type="checkbox" />{reviewId ? `我已核对上次运行的实际结果，${followup ? "确认按原截止时间恢复跟进，不重跑上次任务。" : "仍要恢复或重新执行。"}` : "原运行记录缺失，任务保持暂停。请先核对实际结果，再决定是否新建计划。"}</label>}
      </div>}
      <dl className="resource-facts"><div><dt className="text-muted">执行计划</dt><dd className="mt-1 text-ink">{data.task.parsedSchedule.kind === "once" ? `仅一次：${taskDate(data.task.parsedSchedule.at, data.task.timezone)}` : data.task.parsedSchedule.label} · {data.task.timezone}</dd></div><div><dt className="text-muted">下次执行</dt><dd className="mt-1 text-ink">{unknown || !data.task.enabled || data.task.lifecycle || suspended ? "—" : scheduleNote || taskDate(data.task.nextRunAt, data.task.timezone)}</dd></div><div><dt className="text-muted">执行 Agent</dt><dd className="mt-1 text-ink">{data.task.agentId}{data.task.model ? ` · ${data.task.model}` : ""}</dd></div><div><dt className="text-muted">结果目标</dt><dd className="mt-1 break-words text-ink">{destination(data.task.target)}{data.task.target.chatId&&<details><summary>目标编号</summary>{data.task.target.chatId}</details>}</dd></div><div className="sm:col-span-2"><dt className="text-muted">项目目录</dt><dd className="mt-1 break-all font-mono text-xs text-ink">{data.task.cwd}</dd></div></dl>
      <details className="resource-disclosure"><summary>执行指令与运行设置</summary><div><p className="mt-3 whitespace-pre-wrap break-words text-sm leading-6 text-ink-soft">{data.task.prompt}</p><p className="mt-3 text-xs leading-6 text-muted">通知：{{ result: "仅最终结果", errors: "仅异常通知", progress: "开始、关键进度与结果" }[data.task.notification]}；错过时间：{data.task.catchUp === "once" ? "合并补一次" : "跳过"}；Skill：{data.task.skills.join("、") || "未额外指定"}{data.task.dependencies?.cli?.length ? `；CLI：${data.task.dependencies.cli.join("、")}` : ""}{data.task.dependencies?.mcp?.length ? `；MCP：${data.task.dependencies.mcp.join("、")}` : ""}</p></div></details>
      <div className="mt-2 flex items-center justify-between gap-3"><h2 className="text-base font-medium text-ink">运行记录</h2><span className="text-xs text-muted">共{data.total}次</span></div>
      <div className="resource-list resource-history divide-y divide-line">{data.runs.map((run) => <button data-outcome={run.status} className="grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-4 py-4 text-left hover:bg-surface-soft focus-visible:outline focus-visible:outline-2 focus-visible:outline-muted" key={run.id} onClick={() => onAttempt(id, run.id)} type="button"><span className="min-w-0"><span className="block text-sm font-medium text-ink">{taskStatusLabels[run.status]} · {run.status === "skipped" ? "未执行" : `实际开始 ${taskDate(run.startedAt, run.definition.timezone)}`}</span><span className="mt-1 block text-xs leading-5 text-muted">{{ scheduled: `计划 ${taskDate(run.scheduledAt, run.definition.timezone)}`, manual: "手动运行", retry: "重新执行" }[run.trigger]} · {taskDeliveryLabels[run.deliveryState]}{run.reason && <span className="mt-1 block break-words">{run.reason}</span>}</span></span><ChevronRight className="size-4 text-muted" /></button>)}{!data.runs.length && <p className="resource-empty text-sm text-muted"><CalendarClock/>{offset>0?"这一页没有运行记录。":"尚未运行。"}
        {!offset && !followup && !unknown && !data.task.lifecycle && !scheduleNote &&
          (data.task.enabled && data.task.nextRunAt ? "下次计划为 "+taskDate(data.task.nextRunAt,data.task.timezone)+"。" :
            !data.task.enabled && "计划已暂停，可以先运行一次。")}</p>}</div>
      {(offset > 0 || data.nextOffset !== null) && <div className="flex gap-2"><Button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 20))} size="sm" variant="outline">上一页</Button><Button disabled={data.nextOffset === null} onClick={() => setOffset(data.nextOffset!)} size="sm" variant="outline">下一页</Button></div>}
    </>}
  </div></section>;
}
function AgentTaskRun({ id, attemptId, onBack, onAttempt, onOpenSession, onNotify, suspended }: { suspended: boolean; id: string; attemptId: string; onBack: () => void; onAttempt: (id: string, attemptId: string) => void; onOpenSession: (id: string) => Promise<void>; onNotify: Notify }) {
  const loader = useCallback(async () => { const [detail, task] = await Promise.all([api.agentTaskAttempt(id, attemptId), api.agentTask(id)]); return { ...detail, currentTask: task.task }; }, [id, attemptId]);
  const resource = useTaskResource(loader), mutation = useTaskMutation(), [acknowledgedId, setAcknowledgedId] = useState<string>();
  const data = resource.data, run = data?.attempt;
  const terminal = Boolean(run && ["succeeded", "failed", "cancelled", "interrupted", ...(run.definition.followup ? ["skipped"] : [])].includes(run.status));
  const pending = data?.currentTask.pendingReviewAttemptId;
  const reviewId = pending === undefined || pending === run?.id ? run?.id : undefined;
  const unknown = run?.outcomeUncertain || run?.status === "interrupted" || pending !== undefined;
  const acknowledged = Boolean(reviewId && acknowledgedId === reviewId);
  const canAcknowledge = terminal && (run?.deliveryState === "failed" || run?.deliveryState === "unknown");
  async function recover(action: "retry" | "resend" | "acknowledge") {
    if (!data) return;
    const result = await mutation.perform(`${action}:${attemptId}:${data.currentTask.version}`, (key) => api.agentTaskAction(id, action, data.revision, { version: data.currentTask.version, ...(action === "retry" && acknowledged ? { acknowledgedAttemptId: reviewId } : {}) }, key, attemptId));
    if (!result) return;
    if (action === "retry" && result.attempt) onAttempt(id, result.attempt.id); else { await resource.reload(); onNotify(action === "acknowledge" ? "已确认无需补发，没有发送消息或重新执行" : "补发请求已处理，请查看通知状态；没有重新执行任务"); }
  }
  async function download(fileId: string, name: string) {
    const result = await mutation.perform(`download:${fileId}`, async () => { await api.downloadTaskFile(fileId, name); return true; });
    if (result) onNotify("结果文件已交给浏览器下载");
  }
  return <section aria-label="任务运行详情" className="resource-page min-h-0 flex-1 overflow-y-auto"><div className="resource-content resource-detail grid gap-5"><div><Button className="mb-2" onClick={onBack} size="sm" variant="ghost"><ArrowLeft className="mr-1.5 size-4" />返回任务</Button><h1 className="break-words font-brand text-xl font-normal text-ink">{run?.definition.name ?? "运行详情"}</h1><p className="mt-2 text-sm text-muted">{run ? taskStatusLabels[run.status] : "正在读取运行记录…"}</p></div><TaskError message={resource.error ?? mutation.error} />
    {data && <>
      <div className="resource-toolbar">{data.sessionAvailable && <Button disabled={mutation.busy} onClick={() => void onOpenSession(data.attempt.sessionId)} size="sm" variant="secondary"><ArrowUpRight className="mr-1.5 size-4" />进入会话处理</Button>}
        <Button disabled={suspended || !!data.currentTask.lifecycle || mutation.busy || !terminal || Boolean(data.currentTask.followup) || Boolean(data.currentTask.activeAttemptId) || Boolean(unknown && !acknowledged)} onClick={() => void recover("retry")} size="sm" variant="outline"><RotateCcw className="mr-1.5 size-4" />重新执行这次</Button>
        <Button disabled={mutation.busy || !terminal || data.noticeExpired || data.attempt.deliveryState === "pending" || data.attempt.definition.target.channel === "local" || Boolean(data.attempt.definition.followup && !data.notices.some(n => n.kind === "result" || n.kind === "progress"))} onClick={() => void recover("resend")} size="sm" variant="outline"><Send className="mr-1.5 size-4" />仅补发已有结果</Button>{canAcknowledge && <Button disabled={mutation.busy} onClick={() => void recover("acknowledge")} size="sm" variant="outline"><Check className="mr-1.5 size-4" />确认无需补发</Button>}<Button aria-label="刷新运行详情" onClick={() => void resource.reload()} size="sm" variant="ghost"><RefreshCw className="size-4" /></Button></div>
      {data.noticeExpired && <p role="status">跟进状态已经改变，这条旧通知不能再补发。{canAcknowledge && "核对原记录后可确认无需补发。"}</p>}
      {suspended && <p className="text-sm text-muted" role="status">当前未开放任务执行，暂时无法重跑。</p>}
      <p className="text-xs leading-5 text-muted">{data.currentTask.followup ? "跟进不能重跑。请返回任务查看能否恢复未来的跟进。" : "重新执行会使用本次记录的参数创建新会话。"}仅补发发送已保存的结论和文件，不调用Agent。确认无需补发只关闭这次发送问题，原通知记录仍保留。取消执行、审批和继续队列在原会话中处理。</p>
      {unknown && reviewId && !data.currentTask.followup && run?.status==="succeeded" && <p className="text-sm leading-6 text-muted">本次运行已完成，实际效果仍需核对。请确认再次执行不会重复操作。</p>}
      {unknown && !data.currentTask.followup && <label className="resource-confirm"><input aria-label={run?.status==="interrupted" ? "已核对中断执行结果" : "已核对实际执行结果"} checked={acknowledged} disabled={!reviewId} className="mt-1" onChange={(event) => setAcknowledgedId(event.target.checked ? reviewId! : undefined)} type="checkbox" />{reviewId ? "我已核对这次运行的实际结果，仍要重新执行。" : "请返回任务详情，先核对当前待确认的运行。"}</label>}
      <dl className="resource-facts"><div><dt className="text-muted">计划时间</dt><dd className="mt-1 text-ink">{taskDate(data.attempt.scheduledAt, data.attempt.definition.timezone)}</dd></div><div><dt className="text-muted">实际开始</dt><dd className="mt-1 text-ink">{data.attempt.status === "skipped" ? "未执行" : taskDate(data.attempt.startedAt, data.attempt.definition.timezone)}</dd></div><div><dt className="text-muted">结束时间</dt><dd className="mt-1 text-ink">{taskDate(data.attempt.finishedAt, data.attempt.definition.timezone)}</dd></div><div><dt className="text-muted">结果通知状态</dt><dd className="mt-1 text-ink">{taskDeliveryLabels[data.attempt.deliveryState]}</dd></div></dl>
      {data.attempt.reason && <p className="whitespace-pre-wrap break-words text-sm leading-6 text-ink-soft">{data.attempt.reason}</p>}
      {data.attempt.probe && <section className="resource-report text-sm leading-6" aria-label="本轮条件检查">
        <h2><Clock3/>{watchLabels[data.attempt.probe.source]} · {probeLabels[data.attempt.probe.status]}</h2>
        <p>检查时间 {taskDate(data.attempt.probe.checkedAt,data.attempt.definition.timezone)}</p>
      </section>}
      <section aria-label="本次执行结果" className="resource-report"><h2><FileCheck2/>执行结果</h2>{data.attempt.result ? <div className="min-w-0 break-words text-sm leading-7 text-ink"><Markdown content={data.attempt.result} /></div> : <p className="text-sm text-muted">{terminal ? "本次没有返回正文，详情见运行状态与原会话。" : "结果会在本次执行结束后保存。"}</p>}</section>
      <section aria-label="结果文件" className="resource-report"><h2><Paperclip/>结果文件</h2>{data.files.length ? data.files.map((file) => <div className="flex min-w-0 flex-wrap items-center justify-between gap-3" key={file.id}><span className="flex min-w-0 items-start gap-2 text-sm text-ink"><FileText className="mt-0.5 size-4 shrink-0 text-muted" /><span className="break-all">{file.name}<span className="mt-1 block text-xs text-muted">{file.size.toLocaleString()}字节 · 已保存本次文件副本</span></span></span><Button aria-label={`下载 ${file.name}`} disabled={mutation.busy} onClick={() => void download(file.id, file.name)} size="sm" variant="outline"><Download className="mr-1.5 size-4" />下载</Button></div>) : <p className="text-sm text-muted">本次尚未登记结果文件。Agent可通过fcb tasks output登记项目内文件，已发送文件也会留档。</p>}</section>
      <section aria-label="通知记录" className="resource-report"><h2><Send/>通知记录</h2>{data.notices.length ? data.notices.map((notice) => <div className="grid gap-1 text-sm" key={notice.id}><p className="text-ink">{{ start: "开始通知", progress: "执行进度", approval: "审批提醒", result: "最终结果", resend: "手动补发", acknowledgement: "人工确认无需补发" }[notice.kind]} · {taskDeliveryLabels[notice.state]}</p><p className="text-xs text-muted">{taskDate(notice.createdAt, data.attempt.definition.timezone)}</p>{notice.error && <p className="break-words text-sm leading-6 text-danger">{notice.error}</p>}</div>) : <p className="text-sm text-muted">{data.attempt.definition.target.channel === "local" ? "本次结果仅保存本地，没有发送到聊天。" : "暂时没有通知记录。"}</p>}</section>
      {data.attempt.observation && <section className="resource-report break-words text-sm leading-6" aria-label="本轮观察">
        <h2><ListChecks/>本轮观察 · {{ waiting: "等待中", progress: "有进展", completed: "已完成", blocked: "受阻" }[data.attempt.observation.status]}</h2>
        <p>{data.attempt.observation.summary}</p>
        {data.attempt.observation.checkpoint && <p>检查点：{data.attempt.observation.checkpoint}</p>}
        {data.attempt.observation.evidence?.map((entry,index)=><p key={index}>
          {entry.source} · {taskDate(entry.coveredFrom,data.attempt.definition.timezone)} 至 {taskDate(entry.coveredThrough,data.attempt.definition.timezone)}
        </p>)}
        {data.attempt.observation.coveredFrom && data.attempt.observation.coveredThrough && <p>本轮报告区间：{taskDate(data.attempt.observation.coveredFrom, data.attempt.definition.timezone)} 至 {taskDate(data.attempt.observation.coveredThrough, data.attempt.definition.timezone)}</p>}
      </section>}
      <section aria-label="运行事件与工具调用" className="resource-report">
        <h2><ListChecks/>运行事件与工具调用</h2>
        {data.eventsTruncated && <p className="text-xs text-muted">这里只显示最近 100 条事件。{data.sessionAvailable && "可进入原会话查看详情。"}</p>}
        {data.events.length ? <ol className="resource-trace grid max-h-80 overflow-y-auto text-xs leading-5 text-muted">{data.events.map(event => <li className="break-words" key={event.sequence} data-tool={event.type==="tool_start"||event.type==="tool_end"}>
          <time dateTime={event.at}>{taskDate(event.at, data.attempt.definition.timezone)}</time> · {event.type === "tool_start" ? "开始调用工具" : event.type === "tool_end" ? "工具调用结束" : event.type}
          {event.summary && <p className="whitespace-pre-wrap text-sm text-ink">{event.summary}</p>}
        </li>)}</ol> : <p className="text-sm text-muted">暂无运行事件。</p>}
      </section>
      <details className="resource-disclosure"><summary>本次运行参数</summary><div><p className="mt-3 break-all font-mono text-xs text-muted">{data.attempt.id}{data.attempt.runId ? ` · ${data.attempt.runId}` : ""}</p><p className="mt-3 whitespace-pre-wrap break-words text-sm leading-6 text-ink-soft">{data.attempt.definition.prompt}</p></div></details>
    </>}
  </div></section>;
}
