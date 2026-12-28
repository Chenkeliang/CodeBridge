import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { probeRegisteredAcp } from "@codebridge/backends";
import type { AcpInstanceInfo, BackendProfile, RunRequest } from "@codebridge/core";
import { acpPresets } from "./acp-presets.js";
import { SessionLeaseStore } from "./session-lease.js";

const idFormat = /^acp-[a-z0-9][a-z0-9_-]{0,47}$/;
const digest = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");
const stamp = z.string().regex(/^[0-9a-f]{64}$/);
const clean = z.string().min(1).max(4096).regex(/^[^\x00-\x1f\x7f]+$/);
const definition = z.object({
  agentId: z.string().regex(idFormat), displayName: clean.max(80), cwd: clean,
  command: clean, args: z.array(clean).max(64), previous: stamp.optional(),
  files: z.array(z.object({ file: clean, sha256: stamp, identity: stamp })).min(1),
}).strict();
type Definition = z.infer<typeof definition>;
const evidence = z.object({
  revision: stamp, checkedAt: z.string().datetime(), features: z.array(z.string()), reason: z.string().optional(),
});
type Instance = NonNullable<RunRequest["acpInstance"]>;

function privateDirectory(dir: string) {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
    throw Error("acp_directory_not_private");
  }
  return dir;
}

function readPrivate(file: string): unknown {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.() || stat.size > 256 * 1024) {
    throw Error("acp_record_not_private");
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function save(file: string, value: unknown) {
  const temp = file + "." + randomUUID();
  fs.writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600, flush: true });
  fs.renameSync(temp, file);
}

function fileIdentity(file: string) {
  const stat = fs.statSync(file, { bigint: true });
  if (fs.realpathSync(file) !== file || !stat.isFile()) throw Error("acp_dependency_changed");
  return digest([stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String));
}

async function fingerprint(file: string) {
  const identity = fileIdentity(file);
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  if (identity !== fileIdentity(file)) throw Error("acp_dependency_changed");
  return { file, sha256: hash.digest("hex"), identity };
}

async function verifyFiles(item: Definition) {
  if (fs.realpathSync(item.cwd) !== item.cwd || !fs.statSync(item.cwd).isDirectory() ||
      item.command !== item.files[0]?.file) throw Error("acp_directory_changed");
  fs.accessSync(item.command, fs.constants.X_OK);
  for (const { file, sha256 } of item.files) {
    if ((await fingerprint(file)).sha256 !== sha256) throw Error("acp_dependency_changed");
  }
}

function startup(item: Definition, dir: string) {
  const home = privateDirectory(path.join(dir, "home-" + digest(item)));
  const profile: BackendProfile = { type: "generic-spawn", acpCommand: item.command, acpArgs: item.args, strictModel: true };
  return { profile, env: { HOME: home, PATH: [...new Set([path.dirname(item.command), path.dirname(process.execPath), "/usr/bin", "/bin"])].join(path.delimiter),
    LANG: "en_US.UTF-8", XDG_CONFIG_HOME: path.join(home, ".config"), XDG_DATA_HOME: path.join(home, ".local", "share") } };
}

// This registry belongs exclusively to the Runner. Old releases must not see executable profiles.
// Registration/disable require the local CLI. Remote clients only see metadata and request a handshake.
export class AcpInstances {
  private readonly root: string;
  private readonly probing = new Set<string>();
  constructor(private readonly dataDir: string, private readonly legacy: Record<string, BackendProfile>) {
    this.root = path.join(dataDir, "acp-instances");
  }

  private location(id: string) {
    if (!idFormat.test(id) || Object.hasOwn(this.legacy, id)) throw Error("acp_invalid_or_reserved_id");
    return path.join(this.root, id);
  }

  private read(id: string) {
    const dir = this.location(id);
    privateDirectory(this.root);
    privateDirectory(dir);
    const { item, revision } = z.object({ item: definition, revision: stamp }).strict()
      .parse(readPrivate(path.join(dir, "approved.json")));
    if (item.agentId !== id || digest(item) !== revision) throw Error("acp_revision_mismatch");
    const enabled = !fs.existsSync(path.join(dir, "disabled-" + revision));
    const result = path.join(dir, "probe-" + revision + ".json");
    const probe = enabled && fs.existsSync(result) ? evidence.parse(readPrivate(result)) : undefined;
    if (probe && probe.revision !== revision) throw Error("acp_revision_mismatch");
    const info: AcpInstanceInfo = {
      agentId: id, displayName: item.displayName, cwd: item.cwd, revision, enabled,
      status: !enabled ? "disabled" : !probe ? "unverified" : probe.reason ? "failed" : "ready",
      checkedAt: probe?.checkedAt, reason: probe?.reason, features: probe?.features ?? [], models: [],
    };
    if (enabled) {
      try {
        if (item.files.some(entry => entry.identity !== fileIdentity(entry.file))) throw Error("acp_dependency_changed");
      } catch {
        info.status = "changed";
        info.reason = "acp_dependency_changed";
        info.features = [];
      }
    }
    return { dir, item, info };
  }

  list() {
    if (!fs.existsSync(this.root)) return [];
    return fs.readdirSync(privateDirectory(this.root)).filter(id => idFormat.test(id) && !Object.hasOwn(this.legacy, id)).sort().map(id => {
      try { return this.read(id).info; }
      catch {
        return { agentId: id, displayName: id, revision: "", cwd: "", enabled: false,
          status: "changed", reason: "acp_registration_invalid", features: [], models: [] } satisfies AcpInstanceInfo;
      }
    });
  }

  async register(id: string, name: string, cwd: string, argv: string[], approve?: string, presetId?: string) {
    const dir = this.location(id);
    if (!path.isAbsolute(cwd) || !argv[0] || !path.isAbsolute(argv[0])) throw Error("acp_absolute_path_required");
    const current = fs.existsSync(dir) ? this.read(id).info : undefined;
    if (current?.enabled) throw Error("acp_disable_before_replacing");
    const command = fs.realpathSync(argv[0]);
    const args = argv.slice(1);
    if (args.some(arg => /^--?(?:password|token|api[-_]?key|client[-_]?secret)(?:=|$)/i.test(arg))) {
      throw Error("acp_use_native_authentication");
    }
    const files = [command];
    // Only the exact built-in recipe may treat its fixed subcommand as a literal
    // when a project happens to contain a same-named file or directory.
    const preset = presetId && acpPresets.find(item => item.id===presetId);
    const fixed = preset && JSON.stringify(preset.args) === JSON.stringify(args);
    for (const value of args) {
      if (!fixed && !path.isAbsolute(value) && fs.existsSync(path.join(cwd, value))) throw Error("acp_use_absolute_dependency");
      if (path.isAbsolute(value)) files.push(value);
    }
    const item = definition.parse({ agentId: id, displayName: name, cwd: fs.realpathSync(cwd), command,
      args, previous: current?.revision, files: await Promise.all([...new Set(files)].map(fingerprint)) });
    await verifyFiles(item);
    const revision = digest(item);
    if (approve === undefined) return { preview: item, revision };
    if (approve !== revision) throw Error("acp_preview_changed");
    const lock = await new SessionLeaseStore(this.dataDir).acquire("acp-register:" + id, randomUUID());
    if (!lock) throw Error("acp_registration_busy");
    try {
      if ((fs.existsSync(dir) ? this.read(id).info.revision : undefined) !== current?.revision) throw Error("acp_preview_changed");
      const home = path.join(dir, "home-" + revision);
      for (const folder of [this.root, dir, home, path.join(dir, "sessions")]) {
        fs.mkdirSync(folder, { mode: 0o700, recursive: true });
        privateDirectory(folder);
      }
      save(path.join(dir, "approved.json"), { item, revision });
      return { registered: id, revision, home };
    } finally { await lock.release(); }
  }

  disable(id: string, revision: string) {
    const { dir, info } = this.read(id);
    if (revision !== info.revision) throw Error("acp_revision_mismatch");
    if (info.enabled) save(path.join(dir, "disabled-" + revision), true);
    return this.read(id).info;
  }

  private approved(id: string, revision: string, ready: boolean) {
    const record = this.read(id);
    if (!record.info.enabled || record.info.status === "changed" || record.info.revision !== revision || (ready && record.info.status !== "ready")) {
      throw Error("acp_registration_unavailable");
    }
    return record;
  }

  async probe(id: string, revision: string) {
    const { dir, item } = this.approved(id, revision, false);
    if (this.probing.has(id) || this.probing.size >= 3) throw Error("acp_probe_busy");
    this.probing.add(id);
    try {
      let result: z.infer<typeof evidence> = { revision, checkedAt: new Date().toISOString(), features: [] };
      try {
        await verifyFiles(item);
        const { profile, env } = startup(item, dir);
        this.approved(id, revision, false);
        result.features = await probeRegisteredAcp(profile, item.cwd, env);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        result = { ...result, reason: msg === "acp_incompatible_protocol" ? msg : /timeout/i.test(msg)
          ? "acp_timeout" : /authenticat|log.?in/i.test(msg) ? "acp_login_required" : "acp_probe_failed" };
      }
      this.approved(id, revision, false);
      save(path.join(dir, "probe-" + revision + ".json"), result);
      return this.read(id).info;
    } finally { this.probing.delete(id); }
  }

  available(id: string, revision: string) {
    try { this.approved(id, revision, true); return true; } catch { return false; }
  }

  async prepare(id: string, instance: Instance, cwd: string, provider?: string) {
    const { item, dir, info } = this.approved(id, instance.revision, true);
    if (item.cwd !== cwd || !clean.safeParse(instance.actor).success || !clean.safeParse(instance.sessionId).success) {
      throw Error("acp_scope_mismatch");
    }
    const owner = digest([id, info.revision, instance.actor, instance.sessionId, cwd]);
    const bind = (session: string, create: boolean) => {
      if (!clean.safeParse(session).success) throw Error("acp_invalid_provider_session");
      const file = path.join(privateDirectory(path.join(dir, "sessions")), digest(session));
      if (create) fs.writeFileSync(file, JSON.stringify(owner), { flag: "wx", mode: 0o600, flush: true });
      if (readPrivate(file) !== owner) throw Error("acp_session_mismatch");
    };
    if (provider !== undefined) bind(provider, false);
    await verifyFiles(item);
    this.approved(id, info.revision, true);
    return { ...startup(item, dir), bind, features: info.features };
  }
}
