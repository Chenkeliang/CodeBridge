import { followupAlertStatus } from "./task-followup.js";
import { taskCoverage } from "./task-coverage.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigStore, defaultConfig, type FollowupObservation, type AgentTaskDefinition } from "@codebridge/core";
import { SessionCatalogStore } from "@codebridge/session-catalog";
import { SessionCoordinator } from "@codebridge/session-coordinator";
import { SqliteEventStore } from "@codebridge/work-items";
import { AgentTaskStore } from "./agent-task-store.js";
import { AgentTaskService } from "./agent-tasks.js";
import { createManagementApp } from "./management-api.js";
import { LocalTaskManager } from "./managed-local-tasks.js";
import { ManagedRunbooks } from "./managed-runbooks.js";

const cleanup: Array<() => void> = [];
afterEach(() => { cleanup.splice(0).forEach((f) => f()); });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cb-followup-"));
  const tasks = new AgentTaskStore(path.join(root, "tasks.sqlite")), items = new SqliteEventStore(":memory:"), catalog = new SessionCatalogStore(":memory:");
  let now = new Date("2026-10-28T00:00:00Z");
  const config = defaultConfig(); config.access = { ...config.access, allowedChats: ["oc_example"] };
  const coordinator = new SessionCoordinator(items, { maxQueuedTurns: 10, now: () => now });
  let service: AgentTaskService;
  let observation: FollowupObservation = { status: "waiting", summary: "还在等待" };
  let result = "模型完整结果\n" + "证据内容。".repeat(500);
  const sendFollowup = vi.fn(async (_target: unknown, _text: string, context: { isCurrent: () => boolean }): Promise<{ messageId: string } | false> => context.isCurrent() ? { messageId: "om_example_notice" } : false), control: { hold?: Promise<void>; closed?: boolean; maintenance?: boolean; onComplete?: () => void } = {};
  const executor = { isExecuting: () => false, cancelRun: vi.fn((id: string) => {
    const run = items.getRun(id)!; return coordinator.finishRun({ sessionId: run.sessionId!, runId: id, status: "cancelled" }).run;
  }), execute: vi.fn(async (id: string) => {
    const run = items.getRun(id)!; items.updateRunStatus(id, "running");
    if (control.hold) await control.hold;
    if (items.getRun(id)!.status === "cancelled") return items.getRun(id)!;
    await service.observeFollowup(id, observation);
    items.appendEvent({ workItemId: run.workItemId, runId: id, type: "AGENT_EVENT", actor: "agent", payload: { event: { type: "text_delta", phase: "final_answer", text: result } } });
    control.onComplete?.();
    return coordinator.finishRun({ sessionId: run.sessionId!, runId: id, status: "succeeded" }).run;
  }) };
  const options = { store: tasks, workItems: items, catalog, coordinator, executor, config: () => config,
    agents: () => [{ agentId: "codex", displayName: "Example Agent", adapter: "acp" as const, status: "healthy" as const, models: [], capabilities: ["session" as const], sessionFeatures: ["resume" as const] }],
    runner: { authorizeDirectory: async (cwd: string) => ({ ok: true, path: cwd }), listTaskSkills: async () => ({ skills: [], targets: [], summary: { total: 0, sources: 0, linked: 0, issues: 0 }, scanned_at: now.toISOString() }) },
    connected: () => true, send: vi.fn(async () => {}), sendFollowup,
    followupRecipients: vi.fn(async () => [{ id: "ou_example_a", kind: "user" as const, name: "示例成员甲" }, { id: "ou_example_b", kind: "user" as const, name: "示例成员乙" }]), dataDir: root, now: () => now };
  Object.assign(options, { followupIsClosed: () => control.closed ?? false, isMaintenance: () => control.maintenance ?? false });
  service = new AgentTaskService(options);
  fs.writeFileSync(path.join(root, "config.yaml"), JSON.stringify(config));
  const configStore = new ConfigStore({ dataDir: root });
  const app = createManagementApp({ store: configStore, dataDir: root, token: "fixture-followup-api", tasks: service,
    local: new LocalTaskManager({ dataDir: root, home: root, platform: "darwin", run: () => "" }), runbooks: new ManagedRunbooks(root) });
  const requestApi = (route: string, runId: string, method = "GET", body?: unknown, revision?: string) => app.request("http://localhost/v1/management" + route, { method,
    headers: { authorization: "Bearer fixture-followup-api", "x-codebridge-run-id": runId, "content-type": "application/json", ...(revision ? { "if-match": revision } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}) });
  function source(user = "ou_example_a", sharedSession?: string) {
    const session = sharedSession ? catalog.getSession(sharedSession)! : catalog.createSession({ agentId: "codex", cwd: root });
    const submitted = coordinator.submitTurn({ sessionId: session.id, idempotencyKey: "source:" + user,
      message: { text: "请持续查询并通知", attachmentIds: [], model: null, effort: null, permissionMode: null, executionKind: "agent", plan: null, actorRef: { channel: "feishu", id: user }, replyContext: { senderId: user, threadId: "omt_example" } },
      workItem: { title: "Example request", mode: "auto", agentId: "codex", conversationId: "oc_example|om_example", workspaceScope: [root], riskLevel: "read_only" },
      delivery: { channel: "feishu", conversationId: "oc_example|om_example", replyToMessageId: "om_source_" + user, showThinking: false } });
    items.updateRunStatus(submitted.run!.id, "running");
    return submitted;
  }
  const original = source();
  const request = { name: "示例跟进", prompt: "只查询是否有结果，不重复初始操作", intervalMinutes: 1, timeoutMinutes: 3, allowedNotifyNames: ["示例成员乙"] };
  const settle = async () => { await vi.waitFor(() => expect(tasks.unsettled().filter(a => a.runId && !["succeeded", "failed", "skipped", "cancelled", "interrupted"].includes(a.status))).toHaveLength(0)); await service.tick(); };
  cleanup.push(() => { tasks.close(); items.close(); catalog.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { config, tasks, items, catalog, coordinator, service, options, executor, sendFollowup, original, request, source, settle, requestApi, control,
    advance: (minutes: number) => { now = new Date(now.getTime() + minutes * 60000); }, observe: (v: FollowupObservation) => { observation = v; }, result: (v: string) => { result = v; } };
}

describe("bounded followup runtime", () => {
  it("tracks evidence by source, requiring actual overlaps for shared coverage", async () => {
    const f = fixture();
    const task = await f.service.createFollowup(f.original.run!.id, { ...f.request, sources: ["ledger", "history"] });
    f.advance(1);
    const middle = f.options.now().toISOString();
    f.observe({ status: "waiting", summary: "仅台账", evidence: [{ source: "ledger", coveredFrom: task.createdAt, coveredThrough: middle }] });
    await f.service.tick(); await f.settle();
    expect(taskCoverage(task, f.tasks, f.options.now())).toMatchObject({
      gaps: [{ from: task.createdAt, through: middle }],
      sources: [{ source: "ledger", observed: 1, gaps: [] }, { source: "history", observed: 0, gaps: [{ from: task.createdAt, through: middle }] }],
    });
    f.advance(1);
    const last = f.options.now().toISOString(), from = "2026-10-28T00:00:30.000Z";
    f.observe({ status: "waiting", summary: "核对历史", evidence: [
      { source: "history", coveredFrom: from, coveredThrough: last },
      { source: "history", coveredFrom: middle, coveredThrough: last },
    ] });
    await f.service.tick(); await f.settle();
    expect(taskCoverage(task, f.tasks, f.options.now())).toMatchObject({
      coveredThrough: middle, gaps: [{ from: task.createdAt, through: from }, { from: middle, through: last }],
      sources: [{ observed: 1, coveredThrough: middle }, { observed: 1, coveredThrough: last }],
    });
    f.advance(1); await f.service.tick();
    expect(f.sendFollowup.mock.calls[0]?.[1]).toContain("history 核验 1 次");
  });
  it("monitors only the original topic, quietly skips unchanged data and never stores message content", async () => {
    const f = fixture();
    const readFollowupTopic = vi.fn().mockResolvedValue([{ content: "private sample" }]);
    const onFollowupObservation = vi.fn().mockRejectedValue(new Error("card unavailable"));
    f.config.automation = { progressCard: true };
    Object.assign(f.options, { readFollowupTopic, onFollowupObservation });
    await expect(f.service.createFollowup(f.original.run!.id, { ...f.request, watch: { source: "git_head" } })).rejects.toThrow();
    const task = await f.service.createFollowup(f.original.run!.id, { ...f.request, timeoutMinutes: 6, condition: "等待最终确认",
      watch: { source: "feishu_topic", maxIntervalMinutes: 2 } });
    f.advance(1); await f.service.tick(); await f.settle();
    expect(readFollowupTopic).toHaveBeenCalledWith({ runId: f.original.run!.id, chatId: "oc_example", topicId: "om_example",
      sourceMessageId: "om_source_ou_example_a", creatorId: "ou_example_a" }, expect.any(Function));
    expect(f.executor.execute).toHaveBeenCalledTimes(1);
    f.advance(1); await f.service.tick();
    expect(f.tasks.get(task.id)?.nextRunAt).toBe("2026-10-28T00:04:00.000Z");
    expect(f.executor.execute).toHaveBeenCalledTimes(1);
    expect(onFollowupObservation).toHaveBeenCalledTimes(2);
    expect(f.sendFollowup).not.toHaveBeenCalled();
    expect(JSON.stringify(f.tasks.attempts(task.id))).not.toContain("private sample");
    readFollowupTopic.mockResolvedValue([{ content: "updated" }]);
    f.advance(2); await f.service.tick(); await f.settle();
    expect(f.executor.execute).toHaveBeenCalledTimes(2);
    expect(f.tasks.get(task.id)?.nextRunAt).toBe("2026-10-28T00:05:00.000Z");
    f.advance(2); await new AgentTaskService(f.options).tick();
    expect(readFollowupTopic).toHaveBeenCalledTimes(3);
    expect(f.sendFollowup).toHaveBeenCalledTimes(1);
    expect(f.sendFollowup.mock.calls[0]?.[1]).toContain("监控触发 2 次，未触发 1 次");
  });
  it("does not admit a read-only analysis when the source closes during the sample", async () => {
    const f = fixture();
    Object.assign(f.options, { readFollowupTopic: async () => { f.control.closed = true; return []; } });
    const task = await f.service.createFollowup(f.original.run!.id, { ...f.request, watch: { source: "feishu_topic" } });
    f.advance(1); await f.service.tick(); await f.service.tick();
    expect(f.tasks.get(task.id)?.followup?.status).toBe("cancelled");
    expect(f.executor.execute).not.toHaveBeenCalled(); expect(f.sendFollowup).not.toHaveBeenCalled();
  });
  it("recovers the expiry summary once after maintenance without accepting any late evidence", async () => {
    const f = fixture(), task = await f.service.createFollowup(f.original.run!.id, { ...f.request, condition: "已核验结果" });
    f.advance(1);
    const attempt = f.tasks.claim(task.id, { key: "late", trigger: "scheduled", scheduledAt: task.nextRunAt!, now: f.options.now() })!;
    f.advance(3);
    f.tasks.updateAttempt(attempt.id, { status: "succeeded", finishedAt: f.options.now().toISOString(), result: "迟到的答复",
      observation: { status: "completed", summary: "迟到的内部记录", coveredFrom: task.createdAt, coveredThrough: task.nextRunAt! } });
    f.control.maintenance = true;
    await f.service.tick();
    expect(f.tasks.get(task.id)?.followup?.status).toBe("expired");
    expect(f.sendFollowup).not.toHaveBeenCalled();
    f.control.maintenance = false;
    const restored = new AgentTaskService(f.options);
    await restored.tick(); await restored.tick();
    expect(f.sendFollowup).toHaveBeenCalledTimes(1);
    expect(f.sendFollowup.mock.calls[0]?.[1]).toContain("跟进超时");
    expect(f.sendFollowup.mock.calls[0]?.[1]).toContain("有效观察 0 次");
    expect(f.sendFollowup.mock.calls[0]?.[1]).not.toContain("迟到");
    expect(f.executor.execute).not.toHaveBeenCalled();
  });
  it("applies a successful observation before expiry after a crash between completion and notification", async () => {
    const f = fixture(), task = await f.service.createFollowup(f.original.run!.id, f.request);
    f.advance(1);
    const now = f.options.now();
    const attempt = f.tasks.claim(task.id, { key: "recovered", trigger: "scheduled", scheduledAt: task.nextRunAt!, now })!;
    f.tasks.updateAttempt(attempt.id, { status: "succeeded", finishedAt: now.toISOString(), result: "已完成的答复",
      observation: { status: "completed", summary: "已完成" } });
    f.advance(5);
    await new AgentTaskService(f.options).tick();
    expect(f.tasks.get(task.id)?.followup?.status).toBe("completed");
    expect(f.sendFollowup).toHaveBeenCalledWith(task.target, "已完成的答复", expect.anything());
    expect(f.executor.execute).not.toHaveBeenCalled();
  });
  it("keeps polling successful tool runs and carries evidence into the next anchored interval", async () => {
    const f = fixture(), task = await f.service.createFollowup(f.original.run!.id, f.request);
    const evidence = { checkpoint: "cursor-1", coveredFrom: task.createdAt, coveredThrough: task.nextRunAt! };
    f.observe({ status: "waiting", summary: "未完成", ...evidence });
    f.control.onComplete = () => f.items.updateRunControl(f.tasks.latestAttempt(task.id)!.runId!, { replaySafety: "outcome_unknown" });
    f.advance(1.25); await f.service.tick(); await f.settle();
    expect(f.tasks.get(task.id)).toMatchObject({ enabled: true, nextRunAt: "2026-10-28T00:02:00.000Z", followup: evidence });
    expect(f.tasks.latestAttempt(task.id)).toMatchObject({ status: "succeeded", outcomeUncertain: false });
    f.advance(0.75); await f.service.tick(); await f.settle();
    expect(f.tasks.latestAttempt(task.id)?.definition.followup).toMatchObject(evidence);
  });
  it("requires the interrupted attempt to resume without extending the original deadline", async () => {
    const f = fixture(), task = await f.service.createFollowup(f.original.run!.id, f.request);
    const states: boolean[] = [];
    Object.assign(f.options, { onFollowupState: async (current: AgentTaskDefinition) => { states.push(current.enabled); } });
    f.executor.execute.mockImplementationOnce(async id => f.coordinator.finishRun({ sessionId: f.items.getRun(id)!.sessionId!, runId: id, status: "interrupted" }).run);
    f.advance(1.25); await f.service.tick(); await f.settle();
    const paused = f.tasks.get(task.id)!, attempt = f.tasks.latestAttempt(task.id)!;
    expect(paused).toMatchObject({ enabled: false, pendingReviewAttemptId: attempt.id, followup: { status: "waiting" } });
    const resume = (id?: string) => f.service.setEnabled(task.id, paused.version, true, () => {}, id);
    await expect(resume()).rejects.toThrow("核对");
    await expect(resume("other")).rejects.toThrow("核对");
    await expect(f.service.runNow(task.id, paused.version, "retry", attempt.id, attempt.id)).rejects.toThrow("恢复跟进");
    expect(f.tasks.get(task.id)?.pendingReviewAttemptId).toBe(attempt.id);
    await expect(resume(attempt.id)).resolves.toMatchObject({ enabled: true, nextRunAt: "2026-10-28T00:02:00.000Z", followup: { deadlineAt: task.followup!.deadlineAt } });
    expect(states).toEqual([false, true]);
    await expect(f.service.resend(attempt.id, "obsolete")).rejects.toThrow("原通知已失效");
    f.advance(3); await f.service.tick();
    await expect(f.service.setEnabled(task.id, f.tasks.get(task.id)!.version, true, () => {}, attempt.id)).rejects.toThrow("不能恢复");
  });
  it("allows dismissing an expired failed progress notice without redelivery or another run", async () => {
    const f=fixture(),task=await f.service.createFollowup(f.original.run!.id,f.request);
    f.observe({status:"progress",key:"received",summary:"已接收"});
    f.options.connected=()=>false;
    f.advance(1);await f.service.tick();await f.settle();
    const progress=f.tasks.latestAttempt(task.id)!;
    expect(progress.deliveryState).toBe("failed");
    f.options.connected=()=>true;
    f.advance(4);await f.service.tick();await f.service.tick();
    const sent=f.sendFollowup.mock.calls.length,executed=f.executor.execute.mock.calls.length;
    await expect(f.service.resend(progress.id,"obsolete")).rejects.toThrow("原通知已失效");
    expect(f.service.detail(progress.id)).toMatchObject({noticeExpired:true});
    const archive=()=>f.tasks.organize([{id:task.id,version:f.tasks.get(task.id)!.version}],"archive",f.options.now());
    expect(archive).toThrow("未完成的通知");
    f.service.acknowledgeDelivery(progress.id,"reviewed");
    f.service.acknowledgeDelivery(progress.id,"reviewed");
    expect(f.tasks.notices(progress.id)).toEqual([
      expect.objectContaining({kind:"progress",state:"failed"}),
      expect.objectContaining({kind:"acknowledgement",state:"acknowledged"}),
    ]);
    expect(f.tasks.deliveryIssues()).toHaveLength(0);
    expect(archive).not.toThrow();
    expect(f.sendFollowup.mock.calls).toHaveLength(sent);
    expect(f.executor.execute.mock.calls).toHaveLength(executed);
  });
  it("retains uncertain progress receipts independently of the deadline summary", async () => {
    const f = fixture(), task = await f.service.createFollowup(f.original.run!.id, f.request);
    f.observe({ status: "progress", key: "received", summary: "已接收" });
    f.sendFollowup.mockRejectedValueOnce(new Error("timeout"));
    f.advance(1); await f.service.tick(); await f.settle();
    const progress = f.tasks.latestAttempt(task.id)!;
    f.advance(4); await f.service.tick(); await f.service.tick();
    expect(f.tasks.deliveryIssues().map(a => a.id)).toEqual([progress.id]);
    expect(f.tasks.notices(progress.id)).toEqual([expect.objectContaining({ kind: "progress", state: "unknown" })]);
    expect(f.sendFollowup).toHaveBeenCalledTimes(2);
    expect(f.sendFollowup.mock.calls[1]?.[1]).toContain("缺少覆盖证据");
    expect(f.sendFollowup.mock.calls[1]?.[1]).toContain("到期汇总");
    expect(f.sendFollowup.mock.calls[1]?.[1]).not.toContain("已接收");
    await expect(f.service.resend(progress.id, "obsolete")).rejects.toThrow("原通知已失效");
    expect(f.tasks.coverageRows(task.id)).toHaveLength(1);
  });
  it("retries only the pending incident projection after restart", async () => {
    const f = fixture(), task = await f.service.createFollowup(f.original.run!.id, f.request);
    const projection = vi.fn(async () => { throw new Error("offline"); });
    Object.assign(f.options, { onFollowupState: projection });
    f.observe({ status: "completed", summary: "已恢复", caseStatus: "resolved" });
    f.advance(1); await f.service.tick(); await f.settle();
    const restored = vi.fn(async () => {});
    const service = new AgentTaskService({ ...f.options, onFollowupState: restored });
    await service.tick(); await service.tick();
    expect(restored).toHaveBeenCalledTimes(1);
    expect(restored).toHaveBeenCalledWith(expect.objectContaining({ id: task.id }), expect.objectContaining({ caseStatus: "resolved" }));
    expect(f.sendFollowup).toHaveBeenCalledTimes(1);
    expect(f.executor.execute).toHaveBeenCalledTimes(1);
  });
  it("binds real provenance, deduplicates creation and separates notification from management", async () => {
    const f = fixture(), task = await f.service.createFollowup(f.original.run!.id, f.request);
    f.advance(1);
    expect((await f.service.createFollowup(f.original.run!.id, f.request)).id).toBe(task.id);
    expect(f.tasks.list()).toHaveLength(1); expect(f.executor.execute).not.toHaveBeenCalled();
    expect(task.target).toEqual({ channel: "feishu", chatId: "oc_example", topicId: "om_example" });
    expect(task.followup).toMatchObject({ origin: { creatorId: "ou_example_a", managerIds: ["ou_example_a"] }, defaultRecipientIds: ["ou_example_a"] });
    f.coordinator.finishRun({ sessionId: f.original.run!.sessionId!, runId: f.original.run!.id, status: "succeeded" });
    const other = f.source("ou_example_b", f.original.run!.sessionId!);
    expect(() => f.service.assertTaskAccess(task.id, other.run!.id)).toThrow("无权");
    await expect(f.service.createFollowup(other.run!.id, { ...f.request, target: { channel: "local" } })).rejects.toThrow();
  });
  it("stays silent while waiting, preserves the full result and notifies only the selected member", async () => {
    const f = fixture(), task = await f.service.createFollowup(f.original.run!.id, f.request);
    f.advance(1); await f.service.tick(); await f.settle(); expect(f.sendFollowup).not.toHaveBeenCalled();
    f.observe({ status: "completed", summary: "已拿到结果", notifyNames: ["示例成员乙"] });
    f.advance(1); await f.service.tick(); await f.settle();
    expect(f.tasks.get(task.id)?.followup?.status).toBe("completed"); expect(f.tasks.get(task.id)?.enabled).toBe(false);
    expect(f.sendFollowup).toHaveBeenCalledTimes(1);
    expect(f.sendFollowup.mock.calls[0]).toEqual([task.target, expect.stringContaining("证据内容。".repeat(500)), expect.objectContaining({ recipients: [{ id: "ou_example_b", kind: "user" }], sourceMessageId: "om_source_ou_example_a" })]);
    f.advance(10); await f.service.tick(); expect(f.executor.execute).toHaveBeenCalledTimes(2);
  });
  it("expires after a restart without running or replaying missed queries", async () => {
    const f = fixture(), task = await f.service.createFollowup(f.original.run!.id, f.request);
    f.advance(10);
    const restarted = new AgentTaskService(f.options);
    await restarted.tick(); await restarted.tick();
    expect(f.tasks.get(task.id)?.followup?.status).toBe("expired");
    expect(f.executor.execute).not.toHaveBeenCalled(); expect(f.sendFollowup).toHaveBeenCalledTimes(1);
  });
  it("enforces the same two-user ownership on the live management routes", async () => {
    const f = fixture(), runId = f.original.run!.id;
    const revision = ((await (await f.requestApi("/agent-tasks", runId)).json()) as { revision: string }).revision;
    expect((await f.requestApi("/followups", runId, "POST", { runId: "run_forged", request: f.request }, revision)).status).toBe(403);
    const response = await f.requestApi("/followups", runId, "POST", { runId, request: f.request }, revision);
    expect(response.status).toBe(201);
    const task = ((await response.json()) as { task: AgentTaskDefinition }).task;
    f.coordinator.finishRun({ sessionId: f.original.run!.sessionId!, runId, status: "succeeded" });
    const other = f.source("ou_example_b", f.original.run!.sessionId!);
    expect((await f.requestApi("/agent-tasks/" + task.id, other.run!.id)).status).toBe(403);
    expect(((await (await f.requestApi("/agent-tasks", other.run!.id)).json()) as { tasks: unknown[] }).tasks).toEqual([]);
    expect((await f.requestApi("/followup-stop", other.run!.id, "POST", { runId: other.run!.id, taskId: task.id }, revision)).status).toBe(403);
    expect(f.tasks.get(task.id)?.enabled).toBe(true);
  });
  it("deduplicates progress across polling attempts and preserves continuity through quiet checks", async () => {
    const f = fixture(); await f.service.createFollowup(f.original.run!.id, { ...f.request, timeoutMinutes: 10 });
    f.observe({ status: "progress", summary: "仓配任务已创建", key: "warehouse-task-created", notifyNames: ["示例成员乙"] });
    for (let i = 0; i < 2; i++) { f.advance(1); await f.service.tick(); await f.settle(); }
    expect(f.sendFollowup).toHaveBeenCalledTimes(1);
    f.observe({ status: "waiting", summary: "仍在等单号" }); f.advance(1); await f.service.tick(); await f.settle();
    expect(f.tasks.list()[0]?.followup?.lastSummary).toBe("仓配任务已创建");
    expect(f.sendFollowup).toHaveBeenCalledTimes(1);
  });
  it("stops without replay and rejects late observations and deadline extension", async () => {
    const f = fixture(), task = await f.service.createFollowup(f.original.run!.id, f.request);
    await f.service.setEnabled(task.id, task.version, false, () => {});
    f.advance(10); await f.service.tick();
    expect(f.executor.execute).not.toHaveBeenCalled(); expect(f.sendFollowup).not.toHaveBeenCalled();
    expect(f.tasks.get(task.id)?.followup?.status).toBe("cancelled");
    await expect(f.service.setEnabled(task.id, f.tasks.get(task.id)!.version, true, () => {})).rejects.toThrow("不能恢复");
    await expect(f.service.runNow(task.id, f.tasks.get(task.id)!.version, "retry")).rejects.toThrow("已结束");
  });
  it("does not replace a missing named recipient with the requester", async () => {
    const f = fixture(); await f.service.createFollowup(f.original.run!.id, f.request);
    f.options.followupRecipients.mockResolvedValue([{ id: "ou_example_a", kind: "user" as const, name: "示例成员甲" }]);
    f.observe({ status: "completed", summary: "已有结果", notifyNames: ["示例成员乙"] }); f.advance(1); await f.service.tick(); await f.settle();
    expect(f.sendFollowup.mock.calls[0]).toEqual([expect.anything(), expect.stringContaining("未发送定向提醒"), expect.objectContaining({ recipients: [] })]);
    expect(f.tasks.attempts().items[0]?.deliveryState).toBe("failed");
  });
  it("keeps the frozen default recipient when another member takes the same name", async () => {
    const f = fixture(); await f.service.createFollowup(f.original.run!.id, { ...f.request, notifyNames: ["示例成员乙"] });
    f.options.followupRecipients.mockResolvedValue([{ id: "ou_example_a", kind: "user" as const, name: "示例成员甲" }, { id: "ou_example_b", kind: "user" as const, name: "示例成员乙" }, { id: "ou_example_c", kind: "user" as const, name: "示例成员乙" }]);
    f.observe({ status: "completed", summary: "已有结果" }); f.advance(1); await f.service.tick(); await f.settle();
    expect(f.sendFollowup).toHaveBeenCalledWith(expect.anything(), expect.any(String), expect.objectContaining({ recipients: [{ id: "ou_example_b", kind: "user" }] }));
    expect(f.tasks.attempts().items[0]?.deliveryState).toBe("sent");
  });
  it("cancels an in-flight query at its deadline and does not accept its late result", async () => {
    const f = fixture(); let release!: () => void;
    f.control.hold = new Promise<void>(resolve => { release = resolve; });
    const task = await f.service.createFollowup(f.original.run!.id, f.request);
    f.advance(1); await f.service.tick();
    await vi.waitFor(() => expect(f.executor.execute).toHaveBeenCalledTimes(1));
    const attempt = f.tasks.attempts(task.id).items[0]!;
    f.advance(3); await f.service.tick();
    expect(f.executor.cancelRun).toHaveBeenCalledWith(attempt.runId);
    expect(f.tasks.get(task.id)?.followup?.status).toBe("expired");
    await expect(f.service.observeFollowup(attempt.runId!, { status: "completed", summary: "late" })).rejects.toThrow();
    release(); await f.settle();
    expect(f.sendFollowup).toHaveBeenCalledTimes(1); expect(f.executor.execute).toHaveBeenCalledTimes(1);
  });
  it("resends a cached notification without repeating the query after an unknown send", async () => {
    const f = fixture(); await f.service.createFollowup(f.original.run!.id, f.request);
    f.sendFollowup.mockRejectedValueOnce(new Error("fixture transport timeout"));
    f.observe({ status: "completed", summary: "已有结果", notifyNames: ["示例成员乙"] }); f.advance(1); await f.service.tick(); await f.settle();
    const attempt = f.tasks.attempts().items[0]!;
    expect(attempt.deliveryState).toBe("unknown");
    await f.service.resend(attempt.id, "same-receipt"); await f.service.resend(attempt.id, "same-receipt");
    expect(f.executor.execute).toHaveBeenCalledTimes(1); expect(f.sendFollowup).toHaveBeenCalledTimes(2);
    expect(f.tasks.notices(attempt.id)).toEqual(expect.arrayContaining([expect.objectContaining({ state: "unknown" }), expect.objectContaining({ state: "sent", kind: "resend" })]));
  });
  it("stops without another query or reminder when the source case is closed", async () => {
    const f = fixture(), task = await f.service.createFollowup(f.original.run!.id, f.request);
    f.control.closed = true; f.advance(1); await f.service.tick();
    expect(f.tasks.get(task.id)?.followup?.status).toBe("cancelled");
    expect(f.executor.execute).not.toHaveBeenCalled(); expect(f.sendFollowup).not.toHaveBeenCalled();
  });
  it("rejects ambiguous members and stops on revoked requester access", async () => {
    const f = fixture();
    f.options.followupRecipients.mockResolvedValueOnce([{ id: "ou_example_a", kind: "user" as const, name: "示例成员甲" }, { id: "ou_example_b", kind: "user" as const, name: "示例成员乙" }, { id: "ou_example_c", kind: "user" as const, name: "示例成员乙" }]);
    await expect(f.service.createFollowup(f.original.run!.id, f.request)).rejects.toThrow("同名");
    expect(f.tasks.list()).toEqual([]);
    const task = await f.service.createFollowup(f.original.run!.id, f.request);
    f.config.access!.allowedUsers = ["ou_example_b"]; f.advance(1); await f.service.tick();
    expect(f.tasks.get(task.id)?.followup?.status).toBe("blocked");
    expect(f.executor.execute).not.toHaveBeenCalled(); expect(f.sendFollowup).not.toHaveBeenCalled();
  });
  it("accepts a configured alert source without making its recipient an approver", async () => {
    const f = fixture();
    f.config.feishu.alertMonitor = { enabled: true, pollIntervalMs: 60000, lookbackMs: 600000, dedupWindowMs: 1800000, maxConcurrent: 1, incidentRetentionMs: 604800000,
      groups: [{ chatId: "oc_example", senderAppIds: ["cli_example_alarm"], approverOpenIds: ["ou_example_a"] }] };
    const bot = f.source("cli_example_alarm");
    const task = await f.service.createFollowup(bot.run!.id, { ...f.request, notifyNames: ["示例成员乙"] });
    expect(task.followup).toMatchObject({ origin: { creatorId: "cli_example_alarm", managerIds: ["ou_example_a"] }, defaultRecipientIds: ["ou_example_b"] });
    const other = f.source("ou_example_b"); expect(() => f.service.assertTaskAccess(task.id, other.run!.id)).toThrow("无权");
    expect(f.config.feishu.alertMonitor.groups[0]!.approverOpenIds).toEqual(["ou_example_a"]);
  });
  it("delivers a known completed result after restart without expiring it or rerunning the query", async () => {
    const f = fixture(); await f.service.createFollowup(f.original.run!.id, f.request);
    f.observe({ status: "completed", summary: "已经查到结果" });
    f.control.onComplete = () => { f.control.maintenance = true; };
    f.advance(1); await f.service.tick(); await f.settle();
    expect(f.tasks.list()[0]?.followup?.status).toBe("completed"); expect(f.sendFollowup).not.toHaveBeenCalled();
    f.advance(10); f.control.maintenance = false;
    await new AgentTaskService(f.options).tick();
    expect(f.sendFollowup).toHaveBeenCalledWith(expect.anything(), expect.stringContaining("模型完整结果"), expect.anything());
    expect(f.executor.execute).toHaveBeenCalledTimes(1);
  });
  it("takes each round's model from the current source binding without changing its deadline", async () => {
    const f = fixture(); let model = "example-model-first";
    Object.assign(f.options, { followupOptions: () => ({ agentId: "codex", cwd: f.options.dataDir, model, effort: "high", permissionMode: null }) });
    const task = await f.service.createFollowup(f.original.run!.id, f.request);
    f.advance(1); await f.service.tick(); await f.settle();
    expect(f.tasks.attempts(task.id).items[0]?.definition.model).toBe("example-model-first");
    model = "example-model-second";
    f.advance(1); await f.service.tick(); await f.settle();
    expect(f.tasks.attempts(task.id).items[0]?.definition.model).toBe("example-model-second");
    expect(f.tasks.get(task.id)?.model).toBeNull();
    expect(f.tasks.get(task.id)?.followup?.deadlineAt).toBe(task.followup!.deadlineAt);
    expect(f.tasks.attempts(task.id).items.every(a => a.definition.effort === "high")).toBe(true);
  });
});

it("scopes history to the active run and carries forward only settled evidence", async () => {
  const f = fixture();
  const task = await f.service.createFollowup(f.original.run!.id, { ...f.request, condition: "确认完成" });
  const start = task.createdAt;
  f.advance(1);
  const through = f.options.now().toISOString();
  f.observe({status:"waiting", summary:"等待中", checkpoint:"cursor-1", coveredFrom:start, coveredThrough:through});
  await f.service.tick(); await f.settle();
  let release!: () => void;
  f.control.hold = new Promise<void>(resolve => { release = resolve; });
  f.advance(1); await f.service.tick();
  await vi.waitFor(() => expect(f.executor.execute).toHaveBeenCalledTimes(2));
  const id = f.executor.execute.mock.calls[1]![0], run = f.items.getRun(id)!;
  try {
    expect(f.service.followupReadTarget(id)).toEqual(task.target);
    expect(() => f.service.targetForRun(id)).toThrow("只读");
    expect(() => f.service.followupReadTarget(f.executor.execute.mock.calls[0]![0])).toThrow();
    const request = await f.service.prepareRunRequest(run, { sessionKey: {} } as import("@codebridge/core").RunRequest);
    expect(request.backgroundReadOnly).toBe(true);
    expect(request.prompt).toContain("cursor-1");
    expect(request.prompt).toContain("确认完成");
    expect(taskCoverage(f.tasks.get(task.id)!, f.tasks, f.options.now())).toMatchObject({
      planned:2, observed:1, coveredThrough:through, gaps:[{from:through, through:f.options.now().toISOString()}],
    });
    await expect(f.service.observeFollowup(id, {status:"waiting",summary:"测试",coveredFrom:start,coveredThrough:"2099-01-01T00:00:00Z"})).rejects.toThrow("尚未发生");
    f.control.closed = true;
    expect(() => f.service.followupReadTarget(id)).toThrow();
    f.control.closed = false;
  } finally {
    f.observe({status:"waiting",summary:"本轮未覆盖"});
    release(); await f.settle();
  }
  expect(f.sendFollowup).not.toHaveBeenCalled();
});

it.each([undefined, "外部任务已完成"])("does not confuse elapsed observation windows with unmet conditions (%s)", async condition => {
  const f = fixture();
  const task = await f.service.createFollowup(f.original.run!.id, {...f.request, condition});
  f.advance(1); await f.service.tick(); await f.settle();
  f.advance(2); await f.service.tick();
  const current = f.tasks.get(task.id)!;
  expect(current.followup?.deadlineResult).toBe(condition ? "timeout" : "window_elapsed");
  expect(followupAlertStatus(current)).toBe(condition ? "blocked" : "waiting");
  expect(f.sendFollowup).toHaveBeenCalledTimes(1);
});

it("runs a 24-hour observation every 30 minutes without replay, false blocking or claiming the final gap", async () => {
  const f = fixture();
  const task = await f.service.createFollowup(f.original.run!.id, {...f.request, intervalMinutes:30, timeoutMinutes:1440});
  f.control.onComplete = () => f.items.updateRunControl(f.tasks.latestAttempt(task.id)!.runId!, {replaySafety:"outcome_unknown"});
  for (let i=1; i<48; i++) {
    const coveredFrom = f.options.now().toISOString();
    f.advance(30);
    f.observe({status:"waiting",summary:"无变化",checkpoint:String(i),coveredFrom,coveredThrough:f.options.now().toISOString()});
    await f.service.tick(); await f.settle();
    expect(f.service.hasActiveFollowup("oc_example","om_example")).toBe(true);
  }
  const last = f.options.now().toISOString();
  expect(f.tasks.get(task.id)?.nextRunAt).toBeNull();
  expect(f.sendFollowup).not.toHaveBeenCalled();
  f.advance(30); await f.service.tick(); await f.service.tick();
  const finished = f.tasks.get(task.id)!;
  expect(f.executor.execute).toHaveBeenCalledTimes(47);
  expect(f.sendFollowup).toHaveBeenCalledTimes(1);
  expect(followupAlertStatus(finished)).toBe("waiting");
  expect(taskCoverage(finished,f.tasks,f.options.now())).toEqual({
    planned:47,observed:47,skipped:0,failed:0,coveredThrough:last,gaps:[{from:last,through:task.followup!.deadlineAt}],
  });
}, 15000);

it("prevents unsupported Pi followups at registration", async () => {
  const f = fixture();
  f.config.backends.codex = f.config.backends.pi!;
  await expect(f.service.createFollowup(f.original.run!.id, f.request)).rejects.toThrow("Pi SDK");
  expect(f.tasks.list()).toHaveLength(0);
});
