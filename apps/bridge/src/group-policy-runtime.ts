import { invocationInput, matchesRoles, clarifyRoles } from "./group-invocation.js";
import { groupAssignmentBatch, type CaseQuery } from "./work-links.js";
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
  type TemporaryAgentGrant,
  type AppConfig,
} from "@codebridge/core";
import type { DecisionView, FeishuBridge, FeishuMessage } from "@codebridge/channel-feishu";
import {
  CapabilityRuntime,
  groupSourceDigest,
  HttpCapabilityAdapter,
  CliCapabilityAdapter,
  GroupMcpCapabilityAdapter,
  type GroupPhase,
  type PolicyEngine,
} from "@codebridge/policy";

import { accessDelivery, matchesPin } from "./group-policy-eval.js";
import { directReview } from "./group-direct-review.js";
import { GroupDirectory, grantEntry, catalogCapability, type GroupGrantRecord } from "./group-grants.js";
import { agentProfiles, planAgent } from "./group-agent.js";
import { caseOptions, classifyOwner, hasAnchor, parseIntent, type GroupLine, type Intent } from "./case-router.js";
import { scaffoldCase, testPackage } from "./case-draft.js";
import { caseCredential, casePreview } from "./owner-plan.js";
import type { CatalogItem } from "./catalog.js";
import type { FollowupRecord } from "./task-attention-followups.js";
type Binding = (ReturnType<typeof groupBindings> extends Map<string, infer B> ? B : never) & {
  readOnly?: boolean;
};
export type ProposalButton = { canContinue?: boolean; proposalId: string; token: string; kind: "group_proposal"; view?: DecisionView };
export type CardClick = { actor: string; messageId: string; chatId: string; value: unknown; option?: unknown; formValue?: unknown };
type Input = Record<string, unknown>;
type ProcessingProof = {
  direct?: true;
  ownerException?: true;
  question: string;
  questionHash: string;
  reply: string;
  objectHash: string;
  target: string;
  expectedCount: number;
  countConflict?: boolean;
};
type InspectionOffer = {
  scope: string;
  expires: number;
  operation: string;
  input: Input;
  proof: Omit<ProcessingProof, "reply">;
};
const requestProcessing = /^申请处理[。！!]?$/u;
type Outcome = {
  cardText?: string;
  text: string;
  source: string;
  thread: boolean;
  ids: string[];
  private: boolean;
  privateOnly?: boolean;
  proposalId: string;
  requester?: string;
};
type ChoiceAction = "takeover" | "investigate" | "propose_fix" | "scaffold_draft";
type ChoiceButton = { label: string; value: { kind: "case_choice"; token: string } };
type AccessReview = {
  owner: string;
  dm: boolean;
  sentAt?: number;
  pendingNotified?: boolean;
  declineNotified?: boolean;
  tokens: Record<string, "approve" | "reject">;
  card?: { chatId: string; messageId: string };
  decision?: "once" | "permanent" | "reject" | number;
  decidedAt?: number;
};
export type Pending = {
  scopeHash?: string;
  accessReview?: AccessReview;
  notifyOwner?: { text: string; next: number };
  reviewOwner?: string;
  declinedAt?: number;
  processing?: ProcessingProof;
  temporary?: {
    user: string;
    grant: TemporaryAgentGrant;
    request?: Pick<FeishuMessage,"content"|"rootId"|"threadId"|"replyToMessageId"|"resources"|"mentions"|"rawContentType">;
    allow: string;
    deny: string;
    card?: { messageId: string; chatId: string };
  };
  selector?: {
    intent: ChoiceAction;
    messageId: string;
    privateChat: string;
    options: Record<string, string>;
    more: string[];
  };
  escalation?: {
    facts: string[];
    handoff?: "owner_agent";
    summary?: string;
    notice?: { chatId: string; messageId: string; label: string; group?: string; requester?: string };
    preview?: {
      messageId: string;
      expires: number;
      text: string;
      options: Record<string, "send" | "close" | "cancel">;
    };
    links?: string[];
    prior?: { source: string; hash: string };
    pins?: Record<string, string>;
    history?: string[];
    active?: string;
    owner?: string;
    takeover?: { source: string; hash: string };
  };
  caseId?: string;
  experience?: { signature: string; capability: string; version: string; verifiedAt: number };
  plan?: {
    id: string;
    expectedCount: number;
    message: string;
    privateChat: string;
    requestHash: string;
    target: string;
  };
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
  cards?: Record<string, { tokenHash: string; actor?: string; codeHash?: string; dm?: string }>;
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
export type Context = {
  config: () => AppConfig;
  dataDir: string;
  policy: PolicyEngine;
  owner: (id: string) => boolean;
  members: (chat: string) => Promise<{ id: string; name: string }[]>;
  directory?: GroupDirectory;
  ownerId?: () => string | undefined;
  resumeTrusted?: (message:FeishuMessage, grant:TemporaryAgentGrant) => Promise<void>;
  chatName?: (chat: string) => Promise<string | undefined>;
  sendPrivateCard?: (
    actor: string,
    text: string,
    button: ProposalButton,
  ) => Promise<{ messageId: string; displayedThrough: number; chatId?: string }>;
  deliver?: (result: Outcome) => Promise<void>;
  finishCards?: (ids: string[], status: string) => Promise<void>;
  chooseCase?: (
    actor: string,
    heading: string,
    choices: ChoiceButton[],
    view?: DecisionView,
  ) => Promise<{ messageId: string; chatId: string }>;
  notifyCase?: (actor: string, text: string, key: string) => Promise<{ messageId: string; chatId?: string }>;
  handoffToOwnerAgent?: FeishuBridge["startOwnerCaseHandoff"];
  privatePreview?: (actor: string, text: string) => Promise<number>;
  read: (id: string) => Promise<FeishuMessage | undefined>;
  save: (p: GroupPolicy) => void;
  infer: (prompt: string, investigation?: boolean, model?: string) => Promise<string>;
};
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const caseGate = {
  outputGate: {
    maxPublicSummaryChars: 500,
    forbiddenPublicPatterns: [
      { pattern: "[<>@＠\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]|https?://|\\[[^\\]]*\\]\\(", flags: "i" },
      { pattern: "\\b(sql|alter|drop|truncate|replace|grant|bearer|authorization|token|cookie|secret|password|api[_-]?key|trace[_-]?id)\\b|密钥|验证码|口令|密码|私钥", flags: "i" },
      { pattern: "(?:ou|oc|om)_[a-z0-9_]+|\\d{8,}|[a-z0-9_-]{24,}|/(?:Users|home|var|etc|private)/|\\b\\d{1,3}(?:\\.\\d{1,3}){3}\\b", flags: "i" },
    ],
  },
};
function caseSummary(text: string) {
  const clean = text.replace(/@_user_\d+|^\/escalate/gu, "").replace(/\s+/gu, " ").trim();
  return enforceOutputGate(caseGate, clean).blocked ? "请查看原群提问" : clean.slice(0, 100);
}
const isRecord = (v: unknown): v is Input => !!v && typeof v === "object" && !Array.isArray(v);
const ajv = new Ajv({ strict: true, ownProperties: true, addUsedSchema: false });

const unavailable = "无法核实原消息或发送者，请稍后重新发送。";
const changed = "原消息已删除，或正文、@ 对象已变更，本次请求已失效。请重新发送。";

export function nativeBody(content: unknown, rawMentions: unknown) {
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

const caseCommand =
  /^(?:\/(?:escalate|takeover|case)(?=\s|$)|(?:这笔我来查|这单我来查|深入排查一下|允许按方案处理)[。！! ]*$)/iu;
const groupRun = /^\/group-run(?=\s|$)/iu;
const temporaryIntent = /(?:临时|限时).{0,50}(?:开|授权|权限|能力|使用|个人\s*Agent|收回|撤销)|(?:收回|撤销|取消|关闭|授权|开通).{0,50}(?:临时|限时)/iu;

// Parse only explicit requests. An invalid duration must never silently become ten hours.
function temporaryRequest(text: string, now: number) {
  const s = text.replace(/^\/group-policy\s+/u, "").normalize("NFKC").replace(/@_user_\d+\b|\s/gu, "").replace(/[。!]+$/u, "")
    .replace(/^(?:请)?(?:帮我)?/, "").replace(/(?:在|仅限)(?:这个群|本群)/, "").replace("个人能力", "能力");
  if (/^(?:(?:收回|撤销|取消|关闭)(?:给|对)?的?(?:临时|限时)(?:使用)?(?:个人agent)?(?:权限|授权|能力)?|(?:临时|限时)(?:权限|授权)(?:收回|撤销))$/i.test(s))
    return "revoke";
  const match = /^(?:给|为)?(?:临时|限时)(?:开通|开放|开启|开|授权|使用|允许使用)?(?:个人agent)?(?:使用)?(?:能力|权限|授权)?(?:(\d+(?:\.\d+)?)(小时|分钟|h|min)|(?:到|至)(今天|明天)?(\d{1,2})(?::(\d{2})|点))?(?:的)?(?:个人agent)?(?:能力|权限|使用权限)?$/i.exec(s);
  if (!match || !/(开|授权|能力|权限|使用)/.test(s)) return;
  let expiresAt = now + 10 * 3600000;
  if (match[1]) expiresAt = now + Number(match[1]) * (/^(分钟|min)$/i.test(match[2]!) ? 60000 : 3600000);
  if (match[4]) {
    const until = new Date(now);
    if (Number(match[4]) > 23 || Number(match[5] ?? 0) > 59) return;
    if (match[3] === "明天") until.setDate(until.getDate() + 1);
    until.setHours(Number(match[4]), Number(match[5] ?? 0), 0, 0);
    expiresAt = until.getTime();
  }
  if (Number.isSafeInteger(expiresAt) && expiresAt > now && Number.isFinite(new Date(expiresAt).getTime())) return expiresAt;
}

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
  // Offers are not proposals or approvals. A restart requires a fresh inspection.
  private readonly offered = new WeakMap<FeishuMessage, InspectionOffer & { summaryHash: string }>();
  private readonly inspections = new Map<string, InspectionOffer>();
  readonly proposals: Pick<JsonMapStore<Pending>, "read" | "write" | "update">;
  private readonly history = new Map<string, { at: number; turns: string[] }>();
  private readonly inspecting = new Map<string, Pick<Pending,"source"|"chat"|"topic">>();
  private readonly busy = new Set<string>();
  private readonly delivering = new Set<string>();
  constructor(private ctx: Context) {
    const legacy = new JsonMapStore<Pending>(path.join(ctx.dataDir, "group-proposals.json"));
    this.proposals = this.dir?.grants.proposals(() => legacy.read()) ?? legacy;
    this.proposals.update((rows) => {
      for (const [id, r] of Object.entries(rows)) {
        if (r.temporary?.request && r.state==="pending" && !r.temporary.card) {
          r.state="failed";
          delete r.temporary.request;
        } else if (r.processing?.direct && r.state==="pending" && !r.previewHash && !r.cards) {
          r.state="failed";
          this.queue(id,r,"审批卡未确认送达，本次未执行。");
        } else if (r.accessReview && (r.state === "executing" || (r.state==="pending" && !r.accessReview.card))) {
          r.state="failed";
          this.queue(id,r,"查询申请中断，请重新核对。没有执行写入。");
        } else if (r.state === "pending" && this.dir?.grants.hasDecision(r.chat, id)) {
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

  private queue(id: string, r: Pending, text: string, cardText?: string) {
    if (!this.ctx.deliver) return;
    if (r.binding && !r.accessReview && !r.caseId && (r.state==="unknown" || r.state==="verify_pending") && this.ctx.notifyCase)
      r.notifyOwner = {text:"业务执行结果待核实",next:0};
    r.feedback = {
      proposalId: id,
      text,
      source: r.source,
      thread: !!r.thread,
      ids: r.accessReview?.card ? [r.accessReview.card.messageId] : Object.keys(r.cards ?? {}),
      ...(r.accessReview?.card ? {cardText:cardText ?? "申请已失效。"} : {}),
      private: !!r.accessReview || !!r.privateThrough || !!r.confirmationMessage,
      attempts: 0,
      next: 0,
    };
  }

  // Only replay public delivery data. Never reconstruct or execute a tool request here.
  async deliverPending() {
    const deliver = this.ctx.deliver;
    if (!deliver || !this.dir || this.ctx.config().feishu.appId !== this.dir.grants.appId) return;
    for (const [id, r] of Object.entries(this.proposals.read())) {
      if (r.notifyOwner && r.notifyOwner.next<=Date.now() && !this.delivering.has(id) && r.state!=="verified") {
        this.delivering.add(id);
        try {
          const ok = await this.direct.alertOwner(id,r,r.notifyOwner.text).catch(()=>false);
          this.proposals.update(rows=>{
            const current=rows[id];
            if (current?.notifyOwner) {
              if (ok || current.state==="verified") delete current.notifyOwner;
              else current.notifyOwner.next=Date.now()+300000;
            }
            return rows;
          });
        } finally { this.delivering.delete(id); }
      }
      const entry = r.feedback;
      if (!entry || entry.next > Date.now() || this.delivering.has(id) || this.updating.has(id)) continue;
      this.delivering.add(id);
      try {
        const live = this.proposals.read()[id]?.feedback;
        if (!live || live.next > Date.now() || live.text !== entry.text) continue;
        if (entry.requester && (r.state !== "pending" || r.expires <= Date.now())) {
          this.proposals.update((rows) => {
            const current = rows[id]!;
            if (current.state === "pending") current.state = "failed";
            delete current.feedback;
            return rows;
          });
          this.dir.catalog.audit("case_delivery_expired", r.chat, { id });
          await this.finishCaseCards(r.chat, entry.ids, "工单已失效，发送结果未确认，请核对原话题。");
          continue;
        }
        let sent = false;
        try {
          if (!this.permittedChat(r.chat) || this.ctx.config().feishu.appId !== this.dir.grants.appId)
            throw Error("Delivery not permitted");
          if (entry.requester) {
            const owner = r.escalation?.owner;
            if (!owner || r.actor !== entry.requester || r.state !== "pending" ||
                !(await this.checkCase(r, owner)) || this.proposals.read()[id]?.state !== "pending")
              throw Error("Case no longer valid");
          }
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
            if (entry.requester) row.state = "verified";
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
        if (entry.requester && sent)
          await this.finishCaseCards(r.chat, entry.ids, "已反馈至原群并结案。");
      } finally {
        this.delivering.delete(id);
      }
    }
  }

  private readonly priorQuestion = new WeakMap<FeishuMessage, string>();
  async respond(msg: FeishuMessage, topic: string, prior?: string) {
    if (prior && prior !== msg.messageId && msg.chatType === "group") this.priorQuestion.set(msg, prior);
    const reply = await this.answer(msg, topic);
    if (reply === "") return null;
    const id = /^\/group-confirm ([a-f0-9]{24})\b/.exec(msg.content.trim())?.[1];
    if (id && this.ctx.deliver && this.proposals.read()[id]?.confirmationMessage === msg.messageId) {
      await this.deliverPending();
      return null;
    }
    return reply;
  }

  private readonly updating = new Map<string, Promise<void>>();
  reconcileTemporary() {
    const grants=this.dir?.grants;
    if (!grants) return;
    const app=this.ctx.config().feishu.appId;
    for (const chat of grants.temporaryChats()) {
      for (const row of grants.activeTemporary(chat)) {
        if (app!==grants.appId || !this.permittedChat(chat) || !this.ctx.owner(row.grantedBy) ||
            this.ctx.owner(row.id) || (!grants.trustedDecision(chat,row.grantId) && !this.policy(chat))) {
          grants.revokePosition(chat,row.id,row.scope,row.topicId,row.grantId);
        }
      }
    }
    this.reconcilePending();
  }

  reconcilePending() {
    if (!this.dir) return;
    const rows = this.proposals.read();
    let changed = false;
    for (const [id, r] of Object.entries(rows)) {
      if (r.selector) {
        if (r.state === "pending" && r.expires <= Date.now()) {
          changed = true;
          r.state = "failed";
          void this.ctx.finishCards?.([r.selector.messageId], "本次选择已过期，请重新发送要求。").catch(() => {});
        }
        continue;
      }
      if (r.scopeHash && r.accessReview?.card && r.state==="failed" && !r.feedback && !r.feedbackDelivered) {
        this.queue(id,r,"查询申请已失效，未执行。");
        changed=true;
      }
      if (r.state !== "pending" || (!r.grant && !r.temporary && !this.entries(r.chat))) continue;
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
      if (r.accessReview?.card) {
        r.privateThrough=Date.now();
        this.queue(id,r,"查询申请已过期或授权已变更，未执行。");
      } else if (r.processing?.direct && r.privateThrough) this.queue(id,r,"审批已失效，未执行。");
      this.dir.catalog.audit("invalidated", r.chat, { actor: r.actor, id, state: r.state });
      if (r.cards) void this.ctx.finishCards?.(Object.keys(r.cards), "该提案已失效。").catch(() => {});
      if (r.temporary) delete r.temporary.request;
      if (r.temporary?.card) void this.finishCaseCards(r.chat, [r.temporary.card.messageId], "临时授权确认已失效。");
    }
    if (changed) this.proposals.write(rows);
  }
  private get dir() {
    return this.ctx.directory;
  }
  private readonly routed = new WeakMap<FeishuMessage, Intent>();
  private readonly linked = new WeakMap<FeishuMessage, string>();
  private readonly candidates = new WeakMap<FeishuMessage, string[]>();
  private readonly conversations = new Map<string, { at: number; lines: GroupLine[] }>();
  async routeOwner(m: FeishuMessage, topic: string, priorSource?: string, priorReply?: string) {
    if (!this.dir || m.senderKind !== "user" || !this.ctx.owner(m.senderId) || m.content.trim().startsWith("/"))
      return false;
    const dm = m.chatType === "p2p";
    if (!dm && !this.entries(m.chatId)) return false;
    const rows = this.proposals.read();
    const anchor = m.replyToMessageId || m.rootId;
    // A different active specialist case must not capture a reply to the personal Agent's notice.
    if (dm && Object.values(rows).some(({ escalation: e, state, expires }) =>
      e?.owner === m.senderId && e.handoff === "owner_agent" &&
      (anchor ? e.links?.includes(anchor) : e.notice?.chatId === m.chatId && state === "pending" && expires > Date.now())
    )) return false;
    const quoted = hasAnchor(rows, m);
    const ids = caseOptions(rows, m, topic);
    const active = ids.length;
    const completed = dm ? caseOptions(rows, m, topic, true).length : 0;
    if (
      dm &&
      !active &&
      !quoted &&
      !completed &&
      !Object.values(rows).some((r) =>
        r.escalation?.owner === m.senderId && r.escalation.handoff !== "owner_agent" && r.state === "pending"
      )
    )
      return false;
    const candidates = ids.map((id, i) => ({
      ref: "c" + (i + 1),
      summary: rows[id]!.topic === topic ? rows[id]!.escalation?.summary : undefined,
    }));
    const recent = !dm && this.conversations.get(hash([m.chatId, topic]));
    const { intent, ref, invalid } = await classifyOwner(this.ctx.infer, m, candidates, completed, quoted,
      recent && Date.now() - recent.at < 1800000 ? recent.lines : []);
    // A direct owner question about an ordinary group reply belongs to the current conversation.
    // Never use a quoted member as the actor, a guessed ticket, or a failed classification as permission.
    if (!dm && !active && !quoted && !invalid && priorSource && m.replyToMessageId &&
        (priorSource === m.replyToMessageId || priorReply === m.replyToMessageId) && m.mentionedBot &&
        (intent === "investigate" || intent === "clarify" || intent === "chat") && this.ctx.owner(m.senderId)) {
      if (!this.caseAssignment(m.chatId, [priorSource, topic])) return false;
      this.routed.set(m, "clarify");
      return true;
    }
    if (!dm && intent === "takeover") {
      const preferred = ids[candidates.findIndex((x) => x.ref === ref)];
      this.candidates.set(m, preferred ? [preferred, ...ids.filter((id) => id !== preferred)] : ids);
    }
    if (!dm && active === 1 && quoted && (intent === "clarify" || intent === "chat"))
      this.linked.set(m, ids[0]!);
    if (intent === "chat" && !quoted && (dm || !active)) return false;
    this.routed.set(m, intent);
    return true;
  }

  private link(id: string, messageId: string) {
    this.proposals.update((rows) => {
      const info = rows[id]?.escalation;
      if (info) info.links = [...new Set([...(info.links ?? []), messageId])].slice(-64);
      return rows;
    });
  }

  private async notifyCase(id: string, owner: string, text: string, purpose: string) {
    if (this.ctx.notifyCase) {
      const sent = await this.ctx.notifyCase(owner, text, hash([id, purpose, text]));
      this.link(id, sent.messageId);
      return sent;
    } else if (this.ctx.privatePreview) await this.ctx.privatePreview(owner, text);
    else throw Error("Private notification unavailable");
  }

  groupCommand(m: FeishuMessage) {
    if (m.chatType === "group" && requestProcessing.test(m.content.trim()) && this.entries(m.chatId)) return true;
    if (temporaryIntent.test(m.content)) return true;
    if (caseCommand.test(m.content.trim())) return m.chatType === "group" || m.content.trim().startsWith("/");
    return (
      groupRun.test(m.content.trim()) ||
      ((policyIntent(m.content) || catalogQuestion(m.content)) && this.handles(m))
    );
  }
  handles(m: FeishuMessage) {
    if (temporaryIntent.test(m.content)) return true;
    if (this.routed.has(m)) return true;
    if (caseCommand.test(m.content.trim())) return true;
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
  revokeReadLease(chat:string, user:unknown, capability:unknown, grantedAt:unknown) {
    const dir=this.dir;
    if (!dir || !this.entries(chat) || !this.permittedChat(chat) ||
        dir.grants.appId!==this.ctx.config().feishu.appId || typeof user!=="string" || !/^ou_\w+$/.test(user) ||
        typeof capability!=="string" || typeof grantedAt!=="number" || !Number.isSafeInteger(grantedAt))
      throw Error("请刷新后核对限时授权");
    dir.grants.revokeReadLease(chat,user,capability,"local",grantedAt);
    dir.catalog.audit("revoke_read",chat,{actor:"local",appId:dir.grants.appId,id:capability,targets:[user]});
    this.reconcilePending();
  }

  revokeTemporaryAccess(chat:string,user:unknown,scope:unknown,topicId:unknown,grantId:unknown){
    if(!this.dir || this.dir.grants.appId!==this.ctx.config().feishu.appId || typeof user!=="string" ||
      typeof topicId!=="string" || typeof grantId!=="string" || (scope!=="chat" && scope!=="topic") ||
      !this.dir.grants.revokePosition(chat,user,scope,topicId,grantId))
      throw Error("临时授权已变化，请刷新");
    this.dir.catalog.audit("temporary_cancelled",chat,{actor:"local",user,scope,topicId,grantId,appId:this.dir.grants.appId});
  }
  manageCapability(id:string, action:"test"|"disable",epoch:unknown){
    const item=this.dir?.catalog.get(id);
    if(!this.dir||!item||item.epoch!==epoch||this.dir.grants.appId!==this.ctx.config().feishu.appId)
      throw Error("版本已变化或能力不可用，请刷新核对");
    if(action==="test"){
      try{return testPackage(item.dir);}
      catch{throw Error("离线校验未通过，请在主机核对能力声明和测试用例");}
    }
    this.dir.catalog.disable(id);
    this.reconcilePending();
    return {disabled:true};
  }

  management() {
    return this.dir?.catalog
      .list()
      .map(r => {
        const m = r.item?.manifest;
        return { id:r.id, epoch:r.epoch,name:r.name, status:r.status, version:r.version, risk:r.risk, visibility:r.visibility,
          ...(m ? { summary:m.summary, environments:m.environments, confirmation:m.defaultConfirmation,
            confirmations:m.allowedConfirmations, privatePreview:m.requirePrivatePreview,
            phases:m.supportedPhases, aliases:m.aliases, adapter:m.adapter.kind,
            expectedCount:m.processingRequest?.expectedCount, messageRequest:m.processingRequest?.start==="message",
            groupConfirmation:m.processingRequest?.requesterDelivery==="group", requestAccess:m.requestAccess,
            parameters:Object.keys((m.inputSchema as { properties?:object }).properties ?? {}) } : {}) };
      });
  }
  private entries(chat: string) {
    return this.dir?.grants.read(chat);
  }
  private packages(p: GroupPolicy) {
    const result = new Map<string, CatalogItem>();
    const g = this.entries(p.chatId);
    if (g) {
      const pins = [...g.defaultCapabilities, ...Object.values(g.userAllows).flat(),
        ...g.requestableReads ?? [], ...g.ownerWriteRequests ?? []];
      for (const b of pins) {
        if (result.has(b.capabilityId)) continue;
        const item=this.dir!.find(g,b);
        if (item) result.set(b.capabilityId,item);
      }
      for (const lease of Object.values(g.readLeases ?? {}).flat()) {
        if (result.has(lease.capabilityId) || lease.expiresAt<=Date.now()) continue;
        const item=this.dir!.catalog.get(lease.capabilityId);
        if (item && matchesPin(g,item,lease)) result.set(lease.capabilityId,item);
      }
    }
    return result;
  }
  private tools(p: GroupPolicy) {
    if (!this.entries(p.chatId)) return this.access().groupCapabilities ?? {};
    return Object.fromEntries([...this.packages(p)].map(([k, v]) => [k, v.tool]));
  }
  caseAssignment(chat: string, messageIds: string[]) {
    return this.caseAssignments([{ chat, messageIds }])[0];
  }

  caseAssignments(queries: readonly CaseQuery[]) {
    return groupAssignmentBatch(queries,
      chat => !!this.dir && this.dir.grants.appId === this.ctx.config().feishu.appId &&
        this.permittedChat(chat) && !!this.entries(chat),
      () => this.proposals.read(), this.inspecting.values(), id => this.ctx.owner(id));
  }
  followups(): FollowupRecord[] {
    if (!this.dir || this.dir.grants.appId !== this.ctx.config().feishu.appId) return [];
    const rows = this.proposals.read(), now = Date.now();
    const result: FollowupRecord[] = [];
    for (const [id, row] of Object.entries(rows)) {
      const info = row.escalation;
      if ((!info && !row.binding) || !this.permittedChat(row.chat) || !this.entries(row.chat)) continue;
      const parent = row.caseId ? rows[row.caseId] : undefined;
      if (row.caseId && (!parent || parent.chat !== row.chat || !parent.escalation)) continue;
      const expired = row.state === "pending" && row.expires <= now;
      const previewExpired = info?.preview && info.preview.expires <= now;
      const expires = info?.preview && !previewExpired ? Math.min(row.expires,info.preview.expires) : row.expires;
      const closed = !!info && row.state === "verified";
      const nativeSource = info?.prior?.source ?? parent?.escalation?.prior?.source ?? parent?.source ??
        row.processing?.question ?? row.source;
      const notice = info?.notice;
      const manualClosure = closed && !row.experience;
      result.push({
        id, source: { chat: row.chat, message: nativeSource },
        facts: {
          owner: info?.owner ?? row.reviewOwner ?? (row.binding?.confirm === "requester" ? row.actor : undefined),
          ownership: manualClosure ? "manual" : info && !info.owner ? "unassigned" : "held",
          execution: expired || row.state === "failed" ? "failed" : row.state === "pending" ? "waiting" :
            row.state === "executing" || row.state === "verify_pending" ? "running" : "ended",
          factState: row.processing?.countConflict || row.state === "unknown" ? "unknown" :
            row.state === "verify_pending" ? "verifying" : row.state === "pending" && !expired && !info ? "approval" :
              row.state === "verified" && row.receipt && !row.accessReview && !info ? "verified" : "unverified",
          stale: expired || previewExpired,
        },
        handoff: info?.owner && notice && this.ctx.owner(info.owner)
          ? { chat:notice.chatId, message:notice.messageId, actor:info.owner } : undefined,
        event: {
          kind: info ? "case" : "operation",
          title: row.accessReview ? "只读权限申请" : info?.summary || (info ? "技术排查" : "受控操作"),
          owner: row.accessReview ? "负责人" : info ? (info.owner ? "已接管的负责人" : "等待负责人") :
            row.binding?.confirm==="requester" ? "发起人" : row.binding?.confirm==="owner" ? "负责人" : "指定审批人",
          at: row.experience?.verifiedAt ?? row.at,
          deadline: row.state === "pending" ? expires : undefined,
          execution: row.accessReview ? (row.accessReview.decision==="reject" ? "已拒绝" :
            ({pending:"等待授权",executing:"正在查询",verified:"已查询",failed:"已停止",unknown:"待核实",verify_pending:"待核实"})[row.state]) :
            info ? info.owner ? "已接管" : "已登记" :
            ({pending:"待确认",executing:"执行中",failed:"已停止",unknown:"执行结果不明",verify_pending:"已提交",verified:"已执行"})[row.state],
          approval: info ? row.state==="pending" && info.preview ?
            (expired ? "工单已过期" : previewExpired ? "回群预览已过期，请重新生成" : "等待确认回群") : undefined :
            row.confirmedBy ? "已有审批决定" : expired ? "已过期" : row.state === "pending" ? "等待审批" : undefined,
          verification: row.accessReview ? "仅查询，未执行写入" : row.processing?.countConflict ? "影响数量异常，须人工核对" :
            row.receipt && row.state === "verified" ? "回执与状态均已核验" :
            row.receipt ? "已有回执，尚待回查" : info?.facts.length ? "已有只读核查记录" : "未核实业务结果",
          delivery: row.feedbackDelivered ? "反馈已受理" : row.feedback ? "反馈待核实" :
            manualClosure ? "仅结案，未发群消息" : "无反馈回执",
          outcome: manualClosure ? "本人已结案" : closed ? "专项步骤已核验，请复核原问题" :
            expired || row.state==="failed" ? "已失效或已取消" : info ? "尚未结案" : "仅记录本次操作",
          manualClosure,
          actionNeeded: !closed && (expired || row.state==="pending" || row.state==="unknown" ||
            row.state==="verify_pending" || !!row.feedback),
        },
      });
    }
    return result;
  }

  summary(): ManagedChannel["groupAccess"] {
    const db = this.dir?.grants.list() ?? [];
    const policies = [
      ...(this.access().groupPolicies ?? []).filter((p) => !db.some((g) => g.chatId === p.chatId)),
      ...db.map((g) => this.dir!.policy(g)),
    ];
    if (this.dir) for (const chat of this.dir.grants.temporaryChats()) {
      if (!policies.some(p=>p.chatId===chat)) policies.push(this.dir.policy(this.dir.blank(chat)));
    }
    if (!policies.length) return [];
    const events = Object.values(this.proposals.read());
    const catalogSnapshot=new Map<string,CatalogItem|undefined>();
    return policies.map((p) => {
      const grant = this.entries(p.chatId);
      const unavailable = !this.policy(p.chatId);
      const bindings = grant && Object.fromEntries(Object.entries({ "": grant.defaultCapabilities, ...grant.userAllows })
        .map(([actor, entries]) => [actor, entries.map(entry => {
          const id = entry.capabilityId;
          const current = this.dir!.find(grant, entry, catalogSnapshot);
          const reason = unavailable ? "群或应用不在当前授权范围" :
            !current ? "操作、版本或审核范围已变化，请重新核对" :
            !entry.readOnly && !grant.writeEnabled ? "本群已暂停写入" : undefined;
          return { id, version: entry.approvedVersion, epoch: entry.approvedEpoch, reason };
        })]));
      const effective = (id: string) => {
        if (unavailable) return [];
        try {
          return [...(grant ? this.dir!.effective(grant,id,catalogSnapshot) : this.available(p,id)).keys()];
        } catch {
          return [];
        }
      };
      const changes = this.dir?.catalog.history(p.chatId,50).flatMap(row=>{
        if(!["web_grant","restrict","revoke_read","temporary_granted","temporary_cancelled"].includes(row.action)) return [];
        const detail=row.detail as {actor?:string;action?:string;appId?:string;capability?:string};
        if(detail.appId && detail.appId!==this.ctx.config().feishu.appId) return [];
        return [{actor:detail.actor??"local",at:Number((row as {at?:unknown}).at),action:row.action==="web_grant"?"web_"+detail.action:row.action,state:"verified"}];
      })??[];
      const users = new Set([...Object.keys(p.allow.users ?? {}), ...Object.keys(p.deny?.users ?? {})]);
      return {
        chat: p.chatId,
        grantVersion: grant?.grantVersion,
        agents: grant && agentProfiles(grant),
        accessRequestDelivery: grant?.accessRequestDelivery,
        requestableReads: grant?.requestableReads?.map(x=>x.capabilityId),
        ownerWriteRequests: grant?.ownerWriteRequests?.map(x=>x.capabilityId),
        readLeases: grant && !unavailable ? Object.fromEntries(Object.entries(grant.readLeases??{}).map(([actor,list])=>{
          const effective=this.dir!.effective(grant,actor,catalogSnapshot);
          return [actor,list.filter(l=>l.expiresAt>Date.now() && effective.has(l.capabilityId) &&
            !grant.userAllows[actor]?.some(b=>b.capabilityId===l.capabilityId)).map(
              ({capabilityId,approvedVersion,approvedEpoch,grantedBy,grantedAt,expiresAt})=>
                ({capabilityId,approvedVersion,approvedEpoch,grantedBy,grantedAt,expiresAt}))];
        })) : undefined,
        temporary: this.dir?.grants.activeTemporary(p.chatId),
        bindings,
        effectiveRules: grant && !unavailable ? Object.fromEntries(["",...users].map(id=>[id,
          Object.fromEntries([...this.dir!.effective(grant,id,catalogSnapshot)].map(([key,b])=>[key,{readOnly:b.readOnly,confirm:b.confirm}]))])) : undefined,
        denied: p.deny?.users,
        direct: grant && Object.fromEntries(Object.entries(grant.userAllows).map(([id,rows])=>[id,rows.map(r=>r.capabilityId)])),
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
            action: x.escalation ? "escalation" : (x.binding?.id ?? "policy"),
            confirmedBy: x.confirmedBy,
            state: x.state === "pending" && x.expires <= Date.now() ? "expired" : x.state,
          } as {actor:string;at:number;action:string;state:string;confirmedBy?:string})).concat(changes).sort((a,b)=>b.at-a.at).slice(0,20),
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
    return { sourceHash: hash([messageId, senderId, chatId, body]), created: Number(raw.create_time), body,
      parent: typeof raw.parent_id === "string" ? raw.parent_id : undefined };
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
    const permission = row.grant ?? row.patch;
    const view: DecisionView = permission
      ? { kind: "permission", deadline: row.expires, hint: "仅所有者可确认",
          fields: [["环境", permission.environment], ["变更后写入", permission.writeEnabled ? "开启" : "关闭"]] }
      : row.processing?.direct
        ? { kind:"approval",businessDecision:"requester",deadline:row.expires,summary:this.dir?.catalog.get(row.binding!.id)?.manifest.displayName,
          fields:[["操作环境",this.entries(row.chat)?.environment??""],["预计影响",row.processing.expectedCount+" 条"]],
          hint:"仅本次请求的发起人可确认" }
        : { kind: "approval", deadline: row.expires };
    return { kind: "group_proposal", proposalId: id, token, view };
  }

  record(m: FeishuMessage, displayed: number | undefined, reply: string, messageId?: string) {
    const offer = this.offered.get(m);
    this.offered.delete(m);
    if (offer && messageId && displayed && offer.summaryHash === hash(reply) && offer.expires > Date.now()) {
      for (const [id, prior] of this.inspections)
        if (prior.expires <= Date.now() || prior.scope === offer.scope) this.inspections.delete(id);
      if (this.inspections.size >= 200) this.inspections.delete(this.inspections.keys().next().value!);
      this.inspections.set(messageId, offer);
    }
    if (m.chatType === "group" && m.senderKind === "user" && this.entries(m.chatId) &&
        !m.content.trim().startsWith("/") && !policyIntent(m.content)) {
      const key = hash([m.chatId, this.topics.get(m) ?? m.threadId ?? m.rootId ?? m.messageId]);
      const previous = this.conversations.get(key);
      const lines = previous && Date.now() - previous.at < 1800000 ? previous.lines : [];
      lines.push({ role: this.ctx.owner(m.senderId) ? "owner" : "member", text: m.content.slice(0, 600) },
        { role: "assistant", text: reply.slice(0, 600) });
      if (this.conversations.size >= 200) this.conversations.delete(this.conversations.keys().next().value!);
      this.conversations.set(key, { at: Date.now(), lines: lines.slice(-12) });
    }
    const link = this.linked.get(m);
    if (link && messageId) this.link(link, messageId);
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
        if (item.chat === chat && item.state === "pending") {
          if (item.scopeHash) {
            try { this.current(item); continue; } catch { /* affected binding */ }
          }
          item.state = "failed";
        }
      return all;
    });
  }

  departed(chat: string, ids: string[]) {
    this.dir?.grants.depart(chat,ids);
    if (this.entries(chat)) {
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

  private reviews?: ReturnType<typeof directReview>;
  private get direct() {
    if (!this.dir) throw Error("Missing catalog");
    return this.reviews ??= directReview({
      ctx:this.ctx,dir:this.dir,proposals:this.proposals,hash,summary:caseSummary,
      blocked:text=>enforceOutputGate(caseGate,text).blocked,
      validate:(item,input)=>!!ajv.validate(item.manifest.inputSchema,input),
      current:r=>this.current(r), source:(...args)=>this.source(...args),
      id:m=>this.id(m), stage:(...args)=>this.stage(...args),
      inspect:(row,id)=>this.call(row,"inspect",id),
      queue:(...args)=>this.queue(...args),deliverPending:()=>this.deliverPending(),
      permittedChat:chat=>this.permittedChat(chat),
    });
  }

  private stage(m: FeishuMessage, p: Pending, description: string) {
    const key = this.id(m);
    if (!description.trim() || Buffer.byteLength(description) > 6000 || p.expires <= Date.now())
      return "无法完整展示有效预览，未建立提案。";
    const reply = p.processing?.direct
      ? description
      : p.privateThrough
      ? description +
        (p.cards
          ? "\n请确认人打开机器人私聊，核对后点击确认或取消。"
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
        if (
          !item.escalation &&
          !item.accessReview &&
          !item.processing?.direct &&
          !item.selector &&
          !item.caseId &&
          item.state === "pending" &&
          item.chat === p.chat &&
          item.actor === p.actor &&
          item.topic === p.topic
        )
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
    if (r.temporary?.request && this.dir) {
      if (!this.permittedChat(r.chat) || this.ctx.ownerId?.()!==r.actor || !this.ctx.owner(r.actor) ||
          this.ctx.config().feishu.appId!==r.temporary.grant.appId) throw Error("Grant context changed");
      return this.dir.policy(this.dir.blank(r.chat));
    }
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
    if (!p) throw Error("policy changed");
    if (r.scopeHash) {
      const g=this.entries(r.chat);
      if (!g || !r.binding || this.direct.scope(g,r)!==r.scopeHash) throw Error("approval scope changed");
    } else if (this.version(p)!==r.version) throw Error("policy changed");
    if (r.reviewOwner && (this.ctx.ownerId?.()!==r.reviewOwner || !this.ctx.owner(r.reviewOwner))) throw Error("Owner changed");
    if (r.processing?.ownerException) {
      if (!r.binding || r.binding.confirm!=="owner" || !r.reviewOwner || !p.writeEnabled ||
          !this.direct.policy(this.entries(r.chat)!,r.actor,r.binding.id)?.isOwnerException ||
          !(this.available(p,r.actor).get(r.binding.id) as Binding|undefined)?.readOnly) throw Error("No review authority");
    }
    if (r.caseId) {
      if (!r.binding || !this.caseItem(r.caseId, r.actor, r.binding.id)) throw Error("Case authorization changed");
    } else if (r.accessReview) {
      const owner = r.accessReview.owner;
      if (!r.binding?.readOnly || this.ctx.ownerId?.()!==owner || !this.ctx.owner(owner) ||
          !r.scopeHash || !this.packages(p).has(r.binding.id)) throw Error("Access review changed");
    } else if (r.binding && !this.available(p, r.actor).has(r.binding.id)) throw Error("revoked");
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

  private async processingSource(r: Pending) {
    const proof = r.processing;
    if (!proof || !r.binding || !r.input || r.expires <= Date.now() ||
        proof.objectHash !== hash([r.binding.id, r.input])) return false;
    if (proof.direct) {
      if (proof.question !== r.source || proof.questionHash !== r.sourceHash) return false;
      const source = await this.source(r.source, r.actor, r.chat);
      return typeof source !== "string" && source.sourceHash === r.sourceHash && r.expires > Date.now();
    }
    const [question, request] = await Promise.all([
      this.source(proof.question, r.actor, r.chat), this.source(r.source, r.actor, r.chat),
    ]);
    return typeof question !== "string" && question.sourceHash === proof.questionHash &&
      typeof request !== "string" && request.sourceHash === r.sourceHash && request.parent === proof.reply &&
      r.expires > Date.now();
  }

  private async call(r: Pending, phase: GroupPhase, proposalId?: string) {
    const p = this.current(r);
    const b = r.binding!;
    if (r.accessReview && (phase!=="inspect" || !proposalId || r.state!=="executing" ||
        r.expires<=Date.now() || !r.accessReview.decision || r.accessReview.decision==="reject" ||
        r.confirmedBy!==r.accessReview.owner || !this.dir?.grants.hasDecision(r.chat,proposalId)))
      throw Error("Missing read approval");
    const scoped = r.caseId ? this.caseItem(r.caseId, r.actor, b.id) : undefined;
    if (
      r.caseId &&
      (!scoped ||
        (scoped.manifest.sideEffects
          ? phase === "inspect" ||
            !p.writeEnabled ||
            b.confirm !== "owner" ||
            !r.plan ||
            (phase !== "preview" && proposalId !== r.plan.id)
          : phase !== "inspect"))
    )
      throw Error("Invalid case phase");
    const tools = scoped ? { [b.id]: scoped.tool } : this.tools(p);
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
    const item = scoped ?? (this.entries(r.chat) ? this.packages(p).get(id) : undefined);
    const expected = item && catalogCapability(item).source;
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
      (expected && decision.capability.source.kind !== expected.kind) ||
      decision.capability.source.ref !== (expected?.ref ?? ("url" in t.endpoint ? t.endpoint.url : t.endpoint.command)) ||
      decision.capability.risk !== t.risk ||
      !r.input ||
      !ajv.validate(original.inputSchema, r.input)
    )
      throw Error("invalid invocation");
    if (phase === "preview" && !scoped) this.preflight(b.id, p);
    if (
      this.entries(r.chat) &&
      (!item || item.digest !== this.dir?.catalog.get(id)?.digest || (b.readOnly && phase !== "inspect"))
    )
      throw Error("unauthorized package phase");
    if (item?.manifest.processingRequest?.start === "message" && phase !== "inspect" &&
        (!r.processing?.direct || phase==="execute" && r.confirmedBy!==(r.reviewOwner ?? r.actor)))
      throw Error("Missing direct approval");
    if (item?.manifest.processingRequest && phase !== "inspect" &&
        (!r.processing || r.processing.objectHash !== hash([id, r.input]) ||
          item.manifest.processingRequest.expectedCount !== r.processing.expectedCount ||
          (phase !== "verify" && r.expires <= Date.now())))
      throw Error("Missing or stale processing request");

    const envelope = {
      protocolVersion: "1.0",
      platform: "feishu",
      appId: this.ctx.config().feishu.appId,
      actorId: r.actor,
      ...(r.caseId ? { escalationId: r.caseId, requesterId: this.proposals.read()[r.caseId]?.actor } : {}),
      confirmedBy: r.accessReview ? undefined : r.confirmedBy,
      chatId: r.chat,
      topicId: r.topic,
      environment: p.environment,
      capabilityId: id,
      revision: t.revision,
      phase,
      requestId: r.plan ? hash([r.caseId, r.plan.id, b.id]) : hash([r.chat, r.source, b.id]),
      ...(r.plan && phase !== "preview" ? { targetRef: r.plan.target, expectedCount: r.plan.expectedCount } : {}),
      ...(r.processing && (phase === "execute" || phase === "verify")
        ? { targetRef: r.processing.target, expectedCount: r.processing.expectedCount } : {}),
      idempotencyKey: r.key,
      freezeHash: r.frozen,
      receiptId: r.receipt,
    };
    const runtime = new CapabilityRuntime([
      "command" in t.endpoint && item?.manifest.adapter.kind === "mcp"
        ? new GroupMcpCapabilityAdapter(id, {
            command: t.endpoint.command, groupSha256: t.endpoint.sha256,
            tool: item.manifest.adapter.tool, timeoutMs: t.endpoint.timeoutMs ?? 20000,
          })
        : "command" in t.endpoint
        ? new CliCapabilityAdapter(id, {
            command: t.endpoint.command,
            groupSha256: t.endpoint.sha256,
            timeoutMs: t.endpoint.timeoutMs ?? 20000,
          })
        : new HttpCapabilityAdapter(id, {
            groupProtocol: true,
            url: t.endpoint.url,
            timeoutMs: t.endpoint.timeoutMs ?? 20000,
            headers: {
              authorization:
                "Bearer " +
                (scoped
                  ? caseCredential(scoped, phase === "execute")
                  : resolveSecretRef(t.endpoint.authSecretRef)),
            },
          }),
    ]);
    const { output } = await runtime.execute(id, {
      input: invocationInput(item,envelope,r.input),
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
    const mismatch = "影响数量与审核要求不符，请人工复核。不会重复执行。";
    if (r.processing?.countConflict) return mismatch;
    try {
      const result = await this.call(r, "verify", id);
      if (r.processing && result.affectedCount !== undefined && result.affectedCount !== r.processing.expectedCount) {
        this.proposals.update(rows=>{
          const current=rows[id]!;
          if(current.processing && current.key===r.key) {
            current.processing.countConflict=true;
            current.state="unknown";
            if(!checking)this.queue(id,current,mismatch);
          }
          return rows;
        });
        this.dir?.catalog.audit("verify_count_conflict",r.chat,{id,state:"unknown"});
        return mismatch;
      }
      if (
        result.verified !== true ||
        (r.processing && (result.businessStateMatches !== true ||
          result.affectedCount !== r.processing.expectedCount || result.idempotencyKey !== r.key ||
          (result.status !== undefined && !["verified","ready"].includes(String(result.status))) ||
          (result.targetRef !== undefined && result.targetRef !== r.processing.target))) ||
        typeof result.receiptId !== "string" ||
        !result.receiptId ||
        (r.receipt ? result.receiptId !== r.receipt : result.idempotencyKey !== r.key)
      )
        throw Error("not verified");
      const members = await this.ctx.members(r.chat);
      if (!members.some((x) => x.id === r.actor)) throw Error("member left");
      this.current(r);
      let suggest: string | undefined;
      const text = r.caseId ? "专项操作已完成，回查通过。请重新核实原问题。" : "回查通过。" + result.summary;
      this.proposals.update((all) => {
        const item = all[id]!;
        if(item.processing?.countConflict) throw Error("Contradictory receipt");
        item.state = "verified";
        if (item.caseId && item.binding && item.plan) {
          const parent = all[item.caseId]!;
          parent.state = "verified";
          const pin = parent.escalation?.pins?.[item.binding.id];
          if (pin && !parent.experience) {
            const signature = hash([parent.chat, pin, item.binding.id]);
            parent.experience = {
              signature,
              capability: item.binding.id,
              version: item.binding.revision,
              verifiedAt: Date.now(),
            };
            if (
              Object.values(all).filter((x) => x.state === "verified" && x.experience?.signature === signature)
                .length === 2
            )
              suggest = signature;
          }
          if (parent.escalation) {
            delete parent.escalation.history;
            parent.escalation.facts = [];
          }
          delete item.input;
          delete item.plan;
        }
        delete item.notifyOwner;
        item.receipt = String(result.receiptId);
        if (!checking) this.queue(id, item, text);
        else delete item.feedback;
        return all;
      });
      if (suggest && r.caseId && this.ctx.owner(r.actor)) {
        void this.notifyCase(
          r.caseId,
          r.actor,
          "这类操作已核实完成两次。需要整理成标准流程吗？可以回复“生成草稿”，核对后再确认。",
          "suggest",
        ).catch(() => this.ctx.directory?.catalog.audit("case_suggestion_failed", r.chat, { id }));
      }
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

  private async finishCaseCards(chat: string, ids: string[], status: string) {
    try {
      await this.ctx.finishCards?.(ids, status);
    } catch {
      this.dir?.catalog.audit("case_card_refresh_failed", chat, {});
    }
  }

  async previewCaseReply(id: string, text: string, owner: string, chat: string, bound: (notice: string) => boolean) {
    if (!this.dir || this.ctx.config().feishu.appId !== this.dir.grants.appId || !this.ctx.owner(owner))
      throw Error("Case unavailable");
    const gate = enforceOutputGate(caseGate, text);
    if (gate.blocked) throw Error("请只提供简短的脱敏业务结论。");
    const row = this.proposals.read()[id];
    const info = row?.escalation;
    const notice = info?.notice;
    if (!this.ctx.chooseCase || !this.ctx.deliver || !notice || !row || !info || notice.chatId !== chat ||
        info.handoff !== "owner_agent" || info.owner !== owner || row.feedback ||
        !bound(notice.messageId) || !(await this.checkCase(row, owner)) || !bound(notice.messageId))
      throw Error("Case unavailable");
    const options: NonNullable<typeof info.preview>["options"] = {};
    const button = (label: string, action: "send" | "close" | "cancel"): ChoiceButton => {
      const token = randomBytes(24).toString("hex");
      options[hash(token)] = action;
      return { label, value: { kind: "case_choice", token } };
    };
    const deadline = Math.min(row.expires, Date.now() + 300000);
    const sent = await this.ctx.chooseCase(owner,
      "待确认回群 · " + notice.label + "\n\n将引用原消息并 @ 原提问人：\n" + gate.publicSummary,
      [button("发送并结案", "send"), button("仅结案", "close"), button("取消", "cancel")],
      { kind: "reply", deadline, hint: "将引用原消息并 @ 提问人，选择仅结案不会发群消息",
        ...(notice.group && notice.requester ? {
          fields: [["目标群", notice.group], ["原提问人", notice.requester]] as const,
          sections: [["原问题", info.summary || notice.label], ["回群正文", gate.publicSummary]] as const,
        } : {}),
        summary: gate.publicSummary });
    if (!sent.messageId || sent.chatId !== chat || !this.ctx.owner(owner) ||
        this.ctx.config().feishu.appId !== this.dir.grants.appId) throw Error("Private card unavailable");
    this.proposals.update((all) => {
      const live = all[id]!;
      const e = live.escalation;
      if (live.state !== "pending" || live.feedback || live.expires <= Date.now() || e?.owner !== owner ||
          e.preview?.messageId !== info.preview?.messageId) throw Error("Case changed");
      e.preview = { messageId: sent.messageId, text: gate.publicSummary, options, expires: deadline };
      return all;
    });
    this.dir!.catalog.audit("case_reply_preview", row.chat, { id, actor: owner });
    if (info.preview) await this.finishCaseCards(row.chat, [info.preview.messageId], "已有新版回复，请核对新卡片。");
  }

  private async finishCase(id: string, row: Pending, event: CardClick, token: string) {
    if (!this.dir || this.ctx.config().feishu.appId !== this.dir.grants.appId) return;
    const info = row.escalation!;
    const preview = info.preview!;
    const decision = preview.options[hash(token)];
    if (!decision || info.owner !== event.actor || info.notice?.chatId !== event.chatId ||
        preview.expires <= Date.now() || row.feedback || !(await this.checkCase(row, event.actor))) return;
    let accepted = false;
    this.proposals.update((all) => {
      const live = all[id]!;
      const e = live.escalation;
      if (live.state !== "pending" || live.feedback || e?.preview?.messageId !== event.messageId ||
          e.preview.expires <= Date.now() || e.owner !== event.actor || !this.ctx.owner(event.actor)) return all;
      accepted = true;
      delete e.preview;
      if (decision === "close") live.state = "verified";
      if (decision === "send") {
        live.feedback = { proposalId: id, text: preview.text, source: live.source, thread: !!live.thread,
          requester: live.actor, private: true, ids: [event.messageId], attempts: 0, next: 0 };
      }
      return all;
    });
    if (!accepted) return;
    this.dir!.catalog.audit("case_reply_" + decision, row.chat, { id, actor: event.actor });
    if (decision === "send") {
      await this.deliverPending();
      return;
    }
    return { text: decision === "close" ? "已结案，未向群内发送消息。" : "已取消本次预览，可继续排查。",
      privateOnly: true, private: true, ids: [event.messageId], source: row.source, thread: false, proposalId: id };
  }

  currentTemporary(chat: string, user: string, expectedId?: string, topicId = "") {
    const dir = this.dir;
    if (!dir || dir.grants.appId !== this.ctx.config().feishu.appId || this.ctx.owner(user)) return;
    if (this.entries(chat)?.agents?.[user]) return;
    const grant = dir.grants.temporary(chat, user, topicId);
    if (!grant || (expectedId && grant.grantId !== expectedId) || !this.ctx.owner(grant.grantedBy) ||
        !this.permittedChat(chat) || (!dir.grants.trustedDecision(chat,grant.grantId) && !this.policy(chat))) return;
    return grant;
  }

  usesRestrictedAgent(m:FeishuMessage) {
    return !!this.entries(m.chatId)?.agents?.[m.senderId];
  }

  async trustedAccess(m:FeishuMessage):Promise<TemporaryAgentGrant|string> {
    const dir=this.dir, owner=this.ctx.ownerId?.(), chat=m.chatId, user=m.senderId;
    const topicId=m.threadId ?? "", appId=this.ctx.config().feishu.appId;
    if (!dir || dir.grants.appId!==appId || !owner || !this.ctx.owner(owner) || this.ctx.owner(user) ||
        m.chatType!=="group" || m.senderKind!=="user" || !/^ou_\w+$/.test(user) || !this.permittedChat(chat) ||
        (m.threadId!==undefined && !/^\w+$/.test(topicId))) return "无法核实群、话题或使用人，未执行。";
    const existing=this.temporaryAgent(m);
    if (existing) return existing;
    if (this.entries(chat)?.agents?.[user]) return "此成员已配置受限助手，不能同时使用个人 Agent。";
    if (!this.ctx.chooseCase || !this.ctx.resumeTrusted) return "暂时无法发送使用申请。";
    const [people,group,original]=await Promise.all([this.ctx.members(chat),this.ctx.chatName?.(chat),this.ctx.read(m.messageId)]);
    const member=people.find(x=>x.id===user);
    const incoming=isRecord(m.raw) && isRecord(m.raw.message) ? m.raw.message : undefined;
    if (!group || !member || !people.some(x=>x.id===owner) || !original || original.chatId!==chat ||
        original.messageId!==m.messageId || original.senderId!==user || !isRecord(original.raw) ||
        original.raw.deleted || original.raw.updated || (original.raw.thread_id??"")!==topicId ||
        !isRecord(original.raw.body) || !original.raw.body.content ||
        (incoming?.content && original.raw.body.content!==incoming.content && original.content!==m.content) ||
        this.ctx.ownerId?.()!==owner || !this.permittedChat(chat) || this.ctx.config().feishu.appId!==appId)
      return "原消息或群成员无法核实，未申请。";
    const id=this.id(m), now=Date.now(), expires=now+86400000;
    const allow=randomBytes(24).toString("hex"), deny=randomBytes(24).toString("hex");
    const {content,rootId,replyToMessageId,resources,mentions,rawContentType,threadId}=m;
    const name=member.name.replace(/[\r\n<>]/g," ").slice(0,80);
    const sourceHash=hash([original.raw.body.content,original.raw.parent_id,original.raw.root_id,topicId]);
    let reserved=false;
    this.proposals.update(rows=>{
      if (rows[id] || dir.grants.temporary(chat,user,topicId) || Object.values(rows).some(row=>
        row.state==="pending" && row.expires>now && row.chat===chat && row.temporary?.user===user &&
        row.temporary.grant.topicId===topicId)) return rows;
      rows[id]={actor:owner,chat,topic:topicId,source:m.messageId,sourceHash,at:now,version:appId,
        expires,previewHash:"",state:"pending",temporary:{user,allow:hash(allow),deny:hash(deny),
          grant:{appId,grantId:id,grantedBy:owner,expiresAt:expires,senderName:name,scope:topicId?"topic":"chat",topicId},
          request:{content,rootId,replyToMessageId,resources,mentions,rawContentType,threadId}}};
      reserved=true;
      return rows;
    });
    if (!reserved) return "本位置已有使用申请，仅自动恢复原问题。其他问题请在获批后发送。";
    try {
      const card=await this.ctx.chooseCase(owner,"申请使用个人 Agent",[
        {label:"批准使用",value:{kind:"case_choice",token:allow}},
        {label:"拒绝",value:{kind:"case_choice",token:deny}},
      ],{kind:"temporary",trustedAccess:{topicId},deadline:expires,fields:[["使用人",name],["群",group]],
        sections:[["原问题",content.slice(0,500)||"附件消息"],["来源",topicId?"话题 "+topicId:"普通群聊（不含话题）"],
          ["将使用你的本机登录态","共享 Agent、Skill 和 CLI。可能读取本机文件、历史消息或以你的账号写入生产。仅授权给可信同事。"],
          ["核对身份",user+" · "+chat]]});
      if (!card.messageId || !/^oc_\w+$/.test(card.chatId) || card.chatId===chat) throw Error("Unverified private delivery");
      this.proposals.update(rows=>{
        const live=rows[id];
        if (live?.state!=="pending" || !live.temporary) throw Error("Stale grant request");
        live.temporary.card=card;
        return rows;
      });
    } catch {
      this.proposals.update(rows=>{
        const item=rows[id];
        if (item?.state==="pending" && item.temporary) {
          item.state="failed";
          delete item.temporary.request;
        }
        return rows;
      });
      return "未能核实申请卡送达，未授权。";
    }
    return "已向机主私聊申请使用，获批后将继续处理原问题。";
  }

  private async decideTrusted(id:string,row:Pending,event:CardClick,accept:boolean):Promise<Outcome|undefined> {
    const dir=this.dir!, temp=row.temporary!, request=temp.request!;
    const form=isRecord(event.formValue)?event.formValue:{};
    const duration=form.duration;
    const scope=temp.grant.topicId ? form.scope : "chat";
    if (accept && ((scope!=="chat" && scope!=="topic") ||
        (duration!=="1h" && duration!=="10h" && duration!=="7d" && duration!=="long"))) return;
    const topicId=scope==="topic" ? temp.grant.topicId! : "";
    const [original,people]=accept ? await Promise.all([this.ctx.read(row.source),this.ctx.members(row.chat)]) : [undefined,[]];
    const now=Date.now();
    const grant:TemporaryAgentGrant={...temp.grant,scope:topicId?"topic":"chat",topicId,
      expiresAt:duration==="long"?null:now+(duration==="1h"?1:duration==="7d"?168:10)*3600000};
    const valid=accept && original?.chatType==="group" && original.senderId===temp.user && original.chatId===row.chat &&
      original.messageId===row.source && isRecord(original.raw) && !original.raw.deleted && !original.raw.updated &&
      isRecord(original.raw.body) && (original.raw.thread_id??"")===temp.grant.topicId &&
      hash([original.raw.body.content,original.raw.parent_id,original.raw.root_id,temp.grant.topicId])===row.sourceHash &&
      people.some(x=>x.id===temp.user) && people.some(x=>x.id===row.actor) && !this.ctx.owner(temp.user) &&
      this.permittedChat(row.chat) && !this.entries(row.chat)?.agents?.[temp.user];
    let claimed=false;
    this.proposals.update(rows=>{
      const live=rows[id];
      if (!live?.temporary || live.state!=="pending" || live.expires<=Date.now() ||
          live.temporary.card?.messageId!==event.messageId || live.temporary.card.chatId!==event.chatId ||
          this.ctx.ownerId?.()!==event.actor || !this.ctx.owner(event.actor) || grant.appId!==this.ctx.config().feishu.appId ||
          (valid && dir.grants.temporary(row.chat,temp.user,topicId)) ||
          !dir.grants.claim(row.chat,id,event.actor,valid?"trusted_granted":"trusted_closed")) return rows;
      if (valid) dir.grants.activateTemporary(row.chat,temp.user,grant);
      live.state=valid?"verified":"failed";
      live.temporary.grant=grant;
      delete live.temporary.request;
      claimed=true;
      return rows;
    });
    if (!claimed) return;
    dir.catalog.audit(valid?"temporary_granted":"temporary_cancelled",row.chat,{...grant,userId:temp.user,sourceId:row.source});
    let text=valid ? "已授权 "+grant.senderName+" 使用"+(topicId?"当前话题":"普通群聊")+"，"+
      (grant.expiresAt===null?"长期有效。":"截止 "+new Date(grant.expiresAt).toLocaleString("zh-CN")+"。")
      : accept?"原消息或成员已变化，未授权。":"已拒绝。";
    const resume=valid && topicId===temp.grant.topicId;
    if (resume) {
      try {
        await this.ctx.resumeTrusted!({...request,chatType:"group",chatId:row.chat,messageId:row.source,
          senderId:temp.user,senderName:grant.senderName,senderKind:"user"},grant);
      } catch { text+=" 原问题提交结果未核实，请查原消息，不要重复执行。"; }
    } else if (valid) text+=" 原话题未执行。";
    return {private:true,privateOnly:resume,ids:[event.messageId],source:row.source,thread:!!temp.grant.topicId,
      proposalId:id,text};
  }

  temporaryAgent(m: FeishuMessage) {
    if (m.chatType !== "group" || m.senderKind !== "user" || !/^ou_\w+$/.test(m.senderId) ||
        !/^oc_\w+$/.test(m.chatId)) return;
    if (m.content.trim().startsWith("/")) return;
    return this.currentTemporary(m.chatId, m.senderId, undefined, m.threadId ?? "");
  }

  async authorizeTemporaryRun(chat: string, user: string, grant: TemporaryAgentGrant, sourceId: string, runId: string) {
    const topic = grant.topicId ?? "";
    if (!this.currentTemporary(chat, user, grant.grantId, topic)) return false;
    const [message, members] = await Promise.all([this.ctx.read(sourceId), this.ctx.members(chat)]);
    const current = this.currentTemporary(chat, user, grant.grantId, topic);
    if (!current || current.appId !== grant.appId || current.grantedBy !== grant.grantedBy ||
        current.expiresAt !== grant.expiresAt || current.senderName !== grant.senderName ||
        message?.chatType !== "group" || message.chatId !== chat || message.messageId !== sourceId ||
        message.senderId !== user || message.senderKind !== "user" || !isRecord(message.raw) || message.raw.deleted ||
        (message.raw.thread_id ?? "") !== topic || (grant.scope ?? "chat") !== current.scope ||
        !members.some(x => x.id === user) || !members.some(x => x.id === current.grantedBy)) return false;
    if (message.raw.updated) return false;
    this.dir!.catalog.audit("temporary_used", chat, { ...current, userId: user, sourceId, runId });
    return true;
  }

  private async temporaryRequest(m: FeishuMessage, row: Pending, text: string, members: Map<string, string>) {
    const dir = this.dir;
    if (!dir || !this.policy(row.chat) || !this.ctx.owner(row.actor)) return "仅群策略已纳管的群允许所有者本人操作。";
    const targets = (m.mentions ?? []).filter(x => !x.isBot);
    const user = targets[0]?.openId;
    if (targets.length !== 1 || !user || !members.has(user) || this.ctx.owner(user) || !/^ou_\w+$/.test(user))
      return "请在本群原生 @ 一位其他真人成员。";
    const request = temporaryRequest(text, row.at);
    if (request !== "revoke" && this.entries(row.chat)?.agents?.[user]) return "请先在工作台移除该成员的受限助手。";
    if (!request) return "请明确临时授权时长，例如“给 @成员 临时开 2 小时能力”，或“收回 @成员 的临时权限”。";
    const id = this.id(m);
    const name = members.get(user)!.replace(/[\r\n<>]/g, " ").slice(0, 80);
    if (this.proposals.read()[id] || dir.grants.hasDecision(row.chat, id)) return "这条请求已处理。";
    const allow = randomBytes(24).toString("hex"), deny = randomBytes(24).toString("hex");
    this.proposals.update(rows => {
      for (const item of Object.values(rows)) {
        if (item.chat === row.chat && item.temporary?.user === user && item.state === "pending" &&
            (request==="revoke" || !item.temporary.grant.topicId)) item.state = "failed";
      }
      if (request === "revoke") {
        dir.grants.revokeTemporary(row.chat, user);
        dir.grants.claim(row.chat, id, row.actor, "revoke_temporary");
      } else {
        rows[id] = { ...row, expires: Math.min(row.expires, request), temporary: {
          user, allow: hash(allow), deny: hash(deny),
          grant: { appId: dir.grants.appId, grantId: id, grantedBy: row.actor, expiresAt: request, senderName: name, scope:"chat", topicId:"" },
        } };
      }
      return rows;
    });
    const details = { appId: dir.grants.appId, userId: user, grantedBy: row.actor, senderName: name };
    if (request === "revoke") {
      dir.catalog.audit("temporary_revoked", row.chat, details);
      return "本群临时使用权限已收回，未确认的授权卡已失效。";
    }
    const group = await this.ctx.chatName?.(row.chat);
    if (!group || !this.ctx.chooseCase || !this.ctx.owner(row.actor)) return "无法核实群名或发送确认卡，未授权。";
    const groupName = group.replace(/[\r\n<>]/g, " ");
    const until = new Date(request).toLocaleString("zh-CN", { hour12: false, timeZoneName: "short" });
    const warning = "本机登录态和工具凭据仍属于你，使用人可能通过 Agent 访问你的数据。只授权给可信成员。";
    const limits = "不可转授权、管理群权限、审批或发布。仅普通群聊使用，不含话题和私聊。可随时撤销。";
    const heading = [
      "临时使用个人 Agent · 仅限本群普通聊天，不含话题",
      "使用人：" + name + "（" + user + "）",
      "群：" + groupName + "（" + row.chat + "）",
      "截止：" + until, warning, limits,
    ].join("\n");
    const card = await this.ctx.chooseCase(row.actor, heading, [
      { label: "确认临时授权", value: { kind: "case_choice", token: allow } },
      { label: "取消", value: { kind: "case_choice", token: deny } },
    ], { kind: "temporary", deadline: Math.min(row.expires, request), hint: "仅本人可确认",
      fields: [["使用人", name], ["授权范围", groupName]],
      sections: [["授权截止", until], ["将使用你的本机登录态", warning + "\n" + limits],
        ["核对身份", "成员 " + user + "\n群 " + row.chat]] });
    if (!card.messageId || !/^oc_\w+$/.test(card.chatId) || card.chatId === row.chat) return "未核实私聊送达，未授权。";
    this.proposals.update(rows => {
      if (rows[id]?.state === "pending") rows[id]!.temporary!.card = card;
      return rows;
    });
    dir.catalog.audit("temporary_requested", row.chat, { ...details, grantId: id, expiresAt: request });
    return "已向所有者私聊发送确认卡，确认后才生效。";
  }

  private async confirmTemporary(id: string, row: Pending, event: CardClick, token: string): Promise<Outcome | undefined> {
    const dir = this.dir!;
    const temp = row.temporary!;
    const accept = temp.allow === hash(token);
    if ((!accept && temp.deny !== hash(token)) || row.actor !== event.actor || !this.ctx.owner(event.actor) ||
        temp.card?.chatId !== event.chatId || temp.card.messageId !== event.messageId ||
        row.state !== "pending" || row.expires <= Date.now()) return;
    if (temp.request) return this.decideTrusted(id,row,event,accept);
    if (!temp.grant.scope) return; // Pre-migration cards carry no position.
    const [source, people] = await Promise.all([this.source(row.source, row.actor, row.chat), this.ctx.members(row.chat)]);
    const policy = this.policy(row.chat);
    const valid = policy && !this.entries(row.chat)?.agents?.[temp.user] && this.version(policy) === row.version &&
      typeof source !== "string" && source.sourceHash === row.sourceHash &&
      people.some(x => x.id === row.actor) && people.some(x => x.id === temp.user) && !this.ctx.owner(temp.user);
    const decision = !accept ? "cancelled" : valid ? "granted" : "invalid";
    let claimed = false;
    this.proposals.update(rows => {
      const live = rows[id];
      if (live?.state !== "pending" || live.expires <= Date.now() || !this.ctx.owner(event.actor) ||
          this.ctx.config().feishu.appId !== dir.grants.appId || live.temporary?.card?.messageId !== event.messageId ||
          !dir.grants.claim(row.chat, id, event.actor, "temporary_" + decision)) return rows;
      if (decision === "granted") dir.grants.activateTemporary(row.chat, temp.user, temp.grant);
      live.state = decision === "granted" ? "verified" : "failed";
      claimed = true;
      return rows;
    });
    if (!claimed) return;
    dir.catalog.audit("temporary_" + decision, row.chat, { ...temp.grant, userId: temp.user });
    return { private: true, privateOnly: true, ids: [event.messageId], proposalId: id, source: row.source, thread: false,
      text: decision === "granted" ? "已授权 " + temp.grant.senderName + " 在原群使用个人 Agent，截止 " +
        new Date(temp.grant.expiresAt!).toLocaleString("zh-CN", { hour12: false }) :
        decision === "cancelled" ? "已取消，未授权。" : "原消息、群成员或权限已变化，未授权。" };
  }

  // Workbench requests are drafts. Only a fresh, scoped owner click can commit them.
  private readonly webReviews = new Map<string, {
    owner: string; chat: string; dm: string; expires: number; yes: string; no: string;
    approve: () => Promise<void>;
  }>();

  async requestAccessChange(chat: string, input: Record<string,unknown>) {
    const directory = this.dir, owner = this.ctx.ownerId?.(), send = this.ctx.chooseCase;
    if (!directory || !owner || !this.ctx.owner(owner) || !send || !this.ctx.chatName) throw Error("未连接所有者私聊确认服务");
    const { action, environment, capability, users, scope } = input;
    const agentAction = action === "agent" || action === "removeAgent";
    const policyAction=action==="requestableReads" || action==="ownerWriteRequests";
    if (((policyAction || action==="delivery") && scope!=="all") ||
        !["grant","deny","enable","inherit","agent","removeAgent","requestableReads","ownerWriteRequests","delivery"].includes(String(action)) || typeof action !== "string" ||
        (agentAction && (scope !== "members" || capability !== undefined)) ||
        typeof environment !== "string" || !environment || !/^oc_\w+$/.test(chat) ||
        !Array.isArray(users) || users.length > 20 || users.some(u => typeof u !== "string" || !/^ou_\w+$/.test(u) || this.ctx.owner(u)) ||
        new Set(users).size !== users.length || !(scope === "all" && !users.length || scope === "members" && users.length) ||
        action === "enable" && scope !== "all" || action === "inherit" && scope !== "members") throw Error("请选择有效范围和最多 20 位不同成员");
    const targets = [...users] as string[];
    const plan = async () => {
      const [name, people] = await Promise.all([this.ctx.chatName!(chat),this.ctx.members(chat)]);
      const members = new Map(people.map(p=>[p.id,p.name.trim()]));
      const config = this.ctx.config();
      if (!name || !members.has(owner) || !this.permittedChat(chat) || config.feishu.appId !== directory.grants.appId ||
          !this.ctx.owner(owner) || this.ctx.ownerId?.() !== owner || targets.some(id=>!members.has(id) || this.ctx.owner(id)) ||
          config.access?.feishuGrants?.some(g=>g.chatId===chat)) throw Error("群、成员或所有者身份无法核实");
      const previous = directory.grants.read(chat);
      if (previous ? previous.environment !== environment : (action !== "grant" && action !== "agent") || config.access?.groupPolicies?.some(p=>p.chatId===chat))
        throw Error("该群需先核对环境或迁移旧策略");
      const next = previous ?? directory.blank(chat,environment);
      const before=hash(next);
      const label = (s:string)=>s.replace(/[\r\n\u202a-\u202e\u2066-\u2069]/g," ").slice(0,80);
      const who = scope==="all" ? "全群默认（含未来成员）" : targets.map(id=>label(members.get(id)!)+" · "+id.slice(-8)).join("、");
      let change: string;
      if (!agentAction && action !== "deny" && targets.some(id=>next.agents?.[id]))
        throw Error("请先编辑或移除所选成员的受限助手");
      if (action==="delivery") {
        if(input.accessRequestDelivery===undefined) throw Error("请选择投递位置");
        next.accessRequestDelivery=accessDelivery(input.accessRequestDelivery);
        change=next.accessRequestDelivery==="dm"?"查询申请始终私聊负责人":"负责人在群内时原群审批，否则私聊";
      } else if (policyAction) {
        if (typeof capability!=="string" || typeof input.enabled!=="boolean") throw Error("请指定工具和申请规则");
        const read=action==="requestableReads";
        const list=(next[action]??[]).filter(b=>b.capabilityId!==capability);
        const item=directory.catalog.get(capability);
        if(input.enabled) {
          const m=item?.manifest;
          if (!item || !m || !m.environments.includes(environment) || !m.supportedPhases.includes("inspect") ||
              (read ? !m.requestAccess : !m.sideEffects || m.processingRequest?.start!=="message" ||
                !m.allowedConfirmations.includes("owner"))) throw Error("该工具未开放此申请方式");
          list.push(grantEntry(item,read,undefined,read?"none":"owner"));
        }
        if (list.length) next[action]=list;
        else delete next[action];
        change=(input.enabled?"开启":"关闭")+(read?"查询申请":"长期只读成员提请负责人审批写入")+
          " · "+(item?.manifest.displayName??capability)+" · "+capability+
          (read&&!input.enabled?"，同步收回对应限时只读权限":"，不授予直接写入权");
      } else if (agentAction) {
        change = planAgent(directory, next, targets, input.agent, action === "removeAgent");
      } else if (action === "enable") {
        if (next.writeEnabled) throw Error("本群已开启写入");
        const writes = [...next.defaultCapabilities,...Object.values(next.userAllows).flat(),...next.ownerWriteRequests ?? []].filter(e=>!e.readOnly).map(e=>directory.find(next,e)?.manifest.displayName);
        if (!directory.canEnableWrite(next) || writes.some(x=>!x)) throw Error("缺少有效写入授权，请先添加或重新审核");
        next.writeEnabled = true;
        change = "开启群写入，恢复所有有效写权限：" + [...new Set(writes)].join("、");
      } else if (action === "inherit") {
        for (const id of targets) { delete next.userDenies[id]; delete next.userAllows[id]; }
        const defaults = [...directory.effective(next,"")].map(([id,binding]) =>
          (directory.catalog.get(id)?.manifest.displayName ?? id) + (binding.readOnly ? "（只读）" : "（受控写入）"));
        change = "清除个人授权和拒绝，恢复群默认权限："+(defaults.join("、")||"无默认能力");
      } else {
        const item = typeof capability === "string" && directory.catalog.get(capability);
        if (!item || item.manifest.visibility!=="group" || !item.manifest.environments.includes(environment)) throw Error("该能力在当前环境不可用");
        const m = item.manifest;
        const entry = action==="grant" ? grantEntry(item) : undefined;
        if(entry && !entry.readOnly && [ ...next.defaultCapabilities, ...targets.flatMap(id=>next.userAllows[id]??[]) ]
          .some(e=>e.capabilityId===m.id && !e.readOnly && e.confirm!==entry.confirm))
          throw Error("原审批方式不同，请先在飞书核对审批人和授权范围");
        change = (entry ? "开通" : "撤销") + " " + m.displayName + " · " + m.version +
          (entry && !entry.readOnly ? "（受控写入，" + (entry.confirm==="requester"?"发起人":"所有者")+"确认）" : "");
        const replace = (entries:typeof next.defaultCapabilities) => [
          ...entries.filter(e=>e.capabilityId!==m.id), ...(entry?[entry]:[])];
        if (scope==="all") next.defaultCapabilities=replace(next.defaultCapabilities);
        else for (const id of targets) {
          const denied = next.userDenies[id] ?? [];
          if (entry && denied.includes("*")) throw Error("成员已被全量撤权，请先确认恢复默认权限");
          next.userAllows[id]=replace(next.userAllows[id]??[]);
          next.userDenies[id]=entry ? denied.filter(x=>x!==m.id) : [...new Set([...denied,m.id])];
        }
      }
      if(hash(next)===before) throw Error("权限没有变化");
      const text = [label(name)+" · "+chat, "环境："+environment,who,change,
        "群写入："+(next.writeEnabled?"开启":"关闭")+"，个人拒绝优先。", "仅更改权限，不会执行业务操作。"].join("\n");
      return { next,text,stamp:hash([before,directory.version(next),text,[...members.keys()].sort()]) };
    };
    const preview = await plan();
    const now = Date.now();
    for (const [key,row] of this.webReviews) if (row.expires<=now) this.webReviews.delete(key);
    if (this.webReviews.size>=30) throw Error("待确认请求过多，请稍后重试");
    const yes=randomBytes(24).toString("hex"), no=randomBytes(24).toString("hex"), expires=now+300000;
    const card=await send(owner,preview.text,[
      {label:"确认变更",value:{kind:"case_choice",token:yes}},
      {label:"取消",value:{kind:"case_choice",token:no}}
    ],{kind:"permission",deadline:expires,hint:"仅限所有者本人确认"});
    if (!card.messageId || !/^oc_\w+$/.test(card.chatId) || card.chatId === chat)
      throw Error("无法核实所有者私聊，授权未生效");
    this.webReviews.set(card.messageId,{owner,chat,dm:card.chatId,expires,yes:hash(yes),no:hash(no),approve:async()=>{
      const live=await plan();
      if(live.stamp!==preview.stamp || Date.now()>=expires) throw Error("stale");
      directory.grants.save(live.next,owner);
      this.invalidate(chat);
      directory.catalog.audit("web_grant",chat,{appId:directory.grants.appId,actor:owner,action,capability:typeof capability==="string"?capability:undefined,scope,targets,version:live.next.grantVersion+1});
    }});
    return { pending:true, expires };
  }

  // Exposure here is a request form only. The model receives no skill, endpoint or execution phase.
  private async confirmWebReview(event:CardClick, token:unknown):Promise<Outcome|undefined> {
    const row=this.webReviews.get(event.messageId);
    if(!row || row.owner!==event.actor || row.dm!==event.chatId || typeof token!=="string" ||
      !this.ctx.owner(event.actor) || ![row.yes,row.no].includes(hash(token))) return;
    this.webReviews.delete(event.messageId);
    let text="已取消，权限未变更。";
    if(Date.now()>=row.expires) text="已过期，请重新发起。";
    else if(hash(token)===row.yes) {
      try { await row.approve(); text="已更新本群授权。"; }
      catch { text="未能确认权限变更，请刷新工作台核对最新权限。"; }
    }
    return {private:true,privateOnly:true,ids:[event.messageId],proposalId:hash(token).slice(0,24),
      source:event.messageId,thread:false,text};
  }

  async handleCardAction(event: CardClick) {
    if (this.dir && this.ctx.config().feishu.appId !== this.dir.grants.appId) return;
    this.reconcilePending();
    const value = event.value;
    if (isRecord(value) && value.kind === "case_choice") {
      if (this.webReviews.has(event.messageId)) return this.confirmWebReview(event, value.token);
      const access = Object.entries(this.proposals.read()).find(([,row])=>row.accessReview?.card?.messageId===event.messageId);
      if (access && typeof value.token==="string") {
        await this.direct.decideAccess(access[0],access[1],event,value.token);
        return;
      }
      const temporary = Object.entries(this.proposals.read()).find(([, row]) =>
        row.temporary?.card?.messageId === event.messageId && !!event.messageId);
      if (temporary && typeof value.token === "string")
        return this.confirmTemporary(temporary[0], temporary[1], event, value.token);
      const found = Object.entries(this.proposals.read()).find(([, row]) =>
        row.escalation?.preview?.messageId === event.messageId);
      if (found && typeof value.token === "string") return this.finishCase(found[0], found[1], event, value.token);
      return this.selectCase(event, value.token);
    }
    if (
      !isRecord(value) ||
      value.kind !== "group_proposal" ||
      typeof value.proposalId !== "string" ||
      !/^[a-f0-9]{24}$/.test(value.proposalId) ||
      typeof value.token !== "string" ||
      (value.decision !== "confirm" && value.decision !== "cancel" && value.decision !== "continue")
    )
      return;
    const r = this.proposals.read()[value.proposalId],
      card = r?.cards?.[event.messageId];
    if (
      !r ||
      !card ||
      (value.decision === "continue" && !r.plan) ||
      r.state !== "pending" ||
      card.tokenHash !== hash(value.token) ||
      (card.dm && card.dm !== event.chatId) ||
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
      privateOnly: value.decision === "continue",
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
    if (!r || r.escalation || r.selector || r.temporary || r.accessReview || r.chat !== msg.chatId || r.topic !== topic)
      return "本话题没有对应提案。";
    const actor = msg.senderId;
    if (check) {
      if (actor !== r.actor && actor !== r.confirmedBy && !this.ctx.owner(actor)) return "无权查询。";
      return r.binding && (r.state === "unknown" || r.state === "verify_pending")
        ? this.verify(id, r, true)
        : "当前记录状态 " + r.state + "，不会重复执行。";
    }
    if (r.processing?.direct && !click) return "请在本次审批卡上确认或取消。";
    const parent = r.caseId ? this.proposals.read()[r.caseId] : undefined;
    if (r.caseId) {
      if (
        !click ||
        !r.plan ||
        !parent ||
        parent.escalation?.active !== id ||
        actor !== r.actor ||
        !this.ctx.owner(actor) ||
        !r.privateThrough
      )
        return "仅支持所有者在私聊审批卡上确认。";
      const request = await this.source(r.plan.message, actor, r.plan.privateChat);
      if (
        typeof request === "string" ||
        request.sourceHash !== r.plan.requestHash ||
        !(await this.checkCase(parent, actor))
      ) {
        this.proposals.update((rows) => {
          if (rows[id]?.state === "pending") rows[id]!.state = "failed";
          return rows;
        });
        return "专项来源或权限变化，提案已失效。";
      }
    }
    const mode = r.patch || r.grant ? "owner" : r.binding?.confirm;
    const permitted = () => {
      if (r.reviewOwner && (actor !== r.reviewOwner || this.ctx.ownerId?.() !== actor)) return false;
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
      this.source(r.source, parent?.actor ?? r.actor, r.chat),
      click ? undefined : this.native(msg),
      this.ctx.members(r.chat),
    ]);
    if (typeof confirmation === "string") return confirmation;
    if (typeof original === "string" || original.sourceHash !== r.sourceHash ||
        (r.processing && !(await this.processingSource(r)))) {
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
    if (r.binding && (!r.caseId || click?.decision === "confirm")) {
      try {
        if (r.caseId) caseCredential(this.caseItem(r.caseId, r.actor, r.binding.id)!, true);
        else this.preflight(r.binding.id, this.current(r));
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
      if (r.caseId) {
        const live = snapshot[r.caseId];
        if (
          !live?.escalation ||
          live.escalation.active !== id ||
          live.state !== "pending" ||
          live.expires <= Date.now() ||
          !policy.writeEnabled
        )
          return "已处理。";
      }
      const conflict =
        r.key && Object.values(snapshot).some((x) => x.key === r.key && !["pending", "failed"].includes(x.state));
      const live = this.entries(r.chat);
      if (conflict || (live && (r.scopeHash ? this.direct.scope(live,r)!==r.scopeHash : live.grantVersion !== policy.version)) || r.expires <= Date.now()) {
        const error = conflict ? "同一业务操作已有记录，请核实结果。" : "本群授权已变化或提案已过期，请重新发起。";
        r.state = "failed";
        if (!click) r.confirmationMessage = msg.messageId;
        save(error);
        return error;
      }
      if (this.dir && !this.dir.grants.claim(r.chat, id, actor, click?.decision ?? "confirm")) return "已处理。";
      if (!click) r.confirmationMessage = msg.messageId;
      r.confirmedBy = actor;
      if (r.caseId && click?.decision === "continue") {
        const text = "原提案已作废。请直接回复这张卡片，补充需要排查的内容。";
        r.state = "failed";
        this.proposals.update((rows) => {
          delete rows[r.caseId!]!.escalation!.active;
          return rows;
        });
        save(text);
        // This is a private continuation, not a final outcome for the group.
        this.proposals.update((rows) => {
          if (rows[id]!.feedback) rows[id]!.feedback!.privateOnly = true;
          return rows;
        });
        return text;
      }
      if (click?.decision === "cancel") {
        if (r.caseId)
          this.proposals.update((rows) => {
            rows[r.caseId!]!.state = "failed";
            return rows;
          });
        r.state = "failed";
        if (r.reviewOwner) r.declinedAt = Date.now();
        const text = r.reviewOwner ? "负责人未批准本次操作，未执行。" : "已取消，未执行。";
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
    if (click?.decision === "continue") this.dir?.catalog.audit("continue", r.chat, { actor, id });
    else if (click?.decision === "cancel") this.dir?.catalog.audit("cancel", r.chat, { actor, id });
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
      if (r.processing && result.affectedCount !== undefined && result.affectedCount !== r.processing.expectedCount) {
        r.processing.countConflict = true;
        r.state = "unknown";
        const text = "影响数量与审核要求不符，请人工复核。不会重复执行。";
        save(text);
        audit();
        return text;
      }
      if (result.ok === false && result.idempotencyKey === r.key) {
        r.state = "failed";
        save(r.caseId ? "专项操作未提交，请联系所有者复核。" : "操作未提交。" + result.summary);
        audit();
        return r.caseId ? "专项操作未提交，请联系所有者复核。" : "操作未提交。" + result.summary;
      }
      if (
        typeof result.receiptId !== "string" ||
        !result.receiptId ||
        result.idempotencyKey !== r.key ||
        !Number.isSafeInteger(result.affectedCount) ||
        (result.affectedCount as number) < 0 ||
        (r.plan && result.affectedCount !== r.plan.expectedCount)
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

  private async escalate(r: Pending, facts: string[] = [], natural?: FeishuMessage) {
    const id = randomBytes(12).toString("hex");
    const dir = this.dir;
    if (!dir || !this.entries(r.chat) || !this.available(this.current(r), r.actor).size)
      return "本群未授权发起专项排查。";
    const earlier = natural && this.priorQuestion.get(natural);
    const checked = earlier ? await this.source(earlier, r.actor, r.chat) : undefined;
    const prior =
      earlier && checked && typeof checked !== "string"
        ? { source: earlier, hash: checked.sourceHash }
        : undefined;
    this.current(r);
    const rows = this.proposals.read();
    const previous = Object.entries(rows).find(
      ([, p]) => p.chat === r.chat && p.source === r.source && p.escalation,
    );
    if (previous) return "这条消息已经登记，请在原话题继续。";
    if (
      Object.values(rows).filter(
        (p) =>
          p.escalation &&
          p.chat === r.chat &&
          p.actor === r.actor &&
          p.state === "pending" &&
          p.expires > Date.now(),
      ).length >= 5
    )
      return "待处理的升级单已达上限，请先处理已有请求。";
    this.proposals.update((all) => ({
      ...all,
      [id]: { ...r, expires: Date.now() + 30 * 60_000, escalation: {
        facts, prior, summary: caseSummary(prior && checked && typeof checked !== "string" ? checked.body.text : natural?.content ?? ""),
      } },
    }));
    dir.catalog.audit("escalate", r.chat, { id, actor: r.actor });
    if (natural) {
      this.linked.set(natural, id);
      if (r.actor!==this.ctx.ownerId?.() && this.ctx.notifyCase) {
        const sent = await this.direct.alertOwner(id,this.proposals.read()[id]!,"有一笔问题需要技术排查").catch(()=>false);
        dir.catalog.audit(sent?"escalation_notified":"escalation_notice_failed",r.chat,{id});
        if (sent) return "已登记技术排查并通知负责人，后续结果会回复到本话题。";
        return "已登记技术排查，未能核实负责人通知送达。负责人可在本话题回复“我来处理”。";
      }
      return "已登记技术排查，负责人可以引用这条消息回复“我来处理”。";
    }
    return "升级单 " + id + " 已登记，未执行修改。所有者可在原话题回复 /takeover " + id + " 接管排查。";
  }

  private async checkCase(row: Pending, owner: string, details?: { requester?: string; summary?: string }) {
    const info = row.escalation;
    if (
      !this.dir ||
      !info ||
      row.state !== "pending" ||
      row.expires <= Date.now() ||
      !this.ctx.owner(owner) ||
      (info.owner && info.owner !== owner)
    )
      return false;
    const [origin, people, takeover, prior] = await Promise.all([
      this.source(row.source, row.actor, row.chat),
      this.ctx.members(row.chat),
      info.takeover ? this.source(info.takeover.source, owner, row.chat) : undefined,
      info.prior ? this.source(info.prior.source, row.actor, row.chat) : undefined,
    ]);
    if (
      typeof origin === "string" ||
      origin.sourceHash !== row.sourceHash ||
      !people.some((x) => x.id === owner) ||
      !people.some((x) => x.id === row.actor) ||
      !this.ctx.owner(owner) ||
      row.expires <= Date.now()
    )
      return false;
    if (details) {
      details.requester = people.find((x) => x.id === row.actor)?.name;
      details.summary = caseSummary(prior && typeof prior !== "string" ? prior.body.text : origin.body.text);
    }
    if (info.takeover && (!takeover || typeof takeover === "string" || takeover.sourceHash !== info.takeover.hash))
      return false;
    const p = this.policy(row.chat);
    return p && this.version(p) === row.version && this.available(p, row.actor).size > 0
      ? info.prior
        ? prior && typeof prior !== "string" && prior.sourceHash === info.prior.hash
          ? origin.body.text + "\n关联提问：" + prior.body.text
          : false
        : origin.body.text
      : false;
  }

  private caseItem(id: string, owner: string, tool: string) {
    const row = this.proposals.read()[id];
    if (
      !row ||
      row.state !== "pending" ||
      row.expires <= Date.now() ||
      row.escalation?.owner !== owner ||
      !this.ctx.owner(owner)
    )
      return;
    const pin = row.escalation.pins?.[tool];
    if (!pin) return;
    const item = this.dir?.catalog.get(tool);
    const policy = this.policy(row.chat);
    if (
      !item ||
      !policy ||
      pin !== hash([item.epoch, item.digest]) ||
      item.manifest.visibility !== "owner_private" ||
      !item.manifest.environments.includes(policy.environment) ||
      !item.manifest.caseScope?.chats.includes(row.chat) ||
      item.manifest.caseScope.appId !== this.ctx.config().feishu.appId
    )
      return;
    return item;
  }

  private async investigate(
    id: string,
    owner: string,
    question: string,
    request?: { message: string; privateChat: string; requestHash: string },
    propose?: boolean,
  ) {
    const row = this.proposals.read()[id];
    if (!row?.escalation || row.escalation.owner !== owner || !this.ctx.owner(owner))
      return "没有可用的专项会话。";
    const active = row.escalation.active && this.proposals.read()[row.escalation.active];
    if (active && active.state !== "failed") return "已有提案，请先在私聊卡片选择继续排查、取消或核实结果。";
    const key = "case:" + id;
    if (this.busy.has(key) || this.busy.size >= 8) return "本单正在排查，请稍后再试。";
    this.busy.add(key);
    try {
      const untrusted = await this.checkCase(row, owner);
      if (!untrusted) return "来源或权限已变化，请重新发起。";
      const tools = Object.keys(row.escalation.pins ?? {}).flatMap((name) => {
        const item = this.caseItem(id, owner, name);
        if (!item || item.manifest.sideEffects) return [];
        return [
          { id: name, phase: "inspect", schema: item.manifest.inputSchema, description: item.manifest.summary },
        ];
      });
      const results: { id: string; summary: string }[] = [];
      const history = row.escalation.history ?? [];
      const drafting = request && (propose ?? /^提案\s+\S/.test(question));
      const drafts =
        drafting && this.current(row).writeEnabled
          ? Object.keys(row.escalation.pins ?? {}).flatMap((name) => {
              const item = this.caseItem(id, owner, name);
              return item?.manifest.sideEffects
                ? [{ id: name, schema: item.manifest.inputSchema, description: item.manifest.summary }]
                : [];
            })
          : [];
      if (drafting && !drafts.length) return "本群未启用专项写入或没有已审核的专项执行服务。";
      for (let i = 0; i < 4; i++) {
        const prompt = JSON.stringify({
          caseProtocol: 1,
          drafts,
          question,
          untrusted: { clue: untrusted.slice(0, 4000), facts: row.escalation.facts },
          tools,
          history,
          results,
        });
        const out: unknown = JSON.parse(await this.ctx.infer(prompt, true));
        if (
          !isRecord(out) ||
          !(await this.checkCase(row, owner)) ||
          this.proposals.read()[id]?.state !== "pending"
        )
          return "专项排查已失效。";
        if (
          drafting &&
          request &&
          typeof out.draft === "string" &&
          !out.phase &&
          isRecord(out.input) &&
          drafts.some((x) => x.id === out.draft)
        ) {
          return await this.proposeCase(id, row, owner, out.draft, out.input, request);
        }
        if (typeof out.answer === "string" && out.answer.trim() && !out.phase) {
          const answer = out.answer.slice(0, 2000);
          this.proposals.update((all) => {
            const live = all[id]!;
            if (live.state !== "pending" || live.escalation?.owner !== owner || live.expires <= Date.now())
              throw Error("Case expired");
            live.escalation.history = [...history, question, ...results.map((x) => x.summary), answer].slice(-12);
            return all;
          });
          this.dir!.catalog.audit("case_read", row.chat, { id, actor: owner, queries: results.length });
          return "专项排查建议（未执行修改）\n" + answer;
        }
        const name = out.id;
        if (
          typeof name !== "string" ||
          out.phase !== "inspect" ||
          !tools.some((t) => t.id === name) ||
          !isRecord(out.input)
        )
          return "仅允许已审核的专项只读查询。";
        const item = this.caseItem(id, owner, name);
        if (!item || item.manifest.sideEffects) return "专项查询已失效。";
        const result = await this.call(
          {
            ...row,
            actor: owner,
            caseId: id,
            input: out.input,
            binding: { id: name, revision: item.manifest.version, confirm: "none", readOnly: true },
          },
          "inspect",
        );
        if (!(await this.checkCase(row, owner)) || !this.caseItem(id, owner, name)) return "专项排查已失效。";
        results.push({ id: name, summary: result.summary });
      }
      return "本轮只读核查已到上限，请缩小范围后继续。";
    } finally {
      this.busy.delete(key);
    }
  }

  private async proposeCase(
    id: string,
    row: Pending,
    owner: string,
    name: string,
    input: Input,
    request: Pick<NonNullable<Pending["plan"]>, "message" | "privateChat" | "requestHash">,
  ) {
    const p = this.current(row);
    const tool = this.caseItem(id, owner, name);
    const denied = p.deny?.users[owner] ?? [];
    if (
      !tool?.manifest.sideEffects ||
      !p.writeEnabled ||
      !this.ctx.sendPrivateCard ||
      denied.includes("*") ||
      denied.includes(name)
    )
      return "专项执行不可用。";
    const proposalId = hash([id, request.message]).slice(0, 24);
    if (this.proposals.read()[proposalId]) return "该请求已有提案。";
    const pending: Pending = {
      ...row,
      escalation: undefined,
      actor: owner,
      caseId: id,
      input,
      at: Date.now(),
      plan: { ...request, id: proposalId, expectedCount: 0, target: "" },
      binding: { id: name, revision: tool.manifest.version, confirm: "owner" },
    };
    const result = await this.call(pending, "preview");
    const preview = casePreview(result, p.environment, tool.manifest.displayName, input);
    if (!preview || !(await this.checkCase(row, owner))) return "没有取得可核实的完整预览，未执行。";
    this.current(pending);
    pending.frozen = preview.freezeHash;
    pending.key = hash([p.environment, name, preview.targetRef, preview.freezeHash]);
    pending.plan = { ...request, id: proposalId, expectedCount: preview.expectedCount, target: preview.targetRef };
    pending.expires = Math.min(
      row.expires,
      Date.now() + 1000 * Math.min(tool.manifest.proposalTtlSec, preview.expiresInSec),
    );
    const token = randomBytes(24).toString("hex");
    pending.previewHash = hash(preview.text);
    const sent = await this.ctx.sendPrivateCard(owner, preview.text, {
      kind: "group_proposal",
      proposalId,
      token,
      canContinue: true,
      view: { kind: "approval", deadline: pending.expires, hint: "仅本单有效，继续排查将作废此方案",
        fields: [["操作环境", p.environment], ["预计影响", String(preview.expectedCount)]],
        summary: tool.manifest.displayName,
        sections: [["审批内容", tool.manifest.displayName + "\n目标 " + preview.targetRef],
          ["完整参数", JSON.stringify(input)], ["操作内容", String(result.privatePreview)],
          ["回查方案", String(result.verifyPlan)], ["回退方案", String(result.rollbackPlan)]] },
    });
    if (!sent.messageId || !Number.isFinite(sent.displayedThrough) || sent.displayedThrough <= 0)
      return "无法核实私聊卡片送达。";
    pending.displayed = pending.privateThrough = sent.displayedThrough;
    pending.cards = { [sent.messageId]: { actor: owner, tokenHash: hash(token) } };
    this.current(pending);
    this.proposals.update((rows) => {
      const parent = rows[id];
      if (
        parent?.state !== "pending" ||
        !parent.escalation ||
        parent.escalation.owner !== owner ||
        rows[proposalId] ||
        (parent.escalation.active && rows[parent.escalation.active]?.state !== "failed") ||
        pending.expires <= Date.now()
      )
        throw Error("Stale case");
      parent.escalation.active = proposalId;
      rows[proposalId] = pending;
      return rows;
    });
    this.dir!.catalog.audit("case_preview", row.chat, { id, proposalId, actor: owner, tool: name });
    return "已发送单次审批卡，请核对后操作。";
  }

  private draftFor(id: string, owner: string) {
    const row = this.proposals.read()[id];
    if (
      !this.dir ||
      row?.state !== "verified" ||
      row.escalation?.owner !== owner ||
      !row.experience ||
      !this.ctx.owner(owner) ||
      this.dir.grants.appId !== this.ctx.config().feishu.appId
    )
      return "只能为本人已完成的专项排查生成草稿。";
    try {
      const draft = scaffoldCase(this.dir, this.ctx.dataDir, row.experience.signature);
      return "已在本机创建草稿 " + draft.id + "，尚未审核、上架或授权。";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        return "这份经验已有草稿目录，请在本机核对，未覆盖原文件。";
      throw error;
    }
  }

  private async promptChoice(request: Pending, ids: string[], intent: ChoiceAction) {
    if (!this.dir || !this.ctx.chooseCase || !this.ctx.owner(request.actor)) return "请引用需要处理的那条消息。";
    const rows = this.proposals.read();
    const options: Record<string, string> = {};
    const button = (label: string, id: string): ChoiceButton => {
      const token = randomBytes(24).toString("hex");
      options[hash(token)] = id;
      return { label, value: { kind: "case_choice", token } };
    };
    const choices = ids.slice(0, 4).map((id, i) => {
      const time = new Date(rows[id]!.at).toLocaleString("zh-CN", { hour12: false });
      const summary = intent === "takeover" ? rows[id]!.escalation?.summary : undefined;
      return button((intent === "scaffold_draft" ? "生成草稿 · " : "选择 " + (i + 1) + " · ") + time +
        (summary ? " · " + summary.slice(0, 30) : ""), id);
    });
    if (ids.length > 4) choices.push(button("下一页", "next"));
    const heading = {
      takeover: "请选择要接管的事项",
      investigate: "请选择要继续排查的事项",
      propose_fix: "请选择要拟定方案的事项，选择不会执行修改",
      scaffold_draft: "确认在本机生成草稿？不会自动上架或授权。",
    }[intent];
    const sent = await this.ctx.chooseCase(request.actor, heading, choices,
      { kind: "choice", deadline: request.expires, hint: "仅本人可选" });
    if (!sent?.messageId || !sent.chatId || !this.ctx.owner(request.actor))
      return "无法确认选择卡送达，请稍后再试。";
    const key = hash([sent.messageId, request.actor]).slice(0, 24);
    this.proposals.update((all) => {
      if (all[key]) throw Error("Duplicate selection");
      all[key] = {
        ...request,
        selector: { intent, ...sent, options, more: ids.slice(4), privateChat: sent.chatId },
      };
      return all;
    });
    return "请在私聊卡片中选择对应事项。";
  }

  private async selectCase(event: CardClick, token: unknown): Promise<Outcome | undefined> {
    if (
      !this.dir ||
      typeof token !== "string" ||
      !this.ctx.owner(event.actor) ||
      this.ctx.config().feishu.appId !== this.dir.grants.appId
    )
      return;
    const key = hash([event.messageId, event.actor]).slice(0, 24);
    const request = this.proposals.read()[key],
      selector = request?.selector;
    if (
      !request ||
      !selector ||
      request.actor !== event.actor ||
      selector.privateChat !== event.chatId ||
      selector.messageId !== event.messageId ||
      request.state !== "pending" ||
      request.expires <= Date.now()
    )
      return;
    const id = selector.options[hash(token)];
    if (!id) return;
    const source = await this.source(request.source, event.actor, request.chat);
    if (!this.ctx.owner(event.actor)) return;
    const claimed = this.dir.grants.transaction(() => {
      const rows = this.proposals.read(),
        row = rows[key];
      if (
        row?.state !== "pending" ||
        row.expires <= Date.now() ||
        !this.dir!.grants.claim(row.chat, key, event.actor, "select")
      )
        return false;
      row.state = "verified";
      this.proposals.write(rows);
      return true;
    });
    if (!claimed) return;
    const result = (text: string): Outcome => ({
      text,
      proposalId: key,
      private: true,
      privateOnly: true,
      ids: [event.messageId],
      source: request.source,
      thread: false,
    });
    if (typeof source === "string" || source.sourceHash !== request.sourceHash)
      return result("原消息已失效，请重新发起。");
    if (id === "next") return result(await this.promptChoice(request, selector.more, selector.intent));
    const row = this.proposals.read()[id];
    if (!row?.escalation) return result("原事项已失效。");
    if (selector.intent === "takeover") {
      if (row.chat !== request.chat || (row.topic !== request.topic && request.topic !== request.source) ||
          row.version !== request.version)
        return result("该事项已失效。");
      return result(await this.takeover({ ...request, topic: row.topic }, "/takeover " + id));
    }
    if (row.escalation.owner !== event.actor || request.chat !== event.chatId)
      return result("仅限本人在原私聊选择。");
    if (selector.intent === "scaffold_draft") return result(this.draftFor(id, event.actor));
    this.link(id, event.messageId);
    return result(
      await this.investigate(
        id,
        event.actor,
        source.body.text.trim(),
        {
          message: request.source,
          privateChat: request.chat,
          requestHash: request.sourceHash,
        },
        selector.intent === "propose_fix",
      ),
    );
  }

  private async privateCase(m: FeishuMessage, intent?: Intent) {
    if (
      m.chatType !== "p2p" ||
      m.senderKind !== "user" ||
      !this.ctx.owner(m.senderId) ||
      m.rawContentType !== "text"
    )
      return "请所有者本人在私聊中使用纯文字。";
    const event = isRecord(m.raw) && m.raw.message;
    const current = await this.source(m.messageId, m.senderId, m.chatId);
    if (
      typeof current === "string" ||
      !isRecord(event) ||
      hash(nativeBody(event.content, event.mentions)) !== hash(current.body)
    )
      return unavailable;
    if (intent) {
      const ids = caseOptions(this.proposals.read(), m, m.messageId, intent === "scaffold_draft");
      if (!ids.length) return "没有找到可用的对应事项，请引用原私聊消息。";
      if (intent !== "investigate" && intent !== "propose_fix" && intent !== "scaffold_draft")
        return "请说明要继续核查的内容，或告诉我需要拟定什么方案。";
      const question = current.body.text.trim();
      if (!question || question.length > 2000) return "请简要说明本次排查要求。";
      if (ids.length > 1 || intent === "scaffold_draft") {
        const now = Date.now();
        return this.promptChoice(
          {
            at: now,
            actor: m.senderId,
            chat: m.chatId,
            topic: m.messageId,
            source: m.messageId,
            sourceHash: current.sourceHash,
            version: "",
            expires: now + 300_000,
            previewHash: "",
            state: "pending",
          },
          ids,
          intent,
        );
      }
      this.linked.set(m, ids[0]!);
      return this.investigate(
        ids[0]!,
        m.senderId,
        question,
        { message: m.messageId, privateChat: m.chatId, requestHash: current.sourceHash },
        intent === "propose_fix",
      );
    }
    const cmd = /^\/case\s+([a-f0-9]{24})\s+([\s\S]{1,2000})$/i.exec(current.body.text.trim());
    if (!cmd) return "请使用 /case 升级单编号 排查要求。";
    if (/^(生成草稿|沉淀为能力包草稿)$/.test(cmd[2]!.trim())) return this.draftFor(cmd[1]!, m.senderId);
    return this.investigate(cmd[1]!, m.senderId, cmd[2]!, {
      message: m.messageId,
      privateChat: m.chatId,
      requestHash: current.sourceHash,
    });
  }

  private currentGroupStatus(m: FeishuMessage, topic: string) {
    const source = this.priorQuestion.get(m) ?? m.replyToMessageId ?? topic;
    const state = this.caseAssignment(m.chatId, [source, topic]);
    switch (state) {
      case "unknown": case "verifying": case "delivery":
        return "原操作仍需核对回执，请勿重复提交。";
      case "approval": case "access": case "accessPrivate": case "requester":
        return "这笔请求已有确认卡，等待指定确认人处理。";
      case "executing": case "inspecting": case "active":
        return "原请求正在跟进中，无需重复提交。";
      case "closed": return "这笔请求已有处理记录，请查看原消息下的反馈。";
      default: return "这条消息没有待接管的技术排查单。未执行任何操作。";
    }
  }

  private async takeover(r: Pending, text: string, message?: FeishuMessage) {
    if (!this.ctx.owner(r.actor)) return "只有所有者本人可接管。";
    const cmd = /^\/takeover(?:\s+([a-f0-9]{24}))?$/i.exec(text);
    if (!cmd && !/^(这笔我来查|这单我来查|深入排查一下|允许按方案处理)[。！! ]*$/.test(text))
      return "请在原话题使用 /takeover 升级单编号。";
    const rows = this.proposals.read();
    const targets = message ? caseOptions(rows, message, r.topic) : undefined;
    const frozen = message && this.candidates.get(message);
    if (frozen && (frozen.length !== targets?.length || frozen.some((id) => !targets.includes(id))))
      return "待接管事项已变化，请引用要处理的那条消息。";
    const matches = Object.entries(rows).filter(
      ([id, x]) =>
        x.escalation &&
        (targets ? targets.includes(id) : x.topic === r.topic) &&
        x.chat === r.chat &&
        x.state === "pending" &&
        x.expires > Date.now() &&
        (!cmd?.[1] || cmd[1] === id),
    );
    if (frozen) matches.sort(([a], [b]) => frozen.indexOf(a) - frozen.indexOf(b));
    if (matches.length > 1 && this.ctx.chooseCase)
      return this.promptChoice(
        r,
        matches.map(([id]) => id),
        "takeover",
      );
    if (!matches.length) return message ? this.currentGroupStatus(message, r.topic) : "未找到对应的待接管排查单。";
    if (matches.length !== 1) return "有多笔待接管的排查，请引用对应消息或指定排查单编号。";
    if (!this.ctx.notifyCase && !this.ctx.privatePreview) return "接管通知渠道暂时不可用，未变更负责人。";
    const [id, row] = matches[0]!;
    if (row.escalation!.owner) return "该升级单已被接管。";
    const details: { requester?: string; summary?: string } = {};
    const untrusted = await this.checkCase(row, r.actor, details);
    if (!untrusted) return "原消息、成员或群权限已变化，未接管。";
    const policy = this.current(r);
    const pins = Object.fromEntries(
      this.dir!.catalog.list().flatMap(({ item }) => {
        const m = item?.manifest;
        if (
          !item ||
          !m ||
          m.visibility !== "owner_private" ||
          m.caseScope?.appId !== this.ctx.config().feishu.appId ||
          !m.caseScope.chats.includes(r.chat) ||
          !m.environments.includes(policy.environment)
        )
          return [];
        return [[m.id, hash([item.epoch, item.digest])]];
      }),
    );
    const handoff = Object.keys(pins).length === 0 ? this.ctx.handoffToOwnerAgent : undefined;
    this.proposals.update((all) => {
      const live = all[id]!;
      if (live.state !== "pending" || live.escalation?.owner || live.expires <= Date.now())
        throw Error("Case changed");
      live.escalation = {
        ...live.escalation!,
        owner: r.actor,
        pins,
        ...(handoff ? { handoff: "owner_agent" as const } : {}),
        takeover: { source: r.source, hash: r.sourceHash },
      };
      return all;
    });
    this.dir!.catalog.audit("takeover_requested", r.chat, { id, actor: r.actor });
    let sent;
    let label = "";
    let group: string | undefined;
    let requester: string | undefined;
    try {
      const name = await this.ctx.chatName?.(row.chat);
      const clean = (value: string) => value.replace(/[\r\n<>]/g, " ").slice(0, 60);
      group = clean(name || "原群");
      requester = clean(details.requester || "原提问人");
      label = group + " · " + requester + "\n问题摘要：" + details.summary;
      sent = await this.notifyCase(
        id,
        r.actor,
        "已接管 · " + label + "\n" + (handoff
          ? "正在只读排查。需要反馈时可以说“拟一条群回复”，核对私聊卡片后再发送。"
          : "尚未执行修改。可以直接回复排查要求，或说“给我出个修复方案”。"),
        "takeover",
      );
      if (message) this.linked.set(message, id);
    } catch {
      this.proposals.update((all) => {
        const live = all[id]!;
        if (live.escalation?.takeover?.source === r.source)
          live.escalation = {
            facts: live.escalation.facts,
            summary: live.escalation.summary,
            links: live.escalation.links,
            prior: live.escalation.prior,
          };
        return all;
      });
      this.dir!.catalog.audit("takeover_reverted", r.chat, { id, actor: r.actor });
      return "私聊通知未送达，请稍后重新接管。";
    }
    this.dir!.catalog.audit("takeover", r.chat, { id, actor: r.actor });
    if (handoff) {
      try {
        const live = this.proposals.read()[id];
        if (!sent?.chatId || !sent.messageId || live?.escalation?.handoff !== "owner_agent" ||
            live.escalation.takeover?.source !== r.source || (await this.checkCase(live, r.actor)) !== untrusted)
          throw Error("Unverified case handoff");
        const notice = { chatId: sent.chatId, messageId: sent.messageId, label, group, requester };
        this.proposals.update((all) => {
          const current = all[id]!;
          if (current.state !== "pending" || current.escalation?.owner !== r.actor) throw Error("Case changed");
          current.escalation.notice = notice;
          return all;
        });
        await handoff({
          owner: r.actor,
          privateChatId: sent.chatId,
          replyToMessageId: sent.messageId,
          caseId: id,
          groupChatId: row.chat,
          untrustedContext: untrusted,
          facts: live.escalation.facts,
        });
      } catch {
        this.dir!.catalog.audit("takeover_handoff_failed", r.chat, { id, actor: r.actor });
        return "所有者已接管，未能确认自动排查已启动。请所有者在私聊中核对并继续排查。";
      }
    } else if (Object.keys(pins).length) {
      try {
        const answer = await this.investigate(id, r.actor, "核查当前升级单并说明已知证据与未核实项");
        await this.notifyCase(id, r.actor, answer, "read");
      } catch {
        return "已接管，专项核查暂未完成，请所有者在私聊中继续。";
      }
    }
    return "负责人已接管此单，尚未执行修改。";
  }

  private readonly topics = new WeakMap<FeishuMessage, string>();
  async answer(m: FeishuMessage, topic: string) {
    if (m.chatType === "group") this.topics.set(m, topic);
    const temporary = temporaryIntent.test(m.content);
    if (temporary && (m.chatType !== "group" || m.senderKind !== "user" ||
        !this.ctx.owner(m.senderId) || !this.dir || !this.policy(m.chatId))) return "临时授权仅限所有者本人在已纳管群中操作。";
    const intent = this.routed.get(m);
    if (intent && m.chatType === "p2p") return this.privateCase(m, intent);
    if (intent && (!this.ctx.owner(m.senderId) || m.senderKind !== "user")) return "无法核实发起人。";
    if (/^\/case(?:\s|$)/i.test(m.content.trim())) return this.privateCase(m);
    const special = !!intent || caseCommand.test(m.content.trim());
    const explicit = groupRun.test(m.content.trim());
    if (explicit && (m.chatType !== "group" || m.senderKind !== "user" || !this.ctx.owner(m.senderId)))
      return "/group-run 仅供所有者本人在群中使用。";
    if (
      !special &&
      !explicit &&
      this.dir &&
      this.ctx.owner(m.senderId) &&
      m.senderKind === "user" &&
      catalogQuestion(m.content)
    )
      return this.dir.describe(m.chatType === "p2p");
    const canInitialize =
      !special &&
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
    if (temporary) return this.temporaryRequest(m, r, native.text, members);
    if (intent === "takeover") return this.takeover(r, "/takeover", m);
    if (intent === "escalate") return this.escalate(r, [], m);
    if (intent && intent !== "group_run") {
      const cases = caseOptions(this.proposals.read(), m, topic);
      if (cases.length) return "当前有待接管的技术排查。你要接手这次排查吗？";
      return this.currentGroupStatus(m, topic);
    }
    if (special && !intent) {
      if (!caseCommand.test(native.text)) return "请核对原始指令。";
      if (/^\/escalate(?:\s|$)/i.test(native.text)) {
        if (!/^\/escalate\s+\S/i.test(native.text)) return "请提供需要排查的问题。";
        return this.escalate(r);
      }
      return this.takeover(r, native.text, m.replyToMessageId && !native.text.startsWith("/") ? m : undefined);
    }
    if (
      !special &&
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
              (snapshot.get(b.id)?.manifest.displayName ?? b.id) +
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
    const grant = this.entries(r.chat);
    const profile = grant?.agents?.[r.actor];
    const forms = grant && m.mentionedBot && this.ctx.ownerId?.() && this.ctx.chooseCase && this.ctx.deliver
      ? (grant.requestableReads ?? []).flatMap(pin=>{
          const tool=this.direct.policy(grant,r.actor,pin.capabilityId);
          return tool?.read==="ask_owner" ? [tool.item] : [];
        }) : [];
    if (profile && !allowed.size && !forms.length) return "当前助手没有有效工具，请联系负责人核对授权和审核版本。";
    if ((explicit || intent === "group_run") && !allowed.size)
      return "你在本群没有可用的受控能力，不会调用个人 Agent。";
    if (!intent && !explicit && (text === "/my-access" || /查看.*权限|谁能|权限配置/.test(text))) {
      if (this.ctx.owner(r.actor) && text !== "/my-access") {
        const visible = this.visibility(p);
        return [
          "本群写入" + (p.writeEnabled ? "开启" : "关闭"),
          ...[...members].map(
            ([id, name]) => name + " · " + ([...this.available(p, id, visible).keys()].join("、") || "无"),
          ),
        ].join("\n");
      }
      if (profile) {
        const names = [...allowed].map(([id, binding]) =>
          (this.dir!.catalog.get(id)?.manifest.displayName ?? id) +
          ((binding as Binding).readOnly ? "（只读）" : binding.confirm === "owner" ? "（负责人确认）" : "（本人确认）"));
        return profile.name + " · " + names.join("、");
      }
      return "本群当前可用能力 " + ([...allowed.keys()].join("、") || "无");
    }
    if (
      !this.entries(r.chat) &&
      (!p.reviewedDigest || p.reviewedDigest !== groupReviewDigest(this.ctx.config(), this.ctx.dataDir, p))
    )
      return "群能力配置尚未审核或已发生变化，请联系所有者重新核对。";
    if (
      !intent &&
      !explicit &&
      policyIntent(text) &&
      (this.ctx.owner(r.actor) || text.startsWith("/") || !this.entries(r.chat))
    )
      return this.ctx.owner(r.actor) ? this.patch(m, p, r, members) : "只有所有者可以调整群授权。";
    if (text.startsWith("/")) return "本群已启用群策略，请直接描述业务问题。";
    const scope = hash([this.ctx.config().feishu.appId, r.chat, r.topic, r.actor, r.version]);
    if (this.busy.has(scope) || this.busy.size >= 8) return "当前有请求正在处理，请稍后重试。";
    this.busy.add(scope);
    this.inspecting.set(scope,{chat:r.chat,topic,source:r.source});
    try {
      const defs = this.tools(p);
      const packages = this.packages(p);
      let offer: InspectionOffer | undefined;
      if (requestProcessing.test(native.text) && this.entries(r.chat)) {
        const reply = m.replyToMessageId;
        const found = reply && this.inspections.get(reply);
        if (!reply || reply !== native.parent || !found || found.scope !== scope ||
            found.expires <= Date.now() || !packages.get(found.operation)?.manifest.processingRequest ||
            (allowed.get(found.operation) as Binding | undefined)?.readOnly !== false)
          return "请先本人核查，再在有效期内引用对应核查结果回复「申请处理」。";
        // The native reference is consumed before I/O. No model can choose or change this input.
        this.inspections.delete(reply);
        offer = found;
        r.processing = { ...found.proof, reply };
        r.expires = Math.min(r.expires, found.expires);
      }
      const tools = [...allowed].flatMap(([id, b]) =>
        defs[id]!.supportedPhases.filter(
          (phase) => phase === "inspect" || (phase === "preview" && !(b as Binding).readOnly &&
            (!packages.get(id)?.manifest.processingRequest || offer?.operation === id)),
        ).map((phase) => ({ id, phase, schema: defs[id]!.inputSchema,
          ...(profile ? { purpose: packages.get(id)!.manifest.summary } : {}),
          ...(packages.get(id)?.manifest.processingRequest?.start==="message" ? {directProcess:true}
            : packages.get(id)?.manifest.processingRequest ? {twoStepRequest:true} : {}) })),
      );
      const previous = this.history.get(scope);
      const history = previous && Date.now() - previous.at < 1800000 ? previous.turns : [];
      const results: Input[] = [];
      const inspected = new Set<string>();
      const prompts = this.entries(r.chat)
        ? [...packages].filter(([id]) => allowed.has(id)).map(([id, item]) =>
            profile ? { tool: id, skill: item.skill } : item.skill)
        : skills(this.ctx.dataDir, p)
            .filter((s) => !s.capabilities.length || s.capabilities.some((id) => allowed.has(id)))
            .map((s) => s.prompt);
      const infer = (prompt: string) => profile ? this.ctx.infer(prompt, false, profile.model) : this.ctx.infer(prompt);
      for (let step = 0; step < (profile ? 8 : 4); step++) {
        if (profile && r.expires <= Date.now()) return "本轮核查超时，请重新发起。";
        const output = offer ? JSON.stringify({
          id: offer.operation, phase: step ? "preview" : "inspect", input: offer.input,
        }) : await infer(
          JSON.stringify({
            groupProtocol: 2,
            ...(profile ? { assistant: {name:profile.name} } : {}),
            requestableReads:forms.map(({manifest:m})=>({id:m.id,name:m.displayName,schema:m.inputSchema})),
            canEscalate: !!this.entries(r.chat) && !!allowed.size,
            prompts,
            tools,
            history,
            question: text.slice(0, 16000),
            results,
          }),
        );
        if (profile && r.expires <= Date.now()) return "本轮核查超时，请重新发起。";
        this.current(r);
        if (!(await this.ctx.members(r.chat)).some((x) => x.id === r.actor)) return "成员身份已变化。";
        this.current(r);
        const intent: unknown = JSON.parse(output);
        if (!isRecord(intent)) throw Error("invalid intent");
        if (parseIntent(intent) === "escalate" && this.entries(r.chat))
          return this.escalate(
            r,
            results.map((x) => String(x.summary)),
            m,
          );
        if (typeof intent.answer === "string" && intent.answer.trim()) {
          // Don't store hidden model text as a previous reply. An inference is never an execution receipt.
          const reply = results.length ? [...new Set(results.map(x => x.summary))].join("\n") : intent.answer;
          if (profile && !results.length && (enforceOutputGate(caseGate, reply).blocked ||
              [...packages].some(([id, item]) => allowed.has(id) && enforceOutputGate(item.manifest, reply).blocked)))
            return "回复含受限内容，请联系负责人核实。";
          if (this.history.size >= 200) this.history.delete(this.history.keys().next().value!);
          this.history.set(scope, {
            at: Date.now(),
            turns: [...history, text.slice(0, 2000), (profile ? reply : intent.answer).slice(0, 2000)].slice(-6),
          });
          return profile ? reply : results.length ? results.map((x) => x.summary).join("\n") : intent.answer;
        }
        const form = forms.find(x => x.manifest.id === intent.id);
        if (!offer && isRecord(intent.input) && typeof intent.id==="string" && (form || allowed.has(intent.id)) &&
            !matchesRoles(form??packages.get(intent.id),intent.input,native.text))return clarifyRoles;
        if (form && intent.phase === "request_access" && isRecord(intent.input))
          return await this.direct.requestReadAccess(m,r,form,intent.input);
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
        const request: Pending = { ...r, binding: b, input: intent.input };
        const manifest = packages.get(b.id)?.manifest;
        const requiredRequest = manifest?.processingRequest;
        if (offer && !(await this.processingSource(request))) return "核查来源或有效期已改变，请重新核查。";
        if (intent.phase === "inspect" && inspected.has(hash([b.id, intent.input])))
          return results.map((x) => x.summary).join("\n");
        let result = await this.call(request, intent.phase as GroupPhase);
        if (!(await this.ctx.members(r.chat)).some((x) => x.id === r.actor)) return "成员身份已变化。";
        this.current(r);
        if (intent.phase === "inspect") {
          if (result.status === "escalate" && this.entries(r.chat))
            return result.summary + "\n" + (await this.escalate(r, [result.summary], m));
          if (result.status !== "ready") return result.summary;
          if (requiredRequest?.start === "message") {
            // The classifier can propose a preview, never authorize the write.
            if (intent.process !== true || /只查|仅查|只问|只(?:需|要)?核查|仅核查|(?:不(?:要|用|必)|暂不|别)(?:再|帮我|帮忙|直接|去|做|进行)?(?:改|动|处理|修|同步|操作|执行|提交)/.test(native.text))
              return result.summary;
            if (!p.writeEnabled) return result.summary + "\n本群已暂停写入，未执行。";
            const exceptional = (b as Binding).readOnly === true;
            const tool=this.direct.policy(grant!,r.actor,b.id);
            if (!tool?.writeBinding || (exceptional && !tool.isOwnerException))
              return result.summary + "\n你只有查询权限，未执行。";
            const conflict = this.direct.conflict(request,b.id,false);
            if (conflict) return conflict;
            const ttl = result.expiresInSec ?? 300;
            if (typeof result.targetRef !== "string" || !result.targetRef.trim() || result.targetRef.length>512 ||
                typeof ttl!=="number" || !Number.isSafeInteger(ttl) || ttl<1)
              return "处理对象或时限无法核实，未建立提案。";
            const proof = {question:r.source,questionHash:r.sourceHash,objectHash:hash([b.id,intent.input]),
              expectedCount:requiredRequest.expectedCount,target:result.targetRef,direct:true as const, ownerException:exceptional ? true as const : undefined};
            request.processing={...proof,reply:r.source};
            request.expires=Math.min(r.expires,Date.now()+1000*Math.min(ttl,b.proposalTtlSec??300));
            offer={operation:b.id,input:intent.input,expires:request.expires,scope,proof};
            if (exceptional) request.binding = {...b,confirm:"owner",readOnly:false,proposalTtlSec:tool.writeBinding.proposalTtlSec};
            request.expires=Math.min(request.expires,Date.now()+1000*Math.min(300,tool.writeBinding.proposalTtlSec));
            request.scopeHash=this.direct.scope(grant!,request);
            if (request.binding!.confirm==="owner") {
              request.reviewOwner=this.ctx.ownerId?.();
              if (!request.reviewOwner || !this.ctx.owner(request.reviewOwner) || !members.has(request.reviewOwner))
                return "负责人身份无法核实，未执行。";
            }
            if (!(await this.processingSource(request))) return "原请求已变化，未执行。";
            result=await this.call(request,"preview");
            if (!(await this.ctx.members(r.chat)).some(x=>x.id===r.actor)) return "成员身份已变化。";
            this.current(request);
          } else {
          if (requiredRequest && (b as Binding).readOnly === false) {
            if (typeof result.targetRef !== "string" || !result.targetRef.trim() || result.targetRef.length > 512 ||
                (offer && result.targetRef !== offer.proof.target))
              return "处理对象无法核实或已变化，请重新核查。";
            if (!offer) {
              if (result.expiresInSec !== undefined && (!Number.isSafeInteger(result.expiresInSec) ||
                (result.expiresInSec as number) < 1)) return "核查结果已失效，请重新核查。";
              const ttl = result.expiresInSec === undefined ? 300 : Number(result.expiresInSec);
              const expires = Math.min(r.expires, r.at + 1000 * Math.min(b.proposalTtlSec ?? 300, ttl));
              if (expires <= Date.now()) return result.summary;
              const summary = result.summary + "\n如需处理「" + packages.get(b.id)!.manifest.displayName +
                "」，请本人在 " + Math.ceil((expires - Date.now()) / 1000) + " 秒内引用本条回复「申请处理」。仍需私聊确认。";
              this.offered.set(m, { scope, operation: b.id, input: intent.input, expires, summaryHash: hash(summary),
                proof: { question: r.source, questionHash: r.sourceHash, objectHash: hash([b.id, intent.input]),
                  expectedCount: requiredRequest.expectedCount, target: result.targetRef } });
              return summary;
            }
          }
          inspected.add(hash([b.id, intent.input]));
          results.push({ id: b.id, summary: result.summary });
          continue;
          }
        }
        if (result.privateOnly!==undefined && result.privateOnly!==false &&
            (!request.processing?.direct || result.status!=="ready"))
          return "无法确认本次私聊预览，未执行。";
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
        if (requiredRequest && (!offer || result.targetRef !== offer.proof.target ||
            result.expectedCount !== requiredRequest.expectedCount || !Number.isSafeInteger(result.expiresInSec) ||
            !(await this.processingSource(request))))
          return "处理对象、预计影响或来源已变化，请重新核查。";
        request.expires = Math.min(request.expires, offer?.expires ?? Infinity,
          Date.now() + 1000 * Math.min(b.proposalTtlSec ?? 300, result.expiresInSec));
        if (grant && !request.scopeHash) request.scopeHash=this.direct.scope(grant,request);
        request.frozen = result.freezeHash;
        request.key = hash([p.environment, b.id, result.targetRef, result.freezeHash]);
        if (request.processing?.direct)
          return await this.direct.stageDirect(m,request,result,manifest!.displayName,!!defs[b.id]!.privatePreview,members);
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
              this.packages(p).get(b.id)?.manifest.displayName ?? b.id,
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
                  view: { kind: "approval", deadline: request.expires, hint: "仅指定确认人可操作，请勿转发",
                    fields: [["操作环境", p.environment], ["操作", this.packages(p).get(b.id)?.manifest.displayName ?? b.id]],
                    sections: [["完整操作", result.privatePreview]] },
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
            : [
                p.environment,
                this.packages(p).get(b.id)?.manifest.displayName ?? b.id,
                result.summary,
                "由" + approver + "确认",
              ].join("\n"),
        );
      }
      return "核查步骤超限，未执行写入。";
    } finally {
      this.inspecting.delete(scope);
      this.busy.delete(scope);
    }
  }
}
