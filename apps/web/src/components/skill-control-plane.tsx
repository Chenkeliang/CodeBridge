import "./resource-pages.css";
import "./agent-distribution.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Activity,
  Boxes,
  FolderSearch,
  Network,
  ShieldCheck,
  BookOpen,
  Check,
  ChevronRight,
  FolderPlus,
  Link2,
  LoaderCircle,
  RefreshCw,
  Search,
  X,
} from "@/components/icons";
import { BrandAgentIcon } from "@/components/brand-agent-icon";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { api, request } from "@/lib/api";
import type { ManagedChannel } from "@codebridge/core";
import { useTaskResource } from "./task-ui";
import type {
  SkillAgentId,
  SkillCatalogEntry,
  SkillCatalogSnapshot,
  SkillMutationKind,
  SkillMutationPlan,
  SkillProjectionState,
  SkillSourceKind,
} from "@/lib/types";
import { cn } from "@/lib/utils";

type SkillTab = "catalog" | "assignment" | "reconcile" | "activity";
const viewIcons = { catalog: Boxes, assignment: Network, reconcile: ShieldCheck, activity: Activity };
type ActivityEntry = { id: string; label: string; detail: string; kind: "ok" | "error" };

const SOURCE_LABELS: Record<SkillSourceKind, string> = {
  shared: "共享主目录",
  disabled: "全局停用目录",
  adopted: "已登记目录",
  agent_native: "Agent 原生",
};

const STATE_LABELS: Record<SkillProjectionState, string> = {
  follows_global: "跟随全局",
  linked: "目录可见",
  absent: "未分发",
  conflict: "目标冲突",
  broken: "软链断开",
};

const projectionIssue = (state:SkillProjectionState) =>
  state==="conflict" || state==="broken" || !Object.hasOwn(STATE_LABELS,state);
const projectionLabel = (state:SkillProjectionState) =>
  Object.hasOwn(STATE_LABELS,state) ? STATE_LABELS[state] : "状态待核对";

export function SkillControlPlanePage({ onNotify }: {
  onNotify: (message: string, kind?: "info" | "error") => void;
}) {
  const [snapshot, setSnapshot] = useState<SkillCatalogSnapshot | null>(null);
  const [tab, setTab] = useState<SkillTab>("catalog");
  const [query, setQuery] = useState("");
  const [source, setSource] = useState<"all" | SkillSourceKind>("all");
  const [state, setState] = useState<"all" | "healthy" | "issue">("all");
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<SkillCatalogEntry | null>(null);
  const [preview, setPreview] = useState<SkillMutationPlan | null>(null);
  const [previewing, setPreviewing] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [activities, setActivities] = useState<ActivityEntry[]>([]);

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    setError(null);
    try {
      setSnapshot(await api.skills());
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let live = true;
    queueMicrotask(() => { if (live) void load(); });
    return () => { live = false; };
  }, [load]);

  const filtered = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return (snapshot?.skills ?? []).filter((skill) => {
      if (source !== "all" && skill.source_kind !== source) return false;
      const hasIssue = !skill.can_apply
        || skill.global_state === "split_brain"
        || skill.global_state === "invalid"
        || skill.targets.some((target) => projectionIssue(target.state));
      if (state === "healthy" && hasIssue) return false;
      if (state === "issue" && !hasIssue) return false;
      if (!normalized) return true;
      return [skill.name, skill.description ?? "", skill.source_path, ...skill.tags]
        .join(" ").toLowerCase().includes(normalized);
    });
  }, [query, snapshot, source, state]);

  const issues = useMemo(() => (snapshot?.skills ?? []).flatMap((skill) =>
    skill.targets
      .filter((target) => projectionIssue(target.state))
      .map((target) => ({ skill, target })),
  ), [snapshot]);
  const packageIssues = useMemo(() => (snapshot?.skills ?? []).filter((skill) => (
    !skill.can_apply || skill.global_state === "split_brain" || skill.global_state === "invalid"
  )), [snapshot]);

  function record(label: string, detail: string, kind: ActivityEntry["kind"] = "ok") {
    setActivities((current) => [
      { id: crypto.randomUUID(), label, detail, kind },
      ...current,
    ].slice(0, 20));
  }

  async function addSource() {
    setAdding(true);
    setError(null);
    try {
      const result = await api.pickSkillSource();
      if ("cancelled" in result) return;
      setSnapshot(result);
      record("Source 已登记", "Runner 已重新扫描本机 Skill 目录");
      onNotify("Skill Source 已登记");
    } catch (caught) {
      const message = messageOf(caught);
      setError(message);
      record("Source 登记失败", message, "error");
      onNotify(message, "error");
    } finally {
      setAdding(false);
    }
  }

  async function requestAssignmentPreview(skill: SkillCatalogEntry, agentId: SkillAgentId, enabled: boolean) {
    const key = `${skill.id}:${agentId}`;
    setPreviewing(key);
    setError(null);
    try {
      setPreview(await api.previewSkillAssignment({
        skill_id: skill.id,
        agent_id: agentId,
        enabled,
      }));
    } catch (caught) {
      const message = messageOf(caught);
      setError(message);
      onNotify(message, "error");
    } finally {
      setPreviewing(null);
    }
  }

  async function requestSkillPreview(skill: SkillCatalogEntry, kind: Exclude<SkillMutationKind, "assignment">) {
    setPreviewing(`${skill.id}:${kind}`);
    setError(null);
    try {
      const next = kind === "adopt"
        ? await api.previewSkillAdopt(skill.id)
        : kind === "unmanage"
          ? await api.previewSkillUnmanage(skill.id)
          : await api.previewSkillGlobalState(skill.id, skill.global_state !== "enabled");
      setPreview(next);
    } catch (caught) {
      const message = messageOf(caught);
      setError(message);
      onNotify(message, "error");
    } finally {
      setPreviewing(null);
    }
  }

  async function applyMutation() {
    if (!preview) return;
    setApplying(true);
    setError(null);
    try {
      const result = await api.applySkillPlan(preview.kind, preview.plan_id);
      setSnapshot(result.snapshot);
      record("Skill 变更已应用", `${preview.skill_id} · ${preview.kind}`);
      setPreview(null);
      setSelected(null);
      onNotify("Skill 变更已应用");
    } catch (caught) {
      const message = messageOf(caught);
      setError(message);
      record("Skill 变更失败", message, "error");
      onNotify(message, "error");
    } finally {
      setApplying(false);
    }
  }

  return <section aria-label="Skill 管理" className="resource-page flex min-h-0 flex-1 flex-col overflow-hidden">
    <header className="resource-heading">
      <div className="min-w-0">
        <h1 className={cn("truncate font-brand text-xl font-normal tracking-tight", "text-ink")}>Skills</h1>
      </div>
      <div className="flex shrink-0 gap-2">
        <button aria-label="重新扫描 Skill" className={actionClass(false)} disabled={loading} onClick={() => void load()} title="重新扫描 Skill" type="button">
          <RefreshCw className={cn("size-4", loading && "animate-spin")} /><span className="hidden sm:inline">重新扫描</span>
        </button>
        <button aria-label="添加 Skill" className={actionClass(true)} disabled={adding} onClick={() => void addSource()} title="添加本机 Skill Source" type="button">
          {adding ? <LoaderCircle className="size-4 animate-spin" /> : <FolderPlus className="size-4" />}<span className="hidden sm:inline">添加 Skill</span>
        </button>
      </div>
    </header>

    <div className="resource-content resource-scroll min-h-0 overflow-x-hidden overflow-y-auto">
      {error && <div className={cn("mb-4 flex items-start gap-2 rounded-md border px-3 py-2.5 text-xs", "bg-danger-soft text-danger border-line-strong")} role="alert"><AlertTriangle className="mt-0.5 size-3.5 shrink-0" /><span className="min-w-0 flex-1">{error}</span><button aria-label="关闭错误" onClick={() => setError(null)} type="button"><X className="size-3.5" /></button></div>}

      <details className="cb-skill-stats"><summary>技能概况 <ChevronRight size={14}/></summary><div className="resource-metrics mb-5">
        <Metric label="技能目录" note={`${snapshot?.summary.sources ?? 0} 类来源`} value={snapshot?.summary.total ?? 0} />
        <Metric label="目录投影" note="含 Agent 原生目录" value={snapshot?.summary.linked ?? 0} />
        <Metric label="目标 Agent" note="运行环境" value={snapshot?.targets.length ?? 0} />
        <Metric label="需要处理" note="冲突与断链" tone="warning" value={snapshot?.summary.issues ?? 0} />
      </div></details>

      <nav aria-label="Skill 管理视图" className="resource-tabs mb-5">
        {([
          ["catalog", "技能目录"],
          ["assignment", "Agent 分发"],
          ["reconcile", "软链对账"],
          ["activity", "活动记录"],
        ] as Array<[SkillTab, string]>).map(([id, label]) => { const Icon = viewIcons[id]; return <button aria-pressed={tab === id} key={id} onClick={() => setTab(id)} type="button"><Icon size={15}/>{label}</button>; })}
      </nav>

      {tab === "catalog" && <CatalogView
        agents={snapshot?.targets ?? []}
        filtered={filtered}
        loading={loading}
        query={query}
        source={source}
        state={state}
        total={snapshot?.skills.length ?? 0}
        onQuery={setQuery}
        onSelect={setSelected}
        onSource={setSource}
        onState={setState}
      />}

      {tab === "assignment" && <AssignmentView
        previewing={previewing}
        snapshot={snapshot}
        onPreview={(skill, agentId, enabled) => void requestAssignmentPreview(skill, agentId, enabled)}
      />}

      {tab === "reconcile" && <ReconcileView issues={issues} packageIssues={packageIssues} />}
      {tab === "activity" && <ActivityView activities={activities} scannedAt={snapshot?.scanned_at ?? null} />}
    </div>

    {selected && !preview && <SkillDrawer
      agents={snapshot?.targets ?? []}
      previewing={previewing}
      skill={selected}
      error={preview ? null : error}
      onClose={() => setSelected(null)}
      onPreview={(kind) => void requestSkillPreview(selected, kind)}
    />}
    {preview && <PreviewDialog error={error} applying={applying} preview={preview} onApply={() => void applyMutation()} onClose={() => setPreview(null)} />}
  </section>;
}

function Metric({ label, value, note, tone }: { label: string; value: number; note: string; tone?: "warning" }) {
  return <div className="flex min-w-0 items-baseline gap-2 text-xs" title={note}>
    <span className="text-muted">{label}</span><span className={cn("font-mono text-sm font-semibold tabular-nums", tone === "warning" && value > 0 ? "text-warning" : "text-ink")}>{value}</span><span className="hidden text-faint xl:inline">{note}</span>
  </div>;
}

function CatalogView({ agents, filtered, loading, query, source, state, total, onQuery, onSelect, onSource, onState }: {
  agents: SkillCatalogSnapshot["targets"];
  filtered: SkillCatalogEntry[];
  loading: boolean;
  query: string;
  source: "all" | SkillSourceKind;
  state: "all" | "healthy" | "issue";
  total: number;
  onQuery: (value: string) => void;
  onSelect: (skill: SkillCatalogEntry) => void;
  onSource: (value: "all" | SkillSourceKind) => void;
  onState: (value: "all" | "healthy" | "issue") => void;
}) {
  return <>
    <div className="mb-4 grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-[minmax(120px,1fr)_120px_120px] lg:grid-cols-[minmax(220px,360px)_132px_132px_minmax(0,1fr)]">
      <label className={cn("col-span-2 flex h-9 min-w-0 items-center gap-2 rounded-md border px-3 sm:col-span-1", "bg-surface border-line")}><Search className={cn("size-3.5 shrink-0", "text-faint")} /><input aria-label="搜索 Skill" className={cn("min-w-0 flex-1 bg-transparent text-xs outline-none", "text-ink placeholder:text-faint")} onChange={(event) => onQuery(event.target.value)} placeholder="搜索名称、说明、标签或来源" value={query} /></label>
      <FilterSelect
        label="筛选 Skill 来源"
        options={[["all", "全部来源"], ["shared", "共享主目录"], ["disabled", "全局停用"], ["adopted", "已登记目录"], ["agent_native", "Agent 原生"]]}
        value={source}
        onValue={(value) => onSource(value as "all" | SkillSourceKind)}
      />
      <FilterSelect
        label="筛选 Skill 状态"
        options={[["all", "全部状态"], ["healthy", "正常"], ["issue", "需处理"]]}
        value={state}
        onValue={(value) => onState(value as "all" | "healthy" | "issue")}
      />
      <div className={cn("self-center truncate text-right text-xs max-lg:hidden", "text-faint")}>显示 {filtered.length} / {total} 个 Skill</div>
    </div>
    {loading && !filtered.length ? <div className={cn("grid min-h-48 place-items-center rounded-md border", "bg-surface border-line text-muted")}><LoaderCircle className="size-5 animate-spin" /></div> : filtered.length ? <div className="resource-skill-grid">{filtered.map((skill) => <SkillCard key={skill.id} agents={agents} onSelect={onSelect} skill={skill} />)}</div> : <div className="resource-panel resource-empty"><FolderSearch/><p>{total ? "没有匹配的 Skill" : "还没有可用的 Skill"}</p>{(query || source !== "all" || state !== "all") && <button type="button" className={actionClass(false)} onClick={() => { onSource("all"); onState("all"); onQuery(""); }}>清除筛选</button>}</div>}
  </>;
}

type DistributionProps = { skill: SkillCatalogEntry; agents: SkillCatalogSnapshot["targets"] };

function SkillDistribution({ skill, agents, detailed = false }: DistributionProps & { detailed?: boolean }) {
  const targets = skill.targets.map(target=>{
    const name = agents.find(agent=>agent.agent_id===target.agent_id)?.display_name ?? target.agent_id;
    const linked = target.state==="linked" || (target.state==="follows_global" && skill.global_state==="enabled");
    const issue = projectionIssue(target.state);
    const label = target.state==="follows_global" ? "跟随全局 · "+globalStateLabel(skill.global_state) : projectionLabel(target.state);
    return {target,name,label,status:issue?"issue":linked?"visible":"idle"};
  });
  if(!targets.length) return <span className="agent-chips">尚无分发目标</span>;
  if(detailed) return <div className="agent-projections">
    {targets.map(({target,name,status,label})=><details key={target.agent_id} data-status={status}>
      <summary><BrandAgentIcon agentId={target.agent_id}/><strong>{name}</strong>
        <span>{label}</span><ChevronRight size={14}/></summary>
      <code>{target.target_path}</code>
      {target.detail && <p>{target.detail}</p>}
    </details>)}
  </div>;
  const issues = targets.filter(t=>t.status==="issue");
  const inactive = targets.filter(t=>t.status!=="visible");
  const visible = targets.length-inactive.length;
  const exception = issues.length===1 ? issues[0] : inactive.length===1 ? inactive[0] : undefined;
  const summary = issues.length>1 ? visible+" / "+targets.length+" 个可见 · "+issues.length+" 项分发异常" :
    exception ? exception.name+" "+exception.label :
    inactive.length ? visible+" / "+targets.length+" 个可见" : "全部 "+visible+" 个可见";
  return <span className="agent-chips">
    <span data-status={issues.length?"issue":"summary"} title={targets.map(t=>t.name+" · "+t.label).join("\n")}>
      {issues.length>0 && <AlertTriangle size={13}/>}{summary}
    </span>
    <span className="sr-only">{targets.map(({target,name,label,status})=>
      <span key={target.agent_id} data-status={status} title={name+" · "+label}>{name} · {label}。</span>)}</span>
  </span>;
}

// Links are local Skill metadata only. They never select a tool or alter a group grant.
function operationLinks(skill: SkillCatalogEntry) {
  return [...new Set(skill.tags.flatMap(tag => /^operation:([a-zA-Z][\w.-]{0,95})$/.exec(tag)?.slice(1) ?? []))];
}

type SharedOperation = NonNullable<ManagedChannel["catalog"]>[number] & { enabledGroups:number };
const sharedOperations=()=>request<{items:SharedOperation[]}>("/v1/management/shared-operations");
function SharedOperations({ ids }: { ids: string[] }) {
  const { data, loading, error, reload } = useTaskResource(sharedOperations, false);
  if (loading) return <p role="status">正在核对操作目录…</p>;
  if (error) return <button type="button" className={actionClass(false)} onClick={()=>void reload()}>目录暂不可用，重新读取</button>;
  return <ul className="grid gap-2">{ids.map(id=>{
    const item = data?.items.find(c=>c.id===id && c.visibility==="group");
    return <li className="rounded-lg border border-line p-3 text-xs leading-5" key={id}>
      <strong className="break-all">{item?.name ?? id}</strong>
      {item ? <>
        <p>{item.version} · {item.adapter?.toUpperCase() ?? "未核实"} · {item.risk==="read_only"?"只读":"受控写入"}</p>
        {item.summary && <p className="text-muted">{item.summary}</p>}
        {item.expectedCount && <p>{item.messageRequest
          ? item.confirmation==="owner" ? "核查通过后，由负责人在私聊中审批。"
            : item.groupConfirmation ? "核查通过后，发起人可在原群确认。预览有歧义时转私聊。"
              : "核查通过后，在指定确认人的私聊中审批。"
          : "请根据本次核查结果中的提示申请处理。"}</p>}
        <p>{item.status==="published" ? "已上架 · "+item.enabledGroups+" 个群有有效授权" :
          item.status==="disabled" ? "已停用" : "已变化，请重新审核"}</p>
      </> : <p>未找到对应群操作，请核对目录和操作编号。</p>}
    </li>;
  })}</ul>;
}

function SkillCard({ skill, agents, onSelect }: DistributionProps & { onSelect: (skill: SkillCatalogEntry) => void }) {
  const operations = operationLinks(skill);
  const invalid = !skill.can_apply || skill.global_state==="invalid" || skill.global_state==="split_brain";
  return <button className="resource-skill" aria-haspopup="dialog" onClick={() => onSelect(skill)} type="button">
    <span className="resource-icon"><BookOpen size={18}/></span>
    <span className="cb-skill-copy" title={SOURCE_LABELS[skill.source_kind]+" · "+shortPath(skill.source_path)}>
      <strong>{skill.name}{operations.length>0 && <span className="ml-2 text-xs text-muted">关联操作 {operations.length}</span>}</strong>
      <small>{skill.description || SOURCE_LABELS[skill.source_kind] + " · " + shortPath(skill.source_path)}</small>
    </span>
    <StatePill issue={invalid} label={!skill.can_apply && skill.global_state==="enabled" ? "包需核对" : globalStateLabel(skill.global_state)}/>
    <SkillDistribution skill={skill} agents={agents}/>
    <ChevronRight size={15}/>
  </button>;
}

function AssignmentView({ snapshot, previewing, onPreview }: {
  snapshot: SkillCatalogSnapshot | null;
  previewing: string | null;
  onPreview: (skill: SkillCatalogEntry, agentId: SkillAgentId, enabled: boolean) => void;
}) {
  return <>
    <div className={cn("mb-3 flex items-start gap-2 border-l-2 px-3 py-2.5 text-xs leading-5", "bg-surface border-accent text-muted")}><Link2 className="mt-0.5 size-3.5 shrink-0 text-accent" /><span><strong className="text-ink">共享原生 Agent 跟随全局状态。</strong>只有 Claude Code 使用独立软链开关；目录正确不代表运行中的 Agent 已热加载。</span></div>
    <div className={cn("w-full max-w-full overflow-x-auto overflow-y-hidden rounded-md border", "border-line")}>
      <table className="resource-assignment w-full min-w-[1080px] table-fixed border-collapse">
        <thead><tr>{["Skill", ...(snapshot?.targets.map((target) => target.display_name) ?? [])].map((label, index) => <th className={cn("h-12 border-b border-r px-3 text-left text-xs last:border-r-0", "bg-surface-tint border-line text-muted", index === 0 && "sticky left-0 z-10 w-[250px]")} key={label}>{label}</th>)}</tr></thead>
        <tbody>{snapshot?.skills.map((skill) => <tr key={skill.id}><td className={cn("sticky left-0 z-10 h-[68px] w-[250px] border-b border-r px-3", "bg-surface border-line")}><div className="flex min-w-0 items-center gap-2"><span className={cn("grid size-8 shrink-0 place-items-center rounded-md border", "bg-surface-soft border-line text-muted")}><BookOpen className="size-3.5" /></span><div className="min-w-0"><div className="truncate text-xs font-medium">{skill.name}</div><div className={cn("truncate font-mono text-[11px]", "text-faint")}>{globalStateLabel(skill.global_state)}</div></div></div></td>{snapshot.targets.map((definition) => {
          const target = skill.targets.find((candidate) => candidate.agent_id === definition.agent_id);
          if (!target || !Object.hasOwn(STATE_LABELS,target.state)) return <td key={definition.agent_id} className="border-b border-line px-3 text-xs text-warning">状态待核对</td>;
          const enabled = target.state === "linked";
          const immutable = !target.mutable;
          const key = `${skill.id}:${definition.agent_id}`;
          return <td className={cn("h-[68px] border-b border-r px-3 last:border-r-0", "bg-surface border-line")} key={definition.agent_id}><div className="flex items-center justify-between gap-2"><div className="min-w-0"><div className={cn("truncate text-[11px]", stateTone(target.state))}>{STATE_LABELS[target.state]}</div><div className={cn("truncate text-[11px]", "text-faint")}>{immutable ? globalStateLabel(skill.global_state) : target.state === "linked" ? "受管软链可读" : target.state === "absent" ? "未创建软链" : target.detail}</div></div>{immutable ? <span className={cn("shrink-0 rounded border px-1.5 py-0.5 text-[11px]", "border-line text-faint")}>只读</span> : <button aria-label={`${enabled ? "移除" : "分发"} ${skill.name} ${enabled ? "从" : "到"} ${definition.display_name}`} aria-pressed={enabled} className={cn("resource-knob relative h-[18px] w-[30px] shrink-0 rounded-full border", enabled ? "border-accent/50 bg-accent/20" : "bg-surface-soft border-line-strong")} disabled={previewing === key || skill.ownership !== "codebridge_managed"} onClick={() => onPreview(skill, definition.agent_id, !enabled)} type="button"><span className={cn("absolute top-[3px] size-[10px] rounded-full transition-transform", enabled ? "left-[15px] bg-accent" : "left-[3px] bg-faint")} /></button>}</div></td>;
        })}</tr>)}</tbody>
      </table>
    </div>
  </>;
}

function ReconcileView({ issues, packageIssues }: {
  issues: Array<{ skill: SkillCatalogEntry; target: SkillCatalogEntry["targets"][number] }>;
  packageIssues: SkillCatalogEntry[];
}) {
  if (!issues.length && !packageIssues.length) return <div className="resource-panel resource-empty"><ShieldCheck/><span>当前没有包冲突、软链冲突或断链</span></div>;
  return <div className="resource-list">{packageIssues.map((skill) => <div className={cn("grid min-w-0 grid-cols-[minmax(160px,1fr)_minmax(220px,1.6fr)_110px] items-center gap-4 border-b px-4 py-3 max-md:grid-cols-[minmax(0,1fr)_100px]", "border-line")} key={`${skill.id}:package`}><div className="min-w-0"><div className="truncate text-xs font-medium">{skill.name} · 技能包</div><div className={cn("mt-0.5 truncate text-xs", "text-faint")}>需要人工处理，CodeBridge 不会自动选边或覆盖</div></div><div className={cn("truncate font-mono text-xs max-md:hidden", "text-muted")}>{skill.source_path}</div><div className="flex items-center gap-1.5 text-[11px] text-warning"><AlertTriangle className="size-3.5" />{globalStateLabel(skill.global_state)}</div></div>)}{issues.map(({ skill, target }) => <div className={cn("grid min-w-0 grid-cols-[minmax(160px,1fr)_minmax(220px,1.6fr)_110px] items-center gap-4 border-b px-4 py-3 last:border-b-0 max-md:grid-cols-[minmax(0,1fr)_100px]", "border-line")} key={`${skill.id}:${target.agent_id}`}><div className="min-w-0"><div className="truncate text-xs font-medium">{skill.name} → {target.agent_id}</div><div className={cn("mt-0.5 truncate text-xs", "text-faint")}>{target.detail}</div></div><div className={cn("truncate font-mono text-xs max-md:hidden", "text-muted")}>{target.target_path}</div><div className={cn("flex items-center gap-1.5 text-[11px]", stateTone(target.state))}><AlertTriangle className="size-3.5" />{projectionLabel(target.state)}</div></div>)}</div>;
}

function ActivityView({ activities, scannedAt }: { activities: ActivityEntry[]; scannedAt: string | null }) {
  const rows = activities.length ? activities : [{ id: "scan", label: "目录扫描完成", detail: scannedAt ? new Date(scannedAt).toLocaleString() : "等待首次扫描", kind: "ok" as const }];
  return <div className="resource-list">{rows.map((activity) => <div className={cn("flex items-center gap-3 border-b px-4 py-3 last:border-b-0", "border-line")} key={activity.id}><span className={cn("grid size-7 shrink-0 place-items-center rounded-full", activity.kind === "ok" ? "bg-success/10 text-success" : "bg-danger-soft text-danger")}>{activity.kind === "ok" ? <Check className="size-3.5" /> : <AlertTriangle className="size-3.5" />}</span><div className="min-w-0"><div className="text-xs font-medium">{activity.label}</div><div className={cn("mt-0.5 truncate text-xs", "text-faint")}>{activity.detail}</div></div></div>)}</div>;
}

function SkillOverlay({ label, drawer, busy, onClose, children }: {
  label: string; drawer?: boolean; busy: boolean; onClose: () => void; children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current;
    el?.showModal?.();
    return () => el?.close?.();
  }, []);
  return <dialog ref={ref} className={cn("resource-overlay", drawer && "resource-drawer")} aria-label={label}
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}
    onClick={(event) => { if (!busy && event.target === event.currentTarget) onClose(); }}>
    {children}
  </dialog>;
}

function SkillDrawer({ skill, agents, previewing, error, onClose, onPreview }: DistributionProps & {
  error: string | null;
  previewing: string | null;
  onClose: () => void;
  onPreview: (kind: "adopt" | "global_state" | "unmanage") => void;
}) {
  const managed = skill.ownership === "codebridge_managed";
  const updated = new Date(skill.updated_at);
  const ownership = {codebridge_managed:"CodeBridge",native_managed:"Agent 原生",external_observed:"外部目录"};
  return <SkillOverlay drawer label="Skill 详情" busy={!!previewing} onClose={onClose}><aside className="flex h-full flex-col">
    <header className={cn("flex min-h-[72px] items-center justify-between border-b px-5", "border-line")}><h2 className="font-brand text-sm">Skill 详情</h2><button aria-label="关闭 Skill 详情" disabled={!!previewing} className={iconButtonClass()} onClick={onClose} type="button"><X className="size-4" /></button></header>
    {error && <p className="resource-error" role="alert">{error}</p>}
    <div className="min-h-0 flex-1 overflow-y-auto p-5"><div className="flex items-center gap-3"><span className={cn("grid size-11 place-items-center rounded-md border", "bg-surface-soft border-line-strong text-muted")}><BookOpen className="size-5" /></span><div className="min-w-0"><h3 className="truncate text-base font-semibold">{skill.name}</h3><p className={cn("truncate font-mono text-xs", "text-faint")}>{SOURCE_LABELS[skill.source_kind]} · {globalStateLabel(skill.global_state)}</p></div></div><p className={cn("my-5 text-xs leading-6", "text-muted")}>{skill.description || "未提供说明"}</p><div className="mb-5 flex flex-wrap gap-2">{!managed && skill.ownership !== "native_managed" && <button className={actionClass(true)} disabled={!skill.can_apply || previewing !== null} onClick={() => onPreview("adopt")} type="button">纳管 Skill</button>}{managed && <button className={actionClass(true)} disabled={!skill.can_apply || previewing !== null} onClick={() => onPreview("global_state")} type="button">{skill.global_state === "enabled" ? "全局停用" : "全局启用"}</button>}{managed && <button className={actionClass(false)} disabled={previewing !== null} onClick={() => onPreview("unmanage")} type="button">取消纳管</button>}</div>
      <DetailSection title="共享操作">
        {operationLinks(skill).length>0 ? <SharedOperations ids={operationLinks(skill)}/> :
          <p className="text-xs">尚未关联共享操作。</p>}
        <p className="my-2 text-xs leading-5 text-muted">关联仅用于查找。分发技能不会开放工具，成员可用范围请在「协作管理 → 群组授权」核对。</p>
        <details className="text-xs leading-5"><summary>怎样关联已审核的操作？</summary>
          <p>在本机技能的 SKILL.md 文件头合并以下标签，将示例编号换成「能力目录」内的操作编号，再刷新技能列表。</p>
          <code className="break-all">tags: [operation:example.inspect, operation:example.repair]</code>
        </details>
      </DetailSection>
      <DetailSection title="Agent 分发">
        <SkillDistribution skill={skill} agents={agents} detailed/>
        <p className="mt-2 text-xs leading-5 text-muted">这里显示上次扫描的目录状态。已运行的 Agent 可能需要重新加载。</p>
      </DetailSection>
      <DetailSection title="包信息">
        <Fact label="来源路径" value={skill.source_path} mono />
        <Fact label="版本指纹" value={skill.package_revision} mono />
        <Fact label="管理归属" value={ownership[skill.ownership]} />
        <Fact label="更新时间" value={Number.isNaN(updated.valueOf()) ? "未记录" : updated.toLocaleString()} />
      </DetailSection>
    </div>
  </aside></SkillOverlay>;
}

function PreviewDialog({ preview, error, applying, onApply, onClose }: { error: string | null; preview: SkillMutationPlan; applying: boolean; onApply: () => void; onClose: () => void }) {
  return <SkillOverlay label="变更预览" busy={applying} onClose={onClose}><section><header className={cn("flex items-center justify-between border-b px-5 py-4", "border-line")}><div><p className={cn("font-brand text-xs uppercase tracking-[0.1em]", "text-muted")}>变更预览</p><h2 className="mt-1 text-base font-semibold">{mutationLabel(preview.kind)} · {preview.skill_id}</h2></div><button aria-label="关闭变更预览" disabled={applying} className={iconButtonClass()} onClick={onClose} type="button"><X className="size-4" /></button></header><div className="max-h-[65vh] space-y-4 overflow-y-auto p-5"><div className={cn("grid grid-cols-[88px_minmax(0,1fr)] gap-2 rounded-md border p-3 text-xs", "bg-canvas border-line")}><span className="text-faint">来源路径</span><code className="min-w-0 break-all text-ink-soft">{preview.source_path}</code><span className="text-faint">目标路径</span><code className="min-w-0 break-all text-ink-soft">{preview.target_path}</code><span className="text-faint">版本指纹</span><code className="min-w-0 break-all text-ink-soft">{preview.package_revision}</code><span className="text-faint">有效期</span><span>{new Date(preview.expires_at).toLocaleString()}</span></div><div className="space-y-2">{preview.steps.map((step, index) => <div className={cn("flex gap-3 rounded-md border px-3 py-2.5 text-xs", "border-line bg-surface-soft")} key={`${step.action}:${index}`}><span className="font-mono text-faint">{index + 1}</span><div><div className="font-medium">{step.action}</div><div className="mt-0.5 text-muted">{step.detail}</div></div></div>)}</div>{!preview.can_apply && <div className={cn("flex gap-2 rounded-md border px-3 py-2.5 text-xs", "bg-warning-soft border-warning/30 text-warning")}><AlertTriangle className="size-4 shrink-0" />{preview.detail || "检测到冲突，无法应用变更。"}</div>}<p className={cn("text-xs leading-5", "text-muted")}>确认前会重新核对技能包、来源和目标。发现变更后会停止，请重新预览。</p></div>{error && <p className="resource-error" role="alert">{error}</p>}<footer className={cn("flex justify-end gap-2 border-t px-5 py-4", "border-line")}><button className={actionClass(false)} disabled={applying} onClick={onClose} type="button">取消</button><button className={actionClass(true)} disabled={!preview.can_apply || applying} onClick={onApply} type="button">{applying && <LoaderCircle className="size-4 animate-spin" />}确认应用</button></footer></section></SkillOverlay>;
}

function DetailSection({ title, children }: { title: string; children: React.ReactNode }) { return <section className={cn("border-t py-4", "border-line")}><h4 className={cn("mb-3 font-brand text-xs uppercase tracking-[0.08em]", "text-muted")}>{title}</h4>{children}</section>; }
function Fact({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) { return <div className="grid grid-cols-[82px_minmax(0,1fr)] gap-2 py-1.5 text-xs"><span className="text-faint">{label}</span><span className={cn("min-w-0 break-all", mono && "font-mono text-xs", "text-ink-soft")}>{value}</span></div>; }
function StatePill({ label, issue }: { label: string; issue: boolean }) {
  return issue ? <span className="inline-flex items-center gap-1 text-xs text-warning"><AlertTriangle size={14}/>{label}</span>
    : <span className="text-xs text-muted">{label}</span>;
}
function FilterSelect({ label, options, value, onValue }: { label: string; options: Array<[string, string]>; value: string; onValue: (value: string) => void }) { return <Select onValueChange={onValue} value={value}><SelectTrigger aria-label={label} className="h-9 w-full min-w-0 border-line bg-surface px-2.5 text-xs text-ink shadow-none focus-visible:ring-1"><SelectValue /></SelectTrigger><SelectContent className="border-line-strong text-ink-soft shadow-panel" surface="frosted">{options.map(([id, optionLabel]) => <SelectItem className="data-[highlighted]:bg-surface-soft" key={id} value={id}>{optionLabel}</SelectItem>)}</SelectContent></Select>; }
function actionClass(primary: boolean) { return cn("inline-flex h-9 min-w-9 items-center justify-center gap-2 rounded-md border px-3 text-xs transition-opacity hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-50", primary ? "bg-accent text-accent-ink border-accent" : "bg-surface text-ink border-line-strong"); }
function iconButtonClass() { return cn("grid size-9 place-items-center rounded-md border transition-opacity hover:opacity-80", "border-line text-muted"); }
function stateTone(state: SkillProjectionState) { return state === "linked" || state === "follows_global" ? "text-success" : projectionIssue(state) ? "text-warning" : "text-muted"; }
function shortPath(value: string) { const parts = value.split("/").filter(Boolean); return parts.length > 3 ? `…/${parts.slice(-3).join("/")}` : value; }
function globalStateLabel(state: SkillCatalogEntry["global_state"]) { return ({ enabled: "全局启用", disabled: "全局停用", external: "外部观察", split_brain: "启停冲突", invalid: "包无效" })[state]; }
function mutationLabel(kind: SkillMutationKind) { return ({ adopt: "纳管", global_state: "全局状态", assignment: "Agent 分发", unmanage: "取消纳管" })[kind]; }
function messageOf(value: unknown) { return value instanceof Error ? value.message : String(value); }
