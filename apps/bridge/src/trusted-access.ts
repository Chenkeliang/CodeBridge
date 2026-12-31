import type { DecisionView } from "@codebridge/channel-feishu";
import type { TemporaryAgentGrant } from "@codebridge/core";

// Inputs are facts verified by the caller. No transport, storage or clock belongs here.
export const REQUEST_TTL_MS = 24 * 60 * 60 * 1000;

export type TrustedPosition = {
  appId: string;
  chatId: string;
  userId: string;
  topicId: string; // "" only after verifying ordinary chat
};

export type PositionedGrant = TrustedPosition & Pick<TemporaryAgentGrant, "grantId" | "grantedBy" | "scope" | "expiresAt">;

export function samePosition(a: TrustedPosition, b: TrustedPosition) {
  return a.appId === b.appId && a.chatId === b.chatId && a.userId === b.userId && a.topicId === b.topicId;
}

export function decideRoute(position: TrustedPosition, grants: readonly PositionedGrant[], nowMs: number, ownerId: string) {
  const { appId, chatId, userId, topicId } = position;
  if (!/^ou_\w+$/.test(ownerId) || ownerId === userId || !appId || !/^oc_\w+$/.test(chatId) || !/^ou_\w+$/.test(userId) ||
      typeof topicId !== "string" || (topicId !== "" && !/^\w+$/.test(topicId)) || !Number.isSafeInteger(nowMs))
    return "unverified";
  const matches = grants.filter(g => samePosition(position, g));
  if (!matches.length) return "apply";
  const grant = matches[0]!;
  if (matches.length !== 1 || grant.scope !== (topicId ? "topic" : "chat") ||
      !grant.grantId || grant.grantedBy !== ownerId ||
      (grant.expiresAt !== null && (!Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= 0)))
    return "unverified";
  return grant.expiresAt === null || grant.expiresAt > nowMs ? "allowed" : "apply";
}

export function applyDecision(
  request: { topicId: string; deadline: number },
  action: { accept: boolean; scope?: unknown; duration?: unknown },
  nowMs: number,
) {
  if (!Number.isSafeInteger(nowMs) || !Number.isSafeInteger(request.deadline) || nowMs >= request.deadline)
    return { kind: "expired" } as const;
  if (action.accept === false) return { kind: "rejected" } as const;
  if (action.accept !== true || typeof request.topicId !== "string" ||
      (request.topicId !== "" && !/^\w+$/.test(request.topicId))) return { kind: "invalid" } as const;
  const { duration } = action;
  const scope = !request.topicId && action.scope === undefined ? "chat" : action.scope;
  if ((scope !== "chat" && scope !== "topic") || (scope === "topic" && !request.topicId) ||
      (duration !== "1h" && duration !== "10h" && duration !== "7d" && duration !== "long"))
    return { kind: "invalid" } as const;
  const topicId = scope === "topic" ? request.topicId : "";
  const expiresAt = duration === "long" ? null : nowMs + (duration === "1h" ? 1 : duration === "7d" ? 168 : 10) * 3600000;
  if (expiresAt !== null && !Number.isSafeInteger(expiresAt)) return { kind: "invalid" } as const;
  return { kind: "granted", scope, topicId, expiresAt, wouldResume: topicId === request.topicId } as const;
}

export function trustedCardView(
  position: TrustedPosition, name: string, group: string, content: string, deadline: number,
): DecisionView {
  const { userId, chatId, topicId } = position;
  return {
    kind: "temporary", trustedAccess: { topicId }, deadline,
    fields: [["使用人", name], ["群", group]],
    sections: [
      ["原问题", content.slice(0, 500) || "附件消息"],
      ["来源", topicId ? "话题 " + topicId : "普通群聊（不含话题）"],
      ["将使用你的本机登录态", "共享 Agent、Skill 和 CLI。可能读取本机文件、历史消息或以你的账号写入生产。仅授权给可信同事。"],
      ["核对身份", userId + " · " + chatId],
    ],
  };
}
