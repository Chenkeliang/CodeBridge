import { createHash } from "node:crypto";
import type { CatalogItem } from "./catalog.js";
import type { GrantEntry, GroupGrantRecord, ReadLease } from "./group-grants.js";

const durations = { "1h": 3_600_000, "10h": 36_000_000, "7d": 604_800_000 } as const;

export function readDurationMs(value: unknown) {
  if (value === "once" || value === "permanent") return value;
  if (value === "1h" || value === "10h" || value === "7d") return durations[value];
  throw Error("Invalid read duration");
}

export function validLeaseDuration(ms: number) {
  return Object.values(durations).some(duration => duration === ms);
}

export function accessDelivery(value: unknown) {
  if (value === undefined || value === "auto") return "auto" as const;
  if (value === "dm") return "dm" as const;
  throw Error("Invalid access request delivery");
}

export type CatalogSnapshot = ReadonlyMap<string, CatalogItem | undefined>;
export type ReadMode = "allow" | "ask_owner" | "deny";
export type WriteMode = "ask_requester_group" | "ask_requester_dm" | "ask_owner_dm" | "ask_designated_dm" | "deny";
export interface ResolvedToolPolicy {
  capabilityId: string;
  item: CatalogItem;
  read: ReadMode;
  write: WriteMode;
  readSource?: "member" | "default" | "lease";
  writeBinding?: GrantEntry;
  isOwnerException?: boolean;
}

export interface MemberContext {
  ownerId?: string;
  isOwner?: boolean;
  temporaryAgent?: boolean;
}

function denied(g: GroupGrantRecord, actor: string, id: string) {
  const entries = g.userDenies[actor] ?? [];
  return entries.includes("*") || entries.includes(id);
}

// A matching long-term binding, even if stale, is not a reason to request
// another path to that tool. The operator must review the original grant.
export function mayHoldReadLease(g: GroupGrantRecord, actor: string, id: string) {
  const profile = g.agents?.[actor];
  return !denied(g, actor, id) && (!profile || profile.allowRequestableReads === true)
    && !g.userAllows[actor]?.some(entry => entry.capabilityId === id)
    && (profile !== undefined || !g.defaultCapabilities.some(entry => entry.capabilityId === id));
}

export function matchesPin(g: GroupGrantRecord, item: CatalogItem, pin: GrantEntry | ReadLease) {
  const m = item.manifest;
  return m.id === pin.capabilityId && m.visibility === "group" && m.environments.includes(g.environment)
    && pin.approvedDigest === item.digest && pin.approvedVersion === m.version && pin.approvedEpoch === item.epoch;
}

export function validBinding(g: GroupGrantRecord, item: CatalogItem, b: GrantEntry) {
  // A legacy timed draft can never be interpreted as a permanent grant.
  if ("expiresAt" in b || !matchesPin(g, item, b)) return false;
  const m = item.manifest;
  if (b.readOnly) return m.supportedPhases.includes("inspect");
  return b.readOnly === false && m.sideEffects && b.confirm !== "none" && m.allowedConfirmations.includes(b.confirm)
    && (b.confirm !== "designated_approver" || !!b.approvers?.length);
}

function ownerPath(g: GroupGrantRecord, item: CatalogItem) {
  const m = item.manifest;
  if (!m.sideEffects || m.processingRequest?.start !== "message" ||
      !m.allowedConfirmations.includes("owner") || !m.supportedPhases.includes("inspect")) return;
  return g.ownerWriteRequests?.find(b => !b.readOnly && b.confirm === "owner" && validBinding(g, item, b));
}

export function canEnableWrite(g: GroupGrantRecord, catalog: CatalogSnapshot) {
  const usable = (b: GrantEntry) => {
    const item = catalog.get(b.capabilityId);
    return !!item && !b.readOnly && validBinding(g, item, b);
  };
  return g.defaultCapabilities.some(usable) ||
    Object.entries(g.userAllows).some(([actor, entries]) =>
      entries.some(b => !denied(g, actor, b.capabilityId) && usable(b))) ||
    !!g.ownerWriteRequests?.some(b => {
      const item = catalog.get(b.capabilityId);
      return !!item && !!ownerPath(g, item);
    });
}

function writeMode(item: CatalogItem, b: GrantEntry): WriteMode {
  if (b.confirm === "owner") return "ask_owner_dm";
  if (b.confirm === "designated_approver") return "ask_designated_dm";
  if (b.confirm !== "requester") return "deny";
  return item.manifest.processingRequest?.requesterDelivery === "group" && !item.manifest.requirePrivatePreview
    ? "ask_requester_group" : "ask_requester_dm";
}

/** The caller supplies a verified catalog snapshot, time and native identity facts. */
export function resolveMemberPolicy(
  g: GroupGrantRecord, catalog: CatalogSnapshot, actor: string, now: number, identity: MemberContext = {},
): Map<string, ResolvedToolPolicy> {
  const result = new Map<string, ResolvedToolPolicy>();
  const profile = g.agents?.[actor];
  const mayRequest = actor !== "" && !identity.isOwner && actor !== identity.ownerId && !identity.temporaryAgent;
  const personal = new Map((g.userAllows[actor] ?? []).map(b => [b.capabilityId, b]));
  const defaults = new Map((profile ? [] : g.defaultCapabilities).map(b => [b.capabilityId, b]));
  for (const [id, item] of catalog) {
    if (!item || item.manifest.id !== id || item.manifest.visibility !== "group" ||
        !item.manifest.environments.includes(g.environment)) continue;
    const tool: ResolvedToolPolicy = { capabilityId: id, item, read: "deny", write: "deny" };
    result.set(id, tool);
    if (denied(g, actor, id)) continue;
    const member = personal.get(id), fallback = defaults.get(id);
    const b = member ?? fallback;
    const inspect = item.manifest.supportedPhases.includes("inspect");
    if (b && validBinding(g, item, b)) {
      if (inspect) {
        tool.read = "allow";
        tool.readSource = personal.has(id) ? "member" : "default";
      }
      if (g.writeEnabled) {
        const write = b.readOnly ? ownerPath(g, item) : b;
        if (write) {
          tool.writeBinding = write;
          tool.write = writeMode(item, write);
          if (b.readOnly) tool.isOwnerException = true;
        }
      }
    }
    // A stale override cannot reveal group write access. An independently pinned
    // read-only default remains available without turning it into a write request.
    if (member && !tool.readSource && fallback?.readOnly && validBinding(g, item, fallback)) {
      tool.read = "allow";
      tool.readSource = "default";
    }
    if (!inspect || !mayHoldReadLease(g, actor, id)) continue;
    const lease = g.readLeases?.[actor]?.find(x => Number.isSafeInteger(x.expiresAt) && x.expiresAt > now
      && Number.isSafeInteger(x.grantedAt) && x.grantedAt <= now && !!x.grantedBy && matchesPin(g, item, x));
    if (lease) {
      tool.read = "allow";
      tool.readSource = "lease";
    } else if (mayRequest &&
        g.requestableReads?.some(x => x.readOnly && validBinding(g, item, x))) {
      tool.read = "ask_owner";
    }
  }
  return result;
}

type ProposalScope = { kind: "management"; grantHash: string } |
  (MemberContext & { kind: "access" | "operation"; actor: string; capabilityId: string; now: number });

/** A management draft keeps its group CAS. A business decision binds only the relevant rights. */
export function proposalScopeHash(g: GroupGrantRecord, catalog: CatalogSnapshot, proposal: ProposalScope) {
  const fields: unknown[] = [proposal.kind, g.appId, g.chatId, g.environment];
  if (proposal.kind === "management") {
    fields.push(g.grantVersion, proposal.grantHash);
  } else {
    const { actor, capabilityId: id, ownerId } = proposal;
    const policy = resolveMemberPolicy(g, catalog, actor, proposal.now, proposal).get(id);
    fields.push(actor, id, policy?.item.manifest.version, policy?.item.digest, policy?.item.epoch);
    if (proposal.kind === "access") {
      fields.push(ownerId, policy?.read);
    } else {
      const binding = policy?.writeBinding;
      fields.push(g.writeEnabled, policy?.read, policy?.write, !!policy?.isOwnerException,
        binding?.proposalTtlSec, binding?.confirm);
      if (policy?.write === "ask_owner_dm") fields.push(ownerId, !!ownerId && denied(g, ownerId, id));
      if (policy?.write === "ask_designated_dm") fields.push(
        [...(binding?.approvers ?? [])].sort().map(person => [person, denied(g, person, id)]),
      );
    }
  }
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export type ReviewKey = { chat: string; actor: string; source: string; capabilityId: string } &
  ({ kind: "access" } | { kind: "operation"; objectHash: string });
export type ReviewRecord = ReviewKey & { state: string; expires: number; declinedAt?: number };

export function reviewCoolingDown(declinedAt: number | undefined, now: number) {
  return declinedAt !== undefined && now < declinedAt + 600_000;
}

export function checkReviewConflict(rows: Iterable<ReviewRecord>, request: ReviewKey, now: number) {
  let open = 0, pending = false, cooling = false;
  for (const row of rows) {
    if (row.chat !== request.chat) continue;
    if (row.source === request.source) return "replay";
    if (row.actor !== request.actor) continue;
    const active = row.state === "pending" && row.expires > now;
    if (active) open++;
    if (row.capabilityId !== request.capabilityId || row.kind !== request.kind) continue;
    if (row.kind === "operation" && request.kind === "operation" && row.objectHash !== request.objectHash) continue;
    if (active) pending = true;
    if (reviewCoolingDown(row.declinedAt, now)) cooling = true;
  }
  if (pending) return "pending";
  if (cooling) return "cooldown";
  if (open >= 5) return "limit";
}
