import { Fragment, useEffect, useRef, useMemo, useState, type KeyboardEvent } from "react";
import { WorkspaceIcon } from "./workspace-icon";
import { ArrowDown, ArrowUp, CornerDownLeft, Search, Terminal, Zap } from "@/components/icons";
import { BrandAgentIcon } from "@/components/brand-agent-icon";
import type { AgentProfile, AgentSession } from "@/lib/types";
import { cn } from "@/lib/utils";
import { relativeTime, statusLabel, areaLabels, type PanelArea, type WorkbenchTarget } from "@/components/workbench-shared";

interface PaletteItem {
  id: string;
  group: string;
  title: string;
  area?: PanelArea;
  keywords?: string;
  hint?: string;
  run: () => void;
}

const shortcuts: Array<[PanelArea, string, string, WorkbenchTarget]> = [
  ["system", "会话与工作区", "队列 排队 闲置 轮换 目录", {config:"session"}],
  ["system", "执行与并发", "Runner 超时 限制 会话池", {config:"runner"}],
  ["system", "模型偏好", "模型 推理 匹配", {config:"models"}],
  ["system", "消息与交互", "消息接收 全员 轮询 @所有人 私聊 回复 预览 进度 问答", {config:"channels"}],
  ["system", "上下文检索", "历史 关联会话 摘录 阈值", {config:"contextRetrieval"}],
  ["system", "自动化调度", "后台 并发 监控 进度卡", {config:"automation"}],
  ["system", "全局告警策略", "告警 巡检 去重 保留 表情 告警设置", {config:"alerts"}],
  ["system", "主机与安全", "主机 权限 身份 监听 端口", {config:"host"}],
  ["channels", "飞书连接", "飞书 机器人 凭据 Feishu", {channel:"feishu"}],
  ["channels", "Telegram 连接", "机器人 凭据", {channel:"telegram"}],
  ["channels", "飞书成员准入", "管理员 群 白名单", {channel:"feishu",section:"members"}],
  ["channels", "Telegram 成员准入", "管理员 白名单", {channel:"telegram",section:"members"}],
  ["channels", "飞书回复规则", "消息 @ 提及", {channel:"feishu",section:"replies"}],
  ["collaboration", "飞书协作权限", "群组授权 成员权限 群权限", {collaboration:"groups"}],
  ["collaboration", "能力目录", "能力包 已上架 停用", {collaboration:"catalog"}],
  ["collaboration", "临时授权", "临时权限", {collaboration:"temporary"}],
  ["collaboration", "授权记录", "操作记录 审计", {collaboration:"audit"}],
  ["tasks", "定时任务", "定时计划 Agent 定时任务 计划 调度 自动化", {taskTab:"agent"}],
  ["tasks", "本地计划", "本机计划 本机任务 本地任务 计划任务", {taskTab:"local"}],
  ["tasks", "推送", "群推送 推送器 推送目标 发布器", {taskTab:"publisher"}],
  ["tasks", "告警群管理", "群告警 告警群 报警 告警规则 负责人 案件 群监控", {taskTab:"alert"}],
  ["agents", "会话回收站", "删除 恢复 清理", {trash:true}],
  ["agents", "已归档会话", "历史会话 归档 存档", {archived:true}],
];

export function CommandPalette({ agents, sessions, canCreate, onClose, onSelectAgent, onSelectSession, onCreateSession, onToggleTheme, onArea }: {
  agents: AgentProfile[];
  sessions: AgentSession[];
  canCreate: boolean;
  onClose: () => void;
  onSelectAgent: (id: string) => void;
  onSelectSession: (session: AgentSession) => void;
  onCreateSession: () => void;
  onToggleTheme: () => void;
  onArea?: (area: PanelArea, target?: WorkbenchTarget) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    element?.querySelector("input")?.focus();
    return () => element?.close();
  }, []);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const items = useMemo<PaletteItem[]>(() => {
    const all: PaletteItem[] = [
      ...((onArea ? Object.keys(areaLabels) : []) as PanelArea[]).map(id => ({
        id: "page:" + id, area:id, group: "导航", title: areaLabels[id],
        keywords: id === "personal" ? "飞书 私聊 文档 提及 @我 我的任务 拟稿 回复 审核 提醒" :
          id === "settings" ? "供应商 显示 密度 配置 默认" : id === "skills" ? "技能 分配" : id === "inbox" ? "审批 异常" : "",
        run: () => onArea?.(id),
      })),
      ...(onArea ? shortcuts.map(([area,title,keywords,target])=>({
        id:"feature:"+title,area,title,keywords,hint:areaLabels[area],group:"功能直达",run:()=>onArea(area,target)
      })) : []),
      ...agents.map((agent) => ({
        id: `agent:${agent.agent_id}`,
        group: "Agent",
        title: agent.display_name,
        hint: statusLabel[agent.status] ?? agent.status,
        run: () => onSelectAgent(agent.agent_id),
      })),
      ...sessions.filter(session => !session.archived_at || query.trim()).map((session) => ({
        id: `session:${session.session_id}`,
        group: session.trashed ? "回收站" : session.archived_at ? "已归档会话" : "会话",
        keywords: [session.agent_id,session.source_label,session.related_task?.name,session.cwd].filter(Boolean).join(" "),
        title: session.title || "未命名会话",
        hint: [session.trashed?"已删除":session.archived_at?"已归档":null, session.source_label, session.cwd?.split("/").filter(Boolean).at(-1),
          relativeTime(session.updated_at)].filter(Boolean).join(" · "),
        run: () => onSelectSession(session),
      })),
      ...(canCreate ? [{ id: "action:new", group: "操作", title: "新建会话", hint: "⌘N", run: onCreateSession }] : []),
      { id: "action:theme", group: "操作", title: "切换主题", hint: "", run: onToggleTheme },
    ];
    const terms = query.toLowerCase().trim().split(/\s+/);
    return all.filter(item => {
      const text = [item.title, item.keywords, item.group].join(" ").toLowerCase();
      return terms.every(term => text.includes(term));
    });
  }, [agents, sessions, query, canCreate, onSelectAgent, onSelectSession, onCreateSession, onToggleTheme, onArea]);


  function handleKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") { event.preventDefault(); onClose(); return; }
    if (event.key === "ArrowDown") { event.preventDefault(); setIndex((i) => Math.max(0, Math.min(i + 1, items.length - 1))); return; }
    if (event.key === "ArrowUp") { event.preventDefault(); setIndex((i) => Math.max(i - 1, 0)); return; }
    if (event.key === "Enter") {
      event.preventDefault();
      const item = items[index];
      if (item) { onClose(); item.run(); }
    }
  }

  let lastGroup = "";
  return <dialog className="cb-find" aria-label="搜索工作台" ref={dialog} onCancel={onClose} onClick={onClose}>
    <div className={cn("cb-search surface-frosted mx-auto w-full max-w-[480px] overflow-hidden rounded-xl border", "border-line-strong", "shadow-panel")} onClick={(event) => event.stopPropagation()}>
      <div className={cn("flex h-11 items-center gap-2 border-b px-3.5", "border-line")}>
        <Search className={cn("size-4 shrink-0", "text-muted")} />
        <input aria-label="命令面板" autoFocus className={cn("min-w-0 flex-1 bg-transparent text-sm outline-none", "text-ink", "placeholder:text-faint")} onChange={(event) => { setIndex(0); setQuery(event.target.value); }} onKeyDown={handleKey} placeholder="搜索功能、配置、Agent 和会话…" value={query} />
        <kbd className={cn("rounded border px-1.5 py-0.5 font-mono text-xs", "text-faint", "border-line")}>esc</kbd>
      </div>
      <div className="cb-find-list overflow-y-auto p-1.5">
        {items.map((item, itemIndex) => {
          const header = item.group !== lastGroup ? (lastGroup = item.group, <div className={cn("px-2.5 pb-1 pt-2 font-brand text-xs font-normal uppercase tracking-[0.1em]", "text-faint")} key={`group-${item.group}`}>{item.group}</div>) : null;
          return <Fragment key={item.id}>{header}<button aria-selected={itemIndex === index} className={cn("flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm", "text-ink", itemIndex === index ? "bg-surface-soft" : "")} onClick={() => { onClose(); item.run(); }} onMouseEnter={() => setIndex(itemIndex)} ref={itemIndex === index ? (node) => node?.scrollIntoView?.({ block: "nearest" }) : undefined} type="button">
            {item.area ? <WorkspaceIcon area={item.area}/> : item.id.startsWith("agent:") ? <BrandAgentIcon agentId={item.id.slice(6)} className="size-3.5 shrink-0" /> : item.id.startsWith("session:") ? <Terminal className={cn("size-3.5 shrink-0", "text-muted")} /> : <Zap className={cn("size-3.5 shrink-0", "text-muted")} />}
            <span className="min-w-0 flex-1 truncate">{item.title}</span>
            {item.hint && <span className={cn("max-w-[43%] truncate font-mono text-xs", "text-faint")} title={item.hint}>{item.hint}</span>}
          </button></Fragment>;
        })}
        {items.length === 0 && <div className={cn("px-3 py-8 text-center text-xs", "text-muted")}>没有找到对应功能或会话，试试「告警」「权限」或「计划」。</div>}
      </div>
      <footer><ArrowUp size={13}/><ArrowDown size={13}/> 选择 <CornerDownLeft size={13}/> 打开</footer>
    </div>
  </dialog>;
}
