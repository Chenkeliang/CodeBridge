import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { useDecision } from "./decision-dialog";
import { BrandAgentIcon } from "@/components/brand-agent-icon";
import { WorkspaceIcon } from "./workspace-icon";
import { Mascot, PixelMark } from "@/components/pixel-mark";
import { Button } from "@/components/ui/button";
import {
  messageOf,
  relativeTime,
  areaLabels,
  statusLabel,
  type MenuView,
  type PanelArea,
  type Theme,
} from "@/components/workbench-shared";
import type { AgentProfile, AgentSession } from "@/lib/types";
import { cn } from "@/lib/utils";
import {
  Archive, Moon, ChevronDown, Folder, History, SquarePen, Shapes, Bell, Star, StarFilled, PanelLeftOpen, Settings, Bot,
  X,
  MoreHorizontal,
  Pencil,
  Pin,
  Plus,
  RefreshCw,
  Search,
  Sun,
  Trash2,
} from "@/components/icons";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

function useDismissOnOutside(open: boolean, onDismiss: () => void, panel?: React.RefObject<HTMLDivElement | null>) {
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      if (rootRef.current?.contains(event.target as Node) || panel?.current?.contains(event.target as Node)) return;
      onDismiss();
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented) onDismiss();
    }
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onDismiss, panel]);
  return rootRef;
}

export function AgentRail({ pending, personalDue, area, theme, onArea, onTheme, onSearch }: {
  area: PanelArea;
  pending?: number | null;
  personalDue?: number;
  onArea: (area: PanelArea) => void;
  theme: Theme;
  onTheme: () => void;
  onSearch?: () => void;
}) {
  const more = useRef<HTMLDialogElement>(null);
  const [managing,setManaging] = useState(false);
  const controls = useDismissOnOutside(managing, ()=>setManaging(false));
  const tabs = useRef<HTMLElement>(null);
  const marker = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const menu = tabs.current;
    const line = marker.current;
    if (!menu || !line) return;
    const position = () => {
      if (window.innerWidth > 760 && more.current?.open) more.current.close();
      if (window.innerWidth <= 760) setManaging(false);
      const active = Array.from(menu.querySelectorAll<HTMLElement>(".cb-work button[aria-current],.cb-manage>button[aria-current],.cb-management-trigger[data-active=true]")).find(el=>el.offsetWidth);
      if (!active) return;
      line.style.width = active.offsetWidth+"px";
      line.style.transform = "translateX("+(active.getBoundingClientRect().left - menu.getBoundingClientRect().left - menu.clientLeft)+"px)";
    };
    position();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(position) : null;
    observer?.observe(menu);
    window.addEventListener("resize", position);
    return () => {observer?.disconnect();window.removeEventListener("resize",position)};
  }, [area,pending,personalDue]);
  const short:Record<PanelArea,string> = {
    personal: "工作助手",
    overview:"总览",agents:"会话",tasks:"任务",inbox:"待处理",collaboration:"协作",settings:"Agent",channels:"渠道",skills:"Skills",system:"配置",
  };
  const secondary: PanelArea[] = ["collaboration","personal","settings","channels","skills","system"];
  function link(id:PanelArea, full = false) {
    return <button type="button" key={id} className="cb-nav" title={areaLabels[id]}
      aria-label={areaLabels[id]} aria-describedby={id==="inbox" && pending ? "cb-inbox-count" : id==="personal" && personalDue ? "cb-personal-count" : undefined}
      data-short={short[id]} aria-current={area===id?"page":undefined}
      onClick={()=>{
        more.current?.close?.();
        setManaging(false);
        if (id === "skills") onArea("skills");
        else onArea(id);
      }}>
      <WorkspaceIcon area={id}/><span>{full ? areaLabels[id] : short[id]}</span>
      {id==="inbox" && !!pending && <b aria-hidden="true">{pending}</b>}
      {id==="personal" && !!personalDue && <b aria-hidden="true">{personalDue}</b>}
    </button>;
  }
  return <header className="cb-mast">
    <div className="cb-top">
      <button className="cb-brand" title="返回总览" aria-label="CodeBridge" type="button" onClick={()=>onArea("overview")}>
        <PixelMark className="cb-logo"/><span>CodeBridge</span>
      </button>
      <nav aria-label="工作台导航" className="cb-tabs" ref={tabs}>
        {!!pending && <span hidden id="cb-inbox-count">{pending} 项待处理</span>}
        {!!personalDue && <span hidden id="cb-personal-count">工作助手有 {personalDue} 项待查看</span>}
        <span className="cb-active-track" aria-hidden="true" ref={marker}/>
        <div className="cb-work">
          {link("overview")}{link("agents")}{link("tasks")}{link("inbox")}
          <button type="button" aria-label="更多" title="更多功能" aria-haspopup="dialog" className="cb-nav cb-more"
            aria-describedby={personalDue ? "cb-personal-count" : undefined}
            data-short="更多" aria-current={secondary.includes(area)?"page":undefined} onClick={()=>more.current?.showModal()}>
            <Shapes size={18}/>
            {!!personalDue && <b aria-hidden="true"/>}
          </button>
        </div>
        <div className="cb-manage" ref={controls}>
          {link("collaboration")}
          <div className="cb-management-trigger" data-active={secondary.slice(1).includes(area)}>
            <button type="button" title="配置中心" aria-label="配置中心" className="cb-quick-config"
              onClick={()=>{setManaging(false);onArea("system");}}><Settings size={16}/></button>
            <button className="cb-nav cb-settings" type="button" aria-expanded={managing}
              aria-current={secondary.slice(1).includes(area)?"page":undefined} onClick={()=>setManaging(v=>!v)}>
              <span>管理</span><ChevronDown size={13}/>
            </button>
          </div>
          <div className="cb-management-list" hidden={!managing}>
            {secondary.slice(1).map(id=>link(id,true))}
          </div>
        </div>
      </nav>
      <div className="cb-tools-top">
        <button type="button" className="cb-quick-agent" title="Agent 与模型" aria-label="Agent 与模型" onClick={()=>onArea("settings")}><Bot/></button>
        {onSearch && <button type="button" className="cb-trigger" aria-label="搜索功能和会话" title="搜索功能和会话" onClick={onSearch}><Search size={18}/></button>}
        <button type="button" className="cb-theme" aria-label="切换主题" aria-pressed={theme==="carbon"}
          title={theme==="carbon"?"切换到浅色":"切换到深色"} onClick={onTheme}><Sun size={17}/><Moon size={17}/></button>
        <button type="button" aria-label="查看待办" title={personalDue ? `工作助手有 ${personalDue} 项待查看` : "查看待办"}
          onClick={()=>onArea("inbox")}><Bell size={17}/>{!!(pending || personalDue)&&<i/>}</button>
      </div>
      <dialog ref={more} aria-label="更多功能" className="cb-more-sheet" onClick={event=>{if(event.target===event.currentTarget)more.current?.close()}}>
        <div><header><strong>工作台</strong><button type="button" aria-label="关闭更多功能" onClick={()=>more.current?.close()}><X size={18}/></button></header>
        {secondary.map(id=>link(id,true))}</div>
      </dialog>
    </div>
  </header>;
}

function SessionRow({ session, selected, selection, onSession, onUpdateSession, onDeleteSession }: {
  selection?: {checked:boolean;disabled:boolean;change:(checked:boolean)=>void};
  session: AgentSession;
  selected: boolean;
  onSession: (session: AgentSession) => void;
  onUpdateSession: (session: AgentSession, update: Record<string, unknown>) => Promise<void | boolean>;
  onDeleteSession: (session: AgentSession) => Promise<void>;
}) {
  const title = session.title || "未命名会话";
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuView, setMenuView] = useState<MenuView>("actions");
  const [renameDraft, setRenameDraft] = useState(title);

  function closeMenu() {
    setMenuOpen(false);
    setMenuView("actions");
  }

  const panel = useRef<HTMLDivElement>(null);
  const menuRef = useDismissOnOutside(menuOpen, closeMenu, panel);
  const [boundary, setBoundary] = useState<HTMLDialogElement | null>(null);

  const description = <>
      <span className="truncate text-xs font-medium">{title}</span>
      {session.source_label&&<span className="truncate text-xs text-muted">{session.source_label}{session.cwd&&" · "+session.cwd.split("/").filter(Boolean).at(-1)}</span>}
      <span className={cn("flex items-center gap-1.5 text-xs", "text-muted")}>{session.pinned_at && <Pin className={cn("size-3", "text-warning")} />}{session.status !== "idle" && <><span>{statusLabel[session.status] ?? session.status}</span><span>·</span></>}<time className="font-mono">{relativeTime(session.updated_at)}</time></span>
  </>;
  if (selection) return <label className="cb-session-check">
    <input type="checkbox" aria-label={"选择 "+title} disabled={selection.disabled} checked={selection.checked}
      onChange={e=>selection.change(e.target.checked)}/>
    <span className="grid min-w-0 flex-1 gap-1">{description}</span>
  </label>;
  return <div className="cb-session-row group relative" ref={menuRef}>
    <button aria-current={selected ? "page" : undefined} className={cn("grid w-full gap-1 rounded-md border border-transparent px-3 py-2.5 pr-10 text-left transition-colors hover:opacity-80", "text-ink", selected && cn("bg-surface", "border-line", "shadow-card"))} onClick={() => { closeMenu(); onSession(session); }} title={title} type="button">
      {description}
    </button>
    <Popover open={menuOpen} onOpenChange={next => next ? setMenuOpen(true) : closeMenu()}>
      <PopoverTrigger asChild>
        <Button aria-label={`管理 ${title}`} size="icon" variant="ghost"
          className={cn("absolute right-1.5 top-2.5 size-8 px-0 text-muted", menuOpen && "bg-surface-soft text-ink")}
          onClick={event => setBoundary(event.currentTarget.closest("dialog"))}>
          <MoreHorizontal className="size-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent ref={panel} container={boundary} align="end" collisionBoundary={boundary} hideWhenDetached
        onEscapeKeyDown={event => { event.preventDefault(); closeMenu(); }}
        onCloseAutoFocus={event => { if (document.activeElement !== document.body) event.preventDefault(); }}
        aria-label={`管理 ${title}`} className="cb-menu w-52 border-line-strong p-1 text-ink shadow-panel">
        {menuView === "rename" ? <div className="space-y-2 p-2"><label className={cn("text-xs", "text-muted")} htmlFor={`session-name-${session.session_id}`}>会话名称</label><input autoFocus className={cn("h-8 w-full rounded-md border bg-transparent px-2 text-xs outline-none", "text-ink", "border-line-strong", "focus:border-muted focus-visible:ring-line-strong")} id={`session-name-${session.session_id}`} onChange={(event) => setRenameDraft(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && renameDraft.trim()) { void onUpdateSession(session, { title: renameDraft.trim() }); closeMenu(); } }} value={renameDraft} /><div className="flex justify-end gap-1"><MenuButton onClick={closeMenu}>取消</MenuButton><MenuButton disabled={!renameDraft.trim()} onClick={() => { void onUpdateSession(session, { title: renameDraft.trim() }); closeMenu(); }}>保存</MenuButton></div></div>
          : menuView === "delete" ? <div className="space-y-3 p-2"><strong className="block truncate text-xs">{title}</strong><p className={cn("text-xs leading-5", "text-muted")}>{session.trashed?"永久删除可能同时清除本机 Agent 记录，无法恢复。":"将移到回收站，可以恢复。"}</p><div className="flex justify-end gap-1"><MenuButton onClick={() => setMenuView("actions")}>取消</MenuButton><MenuButton danger onClick={() => { void onDeleteSession(session); closeMenu(); }}>{session.trashed?"下一步":"移到回收站"}</MenuButton></div></div>
            : <><MenuButton onClick={() => { void onUpdateSession(session, { pinned: !session.pinned_at }); closeMenu(); }}><Pin className="size-3.5" />{session.pinned_at ? "取消置顶" : "置顶"}</MenuButton><MenuButton onClick={() => { setRenameDraft(title); setMenuView("rename"); }}><Pencil className="size-3.5" />重命名</MenuButton><MenuButton onClick={() => { void onUpdateSession(session, { archived: !session.archived_at }); closeMenu(); }}><Archive className="size-3.5" />{session.archived_at ? "恢复会话" : "归档"}</MenuButton><MenuButton danger onClick={() => setMenuView("delete")}><Trash2 className="size-3.5" />{session.trashed?"永久删除":"删除"}</MenuButton></>}
      </PopoverContent>
    </Popover>
  </div>;
}

export function SessionPanel({ initialTrash=false, initialBatch=false, trashCount=0, agent, agents, onAgent, activeSessionCount, area, archivedSessionCount, loading, query, sessions, selectedSessionId, showArchived, onClose, onCreate, onQuery, onRefresh, onSession, onUpdateSession, onDeleteSession, onToggleArchived }: {
  agent: AgentProfile | null;
  agents?: AgentProfile[];
  onAgent?: (id:string)=>void;
  activeSessionCount: number;
  area: PanelArea;
  initialTrash?: boolean;
  initialBatch?: boolean;
  archivedSessionCount: number;
  trashCount?:number;

  loading: boolean;

  query: string;
  sessions: AgentSession[];

  selectedSessionId: string | null;
  showArchived: boolean;
  onClose: () => void;
  onCreate: () => void;

  onQuery: (value: string) => void;
  onRefresh: () => void;
  onSession: (session: AgentSession) => void;
  onUpdateSession: (session: AgentSession, update: Record<string, unknown>) => Promise<void | boolean>;
  onDeleteSession: (session: AgentSession, confirmDelete: ReturnType<typeof useDecision>[0]) => Promise<void | boolean>;
  onToggleArchived: () => void;
}) {
  const drawer = useRef<HTMLDialogElement>(null);
  const [ask,decision,cancelDecision]=useDecision("inline");
  const [failed,setFailed]=useState("");
  const [batch,setBatch]=useState(initialBatch), [busy,setBusy]=useState(false);
  const [trashSelected,setTrash]=useState(initialTrash), [ids,setIds]=useState<string[]>([]);
  const trash=showArchived && trashSelected;
  const closeButton=useRef<HTMLButtonElement>(null);
  const locked=!!decision || busy;
  const wasLocked=useRef(false);
  const changing=useRef(false);
  useLayoutEffect(()=>{
    if (wasLocked.current && !locked) closeButton.current?.focus({preventScroll:true});
    wasLocked.current=locked;
  },[locked]);
  const rows=sessions.filter(s=>!showArchived||!!s.trashed===trash);
  const chosen=rows.filter(s=>ids.includes(s.session_id));
  function resetSelection() {
    setIds([]);
    setFailed("");
  }
  function chooseFolder(next:"active"|"archived"|"trash") {
    resetSelection();
    setTrash(next==="trash");
    if ((next!=="active")!==showArchived) onToggleArchived();
  }
  function close() {
    if (decision) cancelDecision();
    else if (!busy) onClose();
  }
  async function changeRow(run:()=>Promise<boolean | void>, purge=false) {
    if (changing.current || locked) return;
    changing.current=true;
    setBusy(true);
    setFailed("");
    try {
      if (await run()===false) {
        setFailed(purge ? "永久删除未确认，请刷新回收站核对。" : "未能更新会话，请刷新后核对。");
      }
    } catch(error) {
      setFailed(messageOf(error));
    } finally {
      changing.current=false;
      setBusy(false);
    }
  }
  async function organize(action:"archive"|"restore"|"trash"|"unpin"){
    if (!chosen.length || busy) return;
    const label={archive:"归档",restore:"恢复",trash:"移到回收站",unpin:"取消置顶"}[action];
    const effect={archive:"可在「已归档」中恢复。", restore:"将返回当前会话列表。",trash:"可在回收站中恢复。",unpin:"保留会话与原始记录。"}[action];
    const targets=action==="unpin"?chosen.filter(s=>s.pinned_at):chosen;
    const names=targets.map(s=>s.title||"未命名会话").join("、");
    if(await ask({title:label+" "+targets.length+" 个会话？",detail:effect+"\n"+names,confirmLabel:"确认"+label,danger:action==="trash"})===null)return;
    setBusy(true);
    setFailed("");
    try{
      const problems = [];
      let reason="";
      for (const s of targets) {
        try {
          const ok = await onUpdateSession(s,action==="unpin"?{pinned:false}:action==="trash"?{archived:true,trashed:true}:{archived:action==="archive"});
          if (ok === false) problems.push(s);
        } catch(error) {
          problems.push(s);
          reason ||= messageOf(error);
        }
      }
      setIds(problems.map(s=>s.session_id));
      setFailed(problems.length ? "未完成 " + problems.length + " 项，请刷新核对后再试。" + reason : "");
    }finally{setBusy(false);}
  }
  useLayoutEffect(() => {
    const dialog = drawer.current;
    dialog?.showModal?.();
    if (window.matchMedia?.("(pointer:fine)").matches) dialog?.querySelector("input")?.focus();
    return () => dialog?.close?.();
  }, []);
  const content = <section id="workbench-session-panel" className="flex h-full min-h-0 min-w-0 flex-col">
    <div inert={locked} className="flex min-h-0 flex-1 flex-col">
      <header className="flex items-center justify-between gap-3 px-5 pb-3 pt-5">
        <h1 className="truncate font-brand text-lg text-ink">{batch?"管理会话":"切换会话"}</h1>
        <div className="flex gap-1">
          <Button aria-label="刷新" title="刷新会话" className="size-8 px-0 text-muted" onClick={onRefresh} size="icon" variant="ghost"><RefreshCw className={cn("size-3.5", loading && "animate-spin")} /></Button>
          {!batch && area === "agents" && <Button aria-label="新建会话" title="新建会话" className="size-8 px-0" disabled={!agent || agent.status !== "healthy"} onClick={onCreate} size="icon" variant="outline"><Plus className="size-4" /></Button>}
          <Button ref={closeButton} aria-label="关闭会话列表" title="关闭" className="size-8 px-0" onClick={close} size="icon" variant="ghost"><X className="size-4" /></Button>
        </div>
      </header>
      {onAgent && agents && agents.length > 1 ?
        <div className="cb-agent-pick" role="group" aria-label="选择 Agent">
          {agents.map(a=><button type="button" key={a.agent_id} aria-pressed={agent?.agent_id===a.agent_id}
            aria-label={a.display_name} title={a.display_name+" · "+(statusLabel[a.status] ?? a.status)}
            onClick={()=>{resetSelection();setTrash(false);onAgent(a.agent_id);}}>
            <BrandAgentIcon agentId={a.agent_id} className="size-[17px]"/><span>{a.display_name}</span>
            {a.status!=="healthy"&&<i data-ready="false"/>}
          </button>)}
        </div> : <p className="px-5 pb-2 text-xs text-muted">{agent?.display_name??"选择 Agent"}</p>}
      <div className="px-4 pb-2">
        <label className="flex h-9 items-center gap-2 rounded-xl border border-line bg-surface px-3 text-muted">
          <Search className="size-3.5"/><input aria-label="搜索会话" className="min-w-0 flex-1 bg-transparent text-xs text-ink"
            onChange={event=>{resetSelection();onQuery(event.target.value);}} placeholder="搜索会话、项目、群名或任务" value={query}/>
        </label>
      </div>
      <div className="cb-session-folders" role="group" aria-label="会话范围">
        <button type="button" aria-pressed={!showArchived} onClick={()=>chooseFolder("active")}>当前 <span>{activeSessionCount}</span></button>
        <button type="button" aria-pressed={showArchived&&!trash} onClick={()=>chooseFolder("archived")}>已归档 <span>{archivedSessionCount}</span></button>
        <button type="button" aria-pressed={showArchived&&!!trash} onClick={()=>chooseFolder("trash")}>回收站 <span>{trashCount}</span></button>
        <Button variant="ghost" size="sm" onClick={()=>{setBatch(!batch);resetSelection();}}>{batch?"完成管理":"批量管理"}</Button>
      </div>
      {failed && <p className="px-5 py-2 text-xs text-danger" role="alert">{failed}</p>}
      <div key={agent?.agent_id+":"+showArchived+":"+trash} className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-4">
        {rows.map(session=><SessionRow key={session.session_id} session={session} selected={selectedSessionId === session.session_id}
          selection={batch ? {checked:ids.includes(session.session_id), disabled:busy || (ids.length>=100 && !ids.includes(session.session_id)),
            change:checked=>setIds(checked?[...ids,session.session_id]:ids.filter(x=>x!==session.session_id))} : undefined}
          onDeleteSession={row=>changeRow(()=>onDeleteSession(row,ask),row.trashed)}
          onSession={onSession} onUpdateSession={(row,update)=>changeRow(()=>onUpdateSession(row,update))}/>)}
        {!rows.length && <div className="px-3 py-8 text-center text-xs text-muted" role="status">
          {loading?"正在读取会话…":query ? "没有匹配的会话" : showArchived ? trash?"回收站为空":"暂无已归档会话" : "当前 Agent 暂无会话"}
        </div>}
      </div>
    </div>
    {busy && !decision && !batch && <p className="px-5 py-3 text-sm text-muted" role="status">正在更新会话…</p>}
    {decision ?? (batch && <footer className="cb-session-batch" aria-busy={busy}>
      <span role="status">{busy?"处理中…":"已选 "+chosen.length+" 项"}</span>
      <Button variant="ghost" size="sm" disabled={busy || !rows.length}
        onClick={()=>setIds(chosen.length?[]:rows.slice(0,100).map(s=>s.session_id))}>{chosen.length?"取消选择":rows.length>100?"选择前 100 项":"全选"}</Button>
      {chosen.length>0 && <>
        {!showArchived && chosen.some(row=>row.pinned_at) && <Button variant="ghost" size="sm" disabled={busy} onClick={()=>void organize("unpin")}>取消置顶</Button>}
        {!trash && <Button variant="outline" size="sm" disabled={busy} onClick={()=>void organize("trash")}>移到回收站</Button>}
        <Button variant="secondary" size="sm" disabled={busy} onClick={()=>void organize(showArchived?"restore":"archive")}>{showArchived?"恢复":"归档"}</Button>
      </>}
    </footer>)}
  </section>;
  return <dialog aria-label="会话列表" className="cb-session-modal" onCancel={e=>{e.preventDefault();close();}}
    onClick={event=>{if(event.target===event.currentTarget) close()}} ref={drawer}>{content}</dialog>;
}

export function SessionHeader({ agent, session, projectControl, onNew, onDrawer, favorite, onFavorite, runState, waiting, menuOpen, menuView, panelOpen, renameDraft, onDelete, onMenu, onMenuView, onRenameDraft, onTogglePanel, onUpdate }: {
  agent: AgentProfile | null;
  session: AgentSession | null;
  projectControl?: ReactNode;
  onNew?: () => void;
  onDrawer?: () => void;
  favorite?: boolean;
  onFavorite?: () => void;
  runState: "running" | "paused" | "idle";
  waiting?: boolean;
  menuOpen: boolean;
  menuView: MenuView;
  panelOpen: boolean;
  renameDraft: string;
  onDelete: () => void;
  onMenu: () => void;
  onMenuView: (view: MenuView) => void;
  onRenameDraft: (value: string) => void;
  onTogglePanel: () => void;
  onUpdate: (update: Record<string, unknown>) => void;
}) {
  const menuButton = useRef<HTMLButtonElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  const title = session?.title || (session ? "未命名会话" : "新建会话");
  const activity = waiting ? "等待确认" : runState === "running" ? "运行中" : "已暂停";
  const workspace = session?.cwd?.split(/[\\/]/).filter(Boolean).at(-1) || session?.cwd;
  return <header className="cb-thread-head flex min-w-0 shrink-0 items-center border-b border-line">
    <div className="flex min-w-0 flex-1 items-center gap-3 overflow-hidden">
      {projectControl ? <div className="cb-new-project">{projectControl}</div> : <h2 className="min-w-0" aria-labelledby="cb-thread-title">
        <button
          type="button"
          className="cb-open-sessions"
          aria-haspopup="dialog"
          aria-controls="workbench-session-panel"
          aria-expanded={panelOpen}
          aria-label="会话列表"
          aria-describedby="cb-thread-title cb-thread-details"
          onClick={onTogglePanel}
          title={[title,session?.cwd,"点击切换会话或 Agent"].filter(Boolean).join("\n")}
        >
          <span className="cb-thread-icon" aria-hidden="true">
            {agent ? <BrandAgentIcon agentId={agent.agent_id} className="size-5"/> : <PixelMark className="size-5"/>}
          </span>
          <span className="cb-thread-copy min-w-0 flex-1 overflow-hidden">
            <span className="cb-thread-name">
              <span className="truncate" id="cb-thread-title">{title}</span>
              <ChevronDown className="cb-thread-chevron" size={16} aria-hidden="true"/>
            </span>
            <span className="cb-thread-meta" id="cb-thread-details">
              <span className="truncate">{agent?.display_name ?? "选择 Agent"}</span>
              {agent && agent.status !== "healthy" && <span className="text-warning">{statusLabel[agent.status] ?? agent.status}</span>}
              {workspace && <><i aria-hidden="true"/><Folder size={12} aria-hidden="true"/><span className="truncate">{workspace}</span></>}
            </span>
          </span>
        </button>
      </h2>}
      {onDrawer && <button className="cb-drawer-trigger" type="button" aria-label="打开工作空间" title="打开工作空间" onClick={onDrawer}><PanelLeftOpen/></button>}
      {runState !== "idle" && <span className="cb-run-badge" aria-label={activity} title={activity} data-phase={waiting ? "paused" : runState} role="status">
        <Mascot pose={waiting ? "wait" : runState === "paused" ? "hmm" : "work"}/>
        <i aria-hidden="true" className={cn("cb-run-indicator", waiting ? "bg-warning" : runState === "running" ? "bg-success" : "bg-warning")}/>
        <span>{activity}</span>
      </span>}
    </div>
    {projectControl && <button type="button" aria-label="会话列表" title="查看历史会话" aria-haspopup="dialog"
      aria-controls="workbench-session-panel" aria-expanded={panelOpen} onClick={onTogglePanel} className="cb-history">
      <History size={16}/><span>历史会话</span>
    </button>}
    {onNew && <Button type="button" className="cb-new-session shrink-0" aria-label="新建会话" title="新建会话" onClick={onNew} disabled={agent?.status!=="healthy"} variant="secondary">
      <SquarePen size={15}/><span>新建会话</span>
    </Button>}
    {session && <div className="relative flex shrink-0 items-center gap-2">
      {onFavorite ? <Button size="icon" variant="ghost" aria-label={favorite?"取消收藏":"收藏会话"} title={favorite?"取消收藏":"收藏会话"}
        aria-pressed={favorite} onClick={onFavorite}>{favorite?<StarFilled/>:<Star/>}</Button> :
        <Button ref={menuButton} size="sm" variant="ghost" className="hidden md:flex" onClick={onMenu} title="重命名、归档或删除">管理会话</Button>}
      <Popover open={menuOpen} onOpenChange={next => { if (menuOpen !== next) onMenu(); }}>
        <PopoverTrigger asChild>
          <Button aria-label="Session 操作" className="size-8 px-0 text-muted" size="icon" variant="ghost">
            <MoreHorizontal className="size-4" />
          </Button>
        </PopoverTrigger>
        <PopoverContent ref={actions} align="end" className="cb-menu w-60 border-line-strong p-1 text-ink shadow-panel"
          aria-label="会话操作" hideWhenDetached
          onEscapeKeyDown={event => {
            if (menuView === "actions") return;
            event.preventDefault();
            onMenuView("actions");
            actions.current?.focus({ preventScroll: true });
          }}
          onInteractOutside={event => { if (menuButton.current?.contains(event.target as Node)) event.preventDefault(); }}>
          {menuView === "rename" ? <div className="space-y-2 p-2"><label className={cn("text-xs", "text-muted")} htmlFor="session-name">会话名称</label><input autoFocus className={cn("h-9 w-full rounded-md border bg-transparent px-2.5 text-sm outline-none", "text-ink", "border-line-strong", "focus:border-muted focus-visible:ring-line-strong")} id="session-name" onChange={(event) => onRenameDraft(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && renameDraft.trim()) onUpdate({ title: renameDraft.trim() }); }} value={renameDraft} /><div className="flex justify-end gap-1"><MenuButton onClick={() => onMenuView("actions")}>取消</MenuButton><MenuButton disabled={!renameDraft.trim()} onClick={() => onUpdate({ title: renameDraft.trim() })}>保存</MenuButton></div></div> : menuView === "delete" ? <div className="space-y-3 p-2"><strong className="block truncate text-xs">{title}</strong><p className={cn("text-xs leading-5", "text-muted")}>{session.trashed?"永久删除可能同时清除本机 Agent 记录，无法恢复。":"将移到回收站，可以恢复。"}</p><div className="flex justify-end gap-1"><MenuButton onClick={() => onMenuView("actions")}>取消</MenuButton><MenuButton danger onClick={onDelete}>{session.trashed?"永久删除":"删除"}</MenuButton></div></div> : <>
            <MenuButton onClick={() => onUpdate({ pinned: !session.pinned_at })}><Pin className="size-3.5" />{session.pinned_at ? "取消置顶" : "置顶"}</MenuButton>
            <MenuButton onClick={() => { onRenameDraft(session.title || ""); onMenuView("rename"); }}><Pencil className="size-3.5" />重命名</MenuButton>
            <MenuButton onClick={() => onUpdate({ archived: !session.archived_at })}><Archive className="size-3.5" />{session.archived_at ? "恢复会话" : "归档"}</MenuButton>
            <MenuButton danger onClick={() => onMenuView("delete")}><Trash2 className="size-3.5" />{session.trashed?"永久删除":"删除"}</MenuButton>
          </>}
        </PopoverContent>
      </Popover>
    </div>}
  </header>;
}

function MenuButton({ children, danger = false, disabled = false, onClick }: { children: ReactNode; danger?: boolean; disabled?: boolean; onClick: () => void }) {
  return <Button className={cn("w-full justify-start text-xs", danger ? "text-danger" : "text-ink-soft")} disabled={disabled} onClick={onClick} size="sm" variant="ghost">{children}</Button>;
}
