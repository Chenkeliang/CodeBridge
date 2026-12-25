import type { SkillCatalogSnapshot } from "@codebridge/backends";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import { z } from "zod";

const commands = z.array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/)).max(20);
const services = z.array(z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/)).max(20);
export const dependencyRequest = z.object({
  agentId: z.string().min(1).max(100),
  skills: z.array(z.string().min(1).max(200)).max(20),
  cli: commands,
}).strict();

async function accessibleFile(file: string, mode: number) {
  try {
    if (!(await stat(file)).isFile()) return false;
    await access(file, mode);
    return true;
  } catch (error) {
    if (["ENOENT", "EACCES", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

export async function inspectTaskDependencies(
  input: z.infer<typeof dependencyRequest>,
  scan: () => SkillCatalogSnapshot,
  binDir: string | undefined,
  internalScript: string | undefined,
) {
  const cli = new Set(input.cli);
  const mcp = new Set<string>();
  const catalog = input.skills.length ? scan().skills : [];
  for (const id of new Set(input.skills)) {
    const skill = catalog.find(entry => entry.id === id);
    if (!skill || ["disabled", "split_brain", "invalid"].includes(skill.global_state)
      || !skill.targets.some(t => t.agent_id === input.agentId && ["linked", "follows_global"].includes(t.state))) {
      throw new Error("Skill unavailable");
    }
    const text = (await readFile(path.join(skill.source_path, "SKILL.md"), "utf8")).replace(/^\uFEFF/, "");
    if (!/^---\r?\n/.test(text)) continue;
    const header = /^---\r?\n([\s\S]*?)^---[ \t]*\r?$/m.exec(text)?.[1];
    if (header === undefined || header.length > 65536) throw new Error("Invalid Skill metadata");
    const fields = parse(header, { maxAliasCount: 0, logLevel: "error" });
    const raw = fields?.dependencies;
    // Other Skill ecosystems also use this key for package lists and unrelated metadata.
    const dependencies = raw && typeof raw === "object" && !Array.isArray(raw)
      ? z.object({ cli: commands.optional(), mcp: services.optional() }).parse(raw) : undefined;
    for (const list of [dependencies?.cli, fields?.requires?.bins, fields?.metadata?.openclaw?.requires?.bins]) {
      if (list !== undefined) for (const name of commands.parse(list)) cli.add(name);
    }
    for (const name of dependencies?.mcp ?? []) mcp.add(name);
  }
  const directories = [binDir, ...(process.env.PATH ?? "").split(path.delimiter)]
    .filter((dir): dir is string => !!dir && path.isAbsolute(dir));
  const names = commands.parse([...cli]);
  const requiredServices = services.parse([...mcp]);
  return {
    cli: await Promise.all(names.map(async name => {
      for (const dir of directories) {
        if (await accessibleFile(path.join(dir, name), constants.X_OK)) return { name, available: true };
      }
      return { name, available: false };
    })),
    mcp: requiredServices,
    internalMcp: !!internalScript && path.isAbsolute(internalScript) && await accessibleFile(internalScript, constants.R_OK),
  };
}
