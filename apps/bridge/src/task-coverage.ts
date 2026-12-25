import type { AgentTaskDefinition, TaskCoverage, FollowupObservation, TaskCoverageRange } from "@codebridge/core";
import type { AgentTaskStore } from "./agent-task-store.js";

type Interval = [number, number];

function summarize(intervals: Interval[], start: number, end: number) {
  let cursor = start;
  const gaps: TaskCoverageRange[] = [];
  const gap = (to: number) => gaps.push({ from: new Date(cursor).toISOString(), through: new Date(to).toISOString() });
  for (const [from, through] of intervals.sort((a, b) => a[0] - b[0])) {
    if (through <= cursor || from >= end) continue;
    if (from > cursor) gap(from);
    cursor = through;
  }
  if (end > cursor) gap(end);
  return { gaps, ...(cursor > start ? { coveredThrough: new Date(cursor).toISOString() } : {}) };
}

/** A successful run without explicit evidence bounds is not evidence of continuous coverage. */
export function taskCoverage(task: AgentTaskDefinition, store: AgentTaskStore, now: Date): TaskCoverage {
  const result: TaskCoverage = { planned: 0, observed: 0, skipped: 0, failed: 0, gaps: [] };
  const start = Date.parse(task.createdAt);
  const end = Math.min(now.getTime(), task.followup ? Date.parse(task.followup.deadlineAt) : Infinity,
    task.followup && task.followup.status !== "waiting" ? Date.parse(task.updatedAt) : Infinity);
  const intervals: Interval[] = [];
  const sources = new Map(task.followup?.sources?.map(source => [source, { intervals: [] as Interval[], observed: 0 }]));
  for (const row of store.coverageRows(task.id)) {
    if (row.trigger === "scheduled") result.planned++;
    if (row.probe) {
      result.probes ??= { changed: 0, unchanged: 0, errors: 0 };
      result.probes[row.probe === "error" ? "errors" : row.probe]++;
    }
    if (row.status === "skipped") { result.skipped++; continue; }
    if (["failed", "cancelled", "interrupted"].includes(row.status)) result.failed++;
    if (row.status !== "succeeded" || !row.finishedAt || !row.observationStatus || row.observationStatus === "blocked") continue;
    result.observed++;
    if (sources.size) {
      const evidence: FollowupObservation["evidence"] = row.evidence ? JSON.parse(row.evidence) : [];
      const seen = new Set<string>();
      for (const entry of evidence ?? []) {
        const source = sources.get(entry.source);
        const from = Math.max(start, Date.parse(entry.coveredFrom)), through = Date.parse(entry.coveredThrough);
        if (!source || !(through > from && through <= Date.parse(row.finishedAt) && from < end)) continue;
        source.intervals.push([from, Math.min(through, end)]);
        if (!seen.has(entry.source)) source.observed++;
        seen.add(entry.source);
      }
      continue;
    }
    if (!row.coveredFrom || !row.coveredThrough) continue;
    const from = Math.max(start, Date.parse(row.coveredFrom)), through = Date.parse(row.coveredThrough);
    if (through > from && through <= Date.parse(row.finishedAt)) intervals.push([from, Math.min(through,end)]);
  }
  if (!task.followup) return result;
  if (task.parsedSchedule.kind === "interval" && !task.watch?.maxIntervalMinutes) {
    const step = task.parsedSchedule.minutes * 60000;
    result.planned = Math.max(result.planned, Math.floor((Math.min(end, Date.parse(task.followup.deadlineAt)-1) - start) / step));
  }
  if (sources.size) {
    result.sources = [...sources].map(([source, value]) => ({ source, observed: value.observed, ...summarize(value.intervals, start, end) }));
    // If any required source is missing a period, that period cannot count as overall coverage.
    const missing = result.sources.flatMap(s => s.gaps.map(g => [Date.parse(g.from), Date.parse(g.through)] as Interval));
    for (const range of summarize(missing, start, end).gaps) intervals.push([Date.parse(range.from), Date.parse(range.through)]);
  }
  return { ...result, ...summarize(intervals, start, end) };
}
