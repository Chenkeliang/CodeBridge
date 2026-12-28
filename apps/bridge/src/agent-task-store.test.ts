import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentTaskDraft } from "@codebridge/core";
import { AgentTaskStore } from "./agent-task-store.js";
import { parseTaskSchedule } from "./task-schedule.js";
const roots: string[] = [], stores: AgentTaskStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const now = new Date("2026-10-15T00:00:00Z");
const draft: AgentTaskDraft = { name: "Fixture report", prompt: "Read the fixture", agentId: "codex", cwd: "/fixture", skills: [], model: null, effort: null, permissionMode: null,
  schedule: "每30分钟", timezone: "Asia/Shanghai", catchUp: "once", notification: "result", target: { channel: "local" }, enabled: true };
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cb-task-store-")); roots.push(root);
  const file = path.join(root, "tasks.sqlite"), store = new AgentTaskStore(file); stores.push(store);
  const task = store.create(draft, parseTaskSchedule(draft.schedule, draft.timezone, now), now);
  return { root, file, store, task };
}
describe("durable Agent task ledger", () => {
  it("does not label a successful legacy run interrupted or remove its review gate when displaying the pause", () => {
    const f=fixture();
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const run=f.store.claim(f.task.id,{key:"manual:a",trigger:"manual",scheduledAt:now.toISOString(),now})!;
    f.store.updateAttempt(run.id,{status:"succeeded",finishedAt:now.toISOString(),outcomeUncertain:true});
    const db=new DatabaseSync(f.file);
    try {
      const reason="执行结果不明：本次已中断，请核对实际结果后再恢复或重新执行";
      db.prepare("UPDATE agent_tasks SET data=json_set(data,'$.pausedReason',?) WHERE id=?").run(reason,f.task.id);
      const raw=()=>db.prepare("SELECT data FROM agent_tasks WHERE id=?").get(f.task.id)!.data;
      const before=raw();
      const task=f.store.get(f.task.id)!;
      expect(task.pausedReason).toContain("请核对");
      expect(task.pausedReason).not.toContain("已中断");
      expect(f.store.list()[0]?.pausedReason).toBe(task.pausedReason);
      expect(task).toMatchObject({enabled:false,nextRunAt:null,pendingReviewAttemptId:run.id});
      expect(f.store.getAttempt(run.id)).toMatchObject({status:"succeeded",outcomeUncertain:true});
      expect(()=>f.store.setEnabled(f.task.id,task.version,true,now)).toThrow("核对");
      expect(()=>f.store.claim(task.id,{key:"manual:b",trigger:"manual",scheduledAt:now.toISOString(),now})).toThrow("核对");
      expect(raw()).toEqual(before);
    } finally {db.close();}
  });
  it("reports an actual interruption independently of an unconfirmed effect", () => {
    for (const status of ["succeeded","failed","interrupted"] as const) {
      const f=fixture();
      const run=f.store.claim(f.task.id,{key:"manual:a",trigger:"manual",scheduledAt:now.toISOString(),now})!;
      f.store.updateAttempt(run.id,{status,finishedAt:now.toISOString(),outcomeUncertain:true});
      const reason=f.store.get(f.task.id)!.pausedReason!;
      expect(reason.includes("已中断")).toBe(status==="interrupted");
      expect(reason).toContain("请核对");
    }
  });
  it("keeps watches disabled for legacy readers and preserves pause, review and edit semantics after restart", () => {
    const f = fixture(), schedule = f.task.parsedSchedule;
    const watch = f.store.create({ ...draft, watch: { source: "git_head" } }, schedule, now);
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const db = new DatabaseSync(f.file, { readOnly: true });
    const raw = (id: string) => JSON.parse(String(db.prepare("SELECT data FROM agent_tasks WHERE id=?").get(id)!.data));
    try {
      expect(raw(f.task.id)).toEqual(f.task);
      expect(raw(watch.id)).toMatchObject({ enabled: false, watchEnabled: true });
      const other = new AgentTaskStore(f.file); stores.push(other);
      expect(other.list().find(t => t.id === watch.id)).toEqual(watch);
      const run = other.claim(watch.id, { key: "slot", trigger: "scheduled", scheduledAt: watch.nextRunAt!, now: new Date(watch.nextRunAt!) })!;
      expect(run.definition.watch).toEqual(watch.watch);
      expect(raw(watch.id).enabled).toBe(false);
      other.updateAttempt(run.id, { status: "interrupted", finishedAt: watch.nextRunAt! });
      const paused = f.store.get(watch.id)!;
      expect(paused).toMatchObject({ enabled: false, pendingReviewAttemptId: run.id });
      expect(raw(watch.id).watchEnabled).toBe(false);
      expect(() => f.store.setEnabled(watch.id, paused.version, true, now)).toThrow("核对");
      const resumed = f.store.setEnabled(watch.id, paused.version, true, now, run.id);
      expect(other.get(watch.id)?.enabled).toBe(true);
      expect(raw(watch.id).enabled).toBe(false);
      const edited = f.store.update(watch.id, resumed.version, draft, schedule, now);
      expect(raw(watch.id)).toEqual(edited);
      expect(raw(watch.id).watchEnabled).toBeUndefined();
    } finally { db.close(); }
  });
  it("shares occurrence identity across store instances and preserves it across restart", () => {
    const f = fixture(), other = new AgentTaskStore(f.file); stores.push(other);
    const input = { key: `schedule:${f.task.nextRunAt}`, trigger: "scheduled" as const, scheduledAt: f.task.nextRunAt!, now: new Date(f.task.nextRunAt!) };
    const first = f.store.claim(f.task.id, input)!;
    expect(other.claim(f.task.id, input)?.id).toBe(first.id);
    expect(other.attempts(f.task.id).total).toBe(1);
    expect(other.forSession(first.sessionId)?.id).toBe(first.id);
    expect(fs.statSync(f.file).mode & 0o777).toBe(0o600);
  });
  it("records a skipped overlapping slot and never dispatches a second concurrent attempt", () => {
    const f = fixture(), at = f.task.nextRunAt!;
    const first = f.store.claim(f.task.id, { key: "manual:one", trigger: "manual", scheduledAt: now.toISOString(), now })!;
    const skipped = f.store.claim(f.task.id, { key: `schedule:${at}`, trigger: "scheduled", scheduledAt: at, now: new Date(at) })!;
    expect(skipped).toMatchObject({ status: "skipped", deliveryState: "local" });
    expect(f.store.get(f.task.id)?.activeAttemptId).toBe(first.id);
    expect(() => f.store.claim(f.task.id, { key: "manual:two", trigger: "manual", scheduledAt: at, now: new Date(at) })).toThrow("仍有");
  });
  it("keeps a running snapshot immutable when the task is edited and rejects stale edits", () => {
    const f = fixture();
    const run = f.store.claim(f.task.id, { key: "manual:one", trigger: "manual", scheduledAt: now.toISOString(), now })!;
    const next = f.store.update(f.task.id, 1, { ...draft, prompt: "New fixture" }, f.task.parsedSchedule, now);
    expect(next.version).toBe(2); expect(f.store.getAttempt(run.id)?.definition.prompt).toBe(draft.prompt);
    expect(() => f.store.update(f.task.id, 1, draft, f.task.parsedSchedule, now)).toThrow("已被修改");
  });
  it("pauses unknown outcomes and requires explicit acknowledgement to resume or rerun", () => {
    const f = fixture(), run = f.store.claim(f.task.id, { key: "manual:one", trigger: "manual", scheduledAt: now.toISOString(), now })!;
    f.store.updateAttempt(run.id, { status: "interrupted", finishedAt: now.toISOString() });
    const task = f.store.get(f.task.id)!;
    expect(task.enabled).toBe(false); expect(task.activeAttemptId).toBeNull();
    expect(() => f.store.setEnabled(task.id, task.version, true, now)).toThrow("核对");
    expect(() => f.store.claim(task.id, { key: "manual:two", trigger: "manual", scheduledAt: now.toISOString(), now })).toThrow("核对");
    expect(task.pendingReviewAttemptId).toBe(run.id);
    expect(() => f.store.setEnabled(task.id, task.version, true, now, "taskrun_other")).toThrow("核对");
    expect(f.store.setEnabled(task.id, task.version, true, now, run.id).enabled).toBe(true);
    expect(() => f.store.updateAttempt(run.id, { status: "succeeded" })).toThrow("不可改写");
  });
  it("pauses future triggers without cancelling the current run and reanchors on resume", () => {
    const f = fixture(), run = f.store.claim(f.task.id, { key: "manual:one", trigger: "manual", scheduledAt: now.toISOString(), now })!;
    const paused = f.store.setEnabled(f.task.id, 1, false, now);
    expect(paused.activeAttemptId).toBe(run.id); expect(paused.nextRunAt).toBeNull();
    const resumed = f.store.setEnabled(f.task.id, paused.version, true, new Date("2026-10-16T00:00:00Z"));
    expect(resumed.nextRunAt).toBe("2026-10-16T00:30:00.000Z");
    expect(f.store.getAttempt(run.id)?.status).toBe("claimed");
  });
});

it("keeps the SQLite write-ahead log and shared-memory sidecars private too", () => {
  const f = fixture();
  for (const suffix of ["", "-wal", "-shm"]) if (fs.existsSync(f.file + suffix)) expect(fs.statSync(f.file + suffix).mode & 0o777).toBe(0o600);
});

it("archives and trashes atomically, guards busy tasks and never restarts on restore",()=>{
  const {store,task}=fixture();
  const second=store.create({...draft,name:"另一项"},task.parsedSchedule,now);
  const active=store.claim(second.id,{key:"one",trigger:"manual",scheduledAt:now.toISOString(),now});
  expect(()=>store.organize([task,second],"trash",now)).toThrow("请先");
  expect(store.get(task.id)?.enabled).toBe(true);
  expect(store.get(second.id)?.activeAttemptId).toBe(active?.id);
  store.organize([task],"archive",now);
  expect(()=>store.setEnabled(task.id,2,true,now)).toThrow("恢复");
  expect(()=>store.organize([task],"trash",now)).toThrow("修改");
  store.organize([store.get(task.id)!],"trash",now);
  expect(store.get(task.id)).toMatchObject({lifecycle:"trash",enabled:false,nextRunAt:null});
  store.organize([store.get(task.id)!],"restore",now);
  expect(store.get(task.id)).not.toHaveProperty("lifecycle");
  expect(store.get(task.id)?.enabled).toBe(false);
});

it("permits a permanent removal only from trash and blocks replay of deleted creation keys",()=>{
 const {store,task}=fixture();
 const plan=store.create(draft,task.parsedSchedule,now,"original-key");
 expect(()=>store.organize([plan],"purge",now)).toThrow("回收站");
 store.organize([plan],"trash",now);
 store.organize([store.get(plan.id)!],"purge",now);
 expect(store.get(plan.id)).toBeUndefined();
 expect(store.list().map(t=>t.id)).toEqual([task.id]);
 expect(()=>store.create(draft,task.parsedSchedule,now,"original-key")).toThrow();
});
