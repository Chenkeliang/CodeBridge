import type { AlertIncidentView } from "@codebridge/core";
import type { GroupPolicyRuntime, Pending } from "./group-policy-runtime.js";
import { assignedCase, type Assignment } from "./personal-followup.js";
import type { Source } from "./personal-sources.js";

export type CaseQuery = { chat: string; messageIds: readonly string[] };
const priority: Assignment[] = ["unknown", "approval", "access", "accessPrivate", "delivery",
  "verifying", "executing", "requester", "other", "active", "inspecting", "closed"];

function stateOf(row: Pending, now: number, owner: (id: string) => boolean): Assignment | undefined {
  if (row.state === "pending" && row.expires > now) {
    if (row.escalation) return "active";
    if (row.accessReview) return row.accessReview.dm ? "accessPrivate" : "access";
    const b = row.binding;
    if (b?.confirm === "owner" || (b?.confirm === "designated_approver" && b.approvers?.some(owner))) return "approval";
    return b?.confirm === "requester" ? "requester" : "other";
  }
  if (row.state === "executing") return row.accessReview ? "inspecting" : "executing";
  if (row.state === "unknown" || row.processing?.countConflict) return "unknown";
  if (row.state === "verify_pending") return "verifying";
  if (row.state === "verified" && !row.accessReview && !row.caseId &&
      ((row.escalation && !row.experience) || (row.binding && row.receipt)))
    return row.feedback && !row.feedbackDelivered ? "delivery" : "closed";
}

// Index the requested native anchors, not the whole history. This index lives for one synchronous read.
export function groupAssignmentBatch(
  queries: readonly CaseQuery[], permitted: (chat: string) => boolean,
  read: () => Record<string, Pending>, inspecting: Iterable<Pick<Pending, "source" | "chat" | "topic">>,
  owner: (id: string) => boolean,
): (Assignment | undefined)[] {
  const groups = new Map<string, Map<string, number[]> | null>();
  const result = Array<Assignment | undefined>(queries.length).fill(undefined);
  let any = false;
  queries.forEach(({chat, messageIds}, i) => {
    if (!messageIds[0]) return;
    if (!groups.has(chat)) groups.set(chat, permitted(chat) ? new Map() : null);
    const group = groups.get(chat);
    if (!group) return;
    any = true;
    for (const id of new Set(messageIds)) {
      if (!id) continue;
      const hits = group.get(id);
      if (hits) hits.push(i);
      else group.set(id, [i]);
    }
  });
  if (!any) return result;
  const now = Date.now();
  function mark(group: Map<string, number[]>, id: string | undefined, state: Assignment, exactOnly: boolean) {
    if (!id) return;
    const hits = group.get(id);
    if (!hits) return;
    for (const i of hits) {
      if (exactOnly && queries[i].messageIds[0] !== id) continue;
      const prior = result[i];
      if (!prior || priority.indexOf(state) < priority.indexOf(prior)) result[i] = state;
    }
  }
  for (const row of inspecting) {
    const group = groups.get(row.chat);
    if (!group) continue;
    mark(group, row.source, "inspecting", false);
    mark(group, row.topic, "inspecting", false);
  }
  for (const row of Object.values(read())) {
    const group = groups.get(row.chat);
    if (!group || !(row.escalation || row.binding || row.accessReview)) continue;
    const state = stateOf(row, now, owner);
    if (!state) continue;
    // A thread match cannot close a different question. Expired uncertainty blocks its own card or source.
    const terminal = state === "closed" || state === "delivery";
    const expired = row.expires <= now && row.state !== "executing";
    mark(group, row.source, state, terminal || expired);
    mark(group, row.processing?.question, state, terminal || expired);
    mark(group, row.escalation?.prior?.source, state, terminal || expired);
    for (const id of row.escalation?.links ?? []) mark(group, id, state, terminal || expired);
    if (terminal) continue;
    if (!expired) mark(group, row.topic, state, false);
    mark(group, row.postedId, state, false);
    mark(group, row.accessReview?.card?.messageId, state, false);
    if (row.cards) for (const id of Object.keys(row.cards)) mark(group, id, state, false);
  }
  return result;
}

export function personalAssignments(
  groups: Pick<GroupPolicyRuntime, "caseAssignments">,
  alerts: (chat: string) => AlertIncidentView[] | undefined,
  activeFollowups: () => (chat: string, id: string) => boolean,
) {
  function scanAssignments(sources: readonly Source[], owner: string) {
    const cache = new Map<string, AlertIncidentView[] | undefined>();
    let followups: ReturnType<typeof activeFollowups> | undefined;
    const active = (chat: string, id: string) => (followups ??= activeFollowups())(chat, id);
    const queries = sources.map(({ target: t }) => t.kind === "im" && t.group
      ? { chat: t.chat, messageIds: [t.message, t.root, t.parent, t.thread].filter((id): id is string => !!id) }
      : { chat: "", messageIds: [] });
    const linked = groups.caseAssignments(queries);
    return queries.map(({ chat }, i) => {
      if (!chat || linked[i]) return linked[i];
      if (!cache.has(chat)) cache.set(chat, alerts(chat));
      const incidents = cache.get(chat);
      return incidents ? assignedCase(sources[i], owner, incidents, active) : "other" as const;
    });
  }
  // All commit-time guards call assignment(), never a previously computed scan.
  return { scanAssignments, assignment: (source: Source, owner: string) => scanAssignments([source], owner)[0] };
}
