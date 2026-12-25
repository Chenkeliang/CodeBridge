import { readTaskDependencies } from "./task-dependencies.js";
import { normalizeNotificationNames } from "@codebridge/core";
import type { AppConfig, FollowupRequest, FollowupObservation, AgentTaskFollowup, AgentTaskTarget, TaskWatch } from "@codebridge/core";
import type { SqliteEventStore } from "@codebridge/work-items";
import type { SessionCatalogStore } from "@codebridge/session-catalog";
import type { SubmitTurnResult } from "@codebridge/session-coordinator";

const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("跟进参数必须是对象");
  return value as Record<string, unknown>;
};
const text = (value: unknown, max: number): string => {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error("跟进文本为空或过长");
  return value.trim();
};
export function followupNames(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error("通知对象须为本群姓名列表");
  if (!value.length) return [];
  const names = normalizeNotificationNames(value)!;
  return typeof names === "string" ? [names] : names;
}
export function readTaskWatch(value: unknown, source: TaskWatch["source"]): TaskWatch {
  const watch = object(value);
  if (Object.keys(watch).some(k => !["source", "maxIntervalMinutes", "skipInitial"].includes(k)) ||
      watch.source !== source || watch.skipInitial !== undefined && typeof watch.skipInitial !== "boolean") {
    throw new Error(`变化监控只支持 ${source}，不能指定命令、参数或其他来源`);
  }
  const max = watch.maxIntervalMinutes;
  if (max !== undefined && (!Number.isSafeInteger(max) || Number(max) < 1 || Number(max) > 525600)) {
    throw new Error("监控最大间隔须为 1 至 525600 的整数分钟");
  }
  return { source, ...(max !== undefined ? { maxIntervalMinutes: Number(max) } : {}), ...(watch.skipInitial ? { skipInitial: true } : {}) };
}
function sourceName(value: unknown): string {
  const name = text(value, 60);
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._+-]*$/u.test(name)) throw new Error("数据源名称须以文字或数字开头，只能包含文字、数字、空格、点、下划线或加减号");
  return name;
}
export function readFollowupRequest(value: unknown): FollowupRequest {
  const v = object(value);
  if (Object.keys(v).some((k) => !["name", "prompt", "skills", "intervalMinutes", "timeoutMinutes", "notifyNames", "allowedNotifyNames", "condition", "dependencies", "watch", "sources"].includes(k))) throw new Error("跟进来源、模型和权限由后端绑定，不接受额外字段");
  const intervalMinutes = v.intervalMinutes ?? 1, timeoutMinutes = v.timeoutMinutes ?? 30;
  if (!Number.isSafeInteger(intervalMinutes) || !Number.isSafeInteger(timeoutMinutes) || Number(intervalMinutes) < 1 || Number(timeoutMinutes) <= Number(intervalMinutes) || Number(timeoutMinutes) > 525600) throw new Error("跟进间隔与期限须为正整数分钟，期限须大于间隔，以便在到期前执行至少一轮，且不超过365天");
  const skills = v.skills ?? [];
  if (!Array.isArray(skills) || skills.length > 20 || skills.some((s) => typeof s !== "string" || !s.trim() || s.length > 200)) throw new Error("所选Skill无效");
  const watch = v.watch === undefined ? undefined : readTaskWatch(v.watch, "feishu_topic");
  if (watch?.maxIntervalMinutes && watch.maxIntervalMinutes < Number(intervalMinutes)) throw new Error("最大间隔不能小于计划间隔");
  if (v.sources !== undefined && (!Array.isArray(v.sources) || !v.sources.length || v.sources.length > 20)) throw new Error("请声明 1 至 20 个数据源");
  const sources = v.sources?.map(sourceName);
  if (sources && new Set(sources).size !== sources.length) throw new Error("数据源名称不能重复");
  return { name: text(v.name, 100), prompt: text(v.prompt, 64000), skills: [...new Set(skills)], intervalMinutes: Number(intervalMinutes), timeoutMinutes: Number(timeoutMinutes),
    ...(watch ? { watch } : {}), ...(sources ? { sources } : {}),
    ...(v.condition !== undefined ? { condition: text(v.condition, 1000) } : {}),
    ...(v.dependencies !== undefined ? { dependencies: readTaskDependencies(v.dependencies) } : {}),
    ...(v.notifyNames !== undefined ? { notifyNames: followupNames(v.notifyNames)! } : {}), ...(v.allowedNotifyNames !== undefined ? { allowedNotifyNames: followupNames(v.allowedNotifyNames)! } : {}) };
}
function instant(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
      || !Number.isFinite(Date.parse(value)) || new Date(value.slice(0,10)).toISOString().slice(0,10) !== value.slice(0,10)) {
    throw new Error("须同时提供带时区的 ISO 观察起止时间");
  }
  return new Date(value).toISOString();
}

export function readFollowupObservation(value: unknown): FollowupObservation {
  const v = object(value);
  if (Object.keys(v).some((k) => !["status", "summary", "key", "notifyNames", "caseStatus", "checkpoint", "coveredFrom", "coveredThrough", "evidence"].includes(k)) || typeof v.status !== "string" || !["waiting", "progress", "completed", "blocked"].includes(v.status)) throw new Error("跟进观察状态无效");
  const key = v.key === undefined ? undefined : text(v.key, 100);
  if (v.status === "progress" && !key) throw new Error("阶段进展须提供稳定key；没有变化请用waiting");
  if (v.caseStatus !== undefined && (typeof v.caseStatus !== "string" || !["resolved", "no_action", "waiting", "blocked"].includes(v.caseStatus))) throw new Error("案件状态无效");
  const range = v.coveredFrom !== undefined || v.coveredThrough !== undefined;
  if (v.evidence !== undefined && (range || !Array.isArray(v.evidence) || v.evidence.length > 50)) throw new Error("按数据源上报最多 50 段证据，不可混用整体区间");
  const evidence = v.evidence?.map((item: unknown) => {
    const entry = object(item);
    if (Object.keys(entry).some(k => !["source", "coveredFrom", "coveredThrough"].includes(k))) throw new Error("数据源证据字段无效");
    const coveredFrom = instant(entry.coveredFrom), coveredThrough = instant(entry.coveredThrough);
    if (coveredFrom >= coveredThrough) throw new Error("数据源核验区间结束时间必须晚于起点");
    return { source: sourceName(entry.source), coveredFrom, coveredThrough };
  });
  const coveredFrom = range ? instant(v.coveredFrom) : undefined;
  const coveredThrough = range ? instant(v.coveredThrough) : undefined;
  if (coveredFrom && coveredThrough && coveredFrom >= coveredThrough) throw new Error("观察区间结束时间必须晚于起点");
  return { ...(range ? { coveredFrom, coveredThrough } : {}),
    ...(evidence ? { evidence } : {}),
    ...(v.checkpoint !== undefined ? { checkpoint: text(v.checkpoint, 500) } : {}),
    status: v.status as FollowupObservation["status"], summary: text(v.summary, 2000), ...(key ? { key } : {}),
    ...(v.notifyNames !== undefined ? { notifyNames: followupNames(v.notifyNames)! } : {}), ...(v.caseStatus ? { caseStatus: v.caseStatus as FollowupObservation["caseStatus"] } : {}) };
}
export function followupSource(items: SqliteEventStore, catalog: SessionCatalogStore, config: AppConfig, runId: string, sourceMessageId?: string) {
  const run = items.getRun(runId), turn = run?.turnId ? items.getTurn(run.turnId) : undefined;
  const session = run?.sessionId ? catalog.getSession(run.sessionId) : undefined;
  // The default queue omits completed deliveries. Only the stored original message may select one.
  const deliveries = items.listDeliveries("feishu", undefined, sourceMessageId).filter(d =>
    d.channel === "feishu" && d.runId === runId && d.turnId === run?.turnId && d.sessionId === run?.sessionId &&
    (sourceMessageId === undefined || d.replyToMessageId === sourceMessageId));
  if (!run || !session || !turn || turn.sessionId !== session.id || turn.dispatchedRunId !== runId ||
      deliveries.length !== 1) throw new Error("跟进必须来自可核实的飞书Run、真实发起人和唯一投递来源");
  const delivery = deliveries[0]!, [chatId, topicId, extra] = delivery.conversationId.split("|");
  let actor = turn.message.actorRef;
  let context = delivery.replyContext;
  if (!actor && !context && sourceMessageId && delivery.status === "completed") {
    // Recover only for an existing followup read. Never infer an actor from chat text or a session owner.
    const receipt = items.getIdempotencyResponse(`session:message:${session.id}`, `${sourceMessageId}:message`) as SubmitTurnResult | undefined;
    const original = receipt?.turn;
    if (receipt?.workItemId === run.workItemId && original?.sessionId === session.id &&
        original.turnId === turn.turnId && original.dispatchedRunId === runId && receipt.run?.id === runId &&
        original.message.replyContext?.deliveryMode === "group_post" && !original.message.replyContext.temporary) {
      actor = original.message.actorRef;
      context = original.message.replyContext;
    }
  }
  if (actor?.channel !== "feishu") throw new Error("跟进必须来自可核实的飞书Run、真实发起人和唯一投递来源");
  if (!chatId?.startsWith("oc_") || extra !== undefined || !delivery.replyToMessageId) throw new Error("飞书跟进来源无效");
  const group = config.feishu.alertMonitor?.groups.find((g) => g.chatId === chatId && g.senderAppIds.includes(actor.id));
  const human = actor.id.startsWith("ou_");
  const managers = human ? [actor.id] : group?.approverOpenIds?.length ? group.approverOpenIds : group?.ownerOpenId ? [group.ownerOpenId] : [];
  if (!managers.length) throw new Error("来源不是已识别的用户或已授权的告警机器人");
  const origin: AgentTaskFollowup["origin"] = { runId, sourceMessageId: delivery.replyToMessageId, creatorId: actor.id, managerIds: [...new Set(managers)], isGroup: Boolean(context) || Boolean(group) };
  const target: AgentTaskTarget = { channel: "feishu", chatId, ...(topicId ? { topicId } : {}) };
  return { run, session, origin, target, defaultRecipientIds: human ? [actor.id] : group?.responsibleOpenIds ?? managers };
}

export function followupAlertStatus(task: { followup?: AgentTaskFollowup; pendingReviewAttemptId?: string | null }, observation?: FollowupObservation) {
  const followup = task.followup;
  if (task.pendingReviewAttemptId !== undefined || !followup) return "blocked";
  if (followup.status === "waiting") return "investigating";
  if (followup.status === "expired") return followup.deadlineResult === "window_elapsed" ? "waiting" : "blocked";
  return observation?.caseStatus ?? (followup.status === "blocked" ? "blocked" : "waiting");
}
