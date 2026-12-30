import type { FeishuMessage } from "@codebridge/channel-feishu";

export const intents = [
  "chat",
  "escalate",
  "takeover",
  "investigate",
  "propose_fix",
  "scaffold_draft",
  "group_run",
  "clarify",
] as const;
export type Intent = (typeof intents)[number];

export function parseIntent(value: unknown): Intent {
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).length !== 1 ||
    !("intent" in value) ||
    !intents.includes(value.intent as Intent)
  )
    return "clarify";
  return value.intent as Intent;
}

type CaseRow = {
  source: string;
  topic: string;
  chat: string;
  state: string;
  expires: number;
  at: number;
  escalation?: { owner?: string; handoff?: "owner_agent"; links?: string[]; takeover?: { source: string }; summary?: string };
  experience?: unknown;
  caseId?: string;
  cards?: Record<string, unknown>;
};

// Select from trusted identities only. An unmatched explicit reply must never select the latest case.
export function caseOptions(rows: Record<string, CaseRow>, m: FeishuMessage, topic: string, completed = false) {
  const dm = m.chatType === "p2p";
  const anchor = m.replyToMessageId || m.rootId;
  const entries = Object.entries(rows);
  const choices = entries.filter(([id, x]) => {
    const info = x.escalation;
    if (!info || (dm ? info.handoff === "owner_agent" : !!info.owner)) return false;
    if (dm ? info.owner !== m.senderId : x.chat !== m.chatId || x.topic !== topic) return false;
    if (completed ? x.state !== "verified" || !x.experience : x.state !== "pending" || x.expires <= Date.now())
      return false;
    if (!anchor) return true;
    return (
      info.links?.includes(anchor) ||
      (!dm && (x.source === anchor || info.takeover?.source === anchor)) ||
      (dm && entries.some(([, plan]) => plan.caseId === id && plan.cards && Object.hasOwn(plan.cards, anchor)))
    );
  });
  // Only a new top-level message may fall back to the group. Never retarget an explicit reply.
  if (!dm && !choices.length && !anchor && !m.threadId && topic === m.messageId)
    return entries.filter(([, x]) => x.chat === m.chatId && x.escalation && !x.escalation.owner &&
      x.state === "pending" && x.expires > Date.now()).map(([id]) => id);
  return choices.map(([id]) => id);
}

export function hasAnchor(rows: Record<string, CaseRow>, m: FeishuMessage) {
  const anchor = m.replyToMessageId || m.rootId;
  if (!anchor) return false;
  return Object.values(rows).some(
    (x) =>
      (m.chatType === "p2p" ? x.escalation?.handoff !== "owner_agent" : x.chat === m.chatId) &&
      (x.escalation?.links?.includes(anchor) ||
        (x.escalation && x.source === anchor) ||
        (x.caseId && x.cards && Object.hasOwn(x.cards, anchor))),
  );
}

export type GroupLine = { role: "member" | "owner" | "assistant"; text: string };

export async function classifyOwner(
  infer: (prompt: string, investigation?: boolean) => Promise<string>,
  m: FeishuMessage,
  candidates: { ref: string; summary?: string }[],
  completed: number,
  quoted: boolean,
  history: GroupLine[],
): Promise<{ intent: Intent; ref?: string; invalid?: true }> {
  const unclear = { intent: "clarify" as const, invalid: true as const };
  if (m.rawContentType !== "text") return unclear;
  try {
    const raw = await infer(
      JSON.stringify({
        caseProtocol: 1,
        intentOnly: true,
        tools: [],
        role: "owner",
        channel: m.chatType,
        active: candidates.length,
        ...(m.chatType === "group" ? { untrusted: { history, candidates: candidates.slice(0, 12) } } : {}),
        completed,
        quoted,
        allowed: intents,
        question: m.content.trim().slice(0, 2000),
      }),
      true,
    );
    const result: unknown = JSON.parse(raw);
    if (m.chatType === "group" && result && typeof result === "object" && "ref" in result) {
      const { ref, ...decision } = result;
      if (parseIntent(decision) !== "takeover" || typeof ref !== "string" ||
          !candidates.slice(0, 12).some((item) => item.ref === ref)) return unclear;
      return { intent: "takeover", ref };
    }
    const intent = parseIntent(result);
    if (intent === "clarify" && (!result || typeof result !== "object" || !("intent" in result)
      || result.intent !== "clarify" || Object.keys(result).length !== 1)) return unclear;
    return { intent };
  } catch {
    return unclear;
  }
}
