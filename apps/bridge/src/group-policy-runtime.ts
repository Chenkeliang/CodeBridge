import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Ajv } from "ajv";
import { parse } from "yaml";
import {
  resolveSecretRef,
  AccessConfigSchema,
  JsonMapStore,
  groupBindings,
  type GroupPolicy,
  type ManagedChannel,
  type AppConfig,
} from "@codebridge/core";
import type { FeishuMessage } from "@codebridge/channel-feishu";
import {
  CapabilityRuntime,
  groupSourceDigest,
  HttpCapabilityAdapter,
  CliCapabilityAdapter,
  type GroupPhase,
  type PolicyEngine,
} from "@codebridge/policy";

type Binding = ReturnType<typeof groupBindings> extends Map<string, infer B> ? B : never;
type Input = Record<string, unknown>;
type Pending = {
  at: number;
  actor: string;
  chat: string;
  topic: string;
  source: string;
  sourceHash: string;
  version: string;
  expires: number;
  previewHash: string;
  displayed?: number;
  privateThrough?: number;
  confirmationHash?: string;
  confirmedBy?: string;
  targetMember?: string;
  patch?: GroupPolicy;
  binding?: Binding;
  input?: Input;
  frozen?: string;
  key?: string;
  receipt?: string;
  state: "pending" | "executing" | "unknown" | "verify_pending" | "verified" | "failed";
};
type Context = {
  config: () => AppConfig;
  dataDir: string;
  policy: PolicyEngine;
  owner: (id: string) => boolean;
  members: (chat: string) => Promise<{ id: string; name: string }[]>;
  privatePreview?: (actor: string, text: string) => Promise<number>;
  read: (id: string) => Promise<FeishuMessage | undefined>;
  save: (p: GroupPolicy) => void;
  infer: (prompt: string) => Promise<string>;
};
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const isRecord = (v: unknown): v is Input => !!v && typeof v === "object" && !Array.isArray(v);
const ajv = new Ajv({ strict: true, ownProperties: true, addUsedSchema: false });

export function policyIntent(text: string) {
  return /^(?:\/(?:group-policy|group-confirm|group-check|my-access)\b)|(?:本群|这个群|全群|全员|授权|权限|只能查|审批人|开一下|开通|撤销|收回|跟.*一样|恢复默认|谁能|暂停.*写|开启.*写|恢复.*写|关闭.*写)/u.test(
    text.trim(),
  );
}

function skills(dataDir: string, p: GroupPolicy) {
  const root = path.join(fs.realpathSync(dataDir), "group-skills");
  return p.skills.map((id) => {
    const file = path.join(root, id, "SKILL.md");
    if (fs.realpathSync(file) !== file || fs.statSync(file).size > 32768) throw Error("invalid skill path");
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(fs.readFileSync(file, "utf8"));
    const header = match && parse(match[1]!, { maxAliasCount: 0 });
    if (
      !match ||
      header?.id !== id ||
      header.mode !== "collaboration" ||
      !Array.isArray(header.capabilities) ||
      !header.capabilities.every((x: unknown) => typeof x === "string")
    )
      throw Error("invalid skill");
    return { id, prompt: match[2], capabilities: header.capabilities as string[] };
  });
}

/** Recompute offline after the operator has reviewed service and skill changes. */
export function groupReviewDigest(config: AppConfig, dataDir: string, p: GroupPolicy) {
  return groupSourceDigest({
    app: config.feishu.appId,
    chat: p.chatId,
    environment: p.environment,
    skills: skills(dataDir, p),
    aliases: p.aliases,
    presets: config.access?.capabilityPresets,
    tools: config.access?.groupCapabilities,
  });
}

export class GroupPolicyRuntime {
  readonly proposals: JsonMapStore<Pending>;
  private readonly history = new Map<string, { at: number; turns: string[] }>();
  private readonly busy = new Set<string>();
  constructor(private ctx: Context) {
    this.proposals = new JsonMapStore(path.join(ctx.dataDir, "group-proposals.json"));
    const records = this.proposals.read();
    if (Object.values(records).some((x) => x.state === "executing")) {
      for (const x of Object.values(records)) if (x.state === "executing") x.state = "unknown";
      this.proposals.write(records);
    }
  }

  summary(): ManagedChannel["groupAccess"] {
    const policies = this.access().groupPolicies ?? [];
    if (!policies.length) return [];
    const events = Object.values(this.proposals.read());
    return policies.map((p) => {
      const effective = (id: string) => {
        try {
          return [...this.available(p, id).keys()];
        } catch {
          return [];
        }
      };
      const users = new Set([...Object.keys(p.allow.users ?? {}), ...Object.keys(p.deny?.users ?? {})]);
      return {
        chat: p.chatId,
        environment: p.environment,
        writes: p.writeEnabled === true,
        defaults: effective(""),
        users: [...users].map((id) => ({ id, effective: effective(id) })),
        audit: events
          .filter((x) => x.chat === p.chatId)
          .slice(-20)
          .reverse()
          .map((x) => ({
            actor: x.actor,
            at: x.at,
            action: x.binding?.id ?? "policy",
            confirmedBy: x.confirmedBy,
            state: x.state === "pending" && x.expires <= Date.now() ? "expired" : x.state,
          })),
      };
    });
  }

  restrict(chat: string, id: string) {
    const p = this.policy(chat);
    if (!p) throw Error("群策略不可用");
    const next = structuredClone(p);
    if (id === "*") next.writeEnabled = false;
    else {
      if (!/^ou_[A-Za-z0-9_]+$/.test(id)) throw Error("成员编号无效");
      (next.deny ??= { users: {} }).users[id] = ["*"];
    }
    this.ctx.save(next);
    this.invalidate(chat);
    this.proposals.update((all) => ({
      ...all,
      [hash([chat, id, Date.now()])]: {
        at: Date.now(),
        actor: "local",
        chat,
        topic: "",
        source: "",
        sourceHash: "",
        version: String(p.version ?? 0),
        expires: 0,
        previewHash: "",
        state: "verified",
        patch: next,
      },
    }));
  }

  private access() {
    return this.ctx.config().access ?? {};
  }
  private policy(chat: string) {
    const config = this.ctx.config();
    for (const allowed of [config.feishu.policy?.groupAllowlist, config.access?.allowedChats]) {
      if (allowed?.length && !allowed.includes(chat)) return undefined;
    }
    return config.access?.groupPolicies?.find((p) => p.chatId === chat);
  }

  private version(p: GroupPolicy) {
    const a = this.access();
    return hash([
      this.ctx.config().feishu.appId,
      p,
      a.capabilityPresets,
      a.groupCapabilities,
      skills(this.ctx.dataDir, p),
    ]);
  }

  private visibility(p: GroupPolicy) {
    if (!p.reviewedDigest || p.reviewedDigest !== groupReviewDigest(this.ctx.config(), this.ctx.dataDir, p))
      return new Set<string>();
    return new Set(skills(this.ctx.dataDir, p).flatMap((s) => s.capabilities));
  }

  private available(p: GroupPolicy, actor: string, visible = this.visibility(p)) {
    const allowed = groupBindings(this.access(), p, actor);

    for (const id of allowed.keys()) if (!visible.has(id)) allowed.delete(id);
    return allowed;
  }

  private async native(msg: FeishuMessage) {
    if (msg.senderKind !== "user" || msg.chatType !== "group" || msg.rawContentType !== "text") return;
    const original = await this.ctx.read(msg.messageId);
    const raw = original?.raw as
      | {
          updated?: boolean;
          deleted?: boolean;
          msg_type?: string;
          body?: { content?: string };
          create_time?: string;
        }
      | undefined;
    const incoming = (msg.raw as { message?: { content?: string } } | undefined)?.message?.content;
    if (
      !original ||
      original.senderId !== msg.senderId ||
      original.chatId !== msg.chatId ||
      original.messageId !== msg.messageId ||
      raw?.updated ||
      raw?.deleted ||
      raw?.msg_type !== "text" ||
      !raw.body?.content ||
      !incoming ||
      JSON.parse(incoming).text !== JSON.parse(raw.body.content).text
    )
      return;
    return {
      sourceHash: hash([original.senderId, original.chatId, raw.body.content]),
      created: Number(raw.create_time),
      text: String(JSON.parse(incoming).text)
        .replace(/^@_user_\d+\s+/u, "")
        .trim(),
    };
  }

  private id(m: FeishuMessage) {
    return hash([m.chatId, m.senderId, m.messageId]).slice(0, 24);
  }

  record(m: FeishuMessage, displayed: number | undefined, reply: string) {
    const id = this.id(m);
    const row = this.proposals.read()[id];
    if (displayed && row?.state === "pending" && !row.displayed && row.previewHash === hash(reply)) {
      this.proposals.update((all) => {
        all[id]!.displayed = displayed;
        return all;
      });
    }
  }

  invalidate(chat: string) {
    this.proposals.update((all) => {
      for (const item of Object.values(all))
        if (item.chat === chat && item.state === "pending") item.state = "failed";
      return all;
    });
  }

  departed(chat: string, ids: string[]) {
    const p = this.policy(chat);
    if (!p || !ids.length) return;
    this.invalidate(chat);
    const next = structuredClone(p);
    for (const id of ids) {
      delete next.allow.users?.[id];
      const approvals = [...next.allow.default, ...Object.values(next.allow.users ?? {}).flat()]
        .flatMap((x) => (typeof x === "string" ? (this.access().capabilityPresets?.[x] ?? []) : [x]))
        .filter((b) => b.approvers?.includes(id))
        .map((b) => b.id);
      if (approvals.length) {
        const denied = (next.deny ??= { users: {} }).users;
        denied[id] = [...new Set([...(denied[id] ?? []), ...approvals])];
      }
    }
    this.ctx.save(next);
  }

  private stage(m: FeishuMessage, p: Pending, description: string) {
    const key = this.id(m);
    if (!description.trim() || Buffer.byteLength(description) > 6000 || p.expires <= Date.now())
      return "无法完整展示有效预览，未建立提案。";
    const reply = p.confirmationHash
      ? description + "\n请发起人核对私聊预览，确认后在本话题回复私聊中的完整确认指令。"
      : description +
      "\n确认人请在原话题回复 /group-confirm " +
      key +
      "（" +
      Math.max(0, Math.floor((p.expires - Date.now()) / 1000)) +
      " 秒内有效）。";
    if (this.proposals.read()[key]) return "该请求已有处理记录，请查看原话题。";
    this.proposals.update((all) => {
      for (const item of Object.values(all)) {
        if (item.state === "pending" && item.chat === p.chat && item.actor === p.actor && item.topic === p.topic)
          item.state = "failed";
      }
      return { ...all, [key]: { ...p, previewHash: hash(reply) } };
    });
    return reply;
  }

  private patch(msg: FeishuMessage, p: GroupPolicy, proposal: Pending, people: Map<string, string>) {
    const text = msg.content.trim().replace(/^\/group-policy\s*/, "");
    const ids = [...new Set((msg.mentions ?? []).filter((m) => !m.isBot).map((m) => m.openId))];
    const target = ids[0];
    if (ids.length > 1 || (ids.length && (!target || !people.has(target)))) return "请一次原生 @ 一名本群成员。";
    const everyone = /全员|全群|所有人/.test(text);
    if (target && /暂停.*写|关闭.*写|开启.*写|恢复.*写/.test(text))
      return "请明确本群写入开关或成员授权，不要混用。";
    const next = structuredClone(p);
    const presets = Object.keys(this.access().capabilityPresets ?? {});
    const readOnly = /只能查|仅查询|只查|只读/.test(text);
    if (everyone && readOnly) return "未变更权限。若需全群只读，请先暂停本群写入，再指定只读能力组。";
    if (/不|别|禁止|取消|拒绝|暂缓|[?？]/.test(readOnly ? text.replace(/不能(?:修复|修|修改|写入)/g, "") : text))
      return "没有更改权限。请明确要收回或授予的能力。";
    const selected = presets.filter(
      (id) =>
        text.includes(id) ||
        Object.entries(p.aliases ?? {}).some(([alias, key]) => key === id && text.includes(alias)),
    );
    const preset = selected.length === 1 ? selected[0] : undefined;
    const rules = preset && this.access().capabilityPresets?.[preset];
    let action = "";
    if (/暂停.*写|关闭.*写/.test(text)) {
      next.writeEnabled = false;
      action = "暂停全群写入";
    } else if (/开启.*写|恢复.*写/.test(text)) {
      next.writeEnabled = true;
      action = "恢复全群已授权写入";
    } else if (target && !everyone && /撤销|收回/.test(text)) {
      (next.deny ??= { users: {} }).users[target] = ["*"];
      action = "撤销个人全部业务权限";
    } else if (target && !everyone && /跟.*一样|恢复默认/.test(text)) {
      delete next.allow.users?.[target];
      delete next.deny?.users[target];
      action = "恢复群默认";
    } else if (rules && preset && (target ? !everyone : everyone) && (readOnly || /授权|开通|开放|开一下/.test(text))) {
      const names = rules.map((b) => b.id);
      if (target) {
        const list = ((next.allow.users ??= {})[target] ??= []);
        if (!list.includes(preset)) list.push(preset);
        if (readOnly) {
          const denies = (next.deny ??= { users: {} }).users;
          denies[target] = [
            ...new Set([
              ...(denies[target] ?? []),
              ...Object.entries(this.access().groupCapabilities ?? {})
                .filter(([, t]) => t.side_effects)
                .map(([id]) => id),
            ]),
          ];
        }
      } else if (!next.allow.default.includes(preset)) next.allow.default.push(preset);
      action = readOnly ? "仅允许查询，拒绝写入" : "追加 " + names.join("、");
    } else return "请明确全群或原生 @ 一名成员，并指定能力组。可选 " + presets.join("、") + "。";
    const a = this.access();
    AccessConfigSchema.parse({
      ...a,
      groupPolicies: a.groupPolicies!.map((g) => (g.chatId === p.chatId ? next : g)),
    });
    if (hash(next) === hash(p)) return "该设置已生效，无需更改。";
    const names = (x: GroupPolicy) => [...this.available(x, target ?? "").keys()].join("、") || "无";
    const who = target
      ? people.get(target) + "（身份尾号 " + target.slice(-6) + "）"
      : "本群现有及未来成员（保留个人例外）";
    const visible = this.visibility(p);
    const affected = [...people.keys()].filter(
      (id) =>
        [...this.available(p, id, visible).keys()].join() !== [...this.available(next, id, visible).keys()].join(),
    ).length;
    return this.stage(
      msg,
      { ...proposal, patch: next, targetMember: target },
      "群授权预览 · " +
        p.environment +
        " · " +
        who +
        " · " +
        action +
        "\n默认或个人有效能力 " +
        names(p) +
        " → " +
        names(next) +
        "。当前影响 " +
        affected +
        " 人。",
    );
  }

  private current(r: Pending) {
    const p = this.policy(r.chat);
    if (!p || this.version(p) !== r.version) throw Error("policy changed");
    if (r.binding && !this.available(p, r.actor).has(r.binding.id)) throw Error("revoked");
    return p;
  }

  private preflight(id: string) {
    const tools = this.access().groupCapabilities!;
    for (const key of new Set([id, tools[id]!.verifyCapabilityId])) {
      if (!key) continue;
      const tool = tools[key];
      if (!tool?.enabled) throw Error("Tool disabled");
      const endpoint = tool.endpoint;
      if ("command" in endpoint) {
        new CliCapabilityAdapter(key,{command:endpoint.command,groupSha256:endpoint.sha256}).preflight();
      } else resolveSecretRef(endpoint.authSecretRef);
    }
  }

  private async call(r: Pending, phase: GroupPhase, proposalId?: string) {
    const p = this.current(r);
    const b = r.binding!;
    const tools = this.access().groupCapabilities!;
    const original = tools[b.id]!;
    const id = (phase === "verify" && original.verifyCapabilityId) || b.id;
    const t = tools[id]!;

    const receipt = proposalId && this.proposals.read()[proposalId];
    if (
      !t?.enabled ||
      (phase === "execute" &&
        (!receipt || receipt.state !== "executing" || !r.confirmedBy || !r.frozen || !r.key)) ||
      (phase === "verify" && (!receipt || !r.key || !["unknown", "verify_pending"].includes(receipt.state)))
    )
      throw Error("invalid state");
    const decision = this.ctx.policy.evaluate(id, {
      phase,
      environment: p.environment,
      confirmation: b.confirm,
      approvalGranted: phase === "execute" && !!r.confirmedBy,
    });
    if (
      !decision.allowed ||
      decision.capability.source?.revision !== t.revision ||
      decision.capability.source.ref !== ("url" in t.endpoint ? t.endpoint.url : t.endpoint.command) ||
      decision.capability.risk !== t.risk ||
      !r.input ||
      !ajv.validate(original.inputSchema, r.input)
    )
      throw Error("invalid invocation");
    if (phase === "preview") this.preflight(b.id);

    const envelope = {
      protocolVersion: "1.0",
      platform: "feishu",
      appId: this.ctx.config().feishu.appId,
      actorId: r.actor,
      confirmedBy: r.confirmedBy,
      chatId: r.chat,
      topicId: r.topic,
      environment: p.environment,
      capabilityId: id,
      revision: t.revision,
      phase,
      requestId: hash([r.chat, r.source, b.id]),
      idempotencyKey: r.key,
      freezeHash: r.frozen,
      receiptId: r.receipt,
    };
    const runtime = new CapabilityRuntime([
      "command" in t.endpoint ? new CliCapabilityAdapter(id, {
        command: t.endpoint.command, groupSha256:t.endpoint.sha256, timeoutMs:t.endpoint.timeoutMs??20000,
      }) : new HttpCapabilityAdapter(id, {
        groupProtocol: true,
        url: t.endpoint.url,
        timeoutMs: t.endpoint.timeoutMs ?? 20000,
        headers: { authorization: "Bearer " + resolveSecretRef(t.endpoint.authSecretRef) },
      }),
    ]);
    const { output: data } = await runtime.execute(id, {
      input: { envelope, input: r.input },
      context: { environment: p.environment },
    });
    if (
      !isRecord(data) ||
      (data.ok !== true &&
        !(phase === "execute" && data.ok === false && data.status === "failed" && data.committed === false)) ||
      data.requestId !== envelope.requestId ||
      data.phase !== phase ||
      typeof data.summary !== "string" ||
      data.summary.length > 2000
    )
      throw Error("invalid response");
    // Private actions may contain SQL or target identifiers even in an erroneous service response.
    const summary = original.privatePreview
      ? phase === "verify" ? "本次操作已核验。"
        : phase === "execute" ? "请重新核对目标状态。"
        : data.status === "ready" ? "已生成专项操作预览。"
        : data.status === "no_op" ? "无需重复操作。" : "未满足执行条件，请人工复核。"
      : data.summary;
    return { ...data, summary } as Input & { summary: string };
  }

  private async verify(id: string, r: Pending) {
    try {
      const result = await this.call(r, "verify", id);
      if (
        result.verified !== true ||
        typeof result.receiptId !== "string" ||
        !result.receiptId ||
        (r.receipt ? result.receiptId !== r.receipt : result.idempotencyKey !== r.key)
      )
        throw Error("not verified");
      const members = await this.ctx.members(r.chat);
      if (!members.some((x) => x.id === r.actor)) throw Error("member left");
      this.current(r);
      this.proposals.update((all) => {
        all[id]!.state = "verified";
        all[id]!.receipt = String(result.receiptId);
        return all;
      });
      return "回查通过。" + result.summary;
    } catch {
      if (!r.receipt) return "结果仍不明确，请人工核实。不会重试写入。";
      return "写入已提交，回查未完成。请核实状态，勿重复提交。可在原话题回复 /group-check " + id;
    }
  }

  private async confirm(msg: FeishuMessage, topic: string, id: string, check: boolean) {
    const r = this.proposals.read()[id];
    if (!r || r.chat !== msg.chatId || r.topic !== topic) return "本话题没有对应提案。";
    const actor = msg.senderId;
    if (check) {
      if (actor !== r.actor && actor !== r.confirmedBy && !this.ctx.owner(actor)) return "无权查询。";
      return r.binding && (r.state === "unknown" || r.state === "verify_pending")
        ? this.verify(id, r)
        : "当前记录状态 " + r.state + "，不会重复执行。";
    }
    const mode = r.patch ? "owner" : r.binding?.confirm;
    const permitted = () => {
      const denied = this.policy(r.chat)?.deny?.users[actor] ?? [];
      if (r.patch) return this.ctx.owner(actor) && actor === r.actor;
      if (denied.includes("*") || denied.includes(r.binding!.id)) return false;
      return mode === "owner"
        ? this.ctx.owner(actor)
        : mode === "requester"
          ? actor === r.actor
          : mode === "designated_approver" && !!r.binding?.approvers?.includes(actor);
    };
    if (!permitted() || r.state !== "pending" || !r.displayed || r.expires <= Date.now())
      return "确认无效或已处理。";
    const [original, confirmation, people] = await Promise.all([
      this.ctx.read(r.source),
      this.native(msg),
      this.ctx.members(r.chat),
    ]);
    const raw = original?.raw as { deleted?: boolean; updated?: boolean; body?: { content?: string } } | undefined;
    const members = new Set(people.map((x) => x.id));
    if (
      !confirmation ||
      (r.confirmationHash ? hash(confirmation.text) !== r.confirmationHash
        : confirmation.text !== "/group-confirm " + id) ||
      (r.binding && this.access().groupCapabilities?.[r.binding.id]?.privatePreview &&
        (!r.confirmationHash || !r.privateThrough || confirmation.created <= r.privateThrough)) ||
      !Number.isFinite(confirmation.created) ||
      confirmation.created <= r.displayed ||
      !original ||
      original.messageId !== r.source ||
      raw?.deleted ||
      raw?.updated ||
      hash([original.senderId, original.chatId, raw?.body?.content]) !== r.sourceHash ||
      (r.targetMember && !members.has(r.targetMember)) ||
      !members.has(actor) ||
      !members.has(r.actor) ||
      !permitted() ||
      r.expires <= Date.now()
    )
      return "来源、成员或确认时间已失效。";
    this.current(r);
    const all = this.proposals.read();
    if (all[id]?.state !== "pending") return "已处理。";
    if (r.key && Object.values(all).some((x) => x.key === r.key && !["pending", "failed"].includes(x.state)))
      return "同一业务操作已有记录，请核实结果。";
    if (r.binding) {
      try { this.preflight(r.binding.id); }
      catch {
        this.proposals.update(items => { items[id]!.state = "failed"; return items; });
        return "执行或回查工具未通过校验，未执行操作。";
      }
    }
    r.state = "executing";
    r.confirmedBy = actor;
    const save = () => this.proposals.update((items) => ({ ...items, [id]: r }));
    save();
    if (r.patch) {
      this.ctx.save(r.patch);
      this.invalidate(r.chat);
      r.state = "verified";
      save();
      return "已更新本群授权。";
    }
    try {
      const result = await this.call(r, "execute", id);
      if (result.ok === false && result.idempotencyKey === r.key) {
        r.state = "failed";
        save();
        return "操作未提交。" + result.summary;
      }
      if (
        typeof result.receiptId !== "string" ||
        !result.receiptId ||
        result.idempotencyKey !== r.key ||
        !Number.isSafeInteger(result.affectedCount) ||
        (result.affectedCount as number) < 0
      )
        throw Error("invalid receipt");
      r.receipt = result.receiptId;
    } catch {
      r.state = "unknown";
      save();
      return "执行结果不明，勿重复提交。可在原话题只读核实 /group-check " + id;
    }
    r.state = "verify_pending";
    save();
    return this.verify(id, r);
  }

  async answer(m: FeishuMessage, topic: string) {
    const p = this.policy(m.chatId);
    if (!p || m.chatType !== "group" || m.senderKind !== "user" || !m.senderId.startsWith("ou_"))
      return "仅支持当前群内已核实的真人。";
    const text = m.content.trim();
    const members = new Map((await this.ctx.members(m.chatId)).map((x) => [x.id, x.name]));
    if (!members.has(m.senderId)) return "无法核实群成员身份。";
    const command = /^\/group-(confirm|check) ([a-f0-9]{24})(?: [a-f0-9]{32})?$/.exec(text);
    if (command) return this.confirm(m, topic, command[2]!, command[1] === "check");
    const native = await this.native(m);
    if (!native) return "请在本群使用原生文字发送。";
    const r: Pending = {
      at: Date.now(),
      actor: m.senderId,
      topic,
      chat: m.chatId,
      source: m.messageId,
      sourceHash: native.sourceHash,
      version: this.version(p),
      expires: Date.now() + 300000,
      previewHash: "",
      state: "pending",
    };
    this.current(r);
    const allowed = this.available(p, r.actor);
    if (text === "/my-access" || /查看.*权限|谁能|权限配置/.test(text)) {
      if (this.ctx.owner(r.actor) && text !== "/my-access") {
        const visible = this.visibility(p);
        return [
          "本群写入" + (p.writeEnabled ? "开启" : "关闭"),
          ...[...members].map(
            ([id, name]) => name + " · " + ([...this.available(p, id, visible).keys()].join("、") || "无"),
          ),
        ].join("\n");
      }
      return "本群当前可用能力 " + ([...allowed.keys()].join("、") || "无");
    }
    if (!p.reviewedDigest || p.reviewedDigest !== groupReviewDigest(this.ctx.config(), this.ctx.dataDir, p))
      return "群能力配置尚未审核或已发生变化，请联系所有者重新核对。";
    if (policyIntent(text))
      return this.ctx.owner(r.actor) ? this.patch(m, p, r, members) : "只有所有者可以调整群授权。";
    if (text.startsWith("/")) return "本群已启用群策略，请直接描述业务问题。";
    const scope = hash([r.chat, r.topic, r.actor, r.version]);
    if (this.busy.has(scope) || this.busy.size >= 8) return "当前有请求正在处理，请稍后重试。";
    this.busy.add(scope);
    try {
      const defs = this.access().groupCapabilities!;
      const tools = [...allowed].map(([id]) => ({
        id,
        phase: defs[id]!.side_effects ? "preview" : "inspect",
        schema: defs[id]!.inputSchema,
      }));
      const previous = this.history.get(scope);
      const history = previous && Date.now() - previous.at < 1800000 ? previous.turns : [];
      const results: Input[] = [];
      const inspected = new Set<string>();
      const prompts = skills(this.ctx.dataDir, p)
        .filter((s) => !s.capabilities.length || s.capabilities.some((id) => allowed.has(id)))
        .map((s) => s.prompt);
      for (let step = 0; step < 4; step++) {
        const output = await this.ctx.infer(
          JSON.stringify({ groupProtocol: 1, prompts, tools, history, question: text.slice(0, 16000), results }),
        );
        this.current(r);
        if (!(await this.ctx.members(r.chat)).some((x) => x.id === r.actor)) return "成员身份已变化。";
        this.current(r);
        const intent: unknown = JSON.parse(output);
        if (!isRecord(intent)) throw Error("invalid intent");
        if (typeof intent.answer === "string" && intent.answer.trim()) {
          if (this.history.size >= 200) this.history.delete(this.history.keys().next().value!);
          this.history.set(scope, {
            at: Date.now(),
            turns: [...history, text.slice(0, 2000), intent.answer.slice(0, 2000)].slice(-6),
          });
          return results.length ? results.map((x) => x.summary).join("\n") : intent.answer;
        }
        const b = typeof intent.id === "string" && allowed.get(intent.id);
        if (!b || !isRecord(intent.input) || !tools.some((t) => t.id === b.id && t.phase === intent.phase))
          return "本群未授权此操作。";
        const required = defs[b.id]!.inspectCapabilityId;
        if (required && !inspected.has(hash([required, intent.input]))) return "请先完成相同对象的只读核查。";
        const request = { ...r, binding: b, input: intent.input };
        if (intent.phase === "inspect" && inspected.has(hash([b.id, intent.input])))
          return results.map((x) => x.summary).join("\n");
        const result = await this.call(request, intent.phase as GroupPhase);
        if (!(await this.ctx.members(r.chat)).some((x) => x.id === r.actor)) return "成员身份已变化。";
        this.current(r);
        if (intent.phase === "inspect") {
          if (result.status !== "ready") return result.summary;
          inspected.add(hash([b.id, intent.input]));
          results.push({ id: b.id, summary: result.summary });
          continue;
        }
        if (result.status !== "ready") return result.summary;
        if (
          typeof result.targetRef !== "string" ||
          !result.targetRef ||
          typeof result.freezeHash !== "string" ||
          !result.freezeHash ||
          typeof result.expiresInSec !== "number" ||
          result.expiresInSec < 1 ||
          !Array.isArray(result.checks) ||
          !result.checks.length ||
          !result.checks.every((x) => isRecord(x) && x.passed === true)
        )
          throw Error("invalid preview");
        request.expires = Date.now() + 1000 * Math.min(b.proposalTtlSec ?? 300, result.expiresInSec);
        request.frozen = result.freezeHash;
        request.key = hash([p.environment, b.id, result.targetRef, result.freezeHash]);
        if (defs[b.id]!.privatePreview) {
          if (b.confirm !== "requester" || !this.ctx.privatePreview || typeof result.privatePreview !== "string"
            || !result.privatePreview.trim() || Buffer.byteLength(result.privatePreview) > 10000
            || this.proposals.read()[this.id(m)]) return "未能生成有效的私密预览，未执行。";
          const code = "/group-confirm " + this.id(m) + " " + randomBytes(16).toString("hex");
          const privateText = [p.environment, b.id, result.privatePreview,
            "请核对以上完整操作。确认后在原群话题发送以下指令，有效期 " + Math.floor((request.expires - Date.now()) / 1000) + " 秒。不要转发本条消息。", code].join("\n");
          try { request.privateThrough = await this.ctx.privatePreview(r.actor, privateText); }
          catch { return "私聊预览未确认送达，未建立执行提案。"; }
          if (!request.privateThrough || !Number.isFinite(request.privateThrough)) return "私聊预览未确认送达，未执行。";
          request.confirmationHash = hash(code);
          this.current(r);
        }
        const approver = b.confirm === "requester" ? "发起人" : b.confirm === "owner" ? "所有者" : "指定审批人";
        return this.stage(m, request, request.confirmationHash ? result.summary
          : [p.environment, b.id, result.summary, "由" + approver + "确认"].join("\n"));
      }
      return "核查步骤超限，未执行写入。";
    } finally {
      this.busy.delete(scope);
    }
  }
}
