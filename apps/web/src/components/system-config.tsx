import { useEffect, useId, useRef, useState } from "react";
import {
  ArrowRight, ArrowLeft, ArrowUpRight, Bot, CalendarClock, Check, ChevronDown, CircleAlert, CircleCheck, Clock3, Cpu, FileDiff,
  HardDrive, LoaderCircle, LockKeyhole, MessageSquare, RadioTower, RefreshCw,
  RotateCcw, Search, X,
} from "@/components/icons";
import { ApiError, request } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import "./system-config.css";

const endpoint = "/v1/management/system";
const groups = [
  { id: "session", label: "会话与工作区", icon: MessageSquare, hint: "控制消息排队和新会话的起始位置。" },
  { id: "runner", label: "执行与并发", icon: Cpu, hint: "控制同时运行的任务数量、超时和会话复用。" },
  { id: "models", label: "模型偏好", icon: Bot, hint: "分别设置各个 Agent 的模型与推理选项。" },
  { id: "channels", label: "消息与交互", icon: RadioTower, hint: "调整消息接收规则和飞书私聊的回复样式。" },
  { id: "contextRetrieval", label: "上下文检索", icon: Search, hint: "选择可检索的历史范围和提供给 Agent 的上下文量。" },
  { id: "automation", label: "自动化调度", icon: CalendarClock, hint: "管理后台任务的运行容量和异常处理。" },
  { id: "alerts", label: "告警策略", icon: Clock3, hint: "管理全局排查节奏、重复告警合并和历史保留。" },
  { id: "host", label: "主机与安全", icon: HardDrive, hint: "以下设置由宿主机维护，凭据仅展示来源。" },
] as const;

type GroupId = typeof groups[number]["id"];
type Settings = {
  runnerHost: Record<string, number | boolean>;
  session: { maxQueuedTurns: number; autoRotate: { enabled: boolean; idleHours: number } };
  feishu: { respondToMentionAll: boolean };
  contextRetrieval?: { enabled: boolean; scope: string; strategy: string; warningPercent: number; autoCompact: boolean };
  automation?: { enabled: boolean; maxConcurrent: number; reserveInteractive: number; failureThreshold: number; progressCard: boolean };
  interaction?: { verbosity: string; thinking: string; tools: string; footer: string; questions: boolean; progress: string; checkMissed: boolean };
  telegram: { pollingTimeoutSec: number } | null;
  alertMonitor: (Record<string, unknown> & { statusReactions: Reactions | null }) | null;
  backends: Record<string, { model: string; effort: string; strictModel: boolean }>;
  workspaces: { default: string };
};
type Snapshot = {
  revision: string;
  settings: Settings;
  restartRequired: string[];
  maintenance: {
    bridgeVersion?: string; bridgeCommit?: string;
    bridgePort: number; webEnabled: boolean; webStaticDirectoryConfigured: boolean;
    runnerListen: string; runnerLocal: boolean; runnerTokenSource: string;
    acpPermissionPolicy: string; workspaceOptions: string[]; ownerConfigured: boolean;
    projectCatalogConfigured: boolean; mcpServerCount: number;
    environmentManaged: string[]; backendTypes: Record<string,string>; notes: string[];
  };
};
const reactionLabels = {
  investigating: "排查中", waiting: "待跟进", resolved: "已解决", no_action: "无需处理", blocked: "受阻",
};
type Reactions = Record<keyof typeof reactionLabels, string>;
const reactionKeys = Object.keys(reactionLabels) as (keyof Reactions)[];
type Value = string | number | boolean | Reactions | null;
type Field = {
  path: string[];
  group: GroupId;
  label: string;
  hint?: string;
  advanced?: boolean;
  unit?: string;
  min?: number;
  max?: number;
  agent?: string;
  piModel?: boolean;
  piEffort?: boolean;
  section?: string;
  choices?: Record<string,string>;
};
const backendNames: Record<string,string> = { claude: "Claude Code", codex: "Codex", cursor: "Cursor", pi: "Pi", opencode: "OpenCode" };
const agentName = (id: string) => backendNames[id] || id;
const fieldId = (field: Field) => field.path.join(".");
const fieldTitle = (f: Field) => (f.agent ? agentName(f.agent) + " · " : "") + f.label;
const runner = (key: string, label: string, hint: string, unit?: string, advanced = false): Field =>
  ({ group: "runner", path: ["runnerHost",key], label, hint, unit, advanced, min: 1, max: unit === "ms" ? 2147483647 : Number.MAX_SAFE_INTEGER });
const alert = (key: string, label: string, hint: string, min?: number, max?: number, advanced = false): Field =>
  ({ group: "alerts", path: ["alertMonitor",key], label, hint, min, max, advanced, unit: key.endsWith("Ms") ? "ms" : key === "maxConcurrent" ? "项" : undefined });

function fieldsFor({ settings: s, maintenance }: Snapshot): Field[] {
  const fields: Field[] = [
    { group:"session", path:["session","maxQueuedTurns"], label:"排队上限", hint:"单个会话最多保留的待处理消息，范围 1 到 1,000。", unit:"条", min:1, max:1000 },
    { group:"session", path:["session","autoRotate","enabled"], label:"自动轮换会话", hint:"会话长时间未使用时，下次提问自动开启新会话。" },
    { group:"session", path:["session","autoRotate","idleHours"], label:"闲置时长", hint:"设为 0 时不因闲置轮换。", unit:"小时", min:0 },
    { group:"session", path:["workspaces","default"], label:"默认工作目录", hint:"仅可选择已登记的工作区。" },
    runner("maxConcurrentRuns","并发任务上限","限制 Runner 同时执行的任务数量。","项"),
    runner("acpPromptTimeoutMs","单轮最长运行时间","从发送请求开始计时，超时后结束本轮。","ms"),
    runner("acpSessionPool","复用会话进程","保留空闲进程，让同一会话更快响应。"),
    runner("acpNoOutputTimeoutMs","等待首条输出","请求发出后允许无输出的最长时间。","ms",true),
    runner("acpStallTimeoutMs","停滞超时","已有输出后，允许无新进展的最长时间。","ms",true),
    runner("acpSessionIdleMs","回收空闲会话","达到闲置时长后释放进程。","ms",true),
    runner("acpSessionPoolMax","保留空闲进程","会话池允许保留的空闲进程数量。","个",true),
    runner("acpDrainBackgroundWork","等待后台任务","主任务结束后继续收取后台输出。",undefined,true),
    runner("acpPostStopProbeMs","探测窗口","检查后台是否仍有任务活动。","ms",true),
    runner("acpPostStopQuietMs","静默窗口","持续无事件达到该时长才判定后台工作结束。","ms",true),
    runner("acpPostStopMaxMs","后台等待上限","到达上限后停止跟踪。","ms",true),
    { group:"channels", path:["feishu","respondToMentionAll"], label:"飞书响应 @所有人", hint:"允许机器人处理同时提及所有人的消息。" },
  ];
  if (s.telegram) fields.push({ group:"channels", path:["telegram","pollingTimeoutSec"], label:"Telegram 长轮询超时", hint:"单次等待新消息的时间，范围 1 到 50 秒。", unit:"秒", min:1, max:50 });
  if (s.interaction) fields.push(
    { group:"channels", path:["interaction","checkMissed"], label:"断线后检查漏收的 @", hint:"仅检查已纳管的飞书告警群和协作群。在待处理中提示，不显示正文或自动补发。" },
    { group:"channels", section:"飞书私聊 · 回复内容", path:["interaction","verbosity"], label:"回复详略", hint:"向 Agent 提出回复长度偏好。", choices:{inherit:"沿用原设置",concise:"简洁",detailed:"详细"} },
    { group:"channels", section:"飞书私聊 · 回复内容", path:["interaction","footer"], label:"消息页脚", hint:"仅调整成功回复的页脚。错误和审批提示仍保留。", choices:{standard:"标准",compact:"精简",hidden:"隐藏"} },
    { group:"channels", section:"飞书私聊 · 执行过程", path:["interaction","thinking"], label:"思考摘要", hint:"仅在 Agent 提供摘要时可见。", choices:{inherit:"沿用原设置",show:"显示",hide:"隐藏"} },
    { group:"channels", section:"飞书私聊 · 执行过程", path:["interaction","tools"], label:"工具调用", choices:{inherit:"沿用原设置",hide:"隐藏"} },
    { group:"channels", section:"飞书私聊 · 执行过程", path:["interaction","progress"], label:"进度更新", choices:{inherit:"沿用原设置",quiet:"精简进度"} },
    { group:"channels", section:"飞书私聊 · 交互实验", path:["interaction","questions"], label:"选项问答", hint:"以飞书按钮回答 Agent 的问题，选择答案不会授予操作权限。" },
  );
  if (s.contextRetrieval) fields.push(
    { group:"contextRetrieval", path:["contextRetrieval","enabled"], label:"启用历史检索", hint:"仅在已有访问权限内检索。" },
    { group:"contextRetrieval", section:"查找历史", path:["contextRetrieval","scope"], label:"检索范围", choices:{session:"当前会话",related:"关联会话",project:"同一项目"} },
    { group:"contextRetrieval", section:"查找历史", path:["contextRetrieval","strategy"], label:"检索策略", choices:{compact:"精简",smart:"智能",deep:"深入"} },
    { group:"contextRetrieval", section:"上下文容量", path:["contextRetrieval","warningPercent"], label:"容量提醒阈值", hint:"检索历史时，若当前会话已上报的上下文使用率达到阈值，则提醒 Agent。可设为 50% 至 100%。", unit:"%", min:50, max:100 },
    { group:"contextRetrieval", section:"上下文容量", path:["contextRetrieval","autoCompact"], label:"自动精简摘录", hint:"达到阈值时缩短本轮检索摘录，保留会话原文。" },
  );
  if (s.automation) fields.push(
    { group:"automation", path:["automation","enabled"], label:"启用后台调度", hint:"关闭后暂停自动触发、手动运行和新跟进，保留已有计划。" },
    { group:"automation", section:"后台资源", path:["automation","maxConcurrent"], label:"后台并发上限", hint:"设为 0 时沿用 Runner 并发上限。", unit:"项", min:0, max:100 },
    { group:"automation", section:"后台资源", path:["automation","reserveInteractive"], label:"为交互会话预留", hint:"调度时至少保留一个后台执行名额。", unit:"项", min:0, max:100 },
    { group:"automation", section:"条件监控", path:["automation","failureThreshold"], label:"连续检查失败上限", hint:"普通监控任务达到上限后暂停，范围 1 到 20 次。", unit:"次", min:1, max:20 },
    { group:"automation", section:"条件监控", path:["automation","progressCard"], label:"飞书观察进度卡", hint:"实验功能，仅用于有截止时间的飞书跟进任务。" },
  );
  if (s.alertMonitor) fields.push(
    alert("enabled","全局告警监控","关闭后暂停所有已配置的告警群监控。"),
    alert("pollIntervalMs","巡检间隔","每次扫描之间等待 5 到 300 秒。",5000,300000),
    alert("dedupWindowMs","合并重复告警","窗口内相同告警合并，最长 24 小时。",1000,86400000),
    alert("lookbackMs","回看范围","每次巡检读取的历史范围，最长 24 小时。",1000,86400000,true),
    alert("maxConcurrent","并行排查上限","可同时排查 1 到 10 项。",1,10,true),
    alert("incidentRetentionMs","历史保留时间","已结束案件的保留期限，1 小时到 90 天。",3600000,7776000000,true),
    alert("statusReactions","自动状态表情","为五种状态分别设置不同的飞书表情标识。",undefined,undefined,true),
  );
  for (const agent of Object.keys(s.backends)) {
    const path = ["backends",agent];
    const pi = maintenance.backendTypes[agent] === "pi-sdk";
    fields.push(
      { group:"models", path:[...path,"model"], agent, label:"默认模型", piModel:pi,
        hint:pi ? "填写 provider/model 或 provider:model。Pi 默认模型优先于会话选择，不可用时会报错。留空可沿用会话选择。" : "留空时沿用适配器默认值。" },
      { group:"models", path:[...path,"effort"], agent, label:"推理强度", piEffort:pi,
        hint:pi ? "仅对传入此设置的任务生效。其他会话请单独选择推理强度。" : "填写适配器支持的值，留空则继承默认。" },
    );
    if (!pi) fields.push({ group:"models", path:[...path,"strictModel"], agent, label:"严格匹配模型", hint:"指定模型不可用时直接报错，避免自动切换。" });
  }
  return fields;
}

function get(settings: Settings, field: Field) {
  return field.path.reduce<unknown>((obj, key) => (obj as Record<string,unknown>)[key],settings) as Value;
}
type Edits = Record<string, Value>;
function patch(changes: Field[], edits: Edits) {
  const result: Record<string,unknown> = Object.create(null);
  for (const f of changes) {
    let target = result;
    for (const key of f.path.slice(0,-1)) target = (target[key] ??= Object.create(null)) as Record<string,unknown>;
    target[f.path.at(-1)!] = edits[fieldId(f)];
  }
  return result;
}
const times = [ [86400000, "天"], [3600000, "小时"], [60000, "分钟"], [1000, "秒"], [1, "毫秒"] ] as const;
const presets: Record<string, [number, number, number, number]> = {
  "session.maxQueuedTurns": [10, 50, 100, 250],
  "session.autoRotate.idleHours": [4, 8, 12, 24],
  "runnerHost.maxConcurrentRuns": [1, 2, 4, 8],
  "runnerHost.acpPromptTimeoutMs": [1_800_000, 3_600_000, 10_800_000, 21_600_000],
  "alertMonitor.pollIntervalMs": [10_000, 30_000, 60_000, 300_000],
  "alertMonitor.dedupWindowMs": [300_000, 900_000, 1_800_000, 3_600_000],
};
const timeScale = (value: number) => times.find(([n]) => value > 0 && value % n === 0) ?? times[4];
function format(f: Field, v: Value) {
  if (typeof v==="string" && f.choices) return f.choices[v] ?? v;
  if (v === null) return "已关闭";
  if (typeof v === "boolean") return v ? "开启" : "关闭";
  if (typeof v === "object") return reactionKeys.map(key => reactionLabels[key]+" "+v[key]).join(" · ");
  if (typeof v === "number" && f.unit === "ms") {
    const [scale,unit] = timeScale(v);
    return (v/scale)+" "+unit;
  }
  return String(v || (v===0 ? "0" : "继承默认")) + (f.unit ? " "+f.unit : "");
}
function validate(f: Field, v: Value) {
  if (f.piModel && typeof v === "string" && v.trim() && !/^[^/:\s]+(?:\/[^/:\s]+(?:[/:][^/:\s]+)*|(?::[^/:\s]+)+)$/.test(v.trim())) {
    return "请填写 provider/model 或 provider:model，或留空。";
  }
  if (f.unit) {
    if (typeof v !== "number" || !Number.isFinite(v) || (f.unit !== "小时" && !Number.isSafeInteger(v))) return "请输入有效数值";
    if (f.min !== undefined && v < f.min) return "最小值为 "+format(f, f.min);
    if (f.max !== undefined && v > f.max) return "最大值为 "+format(f, f.max);
  }
  if (v && typeof v === "object") {
    const values = reactionKeys.map(key => v[key]);
    if (values.some(value => !/^[A-Za-z0-9_]{1,32}$/.test(value) || ["__proto__","constructor","prototype"].includes(value))) return "每项需填写 1 到 32 位字母、数字或下划线";
    if (new Set(values).size !== values.length) return "请为各状态使用不同表情";
  }
}
function services(ids: string[]) {
  return ids.map(id => id === "bridge" ? "Bridge" : "Runner").join(" 和 ");
}
function Toggle({label,checked,change}:{label:string;checked:boolean;change:()=>void}) {
  return <button type="button" className="sys-toggle" aria-label={label} role="switch" aria-checked={checked} onClick={change}><span/></button>;
}

function Editor({field:f, value, set, paths, errorId}:{field:Field; value:Value; set:(v:Value)=>void; paths:string[]; errorId?:string}) {
  const [ms,setMs] = useState<number>(f.unit === "ms" && typeof value === "number" ? timeScale(value)[0] : 1);
  if (f.choices) return <div className="sys-choices" role="group" aria-label={f.label}>
    {Object.entries(f.choices).map(([key,label])=><button type="button" key={key}
      aria-pressed={value===key} onClick={()=>set(key)}>{label}</button>)}
  </div>;
  if (typeof value === "boolean") return <Toggle label={f.label} checked={value} change={()=>set(!value)}/>;
  if (f.unit) {
    const entry = <div className="sys-number">
      <input aria-label={f.label} aria-invalid={!!errorId} aria-describedby={errorId} type="number" step="any"
        inputMode="decimal" value={typeof value === "number"?value/ms:""}
        onChange={e=>set(e.target.value===""?"":ms === 1 ? e.target.valueAsNumber : Number((e.target.valueAsNumber*ms).toPrecision(15)))}/>
      {f.unit==="ms" ? <Select value={String(ms)} onValueChange={v=>setMs(Number(v))}>
        <SelectTrigger aria-label={f.label+"单位"}><SelectValue/></SelectTrigger>
        <SelectContent>{times.map(([n,unit])=><SelectItem key={n} value={String(n)}>{unit}</SelectItem>)}</SelectContent>
      </Select>:<span>{f.unit}</span>}
    </div>;
    const choices = presets[fieldId(f)];
    if (!choices && f.min!==undefined && f.max!==undefined && f.max<=1000 && typeof value==="number") {
      return <div className="sys-bounded">
        <input type="range" aria-label={`滑动调节，${f.min} 至 ${f.max} ${f.unit}`} aria-description={f.label} min={f.min} max={f.max} step="1"
          value={value} onChange={e=>set(e.target.valueAsNumber)}/>
        {entry}
      </div>;
    }
    if (!choices) return entry;
    const index = typeof value === "number" ? choices.indexOf(value) : -1;
    return <div className="sys-precision">
      <div className="sys-presets" role="radiogroup" aria-label={f.label+"预设"}>
        <span aria-hidden="true" style={{ transform: "translateX("+Math.max(0,index)*100+"%)", opacity: index<0?0:1 }}/>
        {choices.map(n=><label key={n}>
          <input type="radio" name={fieldId(f)} aria-label={format(f,n)} checked={value===n} onChange={()=>{
            if (f.unit==="ms") setMs(timeScale(n)[0]);
            set(n);
          }}/>
          {f.unit==="ms"?format(f,n).replace(" ",""):n}
        </label>)}
      </div>
      {entry}
    </div>;
  }
  if (f.group==="session") return <Select value={String(value)||"_inherit"} onValueChange={v=>set(v==="_inherit"?"":v)}>
    <SelectTrigger aria-label={f.label} className="sys-path"><SelectValue/></SelectTrigger>
    <SelectContent><SelectItem value="_inherit">继承根目录</SelectItem>
      {[...new Set([String(value),...paths])].filter(Boolean).map(path=><SelectItem key={path} value={path}>{path}</SelectItem>)}</SelectContent>
  </Select>;
  if (f.piEffort) {
    const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    return <Select value={String(value)||"_inherit"} onValueChange={v=>set(v==="_inherit"?"":v)}>
      <SelectTrigger aria-label={f.label}><SelectValue/></SelectTrigger>
      <SelectContent>
        <SelectItem value="_inherit">继承默认</SelectItem>
        {value && !levels.includes(String(value)) && <SelectItem disabled value={String(value)}>旧值 · {String(value)}</SelectItem>}
        {levels.map(level=><SelectItem key={level} value={level}>{level}</SelectItem>)}
      </SelectContent>
    </Select>;
  }
  if (typeof value==="string" || typeof value==="number") return <input className="sys-text" type="text" aria-label={f.label}
    aria-invalid={!!errorId} aria-describedby={errorId} value={value} maxLength={200}
    placeholder={f.piModel?"provider/model":"继承默认"} onChange={e=>set(e.target.value)}/>;
  return <div className="sys-reactions">
    <Toggle label={f.label} checked={!!value} change={()=>set(value ? null : { investigating:"OnIt",waiting:"OneSecond",resolved:"DONE",no_action:"CrossMark",blocked:"Sigh" })}/>
    {value&&reactionKeys.map(key=><label key={key}>{reactionLabels[key]}<input className="sys-text" value={value[key]} maxLength={32} onChange={e=>set({...value,[key]:e.target.value})}/></label>)}
  </div>;
}

function MessagePreview({saved,edits}:{saved:NonNullable<Settings["interaction"]>; edits:Edits}) {
  const preference = (key:keyof typeof saved) => edits["interaction."+key] ?? saved[key];
  const verbosity = preference("verbosity");
  return <aside className="sys-preview" aria-label="飞书私聊预览" aria-live="polite">
    <h3>飞书私聊预览</h3>
    <p>仅本机模拟。偏好用于主机所有者的新一轮普通私聊，实际显示取决于 Agent 和渠道。</p>
    <div>
      <small>{preference("progress")==="quiet"?"执行中":"执行中 · 正在核对测试报告…"}</small>
      {preference("thinking")==="show"&&<small>思考摘要 · 先核对失败用例</small>}
      {preference("tools")!=="hide"&&<small>读取文件 · report.json</small>}
      <strong>12 项测试全部通过。</strong>
      {verbosity!=="concise"&&<span>本轮没有新增失败用例。</span>}
      {verbosity==="detailed"&&<span>其中 8 项检查消息接收，4 项检查任务调度。</span>}
      {preference("questions")&&<span>接下来查看哪部分？<span className="sys-sample"><span>消息接收</span><span>任务调度</span></span></span>}
      {preference("footer")!=="hidden"&&<footer>{preference("footer")==="compact"?"本轮回复已结束":"本轮回复已结束 · 用时 12 秒"}</footer>}
    </div>
  </aside>;
}

function HostInfo({meta}:{meta:Snapshot["maintenance"]}) {
  const policy: Record<string,string> = {auto_allow:"自动允许", prompt_deny:"拒绝权限请求", prompt_feishu:"飞书确认"};
  const sources: Record<string,string> = {keychain:"钥匙串",env:"环境变量",plaintext:"配置文件",placeholder:"待设置",missing:"未设置"};
  const pairs = [
    ["Bridge 版本", meta.bridgeVersion ?? "当前服务未提供"],
    ["Bridge 发布提交", meta.bridgeCommit ?? "未提供"],
    ["Web 启动设置", meta.webEnabled ? "随服务开启" : "按需开启"],
    ["本地接口端口",meta.bridgePort],["执行器连接",meta.runnerLocal?"本机":"远程"],
    ["Runner 监听",meta.runnerListen],["执行器凭据",sources[meta.runnerTokenSource]??"未知"],
    ["ACP 权限",policy[meta.acpPermissionPolicy]??meta.acpPermissionPolicy],
    ["所有者绑定",meta.ownerConfigured?"已设置":"未设置"],
    ["项目目录",meta.projectCatalogConfigured?"已配置":"未配置"],
    ["MCP 服务",meta.mcpServerCount+" 个"],["静态资源目录",meta.webStaticDirectoryConfigured?"自定义":"使用默认目录"],
  ];
  return <>
    <dl className="sys-host">{pairs.map(([label,value])=><div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {!!meta.environmentManaged.length&&<div className="sys-footnote">环境变量接管 · {meta.environmentManaged.join("、")}</div>}
    {meta.notes.map(note=><p className="sys-footnote" key={note}>{note}</p>)}
  </>;
}

type Props = {
  startAtIndex?: boolean;
  initialGroup?: GroupId;
  onSaved?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
};
const same = (a: Value,b: Value) => a && b && typeof a==="object" && typeof b==="object"
  ? reactionKeys.every(key=>a[key]===b[key]) : a===b;

export function SystemConfig({initialGroup="session",startAtIndex=false,onDirtyChange,onSaved}:Props = {}) {
  const [atIndex, setAtIndex] = useState(startAtIndex);
  const [saved,setSaved]=useState<Snapshot | null>(null);
  const [edits,edit]=useState<Edits>({});
  const [group,setGroup]=useState<GroupId>(initialGroup);
  const [direction,setDirection]=useState<"next"|"previous">("next");
  const tabs=useRef<HTMLElement>(null);
  const title=useRef<HTMLHeadingElement>(null);
  const panelId=useId();
  const activeIndex=groups.findIndex(item=>item.id===group);
  const [advanced,expand]=useState<boolean | null>(null);
  const [query,search]=useState("");
  const [agent,setAgent]=useState("");
  const [busy,pending]=useState(true);
  const [review,preview]=useState<Snapshot | null>(null);
  const [replacement,compare]=useState<Snapshot | null>(null);
  const [error,fail]=useState("");
  const [notice,notify]=useState<string|{savedCount:number}>("");
  const [refresh,reload]=useState(0);
  const body=useRef<HTMLDivElement>(null);
  const dirty=Object.keys(edits).length>0;
  const editing=!review&&!replacement;
  const indexVisible = atIndex && editing && !query.trim();
  const selecting=!indexVisible && editing&&!query.trim();
  const loaded=!!saved;
  useEffect(()=>{
    const viewport=tabs.current;
    const active=viewport?.querySelector<HTMLButtonElement>('[aria-selected=true]');
    if (!viewport||!active) return;
    const reveal=()=>{
      const offset = active.getBoundingClientRect().left-viewport.getBoundingClientRect().left;
      viewport.scrollLeft+=offset+(active.offsetWidth-viewport.clientWidth)/2;
    };
    reveal();
    if (typeof ResizeObserver==="undefined") return;
    const observer=new ResizeObserver(reveal);
    observer.observe(viewport);
    return ()=>observer.disconnect();
  },[loaded,group,selecting]);
  useEffect(()=>{
    if (!indexVisible && (!editing||notice)) title.current?.focus({preventScroll:true});
  },[editing,notice,indexVisible]);
  useEffect(()=>{
    const controller = new AbortController();
    request<Snapshot>(endpoint,{signal:controller.signal}).then(data=>{
      if (!controller.signal.aborted) {setSaved(data);fail("");}
    }).catch(()=>{if (!controller.signal.aborted) fail("暂时无法读取配置，请检查本机连接和访问权限。")})
      .finally(()=>{if (!controller.signal.aborted) pending(false)});
    return ()=>controller.abort();
  },[refresh]);
  useEffect(()=>{
    onDirtyChange?.(dirty);
    if (!dirty) return;
    const field=document.activeElement?.closest(".sys-field");
    const dock=body.current?.querySelector(".sys-dock");
    if (field&&dock&&body.current?.contains(field)&&field.getBoundingClientRect().bottom>dock.getBoundingClientRect().top) {
      field.scrollIntoView({block:"nearest"});
    }
    const warn = (event:BeforeUnloadEvent) => { event.preventDefault(); event.returnValue=true; };
    window.addEventListener("beforeunload",warn);
    return ()=>window.removeEventListener("beforeunload",warn);
  },[dirty,onDirtyChange]);
  if (!saved) return <div className="sys-empty" role="status">{busy?<><LoaderCircle className="sys-spin"/>正在读取配置…</>:<>
    <CircleAlert/>{error}<Button type="button" onClick={()=>{ pending(true);reload(n=>n+1); }}>重新加载</Button></>}</div>;

  const fields=fieldsFor(saved);
  const updated=fields.filter(f=>Object.hasOwn(edits,fieldId(f)));
  const current=groups.find(item=>item.id===group)!;
  const agents=Object.keys(saved.settings.backends);
  const activeAgent=agents.includes(agent)?agent:agents[0];
  const needle=query.trim().toLowerCase();
  const matches=fields.filter(f=> needle
    ? [fieldTitle(f), fieldId(f), f.section, f.hint, groups.find(g=>g.id===f.group)?.label].join(" ").toLowerCase().includes(needle)
    : f.group===group && (!f.agent||f.agent===activeAgent));
  const changed=(f:Field)=>Object.hasOwn(edits,fieldId(f));
  const value=(f:Field)=>changed(f)? edits[fieldId(f)] : get(saved.settings,f);
  const problem=(f:Field)=>validate(f,value(f));
  const invalid=updated.filter(problem);
  const heading=review?"核对变更":replacement?"当前配置有更新":needle?"搜索结果":current.label;
  const Icon=review?FileDiff:replacement?CircleAlert:needle?Search:current.icon;
  const restart=(review??replacement??saved).restartRequired;
  const config=saved.settings;
  const sections=needle?[]:[...new Set(matches.flatMap(f=>f.section?[f.section]:[]))];
  const summary: Record<GroupId,string> = {
    session: "队列上限 "+config.session.maxQueuedTurns+" 条",
    runner: "并发 "+config.runnerHost.maxConcurrentRuns+" 项",
    models: agents.length+" 个 Agent",
    channels: config.telegram?"飞书和 Telegram":"飞书",
    contextRetrieval: !config.contextRetrieval?"暂不可用":config.contextRetrieval.enabled?"检索已开启":"检索已关闭",
    automation: !config.automation?"暂不可用":config.automation.enabled?"调度已开启":"调度已关闭",
    alerts: !config.alertMonitor?"尚未配置":config.alertMonitor.enabled?"监控已开启":"监控已关闭",
    host: saved.maintenance.runnerLocal?"本机 Runner":"远程 Runner",
  };
  const resetScroll=()=>{ if(body.current)body.current.scrollTop=0; };
  const chooseGroup=(index:number)=>{
    setAtIndex(false);
    setDirection(index<activeIndex?"previous":"next");
    setGroup(groups[index].id);
    search("");
    expand(null);
    resetScroll();
  };
  const change=(f:Field,v:Value)=>{
    const next={...edits};
    if (same(v,get(saved.settings,f))) delete next[fieldId(f)];
    else next[fieldId(f)] = v;
    edit(next); notify("");fail("");
  };
  const discard=()=>{edit({});preview(null); compare(null);fail("");notify(""); };
  const rebase=()=>{
    if (!replacement) return;
    const next: Edits = {};
    for (const f of fieldsFor(replacement)) {
      if (changed(f) && !same(value(f),get(replacement.settings,f))) next[fieldId(f)]=value(f);
    }
    setSaved(replacement); compare(null); edit(next); fail(""); notify("已基于最新配置更新草稿，请重新核对。");
  };
  const submit=async ()=>{
    if (!updated.length||busy||invalid.length||replacement) return;
    pending(true);fail("");notify("");
    try {
      const result=await request<Snapshot>(endpoint+(review?"":"/validate"),{
        method:review?"PATCH":"POST", headers:{"If-Match":saved.revision},
        body:JSON.stringify(patch(updated,edits)),
      });
      if (review) {
        setSaved(result);discard(); notify({savedCount:updated.length});onSaved?.();
      } else preview(result);
      resetScroll();
    } catch (cause) {
      if (cause instanceof ApiError && cause.status===409) {
        preview(null);
        try {compare(await request<Snapshot>(endpoint));resetScroll();}
        catch {fail("读取最新版本失败。修改已保留，请稍后重试。")}
      } else {
        fail(cause instanceof ApiError ? cause.message : "请求未完成。草稿已保留，请核对连接。");
      }
    } finally {pending(false)}
  };
  const refreshButton=<Button aria-label="重新加载" size="icon" variant="ghost" type="button" disabled={dirty||busy} onClick={()=>{pending(true);notify("");reload(n=>n+1)}}><RefreshCw className={busy?"sys-spin":""} size={16}/></Button>;
  const renderField=(f:Field)=>{
    const issue=changed(f)?problem(f):undefined;
    const errorId=issue?"sys-error-"+fieldId(f):undefined;
    return <div key={fieldId(f)} className="sys-field" data-error={!!issue} data-changed={changed(f)}>
      <div>
        <div className="sys-label">{fieldTitle(f)}
          {changed(f)&&<button type="button" className="sys-undo" aria-label={"还原"+fieldTitle(f)} onClick={()=>change(f,get(saved.settings,f))}><RotateCcw size={12}/>还原</button>}
        </div>
        {needle&&<code>{fieldId(f)}</code>}
        {f.hint&&(!needle||f.group==="models")&&<p>{f.hint}</p>}
        {issue&&<div role="alert" className="sys-error" id={errorId}>{issue}</div>}
      </div>
      <Editor field={f} value={value(f)} set={v=>change(f,v)} paths={saved.maintenance.workspaceOptions} errorId={errorId}/>
    </div>;
  };
  const selected=review??replacement;
  const available=selected?new Set(fieldsFor(selected).map(fieldId)):undefined;
  const requiresRestart = restart.length ? "需重启 "+services(restart)+" 后生效" : "";

  const step = typeof notice==="object" ? "saved" : review ? "review" : "editing";
  return <section className="sys-config" aria-label="系统配置" aria-busy={busy} data-dirty={dirty} data-step={step} ref={body}>
    <div className="sys-wrap">
      <header className="sys-heading">
        <div className="sys-intro"><h1>配置中心</h1>
          {!indexVisible && editing && <button
            type="button" className="cb-back-index" disabled={busy} onClick={()=>{search("");setAtIndex(true);resetScroll();}}>
            <ArrowLeft size={14}/>全部配置</button>}
        </div>
        {refreshButton}
        {(dirty||step==="saved")&&<div className="sys-steps" aria-hidden="true">
          <span>编辑</span><i/><span>核对</span><i/><span>保存</span>
        </div>}
        <label className="sys-search"><Search size={15}/>
          <input placeholder="搜索配置" aria-label="搜索配置" disabled={!editing||busy} type="search" value={query} onChange={e=>search(e.target.value)}/>
          {query&&<button aria-label="清空搜索" type="button" onClick={()=>search("")}><X size={14}/></button>}
        </label>
      </header>
      {!!notice&&<div role="status" className="sys-message"><CircleCheck size={16}/>
        {typeof notice==="object"?"配置已保存 · 已更新 "+notice.savedCount+" 项":notice}
      </div>}
      {!!requiresRestart&&<div className="sys-message warning"><RefreshCw size={15}/>{requiresRestart}，保存不会自动重启服务。</div>}
      <div className="sys-layout" data-index={indexVisible}>
        <nav aria-label="配置分组" ref={tabs}>
          <div className="sys-segments" role="tablist" aria-label="配置分组" aria-orientation="horizontal"
            style={{gridTemplateColumns:"repeat("+groups.length+",minmax(0,1fr))"}}>
            <i className="sys-cursor" aria-hidden="true" style={{
              width:(100/groups.length)+"%", transform:"translateX("+activeIndex*100+"%)", opacity:selecting?1:0,
            }}/>
            {groups.map((g,index)=>{
              const count=updated.filter(f=>f.group===g.id).length;
              return <button key={g.id} id={panelId+"-"+g.id} type="button" role="tab" aria-controls={panelId}
                data-changed={!!count} disabled={busy||!editing} aria-selected={selecting&&group===g.id}
                tabIndex={indexVisible || group===g.id?0:-1} aria-label={g.label} aria-description={summary[g.id]+(count?"，"+count+" 项未保存":"")}
                onKeyDown={event=>{
                  if (event.altKey||event.ctrlKey||event.metaKey) return;
                  const step = indexVisible && tabs.current && tabs.current.clientWidth>650 ? 2 : 1;
                  if (indexVisible && (event.key==="ArrowDown" || event.key==="ArrowUp")) {
                    event.preventDefault();
                    const next = (index + (event.key==="ArrowDown"?step:-step)+groups.length)%groups.length;
                    tabs.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
                    return;
                  }
                  const target=event.key==="Home"?0:event.key==="End"?groups.length-1
                    :event.key==="ArrowLeft"?(index+groups.length-1)%groups.length
                    :event.key==="ArrowRight"?(index+1)%groups.length:null;
                  if (target===null) return;
                  event.preventDefault();
                  if (!indexVisible) chooseGroup(target);
                  tabs.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[target]?.focus({preventScroll:true});
                }}
                onClick={()=>chooseGroup(index)}>
                {indexVisible ? <>
                  <span className="sys-tile-icon"><g.icon size={22}/></span><ArrowUpRight size={17}/>
                  <span className="sys-tile-label">{g.label}<small>{g.hint}</small></span>
                  <span className="sys-tile-value">{summary[g.id]}</span>
                </> : <><g.icon size={18}/><span>{g.label}<small>{summary[g.id]}</small></span></>}
                {count>0&&<b aria-label={count+" 项未保存"}>{count}</b>}
              </button>;
            })}
          </div>
        </nav>
        <div className="sys-main" hidden={indexVisible} id={panelId} role={selecting?"tabpanel":"region"} data-direction={direction}
          aria-labelledby={panelId+"-"+(selecting?group:"heading")}>
          <fieldset disabled={busy} className="sys-panel" key={selected?heading:needle?"search":group}>
            <div className="sys-panel-head"><div className="sys-glyph"><Icon size={19}/></div>
              <div><h2 ref={title} tabIndex={-1} id={panelId+"-heading"}>
                <span>{heading}</span>
                {selecting && <Select disabled={busy} value={group} onValueChange={value=>chooseGroup(groups.findIndex(g=>g.id===value))}>
                  <SelectTrigger aria-label="切换配置分组" className="sys-group-picker"><SelectValue>{current.label}</SelectValue></SelectTrigger>
                  <SelectContent align="start" className="border-line bg-surface text-ink">
                    {groups.map(g=>{
                      const changes=updated.filter(f=>f.group===g.id).length;
                      return <SelectItem key={g.id} value={g.id} textValue={g.label}>
                        {g.label}{changes>0 && <span className="ml-2 text-xs text-muted">{changes} 项未保存</span>}
                      </SelectItem>;
                    })}
                  </SelectContent>
                </Select>}
              </h2><p>{review?"将更新 "+updated.length+" 项设置，保存前会再次核对版本。":replacement?"草稿尚未提交。请对照最新值，选择是否保留修改。":needle?matches.length+" 个匹配项":current.hint}</p></div>
              {group==="host"&&!needle&&editing&&<span className="sys-locked"><LockKeyhole size={13}/>只读</span>}
            </div>
            {selected?<div>{updated.map(f=>{
              const exists=available?.has(fieldId(f));
              const existing=exists?get(selected.settings,f):undefined;
              const conflict=replacement&&(!exists||!same(get(saved.settings,f),existing!));
              return <div key={fieldId(f)} className="sys-review">
                <div className="sys-label">{fieldTitle(f)}<small>{groups.find(g=>g.id===f.group)?.label}</small>
                  {conflict&&<span className="sys-error">{exists?"此项有冲突":"当前版本已停用，无法保留"}</span>}
                </div>
                <div className="sys-compare">
                  <span>{replacement?"最新 · ":"原值 · "}{replacement?(exists?format(f,existing!):"不可用"):format(f,get(saved.settings,f))}</span>
                  <ArrowRight aria-hidden="true" size={16}/>
                  <strong>{replacement?"草稿 · ":"新值 · "}{format(f,review?existing!:value(f))}</strong>
                </div>
              </div>;
            })}</div>:<>
              {group==="models"&&!needle&&<div className="sys-tabs">{agents.map(id=><button type="button" key={id}
                data-changed={updated.some(field=>field.agent===id)} aria-pressed={id===activeAgent} onClick={()=>setAgent(id)}>{agentName(id)}</button>)}</div>}
              {group==="host"&&!needle?<HostInfo meta={saved.maintenance}/>:<>
                {matches.filter(f=>needle||(!f.advanced&&!f.section)).map(renderField)}
                {sections.length>0&&<div className="sys-scenes">
                  <div>{sections.map((name,index)=>{
                    const entries=matches.filter(f=>f.section===name);
                    const count=entries.filter(changed).length;
                    return <details key={name} open={index===0}>
                      <summary><ChevronDown size={16}/>{name}{count>0&&<small>{count} 项未保存</small>}</summary>
                      {entries.map(renderField)}
                    </details>;
                  })}</div>
                  {group==="channels"&&config.interaction&&<MessagePreview saved={config.interaction} edits={edits}/>}
                </div>}
                {!matches.length&&<div className="sys-empty">{needle?"没有匹配的配置，请尝试更短的关键词。":group==="alerts"?"请先在告警监控中配置告警群。":group==="models"?"暂无可用的 Agent。":"当前 Bridge 尚未提供此组设置。"}</div>}
                {!needle&&matches.some(f=>f.advanced)&&<>
                  <button type="button" className="sys-expand" data-changed={!advanced&&matches.some(f=>f.advanced&&changed(f))}
                    aria-expanded={!!advanced} onClick={()=>expand(!advanced)}>
                    <ChevronDown size={16}/>{advanced?"收起高级设置":"高级设置"}<span>{matches.filter(f=>f.advanced).length}</span>
                  </button>
                  {advanced!==null&&<div className="sys-extra" inert={!advanced}>
                    <div>{matches.filter(f=>f.advanced).map(renderField)}</div>
                  </div>}
                </>}
              </>}
            </>}
          </fieldset>
          {!needle&&editing&&group==="channels"&&!saved.settings.telegram&&<p className="sys-footnote">Telegram 尚未接入。请先在消息渠道中完成连接。</p>}
          {!needle&&editing&&group==="runner"&&<p className="sys-footnote">Runner 启动时读取这些设置。保存后请在任务空闲时重启。</p>}
        </div>
      </div>
    </div>
    {dirty&&<div className="sys-dock"><div className="sys-bar" role="region" aria-label="保存配置">
      <span aria-live="polite">{invalid.length?invalid.length+" 项需要修正":updated.length+" 项变更"}</span>
      {invalid.length>0&&<button type="button" className="sys-undo" onClick={()=>{search(fieldId(invalid[0]));resetScroll()}}>查看</button>}
      <div className="sys-buttons">
        <Button type="button" variant="ghost" disabled={busy} onClick={()=>{if(review){preview(null);fail("");}else{if(replacement)setSaved(replacement);discard()}}}>{review?"返回编辑":"放弃修改"}</Button>
        <Button className="sys-primary" type="button" disabled={busy||!!invalid.length} onClick={replacement?rebase:submit}>
          {busy?<LoaderCircle size={16} className="sys-spin"/>:review?<Check size={15}/>:<FileDiff size={15}/>}
          {replacement?"保留草稿":review?"确认保存":"核对变更"}
        </Button>
      </div>
      {error&&<div role="alert" className="sys-error">{error}</div>}
    </div></div>}
    {!dirty&&error&&<div className="sys-message warning" role="alert">{error}</div>}
  </section>;
}
