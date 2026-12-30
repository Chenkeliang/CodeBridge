import { z } from "zod";
import { BOT_PROVIDERS } from "./bot-accounts.js";

// V1 wire contracts only. Importing this entry point never registers a handler or opens a store.
export const coordinationVersion = 1;
export const limits = {
  page: 20, maxPage: 50, cursorMs: 300_000, previewMs: 300_000, actionMs: 300_000,
  challengeMs: 300_000, challengeAttempts: 5, revocationMs: 300_000,
  coalesceMs: 5_000, reminderIntervalMs: 1_800_000, handoffMs: 600_000,
  handoffReplies: 1, deliveryAttempts: 3, sourceReadAttempts: 3,
} as const;

export const RefSchema = z.string().regex(/^(?!(?:ou|oc|om|cli)_)[A-Za-z0-9_-]{1,128}$/);
export const RevisionSchema = z.number().int().safe().nonnegative();
export const GenerationSchema = RevisionSchema.positive();
export const TimestampSchema = RevisionSchema.max(8_640_000_000_000_000);
export const ProviderSchema = z.enum(BOT_PROVIDERS);
export const SourceKindSchema = z.enum(["personal", "group", "task", "alert", "session"]);
export const AudienceSchema = z.enum(["owner", "team", "local"]);
export const TargetKindSchema = z.enum(["origin", "owner", "group", "local"]);
export const TemplateSchema = z.enum(["owner_center", "team_summary", "result"]);
export const TriggerSchema = z.enum(["change", "digest", "deadline", "result"]);
export const DecisionSchema = z.enum(["handled", "dismissed", "remind", "following", "waiting"]);
export const FactSchema = z.enum(["unverified", "approval", "submitted", "verifying", "verified", "no_action", "unknown"]);
const ref = RefSchema;
const revision = RevisionSchema;
const time = TimestampSchema;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const actor = z.enum(["user", "bot", "webhook", "unknown"]);
const capability = z.object({
  value: z.enum(["yes", "no", "unknown"]), reason: z.string().min(1).max(128),
}).strict();
export const CapabilitiesSchema = z.object({
  receive: capability, send: capability, edit: capability, callbacks: capability,
  readBack: capability, history: capability, mention: capability, peer: capability,
}).strict();
export const HealthSchema = z.enum(["active", "paused", "unavailable", "unknown"]);
export const AccountSchema = z.object({
  accountRef: ref, provider: ProviderSchema, slot: ref, installation: ref, generation: GenerationSchema,
  status: HealthSchema, capabilities: CapabilitiesSchema, verifiedAt: time.nullable(),
}).strict();
export const OriginSchema = z.object({
  originRef: ref, account: ref, installation: ref, generation: GenerationSchema, tenantScope: ref,
  conversationKind: z.enum(["dm", "group", "local"]), conversationRef: ref,
  threadRef: ref.optional(), parentRef: ref.optional(), nativeEventId: ref, messageRef: ref,
  eventKind: z.enum(["message", "edit", "withdrawal", "reaction", "callback", "receipt"]),
  editVersion: revision, actorKind: actor, actorRef: ref, verified: z.boolean(), occurredAt: time,
}).strict();
export const WorkSchema = z.object({
  workRef: ref, sourceKind: SourceKindSchema, sourceScope: ref, sourceId: ref, sourceRevision: revision,
  ownerRef: ref.nullable(), originRef: ref, relationKind: z.enum(["native", "transfer", "possible", "none"]),
  ownership: z.enum(["unassigned", "held", "manual"]),
  execution: z.enum(["queued", "running", "waiting", "ended", "failed"]),
  factState: FactSchema, updatedAt: time, freshness: z.enum(["current", "stale"]),
}).strict();
export const TargetSchema = z.object({
  targetRef: ref, accountRef: ref, generation: GenerationSchema, kind: TargetKindSchema,
  destinationRef: ref, topicRef: ref.optional(), membershipPolicy: ref, visibility: AudienceSchema,
  authorizationRef: ref,
}).strict().refine(t => t.kind === "origin" ||
  t.visibility === (t.kind === "group" ? "team" : t.kind), "Target audience mismatch");
export const RouteSchema = z.object({
  routeRef: ref, policyRevision: revision, sourceScope: ref, sourceKinds: z.array(SourceKindSchema).nonempty(),
  targetRef: ref, generation: GenerationSchema, audience: AudienceSchema, template: TemplateSchema,
  trigger: z.array(TriggerSchema).nonempty(), quiet: ref, enabled: z.boolean(),
}).strict().refine(r => r.audience === "team"
  ? r.template === "team_summary" && !r.sourceKinds.includes("personal")
  : r.template !== "team_summary", "Unsafe route audience");

// A group projection is built from a closed vocabulary, never from arbitrary source text.
export const TeamSummarySchema = z.object({
  category: SourceKindSchema.exclude(["personal"]),
  status: z.enum(["pending", "running", "waiting", "unknown", "closed"]),
  next: z.enum(["review", "wait", "check", "none"]), updatedAt: time,
}).strict();

export const DeliveryStateSchema = z.enum(["planned", "claimed", "submitting", "accepted", "failed", "blocked", "unknown"]);
type DeliveryState = z.infer<typeof DeliveryStateSchema>;
// Edges describe possible transitions. Evidence, current authority and CAS are still required.
export const deliveryTransitions = {
  planned: ["claimed", "blocked"], claimed: ["planned", "submitting", "failed", "blocked"],
  submitting: ["accepted", "unknown", "failed", "blocked", "planned"],
  unknown: ["accepted", "failed"], accepted: [], failed: [], blocked: [],
} as const satisfies Record<DeliveryState, readonly DeliveryState[]>;
export const DeliverySchema = z.object({
  id: ref, workRef: ref, targetRef: ref, generation: GenerationSchema, routeRef: ref,
  eventKind: TriggerSchema, semanticVersion: revision, part: revision, payloadDigest: digest,
  policyRevision: revision, state: DeliveryStateSchema, attempt: revision.max(limits.deliveryAttempts),
  nextAt: time.nullable(), lease: z.object({ ownerRef: ref, until: time }).strict().nullable(),
  receiptRef: ref.nullable(), errorClass: z.enum(["rejected", "throttled", "unknown", "unsupported"]).nullable(),
}).strict().refine(d => (d.state === "claimed" || d.state === "submitting") === Boolean(d.lease)
  && (d.state !== "accepted" || d.receiptRef !== null)
  && (d.state === "planned" || d.nextAt === null), "Invalid delivery state");

export const BindingStateSchema = z.enum([
  "unbound", "challenged", "candidate", "pending_confirmation", "active", "pending_revocation",
  "suspended", "revoked", "expired", "rejected",
]);
type BindingState = z.infer<typeof BindingStateSchema>;
export const bindingTransitions = {
  unbound: ["challenged"], challenged: ["candidate", "expired", "rejected"],
  candidate: ["pending_confirmation", "expired", "rejected"],
  pending_confirmation: ["active", "expired", "rejected"],
  active: ["pending_revocation", "suspended"], pending_revocation: ["revoked", "suspended"],
  suspended: ["pending_revocation"], revoked: ["challenged"], expired: ["challenged"], rejected: ["challenged"],
} as const satisfies Record<BindingState, readonly BindingState[]>;
export const bindingIdentity = {
  accountRef: ref, generation: GenerationSchema, bindingRevision: revision,
};
const slot = z.object({
  ...bindingIdentity, installation: ref, provider: z.literal("telegram"), purpose: z.literal("owner_inbox"),
  botRef: ref, bindingEpoch: revision, stopSeq: revision,
}).strict();
const challenge = { challengeRef: ref, startedAt: time, expiresAt: time };
const candidate = { candidateRef: ref, userRef: ref, dmRef: ref, eventRef: ref };
const approval = { approvalRef: ref, approverRef: ref, approvalEpoch: GenerationSchema, snapshotDigest: digest };
const bound = { bindingRef: ref, bindingEpoch: GenerationSchema, userRef: ref, dmRef: ref, proofRef: ref };
// Internal receipt data. No raw code, address, proof bytes or private message is serialized here.
export const OwnerBindingSchema = z.discriminatedUnion("state", [
  slot.extend({ state: z.enum(["unbound", "expired", "rejected", "revoked"]) }),
  slot.extend({ state: z.literal("challenged"), ...challenge, codeDigest: digest, attempts: revision.lt(limits.challengeAttempts) }),
  slot.extend({ state: z.literal("candidate"), ...challenge, ...candidate }),
  slot.extend({ state: z.literal("pending_confirmation"), ...challenge, ...candidate, ...approval }),
  slot.extend({ state: z.enum(["active", "suspended"]), ...bound }),
  slot.extend({ state: z.literal("pending_revocation"), ...bound, ...approval, startedAt: time, expiresAt: time }),
]).refine(b => !("expiresAt" in b) || (b.expiresAt > b.startedAt &&
  b.expiresAt - b.startedAt <= (b.state === "pending_revocation" ? limits.revocationMs : limits.challengeMs)),
"Invalid binding lifetime");

const navigation = ["refresh", "next", "previous", "filter"] as const;
const detail = ["detail", "more", "back"] as const;
const scopeActions = ["confirm_scope", "cancel_scope"] as const;
export const callbackActions = {
  work_view_v1: [...navigation, ...detail],
  work_action_v1: [...DecisionSchema.options, ...scopeActions],
  route_review_v1: ["approve_route", "reject_route"],
  owner_binding_v1: ["confirm_binding", "reject_binding", "confirm_revocation", "reject_revocation"],
} as const;
export type CallbackKind = keyof typeof callbackActions;
// The only fields a client can echo. Resolve the action from the server-side nonce record.
export const CallbackSchema = z.object({
  kind: z.enum(["work_view_v1", "work_action_v1", "route_review_v1", "owner_binding_v1"]),
  token: z.string().regex(/^[a-zA-Z0-9_-]{32,40}$/),
}).strict();
const card = z.object({
  cardRef: ref, actorScope: ref, accountRef: ref, generation: GenerationSchema,
  conversationRef: ref, messageRef: ref,
  cardRevision: revision, expiresAt: time, nonceHash: digest,
}).strict();
const once = card.extend({ sourceRef: ref, expectedRevision: revision, requestId: ref, consumedAt: time.nullable() });
// Only a read may be retried. A fresh request must go through the original domain's review.
export const alertRecovery = {
  transient: { retry: true, next: "retry_read", canConfirmScope: true },
  throttled: { retry: true, next: "retry_read", canConfirmScope: true },
  forbidden: { retry: false, next: "request_access", canConfirmScope: false },
  withdrawn: { retry: false, next: "invalidate", canConfirmScope: false },
  changed: { retry: false, next: "invalidate", canConfirmScope: false },
  mismatch: { retry: false, next: "deny", canConfirmScope: false },
  unavailable: { retry: false, next: "review_source", canConfirmScope: true },
} as const;
export const AlertScopeSchema = z.object({
  incidentRef: ref, accountRef: ref, generation: GenerationSchema, conversationRef: ref,
  threadRef: ref, originalRef: ref, actorRef: ref, sourceRevision: revision,
  purpose: z.enum(["development", "fulfillment", "manual_close"]),
  operationDigest: digest, expectedCount: revision, expiresAt: time,
}).strict().refine(s => s.purpose === "development" || s.expectedCount > 0, "Empty operation");
export const ActionSchema = z.union([
  card.extend({ kind: z.literal("work_view_v1"), action: z.enum(navigation) }),
  card.extend({ kind: z.literal("work_view_v1"), action: z.enum(detail), sourceRef: ref, displayedRevision: revision }),
  once.extend({ kind: z.literal("work_action_v1"), action: DecisionSchema }),
  once.extend({
    kind: z.literal("work_action_v1"), action: z.enum(scopeActions), scope: AlertScopeSchema,
    reason: z.enum(["transient", "throttled", "unavailable"]),
    attempts: revision.min(1).max(limits.sourceReadAttempts), execution: z.literal("not_started"),
  }).refine(a => a.accountRef === a.scope.accountRef && a.generation === a.scope.generation
    && a.actorScope === a.scope.actorRef && a.sourceRef === a.scope.incidentRef
    && alertRecovery[a.reason].canConfirmScope && a.expectedRevision === a.scope.sourceRevision
    && (!alertRecovery[a.reason].retry || a.attempts === limits.sourceReadAttempts)
    && a.expiresAt <= a.scope.expiresAt, "Alert scope mismatch"),
  once.extend({ kind: z.literal("route_review_v1"), action: z.enum(callbackActions.route_review_v1), approvalRef: ref }),
  once.extend({ kind: z.literal("owner_binding_v1"), action: z.enum(callbackActions.owner_binding_v1), approvalRef: ref }),
]);

export type Account = z.infer<typeof AccountSchema>;
export type Origin = z.infer<typeof OriginSchema>;
export type WorkRef = z.infer<typeof WorkSchema>;
export type Target = z.infer<typeof TargetSchema>;
export type Route = z.infer<typeof RouteSchema>;
export type Delivery = z.infer<typeof DeliverySchema>;
export type Action = z.infer<typeof ActionSchema>;
export type OwnerBindingRecord = z.infer<typeof OwnerBindingSchema>;
