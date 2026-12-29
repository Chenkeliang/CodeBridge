import type { TaskAttentionItem, WorkbenchActivity } from "@codebridge/core";
import { type CSSProperties, useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  ArrowUpRight,
  ChevronRight,
  CircleAlert,
  Inbox,
  Layers3,
  Plus,
  RefreshCw,
} from "@/components/icons";
import { api } from "@/lib/api";
import type { AgentProfile, AgentSession } from "@/lib/types";
import "./overview.css";
import { ChannelShare, Count, DotPlot, Pulse } from "./overview-dials";
import { Hands } from "./overview-hands";
import { RoutingMap } from "./routing-map";
import { BrandAgentIcon } from "./brand-agent-icon";
import { attentionTypes } from "./task-ui";
import {
  type PanelArea,
  relativeTime,
  statusLabel,
  type Theme,
  type WorkbenchTarget,
  workspaceLabel,
} from "./workbench-shared";

type Channels = Awaited<ReturnType<typeof api.channelConnections>>["channels"];
type Pending = Awaited<ReturnType<typeof api.pendingTasks>>;
export function Overview({
  detecting,
  hasStats,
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
  detecting?: boolean;
  hasStats?: boolean;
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
  const [bots, setBots] = useState<import("@codebridge/core").BotSummary>();
  const [pending, setPending] = useState<Pending | null>(null);
  const [failed, setFailed] = useState(false);
  const [days, period] = useState(1);
  const [report, setReport] = useState<"created_at" | "updated_at" | null>(null);
  const [rows, setRows] = useState(3);
  const [scheduled, setScheduled] = useState<Awaited<ReturnType<typeof api.agentTasks>>>();
  const [activity, setActivity] = useState<{ days: number; counts: WorkbenchActivity }>();
  const showRoutes = useRef<HTMLButtonElement>(null);
  const [paused, pause] = useState(() => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false);
  useEffect(() => {
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const update = () => pause(!!media?.matches);
    media?.addEventListener?.("change", update);
    return () => media?.removeEventListener?.("change", update);
  }, []);
  const recent = useRef<HTMLElement>(null);
  const inspect = (key: "created_at" | "updated_at" | null) => {
    setReport(key);
    setRows(key ? 8 : 3);
    if (key) {
      recent.current?.scrollIntoView?.({
        block: "nearest",
        behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
      });
    }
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
        const signal = AbortSignal.timeout(15_000);
        const results = await Promise.allSettled([
          api.channelConnections(signal).then(data => { if (alive) { setChannels(data.channels); setBots(data.bots); } }),
          api.pendingTasks(undefined, 0, signal).then(data => {
            if (!alive) return;
            setPending(data);
            onPending(data.total);
          }),
          Promise.resolve().then(() => api.agentTasks(signal)).then(data => {
            if (alive && Array.isArray(data?.tasks)) setScheduled(data);
          }),
        ]);
        if (!alive) return;
        if (results[0].status === "rejected") { setChannels(null); setBots(undefined); }
        if (results[1].status === "rejected") { onPending(null); setPending(null); }
        if (results[2].status === "rejected") setScheduled(undefined);
        setFailed(results.some(r => r.status === "rejected"));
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
  useEffect(() => {
    if (!hasStats) return;
    let alive = true;
    void api.workbenchActivity(days).then((counts) => {
      if (alive) setActivity({ days, counts });
    })
      .catch(() => {
        if (alive) setActivity(undefined);
      });
    return () => {
      alive = false;
    };
  }, [days, hasStats, now]);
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
      value: !c ? "未知" : !c.configured ? "未配置" : c.connected ? "已连接" : c.connected === false ? "断开" : "未知",
    };
  });
  const slack = channels?.find(x => x.channel === "slack");
  const slackReady = !!(slack?.configured && slack.enabled && slack.connected && slack.installationVerified && slack.paired);
  if (slack) sources.push({
    id: "slack", label: "Slack", online: slackReady,
    value: !slack.configured ? "未配置" : !slack.enabled ? "已暂停" : !slack.connected ? "断开"
      : !slack.paired ? "待配对" : !slack.installationVerified ? "待核实" : "已绑定",
  });
  if (bots?.total) sources.push({
    id:"bots", label:"机器人", online:bots.ready>0 && !bots.attention,
    value: bots.enabled ? bots.ready + "/" + bots.enabled + " 可用" : "已暂停",
  });
  sources.push({ id: "web", label: "Web", online: true, value: "本机" });
  const targets = agents.map((a) => ({
    id: a.agent_id,
    label: a.display_name,
    online: a.status === "healthy",
    value: a.status === "healthy"
      ? String(list.filter((s) => s.agent_id === a.agent_id).length)
      : (statusLabel[a.status] ?? "未知"),
  }));
  const attention = failed ||
    !ready.length ||
    agents.some(agent => agent.status === "unavailable") ||
    channels?.some((x) => x.channel === "slack" ? x.enabled && !slackReady : x.configured && !x.connected) ||
    !!bots?.attention || !!pending?.issues.length;
  const nav = (side: "channel" | "agent" | "bridge", id: string) => {
    if (side === "agent") {
      if (id) onAgent(id);
      else onArea("settings");
      return;
    }
    if (side === "bridge" || id === "web") onArea("system", { config: "host" });
    else if (id === "feishu" || id === "telegram" || id === "slack" || id === "bots") onArea("channels", { channel: id });
  };
  const more = (p: PanelArea) => (
    <button className="textbtn" type="button" onClick={() => onArea(p)}>
      全部
      <ArrowRight size={14} />
    </button>
  );

  const connected = sources.filter((s) => s.id !== "web" && s.online);
  const plans = scheduled?.tasks.filter((t) => !t.lifecycle) ?? [];
  const enabled = plans.filter((t) => t.enabled);
  const scheduler = scheduled?.scheduler;
  const next = enabled.filter((t) =>
    t.nextRunAt && Date.parse(t.nextRunAt) >= now && t.pendingReviewAttemptId === undefined
  )
    .sort((a, b) => Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!))[0]?.nextRunAt;
  const enabledLabel = !scheduler
    ? "状态待核实"
    : scheduler.maintenance
    ? "维护中"
    : scheduler.lastError
    ? "调度异常"
    : !scheduler.running
    ? "调度已关闭"
    : next
    ? new Date(next).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })
    : "暂无后续计划";
  const busy = loading;
  const checking = !failed && (!channels || !pending || !scheduled);
  const firstCheck = !ready.length && detecting;
  const disconnected = agents.some(agent => agent.status === "unavailable" || agent.setup?.runtime === "unavailable");
  const unhealthy = attention || !!scheduler?.lastError || !!scheduler?.maintenance;
  const needsReview = pending?.items.some(item=>item.kind==="task_delivery" || item.kind==="failed_run");
  const newest = report === "created_at";
  const series = newest ? created : updated;
  const showMetrics = activity?.days === days ? activity.counts : null;
  const openMap = () => showRoutes.current?.click();
  return (
    <div className="cb-home" data-frozen={paused}>
      <section className="cb-hero" aria-label="系统状态">
        <Hands paused={paused} theme={theme} />
        <div className="cb-hero-copy">
          <span className="health" data-alert={!busy && !firstCheck && unhealthy}>
            <i />
            {busy ? "正在连接" : firstCheck ? "正在检测" : !ready.length ? (disconnected ? "请检查运行环境" : "等待配置") : unhealthy ? "系统需关注" : checking ? "正在核对状态" : "服务运行正常"}
          </span>
          <p className="cb-hero-title">
            {busy ? "连接中" : firstCheck ? "检测中" : !ready.length ? (disconnected ? "暂不可用" : "连接 Agent") : unhealthy ? "需要关注" : checking || pending?.total ? "可以开始" : "一切就绪"}
            <em>.</em>
          </p>
          <div className="cb-hero-facts">
            <button type="button" onClick={() => onArea("settings")}>
              <b>{busy ? "—" : ready.length}</b> 个 Agent 在线
            </button>
            <i>·</i>
            <button type="button" onClick={() => onArea("inbox")}>
              {pending
                ? (
                  <>
                    <b>{pending.total}</b> 项待处理{needsReview && <span className="text-danger"> · 有待核对结果</span>}
                  </>
                )
                : "待办待核对"}
            </button>
          </div>
          <button type="button" className="cb-hero-action" disabled={busy} onClick={onNew}>
            {ready.length ? <Plus size={19} /> : <Layers3 size={17} />}
            {busy || ready.length ? "新建会话" : firstCheck || disconnected ? "查看 Agent" : "配置 Agent"}
          </button>
        </div>
      </section>
      <div className="cb-page">
        <div className="headline">
          <h1>运行总览</h1>
          <div className="cb-overview-controls">
            <div className="period" aria-label="统计周期">
              {[1, 7, 30].map((x) => (
                <button type="button" key={x} aria-pressed={x === days} onClick={() => period(x)}>
                  {x === 1 ? "24 小时" : x + " 天"}
                </button>
              ))}
            </div>
            <button
              className="icon"
              type="button"
              title="刷新总览"
              aria-label="刷新总览"
              onClick={refresh}
              disabled={loading}
            >
              <RefreshCw size={16} className={loading ? "animate-spin" : ""} />
            </button>
            <RoutingMap
              theme={theme}
              activeRun={activeRun}
              left={sources}
              right={targets.length > 6
                ? [...targets.slice(0, 5), { id: "", label: "全部 Agent", value: String(targets.length), online: true }]
                : targets}
              onNode={nav}
              paused={paused}
              pause={pause}
              trigger={showRoutes}
            />
          </div>
        </div>
        {(failed || !!pending?.issues.length || !!scheduler?.lastError) && (
          <div role="alert" className="notice">
            <CircleAlert size={16} />
            {pending?.issues.length
              ? "部分来源待核实"
              : scheduler?.lastError
              ? "调度最近一次检查失败"
              : "部分数据暂不可用，请刷新后重试。"}
          </div>
        )}
        <section aria-label="消息渠道与 Agent" className="cb-metrics">
          <button type="button" className="cb-dial cb-dark-dial" onClick={openMap} title="查看连接拓扑和 Agent 详情">
            <span className="cb-dial-label">
              Agent 状态<ArrowUpRight size={16} />
            </span>
            <Pulse ready={!busy && ready.length > 0 && !agents.some(a => a.status === "unavailable")} />
            <span className="cb-dial-bottom">
              <i />
              {busy
                ? "连接中"
                : !ready.length
                ? "暂无可用 Agent"
                : ready.length === agents.length
                ? "全部就绪"
                : agents.some(a => a.status === "unavailable") ? "部分不可用" : "其余可选配"}
              <b>{String(ready.length).padStart(2, "0")} / {String(agents.length).padStart(2, "0")}</b>
            </span>
          </button>
          <div className="cb-dial cb-trend-dial">
            <button
              className="metric"
              type="button"
              title="按更新时间筛选会话"
              aria-pressed={report === "updated_at"}
              onClick={() => inspect(report === "updated_at" ? null : "updated_at")}
            >
              <span className="cb-dial-label">
                {newest ? "新增会话" : "活跃会话"}
                <ArrowUpRight size={16} />
              </span>
              <span className="cb-dial-value">
                {loading ? "—" : <Count value={series.length} />}
                <span>近 {days === 1 ? "24 小时" : days + " 天"}</span>
              </span>
              <DotPlot key={days + dateKey} now={now} dates={series.map((s) => s[dateKey])} days={days} />
            </button>
            <button
              type="button"
              className="cb-dial-secondary"
              title={newest ? "返回活跃会话" : "查看新增会话"}
              aria-pressed={newest}
              onClick={() => inspect(newest ? null : "created_at")}
            >
              {newest ? "活跃" : "新增"} {newest ? updated.length : created.length}
            </button>
          </div>
          <button
            className="cb-dial cb-plans"
            type="button"
            onClick={() => onArea("tasks")}
            title="查看调度和自动化任务"
          >
            <span className="cb-dial-label">
              自动化任务<ArrowUpRight size={16} />
            </span>
            {scheduled
              ? (
                <>
                  <span className="cb-dial-value">
                    <Count value={enabled.length} />
                    <b>/ {plans.length}</b>
                    <span>已启用</span>
                  </span>
                  <span className="cb-task-bars" aria-hidden="true">
                    {Array.from(
                      { length: Math.min(15, plans.length || 8) },
                      (_, i) => (
                        <i
                          key={i}
                          style={{
                            "--level": Math.max(
                                  0,
                                  Math.min(
                                    1,
                                    enabled.length / Math.max(1, plans.length) * Math.min(15, plans.length) - i,
                                  ),
                                ) * 100 + "%",
                          } as CSSProperties}
                        />
                      ),
                    )}
                  </span>
                  <span className="cb-dial-bottom">
                    {next && scheduler?.running && !scheduler.maintenance && !scheduler.lastError
                      ? "下次触发"
                      : "调度状态"}
                    <b>{enabledLabel}</b>
                  </span>
                </>
              )
              : (
                <span className="cb-dial-unavailable">
                  {loading ? "正在读取…" : "查看计划与调度状态"}
                  <ChevronRight size={16} />
                </span>
              )}
          </button>
          <button
            className="cb-dial cb-dark-dial cb-source-dial"
            type="button"
            onClick={openMap}
            title={showMetrics ? "统计各渠道和 Web 的新消息，不含导入历史和后台任务" : "查看渠道连接状态"}
          >
            <span className="cb-dial-label">
              {showMetrics ? "消息来源" : "已连接渠道"}
              <ArrowUpRight size={16} />
            </span>
            {showMetrics ? <ChannelShare key={days} counts={showMetrics} showSlack={slack?.configured} /> : (
              <>
                <span className="cb-dial-value">
                  {channels ? <Count value={connected.length} /> : "—"}
                  <span>外部渠道</span>
                </span>
                <span className="cb-source-list">
                  {sources.map((s) => (
                    <span key={s.id}>
                      {s.label}
                      <b>{s.value}</b>
                    </span>
                  ))}
                </span>
              </>
            )}
          </button>
        </section>
        <div className="lower" data-prioritize={!!pending?.items.length && !report}>
          <section className="panel" ref={recent}>
            <div className="ptitle">
              <h2 aria-live="polite">
                {report ? (report === "created_at" ? "新增会话" : "近期活跃") + " · " + filtered.length : "最近会话"}
              </h2>
              {report
                ? (
                  <button type="button" className="textbtn" onClick={() => inspect(null)}>
                    清除筛选
                  </button>
                )
                : (
                  more("agents")
                )}
            </div>
            {filtered.length === 0
              ? (
                <p className="empty">
                  {loading ? "正在加载会话…" : report ? "这个时间段没有匹配的会话" : "暂无会话，点击新建会话开始"}
                </p>
              )
              : (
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
                              {s.source_label && s.source_label !== "本地会话" && " · " + s.source_label}
                            </div>
                          </div>
                        </div>

                        <time dateTime={s[dateKey]}>{relativeTime(s[dateKey])}</time>
                        <ChevronRight size={15} className="endchev" />
                      </button>
                    );
                  })
              )}
            {rows < filtered.length && (
              <button
                type="button"
                className="foot-link"
                onClick={() => setRows((n) => n + 8)}
              >
                加载更多会话{" "}
                <span>
                  {rows} / {filtered.length}
                </span>
              </button>
            )}
          </section>
          <section className="panel">
            <div className="ptitle">
              <h2>待处理</h2>
              {more("inbox")}
            </div>
            {pending?.items.slice(0, 3).map((item) => {
              const warn = item.kind === "failed_run" || item.kind === "task_delivery";
              const {icon:Icon, label} = attentionTypes[item.kind];
              return (
                <button type="button" className="issue" key={item.id} onClick={() => onItem(item)}>
                  <div className={"tile " + (warn ? "error" : item.kind === "runtime_approval" ? "blue" : "warning")}>
                    <Icon size={17} />
                  </div>
                  <div className="grow">
                    <strong>{item.title}</strong>
                    <p className="small">
                      {label} <i>·</i>{" "}
                      {item.agentId && <>{agents.find(a=>a.agent_id===item.agentId)?.display_name || item.agentId} <i>·</i></>}
                      {" "}
                      {relativeTime(item.updatedAt)}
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
                  ? pending.issues.length ? "部分来源待核实" : "暂时没有待办"
                  : failed
                  ? "加载失败，请重试"
                  : "正在同步…"}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
