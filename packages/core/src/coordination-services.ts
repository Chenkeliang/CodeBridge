import type { z } from "zod";
import type {
  Account, Action, AlertScopeSchema, CallbackSchema, CapabilitiesSchema, ErrorCode, Input, Operation,
  Origin, Output, Target, TeamSummarySchema, WorkRef, alertRecovery, coordinationApi,
} from "./coordination.js";

// Opaque trust boundaries. Only the validating adapter may construct a verified input.
// These types do not authenticate incoming JSON or grant access at runtime.
declare const verified: unique symbol;
type Verified<T, K extends string> = Readonly<T> & { readonly [verified]: K };
export type Scope = Verified<{
  installation: string;
  accountRef: string;
  generation: number;
  actorRef: string;
  role: "controller" | "owner" | "member" | "observer" | "service";
  trust: "local" | "native" | "internal";
  permissions: readonly ("browse" | "decide" | "configure" | "review_route" | "review_binding" | "deliver")[];
  traceRef: string;
}, "scope">;
export type Deadline = Readonly<{ expiresAt: number; signal: AbortSignal }>;
export type Result<T> = { ok: true; value: T } | {
  ok: false; code: ErrorCode; retryClass: "never" | "read" | "after" | "reconcile"; traceRef: string;
};
type Call<Args extends unknown[], Value> = (scope: Scope, deadline: Deadline, ...args: Args) => Promise<Result<Value>>;
type VisibleWork = Output<"readItem">;
type BindingView = Output<"bindingStatus">;
type Candidate = { candidateRef: string; bindingRevision: number; check: string; expiresAt: number };
type VerifiedTarget = Verified<Target & { policyVersion: number; account: Account }, "target">;
type VerifiedUpdate = Verified<{
  eventRef: string; userRef: string; dmRef: string; botRef: string; codeDigest: string; receivedAt: number;
}, "telegram_dm">;
type VerifiedClick = Verified<{
  callback: z.infer<typeof CallbackSchema>; action: Action; actorRef: string; receiptRef: string;
}, "click">;
type OwnerClick = VerifiedClick & { action: Extract<Action, { kind: "owner_binding_v1" }> };
type VerifiedProof = Verified<{
  approvalRef: string; proofRef: string; via: "trusted_dm"; decision: "accept" | "reject";
  snapshotDigest: string; bindingRevision: number; expiresAt: number; approvalEpoch: number;
}, "proof">;
type Payload = { audience: "team"; rows: z.infer<typeof TeamSummarySchema>[] }
  | { audience: "owner" | "local"; rows: VisibleWork[] };
type TransportResult =
  | { state: "accepted"; receiptRef: string; surfaceRef?: string }
  | { state: "rejected" | "unsupported" | "unknown" }
  | { state: "throttled"; retryAfterMs: number; unaccepted: true };

export type BindingSnapshot = {
  version: 1; domain: "owner-binding"; purpose: "owner_inbox";
  accountRef: string; installation: string; botRef: string;
  generation: number; bindingEpoch: number; bindingRevision: number; stopSeq: number;
  requestId: string; approvalRef: string; subjectDigest: string; expiresAt: number;
  nonceHash: string; approverRef: string; approvalEpoch: number;
} & ({ op: "bind"; challengeRef: string; candidateRef: string } | { op: "revoke"; bindingRef: string });

export type AlertScope = Readonly<z.infer<typeof AlertScopeSchema>>;
export type AlertRead =
  | { verified: true; sourceRef: string; version: string }
  | { verified: false; reason: keyof typeof alertRecovery; retryAfterMs?: number };
export type SourceRecovery = {
  readOriginal: Call<[scopeToCheck: AlertScope], AlertRead>;
  checkExecution: Call<[scopeToCheck: AlertScope], "not_started" | "running" | "completed" | "unknown">;
  // Success only creates a fresh human review request in the original domain.
  confirmScope: Call<[click: VerifiedClick & { action: Extract<Action, { scope: AlertScope }> }],
    "needs_source_review" | "reconcile_only" | "cancelled">;
};

type Params = {
  pauseRoute: { ref: string }; bindingStatus: { accountRef: string }; readItem: { ref: string };
  applyDecision: { ref: string }; reconcile: { ref: string };
};
export type Request<K extends Operation> = { input: Input<K> }
  & (K extends keyof Params ? { params: Params[K] } : { params?: never })
  & ((typeof coordinationApi)[K]["ifMatch"] extends true
    ? { ifMatch: string } : { ifMatch?: never });
export type Client = { [K in Operation]: Call<[request: Request<K>], K extends "challenge" ? Output<K> | BindingView : Output<K>> };

export interface CoordinationServices {
  directory: {
    listTargets: Call<[filter: Input<"targets">], Output<"targets">>;
    resolve: Call<[targetRef: string, generation: number, policyVersion: number], VerifiedTarget>;
  };
  ownerBinding: {
    status: Call<[accountRef: string, requestId?: string], BindingView>;
    challenge: Call<[request: Input<"challenge">], Output<"challenge"> | BindingView>;
    observeNative: Call<[update: VerifiedUpdate], Candidate>;
    confirm: Call<[request: Input<"confirm">], Output<"confirm">>;
    revoke: Call<[request: Input<"revoke">], Output<"revoke">>;
  };
  bindingProof: {
    verifyNative: Call<[click: OwnerClick], VerifiedProof>;
    verifyLocal: Call<[approvalRef: string], never>;
    settle: Call<[approvalRef: string, proof: VerifiedProof, bindingRev: number], BindingView>;
  };
  observer: {
    observe: Call<[origin: Origin, receiptRef: string], "observed" | "duplicate" | "ignored">;
    lookup: Call<[originRefs: string[], asOf: number], WorkRef[]>;
  };
  assignment: {
    claim: Call<[workRef: string, expectedRevision: number, ownerAccount: string, requestId: string],
      { fence: number } | "held" | "denied">;
    stop: Call<[workRef: string, fence: number], { stopSeq: number }>;
  };
  source: {
    list: Call<[filter: Input<"listItems">], Output<"listItems">>;
    read: Call<[workRef: string, audience: Target["visibility"]], VisibleWork | z.infer<typeof TeamSummarySchema>>;
    decide: Call<[workRef: string, input: Input<"applyDecision">], Output<"applyDecision">>;
  };
  delivery: {
    enqueue: Call<[eventRef: string, routeRef: string, generation: number, projectionHash: string, part: number], { deliveryRef: string }>;
    reconcile: Call<[id: string, input: Input<"reconcile">], Output<"reconcile">>;
  };
  transport: {
    send: Call<[target: VerifiedTarget, payload: Payload, stableKey: string], TransportResult>;
    edit: Call<[surfaceRef: string, desiredRevision: number, view: Payload], TransportResult>;
    readBack: Call<[surfaceRef: string], TransportResult>;
  };
  views: {
    render: Call<[viewRef: string, cursor: string | undefined, rows: Payload, capabilities: z.infer<typeof CapabilitiesSchema>], Payload>;
    // A mutation's expected revision is bound to the server-side action, not supplied by the click.
    handle: Call<[click: VerifiedClick], { toast: string; refresh?: string }>;
  };
  api: Client;
  store: {
    quiesce: Call<[cutoverAt: number], { pendingClaims: number }>;
    hasPendingAcknowledgement: Call<[], boolean>;
    recover: Call<[installation: string], { bindings: number; pending: number; unknown: number }>;
  };
  alert: SourceRecovery;
}
