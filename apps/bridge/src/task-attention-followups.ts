import { createHash } from "node:crypto";
import type { AlertIncidentView, AppConfig, CoordinationV1, FollowupEvent, FollowupView } from "@codebridge/core";
import type { SessionCatalogStore } from "@codebridge/session-catalog";
import type { SqliteEventStore } from "@codebridge/work-items";
import type { AgentTaskStore } from "./agent-task-store.js";
import { followupSource } from "./task-followup.js";
import { directoryRef, type Installation } from "./delivery-facts.js";

type WorkRef = CoordinationV1.WorkRef;
type Readers = { workItems: SqliteEventStore; catalog: SessionCatalogStore; tasks: AgentTaskStore };

/** Only visible to the projection. Never serialize a raw source, actor, excerpt, or private card. */
export type FollowupRecord = {
  id:string;
  facts?: Pick<WorkRef, "execution" | "factState" | "ownership"> & { owner?: string; revision?: number; stale?: boolean };
  source?:{chat:string;message:string};
  handoff?:{chat:string;message:string;actor:string};
  event:FollowupEvent;
};

export type FollowupInput = {
  config: AppConfig;
  offset: number;
  incidents:AlertIncidentView[];
  records:FollowupRecord[];
  issues:string[];
};

function allowed(config: AppConfig, chat:string) {
  return !!config.feishu.appId && /^oc_\w+$/.test(chat) &&
    [config.access?.allowedChats,config.feishu.policy?.groupAllowlist].every(list=>!list?.length || list.includes(chat));
}

function collectFollowups(input: FollowupInput, {workItems,catalog,tasks}: Readers, surface: "local" | "feishu") {
  const {config}=input;
  const records = input.records.filter(r => surface === "local" || r.event.kind !== "task");
  const issues = new Set(input.issues);
  const aliases = new Map<string,string|false>();
  for (const alert of input.incidents) {
    if (surface === "feishu" && config.feishu.alertMonitor?.enabled === false) continue;
    if (!allowed(config,alert.chatId) || !config.feishu.alertMonitor?.groups.some(group=>
      group.chatId===alert.chatId && (surface === "local" || group.enabled !== false) &&
      group.senderAppIds.includes(alert.senderAppId))) continue;
    for (const message of alert.sourceMessageIds) {
      const key=JSON.stringify([alert.chatId,message]);
      aliases.set(key, aliases.has(key) && aliases.get(key)!==alert.id ? false : alert.id);
    }
    const closed=!!alert.dismissal || alert.status==="dismissed";
    const settled=closed || ["resolved","no_action"].includes(alert.status);
    records.push({
      id:alert.id, source:{chat:alert.chatId,message:alert.id},
      facts: {
        execution: settled ? "ended" : alert.status==="investigating" ? "running" : alert.status==="blocked" ? "failed" : "waiting",
        factState: !closed && alert.status==="no_action" ? "no_action" : "unverified",
        ownership: closed ? "manual" : alert.responsibleOpenIds.length ? "held" : "unassigned",
        owner: alert.responsibleOpenIds.length===1 ? alert.responsibleOpenIds[0] : undefined,
      },
      event:{
        kind:"alert",title:"告警 · "+alert.repeatCount+" 次触发",
        at:Date.parse(alert.dismissal?.at??alert.lastSeenAt),
        owner:alert.responsibleOpenIds.length ? "指定负责人 "+alert.responsibleOpenIds.length+" 人" : "负责人待核实",
        execution:alert.status==="investigating"?"正在排查":settled?"排查已结束":"待处理",
        verification:alert.status==="resolved"?"原案件已记录解决":"无独立回查记录",
        delivery:"请核对原群",manualClosure:closed,
        outcome:closed?"人工结案":settled?"原案件已结束":alert.status==="blocked"?"排查受阻":"尚未结案",
        actionNeeded:!settled && alert.status!=="investigating",
      },
    });
  }

  for (const task of tasks.list()) {
    if (task.lifecycle || (!task.followup && !task.watch && task.pendingReviewAttemptId===undefined)) continue;
    const follow=task.followup, target=task.target;
    if (surface === "feishu" && target.channel !== "feishu") continue;
    if (target.channel==="feishu" && (!target.chatId || !allowed(config,target.chatId))) continue;
    const attempt=tasks.latestAttempt(task.id);
    const sessions:NonNullable<FollowupEvent["sessions"]>=[];
    let source:FollowupRecord["source"];
    if (follow) {
      try {
        const {run,origin,target:original}=followupSource(workItems,catalog,config,follow.origin.runId,follow.origin.sourceMessageId);
        if (!run.sessionId || !run.turnId || target.channel!=="feishu" || target.chatId!==original.chatId ||
            original.topicId!==target.topicId || origin.creatorId!==follow.origin.creatorId ||
            origin.isGroup!==follow.origin.isGroup) throw Error("source mismatch");
        if (origin.isGroup && target.chatId) source={chat:target.chatId,message:origin.sourceMessageId};
        sessions.push({sessionId:run.sessionId,turnId:run.turnId,runId:run.id});
      } catch {
        issues.add("部分计划无法核实原始会话，仅显示计划记录。");
      }
    }
    if (attempt?.runId && attempt.turnId) {
      const run=workItems.getRun(attempt.runId),turn=workItems.getTurn(attempt.turnId);
      if (run?.sessionId===attempt.sessionId && run.turnId===attempt.turnId &&
          turn?.sessionId===attempt.sessionId && turn.dispatchedRunId===attempt.runId &&
          catalog.getSession(attempt.sessionId))
        sessions.push({sessionId:attempt.sessionId,turnId:attempt.turnId,runId:attempt.runId});
    }
    const delivery = attempt?.deliveryState, probe=attempt?.probe;
    const status=follow?.status;
    const uncertain=attempt?.outcomeUncertain || task.pendingReviewAttemptId!==undefined;
    records.push({
      id:task.id, source,
      facts: {
        execution: !attempt ? "waiting" : attempt.status==="running" || attempt.status==="waiting" ? attempt.status :
          attempt.status==="queued" || attempt.status==="claimed" ? "queued" :
            attempt.status==="failed" || attempt.status==="interrupted" ? "failed" : "ended",
        factState: uncertain ? "unknown" : "unverified", ownership: "held", owner: task.agentId,
        stale: !!follow?.origin.isGroup && !source,
      },
      event:{
        kind:"task",title:task.name,owner:task.agentId,at:Date.parse(task.updatedAt),
        taskId:task.id,attemptId:attempt?.id,sessions,
        deadline:follow && Date.parse(follow.deadlineAt),nextCheck:task.nextRunAt?Date.parse(task.nextRunAt):undefined,
        execution:uncertain?"上轮结果待核对":probe?.status==="error"?"检查失败":probe?.status==="unchanged"?"检查无变化":
          !attempt?"尚未运行":({claimed:"准备运行",queued:"排队中",running:"正在运行",waiting:"等待确认",
            succeeded:"本轮已完成",failed:"运行失败",cancelled:"已取消",interrupted:"已中断",skipped:"本轮跳过"})[attempt.status],
        verification:attempt?.observation?.evidence?.length ? "已记录 "+attempt.observation.evidence.length+" 段观测依据":
          attempt?.observation?.coveredThrough?"已有观测区间":"无独立回查记录",
        delivery:delivery ? ({pending:"待投递",sent:"渠道已受理",failed:"投递失败",unknown:"回执不明，请勿重跑",
          suppressed:"本轮无需提醒",local:"仅本地",acknowledged:"已确认无需补发"})[delivery]:"尚无投递记录",
        outcome:status?({waiting:"继续观察",completed:"跟进已完成",blocked:"跟进受阻",expired:"观察到期",cancelled:"已停止跟进"})[status]:
          task.enabled?"计划启用":"计划已暂停",
        actionNeeded:!!uncertain || probe?.status==="error" || status==="blocked" || delivery==="failed" || delivery==="unknown",
      },
    });
  }

  return { records, aliases, issues };
}

/** Private source facts. A topic or a collision is not proof that two operations are the same. */
export function projectWorkLinks(input: FollowupInput, deps: Readers, account: Installation) {
  const { config } = input;
  const items: WorkRef[] = [];
  if (account.provider !== "feishu" || account.slot !== "feishu" || account.status !== "active" || !account.botRef ||
      account.installation !== directoryRef("feishu", new URL(config.feishu.domain).origin, config.feishu.appId)) {
    return { items, issues: ["当前连接与事项来源不一致，请重新核对。"] };
  }
  const {records, aliases, issues} = collectFollowups(input, deps, "feishu");
  const partition = directoryRef(account.installation, account.accountRef, account.generation);
  for (const {id, source, event, facts} of records) {
    if (source && !allowed(config, source.chat)) continue;
    const alias = source && aliases.get(JSON.stringify([source.chat, source.message]));
    const native = source && /^om_\w+$/.test(source.message) && alias !== false;
    const sourceScope = directoryRef(partition, event.kind, source?.chat ?? "");
    const sourceId = directoryRef(sourceScope, id);
    const originRef = native ? directoryRef(partition, source.chat, alias ?? source.message) : sourceId;
    const updatedAt = Number.isSafeInteger(event.at) && event.at >= 0 ? event.at : 0;
    items.push({
      workRef: directoryRef("work", originRef), originRef, sourceScope, sourceId,
      sourceKind: event.kind === "case" || event.kind === "operation" ? "group" : event.kind,
      // A read fingerprint, never a credential or a substitute for the original operation's revision.
      sourceRevision: facts?.revision ?? parseInt(directoryRef(sourceId, updatedAt, JSON.stringify(facts)).slice(0, 13), 16),
      ownerRef: facts?.owner ? directoryRef(partition, event.kind === "task" ? "agent" : "actor", facts.owner) : null,
      relationKind: native ? "native" : source ? "possible" : "none",
      execution: facts?.execution ?? "waiting", ownership: facts?.ownership ?? "unassigned",
      factState: facts?.factState ?? "unverified", updatedAt,
      freshness: !facts || facts.stale || issues.size || !updatedAt ? "stale" : "current",
    });
  }
  return { items, issues: [...issues] };
}

/** The original local view keeps its stable keys, sort and 30-row page size. */
export function projectFollowups(input: FollowupInput, deps: Readers): FollowupView {
  const {config,offset}=input, {workItems,catalog}=deps;
  const {records, aliases, issues}=collectFollowups(input,deps,"local");
  const groups=new Map<string,FollowupEvent[]>();
  for(const {id,source,handoff,event} of records) {
    if(source && !allowed(config,source.chat)) continue;
    const alias=source && aliases.get(JSON.stringify([source.chat,source.message]));
    const key=source && /^om_\w+$/.test(source.message) && alias!==false ?
      ["feishu",source.chat,alias??source.message] : [event.kind,id];
    const ref=createHash("sha256").update(JSON.stringify([config.feishu.domain,config.feishu.appId,...key])).digest("hex");
    const list=groups.get(ref)??[];
    const entry={...event};
    if(handoff) {
      const matches=workItems.listDeliveries("feishu",undefined,handoff.message).filter(d=>
        d.channel==="feishu" && d.replyToMessageId===handoff.message && d.conversationId.split("|")[0]===handoff.chat);
      const d=matches.length===1?matches[0]:undefined;
      if(d?.runId) {
        const run=workItems.getRun(d.runId),turn=workItems.getTurn(d.turnId);
        if(run?.sessionId===d.sessionId && run.turnId===d.turnId && turn?.dispatchedRunId===run.id &&
            turn.sessionId===d.sessionId && turn.message.actorRef?.channel==="feishu" &&
            turn.message.actorRef.id===handoff.actor && catalog.getSession(d.sessionId))
          entry.sessions=[{sessionId:d.sessionId,turnId:d.turnId,runId:run.id}];
      }
    }
    list.push(entry);
    groups.set(ref,list);
  }
  const items=[...groups].map(([ref,events])=>({ref,events:events.sort((a,b)=>b.at-a.at)}))
    .sort((a,b)=>b.events[0]!.at-a.events[0]!.at || a.ref.localeCompare(b.ref));
  return {items:items.slice(offset,offset+30),total:items.length,nextOffset:offset+30<items.length?offset+30:null,
    issues:[...issues],checkedAt:Date.now()};
}
