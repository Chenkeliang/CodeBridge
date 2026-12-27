import { useDecision } from "./decision-dialog";
import { BrandAgentIcon } from "@/components/brand-agent-icon";
import { WorkspaceIcon } from "./workspace-icon";
import { Mascot, PixelMark } from "@/components/pixel-mark";
import { Button } from "@/components/ui/button";
import {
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
  Archive, Moon, ChevronDown, Folder, SquarePen, Shapes, Bell, Star, StarFilled, PanelLeftOpen, Settings, Bot,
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

function useDismissOnOutside(open: boolean, onDismiss: () => void) {
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      if (rootRef.current?.contains(event.target as Node)) return;
      onDismiss();
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onDismiss();
    }
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onDismiss]);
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
      aria-label={areaLabels[id]} data-short={short[id]} aria-current={area===id?"page":undefined}
      onClick={()=>{
        more.current?.close?.();
        setManaging(false);
        if (id === "skills") onArea("skills");
        else onArea(id);
      }}>
      <WorkspaceIcon area={id}/><span>{full ? areaLabels[id] : short[id]}</span>
      {id==="inbox" && !!pending && <b>{pending}</b>}
      {id==="personal" && !!personalDue && <b>{personalDue}</b>}
    </button>;
  }
  return <header className="cb-mast">
    <div className="cb-top">
      <button className="cb-brand" title="返回总览" aria-label="CodeBridge" type="button" onClick={()=>onArea("overview")}>
        <PixelMark className="cb-logo"/><span>CodeBridge</span>
      </button>
      <nav aria-label="工作台导航" className="cb-tabs" ref={tabs}>
        <span className="cb-active-track" aria-hidden="true" ref={marker}/>
        <div className="cb-work">
          {link("overview")}{link("agents")}{link("tasks")}{link("inbox")}
          <button type="button" aria-label="更多" aria-haspopup="dialog" className="cb-nav cb-more"
            data-short="更多" aria-current={secondary.includes(area)?"page":undefined} onClick={()=>more.current?.showModal()}>
            <Shapes size={18}/>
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
        {area==="agents" && <>{link("overview",true)}{link("tasks",true)}{link("inbox",true)}</>}
        {secondary.map(id=>link(id,true))}</div>
      </dialog>
    </div>
  </header>;
}

function SessionRow({ session, selected, onSession, onUpdateSession, onDeleteSession }: {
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

  const menuRef = useDismissOnOutside(menuOpen, closeMenu);

  return <div className="cb-session-row group relative" ref={menuRef}>
    <button aria-current={selected ? "page" : undefined} className={cn("grid w-full gap-1 rounded-md border border-transparent px-3 py-2.5 pr-10 text-left transition-colors hover:opacity-80", "text-ink", selected && cn("bg-surface", "border-line", "shadow-card"))} onClick={() => { closeMenu(); onSession(session); }} title={title} type="button">
      <span className="truncate text-xs font-medium">{title}</span>
      {session.source_label&&<span className="truncate text-xs text-muted">{session.source_label}{session.cwd&&" · "+session.cwd.split("/").filter(Boolean).at(-1)}</span>}
      <span className={cn("flex items-center gap-1.5 text-xs", "text-muted")}>{session.pinned_at && <Pin className={cn("size-3", "text-warning")} />}{session.status !== "idle" && <><span>{statusLabel[session.status] ?? session.status}</span><span>·</span></>}<time className="font-mono">{relativeTime(session.updated_at)}</time></span>
    </button>
    <Button aria-label={`管理 ${title}`} className={cn("absolute right-1.5 top-2.5 size-8 px-0", "text-muted", menuOpen ? cn("bg-surface-soft", "text-ink") : "")} onClick={(event) => { event.stopPropagation(); setMenuOpen((current) => !current); setMenuView("actions"); }} size="icon" variant="ghost"><MoreHorizontal className="size-3.5" /></Button>
    {menuOpen && <div className={cn("cb-menu absolute right-1.5 top-10 z-40 w-48 rounded-lg border p-1", "bg-surface", "border-line-strong", "shadow-panel")} onClick={(event) => event.stopPropagation()}>
      {menuView === "rename" ? <div className="space-y-2 p-2"><label className={cn("text-xs", "text-muted")} htmlFor={`session-name-${session.session_id}`}>会话名称</label><input autoFocus className={cn("h-8 w-full rounded-md border bg-transparent px-2 text-xs outline-none", "text-ink", "border-line-strong", "focus:border-muted focus-visible:ring-line-strong")} id={`session-name-${session.session_id}`} onChange={(event) => setRenameDraft(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && renameDraft.trim()) { void onUpdateSession(session, { title: renameDraft.trim() }); closeMenu(); } if (event.key === "Escape") closeMenu(); }} value={renameDraft} /><div className="flex justify-end gap-1"><MenuButton onClick={closeMenu}>取消</MenuButton><MenuButton disabled={!renameDraft.trim()} onClick={() => { void onUpdateSession(session, { title: renameDraft.trim() }); closeMenu(); }}>保存</MenuButton></div></div>
        : menuView === "delete" ? <div className="space-y-3 p-2"><strong className="block truncate text-xs">{title}</strong><p className={cn("text-xs leading-5", "text-muted")}>{session.trashed?"永久删除可能同时清除本机 Agent 记录，无法恢复。":"将移到回收站，可以恢复。"}</p><div className="flex justify-end gap-1"><MenuButton onClick={() => setMenuView("actions")}>取消</MenuButton><MenuButton danger onClick={() => { void onDeleteSession(session); closeMenu(); }}>{session.trashed?"永久删除":"删除"}</MenuButton></div></div>
          : <><MenuButton onClick={() => { void onUpdateSession(session, { pinned: !session.pinned_at }); closeMenu(); }}><Pin className="size-3.5" />{session.pinned_at ? "取消置顶" : "置顶"}</MenuButton><MenuButton onClick={() => { setRenameDraft(title); setMenuView("rename"); }}><Pencil className="size-3.5" />重命名</MenuButton><MenuButton onClick={() => { void onUpdateSession(session, { archived: !session.archived_at }); closeMenu(); }}><Archive className="size-3.5" />{session.archived_at ? "恢复会话" : "归档"}</MenuButton><MenuButton danger onClick={() => setMenuView("delete")}><Trash2 className="size-3.5" />{session.trashed?"永久删除":"删除"}</MenuButton></>}
    </div>}
  </div>;
}

export function SessionPanel({ initialTrash=false, trashCount=0, agent, agents, onAgent, activeSessionCount, area, archivedSessionCount, loading, query, sessions, selectedSessionId, showArchived, onClose, onCreate, onQuery, onRefresh, onSession, onUpdateSession, onDeleteSession, onToggleArchived }: {
  agent: AgentProfile | null;
  agents?: AgentProfile[];
  onAgent?: (id:string)=>void;
  activeSessionCount: number;
  area: PanelArea;
  initialTrash?: boolean;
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
  onDeleteSession: (session: AgentSession) => Promise<void>;
  onToggleArchived: () => void;
}) {
  const drawer = useRef<HTMLDialogElement>(null);
  const [ask,decision]=useDecision();
  const [failed,setFailed]=useState("");
  const [batch,setBatch]=useState(false), [busy,setBusy]=useState(false);
  const [trash,setTrash]=useState(initialTrash), [ids,setIds]=useState<string[]>([]);
  if(!showArchived&&trash)setTrash(false);
  const rows=sessions.filter(s=>!showArchived||!!s.trashed===trash);
  const chosen=rows.filter(s=>ids.includes(s.session_id));
  async function organize(action:"archive"|"restore"|"trash"|"unpin"){
    const label={archive:"归档",restore:"恢复",trash:"移到回收站",unpin:"取消置顶"}[action];
    if(!chosen.length||busy||await ask({title:label+" "+chosen.length+" 个会话？",detail:chosen.map(s=>s.title||"未命名会话").join("、")+"。保留原始聊天记录，不会执行会话中的指令。",confirmLabel:label,danger:action==="trash"})===null)return;
    setBusy(true);
    try{
      const problems = [];
      for (const s of chosen) {
        const ok = await onUpdateSession(s,action==="unpin"?{pinned:false}:action==="trash"?{archived:true,trashed:true}:{archived:action==="archive"});
        if (ok === false) problems.push(s);
      }
      setIds(problems.map(s=>s.session_id));
      setFailed(problems.length ? "未完成 " + problems.length + " 项，请刷新核对后再试" : "");
    }finally{setBusy(false);}
  }
  useEffect(() => {
    const dialog = drawer.current;
    dialog?.showModal?.();
    if (window.matchMedia?.("(pointer:fine)").matches) dialog?.querySelector("input")?.focus();
    return () => dialog?.close?.();
  }, []);
  const content = <section id="workbench-session-panel" className={cn("flex h-full min-h-0 min-w-0 flex-col border-r", "bg-sidebar", "border-line")}>
    <header className="flex items-start justify-between gap-3 px-5 pb-4 pt-6">
      <div className="min-w-0">
        <h1 className="truncate font-brand text-lg tracking-tight text-ink">切换会话</h1>{decision}
        <p className="mt-1 truncate text-xs text-muted">
          {agent?.display_name ?? "选择 Agent"}
          {agent && agent.status !== "healthy" && ` · ${statusLabel[agent.status] ?? agent.status}`}
          {agent && ` · ${showArchived ? trash?trashCount:archivedSessionCount : activeSessionCount} 个${showArchived ? trash?"已删除":"已归档" : ""}会话`}
        </p>
      </div>
      <div className="flex gap-1">
        <Button aria-label="刷新" title="刷新会话" className="size-8 px-0 text-muted" onClick={onRefresh} size="icon" variant="ghost"><RefreshCw className={cn("size-3.5", loading && "animate-spin")} /></Button>
        {area === "agents" && <Button aria-label="新建 Session" title="新建会话" className="size-8 px-0" disabled={!agent || agent.status !== "healthy"} onClick={onCreate} size="icon" variant="outline"><Plus className="size-4" /></Button>}
        <Button aria-label="关闭会话列表" title="关闭" className="size-8 px-0" onClick={onClose} size="icon" variant="ghost"><X className="size-4" /></Button>
      </div>
    </header>
    {failed && <p className="px-5 py-2 text-xs text-danger" role="alert">{failed}</p>}
    {onAgent && agents && agents.length > 1 &&
      <div className="cb-agent-pick" role="group" aria-label="选择 Agent">
        {agents.map(a=><button type="button" key={a.agent_id} aria-pressed={agent?.agent_id===a.agent_id}
          aria-label={a.display_name} title={a.display_name+" · "+(statusLabel[a.status] ?? a.status)}
          onClick={()=>onAgent(a.agent_id)}>
          <BrandAgentIcon agentId={a.agent_id} className="size-[17px]"/><span>{a.display_name}</span>
          <i data-ready={a.status==="healthy"}/>
        </button>)}
      </div>}
    {<>
      <div className="px-4 pb-3"><label className={cn("flex h-[34px] items-center gap-2 rounded-md border px-2.5", "bg-surface", "border-line")}><Search className={cn("size-3.5", "text-muted")} /><input aria-label="搜索 Session" className={cn("min-w-0 flex-1 bg-transparent text-xs outline-none", "text-ink", "placeholder:text-faint")} onChange={(event) => onQuery(event.target.value)} placeholder="搜索会话、项目、群名或任务" value={query} /></label></div>
      <div className="flex flex-wrap items-center gap-1 px-4 pb-2">
        <Button variant="outline" size="sm" disabled={busy} onClick={()=>{setBatch(!batch);setIds([])}}>{batch?"完成管理":"批量管理"}</Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={()=>{setIds([]);setTrash(true);if(!showArchived)onToggleArchived()}}>回收站</Button>
        {batch&&<><Button variant="ghost" size="sm" onClick={()=>setIds(chosen.length?[]:rows.slice(0,100).map(s=>s.session_id))}>{chosen.length?"取消选择":"全选（最多 100）"}</Button>
        <Button variant="ghost" size="sm" disabled={!chosen.length||busy} onClick={()=>void organize(showArchived?"restore":"archive")}>{showArchived?"恢复":"归档"}</Button>
        {!showArchived&&<Button variant="ghost" size="sm" disabled={!chosen.length||busy} onClick={()=>void organize("unpin")}>取消置顶</Button>}
        {(!showArchived||!trash)&&<Button variant="ghost" size="sm" disabled={!chosen.length||busy} onClick={()=>void organize("trash")}>删除</Button>}</>}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-4">
        <div className={cn("px-2.5 py-2 font-brand text-xs font-normal uppercase tracking-[0.1em]", "text-faint")}><span>{showArchived ? trash?"回收站":"已归档" : "会话"}</span><span className="float-right font-mono">{rows.length}</span></div>
        {rows.map(session=><div key={session.session_id} className="flex items-center gap-1">
        {batch&&<input aria-label={"选择 "+session.title} type="checkbox" disabled={busy || (ids.length>=100 && !ids.includes(session.session_id))} checked={ids.includes(session.session_id)} onChange={e=>setIds(e.target.checked?[...ids,session.session_id]:ids.filter(x=>x!==session.session_id))}/>}
        <div className="min-w-0 flex-1"><SessionRow key={session.session_id} onDeleteSession={onDeleteSession} onSession={onSession} onUpdateSession={onUpdateSession} selected={selectedSessionId === session.session_id} session={session} /></div></div>)}
        {!loading && !rows.length && <div className={cn("px-3 py-8 text-center text-xs", "text-muted")}>{query ? "没有匹配的会话" : showArchived ? trash?"回收站为空":"暂无已归档会话" : "当前 Agent 暂无会话"}</div>}
      </div>
      <footer className={cn("border-t px-3 py-2", "border-line")}><button className={cn("flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-xs transition-opacity hover:opacity-80", "text-muted")} onClick={()=>{setTrash(false);setIds([]);if(!showArchived||!trash)onToggleArchived()}} type="button"><Archive className="size-3.5" /><span className="flex-1">{showArchived && !trash ? "返回会话" : "已归档"}</span><span className="font-mono text-xs">{showArchived && !trash ? activeSessionCount : archivedSessionCount}</span></button></footer>
    </>}
  </section>;
  return <dialog aria-label="会话列表" className="cb-session-modal" onCancel={onClose}
    onClick={event=>{if(event.target===event.currentTarget) onClose()}} ref={drawer}>{content}</dialog>;
}

export function SessionHeader({ agent, session, onNew, onDrawer, favorite, onFavorite, runState, waiting, menuOpen, menuView, panelOpen, renameDraft, onDelete, onMenu, onMenuView, onRenameDraft, onTogglePanel, onUpdate }: {
  agent: AgentProfile | null;
  session: AgentSession | null;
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
  const menuRef = useDismissOnOutside(menuOpen, onMenu);
  const title = session?.title || (session ? "未命名会话" : "新建会话");
  const activity = waiting ? "等待确认" : runState === "running" ? "运行中" : "已暂停";
  const workspace = session?.cwd?.split(/[\\/]/).filter(Boolean).at(-1) || session?.cwd;
  return <header className="cb-thread-head flex min-w-0 shrink-0 items-center border-b border-line">
    <div className="flex min-w-0 flex-1 items-center gap-3 overflow-hidden">
      <h2 className="min-w-0" aria-labelledby="cb-thread-title">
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
      </h2>
      {onDrawer && <button className="cb-drawer-trigger" type="button" aria-label="打开工作空间" title="打开工作空间" onClick={onDrawer}><PanelLeftOpen/></button>}
      {runState !== "idle" && <span className="cb-run-badge" aria-label={activity} title={activity} data-phase={waiting ? "paused" : runState} role="status">
        <Mascot pose={waiting ? "wait" : runState === "paused" ? "hmm" : "work"}/>
        <i aria-hidden="true" className={cn("cb-run-indicator", waiting ? "bg-warning" : runState === "running" ? "bg-success" : "bg-warning")}/>
        <span>{activity}</span>
      </span>}
    </div>
    {onNew && <Button type="button" className="cb-new-session shrink-0" aria-label="新建会话" title="新建会话" onClick={onNew} disabled={agent?.status!=="healthy"} variant="secondary">
      <SquarePen size={15}/><span>新建会话</span>
    </Button>}
    {session && <div className="relative flex shrink-0 items-center gap-2" ref={menuRef}>
      {onFavorite ? <Button size="icon" variant="ghost" aria-label={favorite?"取消收藏":"收藏会话"} title={favorite?"取消收藏":"收藏会话"}
        aria-pressed={favorite} onClick={onFavorite}>{favorite?<StarFilled/>:<Star/>}</Button> :
        <Button size="sm" variant="ghost" className="hidden md:flex" onClick={onMenu} title="重命名、归档或删除">管理会话</Button>}
      <Button aria-label="Session 操作" className={cn("size-8 px-0", "text-muted")} onClick={onMenu} size="icon" variant="ghost"><MoreHorizontal className="size-4" /></Button>
      {menuOpen && <div className={cn("cb-menu absolute right-0 top-11 z-30 w-56 rounded-lg border p-1", "bg-surface", "border-line-strong", "shadow-panel")}>{menuView === "rename" ? <div className="space-y-2 p-2"><label className={cn("text-xs", "text-muted")} htmlFor="session-name">会话名称</label><input autoFocus className={cn("h-9 w-full rounded-md border bg-transparent px-2.5 text-sm outline-none", "text-ink", "border-line-strong", "focus:border-muted focus-visible:ring-line-strong")} id="session-name" onChange={(event) => onRenameDraft(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && renameDraft.trim()) onUpdate({ title: renameDraft.trim() }); if (event.key === "Escape") onMenuView("actions"); }} value={renameDraft} /><div className="flex justify-end gap-1"><MenuButton onClick={() => onMenuView("actions")}>取消</MenuButton><MenuButton disabled={!renameDraft.trim()} onClick={() => onUpdate({ title: renameDraft.trim() })}>保存</MenuButton></div></div> : menuView === "delete" ? <div className="space-y-3 p-2"><strong className="block truncate text-xs">{title}</strong><p className={cn("text-xs leading-5", "text-muted")}>{session.trashed?"永久删除可能同时清除本机 Agent 记录，无法恢复。":"将移到回收站，可以恢复。"}</p><div className="flex justify-end gap-1"><MenuButton onClick={() => onMenuView("actions")}>取消</MenuButton><MenuButton danger onClick={onDelete}>{session.trashed?"永久删除":"删除"}</MenuButton></div></div> : <>
        <MenuButton onClick={() => onUpdate({ pinned: !session.pinned_at })}><Pin className="size-3.5" />{session.pinned_at ? "取消置顶" : "置顶"}</MenuButton>
        <MenuButton onClick={() => { onRenameDraft(session.title || ""); onMenuView("rename"); }}><Pencil className="size-3.5" />重命名</MenuButton>
        <MenuButton onClick={() => onUpdate({ archived: !session.archived_at })}><Archive className="size-3.5" />{session.archived_at ? "恢复会话" : "归档"}</MenuButton>
        <MenuButton danger onClick={() => onMenuView("delete")}><Trash2 className="size-3.5" />{session.trashed?"永久删除":"删除"}</MenuButton>
      </>}</div>}
    </div>}
  </header>;
}

function MenuButton({ children, danger = false, disabled = false, onClick }: { children: ReactNode; danger?: boolean; disabled?: boolean; onClick: () => void }) {
  return <Button className={cn("w-full justify-start text-xs", danger ? "text-danger" : "text-ink-soft")} disabled={disabled} onClick={onClick} size="sm" variant="ghost">{children}</Button>;
}
