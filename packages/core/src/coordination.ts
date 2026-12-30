import { z } from "zod";
import {
  AudienceSchema, bindingIdentity, CapabilitiesSchema, DecisionSchema,
  DeliveryStateSchema, FactSchema, GenerationSchema as generation, HealthSchema, limits,
  ProviderSchema, RefSchema as ref, RevisionSchema as revision, SourceKindSchema,
  TargetKindSchema, TeamSummarySchema, TemplateSchema, TimestampSchema as time, TriggerSchema,
} from "./coordination-model.js";

export * from "./coordination-model.js";
export type * from "./coordination-services.js";

export const errorStatus = {
  invalid_input: 400, unauthenticated: 401, scope_denied: 403, unavailable: 404,
  stale_revision: 409, ambiguous_target: 409, key_conflict: 409, expired: 410,
  unsupported: 422, unsafe_content: 422, throttled: 429, source_unavailable: 503,
} as const;
export type ErrorCode = keyof typeof errorStatus;
export const ErrorSchema = z.object({
  code: z.enum(Object.keys(errorStatus) as [ErrorCode, ...ErrorCode[]]),
  message: z.string().min(1).max(160), traceRef: ref, retryAfterMs: revision.optional(),
}).strict().refine(e => (e.code === "throttled") === (e.retryAfterMs !== undefined));

const label = z.string().trim().min(1).max(96);
const requestId = ref;
const cursor = ref.optional();
const limit = revision.min(1).max(limits.maxPage).default(limits.page);
const paging = { cursor, limit };
const page = <T extends z.ZodTypeAny>(item: T) => z.object({
  items: z.array(item).max(limits.maxPage), cursor, partial: z.boolean(),
}).strict();
const account = z.object({
  accountRef: ref, label, provider: ProviderSchema, health: HealthSchema, generation,
  capabilities: CapabilitiesSchema, blockedReason: label.optional(),
}).strict();
const target = z.object({
  targetRef: ref, label, audience: AudienceSchema, verifiedAt: time.nullable(), disabledReason: label.optional(),
}).strict();
const draft = z.object({
  sourceRef: ref, targetRef: ref, template: TemplateSchema,
  events: z.array(TriggerSchema).nonempty().refine(events => new Set(events).size === events.length),
  scheduleRef: ref,
}).strict();
const preview = z.object({ policyVersion: revision, draft }).strict();
const route = z.object({
  routeRef: ref, revision, sourceRef: ref, targetRef: ref, template: TemplateSchema,
  state: z.enum(["pending", "active", "paused", "rejected", "expired"]),
}).strict();
const routeView = page(route).extend({
  revision, policyVersion: revision, canConfirm: z.boolean(),
  request: z.object({ requestId, routeRef: ref, state: route.shape.state }).strict().optional(),
});
const previewView = z.object({
  previewRef: ref, expiresAt: time, before: draft.nullable(), after: draft,
  blockedFields: z.array(z.enum(["identity", "text", "amount", "link", "attachment", "private_count"])),
  disabledReason: label.optional(),
  sample: z.union([TeamSummarySchema, z.object({ audience: z.enum(["owner", "local"]), template: TemplateSchema }).strict()]),
}).strict().refine(v => v.after.template === "team_summary"
  ? "category" in v.sample : "template" in v.sample && v.sample.template === v.after.template);
const versioned = z.object({ expectedRevision: revision, requestId }).strict();
const binding = z.object({
  accountRef: ref, expectedGeneration: generation, expectedBindingRevision: revision, requestId,
}).strict();
// Challenge secrets are exclusive to the first 201 response. Status and replay views cannot contain one.
const status = z.object({ ...bindingIdentity, requestId: requestId.optional() }).strict();
const candidate = { candidateRef: ref, check: z.string().regex(/^[A-Z0-9]{6,10}$/), expiresAt: time };
const waiting = { next: z.literal("wait"), approvalRef: ref, via: z.literal("trusted_dm"), expiresAt: time };
const bindingView = z.discriminatedUnion("state", [
  status.extend({ state: z.enum(["unbound", "expired", "rejected", "revoked"]), next: z.enum(["challenge", "unavailable"]) }),
  status.extend({ state: z.literal("challenged"), next: z.literal("pair"), challengeRef: ref, expiresAt: time }),
  status.extend({ state: z.literal("candidate"), next: z.enum(["confirm", "unavailable"]), ...candidate }),
  status.extend({ state: z.literal("pending_confirmation"), ...candidate, ...waiting }),
  status.extend({ state: z.enum(["active", "suspended"]), next: z.enum(["revoke", "unavailable"]), bindingRef: ref }),
  status.extend({ state: z.literal("pending_revocation"), bindingRef: ref, ...waiting }),
]);
const challengeView = z.object({
  ...bindingIdentity, state: z.literal("challenged"), requestId, challengeRef: ref, expiresAt: time,
  code: z.string().regex(/^[A-Za-z0-9_-]{32}$/),
}).strict();
const pending = z.object({
  ...bindingIdentity, requestId, approvalRef: ref, expiresAt: time, via: z.literal("trusted_dm"),
}).strict();
const confirmation = pending.extend({ state: z.literal("pending_confirmation") });
const revocation = pending.extend({ state: z.literal("pending_revocation") });
const decision = versioned.extend({
  action: DecisionSchema, preset: z.union([z.literal(30), z.literal(120), z.literal(1440)]).optional(),
}).refine(v => (v.action === "remind") === (v.preset !== undefined));
const visibleWork = z.object({
  workRef: ref, source: SourceKindSchema, revision, title: label, owner: z.enum(["me", "other", "unassigned"]),
  updatedAt: time, factState: FactSchema, next: label, actions: z.array(DecisionSchema), stale: z.boolean(),
}).strict().refine(v => !v.stale || !v.actions.length);
const workPage = page(visibleWork).extend({
  asOf: time, count: revision, issues: z.array(z.object({ source: SourceKindSchema, reason: label }).strict()),
});
const delivery = z.object({
  deliveryRef: ref, targetRef: ref, revision, state: DeliveryStateSchema, attempt: revision,
  blockedReason: label.optional(), next: label, canReconcile: z.boolean(),
}).strict();
const receipt = z.object({ receiptRef: ref, requestId, revision, state: z.enum(["recorded", "pending", "unknown"]) }).strict();

const management = "/v1/management/coordination";
const runtime = "/v1/coordination";
const get = <I extends z.ZodTypeAny, O extends z.ZodTypeAny>(path: string, input: I, output: O) =>
  ({ method: "GET", path, ifMatch: false, status: 200, input, output } as const);
const configure = <I extends z.ZodTypeAny, O extends z.ZodTypeAny>(
  path: string, status: 200 | 201 | 202, input: I, output: O,
) => ({ method: "POST", path: management + path, ifMatch: true, status, input, output } as const);

// GET inputs are decoded query fields. Path parameters and If-Match never come from the body.
export const coordinationApi = {
  accounts: get(management + "/accounts", z.object({ ...paging, provider: ProviderSchema.optional() }).strict(), page(account)),
  targets: get(management + "/targets", z.object({
    ...paging, accountRef: ref, kind: TargetKindSchema, q: label.optional(),
  }).strict(), page(target)),
  routes: get(management + "/routes", z.object({
    ...paging, sourceRef: ref.optional(), requestId: requestId.optional(),
  }).strict(), routeView),
  previewRoute: configure("/routes/preview", 200, preview, previewView),
  proposeRoute: configure("/routes/proposals", 202, preview.extend({ previewRef: ref, requestId }),
    z.object({ requestId, routeRef: ref, approvalRef: ref, state: z.literal("pending"), expiresAt: time }).strict()),
  pauseRoute: configure("/routes/:ref/pause", 200, versioned,
    z.object({ requestId, routeRef: ref, revision, state: z.literal("paused") }).strict()),
  bindingStatus: get(management + "/owner-bindings/:accountRef",
    z.object({ requestId: requestId.optional() }).strict(), bindingView),
  challenge: { ...configure("/owner-bindings/challenge", 201, binding, challengeView), replay: bindingView },
  confirm: configure("/owner-bindings/confirm", 202, binding.extend({ candidateRef: ref }), confirmation),
  revoke: configure("/owner-bindings/revoke", 202, binding.extend({ bindingRef: ref }), revocation),
  listItems: get(runtime + "/items", z.object({
    ...paging, bucket: z.enum(["decision", "reply", "followup", "verify"]).optional(),
    source: SourceKindSchema.optional(), account: ref.optional(),
  }).strict(), workPage),
  readItem: get(runtime + "/items/:ref", z.object({ targetRef: ref.optional() }).strict(), visibleWork),
  applyDecision: { method: "POST", path: runtime + "/items/:ref/decisions", ifMatch: false, status: 200, input: decision, output: receipt },
  deliveries: get(runtime + "/deliveries", z.object({ ...paging, workRef: ref }).strict(), page(delivery)),
  reconcile: { method: "POST", path: runtime + "/deliveries/:ref/reconcile", ifMatch: false, status: 200, input: versioned, output: delivery },
} as const;

export type Operation = keyof typeof coordinationApi;
export type Input<K extends Operation> = z.output<(typeof coordinationApi)[K]["input"]>;
export type Output<K extends Operation> = z.output<(typeof coordinationApi)[K]["output"]>;
