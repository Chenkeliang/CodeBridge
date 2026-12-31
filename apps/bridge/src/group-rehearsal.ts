import { randomUUID } from "node:crypto";
import { groupEntry, shouldAcceptGroupMessage, type DecisionView } from "@codebridge/channel-feishu";
import { applyDecision, decideRoute, REQUEST_TTL_MS, samePosition, trustedCardView,
  type PositionedGrant, type TrustedPosition } from "./trusted-access.js";

// Only the read-side adapter may construct facts. Missing thread evidence is not a chat grant.
export interface RehearsalFacts {
  appId: string;
  chatId: string;
  messageId: string;
  userId: string;
  name: string;
  group: string;
  content: string;
  threadId: string | null | undefined;
  verified: boolean;
  senderKind: "user" | "bot" | "unknown";
  ownerId: string;
  restricted: boolean;
  alert: boolean | undefined;
  requireMention: boolean;
  mentionedBot?: boolean;
  mentionedOther?: boolean;
  replyingToBot?: boolean;
  topicActive?: boolean;
}

interface Preview {
  route: "unverified" | "ignored" | "command" | "alert" | "restricted" | "owner" | "allowed" | "apply" | "pending";
  destination?: "owner_dm" | "source";
  card?: DecisionView;
  deadline?: number;
  reason: string;
  messageId: string;
  threadId: string | null | undefined;
}

export function inspectMessage(facts: RehearsalFacts, grants: readonly PositionedGrant[],
  pending: readonly (TrustedPosition & { deadline: number })[], nowMs: number): Preview {
  const result = (route: Preview["route"], reason: string, details: Pick<Preview, "destination" | "card" | "deadline"> = {}): Preview =>
    ({ route, reason, messageId: facts.messageId, threadId: facts.threadId, ...details });
  if (facts.verified !== true || !facts.appId || !/^oc_\w+$/.test(facts.chatId) ||
      !/^om_\w+$/.test(facts.messageId) || facts.senderKind === "unknown")
    return result("unverified","未核实来源或发送人");
  if (facts.threadId !== null && (!facts.threadId || !/^\w+$/.test(facts.threadId)))
    return result("unverified","缺少原生位置证据");
  if (!/^ou_\w+$/.test(facts.ownerId)) return result("unverified","未核实当前机主");
  const entry = groupEntry(facts, facts.ownerId === facts.userId);
  if (entry === "nonhuman") return result("unverified","机器人消息不代表真人申请");
  if (facts.requireMention && facts.mentionedBot === undefined)
    return result("unverified","未核实是否 @ 当前机器人");
  if (facts.requireMention && !facts.mentionedBot && facts.mentionedOther) return result("ignored","明确提及了其他成员");
  if (facts.alert === undefined) return result("unverified","无法确定是否为告警话题");
  const topicId = facts.threadId ?? "";
  if (!shouldAcceptGroupMessage({
    chatId: facts.chatId, topicId: topicId || facts.messageId,
    requireMention: facts.requireMention, mentionedBot: facts.mentionedBot,
    replyingToBot: facts.replyingToBot, topicActive: facts.alert || !!(topicId && facts.topicActive),
  })) {
    if (facts.replyingToBot === undefined || (topicId && facts.topicActive === undefined))
      return result("unverified","缺少回复或机器人参与证据");
    return result("ignored","未满足群触发条件");
  }
  if (entry === "command") return result("command","独立命令入口，仅展示");
  if (facts.alert) return result("alert","告警独立处理，仅展示");
  if (entry === "owner") return result("owner","机主本人，无需使用申请",{destination:"source"});
  if (facts.restricted) return result("restricted","已配置受限助手，仅展示");
  const position = { appId:facts.appId, chatId:facts.chatId, userId:facts.userId, topicId };
  const route = decideRoute(position, grants, nowMs, facts.ownerId);
  if (route === "unverified") return result(route,"授权或机主绑定无法核实");
  if (route === "allowed") return result(route,"当前位置授权有效",{destination:"source"});
  if (pending.some(row => samePosition(row, position) && row.deadline > nowMs))
    return result("pending","当前位置已有待批申请");
  const deadline = nowMs + REQUEST_TTL_MS;
  return result(route,"当前位置无有效授权",{deadline, destination:"owner_dm",
    card:trustedCardView(position, facts.name, facts.group, facts.content, deadline)});
}

export interface LocalRequest extends TrustedPosition {
  requestId: string;
  cardId: string;
  deadline: number;
}

export interface LocalState {
  ownerId: string;
  nowMs: number;
  grants: readonly PositionedGrant[];
  pending: readonly LocalRequest[];
}

export type LocalAction =
  | { action: "advance"; milliseconds: number }
  | { action: "revoke"; grantId: string }
  | { action: "approve"; requestId: string; cardId: string; scope: "chat" | "topic"; duration: string }
  | { action: "reject"; requestId: string; cardId: string };

// One successful transition consumes exactly one local card. No formal callback is ever produced.
export function applyLocalAction(state: LocalState, action: LocalAction, ownerId: string) {
  const { nowMs, grants, pending } = state;
  if (ownerId !== state.ownerId) throw Error("演练机主已变化");
  if (action.action === "advance") {
    const next = nowMs + action.milliseconds;
    if (!Number.isSafeInteger(action.milliseconds) || action.milliseconds < 0 ||
        !Number.isSafeInteger(next) || next > 8640000000000000 - REQUEST_TTL_MS) throw Error("无效快进时间");
    return { state:{ ...state, nowMs:next }, wouldResume:false };
  }
  if (action.action === "revoke") {
    const kept = grants.filter(g => g.grantId !== action.grantId);
    if (kept.length !== grants.length-1 || !action.grantId.startsWith("sim_")) throw Error("演练授权已失效");
    return { state:{ ...state, grants: kept }, wouldResume:false };
  }
  const row = pending.find(p => p.cardId === action.cardId && p.requestId === action.requestId);
  if (!row || (action.action !== "approve" && action.action !== "reject")) throw Error("演练申请已失效");
  if (action.action === "approve" && action.scope !== "chat" && action.scope !== "topic") throw Error("演练位置无效");
  const result = applyDecision(row, action.action === "approve" ? { ...action, accept:true } : { accept:false }, nowMs);
  if (result.kind === "expired" || result.kind === "invalid") throw Error("申请过期或参数不完整");
  const next = { ...state, pending:pending.filter(p=>p!==row) };
  if (result.kind === "rejected") return { state:next, wouldResume:false };
  const position = { appId:row.appId, chatId:row.chatId, userId:row.userId, topicId:result.topicId };
  if (decideRoute(position, grants, nowMs, ownerId) !== "apply")
    throw Error("目标位置已有授权或无法核实");
  const grant: PositionedGrant = { ...position, scope:result.scope, grantId:"sim_"+row.requestId,
    grantedBy:ownerId, expiresAt:result.expiresAt };
  return { state:{ ...next, grants:[...grants.filter(g => !samePosition(g, position)),grant] },
    wouldResume:result.wouldResume };
}

// Session-local copy. The adapter must authenticate the caller and refresh membership separately.
export function createRehearsal(
  binding: { appId: string; chatId: string; ownerId: string },
  activeGrants: readonly PositionedGrant[], capturedAtMs: number,
) {
  const { appId, chatId, ownerId } = binding;
  if (!appId || !/^oc_\w+$/.test(chatId) || !/^ou_\w+$/.test(ownerId) || !Number.isSafeInteger(capturedAtMs))
    throw Error("演练来源未核实");
  const grants = activeGrants.map(g => {
    if (g.appId !== appId || g.chatId !== chatId || decideRoute(g, activeGrants, capturedAtMs, ownerId) !== "allowed")
      throw Error("授权快照已失效");
    return { appId, chatId, userId:g.userId, topicId:g.topicId, scope:g.scope, grantedBy:ownerId,
      grantId:"sim_"+randomUUID(), expiresAt:g.expiresAt };
  });
  let state: LocalState = { ownerId, grants, nowMs:capturedAtMs, pending:[] };
  let revision = 0;
  function check(actor:string, expected:number) {
    if (actor !== ownerId || expected !== revision) throw Error("演练已变化，请刷新");
  }
  return {
    inspect(facts:RehearsalFacts, expected:number) {
      check(facts.ownerId, expected);
      if (facts.appId !== appId || facts.chatId !== chatId) throw Error("消息不属于当前演练");
      const view = inspectMessage(facts, state.grants, state.pending, state.nowMs);
      const existing = view.route === "pending" ? state.pending.find(p =>
        p.userId === facts.userId && p.topicId === (facts.threadId ?? "") && p.deadline > state.nowMs) : undefined;
      const request = view.route === "apply" ? {
        appId, chatId, userId:facts.userId, topicId:facts.threadId ?? "", deadline:view.deadline!,
        requestId:randomUUID(), cardId:randomUUID(),
      } : undefined;
      if (request) {
        state = { ...state, pending:[...state.pending.filter(item=>item.deadline>state.nowMs),request] };
        revision++;
      }
      return { ...view, revision, requestId:request?.requestId ?? existing?.requestId, cardId:request?.cardId };
    },
    act(actor:string, expected:number, action:LocalAction) {
      check(actor, expected);
      const transition = applyLocalAction(state,action,actor);
      state = transition.state;
      return { revision:++revision, wouldResume:transition.wouldResume, nowMs:state.nowMs };
    },
    snapshot() {
      return { revision, nowMs:state.nowMs, grants:state.grants.map(g=>({...g})) };
    },
  };
}
