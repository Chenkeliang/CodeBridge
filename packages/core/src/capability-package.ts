import { z } from "zod";

const identifier = z
  .string()
  .regex(/^[a-zA-Z][\w.-]{0,95}$/)
  .refine((x) => !Object.hasOwn(Object.prototype, x));
const label = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[^\r\n<>\x00]+$/);
const mode = z.enum(["none", "requester", "designated_approver", "owner"]);
const options = {
  assets: z
    .array(
      z
        .string()
        .regex(/^assets\/[\w./-]+$/)
        .refine((s) => s.split("/").every((p) => p && p !== "." && p !== "..")),
    )
    .default([]),
  timeoutMs: z.number().int().positive().max(60000).default(20000),
};
const pattern = z
  .object({
    pattern: z.string().min(1).max(256),
    flags: z
      .string()
      .regex(/^[imsu]*$/)
      .default(""),
  })
  .strict()
  .refine(({ pattern, flags }) => {
    try {
      new RegExp(pattern, flags);
      return true;
    } catch {
      return false;
    }
  }, "Invalid JS regular expression");

export const CapabilityPackageSchema = z
  .object({
    id: identifier,
    version: z.string().regex(/^[\w.-]{1,64}$/),
    displayName: label,
    summary: label,
    visibility: z.enum(["group", "owner_private"]),
    caseScope: z
      .object({
        appId: identifier,
        readSecretRef: z
          .string()
          .regex(
            /^(env:CODEBRIDGE_GROUP_CASE_READ_[A-Z0-9_]+|keychain:codebridge\.group\.case-read\.[a-zA-Z0-9_.-]+)$/,
          )
          .optional(),
        chats: z
          .array(z.string().regex(/^oc_\w+$/))
          .min(1)
          .max(100),
      })
      .strict()
      .optional(),
    aliases: z.array(label).default([]),
    environments: z.array(identifier).min(1).default(["local"]),
    risk: z.enum(["read_only", "production_write"]),
    sideEffects: z.boolean(),
    supportedPhases: z.array(z.enum(["inspect", "preview", "execute", "verify"])).min(1),
    allowedConfirmations: z.array(mode).min(1),
    defaultConfirmation: mode,
    requirePrivatePreview: z.boolean().default(false),
    // Opt in per reviewed operation. Absence preserves the digest of existing packages.
    processingRequest: z.object({
      expectedCount: z.number().int().positive().safe(),
      // Omitted fields preserve the original native-reply + private-preview contract and digest.
      start: z.literal("message").optional(),
      requesterDelivery: z.literal("group").optional(),
    }).strict().optional(),
    // Package-level eligibility only. A group must separately pin each request path.
    requestAccess: z.literal(true).optional(),
    proposalTtlSec: z.number().int().positive().max(300).default(300),
    inputSchema: z.record(z.unknown()),
    adapter: z.discriminatedUnion("kind", [
      z.object({
        ...options, kind: z.literal("cli"), command: z.string().regex(/^\/[^\0\r\n]+$/),
        invocationProof: z.literal("hmac-v1").optional(),
        numericRoles: z.record(identifier, z.array(z.string().regex(/^[\p{L}\p{N}_ -]{1,40}$/u)).min(1).max(12)).optional(),
      }).strict(),
      z.object({
        ...options,
        kind: z.literal("mcp"),
        command: z.string().regex(/^\/[^\0\r\n]+$/),
        tool: identifier,
      }).strict(),
      z
        .object({
          ...options,
          kind: z.literal("http"),
          url: z
            .string()
            .url()
            .refine((s) => {
              if (!URL.canParse(s)) return false;
              const u = new URL(s);
              return u.protocol === "https:" && !u.username && !u.password && !/[?#]/.test(s);
            }),
          authSecretRef: z
            .string()
            .regex(/^(env:CODEBRIDGE_GROUP_[A-Z0-9_]+|keychain:codebridge[.]group[.][a-zA-Z0-9_.-]+)$/),
        })
        .strict(),
    ]),
    outputGate: z
      .object({
        maxPublicSummaryChars: z.number().int().positive().max(2000),
        forbiddenPublicPatterns: z.array(pattern).max(32).default([]),
      })
      .strict(),
  })
  .strict()
  .superRefine((m, ctx) => {
    if (m.adapter.kind==="cli" && m.adapter.numericRoles) {
      const roles=Object.keys(m.adapter.numericRoles);
      if (!m.adapter.invocationProof || m.visibility!=="group" || !m.supportedPhases.includes("inspect") ||
          roles.length<2 || roles.length>8 || roles.some(key=>!Array.isArray(m.inputSchema.required) || !m.inputSchema.required.includes(key)))
        ctx.addIssue({code:"custom",path:["adapter","numericRoles"],message:"Require signed, labeled group identifiers"});
    }
    if (m.caseScope) {
      const http = m.adapter.kind === "http" ? m.adapter : undefined;
      const read = /^(env:CODEBRIDGE_GROUP_CASE_READ_|keychain:codebridge\.group\.case-read\.)/;
      const write = /^(env:CODEBRIDGE_GROUP_CASE_WRITE_|keychain:codebridge\.group\.case-write\.)/;
      if (
        !http ||
        m.visibility !== "owner_private" ||
        (m.sideEffects
          ? !m.requirePrivatePreview ||
            m.defaultConfirmation !== "owner" ||
            m.allowedConfirmations.length !== 1 ||
            m.supportedPhases.includes("inspect") ||
            !m.caseScope.readSecretRef ||
            !write.test(http.authSecretRef)
          : !!m.caseScope.readSecretRef || !read.test(http.authSecretRef))
      )
        ctx.addIssue({ code: "custom", message: "Invalid case scope or credentials" });
    }
    const phases = new Set(m.supportedPhases);
    // This controls where the requester may approve, never which fields an adapter may
    // return. A group summary and a separate private owner preview can coexist.
    if (m.processingRequest?.requesterDelivery === "group" &&
        (m.requirePrivatePreview || m.processingRequest.start !== "message" ||
         !m.allowedConfirmations.includes("requester"))) {
      ctx.addIssue({ code: "custom", path: ["processingRequest", "requesterDelivery"],
        message: "Group approval requires a direct requester action without mandatory private preview" });
    }
    if (
      m.inputSchema.type !== "object" ||
      m.inputSchema.additionalProperties !== false ||
      (m.adapter.kind === "mcp" && m.visibility !== "group") ||
      m.sideEffects !== (m.risk === "production_write") ||
      !m.allowedConfirmations.includes(m.defaultConfirmation) ||
      (m.requestAccess && (m.visibility !== "group" || !phases.has("inspect"))) ||
      (m.processingRequest && (m.visibility !== "group" || !m.sideEffects || !phases.has("inspect") ||
        (!m.processingRequest.requesterDelivery && !m.requirePrivatePreview) ||
        (m.processingRequest.start && m.allowedConfirmations.includes("designated_approver")))) ||
      m.allowedConfirmations.some((c) => (c === "none") === m.sideEffects) ||
      (!m.sideEffects && (m.requirePrivatePreview || phases.size !== 1 || !phases.has("inspect"))) ||
      (m.sideEffects && (!phases.has("preview") || !phases.has("execute") || !phases.has("verify"))) ||
      new Set(m.adapter.assets).size !== m.adapter.assets.length
    )
      ctx.addIssue({ code: "custom", message: "Inconsistent capability contract" });
  });
export type CapabilityPackage = z.infer<typeof CapabilityPackageSchema>;

/** A blocked preview must not result in a confirmable proposal. */
export function enforceOutputGate(m: Pick<CapabilityPackage, "outputGate">, value: unknown) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > m.outputGate.maxPublicSummaryChars ||
    /[\x00-\x08\x0b-\x1f]|<at\b|\[\[mention:|(?:authorization|password|cookie|token|secret)\s*[:=]|\b(?:UPDATE|SELECT|INSERT|DELETE)\b/i.test(
      value,
    ) ||
    m.outputGate.forbiddenPublicPatterns.some((rule) => new RegExp(rule.pattern, rule.flags).test(value))
  )
    return { blocked: true, publicSummary: "结果包含受限内容，请联系负责人核实。" };
  return { blocked: false, publicSummary: value.trim() };
}
