import type { AgentTaskDefinition, TaskCoverage } from "@codebridge/core";
import type { AgentTaskStore } from "./agent-task-store.js";

/** A successful run without explicit evidence bounds is not evidence of continuous coverage. */
export function taskCoverage(task: AgentTaskDefinition, store: AgentTaskStore, now: Date): TaskCoverage {
  const result: TaskCoverage = { planned: 0, observed: 0, skipped: 0, failed: 0, gaps: [] };
  const start = Date.parse(task.createdAt);
  const end = Math.min(now.getTime(), task.followup ? Date.parse(task.followup.deadlineAt) : Infinity,
    task.followup && task.followup.status !== "waiting" ? Date.parse(task.updatedAt) : Infinity);
  const intervals: Array<[number, number]> = [];
  for (const row of store.coverageRows(task.id)) {
    if (row.trigger === "scheduled") result.planned++;
    if (row.status === "skipped") { result.skipped++; continue; }
    if (["failed", "cancelled", "interrupted"].includes(row.status)) result.failed++;
    if (row.status !== "succeeded" || !row.finishedAt || !row.observationStatus || row.observationStatus === "blocked") continue;
    result.observed++;
    if (!row.coveredFrom || !row.coveredThrough) continue;
    const from = Math.max(start, Date.parse(row.coveredFrom)), through = Date.parse(row.coveredThrough);
    if (through > from && through <= Date.parse(row.finishedAt)) intervals.push([from, Math.min(through,end)]);
  }
  if (!task.followup) return result;
  if (task.parsedSchedule.kind === "interval") {
    const step = task.parsedSchedule.minutes * 60000;
    result.planned = Math.max(result.planned, Math.floor((Math.min(end, Date.parse(task.followup.deadlineAt)-1) - start) / step));
  }
  let cursor = start;
  const gap = (to: number) => result.gaps.push({from:new Date(cursor).toISOString(), through:new Date(to).toISOString()});
  for (const [from, through] of intervals.sort((a,b) => a[0]-b[0])) {
    if (through <= cursor || from >= end) continue;
    if (from > cursor) gap(from);
    cursor = through;
    result.coveredThrough = new Date(cursor).toISOString();
  }
  if (end > cursor) gap(end);
  return result;
}
