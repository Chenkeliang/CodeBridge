import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { JsonMapStore, type AppConfig } from "@codebridge/core";
import type { FeishuMessage } from "@codebridge/channel-feishu";
import type { RunnerClient } from "@codebridge/runner-client";
import { SdkMcpClientFactory, type McpServerRegistry } from "@codebridge/mcp-runtime";
import type { PolicyEngine } from "@codebridge/policy";
import type { AgentTaskService } from "./agent-tasks.js";

type Grant = NonNullable<NonNullable<AppConfig["access"]>["feishuGrants"]>[number];
type Pending = {
  actor: string; chat: string; topic: string; source: string; requestHash: string;
  grant: Grant; target: string; expires: number; taskVersion?: number; state: "pending" | "executing" | "unknown" | "done";
  displayedThrough?: number; previewHash: string;
};

function proposalKey(chat: string, source: string, actor: string) {
  return createHash("sha256").update(JSON.stringify([chat, source, actor])).digest("hex").slice(0, 24);
}

function sourceHash(message: FeishuMessage) {
  const version = (message.raw as { update_time?: string } | undefined)?.update_time;
  return createHash("sha256").update(JSON.stringify([message.content, version])).digest("hex");
}

function matchesNativeCommand(source: FeishuMessage, message: FeishuMessage): boolean {
  const raw = source.raw as { deleted?: boolean; updated?: boolean; msg_type?: string; body?: { content?: string } } | undefined;
  if (raw?.deleted || raw?.updated || raw?.msg_type && raw.msg_type !== "text") return false;
  if (source.messageId !== message.messageId || source.chatId !== message.chatId || source.senderId !== message.senderId) return false;
  const body = raw?.body?.content;
  if (body) {
    const incoming = (message.raw as { message?: { content?: string } } | undefined)?.message?.content;
    if (!incoming || JSON.parse(incoming).text !== JSON.parse(body).text) return false;
    const text = JSON.parse(body).text as string;
    return text.trim().replace(/^@_user_\d+\s+/u, "").trim() === message.content.trim();
  }
  return source.content.trim() === message.content.trim();
}

export function feishuRole(config: AppConfig, id: string, boundOwner: (id: string) => boolean) {
  if (!/^ou_[A-Za-z0-9_]+$/.test(id)) return "member";
  const access = config.access;
  if (access?.superAdmin ? access.superAdmin === id : boundOwner(id) && access?.admins?.includes(id)) return "owner";
  return access?.admins?.includes(id) ? "admin" : "member";
}

/** No Agent session, local tools, general-purpose command runner or personal history for collaborators. */
export class FeishuCollaboration {
  private readonly proposals: JsonMapStore<Pending>;
  private readonly busy = new Set<string>();
  private readonly history = new Map<string, { at: number; messages: string[] }>();

  constructor(private readonly options: {
    dataDir: string;
    config: () => AppConfig;
    isOwner: (id: string) => boolean;
    runner: Pick<RunnerClient, "run">;
    registry: McpServerRegistry;
    policy: PolicyEngine;
    tasks: () => AgentTaskService;
    readSource: (id: string) => Promise<FeishuMessage | undefined>;
  }) {
    this.proposals = new JsonMapStore(path.join(options.dataDir, "feishu-action-receipts.json"));
  }

  private grants(chat: string, actor: string): Grant[] {
    const config = this.options.config();
    if (config.access?.allowedChats?.length && !config.access.allowedChats.includes(chat)
      || config.feishu.policy?.groupAllowlist?.length && !config.feishu.policy.groupAllowlist.includes(chat)) return [];
    const role = feishuRole(config, actor, this.options.isOwner);
    return (config.access?.feishuGrants ?? []).filter(g => g.chatId === chat &&
      (g.userId === undefined ? g.action === "query" : g.userId === actor && (g.action === "query" || role !== "member")));
  }

  recordReply(message: FeishuMessage, sent: { messageId: string; displayedThrough?: number }, reply: string): void {
    if (!/^\/action\s/u.test(message.content.trim()) || !sent.displayedThrough) return;
    const key = proposalKey(message.chatId, message.messageId, message.senderId);
    const pending = this.proposals.read()[key];
    if (!pending || pending.state !== "pending" || pending.displayedThrough
      || pending.previewHash !== createHash("sha256").update(reply).digest("hex")) return;
    this.proposals.update(all => ({ ...all, [key]: { ...pending, displayedThrough: sent.displayedThrough } }));
  }

  async answer(message: FeishuMessage, topicId?: string): Promise<string> {
    const { chatId: chat, senderId: actor, messageId: source } = message;
    const topic = topicId ?? source;
    const text = message.content.trim();
    if (message.senderKind !== "user" && message.senderKind !== "bot") return "无法核实发送者，请用本人账号重新发送。";
    const human = message.senderKind === "user";
    const grants = human ? this.grants(chat, actor) : [];
    const [command, ...args] = text.split(/\s+/u);
    if (command === "/my-access" || command === "/help" || command === "/commands") {
      const role = human ? feishuRole(this.options.config(), actor, this.options.isOwner) : "member";
      return [`当前身份为${{ owner: "超级管理员", admin: "管理员", member: "协作成员" }[role]}。可直接提问。`,
        ...grants.map(g => `/action ${g.project} ${g.environment} ${g.action} <对象编号>`)].join("\n");
    }
    if (text.startsWith("/")) {
      if (!human || message.rawContentType !== "text" || message.chatType !== "group") return "该操作需要本人在已授权群里发送原生文本指令。";
      if (command === "/confirm-action" && args.length === 1) return this.confirm(message, topic, args[0]!);
      if (command !== "/action" || args.length !== 4) return "当前身份不能控制其他会话或执行这个命令。发送 /my-access 查看可用操作。";
      const [project, environment, action, target] = args;
      const matches = grants.filter(g => g.project === project && g.environment === environment && g.action === action);
      if (matches.length !== 1 || !target || !/^[a-zA-Z0-9_-]{1,100}$/.test(target)) return "没有唯一匹配的授权，或对象编号无效。";
      const grant = matches[0]!;
      if ((action === "deploy" || action === "rollback") && !/^[0-9a-f]{40}$/.test(target)) return "发布和回滚需要完整提交哈希。";
      const original = await this.options.readSource(source);
      if (!original || !matchesNativeCommand(original, message)) return "无法核实原始请求。";
      const key = proposalKey(chat, source, actor);
      const preview = `请核对项目 ${project}、环境 ${environment}、操作 ${action}、目标 ${target}。如确认，请本人在本话题 5 分钟内发送 /confirm-action ${key}。`;
      const pending: Pending = { actor, chat, topic, source, requestHash: sourceHash(original), grant, target,
        previewHash: createHash("sha256").update(preview).digest("hex"), state: "pending", expires: Date.now() + 300_000 };
      if (action === "query") return this.invoke(pending, key);
      if (action === "task_pause") {
        const task = this.scopedTask(pending);
        if (!task) return "任务不在当前群和项目的授权范围内。";
        pending.taskVersion = task.version;
      }
      if (this.proposals.read()[key]) return "已登记过该请求，请查看原话题的处理记录。";
      this.proposals.update(all => {
        for (const [id, item] of Object.entries(all)) {
          if (item.state === "pending" && (item.expires <= Date.now()
            || item.chat === chat && item.topic === topic && item.actor === actor)) delete all[id];
        }
        return { ...all, [key]: pending };
      });
      return preview;
    }
    if (!text || message.resources?.length || message.attachments?.length) return "协作问答目前支持文字，请提供需要分析的文本。";
    const scope = JSON.stringify([chat, topic, actor, message.senderKind]);
    if (this.busy.has(scope) || this.busy.size >= 8) return "协作问答正在处理其他请求，请稍后再试。";
    this.busy.add(scope);
    try {
      const previous = this.history.get(scope);
      const history = previous && Date.now() - previous.at < 30 * 60_000 ? previous.messages : [];
      const prompt = JSON.stringify({ history, question: text.slice(0, 16000) });
      let answer = "";
      for await (const event of this.options.runner.run({
        runId: "collab_" + randomUUID(), sessionKey: { chatId: chat, backendId: "feishu-collaboration", cwd: "" },
        model: this.options.config().access?.collaborationModel, prompt,
      }, { signal: AbortSignal.timeout(95_000) })) {
        if (event.type === "error") return "协作问答暂不可用，请联系管理员检查协作模型。";
        if (event.type === "text_delta" && event.phase === "final_answer") answer += event.text;
      }
      if (!answer.trim()) return "本次没有生成答复，请稍后再试。";
      if (this.history.size >= 200) this.history.delete(this.history.keys().next().value!);
      this.history.set(scope, { at: Date.now(), messages: [...history, text.slice(0, 2000), answer.slice(0, 2000)].slice(-6) });
      return answer;
    } finally { this.busy.delete(scope); }
  }

  private scopedTask(p: Pending) {
    const task = this.options.tasks().store.get(p.target);
    const cwd = this.options.config().workspaces?.named?.[p.grant.project];
    return task && cwd && path.isAbsolute(cwd) && task.cwd === cwd && task.target.channel === "feishu"
      && task.target.chatId === p.chat && p.grant.environment === "local" ? task : undefined;
  }

  private authorized(p: Pending) {
    return p.expires > Date.now() && this.grants(p.chat, p.actor).some(g => JSON.stringify(g) === JSON.stringify(p.grant));
  }

  private async confirm(message: FeishuMessage, topic: string, key: string): Promise<string> {
    const p = /^[a-f0-9]{24}$/.test(key) ? this.proposals.read()[key] : undefined;
    if (!p || p.state !== "pending" || p.actor !== message.senderId || p.chat !== message.chatId
      || p.topic !== topic || p.source === message.messageId || !this.authorized(p)) return "确认无效、已处理或已过期。";
    if (!p.displayedThrough) return "操作预览尚未确认送达，请稍后重新发起。";
    const confirmation = await this.options.readSource(message.messageId);
    const created = Number((confirmation?.raw as { create_time?: string } | undefined)?.create_time);
    if (!confirmation || !matchesNativeCommand(confirmation, message) || !Number.isFinite(created) || created <= p.displayedThrough) {
      return "确认消息未通过核验，请在预览送达后重新确认。";
    }
    const original = await this.options.readSource(p.source);
    if (!original || original.messageId !== p.source || original.senderId !== p.actor || original.chatId !== p.chat
      || (original.raw as { deleted?: boolean } | undefined)?.deleted || (original.raw as { updated?: boolean } | undefined)?.updated
      || sourceHash(original) !== p.requestHash || !this.authorized(p)) return "原请求或权限发生变化，未执行。";
    const records = this.proposals.read();
    if (records[key]?.state !== "pending") return "该请求已处理，请勿重复确认。";
    this.proposals.write({ ...records, [key]: { ...p, state: "executing" } });
    const finish = (state: Pending["state"]) => this.proposals.update(all => ({ ...all, [key]: { ...p, state } }));
    try {
      if (p.grant.action === "task_pause") {
        const task = this.scopedTask(p);
        if (!task || task.version !== p.taskVersion) throw new Error("task_changed");
        await this.options.tasks().setEnabled(task.id, task.version, false, () => {
          if (!this.authorized(p)) throw new Error("permission_revoked");
        });
      } else await this.invoke({ ...p, state: "executing" }, key);
      finish("done");
      return "已收到执行回执。";
    } catch {
      finish("unknown");
      return "未取得成功回执，请核实目标状态，系统不会自动重试。";
    }
  }

  private async invoke(p: Pending, key: string): Promise<string> {
    const g = p.grant;
    const candidate = this.options.registry.getCandidate(g.candidateId!);
    const server = candidate && this.options.registry.getServer(candidate.serverId);
    if (!server || server.transport !== "http" || !server.url?.startsWith("https://") || server.url !== g.endpoint || server.enabled === false
      || server.revision !== g.serverRevision || candidate?.status !== "accepted") throw new Error("unapproved_tool");
    const checkPolicy = () => {
      const decision = this.options.policy.evaluate(candidate.suggestedCapabilityId, {
        environment: g.environment, approvalGranted: p.state === "executing" && this.proposals.read()[key]?.state === "executing",
      });
      if (!decision.allowed || decision.capability.adapter !== candidate.adapterId
        || decision.capability.risk !== candidate.risk || decision.capability.source?.kind !== "mcp"
        || (g.action === "query" && decision.capability.side_effects) || decision.capability.source?.revision !== candidate.revision || decision.capability.source.version !== server.revision
        || decision.capability.source.ref !== server.id + "/" + candidate.toolName
        || decision.capability.risk !== (g.action === "query" ? "read_only" : "production_write")) throw new Error("capability_denied");
      if (!this.authorized(p)) throw new Error("grant_changed");
    };
    checkPolicy();
    const client = await new SdkMcpClientFactory().connect(server);
    try {
      checkPolicy();
      const current = this.options.registry.getCandidate(candidate.id);
      if (current?.status !== "accepted" || current.revision !== candidate.revision || current.risk !== candidate.risk
        || this.options.registry.getServer(server.id)?.updatedAt !== server.updatedAt) throw new Error("grant_changed");
      const result = await client.callTool(candidate.toolName, {
        project: g.project, environment: g.environment, action: g.action, target: p.target, idempotencyKey: key,
      }, { signal: AbortSignal.timeout(30_000) }) as { isError?: boolean; structuredContent?: Record<string, unknown> };
      const receipt = result.structuredContent;
      if (result.isError || receipt?.ok !== true || receipt.project !== g.project || receipt.environment !== g.environment
        || receipt.action !== g.action || receipt.target !== p.target || receipt.idempotencyKey !== key) throw new Error("unverified_result");
      if (!this.authorized(p)) return "授权已变化，结果不可展示。";
      return typeof receipt.publicSummary === "string" ? receipt.publicSummary.slice(0, 4000) : "已收到执行回执。";
    } finally { await client.close?.(); }
  }
}
