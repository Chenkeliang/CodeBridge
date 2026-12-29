import { AlertTriangle, ArrowLeft, CirclePause, MessageCircleQuestion, ShieldCheck, TriangleAlert } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DEFAULT_SELECT_VALUE } from "@/components/workbench-shared";
export const attentionTypes = {
  runtime_approval: { label: "执行步骤审批", icon: ShieldCheck },
  agent_permission: { label: "Agent 权限请求", icon: MessageCircleQuestion },
  paused_queue: { label: "队列已暂停", icon: CirclePause },
  failed_run: { label: "执行待核对", icon: TriangleAlert },
  task_delivery: { label: "投递待核对", icon: TriangleAlert },
};
export const taskInputClass = "w-full min-w-0 rounded-md border border-line-strong bg-surface px-3 py-2 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-muted disabled:opacity-50";
export const taskStatusLabels: Record<string, string> = { claimed: "准备执行", queued: "排队中", running: "运行中", waiting: "等待审批", succeeded: "已完成", failed: "执行失败", cancelled: "已取消", interrupted: "中断，结果待核对", skipped: "本次已跳过" };
export const taskDeliveryLabels: Record<string, string> = { pending: "等待结果投递", sending: "正在发送", sent: "渠道已确认发送", failed: "未完整送达", unknown: "发送结果未确认", suppressed: "按通知设置不发送", local: "仅保存在本地", acknowledged: "已确认无需补发" };
export function taskDate(value: string | null | undefined, timezone?: string, relativeTo?: number): string {
  if (!value) return "—";
  const at = new Date(value);
  if (!Number.isFinite(at.getTime())) return "时间待核对";
  try {
    if (relativeTo === undefined) return at.toLocaleString("zh-CN", { hour12: false, timeZone: timezone || undefined });
    const clock = new Intl.DateTimeFormat("zh-CN", { timeZone: timezone || undefined, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    // Compare calendar dates in the plan's timezone, including on DST changes.
    const date = new Intl.DateTimeFormat("zh-CN", {timeZone:timezone || undefined, year:"numeric", month:"numeric", day:"numeric"});
    const day = (t: Date | number) => {
      const parts = Object.fromEntries(date.formatToParts(t).map(part=>[part.type, Number(part.value)]));
      return Date.UTC(parts.year!, parts.month! - 1, parts.day!);
    };
    const delta = day(at) - day(relativeTo);
    const label = delta === 0 ? "今天" : delta === 86400000 ? "明天" :
      date.format(at);
    const zone = timezone === "" ? " · 本机时间" : clock.resolvedOptions().timeZone === Intl.DateTimeFormat().resolvedOptions().timeZone ? "" : " · " + timezone;
    return label + " " + clock.format(at) + zone;
  } catch(error) {
    if (!(error instanceof RangeError)) throw error;
    return at.toISOString().slice(0,16).replace("T"," ")+" UTC · 时区待核对";
  }
}
export function TaskField({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <label className="resource-field grid min-w-0 content-start gap-1.5 text-sm font-medium text-ink"><span>{label}</span>{children}{hint && <span className="text-xs font-normal leading-5 text-muted">{hint}</span>}</label>;
}
export function TaskSelect({ label, value, options, disabled, onChange }: { label: string; value: string; disabled?: boolean; options: Array<{ value: string; label: string; disabled?: boolean }>; onChange: (value: string) => void }) {
  return <Select disabled={disabled} onValueChange={(next) => onChange(next === DEFAULT_SELECT_VALUE ? "" : next)} value={value || DEFAULT_SELECT_VALUE}>
    <SelectTrigger aria-label={label} className={`${taskInputClass} h-10 text-left`}><SelectValue /></SelectTrigger><SelectContent className="border-line-strong bg-surface text-ink">{options.map((option) => <SelectItem disabled={option.disabled} key={option.value} value={option.value || DEFAULT_SELECT_VALUE}>{option.label}</SelectItem>)}</SelectContent>
  </Select>;
}
/** Status polling discards late responses and never owns an editor's draft or revision. */
export function useTaskResource<T>(loader: () => Promise<T>, poll = true) {
  const [data, setData] = useState<T | null>(null), [error, setError] = useState<string | null>(null), [loading, setLoading] = useState(true);
  const generation = useRef({ value: 0, reading: false });
  const reload = useCallback(async () => {
    const current = ++generation.current.value;
    generation.current.reading = true;
    setLoading(true);
    try { const value = await loader(); if (generation.current.value === current) { setData(value); setError(null); } }
    catch (caught) { if (generation.current.value === current) setError(caught instanceof Error ? caught.message : "读取未完成，请重试"); }
    finally {
      if (generation.current.value === current) {
        generation.current.reading = false;
        setLoading(false);
      }
    }
  }, [loader]);
  useEffect(() => {
    let active = true;
    const epoch = generation.current;
    void Promise.resolve().then(() => { if (active) return reload(); });
    // An interval must not invalidate a slow response. Explicit reloads and new filters still supersede it.
    const timer = poll ? setInterval(() => { if (!document.hidden && !epoch.reading) void reload(); }, 5_000) : undefined;
    return () => { active = false; epoch.value++; epoch.reading=false; if (timer) clearInterval(timer); };
  }, [reload, poll]);
  return { data, error, loading, reload };
}
export function TaskError({ message }: { message: string | null | undefined }) {
  return message ? <p className="resource-error" role="alert"><AlertTriangle size={17} aria-hidden="true"/><span>{message}</span></p> : null;
}

/** Keep the same frame while the assistant chunk and its local inbox load. */
export function PersonalLoading({onInbox}:{onInbox:()=>void}) {
  return <section className="resource-page pa pa-loading" data-detail="false" aria-label="个人工作助手" aria-busy="true">
    <header className="resource-heading">
      <div><h1>个人工作助手</h1><p role="status">正在读取个人事项…</p></div>
      <div className="pa-actions">
        <Button size="sm" onClick={onInbox} variant="ghost"><ArrowLeft size={15}/>待处理</Button>
        <i className="cb-loading-line"/><i className="cb-loading-line"/><i className="cb-loading-line"/>
      </div>
    </header>
    <div className="resource-content pa-body" aria-hidden="true">
      <div className="pa-bar"><i className="cb-loading-line"/><i className="cb-loading-line"/></div>
      <div className="pa-grid">
        <div className="pa-list">
          <div className="pa-filters"><i className="cb-loading-line"/><i className="cb-loading-line"/></div>
          <div className="pa-items">{[1,2,3].map(n=><div key={n} className="pa-item">
            <i className="pa-source cb-loading-line"/>
            <span><i className="cb-loading-line w-3/5"/><i className="cb-loading-line w-5/6"/><i className="cb-loading-line w-1/4"/></span>
          </div>)}</div>
        </div>
        <div className="pa-detail pa-reading"><i className="cb-loading-line w-1/3"/><i className="cb-loading-line w-3/4"/><i className="cb-loading-line w-1/2"/></div>
      </div>
    </div>
  </section>;
}
