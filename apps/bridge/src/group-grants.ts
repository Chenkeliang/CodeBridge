import type { AppConfig, GroupPolicy, TemporaryAgentGrant } from "@codebridge/core";
import { accessDelivery, validLeaseDuration, canEnableWrite, mayHoldReadLease, resolveMemberPolicy, validBinding } from "./group-policy-eval.js";
import { CapabilityCatalog, privateDatabase, type CatalogItem } from "./catalog.js";
import { groupSourceDigest, type CapabilityDefinition } from "@codebridge/policy";

export function catalogCapability(item: CatalogItem): CapabilityDefinition {
  const { manifest: { id, adapter }, tool } = item;
  const ref = adapter.kind === "http" ? adapter.url :
    adapter.kind === "mcp" ? adapter.command + "#" + adapter.tool : adapter.command;
  return { ...tool, id, adapter: "group-" + adapter.kind,
    source: { kind: adapter.kind, ref, revision: tool.revision } };
}

export type GrantEntry = {
  capabilityId: string;
  approvedVersion: string;
  approvedDigest: string;
  approvedEpoch: number;
  confirm: "none" | "requester" | "designated_approver" | "owner";
  approvers?: string[];
  proposalTtlSec: number;
  readOnly: boolean;
};

export type ReadLease = Pick<GrantEntry, "capabilityId" | "approvedVersion" | "approvedDigest" | "approvedEpoch"> & {
  grantedBy: string;
  grantedAt: number;
  expiresAt: number;
};

export interface GroupGrantRecord {
  platform: "feishu";
  appId: string;
  chatId: string;
  environment: string;
  grantVersion: number;
  writeEnabled: boolean;
  defaultCapabilities: GrantEntry[];
  accessRequestDelivery?: "auto" | "dm";
  requestableReads?: GrantEntry[];
  ownerWriteRequests?: GrantEntry[];
  userAllows: Record<string, GrantEntry[]>;
  agents?: Record<string, { name: string; model?: string; allowRequestableReads?: boolean }>;
  userDenies: Record<string, string[]>;
  readLeases?: Record<string, ReadLease[]>;
  updatedAt: number;
  updatedBy: string;
  migrated?: boolean;
}

function cleanGrant(g: GroupGrantRecord) {
  return {
    ...g,
    accessRequestDelivery: accessDelivery(g.accessRequestDelivery),
    defaultCapabilities: g.defaultCapabilities.filter(b => !("expiresAt" in b)),
    userAllows: Object.fromEntries(Object.entries(g.userAllows).map(([id, entries]) =>
      [id, entries.filter(b => !("expiresAt" in b))])),
  };
}

function decodeGrant(raw: string): GroupGrantRecord {
  const stored: Omit<GroupGrantRecord,"userAllows"> & {userAllows: Record<string,(GrantEntry & {expiresAt?:number})[]>} = JSON.parse(raw);
  const g = cleanGrant(stored);
  const now = Date.now();
  for (const [actor, entries] of Object.entries(stored.userAllows)) {
    for (const entry of entries) {
      const { expiresAt, capabilityId, approvedVersion, approvedEpoch, approvedDigest } = entry;
      if (expiresAt === undefined || !Number.isSafeInteger(expiresAt) || expiresAt <= now ||
          entry.readOnly !== true || entry.confirm !== "none" || !mayHoldReadLease(g, actor, capabilityId) ||
          g.readLeases?.[actor]?.some(l => l.capabilityId === capabilityId)) continue;
      // Historical rows have no reliable issuer or approval time. Preserve only
      // their original expiry and pins, without attributing them to a later editor.
      ((g.readLeases ??= {})[actor] ??= []).push({ capabilityId, approvedVersion, approvedEpoch,
        approvedDigest, grantedAt: 0, grantedBy: "legacy", expiresAt });
    }
  }
  return g;
}
function leaseInScope(g: GroupGrantRecord, actor: string, lease: ReadLease) {
  return mayHoldReadLease(g, actor, lease.capabilityId) && g.requestableReads?.some(b =>
    b.readOnly && b.capabilityId === lease.capabilityId && b.approvedVersion === lease.approvedVersion &&
    b.approvedDigest === lease.approvedDigest && b.approvedEpoch === lease.approvedEpoch);
}

export function memberEntries(g: GroupGrantRecord, actor: string) {
  const direct = g.userAllows[actor] ?? [];
  return g.agents?.[actor] ? direct : [...g.defaultCapabilities, ...direct];
}
export function allEntries(g: GroupGrantRecord) {
  return [...g.defaultCapabilities, ...Object.values(g.userAllows).flat()];
}

export class GroupGrantStore {
  private db: ReturnType<typeof privateDatabase>;
  constructor(
    root: string,
    readonly appId: string,
  ) {
    this.db = privateDatabase(root, "group-grants.sqlite");
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS decisions(app, chat, proposal, actor, decision, at, PRIMARY KEY(app,chat,proposal))",
    );
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS grants(app TEXT, chat TEXT, version INTEGER, body TEXT, PRIMARY KEY(app,chat)); CREATE TABLE IF NOT EXISTS changes(seq INTEGER PRIMARY KEY, app TEXT,chat TEXT,actor TEXT,at INTEGER,version INTEGER,body TEXT)",
    );
    this.transaction(() => {
      const columns = this.db.prepare("PRAGMA table_info(temporary_agents)").all();
      const fields = "appId,chatId,userId,grantedBy,expiresAt,revokedAt,grantId,senderName";
      const names = columns.map(c => c.name).join(",");
      const expiry = columns.find(c=>c.name==="expiresAt");
      const keys = columns.filter(c => c.pk).sort((a,b) => Number(a.pk)-Number(b.pk)).map(c => c.name).join(",");
      if (names === fields + ",scope,topicId" && keys === "appId,chatId,userId,scope,topicId" && expiry?.notnull===0 && columns.filter(c=>c.name==="scope" || c.name==="topicId").every(c=>c.notnull===1)) return;
      if (columns.length && (names !== fields || keys !== "appId,chatId,userId" || expiry?.notnull!==1))
        throw Error("Unexpected temporary_agents schema");
      this.db.exec(`CREATE TABLE scoped_agents(
        appId TEXT NOT NULL, chatId TEXT NOT NULL, userId TEXT NOT NULL, grantedBy TEXT NOT NULL,
        expiresAt INTEGER CHECK(expiresAt IS NULL OR (typeof(expiresAt)='integer' AND expiresAt BETWEEN 1 AND 9007199254740991)),
        revokedAt INTEGER, grantId TEXT NOT NULL, senderName TEXT NOT NULL,
        scope TEXT NOT NULL, topicId TEXT NOT NULL,
        CHECK((scope='chat' AND topicId='') OR (scope='topic' AND length(trim(topicId))>0)),
        PRIMARY KEY(appId,chatId,userId,scope,topicId))`);
      if (columns.length) {
        this.db.exec(`INSERT INTO scoped_agents SELECT ${fields},'chat','' FROM temporary_agents`);
        const mismatch = this.db.prepare(`SELECT (SELECT count(*) FROM temporary_agents) !=
          (SELECT count(*) FROM scoped_agents WHERE scope='chat' AND topicId='') OR
          EXISTS(SELECT ${fields} FROM temporary_agents EXCEPT SELECT ${fields} FROM scoped_agents) AS bad`).get();
        if (mismatch?.bad) throw Error("Temporary grant migration mismatch");
        this.db.exec("DROP TABLE temporary_agents");
      }
      this.db.exec("ALTER TABLE scoped_agents RENAME TO temporary_agents");
    });
  }

  temporaryChats() {
    return this.db.prepare(`SELECT DISTINCT chatId FROM temporary_agents WHERE appId=? AND revokedAt IS NULL
      AND (expiresAt IS NULL OR expiresAt>?)`).all(this.appId,Date.now()).map(row => String(row.chatId));
  }

  activeTemporary(chat: string) {
    return this.db.prepare(`SELECT userId,grantedBy,expiresAt,grantId,scope,topicId FROM temporary_agents
      WHERE appId=? AND chatId=? AND revokedAt IS NULL AND (expiresAt IS NULL OR expiresAt>?)`)
      .all(this.appId, chat, Date.now()).map(row => ({
        id:String(row.userId), grantedBy:String(row.grantedBy), expiresAt:row.expiresAt===null ? null : Number(row.expiresAt),
        grantId:String(row.grantId), scope:row.scope as "chat"|"topic", topicId:String(row.topicId),
      }));
  }

  hasAnyTemporary(chat:string,user:string) {
    return !!this.db.prepare(`SELECT 1 FROM temporary_agents WHERE appId=? AND chatId=? AND userId=?
      AND revokedAt IS NULL AND (expiresAt IS NULL OR expiresAt>?) LIMIT 1`).get(this.appId,chat,user,Date.now());
  }

  temporary(chat: string, user: string, topicId: string, nowMs = Date.now()): TemporaryAgentGrant | undefined {
    const row = this.db.prepare(`SELECT appId, grantId, grantedBy, expiresAt, senderName, scope, topicId FROM temporary_agents
      WHERE appId=? AND chatId=? AND userId=? AND revokedAt IS NULL AND (expiresAt IS NULL OR expiresAt>?)
      AND scope=? AND topicId=?`)
      .get(this.appId, chat, user, nowMs, topicId ? "topic":"chat", topicId);
    if (row) return { appId: this.appId, grantId: String(row.grantId), grantedBy: String(row.grantedBy),
      scope:row.scope as "chat"|"topic", topicId:String(row.topicId),
      expiresAt: row.expiresAt===null ? null : Number(row.expiresAt), senderName: String(row.senderName) };
  }

  activateTemporary(chat: string, user: string, grant: TemporaryAgentGrant) {
    if (this.read(chat)?.agents?.[user]) throw Error("受限助手与个人临时授权不能并存");
    if (!/^oc_\w+$/.test(chat) || grant.appId !== this.appId || !/^ou_\w+$/.test(user) ||
        user === grant.grantedBy || (grant.expiresAt !== null && (!Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= Date.now())) ||
        (grant.scope===undefined) !== (grant.topicId===undefined) || (grant.expiresAt===null && !grant.scope))
      throw Error("Invalid temporary grant");
    this.db.prepare(`INSERT OR REPLACE INTO temporary_agents
      (appId,chatId,userId,grantedBy,expiresAt,revokedAt,grantId,senderName,scope,topicId) VALUES(?,?,?,?,?,NULL,?,?,?,?)`)
      .run(this.appId,chat,user,grant.grantedBy,grant.expiresAt,grant.grantId,grant.senderName,grant.scope??"chat",grant.topicId??"");
  }

  revokePosition(chat:string,user:string,scope:string,topicId:string,grantId:string) {
    return this.db.prepare(`UPDATE temporary_agents SET revokedAt=? WHERE appId=? AND chatId=? AND userId=?
      AND scope=? AND topicId=? AND grantId=? AND revokedAt IS NULL AND (expiresAt IS NULL OR expiresAt>?)`)
      .run(Date.now(),this.appId,chat,user,scope,topicId,grantId,Date.now()).changes===1;
  }

  revokeTemporary(chat: string, user?: string) {
    this.db.prepare(`UPDATE temporary_agents SET revokedAt=? WHERE appId=? AND chatId=? AND revokedAt IS NULL
      AND (? IS NULL OR userId=? OR grantedBy=?)`).run(Date.now(), this.appId, chat, user ?? null, user ?? null, user ?? null);
  }
  // Keep local decisions, grants and their pending receipts in the same SQLite transaction.
  private writing = false;
  transaction<T>(fn: () => T): T {
    if (this.writing) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.writing = true;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.writing = false;
    }
  }

  proposals<T>(legacy: () => Record<string, T>) {
    this.db.exec("CREATE TABLE IF NOT EXISTS proposal_journal(app TEXT PRIMARY KEY, body TEXT NOT NULL)");
    const read = (): Record<string, T> => {
      const row = this.db.prepare("SELECT body FROM proposal_journal WHERE app=?").get(this.appId);
      if (!row) throw Error("Missing proposal journal");
      return JSON.parse(String(row.body));
    };
    const write = (rows: Record<string, T>) => {
      this.db.prepare("INSERT OR REPLACE INTO proposal_journal VALUES(?,?)").run(this.appId, JSON.stringify(rows));
    };
    this.transaction(() => {
      if (!this.db.prepare("SELECT 1 FROM proposal_journal WHERE app=?").get(this.appId)) {
        // The pre-migration JSON file had no application namespace. Never import it twice.
        write(this.db.prepare("SELECT 1 FROM proposal_journal LIMIT 1").get() ? {} : legacy());
      }
    });
    return {
      read,
      write,
      update: (mutate: (rows: Record<string, T>) => Record<string, T>) =>
        this.transaction(() => {
          const next = mutate(read());
          write(next);
          return next;
        }),
    };
  }

  experiences() {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='proposal_journal'").get())
      return [];
    const records = this.db
      .prepare(
        `SELECT json_extract(value,'$.experience.signature') as signature,
      json_extract(value,'$.experience.capability') as capability,
      json_extract(value,'$.experience.version') as version,
      count(*) as occurrences, max(json_extract(value,'$.experience.verifiedAt')) as lastVerified
      FROM proposal_journal, json_each(proposal_journal.body) WHERE app=?
        AND json_extract(value,'$.state')='verified' AND json_type(value,'$.experience')='object'
      GROUP BY signature,capability,version ORDER BY occurrences DESC`,
      )
      .all(this.appId);
    return records.map((x) => ({
      signature: String(x.signature),
      capability: String(x.capability),
      version: String(x.version),
      occurrences: Number(x.occurrences),
      lastVerified: Number(x.lastVerified),
    }));
  }

  trustedDecision(chat:string,id:string) {
    return !!this.db.prepare("SELECT 1 FROM decisions WHERE app=? AND chat=? AND proposal=? AND decision='trusted_granted'")
      .get(this.appId,chat,id);
  }

  hasDecision(chat: string, id: string) {
    return !!this.db
      .prepare("SELECT 1 FROM decisions WHERE app=? AND chat=? AND proposal=?")
      .get(this.appId, chat, id);
  }

  close() {
    this.db.close();
  }
  claim(chat: string, id: string, actor: string, decision: string) {
    return (
      this.db
        .prepare("INSERT OR IGNORE INTO decisions VALUES(?,?,?,?,?,?)")
        .run(this.appId, chat, id, actor, decision, Date.now()).changes === 1
    );
  }
  read(chat: string): GroupGrantRecord | undefined {
    const row = this.db.prepare("SELECT body FROM grants WHERE app=? AND chat=?").get(this.appId, chat);
    if (row) return decodeGrant(String(row.body));
  }
  list(): GroupGrantRecord[] {
    return this.db.prepare("SELECT body FROM grants WHERE app=?").all(this.appId)
      .map(row => decodeGrant(String(row.body)));
  }

  private persist(next: GroupGrantRecord, actor: string, at: number) {
    const body = JSON.stringify(next);
    this.db.prepare("INSERT OR REPLACE INTO grants VALUES(?,?,?,?)")
      .run(this.appId, next.chatId, next.grantVersion, body);
    this.db.prepare("INSERT INTO changes(app,chat,actor,at,version,body) VALUES(?,?,?,?,?,?)")
      .run(this.appId, next.chatId, actor, at, next.grantVersion, body);
    return next;
  }

  grantReadLease(chat: string, user: string, lease: ReadLease, expectedVersion: number) {
    return this.transaction(() => {
      const g = this.read(chat);
      if (!g || g.grantVersion !== expectedVersion) throw Error("Grant version conflict");
      const at = Date.now();
      if (!/^ou_\w+$/.test(user) || !/^ou_\w+$/.test(lease.grantedBy) || lease.grantedBy === user ||
          !Number.isSafeInteger(lease.grantedAt) || lease.grantedAt > at ||
          !Number.isSafeInteger(lease.expiresAt) || lease.expiresAt <= at ||
          !validLeaseDuration(lease.expiresAt - lease.grantedAt) ||
          g.readLeases?.[user]?.some(l => l.capabilityId === lease.capabilityId && l.grantedAt >= lease.grantedAt) ||
          this.hasAnyTemporary(chat, user) || !leaseInScope(g, user, lease))
        throw Error("Invalid read lease");
      const leases = g.readLeases ??= {};
      leases[user] = [...(leases[user] ?? []).filter(l => l.capabilityId !== lease.capabilityId && l.expiresAt > at), lease];
      return this.persist(g, lease.grantedBy, at);
    });
  }

  revokeReadLease(chat: string, user: string, capabilityId: string, actor: string, grantedAt?: number) {
    return this.transaction(() => {
      const g = this.read(chat);
      const leases = g?.readLeases?.[user];
      if (!g || !leases || !actor) throw Error("Unknown read lease");
      const keep = leases.filter(l => l.capabilityId !== capabilityId ||
        (grantedAt !== undefined && l.grantedAt !== grantedAt));
      if (keep.length === leases.length) throw Error("Read lease changed");
      if (keep.length) g.readLeases![user] = keep;
      else delete g.readLeases![user];
      if (!Object.keys(g.readLeases!).length) delete g.readLeases;
      return this.persist(g, actor, Date.now());
    });
  }

  save(grant: GroupGrantRecord, actor: string, removeFor?: readonly string[] | "all") {
    if (!actor || grant.appId !== this.appId || grant.platform !== "feishu" || !/^oc_[\w]+$/.test(grant.chatId))
      throw Error("Invalid grant scope");
    return this.transaction(() => {
      const live = this.read(grant.chatId);
      if ((live?.grantVersion ?? 0) !== grant.grantVersion) throw Error("Grant version conflict");
      for (const id of Object.keys(grant.agents ?? {})) {
        if (this.hasAnyTemporary(grant.chatId, id)) throw Error("请先收回成员的个人临时授权");
      }
      const at = Date.now();
      // Management drafts carry a configuration version, not a lease revision. Merge
      // only current tickets under the same lock so an old draft cannot resurrect one.
      const next = cleanGrant({ ...grant, grantVersion: grant.grantVersion + 1, updatedBy: actor, updatedAt: at });
      if (next.agents && !Object.keys(next.agents).length) delete next.agents;
      const leases = live ? live.readLeases : next.readLeases;
      delete next.readLeases;
      for (const [user, list] of Object.entries(leases ?? {})) {
        if (removeFor === "all" || removeFor?.includes(user)) continue;
        const keep = list.filter(l => {
          if (l.expiresAt <= at) return false;
          if (leaseInScope(next, user, l)) return true;
          // Older groups did not have a request list. Preserve an existing ticket
          // across unrelated edits, never after a scope removal or a group reset.
          return l.grantedBy === "legacy" && l.grantedAt === 0 &&
            !live?.requestableReads?.some(b => b.capabilityId === l.capabilityId) &&
            !next.requestableReads?.some(b => b.capabilityId === l.capabilityId) &&
            grant.readLeases?.[user]?.some(b => b.capabilityId === l.capabilityId) &&
            mayHoldReadLease(next, user, l.capabilityId);
        });
        if (keep.length) (next.readLeases ??= {})[user] = keep;
      }
      return this.persist(next, actor, at);
    });
  }

  private invalidateMemberProposals(chat: string, users?: readonly string[], departure = false) {
    const selected = (actor?: string) => !users || (!!actor && users.includes(actor));
    // Some installations predate the journal. Never initialize it from a revoke.
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='proposal_journal'").get()) return;
    const row = this.db.prepare("SELECT body FROM proposal_journal WHERE app=?").get(this.appId);
    if (!row) return;
    const rows = JSON.parse(String(row.body));
    let changed = false;
    for (const item of Object.values(rows) as Array<{
      chat: string; actor: string; state: string; reviewOwner?: string; accessReview?: { owner: string };
      binding?: { approvers?: string[] }; escalation?: { owner?: string }; targets?: string[];
      targetMember?: string; temporary?: { user: string };
    }>) {
      if (item?.chat !== chat || item.state !== "pending") continue;
      if (selected(item.actor) || selected(item.reviewOwner) || (!departure && selected(item.accessReview?.owner)) ||
          selected(item.escalation?.owner) || item.binding?.approvers?.some(selected) ||
          selected(item.targetMember) || selected(item.temporary?.user) || item.targets?.some(selected)) {
        item.state = "failed";
        changed = true;
      }
    }
    if (changed) this.db.prepare("UPDATE proposal_journal SET body=? WHERE app=?").run(JSON.stringify(rows), this.appId);
  }
  revoke(chat: string, user?: string, actor = "local", pause = false) {
    const row = this.read(chat);
    if (!row) throw Error("Unknown group");
    if (user) {
      if (!/^ou_\w+$/.test(user)) throw Error("Invalid user");
      delete row.userAllows[user];
      delete row.agents?.[user];
      row.userDenies[user] = ["*"];
    } else {
      row.writeEnabled = false;
      if (!pause) {
        row.defaultCapabilities = [];
        row.userAllows = {};
        delete row.requestableReads;
        delete row.ownerWriteRequests;
        delete row.agents;
        row.userDenies = {};
      }
    }
    return this.transaction(() => {
      if (!pause) {
        this.revokeTemporary(chat, user);
        this.invalidateMemberProposals(chat, user ? [user] : undefined);
      }
      return this.save(row, actor, pause ? undefined : user ? [user] : "all");
    });
  }
  depart(chat: string, users: string[]) {
    const row = this.read(chat);
    if (!row) return this.transaction(()=>{
      for (const user of users) this.revokeTemporary(chat,user);
      this.invalidateMemberProposals(chat,users,true);
    });
    for (const id of users) {
      delete row.userAllows[id];
      delete row.agents?.[id];
      const approvals = allEntries(row)
        .filter((b) => b.approvers?.includes(id))
        .map((b) => b.capabilityId);
      if (approvals.length) row.userDenies[id] = [...new Set([...(row.userDenies[id] ?? []), ...approvals])];
    }
    this.transaction(() => {
      for (const user of users) this.revokeTemporary(chat, user);
      this.invalidateMemberProposals(chat, users, true);
      this.save(row, "departure", users);
    });
  }
}

export function grantEntry(
  item: CatalogItem,
  readOnly = false,
  approvers?: string[],
  mode?: GrantEntry["confirm"],
): GrantEntry {
  const m = item.manifest;
  const confirm = readOnly ? "none" : (mode ?? m.defaultConfirmation);
  if (!readOnly && !m.allowedConfirmations.includes(confirm)) throw Error("Unsupported confirmation mode");
  if (
    m.visibility !== "group" ||
    (readOnly && !m.supportedPhases.includes("inspect")) ||
    (confirm === "designated_approver" && !approvers?.length)
  )
    throw Error("Unsupported grant");
  return {
    capabilityId: m.id,
    approvedVersion: m.version,
    approvedDigest: item.digest,
    approvedEpoch: item.epoch,
    confirm,
    approvers,
    proposalTtlSec: m.proposalTtlSec,
    readOnly: readOnly || !m.sideEffects,
  };
}

export class GroupDirectory {
  readonly catalog: CapabilityCatalog;
  readonly grants: GroupGrantStore;
  constructor(dir: string, app: string) {
    this.catalog = new CapabilityCatalog(dir);
    this.grants = new GroupGrantStore(dir, app);
  }
  close() {
    this.grants.close();
    this.catalog.close();
  }
  blank(chat: string, environment = "local"): GroupGrantRecord {
    return {
      platform: "feishu",
      appId: this.grants.appId,
      chatId: chat,
      environment,
      grantVersion: 0,
      writeEnabled: false,
      accessRequestDelivery: "auto",
      defaultCapabilities: [],
      userAllows: {},
      userDenies: {},
      updatedAt: 0,
      updatedBy: "",
    };
  }
  find(g: GroupGrantRecord, b: GrantEntry, snapshot = new Map<string, CatalogItem | undefined>()) {
    if (!snapshot.has(b.capabilityId)) snapshot.set(b.capabilityId, this.catalog.get(b.capabilityId));
    const item = snapshot.get(b.capabilityId);
    return item && validBinding(g, item, b) ? item : undefined;
  }

  // The store is the only I/O boundary. Pass the evaluator only the requested IDs.
  snapshot(ids: Iterable<string>, cache = new Map<string, CatalogItem | undefined>()) {
    const items = new Map<string, CatalogItem | undefined>();
    for (const id of ids) {
      if (!cache.has(id)) cache.set(id, this.catalog.get(id));
      items.set(id, cache.get(id));
    }
    return items;
  }

  canEnableWrite(g: GroupGrantRecord) {
    const entries = [...allEntries(g), ...(g.ownerWriteRequests ?? [])];
    return canEnableWrite(g, this.snapshot(entries.map(x => x.capabilityId)));
  }

  version(g: GroupGrantRecord) {
    const snapshot = new Map<string, CatalogItem | undefined>();
    const { readLeases: _leases, ...config } = g;
    const pins = [...allEntries(g), ...(g.requestableReads ?? []), ...(g.ownerWriteRequests ?? [])];
    return groupSourceDigest([config, pins.map(b => this.find(g, b, snapshot)?.digest ?? null)]);
  }
  policy(g: GroupGrantRecord): GroupPolicy {
    return {
      platform: "feishu",
      chatId: g.chatId,
      environment: g.environment,
      version: g.grantVersion,
      writeEnabled: g.writeEnabled,
      allow: { default: [], users: Object.fromEntries([...new Set([...Object.keys(g.userAllows), ...Object.keys(g.readLeases ?? {})])].map(id => [id, []])) },
      deny: { users: g.userDenies },
      skills: [],
    };
  }
  effective(g: GroupGrantRecord, actor: string, snapshot = new Map<string, CatalogItem | undefined>()) {
    const result = new Map<
      string,
      {
        id: string;
        revision: string;
        confirm: GrantEntry["confirm"];
        approvers?: string[];
        proposalTtlSec: number;
        readOnly: boolean;
      }
    >();
    const entries = memberEntries(g, actor);
    const ids = [...entries, ...(g.readLeases?.[actor] ?? [])].map(b => b.capabilityId);
    const catalog = this.snapshot(ids, snapshot);
    const policies = resolveMemberPolicy(g, catalog, actor, Date.now());
    for (const [id, tool] of policies) {
      if (tool.read !== "allow" && tool.write === "deny") continue;
      // The legacy binding view must never expose an exception as standing write access.
      const readOnly = tool.write === "deny" || !!tool.isOwnerException;
      const b = tool.readSource === "lease" ? undefined :
        tool.readSource === "default" ? g.defaultCapabilities.find(x => x.capabilityId === id) :
        (g.userAllows[actor] ?? []).find(x => x.capabilityId === id) ?? tool.writeBinding;
      result.set(id, {
        id,
        revision: tool.item.manifest.version,
        confirm: b?.confirm ?? "none",
        approvers: b?.approvers,
        proposalTtlSec: b?.proposalTtlSec ?? tool.item.manifest.proposalTtlSec,
        readOnly,
      });
    }
    return result;
  }
  describe(privateChat: boolean) {
    const rows = this.catalog
      .list()
      .flatMap((r) => (r.item && (privateChat || r.visibility === "group") ? [r.item.manifest] : []));
    return (
      rows.map((m) => [m.displayName, ...m.aliases].join(" / ") + " — " + m.summary).join("\n") ||
      "没有可展示的已上架能力。"
    );
  }
  plan(chat: string, text: string, targets: string[], config: AppConfig) {
    const existing = this.grants.read(chat);
    if (
      config.access?.feishuGrants?.some((g) => g.chatId === chat) ||
      (!existing && config.access?.groupPolicies?.some((g) => g.chatId === chat))
    )
      throw Error("Migrate the legacy policy first");
    const next = existing ?? this.blank(chat);
    if (/不|禁止|别开|[?？]/.test(text.replace(/不能修(?:复)?/g, ""))) throw Error("Ambiguous request");
    if (/暂停.*写|关闭.*写/.test(text)) {
      if (!existing || targets.length) throw Error("Unknown group");
      next.writeEnabled = false;
    } else if (/撤销|收回/.test(text)) {
      if (!existing) throw Error("Unknown group");
      if (!targets.length) {
        if (!/全群|所有|全部/.test(text)) throw Error("Missing recipient");
        next.defaultCapabilities = [];
        next.userAllows = {};
        delete next.readLeases;
        delete next.ownerWriteRequests;
        delete next.requestableReads;
        delete next.agents;
        next.writeEnabled = false;
      } else
        for (const u of targets) {
          delete next.userAllows[u];
          delete next.readLeases?.[u];
          delete next.agents?.[u];
          next.userDenies[u] = ["*"];
        }
    } else if (targets.some(u => next.agents?.[u])) {
      throw Error("请在工作台编辑或移除受限助手");
    } else if (/恢复默认|跟.*一样/.test(text) && targets.length) {
      for (const u of targets) {
        delete next.userAllows[u];
        delete next.userDenies[u];
      }
    } else if (/恢复.*写|开启.*写/.test(text) && existing && !targets.length) {
      if (!this.canEnableWrite(next)) throw Error("No reviewed write path");
      next.writeEnabled = true;
    } else {
      const items = this.catalog.list().flatMap((r) => (r.item && r.visibility === "group" ? [r.item] : []));
      const labels = items
        .flatMap((item) =>
          [item.manifest.id, item.manifest.displayName, ...item.manifest.aliases].map((name) => ({ name, item })),
        )
        .sort((a, b) => b.name.length - a.name.length);
      const requested: CatalogItem[] = [];
      for (let i = 0; i < text.length; i++) {
        const match = labels.find((l) => text.startsWith(l.name, i));
        if (!match) continue;
        if (labels.some((l) => l.name === match.name && l.item !== match.item))
          throw Error("Ambiguous capability");
        if (!requested.includes(match.item)) requested.push(match.item);
        i += match.name.length - 1;
      }
      if (!requested.length || !/(授权|开通|开放|启用|只读|只查|只能查|权限)/.test(text))
        throw Error("Unknown capability");
      if (!targets.length && !/全员|全群|所有人|本群|这个群/.test(text)) throw Error("Missing recipient");
      const mixed = /其他人|其余人/.test(text);
      const onlyRead = !mixed && /只读|只查|只能查|仅查|不能修/.test(text);
      const designated = /指定审批|指定.*审批人|由.*审批/.test(text);
      if (designated && (!targets.length || mixed || onlyRead || !/全群|全员|所有人/.test(text)))
        throw Error("Missing approvers");
      if (mixed && !/(其他人|其余人)(只能查|只查|仅查|只读)/.test(text)) throw Error("Unclear scope");
      if (mixed && !targets.length) throw Error("Unclear scope");
      if (!existing) {
        const envs = requested[0]!.manifest.environments.filter((e) =>
          requested.every((x) => x.manifest.environments.includes(e)),
        );
        if (envs.length !== 1) throw Error("Ambiguous environment");
        next.environment = envs[0]!;
      }
      const put = (list: GrantEntry[], entry: GrantEntry) => [
        ...list.filter((x) => x.capabilityId !== entry.capabilityId),
        entry,
      ];
      for (const x of requested) {
        const m = x.manifest;
        if (!m.environments.includes(next.environment)) throw Error("Invalid environment");
        const entry = grantEntry(
          x,
          onlyRead,
          designated ? targets : undefined,
          designated
            ? "designated_approver"
            : /所有者确认/.test(text)
              ? "owner"
              : /发起人确认/.test(text)
                ? "requester"
                : undefined,
        );
        if (!entry.readOnly && !next.writeEnabled) {
          if (existing && this.canEnableWrite(next)) throw Error("Writing paused");
          next.writeEnabled = true;
        }
        if (designated || !targets.length || (mixed && !m.sideEffects))
          next.defaultCapabilities = put(next.defaultCapabilities, entry);
        else {
          if (mixed && m.sideEffects) {
            next.defaultCapabilities = next.defaultCapabilities.filter((e) => e.capabilityId !== m.id);
            if (m.supportedPhases.includes("inspect")) next.defaultCapabilities.push(grantEntry(x, true));
            for (const u of Object.keys(next.userAllows).filter(id => !next.agents?.[id]))
              next.userAllows[u] = next.userAllows[u]!.filter((e) => e.capabilityId !== m.id);
          }
          for (const u of targets) next.userAllows[u] = put(next.userAllows[u] ?? [], entry);
        }
      }
    }
    return next;
  }
}
