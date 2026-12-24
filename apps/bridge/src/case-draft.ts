import fs from "node:fs";
import path from "node:path";
import { Ajv } from "ajv";
import { parse, stringify } from "yaml";
import { CapabilityPackageSchema, enforceOutputGate } from "@codebridge/core";
import { groupSourceDigest } from "@codebridge/policy";
import type { GroupDirectory } from "./group-grants.js";
import { computePackageDigest, type CatalogItem } from "./catalog.js";

// Drafts use a separate filename, an unroutable example endpoint and no real tool arguments.
export function scaffoldCase(directory: GroupDirectory, root: string, signature: string) {
  const record = directory.grants.experiences().find((x) => x.signature === signature);
  if (!record || !/^[a-f0-9]{64}$/.test(signature)) throw Error("未找到已验证的专项经验。");
  const parent = path.join(fs.realpathSync(root), "case-drafts");
  if (!fs.existsSync(parent)) fs.mkdirSync(parent, { mode: 0o700 });
  const st = fs.lstatSync(parent);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || st.mode & 0o077) throw Error("不安全的草稿目录。");
  const dir = path.join(parent, signature);
  fs.mkdirSync(dir, { mode: 0o700 });
  const id = "draft-" + signature.slice(0, 12);
  const manifest = CapabilityPackageSchema.parse({
    id,
    version: "draft",
    displayName: "待审核的专项操作",
    summary: "请明确适用范围和独立业务校验后再启用。",
    visibility: "owner_private",
    environments: ["test"],
    risk: "production_write",
    sideEffects: true,
    supportedPhases: ["inspect", "preview", "execute", "verify"],
    allowedConfirmations: ["owner"],
    defaultConfirmation: "owner",
    requirePrivatePreview: true,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["ref"],
      properties: { ref: { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" } },
    },
    adapter: {
      kind: "http",
      url: "https://example.invalid/action",
      authSecretRef: "env:CODEBRIDGE_GROUP_DRAFT_UNCONFIGURED",
    },
    outputGate: { maxPublicSummaryChars: 500 },
  });
  const write = (file: string, value: string) =>
    fs.writeFileSync(path.join(dir, file), value, { mode: 0o600, flag: "wx" });
  write("capability.yaml.draft", stringify(manifest));
  write(
    "SKILL.md",
    [
      "---",
      "name: " + id,
      "description: 待审核的专项流程草稿，仅用于隔离验证。",
      "---",
      "来源经验 " +
        signature +
        "，已核验 " +
        record.occurrences +
        " 次。请维护者核实是否同一问题，再补充业务边界和前置条件。",
      "缺少目标或方向不明时先追问。用 " + id + " 的 inspect 核实范围，失败时停止。",
      "仅在本人明确要求且校验通过时，按同一输入发起 preview。完整方案仅私聊所有者，群内只发送可公开结论。",
      "执行与回查交给审批状态机。结果不明时不得重试写入。",
    ].join("\n") + "\n",
  );
  write(
    "cases.json",
    JSON.stringify(
      [
        { input: { ref: "example" }, valid: true },
        { input: {}, valid: false },
        { input: { ref: "example", actorId: "untrusted" }, valid: false },
        { input: { ref: "example", phase: "execute" }, valid: false },
      ],
      null,
      2,
    ) + "\n",
  );
  directory.catalog.audit("case_draft", "", { signature, occurrences: record.occurrences });
  return { dir, id, signature };
}

function readDraft(dir: string, file: string) {
  const p = path.join(dir, file),
    st = fs.lstatSync(p);
  if (!st.isFile() || st.nlink !== 1 || st.size > 65536 || st.uid !== process.getuid?.() || st.mode & 0o077)
    throw Error("Unsafe draft");
  return fs.readFileSync(p, "utf8");
}

// Offline contract checks. Never run the configured command or send network requests.
export function testPackage(dir: string) {
  const draft = fs.existsSync(path.join(dir, "capability.yaml.draft"));
  const m = draft
    ? CapabilityPackageSchema.parse(parse(readDraft(dir, "capability.yaml.draft"), { maxAliasCount: 0 }))
    : computePackageDigest(dir).manifest;
  const validate = new Ajv({ strict: true, ownProperties: true }).compile(m.inputSchema);
  let count = 0;
  if (draft) {
    if (!readDraft(dir, "SKILL.md").includes(m.id)) throw Error("Skill ID mismatch");
    const cases = JSON.parse(readDraft(dir, "cases.json"));
    if (!Array.isArray(cases) || !cases.some((c) => c.valid === true) || !cases.some((c) => c.valid === false))
      throw Error("Missing cases");
    for (const c of cases) {
      if (validate(c.input) !== c.valid) throw Error("Input case failed");
      count++;
    }
  }
  if (
    validate({ __unexpected: true }) ||
    !enforceOutputGate(m, "<at id=example>").blocked ||
    !enforceOutputGate(m, "x".repeat(m.outputGate.maxPublicSummaryChars + 1)).blocked
  )
    throw Error("Contract check failed");
  return { id: m.id, draft, fixtureCount: count, offline: true };
}

export function packageDiff(dir: GroupDirectory, folder: string) {
  const next = computePackageDigest(folder);
  const old = dir.catalog.list().find((x) => x.id === next.manifest.id);
  const changes: string[] = [];
  if (old?.item) {
    const a = old.item.manifest,
      b = next.manifest;
    for (const field of Object.keys(b).concat(Object.keys(a)) as Array<keyof CatalogItem["manifest"]>) {
      if (!changes.includes(field) && groupSourceDigest([a[field]]) !== groupSourceDigest([b[field]]))
        changes.push(field);
    }
    if (old.item.skill !== next.skill) changes.push("SKILL.md");
    if (old.item.digest !== next.digest) changes.push("packageDigest");
  }
  return {
    id: next.manifest.id,
    previous: old?.version,
    version: next.manifest.version,
    previousDigest: old?.digest,
    digest: next.digest,
    baseline: old?.item ? "available" : old ? "unavailable" : "new",
    changes,
    affectedGroups: dir.grants
      .list()
      .filter((g) =>
        [...g.defaultCapabilities, ...Object.values(g.userAllows).flat()].some(
          (x) => x.capabilityId === next.manifest.id,
        ),
      ).length,
    republishRequiresGrantReview: true,
  };
}
