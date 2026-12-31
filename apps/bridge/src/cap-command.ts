import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createInterface } from "node:readline/promises";
import { groupSourceDigest } from "@codebridge/policy";
import { type Command } from "commander";
import { ConfigStore, DEFAULT_DATA_DIR, type AppConfig } from "@codebridge/core";
import { computePackageDigest, CapabilityCatalog } from "./catalog.js";
import { GroupDirectory, allEntries, grantEntry, memberEntries } from "./group-grants.js";
import { resolveMemberPolicy } from "./group-policy-eval.js";
import { scaffoldCase, testPackage, packageDiff } from "./case-draft.js";
import { groupReviewDigest, legacyVisible } from "./group-policy-runtime.js";

function discover(config: AppConfig) {
  const candidates: Array<{ kind: string; name: string }> = [];
  const root = path.join(os.homedir(), ".agents", "skills");
  if (fs.existsSync(root))
    for (const file of fs.readdirSync(root, { withFileTypes: true })) {
      if (file.isDirectory() && fs.existsSync(path.join(root, file.name, "SKILL.md")))
        candidates.push({ kind: "skill", name: file.name });
    }
  for (const [name, server] of Object.entries(config.orchestration?.mcpServers ?? {}))
    candidates.push({ kind: server.transport === "http" ? "http" : "mcp", name });
  for (const [name, tool] of Object.entries(config.access?.groupCapabilities ?? {}))
    candidates.push({ kind: "url" in tool.endpoint ? "http" : "cli", name });
  for (const name of ["codex", "claude", "opencode", "pi", "git", "gh"]) {
    if (process.env.PATH?.split(path.delimiter).some((d) => d && fs.existsSync(path.join(d, name))))
      candidates.push({ kind: "cli", name });
  }
  return candidates;
}

async function consent(digest: string, expected?: string) {
  if (expected !== undefined) {
    if (expected !== digest) throw Error("Approval digest mismatch");
    return;
  }
  if (!process.stdin.isTTY) throw Error("Review the digest and supply --approve <digest>");
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if ((await prompt.question("确认上述范围？输入 yes 继续 ")).trim() !== "yes") throw Error("Cancelled");
  } finally {
    prompt.close();
  }
}

export function migrationPlan(config: AppConfig, root: string, directory: GroupDirectory, chat: string) {
  const old = config.access?.groupPolicies?.find((p) => p.chatId === chat);
  if (
    !old ||
    !old.reviewedDigest ||
    old.reviewedDigest !== groupReviewDigest(config, root, old) ||
    directory.grants.read(chat)
  )
    throw Error("Missing, stale or migrated policy");
  const visible = legacyVisible(root, old);
  if (config.access?.feishuGrants?.some((g) => g.chatId === chat)) throw Error("Conflicting legacy policy");
  const grant = directory.blank(chat, old.environment);
  const convert = (list: typeof old.allow.default) =>
    list
      .flatMap((x) => (typeof x === "string" ? config.access!.capabilityPresets![x]! : [x]))
      .map((b) => {
        const entry = directory.catalog.get(b.id);
        const oldTool = config.access?.groupCapabilities?.[b.id];
        if (
          !entry ||
          !visible.has(b.id) ||
          !oldTool?.enabled ||
          !oldTool.environments.includes(old.environment) ||
          oldTool.verifyCapabilityId ||
          (oldTool.inspectCapabilityId && !entry.manifest.supportedPhases.includes("inspect")) ||
          !entry.manifest.environments.includes(old.environment) ||
          entry.manifest.version !== b.revision ||
          entry.tool.risk !== oldTool.risk ||
          !entry.manifest.allowedConfirmations.includes(b.confirm ?? "none") ||
          (oldTool.privatePreview && !entry.tool.privatePreview)
        )
          throw Error("Review package and confirmation mode for " + b.id);
        return {
          ...grantEntry(entry, false, b.approvers, b.confirm ?? "none"),
          confirm: b.confirm ?? ("none" as const),
          proposalTtlSec: Math.min(b.proposalTtlSec ?? 300, entry.manifest.proposalTtlSec),
        };
      });
  grant.defaultCapabilities = convert(old.allow.default);
  grant.userAllows = Object.fromEntries(
    Object.entries(old.allow.users ?? {}).map(([id, list]) => [id, convert(list)]),
  );
  grant.userDenies = structuredClone(old.deny?.users ?? {});
  grant.migrated = true;
  // Require a separate owner decision before resuming writes on a migrated policy.
  grant.writeEnabled = false;
  return grant;
}

function allowedChat(cfg: AppConfig, chat: string) {
  return (
    !cfg.access?.feishuGrants?.some((g) => g.chatId === chat) &&
    [cfg.access?.allowedChats, cfg.feishu.policy?.groupAllowlist].every((xs) => !xs?.length || xs.includes(chat))
  );
}

function writePlan(dir: GroupDirectory, cfg: AppConfig, chat: string, environment: string, enable: boolean) {
  const grant = dir.grants.read(chat);
  if (!grant || grant.appId !== cfg.feishu.appId || grant.environment !== environment)
    throw Error("群、应用或环境不匹配。");
  if (grant.writeEnabled === enable) throw Error("写入开关已经处于目标状态。");
  if (enable) {
    if (!allowedChat(cfg, chat)) throw Error("当前配置不允许该群使用目录授权。");
    if (!dir.canEnableWrite(grant)) throw Error("该群没有有效的写入路径，能力可能已停用或授权已失效。");
  }
  const target = { ...grant, writeEnabled: enable };
  const plan = {
    action: enable ? "enable-write" : "disable-write",
    appId: grant.appId,
    chat,
    environment,
    grantVersion: grant.grantVersion,
    from: grant.writeEnabled,
    to: enable,
    defaults: grant.defaultCapabilities,
    users: grant.userAllows,
    ownerWriteRequests: grant.ownerWriteRequests,
    denies: grant.userDenies,
    impact: "仅调整本群写入，群默认包含未来成员。旧待确认提案将失效，已提交的操作不会撤销。",
  };
  return { target, plan, digest: groupSourceDigest([plan, dir.version(grant)]) };
}

export function registerCapCommand(program: Command) {
  const cap = program.command("cap").description("Manage reviewed capabilities on the host");
  for (const action of ["grants", "explain", "enable-write", "disable-write"]) {
    const cmd = cap.command(action).option("--data-dir <dir>", "Bridge data directory", DEFAULT_DATA_DIR);
    if (action === "grants") cmd.option("--chat <chat>");
    else cmd.requiredOption("--chat <chat>");
    if (action === "explain") cmd.requiredOption("--user <open-id>").requiredOption("--capability <id>");
    if (action.endsWith("-write"))
      cmd.requiredOption("--environment <name>").option("--dry-run").option("--approve <digest>");
    cmd.action(async () => {
      const opts = cmd.opts(),
        chat = opts.chat as string;
      const load = () => new ConfigStore({ dataDir: opts.dataDir, resolve: [] }).get();
      const cfg = load();
      const dir = new GroupDirectory(opts.dataDir, cfg.feishu.appId);
      const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
      try {
        if (action === "grants") {
          const rows = dir.grants.list().filter((g) => !chat || g.chatId === chat);
          print(rows.map((g) => ({ ...g, allowedByConfig: allowedChat(cfg, g.chatId) })));
          return;
        }
        if (action === "explain") {
          const grant = dir.grants.read(chat);
          const user = String(opts.user),
            id = String(opts.capability);
          if (!grant || !/^ou_\w+$/.test(user)) throw Error("群没有目录授权或用户 ID 无效。");
          const denied = grant.userDenies[user] ?? [];
          const entries = memberEntries(grant, user).filter(
            (x) => x.capabilityId === id,
          );
          const valid = allowedChat(cfg, chat);
          const identity = {
            ownerId: cfg.access?.superAdmin,
            temporaryAgent: dir.grants.hasAnyTemporary(chat, user),
          };
          const policy = valid ? resolveMemberPolicy(grant, dir.snapshot([id]), user, Date.now(), identity).get(id) : undefined;
          const read = policy?.read ?? "deny", write = policy?.write ?? "deny";
          let reason = "需按审批策略确认";
          if (!valid) reason = "配置限制";
          else if (denied.includes("*") || denied.includes(id)) reason = "个人明确拒绝";
          else if (read === "ask_owner") reason = "可向负责人申请查询";
          else if (policy?.readSource === "lease") reason = "限时只读";
          else if (policy?.isOwnerException) reason = "可提报负责人单次审批";
          else if (read === "deny" && write === "deny") {
            reason = entries.length ? "能力停用、版本变化或绑定失效" :
              grant.agents?.[user] ? "超出受限助手范围" : "未授予此能力";
          } else if (write === "deny") {
            reason = !grant.writeEnabled && entries.at(-1)?.readOnly === false ? "本群暂停写入" : "只读授权";
          }
          print({
            chat,
            environment: grant.environment,
            grantVersion: grant.grantVersion,
            user,
            id,
            scope: "仅核对本地策略，实际请求仍需验证真人、在群状态与业务数据范围。",
            reason,
            read, write, readSource: policy?.readSource,
            effective: write !== "deny" && !policy?.isOwnerException ? "controlled_write" :
              read === "allow" ? "read_only" : "none",
            confirmation: policy?.writeBinding?.confirm ?? (read === "allow" ? "none" : undefined),
          });
          return;
        }
        const preview = () => writePlan(dir, load(), chat, opts.environment, action === "enable-write");
        const { plan, digest } = preview();
        print({ plan, digest });
        if (opts.dryRun) return;
        await consent(digest, opts.approve);
        const current = preview();
        if (current.digest !== digest) throw Error("授权已变化，请重新预览。");
        const saved = dir.grants.save(current.target, "local");
        dir.catalog.audit(action, chat, {
          actor: "local",
          environment: saved.environment,
          version: saved.grantVersion,
          digest,
        });
        print({ grantVersion: saved.grantVersion, writeEnabled: saved.writeEnabled });
      } finally {
        dir.close();
      }
    });
  }
  for (const action of [
    "scaffold",
    "test",
    "diff",
    "experiences",
    "discover",
    "list",
    "inspect",
    "validate",
    "publish",
    "disable",
    "revoke",
    "audit",
    "migrate",
  ]) {
    const cmd = cap.command(action).option("--data-dir <dir>", "Bridge data directory", DEFAULT_DATA_DIR);
    if (["publish", "validate", "test", "diff"].includes(action)) cmd.argument("<dir>");
    if (action === "scaffold") cmd.requiredOption("--experience <signature>");
    if (["inspect", "disable"].includes(action)) cmd.argument("<id>");
    if (["publish", "migrate"].includes(action)) cmd.option("--approve <digest>", "Confirm this exact review");
    if (["revoke", "migrate"].includes(action)) cmd.requiredOption("--chat <chat>");
    if (action === "revoke") cmd.option("--user <open-id>");
    if (action === "audit") cmd.option("--chat <chat>").option("--limit <n>", "Maximum entries", "50");
    cmd.action(async (...args: unknown[]) => {
      const opts = cmd.opts(),
        root = opts.dataDir as string,
        arg = String(args[0]);
      const print = (v: unknown) => console.log(JSON.stringify(v, null, 2));
      if (action === "test") {
        print(testPackage(arg));
        return;
      }
      if (action === "validate" || action === "publish") {
        const x = computePackageDigest(arg);
        print({ manifest: x.manifest, digest: x.digest });
        if (action === "validate") return;
        await consent(x.digest, opts.approve);
        const { CapabilityCatalog } = await import("./catalog.js");
        const db = new CapabilityCatalog(root);
        try {
          db.publish(arg, x.digest);
          print({ id: x.manifest.id, status: "published" });
        } finally {
          db.close();
        }
        return;
      }
      const config = new ConfigStore({ dataDir: root, resolve: [] }).get();
      if (action === "discover") {
        print(discover(config));
        return;
      }
      const dir = new GroupDirectory(root, config.feishu.appId);
      try {
        switch (action) {
          case "scaffold":
            print(scaffoldCase(dir, root, opts.experience));
            break;
          case "diff":
            print(packageDiff(dir, arg));
            break;
          case "experiences":
            print(dir.grants.experiences());
            break;
          case "list":
            print(dir.catalog.list().map(({ item: _item, ...row }) => row));
            break;
          case "inspect": {
            const x = dir.catalog.list().find((v) => v.id === arg);
            if (!x) throw Error("Unknown capability");
            const { item, ...row } = x;
            print({
              ...row,
              manifest: item?.manifest,
              groups: dir.grants.list().filter((g) => allEntries(g).some((b) => b.capabilityId === arg)).length,
            });
            break;
          }
          case "disable":
            dir.catalog.disable(arg);
            print({ id: arg, status: "disabled" });
            break;
          case "revoke": {
            const g = dir.grants.revoke(opts.chat, opts.user);
            dir.catalog.audit("revoke", opts.chat, { actor: "local", user: opts.user, version: g.grantVersion });
            print({ grantVersion: g.grantVersion });
            break;
          }
          case "audit":
            print(dir.catalog.history(opts.chat, Number(opts.limit)));
            break;
          case "migrate": {
            const g = migrationPlan(config, root, dir, opts.chat);
            const digest = dir.version(g);
            print({ grant: g, digest });
            await consent(digest, opts.approve);
            const current = migrationPlan(
              new ConfigStore({ dataDir: root, resolve: [] }).get(),
              root,
              dir,
              opts.chat,
            );
            if (dir.version(current) !== digest) throw Error("Migration inputs changed");
            const saved = dir.grants.save(current, "local");
            dir.catalog.audit("migration", opts.chat, { version: saved.grantVersion });
            print({ grantVersion: saved.grantVersion });
            break;
          }
        }
      } finally {
        dir.close();
      }
    });
  }
}

export function catalogCheck(root: string, appId?: string) {
  if (!fs.existsSync(path.join(root, "catalog.sqlite")))
    return { name: "catalog", status: "WARN", hint: "尚未上架，使用 codebridge cap validate 检查能力包。" };
  const catalog = new CapabilityCatalog(root);
  try {
    const rows = catalog.list(),
      stale = rows.filter((x) => x.status === "stale").map((x) => x.id);
    return {
      name: "catalog",
      status: stale.length ? "FAIL" : rows.some((x) => x.status === "published") ? "PASS" : "WARN",
      stale,
      events: appId ? catalog.recentEvents(appId) : [],
      requiresPrivate: rows.some((r) => r.item?.manifest.requirePrivatePreview),
      hint: stale.length ? "核对变更后使用 codebridge cap publish 重新上架。" : "仅检查本地文件与指纹。",
    };
  } finally {
    catalog.close();
  }
}
