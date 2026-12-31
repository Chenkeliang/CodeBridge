import { Ajv } from "ajv";
import type { GroupAgentProfile } from "@codebridge/core";
import { grantEntry, type GroupDirectory, type GroupGrantRecord } from "./group-grants.js";

const validProfile = new Ajv({ strict: true, ownProperties: true }).compile<GroupAgentProfile>({
  type: "object", required: ["name", "tools"], additionalProperties: false,
  properties: {
    name: { type: "string", minLength: 1, maxLength: 36, pattern: "^[\\p{Script=Han}a-zA-Z0-9 ._-]+$" },
    allowRequestableReads: { type: "boolean" },
    model: { type: "string", maxLength: 160, pattern: "^[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.:/-]+$" },
    tools: {
      type: "array", minItems: 1, maxItems: 12,
      items: {
        type: "object", required: ["id", "mode"], additionalProperties: false,
        properties: {
          id: { type: "string", pattern: "^[a-zA-Z][\\w.-]{0,95}$" },
          mode: { enum: ["read", "requester", "owner"] },
        },
      },
    },
  },
});

// Only one source of truth for permissions. Names and model preferences don't grant tools.
export function agentProfiles(g: GroupGrantRecord) {
  if (!g.agents) return;
  return Object.fromEntries(Object.entries(g.agents).map(([actor, agent]) => {
    const tools = (g.userAllows[actor] ?? [])
      .map(({ capabilityId: id, readOnly, confirm }) =>
      ({ id, mode: readOnly ? "read" as const : confirm === "requester" ? "requester" as const : "owner" as const }));
    return [actor, { ...agent, tools }];
  }));
}

/** Mutate only the draft. The same plan is recomputed on the owner's private card click. */
export function planAgent(
  dir: GroupDirectory, next: GroupGrantRecord, users: string[], input: unknown, remove: boolean,
) {
  if (!users.length) throw Error("请指定使用受限助手的成员");
  if (remove) {
    if (users.some(id => !next.agents?.[id])) throw Error("所选成员中有人未配置受限助手");
    for (const id of users) {
      delete next.agents?.[id];
      delete next.userAllows[id];
    }
    if (!Object.keys(next.agents ?? {}).length) delete next.agents;
    const inherited = [...dir.effective(next, "")].map(([id,b]) =>
      id + (b.readOnly ? "（只读）" : "（受控写入）"));
    return "移除受限助手，清除个人追加，保留个人拒绝。将重新继承群默认权限：" + (inherited.join("、") || "无");
  }
  if (!validProfile(input) || !input.name.trim() || new Set(input.tools.map(t => t.id)).size !== input.tools.length)
    throw Error("请核对助手名称、模型和工具范围，每个工具只能选择一次");
  const description = [
    "受限助手 · " + input.name.trim() + " · " + (input.model ?? "协作默认模型"),
    "替换个人长期追加，不继承群默认权限。保留个人拒绝。",
    input.allowRequestableReads ? "可申请本群明确列出的查询权限。" : "不可申请其他查询权限。",
  ];
  const entries = input.tools.map(({id, mode}) => {
    const item = dir.catalog.get(id);
    if (!item || item.manifest.visibility !== "group" || !item.manifest.environments.includes(next.environment)
      || !item.manifest.supportedPhases.includes("inspect"))
      throw Error("仅可使用本环境已审核且支持核查的群工具");
    const m = item.manifest;
    const groupCard = m.processingRequest?.requesterDelivery === "group";
    if (mode !== "read" && (!m.sideEffects || (!m.requirePrivatePreview && !groupCard) || !m.allowedConfirmations.includes(mode)))
      throw Error("该工具不支持所选确认方式");
    const how = mode === "read" ? "只读" : mode === "owner" ? "所有者私聊确认" :
      groupCard ? "发起人原群确认" : "发起人私聊确认";
    description.push(m.displayName + " · " + id + "@" + m.version + " · " + m.adapter.kind + " · " + how);
    return grantEntry(item, mode === "read", undefined, mode === "read" ? "none" : mode);
  });
  next.agents ??= {};
  for (const id of users) {
    if (dir.grants.hasAnyTemporary(next.chatId, id)) throw Error("请先收回成员的个人临时授权");
    const denied = next.userDenies[id] ?? [];
    if (denied.includes("*") || entries.some(e => denied.includes(e.capabilityId)))
      throw Error("该成员已有明确拒绝，请先核对授权或移除冲突的工具");
    const retained = input.allowRequestableReads && next.readLeases?.[id]?.filter(lease =>
      !entries.some(entry => entry.capabilityId === lease.capabilityId));
    if (retained && retained.length) next.readLeases![id] = retained;
    else if (next.readLeases) delete next.readLeases[id];
    next.userAllows[id] = entries;
    next.agents[id] = { name: input.name.trim(), ...(input.model ? { model: input.model } : {}),
      ...(input.allowRequestableReads ? { allowRequestableReads: true } : {}) };
  }
  return description.join("\n");
}
