import { z } from "zod";

const name = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,95}$/)
  .refine((s) => !Object.hasOwn(Object.prototype, s));
const user = z.string().regex(/^ou_[a-zA-Z0-9_]+$/);
const confirmation = z.enum(["none", "requester", "designated_approver", "owner"]);
const binding = z
  .object({
    id: name,
    revision: name,
    confirm: confirmation.optional(),
    approvers: z.array(user).min(1).optional(),
    proposalTtlSec: z.number().int().min(1).max(300).optional(),
  })
  .strict();
const grants = z.array(z.union([name, binding])).max(100);

export const groupAccess = {
  capabilityPresets: z.record(name, z.array(binding).min(1)).optional(),
  groupPolicies: z
    .array(
      z
        .object({
          platform: z.literal("feishu"),
          chatId: z.string().regex(/^oc_[a-zA-Z0-9_]+$/),
          reviewedDigest: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
          environment: name,
          version: z.number().int().nonnegative().optional(),
          writeEnabled: z.boolean().optional(),
          aliases: z.record(z.string().min(1).max(48), name).optional(),
          skills: z.array(name).min(1),
          allow: z.object({ default: grants, users: z.record(user, grants).optional() }).strict(),
          deny: z
            .object({ users: z.record(user, z.array(z.union([name, z.literal("*")]))) })
            .strict()
            .optional(),
        })
        .strict(),
    )
    .optional(),
  // Operator-reviewed adapters. This metadata is never writable via chat or the Workbench.
  groupCapabilities: z
    .record(
      name,
      z
        .object({
          revision: name,
          environments: z.array(name).min(1),
          enabled: z.boolean(),
          endpoint: z.union([z
            .object({
              url: z
                .string()
                .url()
                .refine((s) => {
                  if (!URL.canParse(s)) return false;
                  const u = new URL(s);
                  return u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash;
                }),
              authSecretRef: z
                .string()
                .regex(/^(env:CODEBRIDGE_GROUP_[A-Z0-9_]+|keychain:codebridge[.]group[.][a-zA-Z0-9_.-]+)$/),
              timeoutMs: z.number().int().positive().max(60000).optional(),
            })
            .strict(), z.object({
              command: z.string().regex(/^\/[^\0\r\n]+$/),
              sha256: z.string().regex(/^[a-f0-9]{64}$/),
              timeoutMs: z.number().int().positive().max(60000).optional(),
            }).strict()]),
          inputSchema: z.record(z.unknown()),
          risk: z.enum(["read_only", "production_write"]),
          side_effects: z.boolean(),
          allowedConfirmations: z.array(confirmation).min(1),
          supportedPhases: z.array(z.enum(["inspect", "preview", "execute", "verify"])).min(1),
          verifyCapabilityId: name.optional(),
          inspectCapabilityId: name.optional(),
          privatePreview: z.boolean().optional(),
        })
        .strict(),
    )
    .optional(),
};

type Access = z.infer<z.ZodObject<typeof groupAccess>>;
export type GroupPolicy = NonNullable<Access["groupPolicies"]>[number];
export type GroupTool = NonNullable<Access["groupCapabilities"]>[string];

export function groupBindings(a: Access, p: GroupPolicy, actor: string) {
  const denied = p.deny?.users[actor] ?? [];
  const rules = [...p.allow.default, ...(p.allow.users?.[actor] ?? [])].flatMap((x) =>
    typeof x === "string" ? (a.capabilityPresets?.[x] ?? []) : [x],
  );
  return new Map(
    rules
      .filter((b) => {
        const t = a.groupCapabilities?.[b.id];
        return (
          t?.enabled &&
          t.environments.includes(p.environment) &&
          t.revision === b.revision &&
          !denied.includes("*") &&
          !denied.includes(b.id) &&
          (!t.side_effects || p.writeEnabled === true)
        );
      })
      .map((b) => [b.id, b]),
  );
}

export function validateGroupAccess(a: Access & { feishuGrants?: { chatId: string }[] }, ctx: z.RefinementCtx) {
  const fail = (message: string) => ctx.addIssue({ code: "custom", message });
  const tools = a.groupCapabilities ?? {};
  for (const [id, t] of Object.entries(tools)) {
    const phases = t.supportedPhases;
    if (t.inspectCapabilityId) {
      const check = tools[t.inspectCapabilityId];
      if (
        !t.side_effects ||
        !check?.enabled ||
        check.side_effects ||
        !check.supportedPhases.includes("inspect") ||
        t.environments.some((e) => !check.environments.includes(e))
      )
        fail("Invalid inspection capability");
    }
    const v = t.verifyCapabilityId && tools[t.verifyCapabilityId];
    if (
      (t.privatePreview && (!t.side_effects || t.allowedConfirmations.some(mode => mode !== "requester"))) ||
      t.inputSchema.type !== "object" ||
      t.inputSchema.additionalProperties !== false ||
      t.side_effects !== (t.risk === "production_write") ||
      t.allowedConfirmations.some((c) => (c === "none") === t.side_effects) ||
      (t.side_effects
        ? !phases.includes("preview") ||
          !phases.includes("execute") ||
          phases.includes("inspect") ||
          (t.verifyCapabilityId
            ? !v ||
              !v.enabled ||
              v.side_effects ||
              !v.supportedPhases.includes("verify") ||
              t.environments.some((e) => !v.environments.includes(e))
            : !phases.includes("verify"))
        : phases.some((x) => x !== "inspect" && x !== "verify") || !!t.verifyCapabilityId) ||
      a.capabilityPresets?.[id]
    )
      fail("Invalid group capability: " + id);
  }
  const chats = new Set(a.feishuGrants?.map((g) => g.chatId));
  for (const p of a.groupPolicies ?? []) {
    if (chats.has(p.chatId)) fail("Choose one policy per group, without legacy grants");
    chats.add(p.chatId);
    if (Object.values(p.aliases ?? {}).some((id) => !a.capabilityPresets?.[id])) fail("Unknown preset alias");
    const seen = new Map<string, string>();
    for (const ref of [...p.allow.default, ...Object.values(p.allow.users ?? {}).flat()]) {
      const rules = typeof ref === "string" ? a.capabilityPresets?.[ref] : [ref];
      if (!rules) {
        fail("Unknown capability preset");
        continue;
      }
      for (const b of rules) {
        const t = tools[b.id];
        const spec = JSON.stringify(b);
        if (
          !t ||
          t.revision !== b.revision ||
          !t.environments.includes(p.environment) ||
          !t.supportedPhases.includes(t.side_effects ? "preview" : "inspect") ||
          !t.allowedConfirmations.includes(b.confirm ?? "none") ||
          (b.confirm === "designated_approver") !== !!b.approvers ||
          (seen.has(b.id) && seen.get(b.id) !== spec)
        )
          fail("Invalid or conflicting binding: " + b.id);
        seen.set(b.id, spec);
      }
    }
    for (const list of Object.values(p.deny?.users ?? {})) {
      if (list.some((id) => id !== "*" && !tools[id])) fail("Deny individual capability IDs or *");
    }
  }
}
