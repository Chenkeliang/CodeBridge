import { useDecision } from "./decision-dialog";
import "./resource-pages.css";
import "./agent-distribution.css";
import { BrandAgentIcon } from "@/components/brand-agent-icon";
import { useCallback, useEffect, useRef, useState } from "react";
import { BookOpen, Boxes, Check, ChevronDown, CircleAlert, RefreshCw, LoaderCircle, Pencil, Plug, Plus, Stethoscope, Trash2, X, Zap } from "@/components/icons";
import { api, request } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { TaskError, TaskField, TaskSelect, taskDate, taskInputClass, useTaskResource } from "@/components/task-ui";
import type { AgentProfile, AgentSetupManifest, PiProvider, PiProviderModel, PiProviderPreset } from "@/lib/types";
import { cn } from "@/lib/utils";
import { type Density } from "@/components/workbench-shared";
import { Badge } from "@/components/ui/badge";

/** Settings surface (docs/orchestration/agent-providers.md §2.7): Pi provider
 *  management with vendor presets, plus display preferences. */

const API_PROTOCOLS = ["openai-completions", "openai-responses", "anthropic-messages"];

/** Context window presets; 1M entries reflect 2026 flagship models. The value
 *  is a declaration — actual availability is enforced by the provider/gateway. */
const CONTEXT_PRESETS: Array<[string, number]> = [
  ["128K", 128000],
  ["200K", 200000],
  ["272K", 272000],
  ["1M", 1000000],
];
const DEFAULT_LEVEL_MAP = { off: "none", minimal: "minimal", low: "low", medium: "medium", high: "high" };

type ProvidersFile = { providers: Record<string, PiProvider> };

interface ProviderDraft {
  id: string;
  baseUrl: string;
  api: string;
  apiKey: string;
  authHeader: boolean;
  models: PiProviderModel[];
  /** Fields we don't edit in the form are preserved verbatim on save. */
  passthrough: Record<string, unknown>;
}

async function checkConnection(provider: PiProvider | ProviderDraft) {
  const start = performance.now();
  const result = await api.testProvider({
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
    authHeader: provider.authHeader ?? true,
    api: provider.api,
    model: provider.models?.find(model => model.id.trim())?.id.trim(),
  });
  return { ...result, duration: Math.round(performance.now() - start) };
}

type RuntimeReport = {
  checkedAt: string;
  checks: Array<{ name: string; state: "pass" | "fail" | "unknown"; message: string }>;
};

function RuntimeDiagnostics({ agents, preferred }: { agents: AgentProfile[]; preferred: string | null }) {
  const catalog = useTaskResource(api.skills, false);
  const [selected, select] = useState(preferred ?? agents[0]?.agent_id);
  const [skills, setSkills] = useState<string[]>([]);
  const [report, setReport] = useState<RuntimeReport>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const agent = agents.find(item => item.agent_id === selected);
  const available = catalog.data?.skills.filter(skill => !["disabled","split_brain","invalid"].includes(skill.global_state)
    && skill.targets.some(target => target.agent_id === selected && ["linked","follows_global"].includes(target.state))) ?? [];
  function clearReport() { setReport(undefined); setError(""); }
  async function inspect(form: HTMLFormElement) {
    if (busy || !agent) return;
    clearReport();
    const data = new FormData(form);
    const names = (key: string) => [...new Set(String(data.get(key) ?? "").split(/[,，]/).map(value => value.trim()).filter(Boolean))];
    const cli = names("cli"), mcp = names("mcp");
    if (Math.max(cli.length, mcp.length, skills.length) > 20) { setError("CLI、MCP 和 Skill 各最多检查 20 项。"); return; }
    setBusy(true);
    try {
      const { revision } = await api.agentTasks();
      setReport(await request<RuntimeReport>("/v1/management/runtime-check", {
        method: "POST", headers: { "If-Match": revision }, body: JSON.stringify({ agentId: agent.agent_id, cli, mcp, skills }),
      }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "运行环境检查未完成，请重试。");
    } finally { setBusy(false); }
  }
  return <section className="resource-pane" aria-label="运行环境诊断">
    <form className="resource-panel resource-panel-body grid min-w-0 gap-4" onChange={clearReport}
      onSubmit={event => { event.preventDefault(); void inspect(event.currentTarget); }}>
      <div>
        <h2 className="font-medium text-ink">运行环境诊断</h2>
        <p className="mt-1 text-sm leading-6 text-muted">核对 Agent、模型配置和可选依赖。静态检查无法确认账号登录状态或模型实际调用权限。</p>
      </div>
      {!agents.length ? <TaskError message="没有可检查的 Agent，请先检查 Runner 连接。"/> : <>
          <div className="grid min-w-0 gap-4 sm:grid-cols-3">
            <TaskField label="Agent"><TaskSelect label="诊断 Agent" disabled={busy} value={agent?.agent_id ?? ""}
              onChange={id => { select(id); setSkills([]); clearReport(); }}
              options={agents.map(item => ({ value:item.agent_id, label:item.display_name }))}/></TaskField>
            <TaskField label="CLI 命令"><input name="cli" aria-label="诊断 CLI" className={taskInputClass} disabled={busy} placeholder="git, node" spellCheck={false}/></TaskField>
            <TaskField label="MCP 服务"><input name="mcp" aria-label="诊断 MCP" className={taskInputClass} disabled={busy} placeholder="codebridge-internal" spellCheck={false}/></TaskField>
          </div>
          <p className="text-xs leading-5 text-muted">只填名称，多个用逗号分隔。每类最多 20 项，请勿填写参数或凭据。</p>
          {catalog.error ? <div className="flex flex-wrap items-center gap-2">
            <TaskError message={"未读到 Skill 列表，仍可检查其他项目。"+catalog.error}/>
            <Button type="button" disabled={busy||catalog.loading} onClick={() => void catalog.reload()}>重新加载 Skill</Button>
          </div> : catalog.loading ? <p role="status">正在读取 Skill…</p> : <details className="resource-disclosure">
            <summary>已分配的 Skill<span>已选 {skills.length} / {available.length}</span></summary>
            <div className="grid max-h-56 gap-2 overflow-y-auto text-sm sm:grid-cols-2">
              {available.length ? available.map(skill => <label key={skill.id} className="flex min-h-9 items-center gap-2 break-all">
                <input type="checkbox" disabled={busy} checked={skills.includes(skill.id)} onChange={event =>
                  setSkills(event.target.checked ? [...skills, skill.id] : skills.filter(id => id !== skill.id))}/>
                {skill.name}</label>) : <p className="text-muted">该 Agent 暂未分配 Skill。</p>}
            </div>
          </details>}
          <Button className="justify-self-start" type="submit" variant="secondary" disabled={busy||!agent}>
            {busy ? <LoaderCircle className="size-4 motion-safe:animate-spin"/> : <Stethoscope className="size-4"/>}
            {busy ? "正在检查…" : "检查运行环境"}
          </Button>
        </>}
      <TaskError message={error}/>
    </form>
    {report&&<section className="resource-report" aria-label="诊断结果" aria-live="polite">
      <div className="resource-section-title"><h2>诊断结果</h2><span>{taskDate(report.checkedAt)}</span></div>
      {!report.checks.length&&<p className="text-sm text-muted">未返回检查项，当前环境尚未验证。</p>}
      <ul className="divide-y divide-line">{report.checks.map((check,index)=><li key={index} className="flex items-start gap-4 py-3 text-sm">
        <span className="resource-state mt-0.5" data-state={{pass:"connected",fail:"error",unknown:"pending"}[check.state]}>
          {{pass:"已验证",fail:"未通过",unknown:"未知"}[check.state]}
        </span><div className="min-w-0 break-words"><strong>{check.name}</strong><p className="mt-1 leading-6 text-muted">{check.message}</p></div>
      </li>)}</ul>
    </section>}
  </section>;
}

export function SettingsPage({ density, reading, onDensity, onReading, onNotify, agents, defaultAgentId, effectiveDefaultAgentId, onAgentsChanged, onProvidersChanged }: {
  density: Density;
  reading: boolean;
  onDensity: (density: Density) => void;
  onReading: (reading: boolean) => void;
  onNotify: (message: string, kind?: "info" | "error") => void;
  agents: AgentProfile[];
  defaultAgentId: string | null;
  effectiveDefaultAgentId: string | null;
  onAgentsChanged: () => Promise<void>;
  onProvidersChanged: () => void;
}) {
  const [ask, decision] = useDecision();
  const [section, setSection] = useState<"agents" | "providers" | "diagnostics" | "display">("agents");
  const [providers, setProviders] = useState<Record<string, PiProvider> | null>(null);
  const [presets, setPresets] = useState<PiProviderPreset[]>([]);
  const [editing, setEditing] = useState<ProviderDraft | null>(null);
  const [editingOriginalId, setEditingOriginalId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [probe, setProbe] = useState<{ id:string; ok?:boolean; detail?:string; duration?:number } | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; detail: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [agentAction, setAgentAction] = useState<{ id: string; kind: "detect" | "install" | "default" } | null>(null);
  const [agentErrors, setAgentErrors] = useState<Record<string, string | null>>({});

  const load = useCallback(async () => {
    try {
      const [file, presetList] = await Promise.all([api.providers(), api.providerPresets()]);
      setProviders(file);
      setPresets(presetList);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, []);

  useEffect(() => {
    let live = true;
    queueMicrotask(() => { if (live) void load(); });
    return () => { live = false; };
  }, [load]);

  const agentCards = agents.filter((agent) => agent.setup_manifest || agent.instance);
  const effectiveDefaultAgent = agents.find((agent) => agent.agent_id === effectiveDefaultAgentId) ?? null;
  const savedDefaultUnavailable = Boolean(defaultAgentId && defaultAgentId !== effectiveDefaultAgentId);

  async function refreshAgents() {
    await onAgentsChanged();
  }

  function setAgentError(agentId: string, message: string | null) {
    setAgentErrors((current) => ({ ...current, [agentId]: message }));
  }

  async function detectAgent(agent: AgentProfile) {
    setAgentAction({ id: agent.agent_id, kind: "detect" });
    setAgentError(agent.agent_id, null);
    try {
      await api.detectAgent(agent.agent_id);
      await refreshAgents();
      onNotify(`${agent.display_name} 已重新检测`);
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setAgentError(agent.agent_id, message);
      await refreshAgents();
      onNotify(message, "error");
    } finally {
      setAgentAction(null);
    }
  }

  async function detectAllAgents() {
    setAgentAction({ id: "*", kind: "detect" });
    setAgentErrors({});
    try {
      await api.detectAllAgents();
      await refreshAgents();
      onNotify("全部 Agent 已重新检测");
    } catch (caught) {
      onNotify(caught instanceof Error ? caught.message : String(caught), "error");
      await refreshAgents();
    } finally {
      setAgentAction(null);
    }
  }

  async function installAgent(agent: AgentProfile, manifest: AgentSetupManifest) {
    const strategy = manifest.install_strategies.find((candidate) => candidate.available) ?? manifest.install_strategies[0];
    if (!strategy) {
      onNotify(`${manifest.display_name} 没有可用的安装策略`, "error");
      return;
    }
    const command = [strategy.command, ...strategy.args].join(" ");
    if (await ask({
      title: "安装 " + manifest.display_name + "？",
      detail: "将在本机运行以下安装命令。请先核对命令与目标。\n\n" + command,
      confirmLabel: "确认安装", danger:true,
    }) === null) return;
    setAgentAction({ id: agent.agent_id, kind: "install" });
    setAgentError(agent.agent_id, null);
    try {
      await api.installAgent(agent.agent_id, strategy.id);
      await refreshAgents();
      onNotify(`${manifest.display_name} 安装已完成`);
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setAgentError(agent.agent_id, message);
      await refreshAgents();
      onNotify(message, "error");
    } finally {
      setAgentAction(null);
    }
  }

  async function setDefault(agent: AgentProfile) {
    setAgentAction({ id: agent.agent_id, kind: "default" });
    setAgentError(agent.agent_id, null);
    try {
      await api.setDefaultAgent(agent.agent_id);
      await refreshAgents();
      onNotify(`${agent.display_name} 已设为默认`);
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setAgentError(agent.agent_id, message);
      onNotify(message, "error");
    } finally {
      setAgentAction(null);
    }
  }

  function startAdd(preset: PiProviderPreset | null) {
    setProbe(null);
    setEditingOriginalId(null);
    setEditing(preset ? {
      id: preset.id,
      baseUrl: preset.baseUrl,
      api: preset.api,
      apiKey: "",
      authHeader: true,
      models: preset.models.map((model) => ({ ...model })),
      passthrough: {},
    } : {
      id: "", baseUrl: "", api: "openai-completions", apiKey: "", authHeader: true, models: [], passthrough: {},
    });
  }

  function startEdit(id: string, provider: PiProvider) {
    setProbe(null);
    const { baseUrl, api: protocol, apiKey, authHeader, models, ...rest } = provider;
    setEditingOriginalId(id);
    setEditing({
      id,
      baseUrl,
      api: protocol,
      apiKey: apiKey ?? "",
      authHeader: authHeader ?? true,
      models: (models ?? []).map((model) => ({ ...model })),
      passthrough: rest,
    });
  }

  async function save() {
    if (!editing || !providers) return;
    if (!editingOriginalId && Object.hasOwn(providers, editing.id)) {
      setSaveError("供应商 ID 已存在。请换一个 ID，或返回列表编辑现有供应商。");
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const next: ProvidersFile = { providers: { ...providers } };
      if (editingOriginalId && editingOriginalId !== editing.id) delete next.providers[editingOriginalId];
      next.providers[editing.id] = {
        ...editing.passthrough,
        baseUrl: editing.baseUrl,
        api: editing.api,
        apiKey: editing.apiKey,
        authHeader: editing.authHeader,
        models: editing.models,
      };
      await api.saveProviders(next);
      setProviders(next.providers);
      setEditing(null);
      onProvidersChanged();
      onNotify("模型供应商已保存");
    } catch (caught) {
      setSaveError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  }

  async function remove(id: string) {
    if (!providers) return;
    const next: ProvidersFile = { providers: { ...providers } };
    delete next.providers[id];
    try {
      await api.saveProviders(next);
      setProviders(next.providers);
      setDeleting(null);
      onNotify(`已删除 ${id}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  async function test(saved?: { id: string; provider: PiProvider }) {
    const target = saved ? saved.provider : editing;
    if (!target || testing) return;
    if (saved) setProbe({ id:saved.id });
    setTestResult(null);
    setSaveError(null);
    setTesting(true);
    try {
      const result = await checkConnection(target);
      if (saved) {
        setProbe({
          id:saved.id, ok:result.ok, duration:result.duration,
          detail:result.compatSuggestion ? result.detail+"。请在编辑页测试并确认兼容设置。" : result.detail,
        });
      } else if (editing && result.compatSuggestion) {
        setEditing({
          ...editing,
          models: editing.models.map((m) => ({
            ...m,
            compat: { ...(m.compat as Record<string, unknown> | undefined), ...result.compatSuggestion },
          })),
        });
        setTestResult({ ok: result.ok, detail: `${result.detail}，点击保存生效` });
      } else {
        setTestResult({ ok: result.ok, detail: result.detail });
      }
    } catch (caught) {
      const detail = caught instanceof Error ? caught.message : String(caught);
      if (saved) setProbe({id:saved.id, ok:false, detail});
      else setTestResult({ok:false, detail});
    } finally {
      setTesting(false);
    }
  }

  return <div className="resource-page agent-preferences">
    {decision}
    <header className="resource-heading">
      <div><h1 className="font-brand text-xl font-normal tracking-tight text-ink">Agent 与模型</h1>
        <p className="mt-1 text-sm leading-6 text-muted">管理本机可用的 Agent、默认模型与阅读偏好。</p></div>
      {section === "agents" && <button className="inline-flex min-h-9 items-center gap-2 rounded-lg border border-line-strong px-3 text-sm text-ink hover:bg-surface-soft" disabled={agentAction !== null} onClick={() => void detectAllAgents()} type="button">
        <RefreshCw className={cn("size-3.5", agentAction?.id === "*" && "motion-safe:animate-spin")} />
        {agentAction?.id === "*" ? "检测中…" : "检测全部"}
      </button>}
    </header>
    <div className="resource-content grid gap-4">
    <nav className="resource-tabs" aria-label="设置分类">
      <button type="button" aria-pressed={section === "agents"} onClick={() => setSection("agents")}><Boxes size={16}/>Agent 列表<span>{agentCards.length}</span></button>
      <button type="button" aria-pressed={section === "providers"} onClick={() => setSection("providers")}><Plug size={16}/>模型供应商{providers && <span>{Object.keys(providers).length}</span>}</button>
      <button type="button" aria-pressed={section === "diagnostics"} onClick={() => setSection("diagnostics")}><Stethoscope size={16}/>运行环境</button>
      <button type="button" aria-pressed={section === "display"} onClick={() => setSection("display")}><BookOpen size={16}/>阅读偏好</button>
    </nav>

    {error && <div className={cn("mt-4 flex items-start gap-2 rounded-md border px-3 py-2.5 text-xs", "bg-danger-soft", "text-danger", "border-line-strong")} role="alert"><X className="mt-0.5 size-3.5 shrink-0" /><span className="min-w-0 flex-1">{error}</span></div>}

    {section === "diagnostics" && <RuntimeDiagnostics preferred={effectiveDefaultAgentId} agents={agents}/>}
    <section className="resource-pane" hidden={section !== "agents"}>
      <div className="agent-overview">
        <div className="flex flex-wrap items-center gap-3">
          {effectiveDefaultAgent && <span className="resource-icon"><BrandAgentIcon agentId={effectiveDefaultAgent.agent_id} className="size-5"/></span>}
          <div>
            <h2 className="text-xs text-muted">新会话默认 Agent</h2>
            <strong key={effectiveDefaultAgentId}>{effectiveDefaultAgent?.display_name ?? "尚未选择"}</strong>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
          {savedDefaultUnavailable && (
            <span className={cn("min-h-9 rounded-md border px-3 py-1.5 text-xs", "bg-warning-soft", "text-warning", "border-warning/30")}>
              默认 Agent 当前不可用{effectiveDefaultAgent ? ` · 正在使用 ${effectiveDefaultAgent.display_name}` : ""}
            </span>
          )}
          <span>{agentCards.filter(agent => agent.status === "healthy").length} / {agentCards.length} 可用</span>
          <span className="agent-readiness" aria-hidden="true">
            {agentCards.map(agent=><i key={agent.agent_id} data-ready={agent.status === "healthy"}/>)}
          </span>
        </div>
      </div>
      <details className="resource-disclosure">
        <summary><span className="text-sm font-semibold text-ink">添加本机 ACP Agent</span><ChevronDown className="size-4"/></summary>
        <div className="grid gap-3 text-sm leading-6 text-muted">
          <p>可接入已安装、支持 ACP 标准输入输出的程序。先在目标项目的本机终端预览启动项。替换示例里的程序路径和参数。</p>
          <code className="whitespace-pre-wrap break-all rounded-lg bg-surface-soft p-3 font-mono text-xs text-ink">codebridge-runner acp register acp-local --name "Local ACP" --cwd "$PWD" -- /absolute/path/to/agent acp</code>
          <p>源码版可将开头的 codebridge-runner 换为本机编译的 Runner 入口。程序使用本机账号，可访问文件和网络。只登记可信程序。核对预览后在分隔符 <code>--</code> 前加入 <code>--approve</code> 和完整修订值，重新运行。</p>
          <p>在这里刷新列表，再点新实例的「检测连接」进行协议握手。刷新列表不会启动新增程序。需要登录时请在该实例的专用环境中完成。</p>
          <button type="button" disabled={agentAction !== null} onClick={()=>void detectAllAgents()} className="w-fit rounded-lg border border-line-strong px-3 py-2 text-ink hover:bg-surface-soft">刷新已登记实例</button>
        </div>
      </details>
      <div className="cb-agent-cards">
        {!agentCards.length && <p className="p-8 text-center text-sm text-muted">还没有可管理的 Agent。请检查 Runner 连接并重新检测。</p>}
        {agentCards.map((agent) => {
          const setup = agent.setup;
          const manifest: AgentSetupManifest = agent.setup_manifest ?? {
            agent_id:agent.agent_id, display_name:agent.display_name, adapter:"acp", install_strategies:[],
            configuration_owner:"agent", supports_managed_configuration:false,
          };
          const isSavedDefault = defaultAgentId === agent.agent_id;
          const isEffectiveDefault = effectiveDefaultAgentId === agent.agent_id;
          const busy = agentAction?.id === agent.agent_id;
          const diagnostic = setup?.diagnostic;
          const primaryStrategy = manifest.install_strategies.find((strategy) => strategy.available) ?? manifest.install_strategies[0] ?? null;
          return <article className="resource-agent" key={agent.agent_id} data-default={isEffectiveDefault}>
            <div className="resource-agent-row">
              <div className="resource-icon" data-brand={agent.agent_id}><BrandAgentIcon agentId={agent.agent_id} /></div>
              <div className="min-w-0">
                <div className={cn("flex flex-wrap items-center gap-2", "text-ink")}>
                  <span className="text-base font-semibold tracking-tight">{manifest.display_name}</span>
                  {agent.instance && <Badge>本机 ACP</Badge>}
                  {isSavedDefault && !isEffectiveDefault && <Badge>默认不可用</Badge>}
                  {!isSavedDefault && isEffectiveDefault && <Badge>当前生效</Badge>}
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
                  <span>{agent.adapter.toUpperCase()}</span>
                  {setup?.version && <span className="break-all font-mono">{setup.version}</span>}
                </div>
              </div>
              <div className="agent-readout" aria-label={manifest.display_name+" 状态"}>
                <span data-state={setup?.installation} title={setupInstallationLabel(setup)}>{setup?.installation==="installed"?"已安装":setupInstallationLabel(setup)}</span>
                <span data-state={setup?.configuration}>{setupConfigurationLabel(setup)}</span>
                <span data-state={agent.status}>{agent.status === "needs_setup" ? "尚未就绪" : setupRuntimeLabel(setup)}</span>
              </div>
              <div className="resource-agent-actions">
                {agent.instance && <button className="agent-default" type="button" disabled={!agent.instance.enabled || agentAction !== null}
                  onClick={()=>void detectAgent(agent)}>检测连接</button>}
                {!agent.instance && <button className="agent-detect" disabled={agentAction !== null} onClick={() => void detectAgent(agent)}
                  aria-label={"重新检测 "+agent.display_name} title={"重新检测 "+agent.display_name} type="button">
                  <RefreshCw size={14} className={cn(agentAction?.kind==="detect" && (busy||agentAction.id==="*") && "motion-safe:animate-spin")}/>
                  <span>重新检测</span>
                </button>}
                <button className="agent-default" aria-pressed={isSavedDefault} aria-label={agent.display_name+(isSavedDefault?" 已设为默认":" 设为默认")}
                  disabled={!setup?.can_select_default || !!agentAction || isSavedDefault} onClick={() => void setDefault(agent)} type="button">
                  {busy&&agentAction.kind==="default"?<LoaderCircle size={14} className="motion-safe:animate-spin"/>:isSavedDefault&&<Check size={14}/>}
                  {isSavedDefault ? (isEffectiveDefault?"当前默认":"已保存") : "设为默认"}
                </button>
              </div>
            </div>

            <details className="resource-disclosure" open={!!diagnostic || !!agentErrors[agent.agent_id] || setup?.installation === "missing"}>
              <summary>{agent.instance ? "实例与能力" : "安装与配置"}<ChevronDown className="size-3.5" /></summary>
              <div className="grid gap-3">
              <div className="text-xs leading-5 text-muted">
                {agent.instance && <div className="mb-2 grid gap-2">
                  <span className="break-all">批准的项目 · {agent.instance.cwd}</span>
                  <span>协议声明 · {agent.instance.features.join(" / ") || "尚未取得可选能力"}</span>
                  <span>上次检测 · {agent.instance.checkedAt ? new Date(agent.instance.checkedAt).toLocaleString() : "尚未检测"}</span>
                  <span>如需停用，请在本机运行</span>
                  <code className="break-all font-mono">codebridge-runner acp disable {agent.agent_id} --revision {agent.instance.revision}</code>
                </div>}
                <div>{manifest.configuration_owner === "codebridge" ? "CodeBridge 管理该 Agent 的配置入口。" : manifest.documentation_url ? "打开官方文档完成配置。" : "该 Agent 由自身配置入口管理。"}</div>
                {manifest.configuration_path && <div className="break-all font-mono">{manifest.configuration_path}</div>}
                {primaryStrategy && setup?.installation === "missing" && (
                  <div className="mt-1 text-[11px]">
                    安装命令: <span className="font-mono">{[primaryStrategy.command, ...primaryStrategy.args].join(" ")}</span>
                  </div>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                {setup?.installation === "missing" && primaryStrategy ? (
                  <button className={cn("rounded-md border px-3 py-1.5 text-xs", "bg-accent", "text-accent-ink", "border-line-strong", busy && "opacity-50")} disabled={agentAction !== null} onClick={() => void installAgent(agent, manifest)} type="button">
                    {agentAction?.id === agent.agent_id && agentAction.kind === "install" ? "安装中…" : `安装 ${manifest.display_name}`}
                  </button>
                ) : null}
                {manifest.configuration_owner === "codebridge" ? (
                  <button className={cn("rounded-md border px-3 py-1.5 text-xs", "bg-surface", "text-ink", "border-line-strong")} onClick={() => {
                    setSection("providers");
                  }} type="button">
                    管理 Pi 模型供应商
                  </button>
                ) : manifest.documentation_url ? (
                  <button className={cn("rounded-md border px-3 py-1.5 text-xs", "bg-surface", "text-ink", "border-line-strong")} onClick={() => window.open(manifest.documentation_url, "_blank", "noopener")} type="button">
                    {setup?.configuration === "needs_configuration" ? "查看配置方法" : "打开文档"}
                  </button>
                ) : null}
              </div>
            {(diagnostic || agentErrors[agent.agent_id]) && (
              <div className={cn("rounded-lg border px-3 py-2 text-xs", "bg-danger-soft", "text-danger", "border-danger/30")}>
                {diagnostic && <>
                  <div className="font-medium">{diagnostic.stage} · {diagnostic.code}</div>
                  <div className="mt-1 leading-5">{diagnostic.message}</div>
                  {diagnostic.details && <div className="mt-1 font-mono leading-5 text-[11px]">{diagnostic.details}</div>}
                  {diagnostic.exit_code !== undefined && <div className="mt-1 font-mono text-[11px]">exit code: {diagnostic.exit_code}</div>}
                </>}
                {agentErrors[agent.agent_id] && <div className={diagnostic ? "mt-1" : ""}>{agentErrors[agent.agent_id]}</div>}
              </div>
            )}
              </div>
            </details>
          </article>;
        })}
      </div>
    </section>

    <section className="resource-panel resource-panel-body resource-pane" hidden={section !== "providers"}>
      <div className="resource-section-title">
        <h2 id="providers-pi">Pi 模型供应商</h2>
        {providers && <span>{Object.values(providers).reduce((count, item) => count + (item.models?.length ?? 0), 0)} 个模型</span>}
      </div>
      <p className="text-sm leading-6 text-muted">密钥保存在本机 models.json。测试连接会向供应商发送请求，使用首个模型时可能产生费用。</p>

      {providers === null && error ? <button type="button" className="w-fit rounded-lg border border-line-strong px-3 py-2 text-sm" onClick={() => { setError(null); void load(); }}>重新读取供应商</button> : providers === null ? (
        <div className={cn("mt-4 grid gap-2")}><div className={cn("skeleton-pixel h-14 animate-pulse rounded-lg", "bg-surface-soft")} /><div className={cn("skeleton-pixel h-14 animate-pulse rounded-lg", "bg-surface-soft")} /></div>
      ) : (
        <div className="mt-4 grid gap-2">
          {Object.entries(providers).map(([id, provider]) => (
            <div className="resource-provider" key={id}>
              <span className="resource-icon"><Plug/></span>
              <div className="min-w-0 flex-1">
                <div className={cn("flex items-center gap-2 text-sm font-medium", "text-ink")}>
                  <span className="truncate font-mono">{id}</span>
                  <span className="resource-state" data-state={provider.apiKey ? "connected" : "pending"}>{provider.apiKey ? "已配置密钥" : "缺少密钥"}</span>
                </div>
                <div className={cn("mt-0.5 truncate text-xs", "text-muted")}>{providerAddress(provider.baseUrl)} · {provider.models?.length ?? 0} 个模型</div>
              </div>
              {deleting === id ? (
                <span className="flex items-center gap-1.5">
                  <span className={cn("text-xs", "text-danger")}>确认删除?</span>
                  <button className={cn("rounded-md border px-2 py-1 text-xs", "text-danger", "border-line-strong")} onClick={() => void remove(id)} type="button">删除</button>
                  <button className={cn("rounded-md px-2 py-1 text-xs", "text-muted")} onClick={() => setDeleting(null)} type="button">取消</button>
                </span>
              ) : (
                <span className="probe-actions">
                  <button className="agent-probe" type="button" disabled={testing || !/^https?:\/\//.test(provider.baseUrl)}
                    aria-label={"测试连接 "+id} title={"向 "+providerAddress(provider.baseUrl)+" 发送测试请求"}
                    onClick={()=>void test({id,provider})}>
                    {testing&&probe?.id===id?<LoaderCircle size={14} className="motion-safe:animate-spin"/>:<Zap size={14}/>}
                    {testing&&probe?.id===id?"测试中…":"测试连接"}
                  </button>
                  <button disabled={testing} aria-label={`编辑 ${id}`} className={cn("grid size-8 place-items-center rounded-md", "text-muted", "hover:bg-surface-soft")} onClick={() => startEdit(id, provider)} type="button"><Pencil className="size-3.5" /></button>
                  <button disabled={testing} aria-label={`删除 ${id}`} className={cn("grid size-8 place-items-center rounded-md", "text-muted", "hover:bg-surface-soft")} onClick={() => setDeleting(id)} type="button"><Trash2 className="size-3.5" /></button>
                </span>
              )}
              {probe?.id===id&&probe.ok!==undefined&&<div className="probe-response" data-ok={probe.ok} role={probe.ok?"status":"alert"}>
                {probe.ok?<Check size={15}/>:<CircleAlert size={15}/>}
                <span><strong>{probe.ok?"连接正常":"连接失败"}</strong> {probe.detail}</span>
                {probe.duration!==undefined&&<small>{probe.duration} ms</small>}
              </div>}
            </div>
          ))}
          {Object.keys(providers).length === 0 && <div className="resource-empty"><Plug/><strong>尚未配置模型供应商</strong><span className="text-sm text-muted">选择预设或自定义接口，添加你的第一个模型。</span></div>}

          <fieldset className="resource-provider-presets" disabled={testing}>
            {presets.map((preset) => (
              <button className={cn("flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs transition-colors", "bg-surface", "text-ink-soft", "border-line", "hover:bg-surface-soft")} key={preset.id} onClick={() => startAdd(preset)} type="button">
                <Plus className="size-3" />{preset.name}
              </button>
            ))}
            <button className={cn("flex items-center gap-1.5 rounded-md border border-dashed px-2.5 py-1.5 text-xs", "text-muted", "border-line-strong", "hover:bg-surface-soft")} onClick={() => startAdd(null)} type="button"><Plus className="size-3" />自定义</button>
          </fieldset>
        </div>
      )}
    </section>

    <section className="resource-panel resource-panel-body resource-pane" hidden={section !== "display"}>
      <div className="resource-section-title"><h2>阅读偏好</h2><span>仅保存在此浏览器</span></div>
      <div className="resource-preferences">
        <div className="resource-demo" data-density={density} data-reading={reading ? "serif" : "sans"}>
          <span className="text-xs text-muted">对话预览</span>
          <div className="conversation-body" key={density + String(reading)}>
            <strong>今天的任务安排</strong>
            <p>上午核对服务状态，下午整理变更记录。所有待确认的操作都会单独列出。</p>
          </div>
        </div>
        <div className="grid content-center gap-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-sm">对话密度</span>
          <div className="resource-switcher">
            {(["compact", "comfortable"] as const).map((value) => (
              <button aria-pressed={density === value}  key={value} onClick={() => onDensity(value)} type="button">{value === "compact" ? "紧凑" : "舒展"}</button>
            ))}
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-sm">衬线阅读模式</span>
          <button aria-pressed={reading} className="resource-reading" aria-label="衬线阅读模式" onClick={() => onReading(!reading)} type="button">{reading ? "已开启" : "已关闭"}</button>
        </div>
        </div>
      </div>
    </section>

    {editing && <ProviderEditor
      draft={editing}
      originalId={editingOriginalId}
      saveError={saveError}
      saving={saving}
      testing={testing}
      testResult={testResult}
      onChange={(next) => { setEditing(next); setSaveError(null); setTestResult(null); }}
      onClose={() => { setEditing(null); setSaveError(null); setTestResult(null); }}
      onSave={() => { setTestResult(null); void save(); }}
      onTest={() => void test()}
    />}
  </div></div>;
}

const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_-]*$/;

function providerAddress(value: string) {
  try { return new URL(value).host; }
  catch { return "地址无效"; }
}

function ProviderEditor({ draft, originalId, saveError, saving, testing, testResult, onChange, onClose, onSave, onTest }: {
  draft: ProviderDraft;
  originalId: string | null;
  saveError: string | null;
  saving: boolean;
  testing: boolean;
  testResult: { ok: boolean; detail: string } | null;
  onChange: (draft: ProviderDraft) => void;
  onClose: () => void;
  onSave: () => void;
  onTest: () => void;
}) {
  const idIssue = draft.id && !PROVIDER_ID_RE.test(draft.id)
    ? "ID 只能含小写字母/数字/连字符/下划线,且以字母或数字开头"
    : null;
  function patch(update: Partial<ProviderDraft>) {
    onChange({ ...draft, ...update });
  }
  function patchModel(index: number, update: Partial<PiProviderModel>) {
    const models = draft.models.map((model, i) => i === index ? { ...model, ...update } : model);
    patch({ models });
  }
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  const canSave = draft.id.trim() && !idIssue && /^https?:\/\//.test(draft.baseUrl) && draft.apiKey.trim();

  return <dialog ref={dialog} className="resource-provider-dialog" aria-label={originalId ? "编辑模型供应商" : "添加模型供应商"}
    onCancel={event => { event.preventDefault(); if (!saving && !testing) onClose(); }}>
    <div className="p-5">
      <div className="flex items-center justify-between">
        <h3 className="break-all text-base font-semibold text-ink">{originalId ? `编辑模型供应商 · ${originalId}` : "添加模型供应商"}</h3>
        <button aria-label="关闭" className="grid size-8 shrink-0 place-items-center rounded-md text-muted hover:bg-surface-soft" disabled={saving || testing} onClick={onClose} type="button"><X className="size-4" /></button>
      </div>

      <fieldset className="mt-4 grid min-w-0 gap-4" disabled={saving || testing}>
        <Field label="ID(小写字母/数字/连字符/下划线)">
          <input aria-invalid={Boolean(idIssue)} className={cn(inputCls(), idIssue && "border-danger")} disabled={Boolean(originalId)} onChange={(e) => patch({ id: e.target.value.trim() })} placeholder="deepseek" value={draft.id} />
          {idIssue && <span className={cn("text-[11px]", "text-danger")}>{idIssue}</span>}
        </Field>
        <Field label="Base URL">
          <input className={inputCls()} onChange={(e) => patch({ baseUrl: e.target.value.trim() })} placeholder="https://api.deepseek.com/v1" value={draft.baseUrl} />
        </Field>
        <Field label="API 协议">
          <select className={inputCls()} onChange={(e) => patch({ api: e.target.value })} value={draft.api}>
            {API_PROTOCOLS.map((protocol) => <option key={protocol} value={protocol}>{protocol}</option>)}
          </select>
        </Field>
        <Field label="API Key(明文保存在本机 models.json)">
          <input type="password" autoComplete="off" spellCheck={false} className={inputCls()} onChange={(e) => patch({ apiKey: e.target.value })} placeholder="sk-…" value={draft.apiKey} />
        </Field>
        <label className={cn("flex items-center gap-2 text-xs", "text-ink-soft")}>
          <input checked={draft.authHeader} onChange={(e) => patch({ authHeader: e.target.checked })} type="checkbox" />
          使用 Authorization: Bearer 头(关闭则发 x-api-key)
        </label>

        <div className="mt-1 flex items-center justify-between">
          <span className={cn("font-brand text-xs font-normal uppercase tracking-[0.08em]", "text-faint")}>模型({draft.models.length})</span>
          <button className={cn("flex items-center gap-1 rounded-md border px-2 py-1 text-xs", "text-ink-soft", "border-line", "hover:bg-surface-soft")} onClick={() => patch({ models: [...draft.models, { id: "", reasoning: false, input: ["text"] }] })} type="button"><Plus className="size-3" />添加模型</button>
        </div>
        {draft.models.map((model, index) => (
          <div className={cn("grid gap-2 rounded-lg border p-3", "bg-surface-tint", "border-line")} key={index}>
            <div className="flex gap-2">
              <input aria-label="模型 id" className={cn(inputCls(), "flex-1")} onChange={(e) => patchModel(index, { id: e.target.value.trim() })} placeholder="模型 id,如 glm-4.6" value={model.id} />
              <button aria-label="移除模型" className={cn("grid size-8 shrink-0 place-items-center rounded-md", "text-muted", "hover:bg-surface-soft")} onClick={() => patch({ models: draft.models.filter((_, i) => i !== index) })} type="button"><Trash2 className="size-3.5" /></button>
            </div>
            <input aria-label="显示名" className={inputCls()} onChange={(e) => patchModel(index, { name: e.target.value })} placeholder="显示名(可选)" value={model.name ?? ""} />
            <div className="flex flex-wrap items-center gap-4 text-xs">
              <label className={cn("flex items-center gap-1.5", "text-ink-soft")}>
                <input checked={model.reasoning ?? false} onChange={(e) => patchModel(index, e.target.checked ? { reasoning: true, thinkingLevelMap: model.thinkingLevelMap ?? { ...DEFAULT_LEVEL_MAP } } : { reasoning: false, thinkingLevelMap: undefined })} type="checkbox" />
                支持推理(思考等级)
              </label>
              <label className={cn("flex items-center gap-1.5", "text-ink-soft")}>
                上下文
                <select className={cn(inputCls(), "w-28")} onChange={(e) => patchModel(index, { contextWindow: e.target.value === "custom" ? (model.contextWindow ?? 128000) : Number(e.target.value) || undefined })} value={CONTEXT_PRESETS.some(([, v]) => v === model.contextWindow) ? String(model.contextWindow) : model.contextWindow ? "custom" : "128000"}>
                  {CONTEXT_PRESETS.map(([label, value]) => <option key={value} value={value}>{label}</option>)}
                  {model.contextWindow && !CONTEXT_PRESETS.some(([, v]) => v === model.contextWindow) && <option value="custom">{Math.round(model.contextWindow / 1000)}K(自定义)</option>}
                </select>
              </label>
            </div>
          </div>
        ))}
      </fieldset>

      {testResult && <p className={cn("mt-4 break-words text-sm", testResult.ok ? "text-success" : "text-danger")} role={testResult.ok ? "status" : "alert"}>{testResult.detail}</p>}
      {saveError && <div className={cn("mt-4 flex items-start gap-2 rounded-md border px-3 py-2.5 text-xs", "bg-danger-soft", "text-danger", "border-line-strong")} role="alert"><X className="mt-0.5 size-3.5 shrink-0" /><span className="min-w-0 flex-1 break-words">{saveError}</span></div>}

      <div className="mt-5 flex flex-wrap items-center gap-2">
        <button className={cn("flex h-8 items-center gap-1.5 rounded-md border px-3 text-xs", "bg-accent", "text-accent-ink", "border-line-strong", (!canSave || saving) && "opacity-40")} disabled={!canSave || saving || testing} onClick={onSave} type="button">
          {saving ? <LoaderCircle className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}保存
        </button>
        <button className={cn("flex h-8 items-center gap-1.5 rounded-md border px-3 text-xs", "bg-surface", "text-ink", "border-line-strong")} disabled={!/^https?:\/\//.test(draft.baseUrl) || saving || testing} onClick={onTest} type="button">
          {testing ? <LoaderCircle className="size-3.5 animate-spin" /> : <Zap className="size-3.5" />}测试连接
        </button>
        <span className="flex-1" />
        <button className={cn("h-8 rounded-md px-3 text-xs", "text-muted")} disabled={saving || testing} onClick={onClose} type="button">取消</button>
      </div>
    </div>
  </dialog>;
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="grid gap-1">
    <span className={cn("text-xs", "text-muted")}>{label}</span>
    {children}
  </label>;
}

function inputCls(): string {
  return cn("h-8 w-full rounded-md border bg-transparent px-2.5 text-xs outline-none", "text-ink", "border-line-strong", "placeholder:text-faint", "focus:border-muted focus-visible:ring-line-strong");
}

function setupInstallationLabel(setup: AgentProfile["setup"] | undefined): string {
  if (!setup) return "安装状态未知";
  if (setup.installation === "installed") return setup.version ? `已安装 · ${setup.version}` : "已安装";
  if (setup.installation === "missing") return "未安装";
  return "安装状态未知";
}

function setupConfigurationLabel(setup: AgentProfile["setup"] | undefined): string {
  if (!setup) return "配置状态未知";
  if (setup.configuration === "configured") return "已配置";
  if (setup.configuration === "needs_configuration") return "待配置";
  return "配置状态未知";
}

function setupRuntimeLabel(setup: AgentProfile["setup"] | undefined): string {
  if (!setup) return "运行状态未知";
  if (setup.runtime === "healthy") return "运行正常";
  if (setup.runtime === "unavailable") return "运行不可用";
  return "未启动";
}
