// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTaskAttemptDetail, AgentTaskDefinition, AgentTaskDraft, AgentTaskOptions } from "@codebridge/core";
import { AgentTaskEditor, AgentTasksPage } from "./agent-tasks-page";
import { TaskAttentionPage } from "./task-attention-page";
import { taskDate } from "./task-ui";
import { AlertIncidents, AlertIncidentsPanel } from "./alert-incidents-panel";
import { api } from "@/lib/api";
vi.mock("@/lib/api", () => ({ api: { agentTasks: vi.fn(), agentTaskOptions: vi.fn(), agentTask: vi.fn(), agentTaskAttempt: vi.fn(), preflightAgentTask: vi.fn(), saveAgentTask: vi.fn(), agentTaskAction: vi.fn(), downloadTaskFile: vi.fn(), pendingTasks: vi.fn(), resolveAgentPermission: vi.fn(), alertIncidents: vi.fn(), managementMembers: vi.fn() } }));
vi.mock("@/components/conversation", () => ({ Markdown: ({ content }: { content: string }) => <div>{content}</div> }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const options: AgentTaskOptions = { agents: [{ id: "codex", name: "Fixture Agent", ready: true }], skills: [], targets: [{ label: "仅本地", target: { channel: "local" } }], defaultCwd: "/fixture", timezone: "Asia/Shanghai" };
const draft: AgentTaskDraft = { name: "Fixture task", prompt: "Read fixture", agentId: "codex", cwd: "/fixture", skills: [], model: null, effort: null, permissionMode: null, schedule: "每天09:00", timezone: "Asia/Shanghai", catchUp: "once", notification: "result", target: { channel: "feishu", chatId: "oc_fixture" }, enabled: false };
const task: AgentTaskDefinition = { ...draft, id: "task_fixture", version: 1, createdAt: "2026-10-15T00:00:00Z", updatedAt: "2026-10-15T00:00:00Z", nextRunAt: null, activeAttemptId: null, lastRunAt: null, pausedReason: "已暂停", parsedSchedule: { kind: "cron", expression: "0 9 * * *", label: "每天09:00" } };
const detail: AgentTaskAttemptDetail & { revision: string } = { revision: "fixture-revision", sessionAvailable: true,
  attempt: { id: "taskrun_fixture", taskId: task.id, definition: draft, sessionId: "sess_fixture", runId: "run_fixture", turnId: "turn_fixture", workItemId: "work_fixture", trigger: "manual", scheduledAt: task.createdAt, startedAt: task.createdAt, finishedAt: task.createdAt, status: "succeeded", reason: null, outcomeUncertain: false, result: "Fixture report", retryOf: null, deliveryState: "unknown" },
  notices: [], files: [{ id: "taskfile_fixture", attemptId: "taskrun_fixture", name: "fixture.md", path: "/fixture/fixture.md", sha256: "fixture-hash", size: 12, createdAt: task.createdAt, deliveryOwner: "task" }], events: [], eventsTruncated: false };
const pending = { total: 3, nextOffset: null, issues: [], checkedAt: task.createdAt, items: [
  { id: "permission", kind: "agent_permission" as const, title: "Fixture permission", summary: "Read fixture", sessionId: "sess_fixture", agentId: "codex", runId: "run_fixture", approvalId: "req_fixture", updatedAt: task.createdAt },
  { id: "approval", kind: "runtime_approval" as const, title: "Fixture step", summary: "Fixture target", sessionId: "sess_step", agentId: "codex", runId: "run_step", approvalId: "apr_fixture", updatedAt: task.createdAt },
  { id: "delivery", kind: "task_delivery" as const, title: "Fixture result", summary: "Resend needed", sessionId: "sess_delivery", agentId: "codex", runId: "run_delivery", taskId: task.id, attemptId: detail.attempt.id, updatedAt: task.createdAt },
] };
const cases = { total: 1, nextOffset: null, items: [{ id: "om_fixture", chatId: "oc_fixture", status: "blocked", summary: "Fixture blocked", content: "Synthetic original evidence", senderAppId: "cli_fixture", firstSeenAt: task.createdAt, lastSeenAt: task.createdAt, repeatCount: 2, sourceMessageIds: ["om_fixture", "om_duplicate"], responsibleOpenIds: ["ou_owner"], approverOpenIds: ["ou_approver"], sessionId: "sess_fixture", dismissal: null }] };
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.clearAllMocks(); host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  vi.mocked(api.agentTasks).mockResolvedValue({ revision: "fixture-revision", tasks: [structuredClone(task)], scheduler: { running: true, lastCheckAt: task.createdAt, lastError: null, maintenance: false } });
  vi.mocked(api.agentTaskOptions).mockResolvedValue(structuredClone(options));
  vi.mocked(api.agentTask).mockResolvedValue({ revision: "fixture-revision", task: structuredClone(task), runs: [structuredClone(detail.attempt)], total: 1, nextOffset: null });
  vi.mocked(api.agentTaskAttempt).mockResolvedValue(structuredClone(detail));
  vi.mocked(api.preflightAgentTask).mockResolvedValue({ valid: true, schedule: task.parsedSchedule, checks: [{ name: "Agent", ok: true, message: "已就绪" }], nextRuns: ["2026-10-16T01:00:00Z", "2026-10-17T01:00:00Z", "2026-10-18T01:00:00Z"] });
  vi.mocked(api.saveAgentTask).mockResolvedValue({ revision: "fixture-revision", task: structuredClone(task), preflight: { valid: true, checks: [], schedule: task.parsedSchedule, nextRuns: [] } });
  vi.mocked(api.agentTaskAction).mockResolvedValue({ revision: "fixture-revision", attempt: structuredClone(detail.attempt) });
  vi.mocked(api.downloadTaskFile).mockResolvedValue(undefined); vi.mocked(api.pendingTasks).mockResolvedValue(structuredClone(pending));
  vi.mocked(api.managementMembers).mockResolvedValue({ members: [{ id: "ou_owner", name: "Fixture responsible" }, { id: "ou_approver", name: "Fixture approver" }] });
  vi.mocked(api.resolveAgentPermission).mockResolvedValue({ resolved: true }); vi.mocked(api.alertIncidents).mockResolvedValue(structuredClone(cases));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
const button = (text: string) => [...host.querySelectorAll("button")].find((el) => el.textContent?.trim() === text)!;
it("shows a bounded followup and stops it without editing, replaying or extending it", async () => {
  const value = structuredClone(task);
  value.enabled = true; value.pausedReason = null;
  value.followup = { origin: { runId: "run_example", sourceMessageId: "om_example", creatorId: "ou_example_a", managerIds: ["ou_example_a"], isGroup: true },
    deadlineAt: "2026-12-01T09:30:00Z", status: "waiting", recipients: [{ kind: "user", id: "ou_example_b", name: "示例成员乙" }], defaultRecipientIds: ["ou_example_b"], lastSummary: "等待外部单号" };
  vi.mocked(api.agentTask).mockResolvedValue({ revision: "fixture-revision", task: value, runs: [], total: 0, nextOffset: null });
  vi.mocked(api.agentTaskAction).mockImplementation(async () => {
    const stopped = structuredClone(value); stopped.followup!.status = "cancelled"; stopped.enabled = false;
    vi.mocked(api.agentTask).mockResolvedValue({ revision: "fixture-revision", task: stopped, runs: [], total: 0, nextOffset: null });
    return { revision: "fixture-revision", task: stopped };
  });
  await act(async () => root.render(<AgentTasksPage initial={{ taskId: task.id }} onNotify={vi.fn()} onOpenSession={vi.fn()} />));
  expect(host.textContent).toContain("截止时间"); expect(host.textContent).toContain("示例成员乙"); expect(host.textContent).toContain("后台跟进中");
  expect(button("运行一次").disabled).toBe(true); expect(button("编辑任务").disabled).toBe(true);
  await act(async () => button("停止跟进").click());
  expect(api.agentTaskAction).toHaveBeenCalledWith(task.id, "pause", "fixture-revision", expect.objectContaining({ version: value.version }), expect.any(String));
  expect(host.textContent).toContain("跟进已停止");
  expect(button("已结束").disabled).toBe(true);
  expect(vi.mocked(api.agentTaskAction).mock.calls.some(c => c[1] === "run" || c[1] === "retry" || c[1] === "resume")).toBe(false);
});
async function click(text: string) { await act(async () => button(text).click()); }
async function fill(label: string, value: string) { await act(async () => {
  const field = host.querySelector(`[aria-label="${label}"]`) as HTMLInputElement | HTMLTextAreaElement;
  Object.getOwnPropertyDescriptor(field.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}); }
async function submit() { await act(async () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))); }
it("previews without saving and clears stale preview when its inputs change", async () => {
  await act(async () => root.render(<AgentTaskEditor onCancel={vi.fn()} onSaved={vi.fn()} options={options} revision="fixture-revision" task={task} />));
  await click("检查并预览"); expect(host.textContent).toContain("接下来3次计划时间"); expect(api.saveAgentTask).not.toHaveBeenCalled();
  await fill("执行时间", "每天10:00"); expect(host.textContent).not.toContain("运行前检查通过");
});
it("keeps separate schedules when switching to conditional monitoring and never submits watch state", async () => {
  await act(async () => root.render(<AgentTaskEditor onCancel={vi.fn()} onSaved={vi.fn()} options={options} revision="fixture-revision" task={task} />));
  await click("条件监控");
  await click("每15分钟");
  await fill("最大检查间隔","120");
  await act(async()=>host.querySelector<HTMLInputElement>('[aria-label="首次仅记录基线"]')!.click());
  await click("检查并预览");
  const watch = { source:"git_head",maxIntervalMinutes:120,skipInitial:true };
  expect(api.preflightAgentTask).toHaveBeenCalledWith({...draft,watch,schedule:"每15分钟"},"fixture-revision",task.id);
  expect(host.textContent).toContain("动态间隔");
  await click("按时执行");
  expect(host.querySelector('[aria-label="运行前检查"]')).toBeNull();
  expect(host.querySelector<HTMLInputElement>('[aria-label="执行时间"]')!.value).toBe(draft.schedule);
  await click("条件监控");
  await submit();
  expect(vi.mocked(api.saveAgentTask).mock.calls[0][0]).toEqual({...draft,watch,schedule:"每15分钟"});
  expect(api.agentTaskAction).not.toHaveBeenCalled();
});
it("shows the observation interval, trigger counts and coverage gaps by source", async () => {
  const value:AgentTaskDefinition = {...task,watch:{source:"feishu_topic",maxIntervalMinutes:60},
    watchState:{lastCheckedAt:task.createdAt,intervalMinutes:30,failures:0},followup};
  vi.mocked(api.agentTask).mockResolvedValue({revision:detail.revision,task:value,runs:[],total:0,nextOffset:null,
    coverage:{planned:4,observed:1,skipped:2,failed:1,gaps:[],probes:{changed:1,unchanged:2,errors:1},
      sources:[{source:"示例来源",observed:1,gaps:[{from:task.createdAt,through:"2026-10-15T01:00:00Z"}]}]}});
  await act(async()=>root.render(<AgentTasksPage initial={{taskId:task.id}} onNotify={vi.fn()} onOpenSession={vi.fn()}/>));
  expect(host.textContent).toContain("当前间隔 30 分钟");
  expect(host.textContent).toContain("触发分析 1 次 · 未触发分析 2 次 · 读取失败 1 次");
  expect(host.textContent).toContain("示例来源");
  expect(host.textContent).toContain("缺口 1 段");
  expect(button("编辑任务").disabled).toBe(true);
});
it("keeps a slow poll alive, lets explicit refresh supersede it and resumes polling afterwards",async()=>{
  vi.useFakeTimers();
  const visible=vi.spyOn(document,"hidden","get").mockReturnValue(false);
  try {
    let first!:(v:typeof pending)=>void,manual!:(v:typeof pending)=>void;
    vi.mocked(api.pendingTasks)
      .mockImplementationOnce(()=>new Promise(resolve=>{first=resolve;}))
      .mockImplementationOnce(()=>new Promise(resolve=>{manual=resolve;}));
    await act(async()=>root.render(<TaskAttentionPage onOpenTask={vi.fn()} onOpenSession={vi.fn()}/>));
    await act(async()=>vi.advanceTimersByTimeAsync(5500));
    expect(api.pendingTasks).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[aria-label="正在读取待处理事项"]')).not.toBeNull();
    await act(async()=>host.querySelector<HTMLButtonElement>('[aria-label="刷新待处理"]')!.click());
    expect(api.pendingTasks).toHaveBeenCalledTimes(2);
    await act(async()=>first(pending));
    await act(async()=>vi.advanceTimersByTimeAsync(5000));
    expect(api.pendingTasks).toHaveBeenCalledTimes(2);
    expect(host.querySelector("button.attention-row")).toBeNull();
    await act(async()=>manual({...pending,items:pending.items.slice(0,1),total:1}));
    expect(host.querySelectorAll("button.attention-row")).toHaveLength(1);
    await act(async()=>vi.advanceTimersByTimeAsync(5000));
    expect(api.pendingTasks).toHaveBeenCalledTimes(3);
    expect(host.querySelectorAll("button.attention-row")).toHaveLength(3);
  } finally {visible.mockRestore();vi.useRealTimers();}
});

it("uses the plan's calendar across DST and marks invalid legacy time zones explicitly",()=>{
  const before=Date.parse("2026-03-08T07:55:00Z");
  expect(taskDate("2026-03-08T10:00:00Z","America/Los_Angeles",before)).toContain("明天 03:00");
  expect(taskDate("2026-03-08T10:00:00Z","",before)).toContain("本机时间");
  expect(taskDate("2026-03-08T10:00:00Z","invalid/location",before)).toContain("UTC · 时区待核对");
  expect(taskDate("2026-03-08T10:00:00Z","invalid/location")).toContain("UTC · 时区待核对");
});
it("links the status and next run to details without touching the switch or scheduling actions", async()=>{
  const scheduled={...task,enabled:true,pausedReason:null,nextRunAt:"2031-01-01T01:00:00Z"};
  vi.mocked(api.agentTasks).mockResolvedValue({revision:detail.revision,tasks:[scheduled],
    scheduler:{running:true,lastCheckAt:null,lastError:null,maintenance:false}});
  vi.mocked(api.agentTask).mockResolvedValue({revision:detail.revision, task:scheduled, runs:[],total:0,nextOffset:null});
  await act(async()=>root.render(<AgentTasksPage onNotify={vi.fn()} onOpenSession={vi.fn()}/>));
  const row=host.querySelector(".cb-plan-row")!;
  expect(row.querySelector(".cb-plan-main time")?.textContent).toContain("09:00");
  expect(row.querySelector(".cb-plan-main [role=switch]")).toBeNull();
  await act(async()=>row.querySelector<HTMLElement>(".resource-state")!.click());
  expect(host.textContent).toContain("尚未运行。下次计划为");
  expect(host.textContent).not.toContain("再启用调度");
  expect(api.agentTaskAction).not.toHaveBeenCalled();
});
it("does not show a next run during maintenance or turn a batch selection into navigation", async()=>{
  const planned={...task,enabled:true,nextRunAt:"2031-01-01T01:00:00Z",pausedReason:null};
  vi.mocked(api.agentTask).mockResolvedValue({revision:detail.revision, task:planned, runs:[],total:0,nextOffset:null});
  vi.mocked(api.agentTasks).mockResolvedValue({revision:detail.revision,tasks:[planned],
    scheduler:{running:true,lastCheckAt:null,lastError:null,maintenance:true}});
  await act(async()=>root.render(<AgentTasksPage onNotify={vi.fn()} onOpenSession={vi.fn()}/>));
  expect(host.querySelector(".cb-plan-row time")).toBeNull();
  expect(host.querySelector<HTMLButtonElement>(".cb-plan-row [role=switch]")?.disabled).toBe(true);
  await click("批量管理");
  expect(host.querySelectorAll(".cb-plan-row :is(button,input)")).toHaveLength(1);
  await act(async()=>host.querySelector<HTMLElement>(".cb-plan-main")!.click());
  expect(host.querySelector(".cb-plan-row input:checked")).not.toBeNull();
  expect(api.agentTask).not.toHaveBeenCalled();
  await click("完成管理");
  await act(async()=>host.querySelector<HTMLButtonElement>(".cb-plan-main")!.click());
  expect(button("运行一次").disabled).toBe(true);
  expect(host.querySelector(".resource-state")?.textContent).toBe("维护中");
  expect(host.textContent).not.toContain("下次计划为");
  expect(api.agentTaskAction).not.toHaveBeenCalled();
});
it("does not advertise future runs as active when scheduling is globally disabled", async () => {
  vi.mocked(api.agentTasks).mockResolvedValue({revision:detail.revision,tasks:[{...task,enabled:true,nextRunAt:"2031-01-01T01:00:00Z"}],
    scheduler:{running:true,enabled:false,active:1,maxConcurrent:2,lastCheckAt:null,lastError:null,maintenance:false}});
  await act(async()=>root.render(<AgentTasksPage onNotify={vi.fn()} onOpenSession={vi.fn()}/>));
  expect(host.querySelector('[aria-label="下次执行时间线"]')).toBeNull();
  expect(host.textContent).toContain("后台调度已关闭");
  expect(host.textContent).toContain("运行中 1 项 · 后台并发上限 2 项");
  expect(host.querySelector(".resource-list .resource-state")?.textContent).toBe("调度已关闭");
  await act(async()=>host.querySelector<HTMLButtonElement>(".resource-list button")!.click());
  expect(button("运行一次").disabled).toBe(true);
  expect(button("编辑任务").disabled).toBe(false);
});
it("preflights configured dependencies and clears the preview after removing a dependency", async () => {
  const configured = { ...task, dependencies: { cli: ["git"], mcp: ["fixture"] } };
  vi.mocked(api.preflightAgentTask).mockResolvedValueOnce({ valid: false, schedule: task.parsedSchedule, checks: [{ name: "MCP · fixture", ok: false, message: "未注册" }], nextRuns: [] });
  await act(async () => root.render(<AgentTaskEditor onCancel={vi.fn()} onSaved={vi.fn()} options={options} revision="fixture-revision" task={configured} />));
  await fill("CLI 命令", "git， node");
  await click("检查并预览");
  expect(api.preflightAgentTask).toHaveBeenCalledWith(expect.objectContaining({ dependencies: { cli: ["git", "node"], mcp: ["fixture"] } }), "fixture-revision", task.id);
  expect(host.textContent).toContain("MCP · fixture：未注册");
  await fill("MCP 服务", "");
  expect(host.textContent).not.toContain("未注册");
  await submit();
  expect(vi.mocked(api.saveAgentTask).mock.calls[0]![0].dependencies).toEqual({ cli: ["git", "node"] });
});
const followup: NonNullable<AgentTaskDefinition["followup"]> = {
  status: "waiting", deadlineAt: "2099-01-01T00:00:00Z", recipients: [], defaultRecipientIds: [],
  origin: { runId: "run_example", sourceMessageId: "om_example", creatorId: "ou_example", managerIds: [], isGroup: true },
  condition: "收到回执", checkpoint: "cursor-2",
};
it("keeps observation counts separate from evidence gaps and binds resumption to the reviewed attempt", async () => {
  const value = { ...task, followup, pendingReviewAttemptId: detail.attempt.id };
  const response = { task: value, revision: "fixture-revision", runs: [detail.attempt], total: 1, nextOffset: null,
    coverage: { planned: 2, skipped: 0, failed: 0, observed: 2, gaps: [{ from: task.createdAt, through: "2026-10-15T00:15:00Z" }] } };
  vi.mocked(api.agentTask).mockResolvedValue(response);
  vi.mocked(api.agentTaskAction).mockResolvedValue({ task: value, revision: response.revision });
  await act(async () => root.render(<AgentTasksPage initial={{ taskId: task.id }} onNotify={vi.fn()} onOpenSession={vi.fn()} />));
  expect(host.textContent).toContain("需要核对结果");
  expect(host.textContent).not.toContain("后台跟进中");
  expect(host.textContent).toContain("有效观察 2 次");
  expect(host.textContent).toContain("有 1 段时间缺少覆盖证据");
  expect(host.textContent).toContain("cursor-2");
  expect(button("恢复跟进").disabled).toBe(true);
  expect(button("停止跟进").disabled).toBe(false);
  const confirm = async () => act(async () => host.querySelector<HTMLInputElement>('[aria-label="已核对上次执行结果"]')!.click());
  await confirm();
  expect(button("恢复跟进").disabled).toBe(false);
  await confirm();
  expect(button("恢复跟进").disabled).toBe(true);
  await confirm();
  vi.mocked(api.agentTask).mockResolvedValue({ ...response, task: { ...value, pendingReviewAttemptId: "taskrun_next", version: 2 } });
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="刷新任务详情"]')!.click());
  expect(button("恢复跟进").disabled).toBe(true);
  await confirm();
  await click("恢复跟进");
  expect(api.agentTaskAction).toHaveBeenCalledOnce();
  expect(api.agentTaskAction).toHaveBeenCalledWith(task.id, "resume", response.revision, { version: 2, acknowledgedAttemptId: "taskrun_next" }, expect.any(String));
});
it("does not acknowledge an uncertain attempt when stopping a reviewed followup", async () => {
  const value = { ...task, followup, pendingReviewAttemptId: detail.attempt.id };
  vi.mocked(api.agentTask).mockResolvedValue({ task: value, revision: detail.revision, runs: [], total: 0, nextOffset: null });
  vi.mocked(api.agentTaskAction).mockResolvedValue({ task: value, revision: detail.revision });
  await act(async () => root.render(<AgentTasksPage initial={{ taskId: task.id }} onNotify={vi.fn()} onOpenSession={vi.fn()} />));
  await act(async () => host.querySelector<HTMLInputElement>('[aria-label="已核对上次执行结果"]')!.click());
  await click("停止跟进");
  expect(vi.mocked(api.agentTaskAction).mock.calls).toEqual([[task.id, "pause", detail.revision, { version: task.version }, expect.any(String)]]);
});
it("allows editing a paused ordinary task without submitting review metadata or enabling it", async () => {
  const value = { ...task, dependencies: { cli: ["git"] }, pendingReviewAttemptId: detail.attempt.id, futureField: "metadata" };
  await act(async () => root.render(<AgentTaskEditor onCancel={vi.fn()} onSaved={vi.fn()} options={options} revision={detail.revision} task={value} />));
  expect(host.querySelector<HTMLInputElement>('[aria-label="启用未来调度"]')!.disabled).toBe(true);
  await fill("CLI 命令", "");
  await submit();
  expect(JSON.parse(JSON.stringify(vi.mocked(api.saveAgentTask).mock.calls[0]![0]))).toEqual(draft);
});
it.each([
  { status: "waiting", pendingReviewAttemptId: null },
  { status: "waiting", pendingReviewAttemptId: undefined },
  { status: "waiting", pendingReviewAttemptId: detail.attempt.id, deadlineAt: "2000-01-01T00:00:00Z" },
  { status: "completed", pendingReviewAttemptId: detail.attempt.id },
  { status: "cancelled", pendingReviewAttemptId: detail.attempt.id },
  { status: "expired", pendingReviewAttemptId: detail.attempt.id },
  { status: "blocked", pendingReviewAttemptId: detail.attempt.id },
] as const)("does not offer unsafe followup resumption for %j", async ({ pendingReviewAttemptId, ...state }) => {
  const value = { ...task, followup: { ...followup, ...state }, pendingReviewAttemptId };
  vi.mocked(api.agentTask).mockResolvedValue({ task: value, revision: "fixture-revision", runs: [], total: 0, nextOffset: null });
  await act(async () => root.render(<AgentTasksPage initial={{ taskId: task.id }} onNotify={vi.fn()} onOpenSession={vi.fn()} />));
  expect(button("恢复跟进")).toBeUndefined();
  expect(button("运行一次").disabled).toBe(true);
  if (pendingReviewAttemptId !== undefined) expect(host.querySelector(".resource-state")?.textContent).toBe("需要核对结果");
  if (state.status === "waiting") await click("停止跟进");
  else await click("已结束");
  if (state.status === "waiting") expect(api.agentTaskAction).toHaveBeenCalledWith(task.id, "pause", "fixture-revision", { version: task.version }, expect.any(String));
  else expect(api.agentTaskAction).not.toHaveBeenCalled();
});
it("shows tool events as text and never retries a followup or resends without an observation notice", async () => {
  const value = structuredClone(detail);
  value.attempt.definition.followup = followup;
  value.attempt.status = "interrupted";
  value.events = [
    { sequence: 3, type: "AGENT_EVENT", at: task.createdAt, summary: "<b>fixture-tool</b>" },
    { sequence: 4, type: "tool_start", at: task.createdAt, summary: "fixture-tool" },
    { sequence: 5, type: "tool_end", at: task.createdAt, summary: "fixture-tool" },
  ];
  value.eventsTruncated = true;
  vi.mocked(api.agentTaskAttempt).mockResolvedValue(value);
  vi.mocked(api.agentTask).mockResolvedValue({ task: { ...task, followup, pendingReviewAttemptId: value.attempt.id }, revision: value.revision, runs: [value.attempt], total: 1, nextOffset: null });
  await act(async () => root.render(<AgentTasksPage initial={{ taskId: task.id, attemptId: value.attempt.id }} onNotify={vi.fn()} onOpenSession={vi.fn()} />));
  const trace = host.querySelector('[aria-label="运行事件与工具调用"]')!;
  expect(trace.textContent).toContain("<b>fixture-tool</b>");
  expect(trace.textContent).toContain("最近 100 条");
  expect(trace.textContent).toContain("开始调用工具");
  expect(trace.textContent).toContain("工具调用结束");
  expect(button("重新执行这次").disabled).toBe(true);
  expect(button("仅补发已有结果").disabled).toBe(true);
  expect(host.querySelector('[aria-label="已核对中断执行结果"]')).toBeNull();
});
it("separates the scheduled time from the actual start and does not claim a skipped run started", async () => {
  const scheduled = { ...detail.attempt, trigger: "scheduled" as const, startedAt: "2026-10-15T00:10:00Z" };
  const skipped = { ...scheduled, id: "taskrun_skipped", status: "skipped" as const };
  vi.mocked(api.agentTask).mockResolvedValue({ task, revision: detail.revision, runs: [scheduled, skipped], total: 2, nextOffset: null });
  await act(async () => root.render(<AgentTasksPage initial={{ taskId: task.id }} onNotify={vi.fn()} onOpenSession={vi.fn()} />));
  const success = host.querySelector('[data-outcome="succeeded"]')!;
  expect(success.textContent).toContain("08:00:00");
  expect(success.textContent).toContain("08:10:00");
  expect(host.querySelector('[data-outcome="skipped"]')?.textContent).not.toContain("08:10:00");
});
it("preserves draft, original versions and the same retry key after an ambiguous save error", async () => {
  const saved = vi.fn(); vi.mocked(api.saveAgentTask).mockRejectedValueOnce(new Error("配置已更新"));
  await act(async () => root.render(<AgentTaskEditor onCancel={vi.fn()} onSaved={saved} options={options} revision="fixture-revision" task={task} />));
  await fill("执行指令", "Preserved draft");
  await act(async () => root.render(<AgentTaskEditor onCancel={vi.fn()} onSaved={saved} options={options} revision="polled-version" task={{ ...task, version: 2 }} />));
  await submit(); expect((host.querySelector('[aria-label="执行指令"]') as HTMLTextAreaElement).value).toBe("Preserved draft"); expect(host.textContent).toContain("配置已更新");
  const first = vi.mocked(api.saveAgentTask).mock.calls[0]!; expect(first[1]).toBe("fixture-revision"); expect(first[3]?.version).toBe(1);
  await submit(); expect(vi.mocked(api.saveAgentTask).mock.calls[1]![2]).toBe(first[2]); expect(saved).toHaveBeenCalledOnce();
});
it("resends the stored result without rerunning, downloads the file and opens its exact session", async () => {
  const open = vi.fn().mockResolvedValue(undefined);
  await act(async () => root.render(<AgentTasksPage initial={{ taskId: task.id, attemptId: detail.attempt.id }} onNotify={vi.fn()} onOpenSession={open} />));
  expect(host.textContent).toContain("Fixture report"); await click("仅补发已有结果");
  expect(api.agentTaskAction).toHaveBeenCalledWith(task.id, "resend", "fixture-revision", expect.any(Object), expect.any(String), detail.attempt.id);
  expect(vi.mocked(api.agentTaskAction).mock.calls.filter((call) => call[1] === "run" || call[1] === "retry")).toEqual([]);
  await click("下载"); expect(api.downloadTaskFile).toHaveBeenCalledWith("taskfile_fixture", "fixture.md");
  await click("进入会话处理"); expect(open).toHaveBeenCalledWith("sess_fixture");
});
it("lets the operator clear a failed delivery without replaying an expired follow-up", async () => {
  const value = structuredClone(detail);
  value.attempt.deliveryState = "failed";
  value.noticeExpired = true;
  vi.mocked(api.agentTaskAttempt).mockResolvedValue(value);
  await act(async () => root.render(<AgentTasksPage initial={{ taskId:task.id,attemptId:detail.attempt.id }} onNotify={vi.fn()} onOpenSession={vi.fn()} />));
  expect(button("仅补发已有结果").disabled).toBe(true);
  await click("确认无需补发");
  expect(api.agentTaskAction).toHaveBeenCalledTimes(1);
  expect(api.agentTaskAction).toHaveBeenCalledWith(task.id,"acknowledge",detail.revision,expect.any(Object),expect.any(String),detail.attempt.id);
});
it("does not suggest replaying a completed follow-up awaiting review", async () => {
  const value=structuredClone(detail);
  value.attempt.status="succeeded";
  value.attempt.definition.followup=followup;
  value.attempt.outcomeUncertain=true;
  vi.mocked(api.agentTaskAttempt).mockResolvedValue(value);
  vi.mocked(api.agentTask).mockResolvedValue({ task:{...task,followup,pendingReviewAttemptId:value.attempt.id},
    revision:value.revision,runs:[value.attempt],total:1,nextOffset:null });
  await act(async()=>root.render(<AgentTasksPage initial={{taskId:task.id,attemptId:value.attempt.id}}
    onNotify={vi.fn()} onOpenSession={vi.fn()}/>));
  expect(button("重新执行这次").disabled).toBe(true);
  expect(host.textContent).toContain("跟进不能重跑");
  expect(host.textContent).not.toContain("请确认再次执行");
});
it("shows a completed but unverified run without mislabelling it interrupted", async () => {
  const value = structuredClone(detail);
  value.attempt.status = "succeeded";
  value.attempt.outcomeUncertain = true;
  const held = { ...task, enabled:false, nextRunAt:null, pendingReviewAttemptId:value.attempt.id,
    pausedReason:"执行结果不明，上次运行已中断" };
  vi.mocked(api.agentTask).mockResolvedValue({task:held,revision:value.revision,runs:[value.attempt],total:1,nextOffset:null});
  vi.mocked(api.agentTaskAttempt).mockResolvedValue(value);
  await act(async()=>root.render(<AgentTasksPage initial={{taskId:task.id}} onNotify={vi.fn()} onOpenSession={vi.fn()}/>));
  expect(host.textContent).toContain("运行已完成，实际效果仍需核对");
  expect(host.textContent).not.toContain("已中断");
  expect(button("运行一次").disabled).toBe(true);
  expect(button("恢复未来调度").disabled).toBe(true);
  await click("查看待核对的运行");
  expect(host.querySelector('[aria-label="已核对中断执行结果"]')).toBeNull();
  expect(host.querySelector('[aria-label="已核对实际执行结果"]')).not.toBeNull();
  expect(button("重新执行这次").disabled).toBe(true);
  expect(api.agentTaskAction).not.toHaveBeenCalled();
});
it("requires acknowledgement before retrying an interrupted run and hides an unavailable session link", async () => {
  const value = structuredClone(detail); value.attempt.status = "interrupted"; value.sessionAvailable = false; vi.mocked(api.agentTaskAttempt).mockResolvedValue(value);
  await act(async () => root.render(<AgentTasksPage initial={{ taskId: task.id, attemptId: detail.attempt.id }} onNotify={vi.fn()} onOpenSession={vi.fn()} />));
  expect(button("重新执行这次").disabled).toBe(true); expect(button("进入会话处理")).toBeUndefined();
  await act(async () => (host.querySelector('[aria-label="已核对中断执行结果"]') as HTMLInputElement).click()); await click("重新执行这次");
  expect(api.agentTaskAction).toHaveBeenCalledWith(task.id, "retry", "fixture-revision", expect.objectContaining({ acknowledgedAttemptId: detail.attempt.id }), expect.any(String), detail.attempt.id);
});
describe("pending item details", () => {
  const open = vi.fn().mockResolvedValue(undefined), openTask = vi.fn();
  const props = { onOpenSession: open, onOpenTask: openTask };
  const row = (index: number) => host.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="dialog"]')[index]!;
  const cancel = async () => act(async () => { host.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true })); });
  const dialog = HTMLDialogElement.prototype;
  const methods = Object.getOwnPropertyDescriptors(dialog);
  beforeEach(() => {
    // jsdom has the dialog element but no modal methods.
    Object.defineProperties(dialog, {
      showModal: { configurable: true, value() { this.open = true; } },
      close: { configurable: true, value() { this.open = false; } },
    });
  });
  afterEach(() => {
    for (const key of ["showModal", "close"] as const) {
      if (methods[key]) Object.defineProperty(dialog, key, methods[key]);
      else Reflect.deleteProperty(dialog, key);
    }
  });
  it("opens the requested third item after reordering, restores focus and passes the exact original destination", async () => {
    vi.mocked(api.pendingTasks).mockResolvedValue({ ...pending, items: [...pending.items].reverse() });
    await act(async () => root.render(<TaskAttentionPage {...props} initialItem={pending.items[2]} />));
    expect(host.querySelector("dialog[open]")?.textContent).toContain("Fixture result");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("关闭待办详情");
    expect(api.resolveAgentPermission).not.toHaveBeenCalled();
    await click("查看结果与恢复");
    expect(openTask).toHaveBeenCalledWith(task.id, detail.attempt.id, pending.items[2]);
    await cancel();
    expect(document.activeElement).toBe(row(0));
    await act(async () => row(1).click());
    expect(button("允许本次操作")).toBeUndefined();
    await click("进入会话审批");
    expect(open).toHaveBeenCalledWith("sess_step", pending.items[1]);
  });
  it("uses exact permission identity, prevents duplicate submission and keeps stale errors visible", async () => {
    await act(async () => root.render(<TaskAttentionPage {...props} />));
    expect(button("允许本次操作")).toBeUndefined();
    await act(async () => row(0).click());
    vi.mocked(api.resolveAgentPermission).mockRejectedValueOnce(new Error("请求已过期"));
    await act(async () => { button("允许本次操作").click(); button("允许本次操作").click(); });
    expect(api.resolveAgentPermission).toHaveBeenCalledWith("run_fixture", "req_fixture", true);
    expect(api.resolveAgentPermission).toHaveBeenCalledTimes(1);
    expect(host.querySelector('dialog [role="alert"]')?.textContent).toContain("请求已过期");
    await cancel();
    await act(async () => row(0).click());
    await click("拒绝");
    expect(api.resolveAgentPermission).toHaveBeenLastCalledWith("run_fixture", "req_fixture", false);
    expect(host.querySelector("dialog")?.textContent).toContain("已拒绝");
    expect(document.activeElement).toBe(button("完成"));
    expect(button("允许本次操作")).toBeUndefined();
  });
  it("never grants a missing, expired or rebound permission, including changes just before submission", async () => {
    let finish!: (value: typeof pending) => void;
    vi.mocked(api.pendingTasks).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await act(async () => root.render(<TaskAttentionPage {...props} initialItem={pending.items[0]} />));
    expect(host.querySelector("dialog")?.textContent).toContain("正在核对");
    expect(button("允许本次操作")).toBeUndefined();
    await act(async () => finish({ ...pending, items: pending.items.slice(1) }));
    expect(button("允许本次操作")).toBeUndefined();
    await click("重新核对");
    vi.mocked(api.pendingTasks).mockResolvedValue({ ...pending, items: [{ ...pending.items[0]!, approvalId: "replacement" }] });
    await click("允许本次操作");
    expect(host.querySelector('dialog [role="alert"]')).not.toBeNull();
    expect(button("允许本次操作")).toBeUndefined();
    const expired = { ...pending.items[0]!, expiresAt: "2000-01-01T00:00:00Z" };
    vi.mocked(api.pendingTasks).mockResolvedValue({ ...pending, items: [expired] });
    await act(async () => root.render(<TaskAttentionPage key="expired" {...props} initialItem={expired} />));
    expect(host.querySelector('dialog [role="alert"]')?.textContent).toContain("请求已过期");
    expect(button("允许本次操作")).toBeUndefined();
    expect(api.resolveAgentPermission).not.toHaveBeenCalled();
  });
  it("keeps verified permissions actionable during a channel warning but rechecks Runner availability on click", async () => {
    const page = { ...pending, issues: ["飞书群有 1 条疑似漏收的消息"], permissionsAvailable: true };
    vi.mocked(api.pendingTasks).mockResolvedValue(page);
    await act(async () => root.render(<TaskAttentionPage {...props} initialItem={pending.items[0]} />));
    expect(button("进入会话处理")).toBeDefined();
    expect(button("允许本次操作").disabled).toBe(false);
    vi.mocked(api.pendingTasks).mockResolvedValueOnce({ ...page, permissionsAvailable: false });
    await click("允许本次操作");
    expect(api.resolveAgentPermission).not.toHaveBeenCalled();
    await click("重新核对");
    await click("拒绝");
    expect(api.resolveAgentPermission).toHaveBeenCalledWith("run_fixture","req_fixture",false);
  });
  it("fails closed on partial permission data and surfaces an original session open failure in the dialog", async () => {
    vi.mocked(api.pendingTasks).mockResolvedValue({ ...pending, issues: ["暂时无法读取权限请求"] });
    await act(async () => root.render(<TaskAttentionPage {...props} initialItem={pending.items[0]} />));
    expect(host.querySelector('dialog [role="alert"]')?.textContent).toContain("暂时无法读取权限请求");
    expect(button("允许本次操作")).toBeUndefined();
    await cancel();
    open.mockRejectedValueOnce(new Error("无法打开原会话"));
    await act(async () => row(1).click());
    await click("进入会话审批");
    expect(host.querySelector('dialog [role="alert"]')?.textContent).toContain("无法打开原会话");
    expect(api.resolveAgentPermission).not.toHaveBeenCalled();
  });
  it("restores filtered pagination and scroll on return without reopening a resolved request", async () => {
    const position = { kind: "runtime_approval" as const, offset: 30, scrollTop: 147 }, leave = vi.fn();
    vi.mocked(api.pendingTasks).mockResolvedValue({ ...pending, items: [pending.items[1]!], total: 31 });
    await act(async () => root.render(<TaskAttentionPage {...props} initialItem={pending.items[1]} initialPosition={position} onLeave={leave} />));
    expect(api.pendingTasks).toHaveBeenCalledWith("runtime_approval", 30);
    expect(host.querySelector("dialog")).toBeNull();
    await act(async () => row(0).click());
    await click("进入会话审批");
    expect(leave).toHaveBeenCalledWith(position);
    vi.mocked(api.pendingTasks).mockResolvedValue({ ...pending, items: [], total: 30 });
    await act(async () => root.render(<TaskAttentionPage key="back" {...props} initialItem={pending.items[1]} initialPosition={position} />));
    expect(host.querySelector("dialog")).toBeNull();
    expect(button("上一页").disabled).toBe(false);
  });
});
function FixtureForm() { const [text, setText] = useState("Original draft"); return <input aria-label="原配置草稿" onChange={(event) => setText(event.target.value)} value={text} />; }
it("opens read-only cases lazily, preserves the settings draft and enters the linked investigation", async () => {
  const open = vi.fn().mockResolvedValue(undefined);
  await act(async () => root.render(<AlertIncidentsPanel chatId="oc_fixture" onOpenSession={open}><FixtureForm /></AlertIncidentsPanel>));
  expect(api.alertIncidents).not.toHaveBeenCalled(); await fill("原配置草稿", "Unsaved settings"); await click("查看告警案件");
  expect(api.alertIncidents).toHaveBeenCalledWith("oc_fixture", "", 0); await act(async () => [...host.querySelectorAll("button")].find((node) => node.textContent?.includes("Fixture blocked"))!.click()); expect(host.textContent).toContain("Synthetic original evidence"); expect(host.textContent).toContain("共2条消息");
  await click("进入排查会话"); expect(open).toHaveBeenCalledWith("sess_fixture"); await click("任务设置");
  expect((host.querySelector('[aria-label="原配置草稿"]') as HTMLInputElement).value).toBe("Unsaved settings");
});
it("ignores a delayed case response from a previously selected group", async () => {
  let resolveOld!: (value: typeof cases) => void;
  vi.mocked(api.alertIncidents).mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; })).mockResolvedValueOnce({ ...cases, items: [{ ...cases.items[0]!, chatId: "oc_new", summary: "New group evidence" }] });
  await act(async () => root.render(<AlertIncidents chatId="oc_old" />)); await act(async () => root.render(<AlertIncidents chatId="oc_new" />)); await act(async () => resolveOld(cases));
  expect(host.textContent).toContain("New group evidence"); expect(host.textContent).not.toContain("Fixture blocked");
});

it("orders the next scheduled runs by timestamp and opens the existing task from the timeline", async () => {
  vi.mocked(api.agentTasks).mockResolvedValueOnce({
    revision: "fixture-revision",
    scheduler: { running: true, lastCheckAt: null, lastError: null, maintenance: false },
    tasks: [
      { ...task, id: "later", name: "Later", enabled: true, nextRunAt: "2031-01-02T01:00:00Z" },
      { ...task, id: "paused", name: "Paused", enabled: false, nextRunAt: "2031-01-01T00:00:00Z" },
      { ...task, enabled: true, nextRunAt: "2031-01-01T01:00:00Z" },
    ],
  });
  await act(async () => root.render(<AgentTasksPage onNotify={vi.fn()} onOpenSession={vi.fn()} />));
  const timeline = host.querySelector('[aria-label="下次执行时间线"]')!;
  expect([...timeline.querySelectorAll("strong")].map(item => item.textContent)).toEqual([task.name, "Later"]);
  await act(async () => timeline.querySelector("button")!.click());
  expect(api.agentTask).toHaveBeenCalledWith(task.id, 0);
  expect(api.agentTaskAction).not.toHaveBeenCalled();
});
