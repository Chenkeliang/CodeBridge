import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import type { AgentTaskAttempt, AgentTaskDefinition, AgentTaskDraft, AgentTaskSchedule, AgentTaskFollowup, TaskFile, TaskNotice } from "@codebridge/core";
import { nextTaskRun } from "./task-schedule.js";
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const terminal = new Set(["succeeded", "failed", "cancelled", "interrupted", "skipped"]);
type StoredTask = AgentTaskDefinition & { pendingProjection?: { version: number; attemptId?: string } };

// Older schedulers must see a paused task instead of dispatching every watch interval.
function encodeTask(task: StoredTask): string {
  return JSON.stringify(task.watch ? { ...task, enabled: false, watchEnabled: task.enabled } : task);
}
const reviewPause = "执行结果不明，调度已暂停。请核对上次运行记录和实际结果，再决定是否恢复或重新执行。";
function decodeTask(data: string): StoredTask {
  const task: StoredTask & { watchEnabled?: boolean } = JSON.parse(data);
  // Older schedulers used the same text for a completed tool call and an
  // interruption. Preserve the recorded outcome, review lock and schedule.
  if (task.pendingReviewAttemptId !== undefined &&
      task.pausedReason === "执行结果不明：本次已中断，请核对实际结果后再恢复或重新执行") {
    task.pausedReason = reviewPause;
  }
  if (task.watch) task.enabled = task.watchEnabled === true && task.pendingReviewAttemptId === undefined &&
    (!task.followup || task.followup.status === "waiting");
  delete task.watchEnabled;
  return task;
}

export class TaskConflictError extends Error {
  readonly status = 409;
}
export function taskDraft(task: AgentTaskDraft): AgentTaskDraft {
  const { name, prompt, agentId, cwd, skills, model, effort, permissionMode, schedule, timezone, catchUp, notification, target, enabled } = task;
  return structuredClone({ name, prompt, agentId, cwd, skills, model, effort, permissionMode, schedule, timezone, catchUp, notification, target, enabled, dependencies: task.dependencies,
    ...(task.acpRevision ? { acpRevision:task.acpRevision } : {}),
    ...(task.watch ? { watch: task.watch } : {}), ...(task.followup ? { followup: task.followup } : {}) });
}

/** Definitions and dispatch identity are durable; Agent execution remains in the existing Run store. */
export class AgentTaskStore {
  private readonly db: DatabaseSyncType;
  constructor(databasePath: string) {
    if (databasePath !== ":memory:") fs.mkdirSync(path.dirname(databasePath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(databasePath);
    if (databasePath !== ":memory:") fs.chmodSync(databasePath, 0o600);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS agent_tasks (id TEXT PRIMARY KEY, version INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_task_creations (command_key TEXT PRIMARY KEY, request_hash TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES agent_tasks(id));
      CREATE TABLE IF NOT EXISTS agent_task_attempts (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES agent_tasks(id), trigger_key TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL UNIQUE, run_id TEXT, state TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS task_attempts_by_task ON agent_task_attempts(task_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS task_attempts_by_run ON agent_task_attempts(run_id);
      CREATE TABLE IF NOT EXISTS agent_task_notices (id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL REFERENCES agent_task_attempts(id), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_task_files (id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL REFERENCES agent_task_attempts(id), stored_path TEXT NOT NULL, data TEXT NOT NULL);`);
    // Each legacy row is converted once, including rows created during a rollback.
    this.db.exec(`UPDATE agent_tasks SET data=json_set(data, '$.pendingReviewAttemptId',
        (SELECT max(CASE WHEN a.state='interrupted' OR json_extract(a.data,'$.outcomeUncertain')=1 THEN a.id END)
         FROM agent_task_attempts a WHERE a.task_id=agent_tasks.id AND a.state!='skipped'
         AND a.created_at=json_extract(agent_tasks.data,'$.lastRunAt') HAVING count(*)=1),
        '$.enabled',json('false'),'$.nextRunAt',NULL)
        WHERE json_type(data,'$.pendingReviewAttemptId') IS NULL AND json_extract(data,'$.enabled')=0
          AND (json_type(data,'$.followup') IS NULL OR json_extract(data,'$.followup.status')='waiting')
          AND json_extract(data,'$.pausedReason') LIKE '执行结果不明%';`);
    if (databasePath !== ":memory:") for (const suffix of ["-wal", "-shm"]) if (fs.existsSync(databasePath + suffix)) fs.chmodSync(databasePath + suffix, 0o600);
  }
  close(): void { this.db.close(); }
  private transaction<T>(run: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const result = run(); this.db.exec("COMMIT"); return result; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  get(id: string): AgentTaskDefinition | undefined {
    const row = this.db.prepare("SELECT data FROM agent_tasks WHERE id=? AND version>0").get(id) as { data: string } | undefined;
    return row ? decodeTask(row.data) : undefined;
  }
  list(): AgentTaskDefinition[] {
    return (this.db.prepare("SELECT data FROM agent_tasks WHERE version>0 ORDER BY rowid DESC").all() as Array<{ data: string }>).map((row) => decodeTask(row.data));
  }
  creation(commandKey: string, requestHash: string): AgentTaskDefinition | undefined {
    const prior = this.db.prepare("SELECT request_hash,task_id FROM agent_task_creations WHERE command_key=?").get(commandKey) as { request_hash: string; task_id: string } | undefined;
    if (!prior) return undefined;
    if (prior.request_hash !== requestHash) throw new TaskConflictError("同一操作标识不能用于不同任务");
    return this.require(prior.task_id);
  }
  create(draft: AgentTaskDraft, schedule: AgentTaskSchedule, now: Date, commandKey?: string, requestHash?: string): AgentTaskDefinition {
    return this.transaction(() => {
      const hash = requestHash ?? createHash("sha256").update(JSON.stringify(taskDraft(draft))).digest("hex");
      if (commandKey) {
        const prior = this.db.prepare("SELECT request_hash,task_id FROM agent_task_creations WHERE command_key=?").get(commandKey) as { request_hash: string; task_id: string } | undefined;
        if (prior) {
          if (prior.request_hash !== hash) throw new TaskConflictError("同一操作标识不能用于不同的任务，请核对后重新提交");
          return this.require(prior.task_id);
        }
      }
      const task: StoredTask = { ...taskDraft(draft), schedule: schedule.kind === "once" ? schedule.at : draft.schedule,
        id: `task_${randomUUID().replaceAll("-", "")}`, version: 1,
        parsedSchedule: schedule, nextRunAt: draft.enabled ? nextTaskRun(schedule, draft.timezone, now) : null,
        activeAttemptId: null, lastRunAt: null, pausedReason: draft.enabled ? null : "新任务尚未启用",
        createdAt: now.toISOString(), updatedAt: now.toISOString() };
      if (task.followup) task.pendingProjection = { version: task.version };
      this.db.prepare("INSERT INTO agent_tasks(id,version,data) VALUES(?,?,?)").run(task.id, task.version, encodeTask(task));
      if (commandKey) this.db.prepare("INSERT INTO agent_task_creations(command_key,request_hash,task_id) VALUES(?,?,?)").run(commandKey, hash, task.id);
      return task;
    });
  }
  private require(id: string, expectedVersion?: number, allowStored=false): AgentTaskDefinition {
    const task = this.get(id);
    if (!task) throw new Error("定时任务不存在");
    if (expectedVersion !== undefined && task.version !== expectedVersion) throw new TaskConflictError("任务已被修改，请刷新后核对；当前输入没有覆盖原配置");
    if (task.lifecycle && expectedVersion !== undefined && !allowStored) throw new TaskConflictError("请先恢复此任务");
    return task;
  }
  sessionLinks(){
    const links=new Map<string,{id:string;name:string;attempt:string}>();
    for(const row of this.db.prepare(`SELECT a.session_id,a.id,a.task_id,json_extract(t.data,'$.name') name
      FROM agent_task_attempts a JOIN agent_tasks t ON t.id=a.task_id WHERE t.version>0 AND a.run_id IS NOT NULL`).all()){
      links.set(String(row.session_id),{id:String(row.task_id),name:String(row.name),attempt:String(row.id)});
    }
    return links;
  }
  organize(items: Array<{ id:string; version:number }>, action: "archive"|"trash"|"restore"|"purge", now:Date) {
    return this.transaction(()=>{
      for(const {id,version} of items){
        const task=this.require(id,version,true);
        if(task.activeAttemptId || task.pendingReviewAttemptId!==undefined || task.followup?.status==="waiting" ||
           this.pendingProjection(task) || this.db.prepare(`SELECT 1 FROM agent_task_attempts WHERE task_id=?
             AND json_extract(data,'$.deliveryState') IN ('pending','unknown','failed') LIMIT 1`).get(id))
          throw new TaskConflictError("请先结束运行或跟进，并核对未完成的通知和执行结果");
        if(this.db.prepare(`SELECT 1 FROM agent_task_notices n JOIN agent_task_attempts a ON n.attempt_id=a.id
            WHERE a.task_id=? AND json_extract(n.data,'$.state')='sending' LIMIT 1`).get(id))
          throw new TaskConflictError("通知仍在发送，请稍后重试");
        if(action==="purge"){
          if(task.lifecycle!=="trash"||items.length!==1)throw new TaskConflictError("请从回收站逐一确认永久删除");
          const attempts="SELECT id FROM agent_task_attempts WHERE task_id=?";
          this.db.prepare("DELETE FROM agent_task_files WHERE attempt_id IN ("+attempts+")").run(id);
          this.db.prepare("DELETE FROM agent_task_notices WHERE attempt_id IN ("+attempts+")").run(id);
          this.db.prepare("DELETE FROM agent_task_attempts WHERE task_id=?").run(id);
          // Keep only a spent creation key: a delayed create must not resurrect the deleted plan.
          if(this.db.prepare("SELECT 1 FROM agent_task_creations WHERE task_id=?").get(id))
            this.db.prepare("UPDATE agent_tasks SET version=0,data=? WHERE id=?").run(JSON.stringify({id,version:0,enabled:false,nextRunAt:null}),id);
          else this.db.prepare("DELETE FROM agent_tasks WHERE id=?").run(id);
          continue;
        }
        if(action==="restore" ? !task.lifecycle : action==="archive" ? !!task.lifecycle : task.lifecycle==="trash")
          throw new TaskConflictError("任务状态已变化，请刷新");
        task.enabled=false;
        task.nextRunAt=null;
        if(action==="restore") delete task.lifecycle;
        else task.lifecycle=action==="archive"?"archived":"trash";
        if(!task.followup) task.pausedReason=action==="restore"?"已恢复，未来调度保持暂停":action==="trash"?"已移入回收站":"已归档";
        this.write({...task,version:version+1,updatedAt:now.toISOString()});
      }
    });
  }
  private write(task: AgentTaskDefinition): void {
    this.db.prepare("UPDATE agent_tasks SET version=?,data=? WHERE id=?").run(task.version, encodeTask(task), task.id);
  }
  update(id: string, expectedVersion: number, draft: AgentTaskDraft, schedule: AgentTaskSchedule, now: Date): AgentTaskDefinition {
    return this.transaction(() => {
      const task = this.require(id, expectedVersion);
      if (task.followup) throw new TaskConflictError("跟进来源、期限及通知范围固定；请停止后在原会话重新发起");
      if (draft.enabled && task.pendingReviewAttemptId !== undefined) throw new TaskConflictError("请先核对上次执行结果，再明确恢复调度");
      const resetWatch = Boolean(task.watch || draft.watch) && JSON.stringify(taskDraft(task)) !== JSON.stringify(taskDraft(draft));
      const changedSchedule = resetWatch || task.schedule !== draft.schedule || task.timezone !== draft.timezone;
      const next = { ...task, ...taskDraft(draft), schedule: schedule.kind === "once" ? schedule.at : draft.schedule, parsedSchedule: schedule, version: task.version + 1, updatedAt: now.toISOString(),
        nextRunAt: !draft.enabled ? null : changedSchedule || !task.enabled ? nextTaskRun(schedule, draft.timezone, now) : task.nextRunAt,
        pausedReason: draft.enabled ? null : task.pausedReason ?? "已暂停未来触发" };
      if (!draft.acpRevision) delete next.acpRevision;
      if (!draft.watch) delete next.watch;
      if (resetWatch) delete next.watchState;
      this.write(next); return next;
    });
  }
  setEnabled(id: string, expectedVersion: number, enabled: boolean, now: Date, acknowledgedAttemptId?: string): AgentTaskDefinition {
    return this.transaction(() => {
      const task = this.require(id, expectedVersion);
      if (task.followup && (task.followup.status !== "waiting" || new Date(task.followup.deadlineAt) <= now)) throw new TaskConflictError("跟进已结束，不能恢复或延长期限");
      if (enabled && task.followup && !task.pendingReviewAttemptId) throw new TaskConflictError("跟进没有待核对的运行，不能恢复或延长期限");
      if (enabled && task.pendingReviewAttemptId !== acknowledgedAttemptId) throw new TaskConflictError("上次执行结果不明，请核对后勾选确认再恢复");
      const nextRunAt = enabled ? nextTaskRun(task.parsedSchedule, task.timezone, now, task.followup ? task.createdAt : undefined) : null;
      if (enabled && task.followup && nextRunAt && nextRunAt >= task.followup.deadlineAt) throw new TaskConflictError("截止前已无剩余查询，请在原话题重新发起");
      if (enabled && !nextRunAt) throw new Error("一次性计划时间已过，请先调整计划；运行一次仍可显式触发");
      const next: StoredTask = { ...task, enabled, nextRunAt, pausedReason: enabled ? null : "已暂停未来触发，进行中的任务继续运行", version: task.version + 1, updatedAt: now.toISOString() };
      if (task.followup && enabled) next.pendingProjection = { version: next.version };
      if (enabled && next.watchState && task.parsedSchedule.kind === "interval") {
        next.watchState = { ...next.watchState, failures: 0, intervalMinutes: task.parsedSchedule.minutes };
      }
      if (enabled) delete next.pendingReviewAttemptId;
      this.write(next); return next;
    });
  }
  claim(id: string, input: { key: string; trigger: AgentTaskAttempt["trigger"]; scheduledAt: string; now: Date; expectedVersion?: number;
    retryOf?: string; definition?: AgentTaskDraft; skipReason?: string; acknowledgedAttemptId?: string; maxConcurrent?: number }): AgentTaskAttempt | null {
    return this.transaction(() => {
      const previous = this.db.prepare("SELECT data FROM agent_task_attempts WHERE trigger_key=?").get(`${id}:${input.key}`) as { data: string } | undefined;
      if (previous) return JSON.parse(previous.data);
      const task = this.require(id, input.expectedVersion);
      if (task.lifecycle) throw new TaskConflictError("请先恢复此任务");
      if (task.followup && !input.skipReason && (task.followup.status !== "waiting" || new Date(task.followup.deadlineAt) <= input.now)) throw new TaskConflictError("跟进已到期或结束，未调用Agent");
      if (input.trigger === "scheduled" && (!task.enabled || task.nextRunAt !== input.scheduledAt)) return null;
      if (input.trigger === "scheduled" && task.pendingReviewAttemptId !== undefined) return null;
      if (task.followup && !task.enabled) throw new TaskConflictError("跟进已暂停，请先核对上次结果并恢复跟进");
      if (task.pendingReviewAttemptId !== undefined && input.acknowledgedAttemptId !== task.pendingReviewAttemptId) {
        throw new TaskConflictError("请先核对上次执行结果，再明确确认重新执行");
      }
      if (input.acknowledgedAttemptId !== undefined && input.acknowledgedAttemptId !== (input.retryOf ?? task.pendingReviewAttemptId)) {
        throw new TaskConflictError("已核对的运行与当前操作不符，请刷新后重试");
      }
      if (task.activeAttemptId && input.trigger !== "scheduled") throw new TaskConflictError("此任务仍有一轮运行或等待审批，请结束后重试");
      const skipped = input.skipReason ?? (task.activeAttemptId ? "上一轮尚未结束，本次重叠计划已跳过" : null);
      if (!skipped && input.maxConcurrent && this.activeCount() >= input.maxConcurrent) {
        if (input.trigger === "scheduled") return null;
        throw new TaskConflictError("后台任务已达并发上限，请稍后再试");
      }
      const attempt = this.insertAttempt(task, input, skipped);
      const reviewed = task.pendingReviewAttemptId !== undefined;
      const next = { ...task, ...(reviewed ? { pausedReason: "已核对上次执行结果，未来调度仍暂停", version: task.version + 1 } : {}), updatedAt: input.now.toISOString(), activeAttemptId: skipped ? task.activeAttemptId : attempt.id,
        lastRunAt: skipped ? task.lastRunAt : input.now.toISOString(),
        nextRunAt: input.trigger === "scheduled" ? nextTaskRun(task.parsedSchedule, task.timezone, input.now, input.scheduledAt) : task.nextRunAt };
      if (task.followup && next.nextRunAt && next.nextRunAt >= task.followup.deadlineAt) next.nextRunAt = null;
      if (reviewed) delete next.pendingReviewAttemptId;
      this.write(next); return attempt;
    });
  }
  private insertAttempt(task: AgentTaskDefinition, input: { key: string; trigger: AgentTaskAttempt["trigger"]; scheduledAt: string; now: Date;
    retryOf?: string; definition?: AgentTaskDraft }, skipped: string | null): AgentTaskAttempt {
    const id = `taskrun_${randomUUID().replaceAll("-", "")}`;
    const definition = taskDraft(input.definition ?? task);
    const attempt: AgentTaskAttempt = { id, taskId: task.id, trigger: input.trigger, scheduledAt: input.scheduledAt,
      startedAt: input.now.toISOString(), finishedAt: skipped ? input.now.toISOString() : null,
      status: skipped ? "skipped" : "claimed", reason: skipped, outcomeUncertain: false, sessionId: `sess_${id}`, runId: null, turnId: null, workItemId: null,
      definition, retryOf: input.retryOf ?? null, result: "", deliveryState: definition.target.channel === "local" ? "local" : skipped && definition.followup?.status !== "expired" ? "suppressed" : "pending" };
    this.db.prepare("INSERT INTO agent_task_attempts(id,task_id,trigger_key,session_id,state,created_at,data) VALUES(?,?,?,?,?,?,?)")
      .run(id, task.id, `${task.id}:${input.key}`, attempt.sessionId, attempt.status, attempt.startedAt, JSON.stringify(attempt));
    return attempt;
  }
  getAttempt(id: string): AgentTaskAttempt | undefined {
    const row = this.db.prepare("SELECT data FROM agent_task_attempts WHERE id=?").get(id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) : undefined;
  }
  forSession(sessionId: string): AgentTaskAttempt | undefined {
    const row = this.db.prepare("SELECT data FROM agent_task_attempts WHERE session_id=?").get(sessionId) as { data: string } | undefined;
    return row ? JSON.parse(row.data) : undefined;
  }
  attemptsForRuns(runIds: readonly string[]) {
    const result = new Map<string, Pick<AgentTaskAttempt, "id" | "taskId">>();
    if (!runIds.length) return result;
    const rows = this.db.prepare(`
      SELECT id, task_id AS taskId, run_id AS runId FROM agent_task_attempts
       WHERE run_id IN (SELECT value FROM json_each(?)) ORDER BY rowid ASC
    `).all(JSON.stringify(runIds)) as Array<{ id: string; taskId: string; runId: string }>;
    for (const row of rows) if (!result.has(row.runId)) result.set(row.runId, row);
    return result;
  }
  forRun(runId: string): AgentTaskAttempt | undefined {
    const row = this.db.prepare("SELECT data FROM agent_task_attempts WHERE run_id=?").get(runId) as { data: string } | undefined;
    return row ? JSON.parse(row.data) : undefined;
  }
  attempts(taskId?: string, offset = 0, limit = 50): { items: AgentTaskAttempt[]; total: number } {
    const where = taskId ? "WHERE task_id=?" : "";
    const args = taskId ? [taskId] : [];
    const total = Number((this.db.prepare(`SELECT count(*) AS total FROM agent_task_attempts ${where}`).get(...args) as { total: number }).total);
    const rows = this.db.prepare(`SELECT data FROM agent_task_attempts ${where} ORDER BY created_at DESC,rowid DESC LIMIT ? OFFSET ?`).all(...args, limit, offset) as Array<{ data: string }>;
    return { items: rows.map((row) => JSON.parse(row.data)), total };
  }
  unsettled(): AgentTaskAttempt[] {
    return (this.db.prepare("SELECT data FROM agent_task_attempts WHERE state IN ('claimed','queued','running','waiting') OR json_extract(data,'$.deliveryState')='pending'")
      .all() as Array<{ data: string }>).map((row) => JSON.parse(row.data));
  }
  activeCount(): number {
    return Number(this.db.prepare("SELECT count(*) AS total FROM agent_tasks WHERE json_extract(data,'$.activeAttemptId') IS NOT NULL").get()!.total);
  }
  updateAttempt(id: string, patch: Partial<Pick<AgentTaskAttempt, "status" | "reason" | "finishedAt" | "runId" | "turnId" | "workItemId" | "result" | "deliveryState" | "outcomeUncertain" | "observation" | "probe">>, failureThreshold = 3): AgentTaskAttempt {
    return this.transaction(() => {
      const current = this.getAttempt(id);
      if (!current) throw new Error("运行记录不存在");
      if (terminal.has(current.status) && patch.status && patch.status !== current.status) throw new TaskConflictError("已结束的运行状态不可改写");
      const next = { ...current, ...patch, outcomeUncertain: current.outcomeUncertain || patch.outcomeUncertain === true || patch.status === "interrupted" };
      if (terminal.has(next.status)) {
        const task: StoredTask = this.require(next.taskId);
        if (task.activeAttemptId === id) {
          task.activeAttemptId = null;
          if (next.probe && task.watch && task.enabled && !next.outcomeUncertain && task.parsedSchedule.kind === "interval" &&
              (task.followup || JSON.stringify(taskDraft(task)) === JSON.stringify(next.definition))) {
            const base = task.parsedSchedule.minutes;
            const quiet = next.probe.status === "unchanged" && next.status === "skipped";
            const analyzed = next.status === "succeeded" && !!next.result.trim() && (!task.followup || !!next.observation);
            const failures = quiet || analyzed ? 0 : (task.watchState?.failures ?? 0) + 1;
            const intervalMinutes = quiet && task.watchState?.fingerprint
              ? Math.min(task.watch.maxIntervalMinutes ?? base, 2 * task.watchState.intervalMinutes) : base;
            // Advance the baseline only with the settled analysis, never with an in-flight sample.
            task.watchState = { failures, intervalMinutes, lastCheckedAt: next.probe.checkedAt,
              fingerprint: quiet || analyzed ? next.probe.fingerprint : task.watchState?.fingerprint,
              pendingFingerprint: quiet || analyzed ? undefined : task.watchState?.pendingFingerprint ?? next.probe.fingerprint };
            if (quiet && intervalMinutes > base) {
              const at = new Date(Date.parse(next.probe.checkedAt) + intervalMinutes * 60_000).toISOString();
              task.nextRunAt = task.followup && at >= task.followup.deadlineAt ? null : at;
            }
            if (failures && failures < failureThreshold && next.deliveryState === "pending") next.deliveryState = "suppressed";
            if (failures >= failureThreshold && !task.followup) {
              task.enabled = false; task.nextRunAt = null; task.version++;
              task.pausedReason = `监控连续失败 ${failures} 次，已暂停，请核对运行记录后恢复`;
              next.reason = [next.reason, task.pausedReason].filter(Boolean).join("。");
            }
          }
          if (next.outcomeUncertain && (!task.followup || task.followup.status === "waiting")) {
            task.enabled = false; task.nextRunAt = null; task.pendingReviewAttemptId = id;
            task.pausedReason = next.status === "interrupted"
              ? "执行结果不明，上次运行已中断。请核对实际结果，再决定是否恢复或重新执行。"
              : reviewPause;
            task.version++;
            if (task.followup) task.pendingProjection = { version: task.version };
          }
          this.write(task);
        }
      }
      this.db.prepare("UPDATE agent_task_attempts SET run_id=?,state=?,data=? WHERE id=?").run(next.runId, next.status, JSON.stringify(next), id);
      return next;
    });
  }
  coverageRows(taskId: string) {
    return this.db.prepare(`SELECT state AS status, json_extract(data,'$.trigger') AS trigger,
      json_extract(data,'$.finishedAt') AS finishedAt,
      CASE WHEN json_extract(data,'$.followupApplied')=1 AND length(trim(json_extract(data,'$.result')))>0
        THEN json_extract(data,'$.observation.status') END AS observationStatus,
      json_extract(data,'$.observation.coveredFrom') AS coveredFrom,
      json_extract(data,'$.observation.coveredThrough') AS coveredThrough,
      json_extract(data,'$.observation.evidence') AS evidence,
      json_extract(data,'$.probe.status') AS probe
      FROM agent_task_attempts WHERE task_id=? AND trigger_key != (task_id || ':followup:expiry') ORDER BY created_at`).all(taskId) as Array<{
        status: AgentTaskAttempt["status"]; trigger: string; finishedAt: string | null;
        observationStatus: string | null; coveredFrom: string | null; coveredThrough: string | null;
        evidence: string | null; probe: "changed" | "unchanged" | "error" | null;
      }>;
  }
  deliveryIssues(): AgentTaskAttempt[] {
    return (this.db.prepare("SELECT data FROM agent_task_attempts WHERE json_extract(data,'$.deliveryState') IN ('failed','unknown') ORDER BY created_at DESC")
      .all() as Array<{ data: string }>).map((row) => JSON.parse(row.data));
  }
  acknowledgeDelivery(attemptId: string, key: string, now: Date): AgentTaskAttempt {
    return this.transaction(() => {
      const attempt = this.getAttempt(attemptId);
      if (!attempt) throw new Error("运行记录不存在");
      const id = `${attemptId}:acknowledgement:${key}`;
      if (this.notices(attemptId).some((notice) => notice.id === id)) return attempt;
      if (!terminal.has(attempt.status) || !["unknown","failed"].includes(attempt.deliveryState)) {
        throw new TaskConflictError("只能核对已结束且通知失败或结果未确认的运行");
      }
      this.claimNotice({ id, attemptId, kind: "acknowledgement", state: "acknowledged", text: "用户已核对并确认本次结果无需补发。已保留原发送记录。", error: null, messageId: null,
        createdAt: now.toISOString(), finishedAt: now.toISOString() });
      const next: AgentTaskAttempt = { ...attempt, deliveryState: "acknowledged" };
      this.db.prepare("UPDATE agent_task_attempts SET data=? WHERE id=?").run(JSON.stringify(next), attemptId);
      return next;
    });
  }
  latestAttempt(taskId: string): AgentTaskAttempt | undefined {
    const row = this.db.prepare("SELECT data FROM agent_task_attempts WHERE task_id=? AND state!='skipped' ORDER BY rowid DESC LIMIT 1").get(taskId) as { data: string } | undefined;
    return row ? JSON.parse(row.data) : undefined;
  }
  updateFollowup(id: string, status: AgentTaskFollowup["status"], summary: string, now: Date, observationKey = "terminal", attemptId?: string, deadlineResult?: AgentTaskFollowup["deadlineResult"]): AgentTaskDefinition {
    return this.transaction(() => {
      const task: StoredTask = this.require(id);
      if (!task.followup) throw new Error("当前任务不是跟进任务");
      const attempt = attemptId ? this.getAttempt(attemptId) : undefined;
      if (attempt?.followupApplied) return task;
      if (task.followup.status !== "waiting") return task;
      const observation = attempt?.status === "succeeded" && attempt.result.trim() ? attempt.observation : undefined;
      task.followup = { ...task.followup, status, ...(deadlineResult ? { deadlineResult } : {}),
        ...(observation?.checkpoint ? { checkpoint: observation.checkpoint } : {}),
        ...(observation?.coveredFrom && observation.coveredThrough ? { coveredFrom: observation.coveredFrom, coveredThrough: observation.coveredThrough } : {}),
        lastSummary: observationKey === "waiting" && task.followup.lastObservationKey ? task.followup.lastSummary : summary,
        lastObservedAt: observation ? attempt!.finishedAt ?? now.toISOString() : task.followup.lastObservedAt,
        lastObservationKey: observationKey === "waiting" ? task.followup.lastObservationKey : observationKey };
      if (status !== "waiting") { task.enabled = false; task.nextRunAt = null; task.pausedReason = summary; delete task.pendingReviewAttemptId; }
      task.version++; task.updatedAt = now.toISOString();
      if (observationKey !== "waiting") task.pendingProjection = { version: task.version, attemptId: observation ? attemptId : undefined };
      if (status === "expired") this.insertAttempt(task, { key: "followup:expiry", trigger: "manual", scheduledAt: task.followup.deadlineAt, now }, "跟进到期，仅发送总结，未启动查询");
      this.write(task);
      if (attempt) this.db.prepare("UPDATE agent_task_attempts SET data=? WHERE id=?").run(JSON.stringify({ ...attempt, followupApplied: true }), attempt.id);
      return task;
    });
  }
  projectionDelivered(id: string, version: number): void {
    this.db.prepare("UPDATE agent_tasks SET data=json_remove(data,'$.pendingProjection') WHERE id=? AND json_extract(data,'$.pendingProjection.version')=?").run(id, version);
  }
  pendingProjection(task: StoredTask) { return task.pendingProjection; }
  expiryAttempt(taskId: string): AgentTaskAttempt | undefined {
    const row = this.db.prepare("SELECT data FROM agent_task_attempts WHERE trigger_key=?").get(`${taskId}:followup:expiry`) as { data: string } | undefined;
    return row ? JSON.parse(row.data) : undefined;
  }
  notice(id: string): TaskNotice | undefined {
    const row = this.db.prepare("SELECT data FROM agent_task_notices WHERE id=?").get(id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) : undefined;
  }
  notices(attemptId: string): TaskNotice[] {
    return (this.db.prepare("SELECT data FROM agent_task_notices WHERE attempt_id=? ORDER BY rowid").all(attemptId) as Array<{ data: string }>).map((row) => JSON.parse(row.data));
  }
  claimNotice(notice: TaskNotice): boolean {
    return Number(this.db.prepare("INSERT OR IGNORE INTO agent_task_notices(id,attempt_id,data) VALUES(?,?,?)").run(notice.id, notice.attemptId, JSON.stringify(notice)).changes) === 1;
  }
  updateNotice(notice: TaskNotice): void {
    this.db.prepare("UPDATE agent_task_notices SET data=? WHERE id=?").run(JSON.stringify(notice), notice.id);
  }
  files(attemptId: string): TaskFile[] {
    return (this.db.prepare("SELECT data FROM agent_task_files WHERE attempt_id=? ORDER BY rowid").all(attemptId) as Array<{ data: string }>).map((row) => JSON.parse(row.data));
  }
  addFile(file: TaskFile, storedPath: string): void {
    this.db.prepare("INSERT INTO agent_task_files(id,attempt_id,stored_path,data) VALUES(?,?,?,?)").run(file.id, file.attemptId, storedPath, JSON.stringify(file));
  }
  updateFile(file: TaskFile): void {
    this.db.prepare("UPDATE agent_task_files SET data=? WHERE id=?").run(JSON.stringify(file), file.id);
  }
  file(id: string): { file: TaskFile; storedPath: string } | undefined {
    const row = this.db.prepare("SELECT data,stored_path FROM agent_task_files WHERE id=?").get(id) as { data: string; stored_path: string } | undefined;
    return row ? { file: JSON.parse(row.data), storedPath: row.stored_path } : undefined;
  }
}
