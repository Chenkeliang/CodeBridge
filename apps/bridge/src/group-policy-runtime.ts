import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Ajv } from "ajv";
import { parse } from "yaml";
import {
  enforceOutputGate,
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

import { GroupDirectory, allEntries, type GroupGrantRecord } from "./group-grants.js";
import type { CatalogItem } from "./catalog.js";
type Binding = (ReturnType<typeof groupBindings> extends Map<string, infer B> ? B : never) & {
  readOnly?: boolean;
};
export type ProposalButton = { proposalId: string; token: string; kind: "group_proposal" };
export type CardClick = { actor: string; messageId: string; chatId: string; value: unknown };
type Input = Record<string, unknown>;
type Outcome = {
  text: string;
  source: string;
  thread: boolean;
  ids: string[];
  private: boolean;
  proposalId: string;
};
type Pending = {
  feedback?: Outcome & { next: number; attempts: number };
  confirmationMessage?: string;
  feedbackDelivered?: boolean;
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
  targets?: string[];
  grant?: GroupGrantRecord;
  grantHash?: string;
  pendingCard?: string;
  cards?: Record<string, { tokenHash: string; actor?: string; codeHash?: string }>;
  postedId?: string;
  thread?: boolean;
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
  directory?: GroupDirectory;
  ownerId?: () => string | undefined;
  sendPrivateCard?: (
    actor: string,
    text: string,
    button: ProposalButton,
  ) => Promise<{ messageId: string; displayedThrough: number }>;
  deliver?: (result: Outcome) => Promise<void>;
  finishCards?: (ids: string[], status: string) => Promise<void>;
  privatePreview?: (actor: string, text: string) => Promise<number>;
  read: (id: string) => Promise<FeishuMessage | undefined>;
  save: (p: GroupPolicy) => void;
  infer: (prompt: string) => Promise<string>;
};
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const isRecord = (v: unknown): v is Input => !!v && typeof v === "object" && !Array.isArray(v);
const ajv = new Ajv({ strict: true, ownProperties: true, addUsedSchema: false });

const unavailable = "无法核实原消息或发送者，请稍后重新发送。";
const changed = "原消息已删除，或正文、@ 对象已变更，本次请求已失效。请重新发送。";

function nativeBody(content: unknown, rawMentions: unknown) {
  if (typeof content !== "string") return;
  let body: unknown;
  try {
    body = JSON.parse(content);
  } catch {
    return;
  }
  if (!isRecord(body) || typeof body.text !== "string" || !body.text.trim()) return;
  const rows = rawMentions ?? [];
  if (!Array.isArray(rows)) return;
  const mentions: { key: string; id: string }[] = [];
  const keys = new Set(body.text.match(/@_user_\d+\b/gu) ?? []);
  for (const row of rows) {
    if (!isRecord(row) || typeof row.key !== "string" || !keys.delete(row.key)) return;
    const id = isRecord(row.id) ? row.id.open_id : row.id;
    if (typeof id !== "string" || !/^ou_\w+$/.test(id)) return;
    mentions.push({ key: row.key, id });
  }
  if (keys.size || body.text.includes("@_all")) return;
  return { text: body.text, mentions: mentions.sort((a, b) => a.key.localeCompare(b.key)) };
}

const groupRun = /^\/group-run(?=\s|$)/iu;

export function catalogQuestion(text: string) {
  return /^\/(?:cap|capabilities)(?:\s+list)?$|(?:哪些|查看|列出|有哪些|可用|可开通).{0,16}能力|能力(?:清单|目录|列表)/u.test(
    text.trim(),
  );
}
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

export function legacyVisible(dataDir: string, p: GroupPolicy) {
  return new Set(skills(dataDir, p).flatMap((s) => s.capabilities));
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
  readonly proposals: Pick<JsonMapStore<Pending>, "read" | "write" | "update">;
  private readonly history = new Map<string, { at: number; turns: string[] }>();
  private readonly busy = new Set<string>();
  private readonly delivering = new Set<string>();
  constructor(private ctx: Context) {
    const legacy = new JsonMapStore<Pending>(path.join(ctx.dataDir, "group-proposals.json"));
    this.proposals = this.dir?.grants.proposals(() => legacy.read()) ?? legacy;
    this.proposals.update((rows) => {
      for (const [id, r] of Object.entries(rows)) {
        if (r.state === "pending" && this.dir?.grants.hasDecision(r.chat, id)) {
          r.state = "unknown";
          this.queue(id, r, "原确认记录不完整，请人工核实。不会重新执行。");
        } else if (
          r.state === "executing" ||
          (r.state === "verify_pending" && !r.feedback && !r.feedbackDelivered)
        ) {
          if (r.state === "executing") r.state = "unknown";
          this.queue(
            id,
            r,
            r.binding
              ? "任务中断，请在原话题只读核实 /group-check " + id + "，不要重新提交。"
              : "授权变更结果待核实，请查看本群权限。",
          );
        }
      }
      return rows;
    });
  }

  private queue(id: string, r: Pending, text: string) {
    if (!this.ctx.deliver) return;
    r.feedback = {
      proposalId: id,
      text,
      source: r.source,
      thread: !!r.thread,
      ids: Object.keys(r.cards ?? {}),
      private: !!r.privateThrough || !!r.confirmationMessage,
      attempts: 0,
      next: 0,
    };
  }

  // Only replay public delivery data. Never reconstruct or execute a tool request here.
  async deliverPending() {
    const deliver = this.ctx.deliver;
    if (!deliver || !this.dir || this.ctx.config().feishu.appId !== this.dir.grants.appId) return;
    for (const [id, r] of Object.entries(this.proposals.read())) {
      const entry = r.feedback;
      if (!entry || entry.next > Date.now() || this.delivering.has(id) || this.updating.has(id)) continue;
      this.delivering.add(id);
      try {
        const live = this.proposals.read()[id]?.feedback;
        if (!live || live.next > Date.now() || live.text !== entry.text) continue;
        let sent = false;
        try {
          if (!this.permittedChat(r.chat) || this.ctx.config().feishu.appId !== this.dir.grants.appId)
            throw Error("Delivery not permitted");
          await deliver(entry);
          sent = true;
        } catch {
          /* Keep the original idempotency key for delivery retries. */
        }
        this.proposals.update((rows) => {
          const row = rows[id];
          if (!row?.feedback || row.feedback.text !== entry.text) return rows;
          if (sent) {
            delete row.feedback;
            row.feedbackDelivered = true;
          } else {
            row.feedback.attempts++;
            row.feedback.next = Date.now() + Math.min(300000, 2000 * 2 ** Math.min(row.feedback.attempts, 8));
          }
          return rows;
        });
        this.dir.catalog.audit(sent ? "delivered" : "delivery_pending", r.chat, {
          id,
          attempt: entry.attempts + 1,
        });
      } finally {
        this.delivering.delete(id);
      }
    }
  }

  async respond(msg: FeishuMessage, topic: string) {
    const reply = await this.answer(msg, topic);
    const id = /^\/group-confirm ([a-f0-9]{24})\b/.exec(msg.content.trim())?.[1];
    if (id && this.ctx.deliver && this.proposals.read()[id]?.confirmationMessage === msg.messageId) {
      await this.deliverPending();
      return null;
    }
    return reply;
  }

  private readonly updating = new Map<string, Promise<void>>();
  reconcilePending() {
    if (!this.dir) return;
    const rows = this.proposals.read();
    let changed = false;
    for (const [id, r] of Object.entries(rows)) {
      if (r.state !== "pending" || (!r.grant && !this.entries(r.chat))) continue;
      try {
        if (r.expires > Date.now()) {
          this.current(r);
          continue;
        }
      } catch {
        /* fail closed on changed policy */
      }
      r.state = "failed";
      changed = true;
      this.dir.catalog.audit("invalidated", r.chat, { actor: r.actor, id, state: r.state });
      if (r.cards) void this.ctx.finishCards?.(Object.keys(r.cards), "该提案已失效。").catch(() => {});
    }
    if (changed) this.proposals.write(rows);
  }
  private get dir() {
    return this.ctx.directory;
  }
  groupCommand(m: FeishuMessage) {
    return (
      groupRun.test(m.content.trim()) ||
      ((policyIntent(m.content) || catalogQuestion(m.content)) && this.handles(m))
    );
  }
  handles(m: FeishuMessage) {
    if (groupRun.test(m.content.trim())) return true;
    if (catalogQuestion(m.content) && this.ctx.owner(m.senderId) && m.senderKind === "user") return true;
    if (m.chatType !== "group") return false;
    return (
      !!this.dir?.grants.read(m.chatId) ||
      !!this.access().groupPolicies?.some((p) => p.chatId === m.chatId) ||
      !!(this.dir && this.ctx.owner(m.senderId) && policyIntent(m.content))
    );
  }
  grantVersions() {
    return this.dir?.grants.list().map((g) => [g.chatId, g.grantVersion]);
  }
  management() {
    return this.dir?.catalog
      .list()
      .map((r) => ({ id: r.id, name: r.name, status: r.status, version: r.version, risk: r.risk }));
  }
  private entries(chat: string) {
    return this.dir?.grants.read(chat);
  }
  private packages(p: GroupPolicy) {
    const result = new Map<string, CatalogItem>();
    const g = this.entries(p.chatId);
    if (g)
      for (const b of allEntries(g)) {
        if (result.has(b.capabilityId)) continue;
        const item = this.dir!.find(g, b);
        if (item) result.set(b.capabilityId, item);
      }
    return result;
  }
  private tools(p: GroupPolicy) {
    if (!this.entries(p.chatId)) return this.access().groupCapabilities ?? {};
    return Object.fromEntries([...this.packages(p)].map(([k, v]) => [k, v.tool]));
  }
  summary(): ManagedChannel["groupAccess"] {
    this.reconcilePending();
    const db = this.dir?.grants.list() ?? [];
    const policies = [
      ...(this.access().groupPolicies ?? []).filter((p) => !db.some((g) => g.chatId === p.chatId)),
      ...db.map((g) => this.dir!.policy(g)),
    ];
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
        grantVersion: this.entries(p.chatId)?.grantVersion,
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
    if (this.entries(chat)) {
      const updated = this.dir!.grants.revoke(chat, id === "*" ? undefined : id, "local", id === "*");
      this.dir!.catalog.audit("restrict", chat, { actor: "local", id, version: updated.grantVersion });
      this.invalidate(chat);
      return;
    }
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
  private permittedChat(chat: string) {
    const config = this.ctx.config();
    return [config.feishu.policy?.groupAllowlist, config.access?.allowedChats].every(
      (a) => !a?.length || a.includes(chat),
    );
  }
  private policy(chat: string) {
    const config = this.ctx.config();
    if (!this.permittedChat(chat)) return;
    if (this.dir) {
      if (config.feishu.appId !== this.dir.grants.appId) return;
      const grant = this.entries(chat);
      if (grant)
        return this.access().feishuGrants?.some((g) => g.chatId === chat) ? undefined : this.dir.policy(grant);
    }
    return config.access?.groupPolicies?.find((p) => p.chatId === chat);
  }

  private version(p: GroupPolicy) {
    const g = this.entries(p.chatId);
    if (g) return this.dir!.version(g);
    if (!p.skills.length) return hash(["new", this.ctx.config().feishu.appId, p.chatId]);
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
    if (this.entries(p.chatId)) return new Set(this.packages(p).keys());
    if (!p.skills.length) return new Set<string>();
    if (!p.reviewedDigest || p.reviewedDigest !== groupReviewDigest(this.ctx.config(), this.ctx.dataDir, p))
      return new Set<string>();
    return legacyVisible(this.ctx.dataDir, p);
  }

  private available(p: GroupPolicy, actor: string, visible = this.visibility(p)) {
    const g = this.entries(p.chatId);
    if (g) return this.dir!.effective(g, actor);
    const allowed = groupBindings(this.access(), p, actor);

    for (const id of allowed.keys()) if (!visible.has(id)) allowed.delete(id);
    return allowed;
  }

  private async source(messageId: string, senderId: string, chatId: string) {
    const original = await this.ctx.read(messageId).catch(() => undefined);
    const raw = original?.raw;
    if (
      !original ||
      original.messageId !== messageId ||
      original.senderId !== senderId ||
      original.chatId !== chatId ||
      original.chatType !== "group" ||
      !isRecord(raw)
    )
      return unavailable;
    if (raw.deleted || (raw.msg_type && raw.msg_type !== "text")) return changed;
    if (raw.msg_type !== "text" || !isRecord(raw.body)) return unavailable;
    const body = nativeBody(raw.body.content, raw.mentions);
    if (!body) return unavailable;
    // Feishu may set updated without changing text or the identities behind mention placeholders.
    return { sourceHash: hash([messageId, senderId, chatId, body]), created: Number(raw.create_time), body };
  }

  private async native(msg: FeishuMessage) {
    if (msg.senderKind !== "user" || msg.chatType !== "group") return unavailable;
    if (msg.rawContentType !== "text") return "请在本群用纯文字发送指令，并从列表中选择要 @ 的对象。";
    const event = isRecord(msg.raw) && msg.raw.message;
    if (!isRecord(event)) return unavailable;
    const incoming = nativeBody(event.content, event.mentions);
    if (!incoming) return unavailable;
    const current = await this.source(msg.messageId, msg.senderId, msg.chatId);
    if (typeof current === "string") return current;
    if (
      hash(incoming) !== hash(current.body) ||
      JSON.stringify((msg.mentions ?? []).map((m) => m.openId).sort()) !==
        JSON.stringify(incoming.mentions.map((m) => m.id).sort())
    )
      return changed;
    const self = new Set(msg.mentions?.filter((m) => m.isBot).map((m) => m.openId));
    const botKeys = new Set(incoming.mentions.filter((m) => self.has(m.id)).map((m) => m.key));
    const text = incoming.text.replace(/@_user_\d+\b/gu, (key) => (botKeys.has(key) ? "" : key)).trim();
    return { ...current, text };
  }

  private id(m: FeishuMessage) {
    return hash([m.chatId, m.senderId, m.messageId]).slice(0, 24);
  }

  buttons(m: FeishuMessage, text: string): ProposalButton | undefined {
    const id = this.id(m),
      row = this.proposals.read()[id];
    if (!row || row.state !== "pending" || row.displayed || row.previewHash !== hash(text) || row.privateThrough)
      return;
    const token = randomBytes(24).toString("hex");
    this.proposals.update((all) => {
      all[id]!.pendingCard = hash(token);
      return all;
    });
    return { kind: "group_proposal", proposalId: id, token };
  }

  record(m: FeishuMessage, displayed: number | undefined, reply: string, messageId?: string) {
    const id = this.id(m);
    const row = this.proposals.read()[id];
    if (displayed && row?.state === "pending" && !row.displayed && row.previewHash === hash(reply)) {
      this.proposals.update((all) => {
        const item = all[id]!;
        item.displayed = displayed;
        item.postedId = messageId;
        if (messageId && item.pendingCard) item.cards = { [messageId]: { tokenHash: item.pendingCard } };
        delete item.pendingCard;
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
    if (this.entries(chat)) {
      this.dir!.grants.depart(chat, ids);
      this.invalidate(chat);
      return;
    }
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
    const reply = p.privateThrough
      ? description +
        (p.cards
          ? "\n请确认人查看私聊卡片，或在原话题回复私聊中的完整确认指令。"
          : "\n请发起人核对私聊预览，确认后在本话题回复私聊中的完整确认指令。")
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
    } else if (
      rules &&
      preset &&
      (target ? !everyone : everyone) &&
      (readOnly || /授权|开通|开放|开一下/.test(text))
    ) {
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
    const p =
      this.policy(r.chat) ??
      (r.grant &&
      this.permittedChat(r.chat) &&
      !r.grant.grantVersion &&
      this.dir &&
      !this.entries(r.chat) &&
      this.ctx.config().feishu.appId === this.dir.grants.appId &&
      !this.access().feishuGrants?.some((g) => g.chatId === r.chat)
        ? this.dir.policy(this.dir.blank(r.chat))
        : undefined);
    if (r.grant && this.dir?.version(r.grant) !== r.grantHash) throw Error("catalog changed");
    if (!p || this.version(p) !== r.version) throw Error("policy changed");
    if (r.binding && !this.available(p, r.actor).has(r.binding.id)) throw Error("revoked");
    return p;
  }

  private preflight(id: string, p: GroupPolicy) {
    const tools = this.tools(p);
    for (const key of new Set([id, tools[id]!.verifyCapabilityId])) {
      if (!key) continue;
      const tool = tools[key];
      if (!tool?.enabled) throw Error("Tool disabled");
      const endpoint = tool.endpoint;
      if ("command" in endpoint) {
        new CliCapabilityAdapter(key, { command: endpoint.command, groupSha256: endpoint.sha256 }).preflight();
      } else resolveSecretRef(endpoint.authSecretRef);
    }
  }

  private async call(r: Pending, phase: GroupPhase, proposalId?: string) {
    const p = this.current(r);
    const b = r.binding!;
    const tools = this.tools(p);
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
      catalog: !!this.entries(r.chat),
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
    if (phase === "preview") this.preflight(b.id, p);
    const item = this.entries(r.chat) ? this.packages(p).get(id) : undefined;
    if (
      this.entries(r.chat) &&
      (!item || item.digest !== this.dir?.catalog.get(id)?.digest || (b.readOnly && phase !== "inspect"))
    )
      throw Error("unauthorized package phase");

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
      "command" in t.endpoint
        ? new CliCapabilityAdapter(id, {
            command: t.endpoint.command,
            groupSha256: t.endpoint.sha256,
            timeoutMs: t.endpoint.timeoutMs ?? 20000,
          })
        : new HttpCapabilityAdapter(id, {
            groupProtocol: true,
            url: t.endpoint.url,
            timeoutMs: t.endpoint.timeoutMs ?? 20000,
            headers: { authorization: "Bearer " + resolveSecretRef(t.endpoint.authSecretRef) },
          }),
    ]);
    const { output } = await runtime.execute(id, {
      input: { envelope, input: r.input },
      context: { environment: p.environment },
    });
    let data = output;
    if (item && isRecord(output)) {
      const gate = enforceOutputGate(item.manifest, output.publicSummary);
      this.dir!.catalog.audit(phase, r.chat, {
        actor: r.actor,
        confirmedBy: r.confirmedBy,
        id,
        version: item.manifest.version,
        digest: item.digest,
        request: envelope.requestId,
        receipt: output.receiptId,
        blocked: gate.blocked,
        detail: output.auditDetail,
      });
      data = {
        ...output,
        summary: gate.publicSummary,
        ...(gate.blocked && ["inspect", "preview"].includes(phase) ? { status: "blocked" } : {}),
      };
    }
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
    const summary =
      !item && original.privatePreview
        ? phase === "verify"
          ? "本次操作已核验。"
          : phase === "execute"
            ? "请重新核对目标状态。"
            : data.status === "ready"
              ? "已生成专项操作预览。"
              : data.status === "no_op"
                ? "无需重复操作。"
                : "未满足执行条件，请人工复核。"
        : data.summary;
    return { ...data, summary } as Input & { summary: string };
  }

  private async verify(id: string, r: Pending, checking = false) {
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
      const text = "回查通过。" + result.summary;
      this.proposals.update((all) => {
        const item = all[id]!;
        item.state = "verified";
        item.receipt = String(result.receiptId);
        if (!checking) this.queue(id, item, text);
        else delete item.feedback;
        return all;
      });
      this.dir?.catalog.audit("verified", r.chat, {
        id,
        actor: r.actor,
        confirmedBy: r.confirmedBy,
        receipt: result.receiptId,
        state: "verified",
      });
      return text;
    } catch {
      const text = !r.receipt
        ? "结果仍不明确，请人工核实。不会重试写入。"
        : "写入已提交，回查未完成。请核实状态，勿重复提交。可在原话题回复 /group-check " + id;
      if (!checking)
        this.proposals.update((rows) => {
          if (rows[id]?.state === "verify_pending") this.queue(id, rows[id]!, text);
          return rows;
        });
      return text;
    }
  }

  async handleCardAction(event: CardClick) {
    this.reconcilePending();
    const value = event.value;
    if (
      !isRecord(value) ||
      value.kind !== "group_proposal" ||
      typeof value.proposalId !== "string" ||
      !/^[a-f0-9]{24}$/.test(value.proposalId) ||
      typeof value.token !== "string" ||
      (value.decision !== "confirm" && value.decision !== "cancel")
    )
      return;
    const r = this.proposals.read()[value.proposalId],
      card = r?.cards?.[event.messageId];
    if (
      !r ||
      !card ||
      r.state !== "pending" ||
      card.tokenHash !== hash(value.token) ||
      (card.actor ? card.actor !== event.actor : r.chat !== event.chatId)
    )
      return;
    const text = await this.confirm(
      {
        senderKind: "user",
        senderId: event.actor,
        messageId: event.messageId,
        chatId: r.chat,
        chatType: "group",
        content: "",
      },
      r.topic,
      value.proposalId,
      false,
      { decision: value.decision },
    );
    const current = this.proposals.read()[value.proposalId];
    if (!current || current.state === "pending" || text === "已处理。" || text === "确认无效或已处理。") return;
    await this.updating.get(value.proposalId);
    this.updating.delete(value.proposalId);
    if (current.feedback && this.ctx.deliver) {
      await this.deliverPending();
      return;
    }
    return {
      text,
      source: r.source,
      thread: r.thread ?? false,
      ids: Object.keys(r.cards!),
      private: !!r.privateThrough,
      proposalId: value.proposalId,
    };
  }

  private async confirm(
    msg: FeishuMessage,
    topic: string,
    id: string,
    check: boolean,
    click?: { decision: string },
  ) {
    const r = this.proposals.read()[id];
    if (!r || r.chat !== msg.chatId || r.topic !== topic) return "本话题没有对应提案。";
    const actor = msg.senderId;
    if (check) {
      if (actor !== r.actor && actor !== r.confirmedBy && !this.ctx.owner(actor)) return "无权查询。";
      return r.binding && (r.state === "unknown" || r.state === "verify_pending")
        ? this.verify(id, r, true)
        : "当前记录状态 " + r.state + "，不会重复执行。";
    }
    const mode = r.patch || r.grant ? "owner" : r.binding?.confirm;
    const permitted = () => {
      const denied = this.policy(r.chat)?.deny?.users[actor] ?? [];
      if (r.patch || r.grant) return this.ctx.owner(actor) && actor === r.actor;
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
      this.source(r.source, r.actor, r.chat),
      click ? undefined : this.native(msg),
      this.ctx.members(r.chat),
    ]);
    if (typeof confirmation === "string") return confirmation;
    if (typeof original === "string" || original.sourceHash !== r.sourceHash) {
      const error = typeof original === "string" ? original : changed;
      const all = this.proposals.read();
      if (all[id]?.state !== "pending") return "已处理。";
      all[id]!.state = "failed";
      this.proposals.write(all);
      this.dir?.catalog.audit("invalidated", r.chat, { id, actor, state: "failed" });
      if (!click && r.cards) await this.ctx.finishCards?.(Object.keys(r.cards), error);
      return error;
    }
    const members = new Set(people.map((x) => x.id));
    if (
      (!click &&
        (!confirmation ||
          (r.privateThrough
            ? !Object.values(r.cards ?? {}).some(
                (c) => c.actor === actor && c.codeHash === hash(confirmation.text),
              ) && hash(confirmation.text) !== r.confirmationHash
            : confirmation.text !== "/group-confirm " + id) ||
          (r.privateThrough && confirmation.created <= r.privateThrough) ||
          !Number.isFinite(confirmation.created) ||
          confirmation.created <= r.displayed)) ||
      r.targets?.some((id) => !members.has(id)) ||
      (r.targetMember && !members.has(r.targetMember)) ||
      !members.has(actor) ||
      !members.has(r.actor) ||
      !permitted() ||
      r.expires <= Date.now()
    )
      return "来源、成员或确认时间已失效。";
    const policy = this.current(r);
    if (r.binding && this.tools(policy)[r.binding.id]?.privatePreview && !r.privateThrough) return "预览未送达。";
    if (r.binding) {
      try {
        this.preflight(r.binding.id, this.current(r));
      } catch {
        this.proposals.update((items) => {
          items[id]!.state = "failed";
          return items;
        });
        return "执行或回查工具未通过校验，未执行操作。";
      }
    }
    const save = (text?: string) => {
      if (text) this.queue(id, r, text);
      this.proposals.update((items) => ({ ...items, [id]: r }));
    };
    const begin = () => {
      const snapshot = this.proposals.read();
      if (snapshot[id]?.state !== "pending") return "已处理。";
      const conflict =
        r.key && Object.values(snapshot).some((x) => x.key === r.key && !["pending", "failed"].includes(x.state));
      const live = this.entries(r.chat);
      if (conflict || (live && live.grantVersion !== policy.version) || r.expires <= Date.now()) {
        const error = conflict ? "同一业务操作已有记录，请核实结果。" : "本群授权已变化或提案已过期，请重新发起。";
        r.state = "failed";
        if (!click) r.confirmationMessage = msg.messageId;
        save(error);
        return error;
      }
      if (this.dir && !this.dir.grants.claim(r.chat, id, actor, click?.decision ?? "confirm")) return "已处理。";
      if (!click) r.confirmationMessage = msg.messageId;
      r.confirmedBy = actor;
      if (click?.decision === "cancel") {
        r.state = "failed";
        const text = "已取消，未执行。";
        save(text);
        return text;
      }
      if (r.grant) {
        this.dir!.grants.save(r.grant, actor);
        this.invalidate(r.chat);
        r.state = "verified";
        const text = "已更新本群授权。";
        save(text);
        return text;
      }
      r.state = "executing";
      save();
    };
    const immediate = this.dir ? this.dir.grants.transaction(begin) : begin();
    if (immediate === "已处理。") return immediate;
    const audit = () =>
      this.dir?.catalog.audit("state", r.chat, {
        id,
        actor: r.actor,
        confirmedBy: actor,
        state: r.state,
        receipt: r.receipt,
        capability: r.binding?.id,
        version: r.binding?.revision,
      });
    if (!r.confirmedBy) {
      audit();
      return immediate!;
    }
    if (click?.decision === "cancel") this.dir?.catalog.audit("cancel", r.chat, { actor, id });
    else this.dir?.catalog.audit("confirm", r.chat, { actor, id, capability: r.binding?.id });
    if (immediate) {
      if (r.grant && click?.decision !== "cancel")
        this.dir!.catalog.audit("grant", r.chat, { actor, version: r.grant.grantVersion + 1 });
      return immediate;
    }
    if (r.cards && this.ctx.finishCards)
      this.updating.set(
        id,
        this.ctx.finishCards(Object.keys(r.cards), "已确认，执行中").catch(() => {}),
      );
    if (r.patch) {
      try {
        this.ctx.save(r.patch);
      } catch {
        const text = "未能核实配置保存结果，请查看本群权限后再操作。";
        r.state = "unknown";
        save(text);
        audit();
        return text;
      }
      this.invalidate(r.chat);
      r.state = "verified";
      save("已更新本群授权。");
      return "已更新本群授权。";
    }
    try {
      const result = await this.call(r, "execute", id);
      if (result.ok === false && result.idempotencyKey === r.key) {
        r.state = "failed";
        save("操作未提交。" + result.summary);
        audit();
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
      const text = "执行结果不明，勿重复提交。可在原话题只读核实 /group-check " + id;
      save(text);
      audit();
      return text;
    }
    r.state = "verify_pending";
    save();
    audit();
    return this.verify(id, r);
  }

  async answer(m: FeishuMessage, topic: string) {
    const explicit = groupRun.test(m.content.trim());
    if (explicit && (m.chatType !== "group" || m.senderKind !== "user" || !this.ctx.owner(m.senderId)))
      return "/group-run 仅供所有者本人在群中使用。";
    if (
      !explicit &&
      this.dir &&
      this.ctx.owner(m.senderId) &&
      m.senderKind === "user" &&
      catalogQuestion(m.content)
    )
      return this.dir.describe(m.chatType === "p2p");
    const canInitialize =
      !explicit &&
      this.dir &&
      this.permittedChat(m.chatId) &&
      this.ctx.owner(m.senderId) &&
      policyIntent(m.content) &&
      this.dir.grants.appId === this.ctx.config().feishu.appId &&
      !this.entries(m.chatId) &&
      !this.access().feishuGrants?.some((g) => g.chatId === m.chatId);
    const p = this.policy(m.chatId) ?? (canInitialize ? this.dir!.policy(this.dir!.blank(m.chatId)) : undefined);
    if (explicit && !p) return "本群未启用可用的群策略，不会调用个人 Agent。";
    if (!p || m.chatType !== "group" || m.senderKind !== "user" || !m.senderId.startsWith("ou_"))
      return "仅支持当前群内已核实的真人。";
    let text = m.content.trim();
    const members = new Map((await this.ctx.members(m.chatId)).map((x) => [x.id, x.name]));
    if (!members.has(m.senderId)) return "无法核实群成员身份。";
    const command = /^\/group-(confirm|check) ([a-f0-9]{24})(?: [a-f0-9]{32})?$/.exec(text);
    if (command) {
      this.reconcilePending();
      const id = command[2]!;
      const text = await this.confirm(m, topic, id, command[1] === "check");
      const row = this.proposals.read()[id];
      if (
        row?.cards &&
        row.confirmedBy === m.senderId &&
        this.updating.has(id) &&
        !["已处理。", "确认无效或已处理。"].includes(text)
      ) {
        await this.updating.get(id);
        this.updating.delete(id);
        if (!this.ctx.deliver) await this.ctx.finishCards?.(Object.keys(row.cards), text);
      }
      return text;
    }
    const native = await this.native(m);
    if (typeof native === "string") return native;
    if (explicit) {
      if (!groupRun.test(native.text) || !this.ctx.owner(m.senderId)) return "无法核实原始群指令。";
      text = native.text.replace(groupRun, "").trim();
      if (!text || text.startsWith("/")) return "请在 /group-run 后直接描述业务请求。";
    }
    const r: Pending = {
      at: Date.now(),
      actor: m.senderId,
      topic,
      thread: !!m.threadId,
      chat: m.chatId,
      source: m.messageId,
      sourceHash: native.sourceHash,
      version: this.version(p),
      expires: Date.now() + 300000,
      previewHash: "",
      state: "pending",
    };
    if (
      !explicit &&
      this.dir &&
      !p.skills.length &&
      this.ctx.owner(r.actor) &&
      policyIntent(text) &&
      !/查看.*权限|谁能|权限配置|^\/my-access/.test(text)
    ) {
      if (!m.mentions?.some((x) => !x.isBot) && /[@＠]|给|仅限|指定成员/.test(text))
        return "请原生 @ 本群成员，未变更授权。";
      const targets = [...new Set((m.mentions ?? []).filter((x) => !x.isBot).map((x) => x.openId))];
      if (targets.some((id) => !id || !members.has(id))) return "部分对象不是本群真人，整批未授权。";
      const ids = targets as string[];
      let grant: GroupGrantRecord;
      try {
        grant = this.dir.plan(m.chatId, text, ids, this.ctx.config());
      } catch {
        return "未更改权限。请明确已上架的能力、环境及原生 @ 对象。";
      }
      const prior = this.entries(m.chatId) ?? this.dir.blank(m.chatId, grant.environment);
      const snapshot = new Map<string, CatalogItem | undefined>();
      const show = (g: GroupGrantRecord, id: string) =>
        [...this.dir!.effective(g, id, snapshot).values()]
          .map(
            (b) =>
              b.id +
              (b.readOnly
                ? "（查询）"
                : "（含写入，" +
                  {
                    owner: "所有者确认",
                    requester: "发起人确认",
                    designated_approver:
                      "指定审批人 " + (b.approvers ?? []).map((x) => members.get(x) ?? "不在群内").join("、"),
                    none: "不可写",
                  }[b.confirm] +
                  "）"),
          )
          .join("、") || "无";
      const changed = [...members.keys()].filter((id) => show(prior, id) !== show(grant, id));
      const describe = (id: string) => show(prior, id) + " → " + show(grant, id);
      const diff = [
        "群授权预览 · " + grant.environment + " · " + (grant.grantVersion ? "变更" : "首次开通"),
        "写入 " +
          (prior.writeEnabled ? "开" : "关") +
          " → " +
          (grant.writeEnabled ? "开" : "关") +
          "，影响 " +
          changed.length +
          " 位当前成员。",
        "群默认（含未来成员） " + describe(""),
        ...[...new Set([...ids, ...changed.filter((i) => !!prior.userAllows[i])])].map(
          (id) => members.get(id) + "（" + id.slice(-6) + "） " + describe(id),
        ),
      ];
      if (hash(prior) === hash(grant)) return "权限没有变化。";
      return this.stage(m, { ...r, grant, targets: ids, grantHash: this.dir.version(grant) }, diff.join("\n"));
    }
    this.current(r);
    const allowed = this.available(p, r.actor);
    if (explicit && !allowed.size) return "你在本群没有可用的受控能力，不会调用个人 Agent。";
    if (!explicit && (text === "/my-access" || /查看.*权限|谁能|权限配置/.test(text))) {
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
    if (
      !this.entries(r.chat) &&
      (!p.reviewedDigest || p.reviewedDigest !== groupReviewDigest(this.ctx.config(), this.ctx.dataDir, p))
    )
      return "群能力配置尚未审核或已发生变化，请联系所有者重新核对。";
    if (!explicit && policyIntent(text))
      return this.ctx.owner(r.actor) ? this.patch(m, p, r, members) : "只有所有者可以调整群授权。";
    if (text.startsWith("/")) return "本群已启用群策略，请直接描述业务问题。";
    const scope = hash([r.chat, r.topic, r.actor, r.version]);
    if (this.busy.has(scope) || this.busy.size >= 8) return "当前有请求正在处理，请稍后重试。";
    this.busy.add(scope);
    try {
      const defs = this.tools(p);
      const tools = [...allowed].flatMap(([id, b]) =>
        defs[id]!.supportedPhases.filter(
          (phase) => phase === "inspect" || (phase === "preview" && !(b as Binding).readOnly),
        ).map((phase) => ({ id, phase, schema: defs[id]!.inputSchema })),
      );
      const previous = this.history.get(scope);
      const history = previous && Date.now() - previous.at < 1800000 ? previous.turns : [];
      const results: Input[] = [];
      const inspected = new Set<string>();
      const prompts = this.entries(r.chat)
        ? [...this.packages(p)].filter(([id]) => allowed.has(id)).map(([, item]) => item.skill)
        : skills(this.ctx.dataDir, p)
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
        if (
          intent.phase === "preview" &&
          defs[b.id]!.supportedPhases.includes("inspect") &&
          !inspected.has(hash([b.id, intent.input]))
        )
          return "请先核查相同的业务对象。";
        if (required && intent.phase === "preview" && !inspected.has(hash([required, intent.input])))
          return "请先完成相同对象的只读核查。";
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
          if (
            (!this.ctx.privatePreview && !this.ctx.sendPrivateCard) ||
            typeof result.privatePreview !== "string" ||
            !result.privatePreview.trim() ||
            Buffer.byteLength(result.privatePreview) > 10000 ||
            this.proposals.read()[this.id(m)]
          )
            return "未能生成有效的私密预览，未执行。";
          const recipients =
            b.confirm === "owner"
              ? [this.ctx.ownerId?.()]
              : b.confirm === "requester"
                ? [r.actor]
                : (b.approvers ?? []);
          const currentMembers = new Set((await this.ctx.members(r.chat)).map((x) => x.id));
          if (
            !recipients.length ||
            recipients.some(
              (x) => !x || !currentMembers.has(x) || p.deny?.users[x]?.some((v) => v === "*" || v === b.id),
            )
          )
            return "确认人不在授权范围内。";
          for (const who of new Set(recipients)) {
            const code = "/group-confirm " + this.id(m) + " " + randomBytes(16).toString("hex");
            const privateText = [
              p.environment,
              b.id,
              result.privatePreview,
              "请核对以上完整操作。确认后在原群话题发送以下指令，有效期 " +
                Math.floor((request.expires - Date.now()) / 1000) +
                " 秒。不要转发本条消息。",
              code,
            ].join("\n");
            try {
              this.current(r);
              if (this.ctx.sendPrivateCard) {
                const token = randomBytes(24).toString("hex");
                const sent = await this.ctx.sendPrivateCard(who!, privateText, {
                  kind: "group_proposal",
                  proposalId: this.id(m),
                  token,
                });
                (request.cards ??= {})[sent.messageId] = {
                  actor: who,
                  tokenHash: hash(token),
                  codeHash: hash(code),
                };
                request.privateThrough = Math.max(request.privateThrough ?? 0, sent.displayedThrough);
              } else if (recipients.length === 1 && who === r.actor) {
                request.privateThrough = await this.ctx.privatePreview!(r.actor, privateText);
                request.confirmationHash = hash(code);
              }
            } catch {
              return "私聊预览未确认送达，未建立执行提案。";
            }
            if (!request.privateThrough || !Number.isFinite(request.privateThrough))
              return "私聊预览未确认送达，未执行。";
          }
          this.current(r);
        }
        const approver = b.confirm === "requester" ? "发起人" : b.confirm === "owner" ? "所有者" : "指定审批人";
        return this.stage(
          m,
          request,
          request.confirmationHash
            ? result.summary
            : [p.environment, b.id, result.summary, "由" + approver + "确认"].join("\n"),
        );
      }
      return "核查步骤超限，未执行写入。";
    } finally {
      this.busy.delete(scope);
    }
  }
}
