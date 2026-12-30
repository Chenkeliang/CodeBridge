import type { TaskAttentionItem } from "@codebridge/core";
import type { ApprovalService } from "@codebridge/policy";
import type { SessionCatalogStore } from "@codebridge/session-catalog";
import type { SqliteEventStore } from "@codebridge/work-items";
import type { AgentTaskStore } from "./agent-task-store.js";
import type { PendingAgentPermission } from "./agent-tasks.js";
import { projectFollowups, projectWorkLinks, type FollowupInput } from "./task-attention-followups.js";
import type { Installation } from "./delivery-facts.js";

// Older stores expose only the full run reader. Keep that adapter usable without changing its output.
function attentionRuns(store: Pick<SqliteEventStore, "listRunsByStatus"> & Partial<Pick<SqliteEventStore, "attentionRuns">>) {
  return store.attentionRuns?.() ?? store.listRunsByStatus(
    ["queued", "running", "waiting", "failed", "interrupted", "succeeded", "cancelled"]);
}

/** A read-only projection. Resolving an item still uses its original domain command. */
export class TaskAttentionService {
  constructor(private readonly options: {
    catalog: SessionCatalogStore;
    workItems: SqliteEventStore;
    approvals: Pick<ApprovalService, "listForRun"> & Partial<Pick<ApprovalService, "pendingForRuns">>;
    tasks: AgentTaskStore;
    pendingPermissions: () => Promise<PendingAgentPermission[]>;
    missedMentionIssues?: () => string[];
    now?: () => Date;
  }) {}
  followups(input: FollowupInput) {
    return projectFollowups(input,this.options);
  }
  workLinks(input: FollowupInput, account: Installation) {
    return projectWorkLinks(input, this.options, account);
  }
  async list(input: { offset: number; limit: number; kind?: TaskAttentionItem["kind"] }) {
    const now = (this.options.now ?? (() => new Date()))();
    const { catalog, workItems, tasks } = this.options;
    const visible = catalog.attentionSessions?.() ?? catalog.listSessions().filter(s => s.status !== "closed");
    const sessions = new Map(visible.map(s => [s.id, s]));
    const runs = attentionRuns(workItems);
    type Row = (typeof runs)[number];
    const latestBySession = new Map<string, { run: Row; position: number }>();
    const running = new Map<string, Row>(), waiting: Row[] = [];
    for (const run of runs) {
      if (!run.sessionId || !sessions.has(run.sessionId)) continue;
      if (run.status === "running") running.set(run.id, run);
      if (run.status === "waiting") waiting.push(run);
      // Keep all live rows for permission/approval lookup, but only the ranked winner can surface a failure.
      if ("ordinal" in run) {
        if (run.ordinal === 1) latestBySession.set(run.sessionId, { run, position: 0 });
        continue;
      }
      const prior = latestBySession.get(run.sessionId);
      const position = run.turnId ? workItems.getTurn(run.turnId)?.queuePosition ?? 0 : 0;
      if (!prior || position > prior.position ||
          (position === prior.position && run.createdAt.localeCompare(prior.run.createdAt) > 0)) {
        latestBySession.set(run.sessionId, { run, position });
      }
    }
    const items: TaskAttentionItem[] = [], issues = [...(this.options.missedMentionIssues?.() ?? [])];
    let permissionsAvailable = true;
    let permissions: PendingAgentPermission[] = [];
    try { permissions = await this.options.pendingPermissions(); }
    catch {
      permissionsAvailable = false;
      issues.unshift("暂时无法读取 Agent 权限请求。请检查 Runner 后刷新，其他待处理项仍可查看。");
    }
    const permissionRuns = new Set<string>();
    for (const permission of permissions) {
      if (permissionRuns.has(permission.runId)) continue;
      permissionRuns.add(permission.runId);
      const run = running.get(permission.runId);
      const session = run?.sessionId ? sessions.get(run.sessionId) : undefined;
      if (!run || !session) continue;
      items.push({ id: `permission:${run.id}:${permission.requestId}`, kind: "agent_permission", title: session.title ?? "Agent权限请求", summary: permission.title,
        sessionId: session.id, agentId: session.agentId, runId: run.id, approvalId: permission.requestId, updatedAt: run.updatedAt });
    }
    const pending = this.options.approvals.pendingForRuns?.(waiting.map(r => r.id));
    for (const run of waiting) {
      const session = sessions.get(run.sessionId!)!;
      const approvals = pending ? pending.get(run.id) ?? [] : this.options.approvals.listForRun(run.id);
      const live = approvals.filter(approval => approval.status === "requested" && new Date(approval.expiresAt) > now);
      for (const approval of live) {
        items.push({ id: `approval:${approval.id}`, kind: "runtime_approval", title: session.title ?? "执行步骤审批", summary: [approval.capabilityId, approval.environment, approval.targetResource].filter(Boolean).join(" · "),
          sessionId: session.id, agentId: session.agentId, runId: run.id, approvalId: approval.id, expiresAt: approval.expiresAt, updatedAt: approval.createdAt });
      }
      if (!live.length) items.push({
        id: `approval-expired:${run.id}`, kind: "runtime_approval", title: session.title ?? "等待中的任务", summary: "当前步骤没有有效审批，请进入会话核对、取消或重新发起", sessionId: session.id,
        agentId: session.agentId, runId: run.id, updatedAt: run.updatedAt,
      });
    }
    const queues = workItems.attentionQueues?.();
    const failed = (run: Row) => run.status === "failed" || run.status === "interrupted";
    const attempts = tasks.attemptsForRuns?.([...latestBySession.values()].filter(({run}) => failed(run)).map(({run}) => run.id));
    for (const session of sessions.values()) {
      const runtime = queues ? queues.get(session.id) : workItems.getSessionRuntime(session.id);
      const latest = latestBySession.get(session.id)?.run;
      if (runtime?.queueState === "paused") {
        const queued = "queued" in runtime ? runtime.queued : workItems.listQueuedTurns(session.id, { limit: 1 }).total
          + Number(!!runtime.activeRunId && workItems.getRun(runtime.activeRunId)?.status === "queued");
        if (queued) items.push({ id: `queue:${session.id}`, kind: "paused_queue", title: session.title ?? "暂停的会话队列", summary: `${queued}条消息或任务等待继续；原因：${({ failed: "上一轮失败", interrupted: "上一轮中断", cancelled: "已取消", stale: "排队已过期" } as Record<string, string>)[runtime.queuePauseReason ?? ""] ?? "队列已暂停"}`,
          sessionId: session.id, agentId: session.agentId, runId: runtime.activeRunId, updatedAt: session.updatedAt });
      }
      if (latest && failed(latest) && !runtime?.activeRunId) {
        const scheduled = attempts ? attempts.get(latest.id) : tasks.forRun(latest.id);
        if (scheduled && (this.options.tasks.get(scheduled.taskId)?.lifecycle || this.options.tasks.latestAttempt(scheduled.taskId)?.id !== scheduled.id)) continue;
        items.push({ id: `failure:${latest.id}`, kind: "failed_run", title: session.title ?? "执行未完成",
          summary: latest.status === "interrupted" || latest.replaySafety === "outcome_unknown" ? "运行结果需要核对；不会自动重新执行" : latest.terminalReason ?? "上一轮执行失败，请进入会话查看原因", sessionId: session.id,
          agentId: session.agentId, runId: latest.id, ...(scheduled ? { taskId: scheduled.taskId, attemptId: scheduled.id } : {}), updatedAt: latest.updatedAt });
      }
    }
    for (const task of this.options.tasks.list()) {
      if (task.lifecycle) continue;
      if (task.watchState?.failures && !task.enabled && task.pendingReviewAttemptId === undefined &&
          (!task.followup || task.followup.status === "blocked")) {
        const attempt = this.options.tasks.latestAttempt(task.id);
        if (attempt?.status === "failed" && !items.some(item => item.kind === "failed_run" && item.attemptId === attempt.id)) {
          items.push({ id: `monitor:${task.id}`, kind: "failed_run", title: task.name,
            summary: attempt.reason ?? task.pausedReason ?? "监控已暂停，请核对检查记录", sessionId: attempt.runId ? attempt.sessionId : null,
            agentId: task.agentId, runId: attempt.runId, taskId: task.id, attemptId: attempt.id, updatedAt: attempt.finishedAt ?? task.updatedAt });
        }
      }
      if (task.pendingReviewAttemptId === undefined) continue;
      const attempt = task.pendingReviewAttemptId ? this.options.tasks.getAttempt(task.pendingReviewAttemptId) : undefined;
      if (attempt && items.some(item => item.kind === "failed_run" && item.attemptId === attempt.id)) continue;
      items.push({ id: `review:${task.id}`, kind: "failed_run", title: task.name,
        summary: task.pausedReason ?? "调度暂停，需核对上轮实际结果", sessionId: attempt?.sessionId ?? null,
        agentId: task.agentId, runId: attempt?.runId ?? null, taskId:task.id, attemptId:attempt?.id,
        updatedAt: attempt?.finishedAt ?? task.updatedAt });
    }
    for (const attempt of this.options.tasks.deliveryIssues()) items.push({ id: `delivery:${attempt.id}`, kind: "task_delivery", title: attempt.definition.name,
      summary: attempt.deliveryState === "unknown" ? "结果发送未确认；请核对是否已收到，再决定是否补发" : "通知未完整送达，请先核对原话题和通知记录再决定是否补发", sessionId: attempt.sessionId,
      agentId: attempt.definition.agentId, runId: attempt.runId, taskId: attempt.taskId, attemptId: attempt.id, updatedAt: attempt.finishedAt ?? attempt.startedAt });
    const selected = items.filter((item) => !input.kind || item.kind === input.kind).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    const page = selected.slice(input.offset, input.offset + input.limit);
    return { items: page, total: selected.length, nextOffset: input.offset + page.length < selected.length ? input.offset + page.length : null, issues, permissionsAvailable, checkedAt: now.toISOString() };
  }
}
