import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createInterface } from "node:readline/promises";
import { type Command } from "commander";
import { ConfigStore, DEFAULT_DATA_DIR, type AppConfig } from "@codebridge/core";
import { computePackageDigest, CapabilityCatalog } from "./catalog.js";
import { GroupDirectory, allEntries, grantEntry } from "./group-grants.js";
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

export function registerCapCommand(program: Command) {
  const cap = program.command("cap").description("Manage reviewed capabilities on the host");
  for (const action of [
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
    if (["publish", "validate"].includes(action)) cmd.argument("<dir>");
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
