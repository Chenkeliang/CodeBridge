import type { TaskAttentionItem } from "@codebridge/core";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  ChevronRight,
  CircleAlert,
  Clock3,
  Inbox,
  Layers3,
  MessageSquare,
  Plus,
  RefreshCw,
  ShieldCheck,
  TriangleAlert,
  Waypoints,
} from "lucide-react";
import { api } from "@/lib/api";
import type { AgentProfile, AgentSession } from "@/lib/types";
import { RoutingMap } from "./routing-map";
import { BrandAgentIcon } from "./brand-agent-icon";
import {
  relativeTime,
  statusLabel,
  workspaceLabel,
  type PanelArea,
  type WorkbenchTarget,
  type Theme,
} from "./workbench-shared";

type Channels = Awaited<ReturnType<typeof api.channelConnections>>["channels"];
type Pending = Awaited<ReturnType<typeof api.pendingTasks>>;
function Trend({ dates, days, now }: { dates: string[]; days: number; now: number }) {
  const counts = Array<number>(16).fill(0);
  for (const date of dates) {
    const i = Math.floor(((now - Date.parse(date)) * 16) / (days * 86400000));
    if (i >= 0 && i < 16) counts[15 - i]++;
  }
  const max = Math.max(...counts, 1);
  const points = counts.map((v, i) => [i * 6, 36 - (v / max) * 31]);
  let d = "M" + points[0];
  for (let i = 1; i < points.length; i++) {
    const [x, y] = points[i],
      [px, py] = points[i - 1];
    d += " C" + (px + 3) + " " + py + " " + (x - 3) + " " + y + " " + x + " " + y;
  }
  return (
    <svg aria-hidden="true" className="spark" viewBox="0 0 92 40">
      <path d={d + "L90 39 L0 39Z"} fill="currentColor" opacity=".09" />
      <path className="trace" d={d} fill="none" stroke="currentColor" strokeWidth="1.7" pathLength="1" />
    </svg>
  );
}

export function Overview({
  theme,
  onPending,
  onItem,
  activeRun,
  agents,
  sessions,
  onArea,
  onSession,
  onAgent,
  onNew,
  onReload,
  loading,
}: {
  activeRun?: { id: string; agent: string };
  onItem: (item: TaskAttentionItem) => void;
  onPending: (total: number | null) => void;
  theme: Theme;
  agents: AgentProfile[];
  sessions: AgentSession[];
  onArea: (area: PanelArea, target?: WorkbenchTarget) => void;
  onSession: (s: AgentSession) => void;
  onAgent: (id: string) => void;
  onNew: () => void;
  onReload: () => Promise<void>;
  loading: boolean;
}) {
  const [channels, setChannels] = useState<Channels | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [failed, setFailed] = useState(false);
  const [days, period] = useState(1);
  const [report, setReport] = useState<"created_at" | "updated_at" | null>(null);
  const [rows, setRows] = useState(4);
  const recent = useRef<HTMLElement>(null);
  const inspect = (key: "created_at" | "updated_at" | null) => {
    setReport(key);
    setRows(key ? 8 : 4);
    if (key)
      recent.current?.scrollIntoView?.({
        block: "nearest",
        behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
      });
  };
  const [now, stamp] = useState(Date.now);
  const [revision, reset] = useState(0);
  const refresh = useCallback(() => {
    reset((x) => x + 1);
    void onReload();
  }, [onReload]);
  useEffect(() => {
    let alive = true;
    let timer: number;
    async function sync() {
      if (!document.hidden) {
        const [links, queue] = await Promise.allSettled([api.channelConnections(), api.pendingTasks()]);
        if (!alive) return;
        setChannels(links.status === "fulfilled" ? links.value.channels : null);
        onPending(queue.status === "fulfilled" ? queue.value.total : null);
        setPending(queue.status === "fulfilled" ? queue.value : null);
        setFailed(links.status === "rejected" || queue.status === "rejected");
        stamp(Date.now());
      }
      if (alive) timer = window.setTimeout(sync, 60000);
    }
    void sync();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [revision, onPending]);
  const list = sessions.filter((s) => !s.archived_at);
  const windowStart = now - days * 86400000;
  const created = list.filter((s) => Date.parse(s.created_at) > windowStart && Date.parse(s.created_at) <= now);
  const updated = list.filter((s) => Date.parse(s.updated_at) > windowStart && Date.parse(s.updated_at) <= now);
  const filtered = report === "created_at" ? created : report === "updated_at" ? updated : list;
  const dateKey = report ?? "updated_at";
  const ready = agents.filter((a) => a.status === "healthy");
  const sources = ["feishu", "telegram"].map((id) => {
    const c = channels?.find((x) => x.channel === id);
    return {
      id,
      label: id === "feishu" ? "飞书" : "Telegram",
      online: !!c?.connected,
      value: !c
        ? "未知"
        : !c.configured
          ? "未配置"
          : c.connected
            ? "已连接"
            : c.connected === false
              ? "断开"
              : "未知",
    };
  });
  sources.push({ id: "web", label: "Web", online: true, value: "本机" });
  const targets = agents.map((a) => ({
    id: a.agent_id,
    label: a.display_name,
    online: a.status === "healthy",
    value:
      a.status === "healthy"
        ? String(list.filter((s) => s.agent_id === a.agent_id).length)
        : (statusLabel[a.status] ?? "未知"),
  }));
  const attention =
    failed ||
    !ready.length ||
    ready.length !== agents.length ||
    channels?.some((x) => x.configured && !x.connected) ||
    !!pending?.issues.length;
  const nav = (side: "channel" | "agent" | "bridge", id: string) => {
    if (side === "agent") {
      if (id) onAgent(id);
      else onArea("settings");
      return;
    }
    if (side === "bridge" || id === "web") onArea("system", { config: "host" });
    else if (id === "feishu" || id === "telegram") onArea("channels", { channel: id });
  };
  const more = (p: PanelArea) => (
    <button className="textbtn" type="button" onClick={() => onArea(p)}>
      全部
      <ArrowRight size={14} />
    </button>
  );
  return (
    <div className="cb-home">
      <div className="cb-page">
        <div className="headline">
          <div className="row">
            <h1>运行总览</h1>
            <span className={"health " + (attention ? "warning" : "")}>
              <i />
              {(!channels && !failed) || loading ? "连接中" : attention ? "需关注" : "连接正常"}
            </span>
          </div>
          <div className="row">
            <button className="icon" title="刷新总览" aria-label="刷新总览" onClick={refresh} disabled={loading}>
              <RefreshCw className={loading ? "animate-spin" : ""} />
            </button>
            <div className="period">
              {[1, 7, 30].map((x) => (
                <button key={x} aria-pressed={x === days} onClick={() => period(x)}>
                  {x === 1 ? "24 小时" : x + " 天"}
                </button>
              ))}
            </div>
            <button className="primary" type="button" onClick={onNew} disabled={!ready.length}>
              <Plus size={16} />
              新建会话
            </button>
          </div>
        </div>
        {failed && (
          <div role="alert" className="notice">
            <CircleAlert size={16} />
            部分数据暂不可用，请刷新后重试。
          </div>
        )}
        <section aria-label="消息渠道与 Agent" className="panel hero">
          <RoutingMap
            activeRun={activeRun}
            left={sources}
            right={
              targets.length > 6
                ? [
                    ...targets.slice(0, 5),
                    { id: "", label: "全部 Agent", value: String(targets.length), online: true },
                  ]
                : targets
            }
            theme={theme}
            onNode={nav}
          />
          <div className="metrics">
            {(
              [
                ["新增会话", created, "created_at", MessageSquare],
                ["近期活跃", updated, "updated_at", Clock3],
              ] as const
            ).map(([label, items, key, I]) => (
              <button
                key={label}
                type="button"
                className="metric"
                title={label + "（未归档会话）"}
                aria-pressed={report === key}
                onClick={() => inspect(report === key ? null : key)}
              >
                <div className="m-label">
                  <I size={15} />
                  {label}
                </div>
                <div className="m-data" key={days}>
                  <b>{loading ? "—" : items.length.toLocaleString()}</b>
                  <Trend days={days} now={now} dates={items.map((s) => s[key])} />
                </div>
              </button>
            ))}
            {(
              [
                ["可用 Agent", targets, "settings", Layers3],
                ["已连接渠道", sources, "channels", Waypoints],
              ] as const
            ).map(([label, items, key, I]) => (
              <div key={key} className="metric cb-availability">
                <button type="button" className="m-label" onClick={() => onArea(key)}>
                  <I size={15} />
                  {label}
                  <strong>
                    {key === "channels" && !channels ? "—" : items.filter((x) => x.online).length} / {items.length}
                  </strong>
                  <ChevronRight size={13} />
                </button>
                <div className="cb-state-cloud">
                  {items.slice(0, items.length > 4 ? 3 : 4).map((x) => (
                    <button
                      key={x.id}
                      type="button"
                      data-ready={x.online}
                      onClick={() => nav(key === "settings" ? "agent" : "channel", x.id)}
                      title={x.label + " · " + (key === "settings" && x.online ? "就绪" : x.value)}
                    >
                      <i />
                      <span>{x.label}</span>
                    </button>
                  ))}
                  {items.length > 4 && (
                    <button type="button" onClick={() => onArea(key)}>
                      + {items.length - 3}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
        <div className="lower" data-prioritize={!!pending?.items.length && !report}>
          <section className="panel" ref={recent}>
            <div className="ptitle">
              <h2 aria-live="polite">
                {report ? (report === "created_at" ? "新增会话" : "近期活跃") + " · " + filtered.length : "最近会话"}
              </h2>
              {report ? (
                <button type="button" className="textbtn" onClick={() => inspect(null)}>
                  清除筛选
                </button>
              ) : (
                more("agents")
              )}
            </div>
            {filtered.length === 0 ? (
              <p className="empty">
                {loading ? "正在加载会话…" : report ? "这个时间段没有匹配的会话" : "暂无会话，点击新建会话开始"}
              </p>
            ) : (
              [...filtered]
                .sort((a, b) => Date.parse(b[dateKey]) - Date.parse(a[dateKey]))
                .slice(0, rows)
                .map((s) => {
                  const a = agents.find((x) => x.agent_id === s.agent_id);
                  return (
                    <button type="button" className="feedrow" key={s.session_id} onClick={() => onSession(s)}>
                      <div className="feedname">
                        <div className={"tile " + s.agent_id}>
                          <BrandAgentIcon agentId={s.agent_id} className="size-[18px]" />
                        </div>
                        <div className="min">
                          {s.title || "未命名会话"}
                          <div className="small">
                            {a?.display_name ?? s.agent_id} <i>·</i> {workspaceLabel(s)}
                          </div>
                        </div>
                      </div>
                      <span className={"badge " + (s.status === "active" ? "ok" : "off")}>
                        <i />
                        {s.status === "active" ? "活跃" : (statusLabel[s.status] ?? s.status)}
                      </span>
                      <time dateTime={s[dateKey]}>{relativeTime(s[dateKey])}</time>
                      <ChevronRight size={15} className="endchev" />
                    </button>
                  );
                })
            )}
            {report && rows < filtered.length && (
              <button type="button" className="foot-link" onClick={() => setRows((n) => n + 8)}>
                加载更多会话{" "}
                <span>
                  {rows} / {filtered.length}
                </span>
              </button>
            )}
          </section>
          <section className="panel">
            <div className="ptitle">
              <h2>待处理 {pending && <span className="n">{pending.total}</span>}</h2>
              {more("inbox")}
            </div>
            {pending?.items.slice(0, 3).map((item) => {
              const warn = item.kind === "failed_run" || item.kind === "task_delivery",
                I = warn ? TriangleAlert : item.kind === "runtime_approval" ? Clock3 : ShieldCheck;
              return (
                <button type="button" className="issue" key={item.id} onClick={() => onItem(item)}>
                  <div className={"tile " + (warn ? "error" : item.kind === "runtime_approval" ? "blue" : "warning")}>
                    <I size={17} />
                  </div>
                  <div className="grow">
                    <strong>{item.title}</strong>
                    <p className="small">
                      {agents.find((a) => a.agent_id === item.agentId)?.display_name || item.agentId || "任务"}{" "}
                      <i>·</i> {relativeTime(item.updatedAt)}
                    </p>
                  </div>
                  <ChevronRight size={16} />
                </button>
              );
            })}
            {!pending?.items.length && (
              <div className="empty">
                <Inbox size={24} />
                {pending
                  ? pending.issues.length
                    ? "部分来源待核实"
                    : "暂时没有待办"
                  : failed
                    ? "加载失败，请重试"
                    : "正在同步…"}
              </div>
            )}
            <button type="button" className="foot-link" onClick={() => onArea("tasks")}>
              <Clock3 size={15} />
              自动化任务
              <ArrowRight size={14} />
            </button>
          </section>
        </div>
      </div>
    </div>
  );
}
