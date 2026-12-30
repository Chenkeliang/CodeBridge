import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  CapabilitiesSchema, coordinationApi, limits, OwnerBindingSchema, RefSchema, TargetSchema,
  type Account, type CoordinationServices, type Deadline, type ErrorCode, type Input,
  type Output, type OwnerBindingRecord, type Result, type Scope, type Target,
} from "@codebridge/core/coordination";
import { directoryRef, type Installation } from "./delivery-facts.js";

type Directory = CoordinationServices["directory"];
type VerifiedTarget = Extract<Awaited<ReturnType<Directory["resolve"]>>, { ok: true }>["value"];
type Contact = Omit<Target, "targetRef" | "accountRef" | "generation"> & {
  label: string;
  actorRef: string;
  expiresAt: number;
  membershipCurrent: boolean;
  bindingRef?: string;
};

// The existing verified Feishu owner is independent of a Telegram owner-inbox receipt.
interface FeishuOwner {
  provider: "feishu";
  purpose: "owner_inbox";
  state: "active";
  installation: string;
  generation: number;
  accountRef: string;
  botRef: string;
  bindingRef: string;
  userRef: string;
  dmRef: string;
}

// Read by trusted code from the credential-free capability and policy sources. Never request data.
export interface DirectoryEvidence {
  installation: string;
  accountRef: string;
  generation: number;
  verifiedAt: number;
  expiresAt: number;
  policyVersion: number;
  capabilities: Partial<Record<keyof Account["capabilities"], "yes" | "no">>;
  partial: boolean;
  contacts: readonly Contact[];
  owner?: OwnerBindingRecord | FeishuOwner;
}

const fail = (s: Scope, code: ErrorCode): Result<never> => ({
  ok: false, code, retryClass: code === "source_unavailable" ? "read" : "never", traceRef: s.traceRef,
});
const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const capabilityKeys = CapabilitiesSchema.keyof().options;
const validUntil = (expires: number, now: number) => Number.isSafeInteger(expires) && expires > now;

function currentEvidence(row: Installation, evidence: DirectoryEvidence | undefined, now: number) {
  if (row.status !== "active" || !row.botRef || !evidence ||
      evidence.installation !== row.installation || evidence.accountRef !== row.accountRef ||
      evidence.generation !== row.generation || !Number.isSafeInteger(evidence.policyVersion) ||
      evidence.policyVersion < 0 || !Number.isSafeInteger(evidence.verifiedAt) || evidence.verifiedAt < 0 ||
      evidence.verifiedAt > now || !validUntil(evidence.expiresAt, now)) return;
  return evidence;
}

function describe(row: Installation, source?: DirectoryEvidence): Account {
  const { provider, slot, status, installation, accountRef, generation } = row;
  const capabilities = CapabilitiesSchema.parse(Object.fromEntries(capabilityKeys.map(key => {
    const value = source?.capabilities[key] ?? "unknown";
    return [key, { value, reason: value === "unknown" ? "unverified" : "installation_check" }];
  })));
  return { provider, slot, status, installation, accountRef, generation, capabilities, verifiedAt: source?.verifiedAt ?? null };
}

function allowed(row: Installation, e: DirectoryEvidence, c: Contact, scope: Scope, now: number) {
  if (c.actorRef !== scope.actorRef || c.membershipCurrent !== true || !validUntil(c.expiresAt, now)) return false;
  if (row.slot !== "telegram" && row.slot !== "feishu") {
    // Private transports only. A paired reply address alone never enables proactive delivery.
    return c.kind === "owner" && !!row.pairRef && c.bindingRef === row.pairRef;
  }
  if (c.kind === "owner") {
    const b = e.owner;
    if (!b || b.provider !== row.provider || b.purpose !== "owner_inbox" || b.state !== "active" ||
        !RefSchema.safeParse(b.bindingRef).success ||
        (b.provider === "telegram" && !OwnerBindingSchema.safeParse(b).success)) return false;
    return b.installation === row.installation && b.accountRef === row.accountRef && b.generation === row.generation
      && b.botRef === row.botRef && b.bindingRef === c.bindingRef && b.dmRef === c.destinationRef && b.userRef === c.actorRef;
  }
  return c.visibility === "team" && (c.kind === "group" || (c.kind === "origin" && !!c.topicRef));
}

function candidates(row: Installation, e: DirectoryEvidence, scope: Scope, now: number) {
  let partial = e.partial !== false;
  const contacts = (e.capabilities.send === "yes" ? e.contacts : []).flatMap(c => {
    if (!c || typeof c.label !== "string" || !c.label.trim() || c.label.length > 96 ||
        (c.kind === "group" && c.visibility !== "team")) {
      partial = true;
      return [];
    }
    if (!allowed(row, e, c, scope, now)) return [];
    const { kind, visibility, authorizationRef, membershipPolicy, destinationRef, topicRef } = c;
    const { accountRef, generation } = row;
    const targetRef = directoryRef("target", accountRef, generation, c.actorRef, kind, destinationRef,
      topicRef ?? "", visibility, membershipPolicy, authorizationRef, c.bindingRef ?? "", e.policyVersion);
    const target = TargetSchema.safeParse({ targetRef, accountRef, generation, kind, visibility, authorizationRef,
      membershipPolicy, destinationRef, topicRef });
    if (!target.success) { partial = true; return []; }
    return [{ target: target.data, label: c.label }];
  });
  return { contacts, partial };
}

/** No network, registration, dispatch or pairing. A new read is mandatory even for a previously resolved target. */
export class DeliveryDirectory implements Directory {
  private readonly cursorKey = randomBytes(32);
  constructor(private readonly options: {
    host: string;
    isMaintenance: () => boolean;
    installations: () => readonly Installation[];
    evidence: (accountRef: string) => DirectoryEvidence | undefined;
    now?: () => number;
  }) {}

  private read<T>(s: Scope, deadline: Deadline, permission: "browse" | "deliver",
    fn: (rows: readonly Installation[], now: number) => Result<T>): Result<T> {
    if (s.installation !== this.options.host || !s.actorRef || !s.permissions.includes(permission) ||
        !(permission === "browse" ? s.trust === "local" && s.role === "controller" :
          s.trust === "internal" && s.role === "service")) return fail(s, "scope_denied");
    const now = this.options.now ?? Date.now;
    const expired = () => deadline.signal.aborted || !validUntil(deadline.expiresAt, now());
    if (expired()) return fail(s, "expired");
    try {
      if (this.options.isMaintenance()) return fail(s, "source_unavailable");
      const rows = this.options.installations();
      const result = fn(rows, now());
      return expired() ? fail(s, "expired") : result;
    } catch {
      return fail(s, "source_unavailable");
    }
  }

  private page<T extends { label: string }>(s: Scope, at: number, input: { limit: number; cursor?: string },
    items: T[], partial: boolean): Result<{ items: T[]; cursor?: string; partial: boolean }> {
    const { cursor, ...filter } = input;
    const scope = directoryRef(s.installation, s.accountRef, s.generation, s.actorRef, JSON.stringify(filter),
      JSON.stringify(items), String(partial));
    const sign = (offset: number, expires: number) => {
      const base = offset + "_" + expires;
      return base + "_" + createHmac("sha256", this.cursorKey).update(scope + base).digest("hex");
    };
    let from = 0;
    if (cursor) {
      const [offset, expires] = cursor.split("_").map(Number);
      const expected = Buffer.from(sign(offset, expires));
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(expires) ||
          Buffer.byteLength(cursor) !== expected.length || !timingSafeEqual(Buffer.from(cursor), expected))
        return fail(s, "stale_revision");
      if (expires <= at) return fail(s, "expired");
      from = offset;
    }
    const to = from + input.limit;
    return ok({ items: items.slice(from, to), partial,
      ...(to < items.length ? { cursor: sign(to, at + limits.cursorMs) } : {}) });
  }

  async enumerate(s: Scope, deadline: Deadline, filter: Partial<Input<"accounts">> = {}): Promise<Result<Output<"accounts">>> {
    return this.read(s, deadline, "browse", (rows, now) => {
      const parsed = coordinationApi.accounts.input.safeParse(filter);
      if (!parsed.success) return fail(s, "invalid_input");
      let partial = false;
      const items = rows.filter(r => !parsed.data.provider || r.provider === parsed.data.provider).map(r => {
        const duplicate = rows.filter(x => x.installation === r.installation || x.slot === r.slot).length !== 1;
        let evidence: DirectoryEvidence | undefined;
        try {
          if (!duplicate && r.status === "active") evidence = currentEvidence(r, this.options.evidence(r.accountRef), now);
        } catch { partial = true; }
        if (duplicate) partial = true;
        return { accountRef: r.accountRef, label: r.label, provider: r.provider, generation: r.generation,
          health: duplicate ? "unknown" as const : r.status, capabilities: describe(r, evidence).capabilities,
          blockedReason: duplicate ? "ambiguous_target" : !evidence ? "unverified" : undefined };
      });
      return this.page(s, now, parsed.data, items, partial);
    });
  }

  private select(s: Scope, rows: readonly Installation[], now: number, generation: number) {
    const row = rows.find(x => x.accountRef === s.accountRef);
    if (!row) return fail(s, "unavailable");
    if (rows.filter(x => x.installation === row.installation || x.slot === row.slot).length !== 1)
      return fail(s, "ambiguous_target");
    if (row.status !== "active") return fail(s, "unavailable");
    if (row.generation !== generation || generation !== s.generation) return fail(s, "stale_revision");
    const evidence = currentEvidence(row, this.options.evidence(row.accountRef), now);
    if (!evidence) return fail(s, "source_unavailable");
    const { contacts, partial } = candidates(row, evidence, s, now);
    const seen = new Set<string>();
    for (const { target } of contacts) {
      const key = directoryRef(target.kind, target.destinationRef, target.topicRef ?? "");
      if (seen.has(key)) return fail(s, "ambiguous_target");
      seen.add(key);
    }
    return ok({ row, evidence, contacts, partial });
  }

  async listTargets(s: Scope, deadline: Deadline, filter: Input<"targets">): Promise<Result<Output<"targets">>> {
    return this.read(s, deadline, "browse", (rows, now) => {
      const parsed = coordinationApi.targets.input.safeParse(filter);
      if (!parsed.success) return fail(s, "invalid_input");
      const { accountRef, kind, q } = parsed.data;
      if (s.accountRef !== accountRef) return fail(s, "scope_denied");
      const selected = this.select(s, rows, now, s.generation);
      if (!selected.ok) return selected;
      const { evidence, contacts } = selected.value;
      const items = contacts.filter(x => x.target.kind === kind && (!q || x.label.includes(q)))
        .map(x => ({ targetRef: x.target.targetRef, audience: x.target.visibility, label: x.label, verifiedAt: evidence.verifiedAt }));
      return this.page(s, now, parsed.data, items, selected.value.partial);
    });
  }

  async resolve(s: Scope, deadline: Deadline, targetRef: string, generation: number, policyVersion: number): Promise<Result<VerifiedTarget>> {
    return this.read(s, deadline, "deliver", (rows, now) => {
      const selected = this.select(s, rows, now, generation);
      if (!selected.ok) return selected;
      const { row, evidence, contacts } = selected.value;
      if (selected.value.partial) return fail(s, "source_unavailable");
      if (evidence.policyVersion !== policyVersion) return fail(s, "stale_revision");
      const match = contacts.find(c => c.target.targetRef === targetRef);
      if (!match) return fail(s, "unavailable");
      return ok({ ...match.target, account: describe(row, evidence), policyVersion } as VerifiedTarget);
    });
  }

  revalidate(s: Scope, deadline: Deadline, previous: VerifiedTarget): Promise<Result<VerifiedTarget>> {
    return this.resolve(s, deadline, previous.targetRef, previous.generation, previous.policyVersion);
  }
}
