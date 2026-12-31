import type { FeishuMessage } from "@codebridge/channel-feishu";

export const intents = [
  "chat",
  "escalate",
  "investigate",
  "propose_fix",
  "scaffold_draft",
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
  state: string;
  expires: number;
  escalation?: { owner?: string; handoff?: "owner_agent"; links?: string[] };
  experience?: unknown;
  caseId?: string;
  cards?: Record<string, unknown>;
};

// Private follow-ups can only select cases already owned by this sender.
export function caseOptions(rows: Record<string, CaseRow>, m: FeishuMessage, completed = false) {
  if (m.chatType !== "p2p") return [];
  const anchor = m.replyToMessageId || m.rootId;
  const entries = Object.entries(rows);
  return entries.filter(([id, x]) => {
    const info = x.escalation;
    if (!info || info.handoff === "owner_agent" || info.owner !== m.senderId) return false;
    if (completed ? x.state !== "verified" || !x.experience : x.state !== "pending" || x.expires <= Date.now())
      return false;
    return !anchor || info.links?.includes(anchor) ||
      entries.some(([, plan]) => plan.caseId === id && plan.cards && Object.hasOwn(plan.cards, anchor));
  }).map(([id]) => id);
}

export function hasAnchor(rows: Record<string, CaseRow>, m: FeishuMessage) {
  const anchor = m.replyToMessageId || m.rootId;
  return !!anchor && Object.values(rows).some(x => x.escalation?.handoff !== "owner_agent" &&
    (x.escalation?.links?.includes(anchor) || (x.escalation && x.source === anchor) ||
      (x.caseId && x.cards && Object.hasOwn(x.cards, anchor))));
}

export async function classifyOwner(
  infer: (prompt: string, investigation?: boolean) => Promise<string>,
  m: FeishuMessage,
  active: number,
  completed: number,
  quoted: boolean,
): Promise<Intent> {
  if (m.chatType !== "p2p" || m.rawContentType !== "text") return "clarify";
  try {
    const raw = await infer(JSON.stringify({
      caseProtocol: 1,
      intentOnly: true,
      tools: [],
      role: "owner",
      channel: m.chatType,
      active,
      completed,
      quoted,
      allowed: intents.filter(intent => intent !== "escalate"),
      question: m.content.trim().slice(0, 2000),
    }), true);
    return parseIntent(JSON.parse(raw));
  } catch {
    return "clarify";
  }
}
