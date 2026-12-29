import type { WorkbenchProject, WorkbenchSpace } from "@codebridge/core";
import type { AgentSession } from "@/lib/types";
import { orderSessions } from "@/lib/workbench-logic";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type WorkspaceAction, type WorkspaceActions, WorkspaceEditor } from "./workspace-editor";
import {
  Archive,
  Check,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Filter,
  Folder,
  FolderActive,
  FolderEmpty,
  FolderMove,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  LayerStack,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  Plus,
  RefreshCw,
  ReturnTrash,
  Search,
  Sliders,
  SquarePen,
  Star,
  StarFilled,
  Trash2,
  X,
} from "./icons";
import { BrandAgentIcon } from "./brand-agent-icon";
import { messageOf } from "./workbench-shared";
import "./workspace-sidebar.css";

export interface SidebarProps extends WorkspaceActions {
  selectedId: string | null;
  state: "running" | "paused" | "queued" | "idle" | undefined;
  sessions: AgentSession[];
  drawer: boolean;
  deleting?: boolean;
  notice?: { text: string; kind: string } | null;
  onClose: () => void;
  onSelect: (session: AgentSession) => void;
  onSpace: (space: WorkbenchSpace) => void;
  onNew: () => void;
  needsProject: boolean;
  onManage: () => void;
  onDelete: (id: string) => Promise<void | boolean>;
  onReload: () => void;
  onError: (text: string) => void;
}

type FilterState = "all" | "running" | "paused" | "favorite";
const filters: Record<FilterState, string> = {
  all: "全部状态",
  running: "运行中",
  paused: "已暂停",
  favorite: "已收藏",
};

function RowMenu({ label, children }: { label: string; children: ReactNode }) {
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [menuHost, setMenuHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!menuHost || !menu.current || !button.current) return;
    const panel = menu.current;
    const trigger = button.current;
    const box = trigger.getBoundingClientRect();
    const viewport = panel.closest("dialog")?.getBoundingClientRect();
    const right = viewport?.right ?? window.innerWidth;
    panel.style.left = Math.max(8, Math.min(right - panel.offsetWidth - 8, box.right - panel.offsetWidth)) + "px";
    panel.style.top = (box.bottom + 6 + panel.offsetHeight < window.innerHeight
      ? box.bottom + 6
      : Math.max(6, box.top - panel.offsetHeight - 6)) + "px";
    panel.querySelector<HTMLElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    function close() {
      setMenuHost(null);
    }
    function outside(e: Event) {
      if (!panel.contains(e.target as Node) && !trigger.contains(e.target as Node)) {
        close();
      }
    }
    function key(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
        trigger.focus();
      }
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("keydown", key, true);
    document.addEventListener("scroll", outside, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("scroll", outside, true);
      window.removeEventListener("resize", close);
    };
  }, [menuHost]);
  return (
    <>
      <button
        type="button"
        className="cb-tiny"
        ref={button}
        aria-expanded={!!menuHost}
        aria-label={label}
        title="更多操作"
        onClick={event => {
          // Escape the scrolling tree, but stay in the native drawer's top layer.
          const host = event.currentTarget.closest<HTMLElement>("dialog, .cb-shell") ?? document.body;
          setMenuHost(current => current ? null : host);
        }}
      >
        <MoreHorizontal size={17} />
      </button>
      {menuHost && createPortal(
        <div
          className="cb-tree-menu"
          role="group"
          aria-label={label}
          ref={menu}
          onClick={(e) => {
            if ((e.target as Element).closest("button")) setMenuHost(null);
          }}
        >
          {children}
        </div>,
        menuHost,
      )}
    </>
  );
}

export function LiveBars() {
  return (
    <span className="cb-bars" aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}
function readFolded(): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem("codebridge:folded-projects") ?? "[]");
    return Array.isArray(ids) ? ids.filter((i) => typeof i === "string") : [];
  } catch {
    return [];
  }
}

export function WorkspaceSidebar(props: SidebarProps) {
  const {
    view,
    sessions,
    selectedId,
    state,
    onSelect,
    onSpace,
    onClose,
    onReload,
    onManage,
    onNew,
    onChange,
    onUpdate,
    onDelete,
    onError,
    agents,
    drawer,
  } = props;
  const [small, setSmall] = useState(() => window.innerWidth <= 760);
  const [thin, setThin] = useState(() => window.innerWidth <= 1040);
  const [minimized, setMinimized] = useState(() => localStorage.getItem("codebridge:compact-tree") === "yes");
  const [expanded, setExpanded] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [filtering, setFiltering] = useState(false);
  const [filter, setFilter] = useState<FilterState>("all");
  const [agent, setAgent] = useState("");
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<"active" | "archive" | "trash">("active");
  const [folded, setFolded] = useState(() => readFolded().filter((id) => id !== view.project?.id));
  const [editor, setEditor] = useState<WorkspaceAction>();
  const [saving, setSaving] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const tree = useRef<HTMLDivElement>(null);
  const collapsed = !small && (thin ? !expanded : minimized);
  useEffect(() => {
    const resize = () => {
      setSmall(window.innerWidth <= 760);
      setThin(window.innerWidth <= 1040);
    };
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  useLayoutEffect(() => {
    const node = dialog.current;
    if (small && drawer && !editor) node?.showModal?.();
    if (!small && drawer) onClose();
    return () => node?.close?.();
  }, [small, drawer, editor, onClose]);
  useEffect(() => {
    localStorage.setItem(
      "codebridge:folded-projects",
      JSON.stringify(folded.filter((id) => !id.startsWith("pending:"))),
    );
  }, [folded]);
  const selectedProject = view.project?.id;
  const [shown, setShown] = useState({ space: view.space.id, project: selectedProject, session: selectedId });
  if (shown.space !== view.space.id || shown.project !== selectedProject || shown.session !== selectedId) {
    if (shown.space !== view.space.id) {
      setChoosing(false);
      setFiltering(false);
      setMode("active");
      setFilter("all");
      setAgent("");
      setQuery("");
    }
    if (selectedProject && folded.includes(selectedProject)) setFolded(folded.filter((id) => id !== selectedProject));
    setShown({ space: view.space.id, project: selectedProject, session: selectedId });
  }
  useEffect(() => {
    const node = tree.current;
    if (!node || typeof requestAnimationFrame !== "function") return;
    const frame = requestAnimationFrame(() =>
      node.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView?.({ block: "nearest" })
    );
    return () => cancelAnimationFrame(frame);
  }, [selectedId, selectedProject, collapsed, drawer]);

  const space = view.space;
  const activeProjects = view.projects.filter((p) => !p.trashed && p.spaceId === space.id);
  const projects = new Map(activeProjects.map((p) => [p.id, [] as AgentSession[]]));
  const q = query.trim().toLowerCase();
  const filtered = !!(q || agent || filter !== "all");
  const status = (id: string) => id === selectedId && state ? state : view.sidebar?.states[id];
  const trashed = sessions.filter((s) => s.trashed);
  const archive = sessions.filter((s) => s.archived_at && !s.trashed);
  const removed = [...view.spaces, ...view.projects].filter((x) => x.trashed);
  const trashCount = trashed.length + removed.length;
  const allClosed = activeProjects.length > 0 && activeProjects.every((p) => folded.includes(p.id));
  function match(row: AgentSession, project?: WorkbenchProject) {
    return (!agent || row.agent_id === agent) &&
      (filter === "all" ||
        (filter === "favorite" ? view.favorites.has(row.session_id) : status(row.session_id) === filter)) &&
      [row.title || "未命名会话", row.source_label, row.cwd, row.agent_id, project?.name].join(" ").toLowerCase()
        .includes(q);
  }
  for (const row of orderSessions(sessions.filter((s) => !s.archived_at))) {
    const project = view.belongs.get(row.session_id);
    if (project && match(row, project)) projects.get(project.id)?.push(row);
  }
  function reset() {
    setFilter("all");
    setQuery("");
    setAgent("");
    setFiltering(false);
  }
  function back() {
    setMode("active");
    setChoosing(false);
    reset();
  }
  function size(value: boolean) {
    if (thin) setExpanded(!value);
    else {
      setMinimized(value);
      localStorage.setItem("codebridge:compact-tree", value ? "yes" : "no");
    }
  }
  function focusProject(p: WorkbenchProject) {
    back();
    size(false);
    setFolded((ids) => ids.filter((id) => id !== p.id));
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        Array.from(tree.current?.querySelectorAll<HTMLElement>("[data-project]") ?? []).find((el) =>
          el.dataset.project === p.id
        )
          ?.scrollIntoView({ block: "nearest" });
      })
    );
  }
  async function save(edit: Parameters<SidebarProps["onChange"]>[0]) {
    if (saving) return;
    setSaving(true);
    try {
      await onChange(edit);
    } catch (error) {
      onError(messageOf(error));
    } finally {
      setSaving(false);
    }
  }
  function select(row: AgentSession) {
    onSelect(row);
    onClose();
  }
  function rowView(row: AgentSession) {
    const id = row.session_id;
    const title = row.title || "未命名会话";
    const run = status(id);
    const favorite = view.favorites.has(id);
    const active = id === selectedId;
    const archived = !!row.archived_at;
    const hint = [row.source_label, row.cwd, row.agent_id].filter(Boolean).join(" · ");
    return (
      <div key={id} className="cb-leaf" data-active={active} data-phase={run}>
        <button
          type="button"
          className="cb-leaf-title"
          aria-current={active ? "page" : undefined}
          aria-label={"打开会话 " + title}
          aria-description={run==="running" ? "运行中 · "+hint : hint}
          title={hint}
          onClick={() => select(row)}
        >
          {run === "paused"
            ? <i className="cb-pause-dot" aria-label="已暂停" />
            : run === "queued"
            ? <i className="cb-queue-dot" aria-label="已排队" />
            : row.pinned_at
            ? <Pin size={13} />
            : favorite
            ? <StarFilled size={13} />
            : null}
          <span>{title}</span>
          {run === "running" && <LiveBars />}
        </button>
        <RowMenu label={title + " · 更多操作"}>
          {archived
            ? (
              <button
                onClick={async () => {
                  if (await onUpdate(id, { archived: false })) {
                    back();
                    select({ ...row, archived_at: null, trashed: false });
                  }
                }}
              >
                <ReturnTrash />恢复会话
              </button>
            )
            : (
              <>
                {view.editable && (
                  <button
                    disabled={saving}
                    onClick={() => void save({ action: "favorite", id, value: !favorite })}
                  >
                    {favorite ? <StarFilled /> : <Star />}
                    {favorite ? "取消收藏" : "收藏"}
                  </button>
                )}
                <button onClick={() => void onUpdate(id, { pinned: !row.pinned_at })}>
                  <Pin />
                  {row.pinned_at ? "取消置顶" : "置顶"}
                </button>
                <button onClick={() => setEditor({ kind: "renameSession", session: row })}>
                  <Pencil />重命名
                </button>
                {view.editable && (
                  <button onClick={() => setEditor({ kind: "moveSession", session: row })}>
                    <FolderMove />移动到目录
                  </button>
                )}
                <button onClick={() => setEditor({ kind: "archiveSession", session: row })}>
                  <Archive />归档
                </button>
              </>
            )}
          <button
            className="is-danger"
            disabled={props.deleting}
            onClick={() => row.trashed ? void onDelete(id) : setEditor({ kind: "trashSession", session: row })}
          >
            <Trash2 />
            {row.trashed ? "永久删除" : "移入回收站"}
          </button>
        </RowMenu>
      </div>
    );
  }

  function folder(p: WorkbenchProject) {
    const list = projects.get(p.id) ?? [];
    const closed = folded.includes(p.id) && !filtered;
    const known = view.byId.has(p.id);
    const active = view.project?.id === p.id;
    const busy = list.some((row) => status(row.session_id) === "running");
    const Icon = active ? FolderActive : closed ? Folder : list.length ? FolderOpen : FolderEmpty;
    return (
      <section key={p.id} data-project={p.id} className="cb-folder">
        <div className="cb-folder-head">
          <button
            type="button"
            aria-expanded={!closed}
            title={p.cwd || p.name}
            onClick={() => {
              setFolded((ids) => closed ? ids.filter((id) => id !== p.id) : [...ids.filter((id) => id !== p.id), p.id]);
              if (filtered) reset();
            }}
          >
            <ChevronRight size={14} />
            <Icon size={21} />
            <strong>{p.name}</strong>
            {closed && busy && <i className="cb-breathe" aria-label="运行中" />}
          </button>
          {known && p.cwd && (
            <button
              type="button"
              className="cb-tiny"
              aria-label={p.name + " · 新建会话"}
              title="在此目录新建会话"
              onClick={() => setEditor({ kind: "start", project: p })}
            >
              <Plus size={17} />
            </button>
          )}
          {known && (
            <RowMenu label={p.name + " · 管理目录"}>
              <button onClick={() => setEditor({ kind: "renameProject", project: p })}>
                <Pencil />重命名
              </button>
              <button onClick={() => setEditor({ kind: "moveProject", project: p })}>
                <FolderMove />移动到空间
              </button>
              <button className="is-danger" onClick={() => setEditor({ kind: "trashProject", project: p })}>
                <Trash2 />移入回收站
              </button>
            </RowMenu>
          )}
        </div>
        {!closed && (
          <div className="cb-branch">
            {list.length ? list.map(rowView) : <p>{filtered ? "无匹配会话" : "暂无会话"}</p>}
          </div>
        )}
      </section>
    );
  }
  const visible = activeProjects.filter((p) =>
    !filtered || projects.get(p.id)?.length ||
    (q && filter === "all" && !agent && p.name.toLowerCase().includes(q))
  );
  const records = (mode === "archive" ? archive : trashed).filter((row) =>
    match(row, view.belongs.get(row.session_id))
  );
  const deleted = mode === "trash"
    ? removed.filter((x) => !agent && filter === "all" && x.name.toLowerCase().includes(q))
    : [];
  const blank = (
    <div className="cb-tree-blank">
      <FolderSearch size={24} />
      <p>
        {filtered
          ? "没有匹配项"
          : mode === "active"
          ? "还没有项目目录"
          : mode === "trash"
          ? "回收站为空"
          : "暂无归档会话"}
      </p>
      {filtered ? <button onClick={reset}>清除筛选</button> : mode === "active" && view.editable &&
        <button onClick={() => setEditor({ kind: "addProject", space })}>添加项目目录</button>}
    </div>
  );
  const content = (
    <div className="cb-tree">
      <div className="cb-tree-top">
        {mode === "active"
          ? (
            <button
              className="cb-space-name"
              aria-expanded={choosing}
              aria-label={"切换工作空间 · " + space.name}
              onClick={() => {
                setChoosing((v) => !v);
                setFiltering(false);
              }}
            >
              <span className="cb-stack">
                <LayerStack size={20} />
              </span>
              <strong>{space.name}</strong>
              <ChevronsUpDown size={14} />
            </button>
          )
          : (
            <button className="cb-space-name" onClick={back}>
              <span className="cb-stack">
                <ChevronRight size={18} style={{ transform: "rotate(180deg)" }} />
              </span>
              <strong>{mode === "trash" ? "回收站" : "已归档"}</strong>
            </button>
          )}
        <button
          className="cb-tiny"
          type="button"
          aria-label={small ? "关闭工作空间" : "收起侧栏"}
          onClick={() => small ? onClose() : size(true)}
        >
          {small ? <X /> : <PanelLeftClose />}
        </button>
      </div>
      {choosing && (
        <div className="cb-space-list" aria-label="工作空间">
          {view.spaces.filter((item) => !item.trashed).map((item) => (
            <div className="cb-space-item" key={item.id}>
              <button
                onClick={() => {
                  back();
                  onSpace(item);
                }}
                aria-pressed={item.id === space.id}
              >
                <LayerStack size={17} />
                <span>{item.name}</span>
                <small>{view.projects.filter((p) => p.spaceId === item.id && !p.trashed).length} 个目录</small>
                {item.id === space.id && <Check size={15} />}
              </button>
              {view.editable && (
                <RowMenu label={item.name + " · 管理空间"}>
                  <button onClick={() => setEditor({ kind: "renameSpace", space: item })}>
                    <Pencil />重命名
                  </button>
                  <button className="is-danger" onClick={() => setEditor({ kind: "trashSpace", space: item })}>
                    <Trash2 />移入回收站
                  </button>
                </RowMenu>
              )}
            </div>
          ))}
          {view.editable
            ? (
              <button className="cb-create-space" onClick={() => setEditor({ kind: "addSpace", space })}>
                <Plus />新建工作空间
              </button>
            )
            : <p>当前连接仅支持按目录查看</p>}
        </div>
      )}
      {mode === "active" && (
        <button
          type="button"
          className="cb-start-session"
          onClick={() => {
            back();
            if (props.needsProject) setEditor({ kind: "addProject", space });
            else {
              onNew();
              onClose();
            }
          }}
        >
          <SquarePen size={18} />新建会话<kbd>{/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl"} N</kbd>
        </button>
      )}
      <div className="cb-tree-search">
        <Search size={16} />
        <input
          type="search"
          aria-label="搜索工作空间中的会话"
          autoComplete="off"
          placeholder={mode === "active" ? "搜索会话" : mode === "trash" ? "搜索回收站" : "搜索已归档"}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button
          className="cb-tiny"
          aria-expanded={filtering}
          aria-label="筛选会话"
          title="筛选会话"
          data-on={!!agent || filter !== "all"}
          onClick={() => {
            setFiltering((v) => !v);
            setChoosing(false);
          }}
        >
          <Filter size={16} />
        </button>
      </div>
      {filtering && (
        <div className="cb-tree-filters">
          <div>
            {(Object.keys(filters) as FilterState[]).filter((k) => view.editable || k !== "favorite").map((k) => (
              <button
                key={k}
                aria-pressed={filter === k}
                onClick={() => setFilter(k)}
              >
                {filters[k]}
              </button>
            ))}
          </div>
          <div>
            <button aria-pressed={!agent} onClick={() => setAgent("")}>全部 Agent</button>
            {agents.map((a) => (
              <button
                key={a.agent_id}
                aria-pressed={agent === a.agent_id}
                onClick={() => setAgent(a.agent_id)}
              >
                <BrandAgentIcon agentId={a.agent_id} className="size-3.5" />
                {a.display_name}
              </button>
            ))}
          </div>
        </div>
      )}
      {filtered && (
        <button className="cb-filter-clear" onClick={reset}>
          {[agent, filter === "all" ? "" : filters[filter], "清除筛选"].filter(Boolean).join(" · ")}
          <X size={12} />
        </button>
      )}
      {props.deleting ? <p className="cb-tree-problem" role="status">正在删除会话…</p> :
        small && props.notice && <p className="cb-tree-problem" role={props.notice.kind==="error"?"alert":"status"}>{props.notice.text}</p>}
      {view.sidebar?.problem && <p className="cb-tree-problem" role="alert">{view.sidebar.problem}</p>}
      <div className="cb-tree-label">
        <span>{mode === "active" ? "项目目录" : "全部空间"}</span>
        {mode === "active" && (
          <>
            <button
              className="cb-tiny"
              disabled={!activeProjects.length}
              aria-label={allClosed ? "展开全部目录" : "折叠全部目录"}
              title={allClosed ? "展开全部" : "折叠全部"}
              onClick={() => {
                reset();
                setFolded((ids) => [
                  ...ids.filter((id) => !projects.has(id)),
                  ...allClosed ? [] : Array.from(projects.keys()),
                ]);
              }}
            >
              {allClosed ? <ChevronsUpDown size={16} /> : <ChevronsDownUp size={16} />}
            </button>
            {view.editable && (
              <button
                className="cb-tiny"
                title="添加项目目录"
                aria-label="添加项目目录"
                onClick={() => setEditor({ kind: "addProject", space })}
              >
                <FolderPlus size={16} />
              </button>
            )}
          </>
        )}
      </div>
      <div ref={tree} className="cb-tree-scroll" inert={props.deleting}>
        {mode === "active" ? visible.length ? visible.map(folder) : blank : (
          <>
            {deleted.map((item) => (
              <div key={item.id} className="cb-removed">
                {"spaceId" in item ? <Folder size={16} /> : <LayerStack size={16} />}
                <span>{item.name}</span>
                <button
                  disabled={saving}
                  onClick={() =>
                    void save({ id: item.id, action: "spaceId" in item ? "restoreProject" : "restoreSpace" })}
                >
                  恢复
                </button>
              </div>
            ))}
            {records.map(rowView)}
            {!deleted.length && !records.length && blank}
          </>
        )}
      </div>
      <div className="cb-tree-bottom">
        <button
          onClick={() => {
            back();
            if (mode !== "trash") setMode("trash");
          }}
          aria-pressed={mode === "trash"}
        >
          <Trash2 size={16} />回收站{trashCount > 0 && <small>{trashCount}</small>}
        </button>
        <button
          className="cb-tiny"
          aria-label="查看已归档会话"
          title="已归档"
          aria-pressed={mode === "archive"}
          onClick={() => {
            back();
            if (mode !== "archive") setMode("archive");
          }}
        >
          <Archive size={16} />
        </button>
        <button className="cb-tiny" aria-label="刷新目录" title="刷新" onClick={onReload}>
          <RefreshCw size={15} />
        </button>
        <button
          className="cb-tiny"
          aria-label="批量管理会话"
          title="批量管理会话"
          onClick={() => {
            onClose();
            onManage();
          }}
        >
          <Sliders size={16} />
        </button>
      </div>
    </div>
  );
  return (
    <>
      {small
        ? (
          <dialog
            ref={dialog}
            className="cb-tree-drawer"
            aria-label="会话工作空间"
            onCancel={(e) => {
              e.preventDefault();
              onClose();
            }}
            onClick={(e) => {
              if (e.target === e.currentTarget) onClose();
            }}
          >
            {drawer && content}
          </dialog>
        )
        : (
          <aside className="cb-tree-pane" data-rail={collapsed} data-expanded={expanded} aria-label="会话工作空间">
            {collapsed
              ? (
                <div className="cb-rail">
                  <button aria-label="展开侧栏" title="展开侧栏" onClick={() => size(false)}>
                    <PanelLeftOpen />
                  </button>
                  <button
                    aria-label="切换工作空间"
                    title={space.name}
                    onClick={() => {
                      back();
                      size(false);
                      setChoosing(true);
                    }}
                  >
                    <LayerStack />
                  </button>
                  <button
                    className="cb-rail-new"
                    aria-label="新建会话"
                    title="新建会话"
                    onClick={() => {
                      back();
                      if (props.needsProject) setEditor({ kind: "addProject", space });
                      else onNew();
                    }}
                  >
                    <SquarePen />
                  </button>
                  <button
                    aria-label="搜索会话"
                    title="搜索会话"
                    onClick={() => {
                      size(false);
                      requestAnimationFrame(() =>
                        tree.current?.closest(".cb-tree")?.querySelector<HTMLInputElement>("input[type=search]")
                          ?.focus()
                      );
                    }}
                  >
                    <Search />
                  </button>
                  <div>
                    {activeProjects.map((p) => {
                      const Icon = p.id === view.project?.id ? FolderActive : Folder;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          aria-label={p.name}
                          title={p.name}
                          onClick={() => focusProject(p)}
                        >
                          <Icon size={21} />
                          {projects.get(p.id)?.some((row) => status(row.session_id) === "running") && (
                            <i className="cb-breathe" />
                          )}
                        </button>
                      );
                    })}
                    {view.editable && (
                      <button
                        aria-label="添加项目目录"
                        title="添加项目目录"
                        onClick={() => setEditor({ kind: "addProject", space })}
                      >
                        <FolderPlus />
                      </button>
                    )}
                  </div>
                  <button
                    aria-label="回收站"
                    title="回收站"
                    onClick={() => {
                      back();
                      size(false);
                      setMode("trash");
                    }}
                  >
                    <Trash2 />
                  </button>
                  <button aria-label="批量管理会话" title="批量管理会话" onClick={onManage}>
                    <Sliders />
                  </button>
                </div>
              )
              : content}
          </aside>
        )}
      {editor && (
        <WorkspaceEditor
          {...props}
          action={editor}
          onClose={() => {
            setEditor(undefined);
            setChoosing(false);
          }}
        />
      )}
    </>
  );
}
