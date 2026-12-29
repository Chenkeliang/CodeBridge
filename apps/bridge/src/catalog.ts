import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import type { DatabaseSync as Sqlite } from "node:sqlite";
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
import { parse } from "yaml";
import { Ajv } from "ajv";
import { CapabilityPackageSchema, type CapabilityPackage, type GroupTool } from "@codebridge/core";
import { groupSourceDigest } from "@codebridge/policy";

export type CatalogItem = {
  dir: string;
  manifest: CapabilityPackage;
  digest: string;
  skill: string;
  tool: GroupTool;
  epoch: number;
};
type Row = {
  id: string;
  version: string;
  dir: string;
  digest: string;
  epoch: number;
  status: string;
  visibility: string;
  risk: string;
  name: string;
};
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function secure(file: string, mode: number) {
  const stat = fs.lstatSync(file);
  if (
    fs.realpathSync(file) !== file ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o7777) !== mode ||
    !(mode === 0o700 ? stat.isDirectory() : stat.isFile() && stat.nlink === 1 && stat.size <= 1048576)
  )
    throw Error("Unsafe path or permissions: " + path.basename(file));
}
export function privateDatabase(root: string, name: string, { readOnly = false } = {}) {
  if (!readOnly) fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = fs.realpathSync(root);
  const st = fs.statSync(dir);
  if (st.uid !== process.getuid?.() || st.mode & 0o022) throw Error("Unsafe data directory");
  const file = path.join(dir, name);
  if (!readOnly && !fs.existsSync(file)) fs.closeSync(fs.openSync(file, "wx", 0o600));
  secureDatabase(file);
  const db = new DatabaseSync(file, { readOnly });
  db.exec(readOnly ? "PRAGMA trusted_schema=OFF" :
    "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF");
  return db;
}
function secureDatabase(file: string) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.() || st.mode & 0o077)
    throw Error("Unsafe database file");
}

const reviewedSchemas = new Set<string>();
export function computePackageDigest(directory: string): CatalogItem {
  const dir = path.resolve(directory);
  secure(dir, 0o700);
  const entries = new Map<string, Buffer>();
  function walk(parent: string, depth: number) {
    if (depth > 12) throw Error("Package nesting limit");
    for (const name of fs.readdirSync(parent).sort()) {
      const f = path.join(parent, name);
      if (fs.lstatSync(f).isDirectory()) {
        if (parent === dir && name !== "assets") throw Error("Unexpected package directory");
        secure(f, 0o700);
        walk(f, depth + 1);
      } else {
        if (entries.size >= 66) throw Error("Package file limit");
        secure(f, 0o600);
        entries.set(path.relative(dir, f), fs.readFileSync(f));
      }
    }
  }
  walk(dir, 0);
  const yaml = entries.get("capability.yaml"),
    doc = entries.get("SKILL.md");
  if (!yaml || !doc || doc.length > 32768 || !doc.toString().trim())
    throw Error("Expected capability.yaml and SKILL.md");
  const parsed = CapabilityPackageSchema.safeParse(parse(yaml.toString(), { maxAliasCount: 0 }));
  if (!parsed.success)
    throw Error("Invalid capability manifest: " + parsed.error.issues.map((x) => x.path.join(".")).join(","));
  const m = parsed.data;
  const schemaHash = groupSourceDigest(m.inputSchema);
  if (!reviewedSchemas.has(schemaHash)) {
    new Ajv({ strict: true, ownProperties: true }).compile(m.inputSchema);
    if (reviewedSchemas.size >= 128) reviewedSchemas.clear();
    reviewedSchemas.add(schemaHash);
  }
  const adapter = m.adapter;
  if (entries.size !== adapter.assets.length + 2) throw Error("Declare every asset");
  const assets = [...adapter.assets].sort().map((asset) => {
    const bytes = entries.get(asset);
    if (!bytes) throw Error("Missing declared asset");
    return [path.join(dir, asset), sha(bytes)];
  });
  let endpoint: GroupTool["endpoint"];
  if (adapter.kind === "cli" || adapter.kind === "mcp") {
    const stat = fs.lstatSync(adapter.command);
    if (
      !stat.isFile() ||
      fs.realpathSync(adapter.command) !== adapter.command ||
      stat.mode & 0o022 ||
      ![0, process.getuid?.()].includes(stat.uid)
    )
      throw Error("Unsafe executable");
    fs.accessSync(adapter.command, fs.constants.X_OK);
    endpoint = {
      command: adapter.command,
      timeoutMs: adapter.timeoutMs,
      sha256: sha(fs.readFileSync(adapter.command)),
    };
  } else endpoint = { url: adapter.url, timeoutMs: adapter.timeoutMs, authSecretRef: adapter.authSecretRef };
  const digest = groupSourceDigest({ manifest: m, skill: sha(doc), assets, endpoint });
  const tool: GroupTool = {
    endpoint,
    revision: m.version,
    environments: m.environments,
    enabled: true,
    inputSchema: m.inputSchema,
    risk: m.risk,
    side_effects: m.sideEffects,
    allowedConfirmations: m.allowedConfirmations,
    supportedPhases: m.supportedPhases,
    privatePreview: m.requirePrivatePreview,
  };
  return { dir, digest, tool, manifest: m, skill: doc.toString(), epoch: 0 };
}

export class CapabilityCatalog {
  private db: Sqlite;
  constructor(root: string) {
    this.db = privateDatabase(root, "catalog.sqlite");
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS packages(id TEXT PRIMARY KEY,version TEXT,dir TEXT,digest TEXT,status TEXT,epoch INTEGER,visibility TEXT,risk TEXT,name TEXT,approved INTEGER); CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY,at INTEGER,chat TEXT,action TEXT,detail TEXT)",
    );
  }
  close() {
    this.db.close();
  }
  audit(action: string, chat: string, detail: unknown) {
    const value = JSON.stringify(detail, (k, v) =>
      /secret|authorization|token|cookie|password|privatePreview/i.test(k) ? "[redacted]" : v,
    );
    this.db
      .prepare("INSERT INTO audit(at,chat,action,detail) VALUES(?,?,?,?)")
      .run(Date.now(), chat, action, value);
  }
  recentEvents(appId: string) {
    return this.db
      .prepare(
        "SELECT DISTINCT action FROM audit WHERE seq IN (SELECT seq FROM audit ORDER BY seq DESC LIMIT 2000) AND at>? AND json_extract(detail,'$.appId')=?",
      )
      .all(Date.now() - 86400000, appId)
      .map((row) => String(row.action));
  }
  history(chat?: string, limit = 50) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw Error("Invalid audit limit");
    return this.db
      .prepare("SELECT * FROM audit WHERE (? IS NULL OR chat=?) ORDER BY seq DESC LIMIT ?")
      .all(chat ?? null, chat ?? null, limit)
      .map((x) => ({ ...x, action: String(x.action), detail: JSON.parse(String(x.detail)) }));
  }
  publish(dir: string, approvedDigest: string) {
    const item = computePackageDigest(dir),
      m = item.manifest;
    if (approvedDigest !== item.digest) throw Error("Package changed since review");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "INSERT INTO packages VALUES(?,?,?,?, 'published',1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,dir=excluded.dir,digest=excluded.digest,status='published',epoch=packages.epoch+1,visibility=excluded.visibility,risk=excluded.risk,name=excluded.name,approved=excluded.approved",
        )
        .run(m.id, m.version, item.dir, item.digest, m.visibility, m.risk, m.displayName, Date.now());
      this.audit("publish", "", { id: m.id, version: m.version, digest: item.digest });
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
  disable(id: string) {
    if (!this.db.prepare("UPDATE packages SET status='disabled',epoch=epoch+1 WHERE id=?").run(id).changes)
      throw Error("Unknown capability");
    this.audit("disable", "", { id });
  }
  private check(row: Row) {
    if (row.status !== "published") return;
    try {
      const v = computePackageDigest(row.dir);
      if (v.digest === row.digest && v.manifest.id === row.id) return { ...v, epoch: row.epoch };
    } catch {
      /* Missing and malformed packages both lose approval. */
    }
    if (
      this.db
        .prepare("UPDATE packages SET status='stale',epoch=epoch+1 WHERE id=? AND epoch=?")
        .run(row.id, row.epoch).changes
    )
      this.audit("stale", "", { id: row.id });
  }
  get(id: string) {
    const row = this.db.prepare("SELECT * FROM packages WHERE id=?").get(id) as Row | undefined;
    return row && this.check(row);
  }
  list() {
    return (this.db.prepare("SELECT * FROM packages ORDER BY id").all() as Row[]).map((row) => {
      const item = this.check(row);
      return { ...row, status: row.status === "published" && !item ? "stale" : row.status, item };
    });
  }
}
