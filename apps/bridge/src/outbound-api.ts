import { normalizeMentionRefs, normalizeNotificationNames, type AgentTaskTarget, type AlertClosureRequest, type AlertClosureResult } from "@codebridge/core";
import { Hono, type MiddlewareHandler } from "hono";
import { createWorkItemApp } from "./work-item-api.js";
import { type SqliteEventStore } from "@codebridge/work-items";
import { OUTBOUND_ROUTES, type OutboundPublisher, type OutboundRoute } from "./outbound-publishers.js";
import type { ApprovalService } from "@codebridge/policy";
import type { RunExecutor } from "@codebridge/run-executor";

/** 出站 API 依赖的最小 Bridge 能力面 */
export interface OutboundBridge {
  previewCaseReply?(id: string, text: string, owner: string, chat: string, bound: (notice: string) => boolean): Promise<void>;
  closeOutboundAlert?(chatId: string, topicId: string, reason: string, context: { actorId: string; sourceMessageId: string; runId: string; isCurrent: () => boolean; closure?: AlertClosureRequest; ruleId?: string }): Promise<AlertClosureResult>;
  setOutboundAlertStatus?(chatId: string, topicId: string, status: string, summary: string, notify?: string | string[], sourceMessageId?: string): Promise<void>;
  sendOutboundFile(
    chatId: string,
    rawPath: string,
    topicId?: string,
    sourceMessageId?: string,
  ): Promise<string>;
  sendOutboundMarkdown(
    chatId: string,
    markdown: string,
    topicId?: string,
    sourceMessageId?: string,
  ): Promise<void>;
  readFollowupThread?(args: string[], target: { chatId: string; topicId: string; sourceMessageId: string; creatorId: string }, isCurrent: () => boolean): Promise<unknown>;
  readFeishuCli?(args: string[], context: { chatId?: string; topicId?: string; isCurrent: () => boolean }): Promise<unknown>;
  mentionGroupBot?(chatId: string, topicId: string, sourceMessageId: string, actorId: string, name: string, text: string, isCurrent: () => boolean): Promise<void>;
  sendOutboundMention(
    chatId: string,
    ref: string | string[],
    text: string,
    topicId?: string,
    sourceMessageId?: string,
  ): Promise<void>;
}

interface OutboundAppOptions {
  publicPathPrefixes?: string[];
  workItemStore?: SqliteEventStore;
  publishers?: () => OutboundPublisher[];
  followupSource?: (runId: string) => { chatId: string; topicId: string; sourceMessageId: string; creatorId: string } | undefined;
  trustedRun?: (runId:string, token:string) => boolean;
  guardRequest?: MiddlewareHandler;
  taskTarget?: (runId: string) => AgentTaskTarget | undefined;
  taskFile?: (runId: string, filePath: string) => string | undefined;
}

/** 装配出站能力、兼容 TaskRecord API 和 Session-first API，共享同一个本地 Bearer Token。 */
export function createBridgeApp(
  bridge: OutboundBridge,
  token: string,
  workItemStore: SqliteEventStore,
  approvalService?: ApprovalService,
  executor?: RunExecutor,
  projectCatalogApp?: Hono,
  webWorkbenchApp?: Hono,
  sessionCatalogApp?: Hono,
  mcpApp?: Hono,
  skillApp?: Hono,
  publishers?: () => OutboundPublisher[],
  taskOptions?: Pick<OutboundAppOptions, "taskTarget" | "taskFile" | "followupSource" | "guardRequest" | "trustedRun">,
) {
  const app = createOutboundApp(bridge, token, {
    workItemStore,
    publishers,
    ...taskOptions,
    publicPathPrefixes: webWorkbenchApp ? ["/workbench"] : [],
  });
  app.route("/", createWorkItemApp(workItemStore, token, approvalService, executor));
  if (sessionCatalogApp) app.route("/", sessionCatalogApp);
  if (mcpApp) app.route("/", mcpApp);
  if (skillApp) app.route("/", skillApp);
  if (projectCatalogApp) app.route("/", projectCatalogApp);
  if (webWorkbenchApp) {
    app.route("/workbench", webWorkbenchApp);
    app.route("/workbench/", webWorkbenchApp);
  }
  return app;
}

/** 把 /outbound/<name> 映射成路由名；不是已知出站路由时返回 undefined。 */
function outboundRouteOf(requestPath: string): OutboundRoute | undefined {
  const prefix = "/outbound/";
  if (!requestPath.startsWith(prefix)) return undefined;
  const name = requestPath.slice(prefix.length);
  return OUTBOUND_ROUTES.includes(name as OutboundRoute) ? (name as OutboundRoute) : undefined;
}

/** Resolve only the current Run's persisted delivery; never infer a recipient from an ID prefix. */
export function resolveOutboundTarget(store: SqliteEventStore, runId: string, taskTarget?: AgentTaskTarget) {
  const run = store.getRun(runId);
  if (!run || run.status !== "running" || !run.turnId) {
    throw new Error("outbound_active_run_required：请在当前 CodeBridge 任务内发送文件");
  }
  const deliveries = ["feishu", "telegram"].flatMap((channel) =>
    store.listDeliveries(channel).filter((row) => row.runId === run.id && row.turnId === run.turnId)
      .map((row) => ({ channel, conversationId: row.conversationId, sourceMessageId: row.replyToMessageId })),
  );
  if (taskTarget && taskTarget.channel !== "local" && taskTarget.chatId) deliveries.push({ channel: taskTarget.channel,
    conversationId: `${taskTarget.channel === "telegram" ? "telegram:" : ""}${taskTarget.chatId}|${taskTarget.topicId ?? ""}`, sourceMessageId: "" });
  const targets = [...new Map(deliveries.map((row) => [`${row.channel}:${row.conversationId}`, row])).values()];
  if (targets.length !== 1) {
    throw new Error("outbound_source_required：当前任务没有唯一的聊天来源，请从目标聊天窗口重新发起任务");
  }
  const target = targets[0]!;
  const [chatId, topicId, extra] = target.conversationId.split("|");
  if (extra !== undefined || !chatId || !(target.channel === "feishu"
    ? /^oc_[A-Za-z0-9_]+$/.test(chatId)
    : /^telegram:-?\d+$/.test(chatId))) {
    throw new Error("outbound_invalid_destination：任务来源不是有效的通道聊天 ID");
  }
  return { chatId, topicId: topicId || undefined, ...(target.channel === "feishu" && target.sourceMessageId ? { sourceMessageId: target.sourceMessageId } : {}) };
}

/**
 * Bridge 本地出站 API：Agent 子进程内的 fcb 命令通过它把文件/消息发回飞书。
 * 仅监听 127.0.0.1，Bearer 复用 runner token。
 */
export function createOutboundApp(
  bridge: OutboundBridge,
  token: string,
  options: OutboundAppOptions = {},
) {
  const app = new Hono();
  const resolvedTargets = new WeakMap<Request, { chatId: string; topicId?: string; sourceMessageId?: string }>();
  const publicPathPrefixes = options.publicPathPrefixes ?? [];
  const publishers = options.publishers ?? (() => []);

  app.use("*", async (c, next) => {
    const isPublicPath = publicPathPrefixes.some(
      (prefix) => c.req.path === prefix || c.req.path.startsWith(`${prefix}/`),
    );
    if (isPublicPath) {
      await next();
      return;
    }
    const auth = c.req.header("authorization");
    if (auth === `Bearer ${token}`) {
      await next();
      return;
    }
    if (options.trustedRun && auth?.startsWith("Bearer ") && c.req.method==="POST" &&
        ["/v1/feishu-cli/exec","/outbound/markdown","/outbound/mention","/outbound/file"].includes(c.req.path)) {
      const body=await c.req.json().catch(()=>null);
      if (typeof body?.runId==="string" && options.trustedRun(body.runId,auth.slice(7))) {
        await next();
        return;
      }
    }
    // 发布者凭据只认已知的 /outbound/<route>，且收件人只取配置里写死的那一个：
    // 请求体给出的 chatId 依旧会被覆盖，发送方无法自己选收件人。
    const route = outboundRouteOf(c.req.path);
    const publisher = route
      ? publishers().find((row) => auth === `Bearer ${row.token}`)
      : undefined;
    if (!publisher || !route) {
      return c.json({ error: "unauthorized" }, 401);
    }
    if (!publisher.routes.includes(route)) {
      return c.json({ error: `outbound_route_forbidden：${publisher.label} 未获授权发送 ${route}` }, 403);
    }
    resolvedTargets.set(c.req.raw, {
      chatId: publisher.chatId,
      topicId: publisher.topicId,
    });
    await next();
  });

  if (options.guardRequest) app.use("*", options.guardRequest);

  app.use("/outbound/*", async (c, next) => {
    // 发布者的收件人已在鉴权时定死，不需要也不可能有 runId。
    if (!options.workItemStore || resolvedTargets.has(c.req.raw)) {
      await next();
      return;
    }
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.runId !== "string" || !body.runId) {
      return c.json({ error: "outbound_run_required：请使用当前任务的 fcb，发送目标由 Bridge 自动解析" }, 400);
    }
    try {
      const taskTarget = options.taskTarget?.(body.runId);
      if (taskTarget && ["/outbound/mention", "/outbound/alert-status"].includes(c.req.path)) throw new Error("scheduled_task_source_has_no_participants：定时任务没有本次聊天参与者，只提供固定目标的消息和文件交付");
      const target = resolveOutboundTarget(options.workItemStore, body.runId, taskTarget);
      resolvedTargets.set(c.req.raw, target);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
    await next();
  });

  app.post("/v1/feishu-cli/exec", async c => {
    const started = performance.now();
    let runId: string | undefined;
    let command = "unknown";
    let status = "error";
    try {
      const body = await c.req.json().catch(() => null) as { runId?: string; args?: string[] } | null;
      if (!body || !Array.isArray(body.args) || (typeof body.runId !== "string" || !body.runId) || !options.workItemStore || !bridge.readFeishuCli) return c.json({ error: "需要当前任务身份和 CLI 参数" }, 400);
      const store = options.workItemStore, run = store.getRun(body.runId);
      if (run && /^run_[a-zA-Z0-9_-]{1,80}$/.test(run.id)) runId = run.id;
      if (run?.status !== "running") return c.json({ error: "当前任务未运行" }, 403);
      if (body.args[0] === "im" && ["+chat-members-list", "+chat-messages-list"].includes(body.args[1] ?? "")) command = `im ${body.args[1]}`;
      else if (body.args[0] === "schema") command = "schema";
      else if (body.args[0] === "skills" && ["read", "list"].includes(body.args[1] ?? "")) command = `skills ${body.args[1]}`;
      else if (body.args.at(-1) === "--help") command = "help";
      const discovery = ["schema", "skills"].includes(body.args[0] ?? "") || body.args.at(-1) === "--help";
      const source = !discovery && command === "im +chat-messages-list" ? options.followupSource?.(run.id) : undefined;
      if (source) {
        if (!bridge.readFollowupThread) return c.json({ error: "未接通原话题读取" }, 403);
        const isCurrent = () => {
          const latest = options.followupSource?.(run.id);
          return store.getRun(run.id)?.status === "running" && latest?.chatId === source.chatId &&
            latest.topicId === source.topicId && latest.creatorId === source.creatorId && latest.sourceMessageId === source.sourceMessageId;
        };
        const output = await bridge.readFollowupThread(body.args, source, isCurrent);
        if (!isCurrent()) return c.json({ error: "跟进已结束或来源权限已变化" }, 403);
        status = "ok";
        return c.json(output);
      }
      let target: ReturnType<typeof resolveOutboundTarget> | undefined;
      if (!discovery) {
        target = resolveOutboundTarget(store, body.runId);
        if (target.chatId.startsWith("telegram:") || !target.topicId) return c.json({ error: "当前会话不是飞书群聊" }, 403);
      }
      const response = c.json(await bridge.readFeishuCli(body.args, { chatId: target?.chatId, topicId: target?.topicId,
        isCurrent: () => store.getRun(body.runId!)?.status === "running" }));
      status = "ok";
      return response;
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, error && typeof error === "object" && "status" in error && error.status === 403 ? 403 : 400);
    } finally {
      console.info(JSON.stringify({ event: "feishu_cli_exec", runId, command, status, ms: Math.round(performance.now() - started) }));
    }
  });

  app.post("/outbound/case-preview", async (c) => {
    const store = options.workItemStore;
    const target = resolvedTargets.get(c.req.raw);
    const body = await c.req.json().catch(() => null);
    if (!store || !bridge.previewCaseReply || !target?.sourceMessageId || target.topicId ||
        !body || typeof body.caseId !== "string" || !/^[a-f0-9]{24}$/.test(body.caseId) ||
        typeof body.text !== "string" || Object.keys(body).some(k => !["runId","caseId","text"].includes(k)) ||
        options.taskTarget?.(body.runId)) return c.json({error:"需要当前接管私聊中的任务。"},403);
    const run = store.getRun(body.runId);
    const actor = run?.turnId && store.getTurn(run.turnId)?.message.actorRef;
    if (!run?.sessionId || !actor || actor.channel !== "feishu") return c.json({error:"无法核实私聊身份。"},403);
    const bound = (notice: string) => store.getRun(run.id)?.status === "running" &&
      store.listDeliveries("feishu", undefined, notice).some(d => d.replyToMessageId === notice &&
        d.sessionId === run.sessionId && d.conversationId === target.chatId + "|");
    try {
      await bridge.previewCaseReply(body.caseId, body.text, actor.id, target.chatId, bound);
      return c.json({ok:true, message:"已发送私聊预览，尚未回群或结案。"});
    } catch {
      return c.json({error:"预览未获确认，请核对当前工单、私聊会话和脱敏内容。"},403);
    }
  });

  app.post("/outbound/alert-status", async (c) => {
    // This route is deliberately absent from publisher routes: only an active Run can set a status.
    const target = resolvedTargets.get(c.req.raw);
    if (!options.workItemStore || !target?.topicId || !target.chatId.startsWith("oc_")) {
      return c.json({ error: "alert_status_requires_feishu_run" }, 400);
    }
    const body = await c.req.json().catch(() => null) as { runId?: unknown; status?: unknown; summary?: unknown; notify?: unknown; closure?: unknown; ruleId?: unknown } | null;
    if (typeof body?.status !== "string" || typeof body.summary !== "string") return c.json({ error: "status and summary required" }, 400);
    try {
      const notify = normalizeNotificationNames(body.notify);
      if (body.ruleId !== undefined && (typeof body.ruleId !== "string" || !/^[A-Za-z0-9_-]{1,100}$/u.test(body.ruleId)
        || body.status !== "dismissed" || body.closure !== undefined || notify !== undefined)) throw new Error("ruleId仅用于原机器人告警的持续规则结案，不能混用人工确认或通知");
      let closure: AlertClosureRequest | undefined;
      if (body.closure !== undefined) {
        if (!body.closure || typeof body.closure !== "object" || Array.isArray(body.closure)) throw new Error("closure requires mode and optional subject");
        const request = body.closure as Record<string, unknown>;
        if (Object.keys(request).some(key => !["mode", "sourceRef", "subject", "incidentIds", "proposalId"].includes(key)) || !["direct", "propose", "confirm", "cancel"].includes(String(request.mode))
          || request.subject !== undefined && (typeof request.subject !== "string" || (!request.subject.trim() || request.subject.length > 200))) throw new Error("Invalid closure intent or subject");
        if (typeof request.sourceRef !== "string" || !request.sourceRef || request.sourceRef.length > 100
          || request.proposalId !== undefined && (typeof request.proposalId !== "string" || request.proposalId.length > 100)
          || request.incidentIds !== undefined && (!Array.isArray(request.incidentIds) || !request.incidentIds.length || request.incidentIds.length > 50
            || request.incidentIds.some(id => typeof id !== "string" || !/^om_[A-Za-z0-9_-]+$/u.test(id)))) throw new Error("Invalid closure source or incident list");
        closure = request as unknown as AlertClosureRequest;
        if (["propose", "cancel"].includes(closure.mode) ? body.status !== "waiting" : body.status !== "dismissed") throw new Error("propose requires waiting; direct/confirm require dismissed");
      }
      if (body.status === "dismissed" || closure?.mode === "propose" || closure?.mode === "cancel") {
        const runId = typeof body.runId === "string" ? body.runId : "";
        const run = options.workItemStore.getRun(runId);
        const actor = run?.turnId ? options.workItemStore.getTurn(run.turnId)?.message.actorRef : undefined;
        if (actor?.channel !== "feishu" || !target.sourceMessageId || notify !== undefined || !bridge.closeOutboundAlert) {
          return c.json({ error: "人工结案需要当前飞书审批人原始指令，不接受指定通知人或后台任务" }, 403);
        }
        const result = await bridge.closeOutboundAlert(target.chatId, target.topicId, body.summary, {
          actorId: actor.id, sourceMessageId: target.sourceMessageId, runId, ...(closure ? { closure } : {}),
          ...(typeof body.ruleId === "string" ? { ruleId: body.ruleId } : {}),
          isCurrent: () => options.workItemStore!.getRun(runId)?.status === "running",
        });
        return c.json({ ok: true, ...result });
      }
      if (!bridge.setOutboundAlertStatus) throw new Error("alert_status_unavailable");
      await bridge.setOutboundAlertStatus(target.chatId, target.topicId, body.status, body.summary,
        notify, target.sourceMessageId);
      return c.json({ ok: true });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.post("/outbound/file", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      chatId?: string;
      path?: string;
      topicId?: string;
    } | null;
    const target = resolvedTargets.get(c.req.raw);
    if (body && target) Object.assign(body, target);
    if (!body?.chatId || !body?.path) {
      return c.json({ error: "chatId 和 path 必填" }, 400);
    }
    try {
      const source = typeof (body as Record<string, unknown>).runId === "string"
        ? options.taskFile?.((body as Record<string, unknown>).runId as string, body.path) ?? body.path : body.path;
      const fileName = await bridge.sendOutboundFile(
        body.chatId,
        source,
        body.topicId,
        ...(target?.sourceMessageId ? [target.sourceMessageId] : []),
      );
      return c.json({ ok: true, fileName });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 400);
    }
  });

  app.post("/outbound/markdown", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      chatId?: string;
      markdown?: string;
      topicId?: string;
    } | null;
    const target = resolvedTargets.get(c.req.raw);
    if (body && target) Object.assign(body, target);
    if (!body?.chatId || !body?.markdown) {
      return c.json({ error: "chatId 和 markdown 必填" }, 400);
    }
    try {
      await bridge.sendOutboundMarkdown(
        body.chatId,
        body.markdown,
        body.topicId,
        ...(target?.sourceMessageId ? [target.sourceMessageId] : []),
      );
      return c.json({ ok: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 400);
    }
  });

  app.post("/outbound/mention", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      chatId?: string;
      runId?: string;
      botName?: string;
      ref?: string | string[];
      text?: string;
      topicId?: string;
    } | null;
    const target = resolvedTargets.get(c.req.raw);
    if (body?.botName !== undefined) {
      if (typeof body.botName !== "string" || !body.botName.trim() || body.ref !== undefined || typeof body.text !== "string" || !body.text.trim()) return c.json({ error: "请指定机器人名称和消息" }, 400);
      const run = typeof body.runId === "string" ? options.workItemStore?.getRun(body.runId) : undefined;
      const actor = run?.turnId ? options.workItemStore?.getTurn(run.turnId)?.message.actorRef : undefined;
      if (!target?.sourceMessageId || !target.topicId || actor?.channel !== "feishu" || !actor.id.startsWith("ou_") || !bridge.mentionGroupBot) return c.json({ error: "按名称提醒机器人需要当前飞书群的用户消息" }, 403);
      try {
        await bridge.mentionGroupBot(target.chatId, target.topicId, target.sourceMessageId, actor.id, body.botName.trim(), body.text,
          () => options.workItemStore?.getRun(run!.id)?.status === "running");
        return c.json({ ok: true });
      } catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 400); }
    }
    if (body && target) Object.assign(body, target);
    if (!body?.chatId || !body?.ref || !body?.text) {
      return c.json({ error: "chatId、ref 和 text 必填" }, 400);
    }
    try {
      const refs = normalizeMentionRefs(body.ref);
      await bridge.sendOutboundMention(
        body.chatId,
        refs.length === 1 ? refs[0]! : refs,
        body.text,
        body.topicId,
        ...(target?.sourceMessageId ? [target.sourceMessageId] : []),
      );
      return c.json({ ok: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 400);
    }
  });

  return app;
}
