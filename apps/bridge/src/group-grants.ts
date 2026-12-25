import type { AppConfig, GroupPolicy, TemporaryAgentGrant } from "@codebridge/core";
import { CapabilityCatalog, privateDatabase, type CatalogItem } from "./catalog.js";
import { groupSourceDigest } from "@codebridge/policy";

export type GrantEntry = {
  capabilityId: string;
  approvedVersion: string;
  approvedDigest: string;
  approvedEpoch: number;
  confirm: "none" | "requester" | "owner" | "designated_approver";
  approvers?: string[];
  proposalTtlSec: number;
  readOnly: boolean;
};
export interface GroupGrantRecord {
  platform: "feishu";
  appId: string;
  chatId: string;
  environment: string;
  grantVersion: number;
  writeEnabled: boolean;
  defaultCapabilities: GrantEntry[];
  userAllows: Record<string, GrantEntry[]>;
  userDenies: Record<string, string[]>;
  updatedAt: number;
  updatedBy: string;
  migrated?: boolean;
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
    this.db.exec(`CREATE TABLE IF NOT EXISTS temporary_agents(
      appId TEXT NOT NULL, chatId TEXT NOT NULL, userId TEXT NOT NULL, grantedBy TEXT NOT NULL,
      expiresAt INTEGER NOT NULL, revokedAt INTEGER, grantId TEXT NOT NULL, senderName TEXT NOT NULL,
      PRIMARY KEY(appId,chatId,userId))`);
  }

  activeTemporary(chat: string) {
    return this.db.prepare("SELECT userId, grantedBy, expiresAt FROM temporary_agents WHERE appId=? AND chatId=? AND revokedAt IS NULL AND expiresAt>?")
      .all(this.appId, chat, Date.now()).map(row => ({ id:String(row.userId), grantedBy:String(row.grantedBy), expiresAt:Number(row.expiresAt) }));
  }

  temporary(chat: string, user: string): TemporaryAgentGrant | undefined {
    const row = this.db.prepare(`SELECT appId, grantId, grantedBy, expiresAt, senderName FROM temporary_agents
      WHERE appId=? AND chatId=? AND userId=? AND revokedAt IS NULL AND expiresAt>?`)
      .get(this.appId, chat, user, Date.now());
    if (row) return { appId: this.appId, grantId: String(row.grantId), grantedBy: String(row.grantedBy),
      expiresAt: Number(row.expiresAt), senderName: String(row.senderName) };
  }

  activateTemporary(chat: string, user: string, grant: TemporaryAgentGrant) {
    if (!/^oc_\w+$/.test(chat) || grant.appId !== this.appId || !/^ou_\w+$/.test(user) ||
        user === grant.grantedBy || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= Date.now())
      throw Error("Invalid temporary grant");
    this.db.prepare(`INSERT OR REPLACE INTO temporary_agents
      (appId, chatId, userId, grantedBy, expiresAt, revokedAt, grantId, senderName) VALUES(?,?,?,?,?,NULL,?,?)`)
      .run(this.appId, chat, user, grant.grantedBy, grant.expiresAt, grant.grantId, grant.senderName);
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
    if (row) return JSON.parse(String(row.body));
  }
  list(): GroupGrantRecord[] {
    return this.db
      .prepare("SELECT body FROM grants WHERE app=?")
      .all(this.appId)
      .map((row) => JSON.parse(String(row.body)));
  }
  save(grant: GroupGrantRecord, actor: string) {
    if (!actor || grant.appId !== this.appId || grant.platform !== "feishu" || !/^oc_[\w]+$/.test(grant.chatId))
      throw Error("Invalid grant scope");
    return this.transaction(() => {
      if ((this.read(grant.chatId)?.grantVersion ?? 0) !== grant.grantVersion)
        throw Error("Grant version conflict");
      const next = { ...grant, grantVersion: grant.grantVersion + 1, updatedBy: actor, updatedAt: Date.now() };
      this.db
        .prepare("INSERT OR REPLACE INTO grants VALUES(?,?,?,?)")
        .run(this.appId, next.chatId, next.grantVersion, JSON.stringify(next));
      this.db
        .prepare("INSERT INTO changes(app,chat,actor,at,version,body) VALUES(?,?,?,?,?,?)")
        .run(this.appId, next.chatId, actor, next.updatedAt, next.grantVersion, JSON.stringify(next));
      return next;
    });
  }
  revoke(chat: string, user?: string, actor = "local", pause = false) {
    const row = this.read(chat);
    if (!row) throw Error("Unknown group");
    if (user) {
      if (!/^ou_\w+$/.test(user)) throw Error("Invalid user");
      delete row.userAllows[user];
      row.userDenies[user] = ["*"];
    } else {
      row.writeEnabled = false;
      if (!pause) {
        row.defaultCapabilities = [];
        row.userAllows = {};
        row.userDenies = {};
      }
    }
    return this.transaction(() => {
      if (!pause) this.revokeTemporary(chat, user);
      return this.save(row, actor);
    });
  }
  depart(chat: string, users: string[]) {
    const row = this.read(chat);
    if (!row) return;
    for (const id of users) {
      delete row.userAllows[id];
      const approvals = allEntries(row)
        .filter((b) => b.approvers?.includes(id))
        .map((b) => b.capabilityId);
      if (approvals.length) row.userDenies[id] = [...new Set([...(row.userDenies[id] ?? []), ...approvals])];
    }
    this.transaction(() => {
      for (const user of users) this.revokeTemporary(chat, user);
      this.save(row, "departure");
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
      defaultCapabilities: [],
      userAllows: {},
      userDenies: {},
      updatedAt: 0,
      updatedBy: "",
    };
  }
  find(g: GroupGrantRecord, b: GrantEntry, snapshot = new Map<string, CatalogItem | undefined>()) {
    if (!snapshot.has(b.capabilityId)) snapshot.set(b.capabilityId, this.catalog.get(b.capabilityId));
    const x = snapshot.get(b.capabilityId);
    if (
      !x ||
      x.manifest.visibility !== "group" ||
      x.digest !== b.approvedDigest ||
      x.manifest.version !== b.approvedVersion ||
      x.epoch !== b.approvedEpoch ||
      !x.manifest.environments.includes(g.environment)
    )
      return;
    if (
      b.readOnly
        ? !x.manifest.supportedPhases.includes("inspect")
        : !x.manifest.allowedConfirmations.includes(b.confirm) || b.confirm === "none" || !x.manifest.sideEffects
    )
      return;
    return x;
  }
  version(g: GroupGrantRecord) {
    const snapshot = new Map<string, CatalogItem | undefined>();
    return groupSourceDigest([g, allEntries(g).map((b) => this.find(g, b, snapshot)?.digest ?? null)]);
  }
  policy(g: GroupGrantRecord): GroupPolicy {
    return {
      platform: "feishu",
      chatId: g.chatId,
      environment: g.environment,
      version: g.grantVersion,
      writeEnabled: g.writeEnabled,
      allow: { default: [], users: Object.fromEntries(Object.keys(g.userAllows).map((id) => [id, []])) },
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
    const denies = g.userDenies[actor] ?? [];
    for (const b of [...g.defaultCapabilities, ...(g.userAllows[actor] ?? [])]) {
      const id = b.capabilityId;
      if (denies.includes("*") || denies.includes(id)) continue;
      const item = this.find(g, b, snapshot);
      if (!item) continue;
      const readOnly = b.readOnly || !g.writeEnabled;
      if (readOnly && !item.manifest.supportedPhases.includes("inspect")) continue;
      result.set(id, {
        id,
        revision: b.approvedVersion,
        confirm: b.confirm,
        approvers: b.approvers,
        proposalTtlSec: b.proposalTtlSec,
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
        next.writeEnabled = false;
      } else
        for (const u of targets) {
          delete next.userAllows[u];
          next.userDenies[u] = ["*"];
        }
    } else if (/恢复默认|跟.*一样/.test(text) && targets.length) {
      for (const u of targets) {
        delete next.userAllows[u];
        delete next.userDenies[u];
      }
    } else if (/恢复.*写|开启.*写/.test(text) && existing && !targets.length) {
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
          if (existing && allEntries(next).some((e) => !e.readOnly)) throw Error("Writing paused");
          next.writeEnabled = true;
        }
        if (designated || !targets.length || (mixed && !m.sideEffects))
          next.defaultCapabilities = put(next.defaultCapabilities, entry);
        else {
          if (mixed && m.sideEffects) {
            next.defaultCapabilities = next.defaultCapabilities.filter((e) => e.capabilityId !== m.id);
            if (m.supportedPhases.includes("inspect")) next.defaultCapabilities.push(grantEntry(x, true));
            for (const u of Object.keys(next.userAllows))
              next.userAllows[u] = next.userAllows[u]!.filter((e) => e.capabilityId !== m.id);
          }
          for (const u of targets) next.userAllows[u] = put(next.userAllows[u] ?? [], entry);
        }
      }
    }
    return next;
  }
}
