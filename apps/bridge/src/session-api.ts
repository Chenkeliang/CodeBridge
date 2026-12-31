import { botChannel, isBotChannel, isPairedChannel, type BotChannel } from "@codebridge/core";
import { instanceAvailable, type AcpInstances } from "./acp-instances.js";
import type { SlackService } from "./slack.js";
import { AgentRegistry, cloneSetupManifest, projectAgentStatus, projectSetupState } from "@codebridge/agent-registry";
import type { ChannelSlot, ConfigStore, SessionCompactionResult, SessionObservationKind } from "@codebridge/core";
import { isNativeSessionCommand, readAdvertisedAgentCommands, type NativeCommandUnavailableReason, type NativeSessionCommand } from "@codebridge/core/native-session-command";
import { JsonMapStore, canonicalWorkspaceKey, isSupportedAgentId } from "@codebridge/core";
import type { ApprovalService, CapabilityRegistry } from "@codebridge/policy";
import type { ProjectDiscovery } from "@codebridge/project-catalog";
import type { RunExecutor } from "@codebridge/run-executor";
import { discoveredAgentCommands } from "@codebridge/router";
import type { RunnerClient } from "@codebridge/runner-client";
import type { AgentProfile, SessionCatalogStore, UpdateSessionInput } from "@codebridge/session-catalog";
import type { SessionCoordinator } from "@codebridge/session-coordinator";
import type { SqliteEventStore } from "@codebridge/work-items";
import type { Context } from "hono";
import { Hono } from "hono";
import { createHash, randomUUID } from "node:crypto";
import { isNativeChannelRequest } from "./channel-origin.js";
import { isLocalManagementRequest } from "./local-management.js";
import { localWorkbench, workbenchLibrary } from "./workbench-library.js";
import { ProviderHistoryImporter } from "./session-history-import.js";
import { registerSessionRuntimeCommandRoutes, registerSessionRuntimeReadRoutes } from "./session-runtime-api.js";

export interface SessionApiOptions {
  trashFile?: string;
  relatedTasks?: ()=>Map<string,{id:string; name:string; attempt:string}>;
  catalog: SessionCatalogStore;
  agents: AgentProfile[] | (() => AgentProfile[]);
  agentRegistry?: AgentRegistry;
  instances?: AcpInstances;
  slack?: () => Pick<SlackService, "isCurrentRequest" | "canComplete"> | undefined;
  bot?: (channel: BotChannel) => Pick<SlackService, "isCurrentRequest" | "canComplete"> | undefined;
  configStore?: ConfigStore;
  workItems: SqliteEventStore;
  executor?: RunExecutor;
  runner?: RunnerClient;
  discovery?: ProjectDiscovery;
  capabilities?: CapabilityRegistry;
  approvals?: ApprovalService;
  coordinator?: SessionCoordinator;
  defaultCwd?: string;
  beforeSteer?: (runId: string, sourceRef?: string) => void;
  isMaintenance?: () => boolean;
}

export function createSessionApp(options: SessionApiOptions, token: string) {
  const app = new Hono();
  const trash=options.trashFile?new JsonMapStore<string>(options.trashFile):undefined;
  const isBusy=(id:string)=>!!options.workItems.getSessionRuntime(id)?.activeRunId ||
    options.workItems.listQueuedTurns(id,{limit:1}).total>0;
  const channelOriginToken = randomUUID();
  const currentAgents = () => [
    ...(options.agentRegistry?.list() ?? (typeof options.agents === "function" ? options.agents() : options.agents)),
    ...options.instances?.list() ?? [],
  ];
  const present = (agent: AgentProfile) => ({
    ...toApiAgent(agent), instance: options.instances?.get(agent.agentId),
  });
  const currentProfiles = () => new Map(currentAgents().map((agent) => [agent.agentId, agent]));
  const configOptionRequests = new Map<string, Promise<Awaited<ReturnType<RunnerClient["listConfigOptions"]>>>>();
  const historyImporter = options.runner
    ? new ProviderHistoryImporter({
        store: options.workItems,
        catalog: options.catalog,
        runner: options.runner,
        defaultCwd: options.defaultCwd,
      })
    : undefined;

  function agentListPayload() {
    const agents = currentAgents();
    const defaultAgentId = options.configStore?.get().defaultAgent ?? null;
    return {
      agents: agents.map(present),
      default_agent_id: defaultAgentId,
      effective_default_agent_id: resolveEffectiveDefaultAgentId(agents, defaultAgentId),
    };
  }

  function applySetupToAgent(
    agent: AgentProfile,
    setup: Parameters<typeof projectSetupState>[0],
  ): AgentProfile {
    return options.agentRegistry?.updateSetup(agent.agentId, setup) ?? mergeAgentSetup(agent, setup);
  }

  app.use("/v1/*", async (c, next) => {
    if (c.req.header("authorization") !== `Bearer ${token}`) {
      return c.json({ error: "unauthorized" }, 401);
    }
    await next();
  });


  const library = options.trashFile && workbenchLibrary(options, options.trashFile);
  if (library) library.register(app);

  registerSessionRuntimeReadRoutes(app, {
    catalog: options.catalog,
    workItems: options.workItems,
  });
  if (options.coordinator) {
    registerSessionRuntimeCommandRoutes(app, {
      catalog: options.catalog,
      workItems: options.workItems,
      coordinator: options.coordinator,
      executor: options.executor,
      capabilities: options.capabilities,
      channelOriginToken,
      instances: options.instances,
    });
  }

  app.get("/v1/agents", (c) => c.json(agentListPayload()));

  app.get("/v1/acp/presets", async (c) => {
    if (!localWorkbench(c.req.raw)) return c.json({error:"local_management_only"},403);
    if (!options.runner?.listAcpPresets) return c.json({error:"runner_unavailable"},503);
    try {
      const presets=await options.runner.listAcpPresets();
      c.header("Cache-Control","no-store");
      return c.json({presets});
    } catch {
      return c.json({error:"presets_unavailable",message:"请核对 Runner 版本与连接。"},503);
    }
  });

  app.get("/v1/agents/:agent_id", (c) => {
    const agent = currentProfiles().get(c.req.param("agent_id"));
    if (!agent) return c.json({ error: "agent_not_found" }, 404);
    return c.json(present(agent));
  });

  app.post("/v1/agents/detect", async (c) => {
    if (!options.runner) return c.json({ error: "runner_unavailable" }, 503);
    try {
      if (options.instances) await options.instances.refresh().catch(() => undefined); // Old Runner: built-ins still work.
      const setup = await options.runner.detectAllAgents();
      for (const agent of setup.agents) {
        const profile = currentProfiles().get(agent.agentId);
        if (profile) applySetupToAgent(profile, agent);
      }
      return c.json(agentListPayload());
    } catch (error) {
      return c.json({ error: "agent_setup_failed", message: error instanceof Error ? error.message : String(error) }, 503);
    }
  });

  app.post("/v1/agents/:agent_id/detect", async (c) => {
    const agentId = c.req.param("agent_id");
    const agent = currentProfiles().get(agentId);
    if (!agent) return c.json({ error: "agent_not_found" }, 404);
    if (!options.runner) return c.json({ error: "runner_unavailable" }, 503);
    try {
      if (options.instances?.get(agentId)) {
        if (!isLocalManagementRequest(c.req.raw) || c.req.header("x-codebridge-run-id")) return c.json({ error: "local_management_only" }, 403);
        await options.instances.probe(agentId);
        const next = currentProfiles().get(agentId);
        if (!next) return c.json({error:"acp_instance_changed"}, 409);
        return c.json(present(next));
      }
      const setup = await options.runner.detectAgent(agentId);
      const nextAgent = applySetupToAgent(agent, setup);
      return c.json(toApiAgent(nextAgent));
    } catch (error) {
      const status = errorStatus(error, 500) as 400 | 401 | 403 | 404 | 409 | 500 | 503;
      return c.json(formatAgentSetupError(error, agent), status);
    }
  });

  app.post("/v1/agents/:agent_id/install", async (c) => {
    const agentId = c.req.param("agent_id");
    const agent = currentProfiles().get(agentId);
    if (!agent) return c.json({ error: "agent_not_found" }, 404);
    if (!options.runner) return c.json({ error: "runner_unavailable" }, 503);
    const body = await c.req.json().catch(() => null) as { strategy_id?: unknown } | null;
    if (!body || typeof body.strategy_id !== "string" || !body.strategy_id.trim()) {
      return c.json({ error: "install_strategy_not_found" }, 400);
    }
    try {
      const result = await options.runner.installAgent(agentId, body.strategy_id.trim());
      const nextAgent = applySetupToAgent(agent, result);
      if (!result.ok) {
        return c.json({
          error: result.diagnostic?.code ?? "install_failed",
          message: result.diagnostic?.message ?? "Agent installation failed.",
          details: result.diagnostic?.details,
          agent: toApiAgent(nextAgent),
        }, result.diagnostic?.code === "install_not_supported" ? 400 : 409);
      }
      return c.json(toApiAgent(nextAgent));
    } catch (error) {
      const status = errorStatus(error, 500) as 400 | 401 | 403 | 404 | 409 | 500 | 503;
      return c.json(formatAgentSetupError(error, agent), status);
    }
  });

  app.patch("/v1/settings/default-agent", async (c) => {
    const body = await c.req.json().catch(() => null) as { agent_id?: unknown } | null;
    const agentId = typeof body?.agent_id === "string" ? body.agent_id.trim() : "";
    if (!agentId) return c.json({ error: "agent_not_found" }, 404);
    const agent = currentProfiles().get(agentId);
    if (!agent) return c.json({ error: "agent_not_found" }, 404);
    const setup = agent.setup;
    if (options.instances?.get(agentId) && !localWorkbench(c.req.raw)) return c.json({error:"local_management_only"},403);
    if (options.instances?.get(agentId) && !setup?.canSelectDefault) return c.json({ error:"agent_unavailable" },409);
    if (!setup || setup.installation !== "installed") {
      return c.json({ error: "agent_not_installed", message: `${agent.displayName ?? agent.agentId} is not installed.` }, 409);
    }
    if (setup.configuration !== "configured") {
      return c.json({ error: "agent_not_configured", message: `${agent.displayName ?? agent.agentId} is not configured.` }, 409);
    }
    if (!options.configStore) {
      return c.json({ error: "config_store_unavailable" }, 503);
    }
    try {
      options.configStore.update((current) => ({
        ...current,
        defaultAgent: agentId,
        ...(isSupportedAgentId(agentId) ? { defaultBackend: agentId } : {}),
      }));
      return c.json(agentListPayload());
    } catch (error) {
      return c.json({
        error: "default_agent_persist_failed",
        message: error instanceof Error ? error.message : String(error),
      }, 500);
    }
  });

  app.get("/v1/attachments/:attachment_id", (c) => {
    const attachment = options.workItems.getMessageAttachment(c.req.param("attachment_id"));
    if (!attachment) return c.json({ error: "attachment_not_found" }, 404);
    return c.json(toApiAttachment(attachment));
  });

  // Pi provider management, proxied to the runner (docs/orchestration/agent-providers.md).
  app.get("/v1/providers", async (c) => {
    if (!options.runner) return c.json({ error: "runner_unavailable" }, 503);
    return c.json(await options.runner.listPiProviders());
  });

  app.put("/v1/providers", async (c) => {
    if (!options.runner) return c.json({ error: "runner_unavailable" }, 503);
    const body = await c.req.json().catch(() => null);
    if (!body) return c.json({ error: "invalid_json" }, 400);
    try {
      const result = await options.runner.savePiProviders(body);
      configOptionRequests.clear();
      return c.json(result);
    } catch (error) {
      return c.json({ error: "invalid_providers", message: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  app.get("/v1/providers/presets", async (c) => {
    if (!options.runner) return c.json({ error: "runner_unavailable" }, 503);
    return c.json(await options.runner.listPiProviderPresets());
  });

  app.post("/v1/providers/test", async (c) => {
    if (!options.runner) return c.json({ error: "runner_unavailable" }, 503);
    const body = (await c.req.json().catch(() => null)) as { baseUrl?: string; apiKey?: string; authHeader?: boolean; api?: string; model?: string } | null;
    if (!body || typeof body.baseUrl !== "string") return c.json({ error: "baseUrl is required" }, 400);
    return c.json(await options.runner.testPiProvider({
      baseUrl: body.baseUrl,
      apiKey: body.apiKey,
      authHeader: body.authHeader,
      api: typeof body.api === "string" ? body.api : undefined,
      model: typeof body.model === "string" ? body.model : undefined,
    }));
  });

  app.get("/v1/sessions", (c) => {
    if (c.req.query("import") === "true") {
      return c.json({ error: "provider_import_moved" }, 410);
    }
    const agentId = c.req.query("agent_id");
    const trashDates=trash?.read(),links=options.relatedTasks?.(),sources=options.catalog.sessionSources();
    const botNames=new Map<string,string>(localWorkbench(c.req.raw) ?
      options.configStore?.get().botAccounts?.map(b=>[botChannel(b.provider,b.id),b.name]) : []);
    const profiles = currentProfiles();
    let workbench: import("@codebridge/core").WorkbenchSidebar | undefined;
    if (library && c.req.query("workbench") === "true" && localWorkbench(c.req.raw)) {
      workbench = { states: options.workItems.workbenchStates() };
      try { workbench.library = library.read(); }
      catch { workbench.problem = "工作空间索引读取失败，仍可按原目录浏览会话"; }
    }
    return c.json({
      ...(workbench ? { workbench } : {}),
      sessions: options.catalog.listSessions(agentId, {
        includeArchived: c.req.query("include_archived") === "true",
      }).map((session) => ({
        ...toApiSession(session),
        ...(session.archivedAt && trashDates?.[session.id]===session.archivedAt?{trashed:true}:{}),
        ...(sources.has(session.id)?{channel_source:{
          ...sources.get(session.id),botName:botNames.get(sources.get(session.id)!.channel),
        }}:{}),
        ...(links?.has(session.id)?{related_task:links.get(session.id)}:{}),
        agent: profiles.get(session.agentId)?.displayName ?? session.agentId,
      })),
      provider_errors: [],
    });
  });

  app.post("/v1/sessions/import", async (c) => {
    const body = await readJson(c);
    const cwd = typeof body?.cwd === "string"
      ? body.cwd
      : options.defaultCwd;
    if (!cwd) return c.json({ error: "workspace_required" }, 400);
    const agentId = typeof body?.agent_id === "string"
      ? body.agent_id
      : undefined;
    const sync = await syncProviderSessions(
      options,
      currentProfiles(),
      agentId,
      cwd,
    );
    return c.json({
      sessions: options.catalog
        .listSessions(agentId)
        .map(toApiSession),
      provider_errors: sync.errors,
    });
  });

  app.post("/v1/sessions", async (c) => {
    const body = await readJson(c);
    const agent = typeof body?.agent_id === "string" ? currentProfiles().get(body.agent_id) : undefined;
    if (!agent) {
      return c.json({ error: "agent_id must reference a registered Agent" }, 400);
    }
    if (agent.status !== "healthy") {
      return c.json({ error: "agent_unavailable", status: agent.status }, 409);
    }
    const sessionBody = body ?? {};
    const creatingInProject = Object.hasOwn(sessionBody, "workbench_project");
    if (creatingInProject && (!library || !localWorkbench(c.req.raw))) return c.json({ error: "local_management_only" }, 403);
    const creationScope = creatingInProject ? "session:create:project" : "session:create";
    const idempotencyKey = c.req.header("idempotency-key");
    if (idempotencyKey) {
      const cached = options.workItems.getIdempotencyResponse(creationScope, idempotencyKey);
      if (cached !== undefined) return c.json(cached, 201);
    }
    const configOverrides = Object.hasOwn(sessionBody, "config_overrides")
      ? parseConfigOverrides(sessionBody.config_overrides)
      : {};
    if (!configOverrides) return c.json({ error: "config_overrides must contain only string or boolean values" }, 400);
    const requestedCwd = asNullableString(sessionBody.cwd) ?? options.defaultCwd ?? null;
    const checkProject = () => {
      if (!library) return c.json({ error: "local_management_only" }, 403);
      if (!options.runner) return c.json({ error: "runner_unavailable", message: "无法连接 Runner，请稍后重试" }, 503);
      try {
        const project = library.project(asNullableString(sessionBody.workbench_project) ?? "");
        if (project?.cwd && project.cwd === sessionBody.cwd && project.id === sessionBody.folder_id) return;
        return c.json({ error: "project_changed", message: "项目路径已变更或不可用，请重新选择目录" }, 409);
      } catch {
        return c.json({ error: "library_unavailable", message: "无法读取工作空间索引，未创建会话" }, 503);
      }
    };
    if (creatingInProject) {
      const problem = checkProject();
      if (problem) return problem;
    }
    let cwd = requestedCwd;
    if (requestedCwd && options.runner) {
      const authorization = await options.runner.authorizeDirectory(requestedCwd).catch(error => {
        if (!creatingInProject) throw error;
        return null;
      });
      if (!authorization) return c.json({ error: "runner_unavailable", message: "无法连接 Runner，请稍后重试" }, 503);
      if (!authorization.ok) {
        return c.json(
          { error: "workspace_not_authorized", detail: authorization.error ?? "目录无法访问" },
          403,
        );
      }
      cwd = authorization.path ?? requestedCwd;
    }
    // A project selection binds the exact requested path. Only the Runner may
    // resolve a symlink, including legacy sessions with a non-canonical cwd.
    if (creatingInProject) {
      const problem = checkProject();
      if (problem) return problem;
    }
    // Directory authorization yielded to other requests. From this second
    // lookup through creation and receipt storage there is no async boundary.
    if (requestedCwd && options.runner && idempotencyKey) {
      const cached = options.workItems.getIdempotencyResponse(creationScope, idempotencyKey);
      if (cached !== undefined) return c.json(cached, 201);
    }
    const custom = options.instances?.get(agent.agentId);
    if (custom && !localWorkbench(c.req.raw)) return c.json({error:"local_management_only"},403);
    if (custom && !instanceAvailable(custom, cwd)) return c.json({error:"acp_workspace_mismatch", message:"请选择此 Agent 登记时批准的项目目录"},409);
    const session = options.catalog.createSession({
      agentId: agent.agentId,
      model: asNullableString(sessionBody.model),
      effort: asNullableString(sessionBody.effort),
      configOverrides,
      permissionMode: asNullableString(sessionBody.permission_mode),
      folderId: asNullableString(sessionBody.folder_id),
      cwd,
      title: asNullableString(sessionBody.title),
    });
    const response = toApiSession(session);
    if (idempotencyKey) options.workItems.putIdempotencyResponse(creationScope, idempotencyKey, response);
    return c.json(response, 201);
  });

  app.post("/v1/channels/:channel/conversations/:conversation_id/messages", async (c) => {
    const body = await readJson(c);
    if (!body || typeof body.message !== "string" || !body.message.trim()) {
      return c.json({ error: "message is required" }, 400);
    }
    const channel = c.req.param("channel");
    const conversationId = c.req.param("conversation_id");
    if (channel !== "feishu" && channel !== "telegram" && !isPairedChannel(channel))
      return c.json({error:"unknown_channel"},404);
    const native = isNativeChannelRequest(c.req.raw);
    const paired = isBotChannel(channel) ? options.bot?.(channel) : channel === "slack" ? options.slack?.() : undefined;
    if (isPairedChannel(channel) && (!native || !paired || !options.coordinator))
      return c.json({error:"untrusted_channel"},403);
    const agent = body.agent_id === undefined ? currentAgents().find(candidate => candidate.status === "healthy")
      : typeof body.agent_id === "string" ? currentProfiles().get(body.agent_id) : undefined;
    if (!agent) return c.json({ error: "agent_unavailable" }, 409);
    let cwd = asNullableString(body.cwd);
    if (cwd && options.runner) {
      const authorization = await options.runner.authorizeDirectory(cwd);
      if (!authorization.ok) {
        return c.json({ error: "workspace_not_authorized", detail: authorization.error ?? "目录无法访问" }, 403);
      }
      cwd = authorization.path ?? cwd;
    }
    const generation = Number.isSafeInteger(body.generation)
      ? Number(body.generation)
      : 0;
    const hasReplyToMessageId = Object.hasOwn(body, "reply_to_message_id");
    const hasShowThinking = Object.hasOwn(body, "show_thinking");
    if (hasReplyToMessageId !== hasShowThinking) {
      return c.json({ error: "channel_delivery_incomplete" }, 400);
    }
    if (
      hasReplyToMessageId
      && (
        typeof body.reply_to_message_id !== "string"
        || !body.reply_to_message_id.trim()
        || typeof body.show_thinking !== "boolean"
      )
    ) {
      return c.json({ error: "invalid_delivery" }, 400);
    }
    if (hasReplyToMessageId && !native) {
      if (body.reply_context !== undefined) return c.json({error:"invalid_reply_context"},400);
      return c.json({error:"native_delivery_required"},403);
    }
    const rawActorRef = body.actor_ref && typeof body.actor_ref === "object"
      ? body.actor_ref as Record<string, unknown>
      : null;
    const actorRef = native
      ? {
          channel,
          id: rawActorRef?.channel === channel && typeof rawActorRef.id === "string" && rawActorRef.id.trim()
            ? rawActorRef.id.trim()
            : "unknown",
        }
      : undefined;
    const custom = options.instances?.get(agent.agentId);
    if (custom && (!instanceAvailable(custom, cwd) || !actorRef || actorRef.id === "unknown" || body.reply_context))
      return c.json({error:"acp_scope_invalid"},403);
    if (isPairedChannel(channel) && (!actorRef || !hasReplyToMessageId || !cwd || !body.agent_id ||
        body.attachments || body.reply_context || body.show_thinking !== false || agent.status !== "healthy" || !paired?.isCurrentRequest({
          actorId:actorRef.id, conversationId, replyToMessageId:String(body.reply_to_message_id), agentId:agent.agentId,cwd
        }))) return c.json({error:channel==="slack" ? "slack_binding_invalid" : "bot_binding_invalid"},403);
    const temporary = (body.reply_context as { temporary?: { grantId?: unknown; scope?:unknown } } | undefined)?.temporary;
    if (temporary !== undefined && (actorRef?.channel !== "feishu" || !temporary ||
        typeof temporary.grantId !== "string" || !/^[a-f0-9]{24}$/.test(temporary.grantId)))
      return c.json({ error: "invalid_temporary_grant" }, 403);
    const slot: ChannelSlot = {
      channel,
      // A grant gets its own session. The delivery still targets the original group topic.
      conversationId: temporary ? conversationId + "|temporary:" + temporary.grantId +
        (temporary.scope ? "|request:" + body.reply_to_message_id : "") : conversationId,
      agentId: agent.agentId,
      workspaceKey: canonicalWorkspaceKey(cwd ?? options.defaultCwd ?? "").key,
      generation,
    };
    const session = options.catalog.getOrCreateBoundSession(slot, {
      agentId: agent.agentId,
      model: asNullableString(body.model),
      effort: asNullableString(body.effort),
      permissionMode: asNullableString(body.permission_mode),
      cwd: slot.workspaceKey || null,
      title: asNullableString(body.title),
    });
    if (options.coordinator && typeof options.catalog.listChannelBindings === "function") {
      for (const binding of options.catalog.listChannelBindings(channel, slot.conversationId)) {
        if (binding.sessionId === session.id) continue;
        options.coordinator.pauseQueue({
          sessionId: binding.sessionId,
          reason: "stale",
        });
      }
    }
    if (session.providerSessionId) {
      options.workItems.setSessionProviderSessionId(
        session.id,
        session.providerSessionId,
      );
    }
    const idempotencyKey = c.req.header("idempotency-key");
    const childHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(isNativeChannelRequest(c.req.raw) ? { "x-codebridge-channel-origin": channelOriginToken } : {}),
      ...(idempotencyKey ? { "idempotency-key": `${idempotencyKey}:message` } : {}),
    };
    const messageResponse = await app.request(`/v1/sessions/${session.id}/messages`, {
      method: "POST",
      headers: childHeaders,
      body: JSON.stringify({
        message: body.message,
        inputs: channelInputRecord(body.inputs),
        ...(actorRef ? { actor_ref: actorRef } : {}),
        ...(channel === "feishu" && body.reply_context !== undefined ? { reply_context: body.reply_context } : {}),
        model: asNullableString(body.model),
        ...(body.effort !== undefined ? { effort: session.effort ?? asNullableString(body.effort) } : {}),
        ...(body.permission_mode !== undefined ? { permission_mode: session.permissionMode ?? asNullableString(body.permission_mode) } : {}),
        attachments: body.attachments,
        delivery: hasReplyToMessageId
          ? {
              channel,
              conversation_id: conversationId,
              reply_to_message_id: String(body.reply_to_message_id).trim(),
              show_thinking: body.show_thinking,
            }
          : undefined,
      }),
    });
    if (!messageResponse.ok) return c.json(await messageResponse.json(), messageResponse.status as 400 | 404 | 409 | 503);
    if (options.coordinator) {
      const result = await messageResponse.json() as {
        acceptance: "queued" | "dispatched";
        run_id: string | null;
        turn: { turn_id: string };
        runtime: {
          active_run: { run_id: string } | null;
          queue_state: "ready" | "paused";
          last_event_sequence: number;
        };
      };
      const updatedSession = options.catalog.getSession(session.id);
      return c.json({
        channel,
        conversation_id: conversationId,
        session_id: session.id,
        task_record_id: updatedSession?.taskRecordId ?? null,
        event_sequence: result.runtime.last_event_sequence,
        acceptance: result.acceptance,
        queue_state: result.runtime.queue_state,
        turn_id: result.turn.turn_id,
        run_id: result.acceptance === "dispatched"
          ? result.run_id
          : null,
      }, 202);
    }
    const messageResult = await messageResponse.json() as { task_record_id: string; sequence: number };
    const runResponse = await app.request(`/v1/sessions/${session.id}/runs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...(isNativeChannelRequest(c.req.raw) ? { "x-codebridge-channel-origin": channelOriginToken } : {}),
        ...(idempotencyKey ? { "idempotency-key": `${idempotencyKey}:run` } : {}),
      },
      body: JSON.stringify({
        inputs: channelInputRecord(body.inputs),
        model: asNullableString(body.model),
      }),
    });
    if (!runResponse.ok) return c.json(await runResponse.json(), runResponse.status as 400 | 404 | 409 | 503);
    const runResult = await runResponse.json() as Record<string, unknown>;
    return c.json({
      channel,
      conversation_id: conversationId,
      session_id: session.id,
      task_record_id: messageResult.task_record_id,
      event_sequence: messageResult.sequence,
      ...runResult,
    }, 202);
  });

  app.post("/v1/sessions/:session_id/directories", async (c) => {
    const session = options.catalog.getSession(c.req.param("session_id"));
    if (!session) return c.json({ error: "session_not_found" }, 404);
    if (!options.runner) return c.json({ error: "runner_unavailable" }, 503);
    const body = await readJson(c);
    if (!body || typeof body.path !== "string" || !body.path.trim()) {
      return c.json({ error: "path is required" }, 400);
    }
    const authorization = await options.runner.authorizeDirectory(body.path);
    if (!authorization.ok) {
      return c.json({ error: "workspace_not_authorized", detail: authorization.error ?? "目录无法访问" }, 403);
    }
    const directory = authorization.path ?? body.path;
    const additionalDirectories = session.additionalDirectories.includes(directory)
      ? session.additionalDirectories
      : [...session.additionalDirectories, directory];
    return c.json(toApiSession(options.catalog.updateSession(session.id, { additionalDirectories })!));
  });

  app.post("/v1/sessions/:session_id/directories/pick", async (c) => {
    const session = options.catalog.getSession(c.req.param("session_id"));
    if (!session) return c.json({ error: "session_not_found" }, 404);
    if (!options.runner) return c.json({ error: "runner_unavailable" }, 503);
    const selected = await options.runner.pickDirectory();
    if (!selected.ok) {
      return c.json({ error: "directory_picker_failed", detail: selected.error }, 503);
    }
    if (selected.cancelled || !selected.path) return c.json({ cancelled: true });
    const additionalDirectories = session.additionalDirectories.includes(selected.path)
      ? session.additionalDirectories
      : [...session.additionalDirectories, selected.path];
    return c.json(toApiSession(options.catalog.updateSession(session.id, { additionalDirectories })!));
  });

  app.get("/v1/sessions/:session_id/files", async (c) => {
    const session = options.catalog.getSession(c.req.param("session_id"));
    if (!session) return c.json({ error: "session_not_found" }, 404);
    if (!options.runner) return c.json({ error: "runner_unavailable" }, 503);
    const roots = [session.cwd, ...session.additionalDirectories]
      .filter((value): value is string => Boolean(value));
    const root = c.req.query("root") ?? roots[0];
    if (!root) return c.json({ ok: true, entries: [], error: "workspace_required" });
    if (!roots.includes(root)) return c.json({ error: "workspace_not_authorized" }, 403);
    const result = await options.runner.listDirectory(root, c.req.query("path") ?? "");
    return c.json(result, result.ok ? 200 : 400);
  });

  app.delete("/v1/sessions/:session_id/directories", async (c) => {
    const session = options.catalog.getSession(c.req.param("session_id"));
    if (!session) return c.json({ error: "session_not_found" }, 404);
    const body = await readJson(c);
    if (!body || typeof body.path !== "string" || !body.path.trim()) {
      return c.json({ error: "path is required" }, 400);
    }
    const additionalDirectories = session.additionalDirectories.filter((directory) => directory !== body.path);
    return c.json(toApiSession(options.catalog.updateSession(session.id, { additionalDirectories })!));
  });

  app.post(
    "/v1/sessions/:session_id/provider-history/preview",
    async (c) => {
      if (!historyImporter) {
        return c.json({ error: "runner_unavailable" }, 503);
      }
      try {
        return c.json(
          await historyImporter.preview(c.req.param("session_id")),
        );
      } catch (error) {
        return providerHistoryError(c, error);
      }
    },
  );

  app.post(
    "/v1/sessions/:session_id/provider-history/import",
    async (c) => {
      if (!historyImporter) {
        return c.json({ error: "runner_unavailable" }, 503);
      }
      const idempotencyKey = c.req.header("idempotency-key");
      const body = await readJson(c);
      if (!idempotencyKey || body?.confirm !== true) {
        return c.json(
          { error: "confirmation_and_idempotency_key_required" },
          400,
        );
      }
      try {
        return c.json(
          await historyImporter.import(
            c.req.param("session_id"),
            idempotencyKey,
          ),
        );
      } catch (error) {
        return providerHistoryError(c, error);
      }
    },
  );

  app.get("/v1/sessions/:session_id", (c) => {
    const session = options.catalog.getSession(c.req.param("session_id"));
    if (!session) return c.json({ error: "session_not_found" }, 404);
    return c.json(toApiSession(session));
  });

  app.get("/v1/sessions/:session_id/config-options", async (c) => {
    const session = options.catalog.getSession(c.req.param("session_id"));
    if (!session) return c.json({ error: "session_not_found" }, 404);
    if (!options.runner) return c.json({ error: "runner_unavailable" }, 503);
    const cwd = session.cwd ?? options.defaultCwd;
    if (!cwd) return c.json({ options: [], error: "workspace_required" });
    if (options.instances?.get(session.agentId)) return c.json({options: []});
    const cacheKey = `${session.agentId}\0${cwd}\0${session.model ?? ""}`;
    let request = configOptionRequests.get(cacheKey);
    if (!request) {
      request = options.runner.listConfigOptions(session.agentId, cwd, session.model);
      configOptionRequests.set(cacheKey, request);
      void request.then(() => {
        if (configOptionRequests.get(cacheKey) === request) configOptionRequests.delete(cacheKey);
      }, () => {
        if (configOptionRequests.get(cacheKey) === request) configOptionRequests.delete(cacheKey);
      });
    }
    return c.json(await request);
  });

  app.get("/v1/sessions/:session_id/commands", async (c) => {
    const session = options.catalog.getSession(c.req.param("session_id"));
    if (!session) return c.json({ error: "session_not_found" }, 404);
    const readiness: { commands: NativeSessionCommand[]; reason?: NativeCommandUnavailableReason } = session.providerSessionId
      ? await options.runner?.nativeSessionCommandStatus?.(session.agentId).catch(() => ({ commands: [], reason: "runner_unavailable" as const }))
        ?? { commands: [], reason: "runner_unavailable" }
      : { commands: [], reason: "unbound" };
    const supported = readiness.commands;
    const pi = options.configStore?.get().backends[session.agentId]?.type === "pi-sdk";
    const scoped = session.providerSessionId && options.workItems.getProviderObservation(session.id, session.providerSessionId, "available_commands_update");
    const snapshot = scoped ? (scoped.payload as { availableCommands?: unknown } | null)?.availableCommands : null;
    const names = Array.isArray(snapshot) ? snapshot.map((entry: { name?: unknown } | null) => entry?.name) : [];
    const reported = session.providerSessionId
      ? readAdvertisedAgentCommands(snapshot)
      : options.workItems.listSessionCommands(session.id);
    const discovered = discoveredAgentCommands(reported);
    const available = supported.filter((name) => (pi && name === "compact")
      || (reported.some((entry) => entry.name === name) && names.filter((observed) => observed === name).length === 1));
    return c.json({ commands: [
      ...available.map((name) => ({
        ...reported.find((entry) => entry.name === name), name,
        description: reported.find((entry) => entry.name === name)?.description ?? "压缩当前绑定会话",
        source: "agent", status: "available",
      })),
      ...discovered.filter((entry) => !available.some((name) => name === entry.name)).map((entry) => ({
        ...entry,
        unavailableReason: isNativeSessionCommand(entry.name)
          ? readiness.reason ?? (supported.includes(entry.name) ? "not_reported" : "unsupported_backend")
          : "unverified_command",
      })),
    ] });
  });

  app.get("/v1/sessions/:session_id/observations/:kind", (c) => {
    const kind = c.req.param("kind");
    if (kind !== "context" && kind !== "usage" && kind !== "goal") return c.json({ error: "unknown_observation" }, 404);
    const session = options.catalog.getSession(c.req.param("session_id"));
    if (!session) return c.json({ error: "session_not_found" }, 404);
    let observation = session.providerSessionId && options.workItems.getProviderObservation(session.id,
      session.providerSessionId, kind === "goal" ? "session_info_update" : "usage_update");
    if (kind !== "goal" && session.providerSessionId) {
      const metrics = options.workItems.getProviderObservation(session.id, session.providerSessionId, "pi_session_metrics");
      if (metrics && (!observation || metrics.observedAt > observation.observedAt)) observation = metrics;
    }
    if (kind === "goal" && session.providerSessionId) {
      const saved = options.workItems.getLatestCommandObservation(observationNamespace(session.id, session.providerSessionId, "goal"));
      const result = saved?.response as SessionCompactionResult | undefined;
      if (result?.status === "completed" && result.goal !== undefined && result.observedAt
        && (!observation || result.observedAt >= observation.observedAt)) {
        observation = { payload: { goal: result.goal }, observedAt: result.observedAt };
      }
    }
    return c.json({ text: describeSessionObservation(kind, observation || undefined) });
  });

  app.get("/v1/sessions/:session_id/review-result", (c) => {
    if (!isLocalManagementRequest(c.req.raw)) return c.json({ error: "local_management_only" }, 403);
    const session = options.catalog.getSession(c.req.param("session_id"));
    if (!session?.providerSessionId) return c.json({ text: null });
    const reportId = c.req.query("report");
    if (reportId !== undefined && !/^[0-9a-f]{64}$/.test(reportId)) return c.json({ error: "invalid_review_report_id" }, 400);
    const namespace = observationNamespace(session.id, session.providerSessionId, "review");
    const receipt = reportId ? options.workItems.getIdempotencyRecord(namespace, reportId) : options.workItems.getLatestCommandObservation(namespace);
    const result = receipt?.response as SessionCompactionResult | undefined;
    return c.json({ text: result?.status === "completed" ? result.output ?? null : null });
  });

  const rememberBoundCommand = (record: BoundCommandReceipt, result: SessionCompactionResult) => {
    if (result.status === "completed") {
      if (record.command === "goal" && result.goal !== undefined && result.observedAt) {
        options.workItems.putIdempotencyResponse(observationNamespace(record.sessionId, record.providerId, "goal"), record.requestId, result, result.observedAt);
      } else if (record.command.startsWith("review") && result.output) {
        options.workItems.putIdempotencyResponse(observationNamespace(record.sessionId, record.providerId, "review"), record.requestId, result, result.observedAt);
      }
    }
    if (result.status !== "unknown") options.workItems.putIdempotencyResponse(`${record.namespace}:result`, record.key, result);
  };

  const compactBoundSession = async (
    session: NonNullable<ReturnType<SessionCatalogStore["getSession"]>>,
    providerId: string,
    instructions: string,
    namespace: string,
    key: string,
    actor: unknown,
    command: NativeSessionCommand = "compact",
    origin?: { slot: ChannelSlot; sourceMessageId: string; senderId: string },
  ): Promise<SessionCompactionResult | "key_conflict"> => {
    if (!session.cwd || !session.providerSessionId || providerId !== session.providerSessionId) {
      return { status: "rejected", reason: "session_missing" };
    }
    if (!options.runner) return { status: "rejected", reason: "unsupported" };
    const terminal = `${namespace}:result`;
    const requestId = commandRequestId(namespace, key);
    const fingerprint = createHash("sha256").update(JSON.stringify([
      actor, session.id, session.agentId, session.cwd, providerId, session.model, instructions, ...(command === "compact" ? [] : [command]),
    ])).digest("hex");
    const record: BoundCommandReceipt = { namespace, key, requestId, sessionId: session.id, providerId, command };
    const admission = options.workItems.withSessionTransaction((tx) => {
      const prior = tx.getIdempotencyResponse<string>(namespace, key);
      if (prior !== undefined) return prior === fingerprint ? "replay" : "conflict";
      if (options.isMaintenance?.() || tx.getRuntime(session.id)?.activeRunId || tx.countQueuedTurns(session.id) > 0) return "busy";
      if (origin) {
        const sourceKey = nativeCommandSourceKey(origin.slot, origin.sourceMessageId);
        const saved = tx.getIdempotencyResponse<ChannelCommandReceipt>(NATIVE_COMMAND_SOURCES, sourceKey);
        if (saved && saved.requestId !== requestId) return "conflict";
        tx.putIdempotencyResponse(NATIVE_COMMAND_SOURCES, sourceKey, {
          ...record, conversationId: origin.slot.conversationId, senderId: origin.senderId,
        } satisfies ChannelCommandReceipt);
      }
      tx.putIdempotencyResponse(namespace, key, fingerprint);
      return "dispatch";
    });
    if (admission === "conflict") return "key_conflict";
    if (admission === "busy") return { status: "rejected", reason: "busy" };
    if (admission === "replay") {
      const prior = options.workItems.getIdempotencyResponse(terminal, key) as SessionCompactionResult | undefined;
      if (prior) return prior;
      try {
        const recovered = await options.runner.readCompactionResult(providerId, requestId);
        rememberBoundCommand(record, recovered);
        return recovered;
      } catch {
        return { status: "unknown" };
      }
    }
    let result: SessionCompactionResult;
    try {
      result = await options.runner.compactSession(providerId, {
        backend: session.agentId, cwd: session.cwd, requestId, instructions, model: session.model ?? undefined, command,
      });
    } catch {
      result = { status: "unknown" };
    }
    rememberBoundCommand(record, result);
    return result;
  };

  app.post("/v1/sessions/:session_id/compact", async (c) => {
    if (!isLocalManagementRequest(c.req.raw)) return c.json({ error: "local_management_only" }, 403);
    const session = options.catalog.getSession(c.req.param("session_id"));
    if (!session) return c.json({ error: "session_not_found" }, 404);
    const body = await readJson(c);
    const key = c.req.header("idempotency-key");
    const instructions = body?.instructions ?? "";
    const command = body?.command ?? "compact";
    if (!key || key.length > 128 || typeof instructions !== "string" || instructions.length > 4096
      || typeof body?.provider_session_id !== "string" || !isNativeSessionCommand(command)) {
      return c.json({ error: "invalid_compaction_request" }, 400);
    }
    const result = await compactBoundSession(session, body.provider_session_id, instructions,
      `session:compact:${session.id}`, key, "web/local", command);
    return result === "key_conflict" ? c.json({ error: "compaction_key_conflict" }, 409) : c.json(result);
  });

  app.post("/v1/channels/compact", async (c) => {
    if (!isNativeChannelRequest(c.req.raw)) return c.json({ error: "channel_origin_required" }, 403);
    const body = await readJson(c);
    const slot = parseChannelSlot(body?.slot);
    const command = body?.command ?? "compact";
    if (!slot || (slot.channel !== "feishu" && slot.channel !== "telegram")
      || typeof body?.sender_id !== "string" || !body.sender_id
      || typeof body.message_id !== "string" || !body.message_id || body.message_id.length > 128
      || typeof body.private_chat !== "boolean" || typeof body.instructions !== "string" || body.instructions.length > 4096
      || !isNativeSessionCommand(command)
      || (body.source_message_id !== undefined && (typeof body.source_message_id !== "string" || !body.source_message_id || body.source_message_id.length > 128))) {
      return c.json({ error: "invalid_compaction_request" }, 400);
    }
    const config = options.configStore?.get();
    const admins = slot.channel === "feishu" ? config?.access?.admins : config?.telegram?.admins;
    if (!body.private_chat && !admins?.includes(body.sender_id)) return c.json({ error: "compaction_forbidden" }, 403);
    const session = options.catalog.getChannelSession(slot);
    if (!session?.providerSessionId) return c.json({ status: "rejected", reason: "session_missing" });
    const result = await compactBoundSession(session, session.providerSessionId, body.instructions,
      `channel:compact:${slot.channel}`, body.message_id, [body.sender_id, slot], command,
      { slot, sourceMessageId: typeof body.source_message_id === "string" ? body.source_message_id : body.message_id, senderId: body.sender_id });
    if (result === "key_conflict") return c.json({ error: "compaction_key_conflict" }, 409);
    if (!body.private_chat && result.status === "completed" && result.output) {
      return c.json(publicReviewReceipt(result.output, commandRequestId(`channel:compact:${slot.channel}`, body.message_id)));
    }
    return c.json(result);
  });

  app.post("/v1/channels/command-receipt", async (c) => {
    if (!isNativeChannelRequest(c.req.raw)) return c.json({ error: "channel_origin_required" }, 403);
    const body = await readJson(c);
    const slot = parseChannelSlot(body?.slot);
    if (!slot || (slot.channel !== "feishu" && slot.channel !== "telegram")
      || typeof body?.sender_id !== "string" || !body.sender_id || typeof body.source_message_id !== "string"
      || !body.source_message_id || body.source_message_id.length > 128
      || typeof body.private_chat !== "boolean" || typeof body.cancel !== "boolean") {
      return c.json({ error: "invalid_command_receipt_request" }, 400);
    }
    const config = options.configStore?.get();
    const admins = slot.channel === "feishu" ? config?.access?.admins : config?.telegram?.admins;
    if (!body.private_chat && !admins?.includes(body.sender_id)) return c.json({ status: "rejected", reason: "forbidden" });
    const record = options.workItems.getIdempotencyResponse(NATIVE_COMMAND_SOURCES,
      nativeCommandSourceKey(slot, body.source_message_id)) as ChannelCommandReceipt | undefined;
    // A Feishu group-level command can acquire a topic rooted at itself when quoted.
    const root = slot.conversationId.split("|", 1)[0]!;
    const rootQuote = slot.channel === "feishu" && record?.conversationId === `${root}|`
      && slot.conversationId === `${root}|${body.source_message_id}`;
    if (!record || record.senderId !== body.sender_id || (record.conversationId !== slot.conversationId && !rootQuote)) {
      return c.json({ status: "not_found" });
    }
    const prior = options.workItems.getIdempotencyResponse(`${record.namespace}:result`, record.key) as SessionCompactionResult | undefined;
    if (prior) return c.json(prior.status === "completed"
      ? prior.output ? publicReviewReceipt(prior.output, record.requestId) : { status: "completed" } : prior);
    if (!options.runner) return c.json({ status: "unknown" });
    const result = await options.runner.inspectSessionCommand(record.providerId, record.requestId, body.cancel).catch(() => ({ status: "unknown" as const }));
    if (result.status === "completed" || result.status === "rejected") rememberBoundCommand(record, result);
    return c.json(result.status === "completed"
      ? result.output ? publicReviewReceipt(result.output, record.requestId) : { status: "completed" } : result);
  });

  app.patch("/v1/sessions/:session_id", async (c) => {
    const session = options.catalog.getSession(c.req.param("session_id"));
    if (!session) return c.json({ error: "session_not_found" }, 404);
    const body = await readJson(c);
    if (!body) return c.json({ error: "invalid_session_update" }, 400);
    if (body.trashed!==undefined && (!isLocalManagementRequest(c.req.raw)||c.req.header("x-codebridge-run-id"))) return c.json({error:"local_management_only"},403);
    if (body.trashed !== undefined && (body.trashed!==true || body.archived!==true || !trash || Object.keys(body).length!==2))
      return c.json({error:"invalid_trash_request"},400);
    if (body.archived===true && isBusy(session.id)) return c.json({error:"session_busy",message:"请先结束会话运行并处理队列"},409);
    const update: UpdateSessionInput = {};
    if (Object.hasOwn(body, "title")) {
      if (typeof body.title !== "string" || !body.title.trim()) {
        return c.json({ error: "title must be a non-empty string" }, 400);
      }
      update.title = body.title.trim();
    }
    if (Object.hasOwn(body, "model")) {
      if (body.model !== null && (typeof body.model !== "string" || !body.model.trim())) {
        return c.json({ error: "model must be a non-empty string or null" }, 400);
      }
      update.model = body.model === null ? null : (body.model as string).trim();
    }
    if (Object.hasOwn(body, "permission_mode")) {
      if (body.permission_mode !== null && (typeof body.permission_mode !== "string" || !body.permission_mode.trim())) {
        return c.json({ error: "permission_mode must be a non-empty string or null" }, 400);
      }
      update.permissionMode = body.permission_mode === null ? null : (body.permission_mode as string).trim();
    }
    if (Object.hasOwn(body, "effort")) {
      if (body.effort !== null && (typeof body.effort !== "string" || !body.effort.trim())) {
        return c.json({ error: "effort must be a non-empty string or null" }, 400);
      }
      update.effort = body.effort === null ? null : (body.effort as string).trim();
    }
    if (Object.hasOwn(body, "config_overrides")) {
      const configOverrides = parseConfigOverrides(body.config_overrides);
      if (!configOverrides) {
        return c.json({ error: "config_overrides must contain only string or boolean values" }, 400);
      }
      update.configOverrides = configOverrides;
    }
    for (const field of ["pinned", "archived"] as const) {
      if (!Object.hasOwn(body, field)) continue;
      if (typeof body[field] !== "boolean") {
        return c.json({ error: `${field} must be a boolean` }, 400);
      }
      update[field] = body[field];
    }
    if (!Object.keys(update).length) return c.json({ error: "invalid_session_update" }, 400);
    const updated=options.catalog.updateSession(session.id, update)!;
    if(trash && body.archived!==undefined) trash.update(rows=>{
      if(body.trashed===true && updated.archivedAt)rows[session.id]=updated.archivedAt;
      else delete rows[session.id];
      return rows;
    });
    return c.json({...toApiSession(updated),...(body.archived!==undefined?{trashed:body.trashed===true}:{})});
  });

  app.post("/v1/sessions/:session_id/messages", async (c) => {
    let session = options.catalog.getSession(c.req.param("session_id"));
    const body = await readJson(c);
    if (!session) return c.json({ error: "session_not_found" }, 404);
    if (!body || typeof body.message !== "string" || !body.message.trim()) {
      return c.json({ error: "message is required" }, 400);
    }
    if (!session.cwd && options.defaultCwd) {
      session = options.catalog.updateSession(session.id, { cwd: options.defaultCwd })!;
    }
    const attachmentInput = parseMessageAttachments(body.attachments);
    if (!attachmentInput) return c.json({ error: "invalid_attachments" }, 400);
    const idempotencyKey = c.req.header("idempotency-key");
    if (idempotencyKey) {
      const cached = options.workItems.getIdempotencyResponse(`session:message:${session.id}`, idempotencyKey);
      if (cached !== undefined) return c.json(cached, 202);
    }

    const task = session.taskRecordId
      ? options.workItems.getWorkItem(session.taskRecordId)
      : undefined;
    const model = Object.hasOwn(body, "model") ? asNullableString(body.model) : session.model;
    const effort = Object.hasOwn(body, "effort") ? asNullableString(body.effort) : session.effort;
    const permissionMode = Object.hasOwn(body, "permission_mode")
      ? asNullableString(body.permission_mode)
      : session.permissionMode;
    const workItem =
      task ??
      options.workItems.createWorkItem({
        title: deriveTitle(body.message),
        mode: "auto",
        conversationId: `conv_${session.id.slice("sess_".length)}`,
        agentId: session.agentId,
        workflowId: null,
        workflowRevision: null,
        workspaceScope: session.cwd ? [session.cwd] : [],
        riskLevel: "read_only",
      });
    let attachments;
    try {
      attachments = attachmentInput.map((attachment) => options.workItems.createMessageAttachment({
        workItemId: workItem.id,
        name: attachment.name,
        mimeType: attachment.mimeType,
        dataBase64: attachment.dataBase64,
      }));
    } catch (error) {
      return c.json({ error: "invalid_attachments", detail: error instanceof Error ? error.message : String(error) }, 400);
    }
    const event = options.workItems.appendEvent({
      workItemId: workItem.id,
      type: "MESSAGE_RECEIVED",
      actor: "user",
      payload: { message: body.message, attachment_ids: attachments.map((attachment) => attachment.id) },
    });
    options.catalog.updateSession(session.id, {
      taskRecordId: workItem.id,
      model,
      effort,
      permissionMode,
      title: session.title ?? deriveTitle(body.message),
      status: "active",
    });
    if (!task && options.discovery && session.cwd) {
      void options.discovery.observe(session.cwd, workItem.id).catch((error) => {
        options.workItems.appendEvent({
          workItemId: workItem.id,
          type: "AGENT_EVENT",
          actor: "system",
          payload: {
            kind: "discovery_failed",
            message: error instanceof Error ? error.message : String(error),
          },
        });
      });
    }
    const response = {
        request_id: `req_${randomUUID().replaceAll("-", "")}`,
        accepted: true,
        session_id: session.id,
        task_record_id: workItem.id,
        event_id: event.eventId,
        sequence: event.sequence,
        attachment_ids: attachments.map((attachment) => attachment.id),
      };
    if (idempotencyKey) options.workItems.putIdempotencyResponse(`session:message:${session.id}`, idempotencyKey, response);
    return c.json(response, 202);
  });

  app.get("/v1/sessions/:session_id/runs", (c) => {
    const session = options.catalog.getSession(c.req.param("session_id"));
    if (!session) return c.json({ error: "session_not_found" }, 404);
    if (!session.taskRecordId) return c.json({ runs: [] });
    return c.json({ runs: options.workItems.listRuns(session.taskRecordId).map((run) => toApiRun(run, session.id)) });
  });

  app.post("/v1/sessions/:session_id/cancel", async (c) => {
    const session = options.catalog.getSession(c.req.param("session_id"));
    if (!session) return c.json({ error: "session_not_found" }, 404);
    if (!session.taskRecordId) return c.json({ stopped: false });
    const run = options.workItems.listRuns(session.taskRecordId).reverse().find((candidate) => ["queued", "running", "waiting"].includes(candidate.status));
    if (!run) return c.json({ stopped: false });
    if (options.executor) await options.executor.cancelRunAndWait(run.id);
    else {
      options.workItems.updateRunStatus(run.id, "cancelled");
      options.workItems.appendEvent({
        workItemId: run.workItemId,
        runId: run.id,
        type: "RUN_CANCELLED",
        actor: "user",
        target: run.id,
      });
    }
    return c.json({ stopped: true, run_id: run.id });
  });

  app.post("/v1/sessions/:session_id/runs", async (c) => {
    const session = options.catalog.getSession(c.req.param("session_id"));
    if (!session) return c.json({ error: "session_not_found" }, 404);
    const body = await readJson(c);
    const task = session.taskRecordId ? options.workItems.getWorkItem(session.taskRecordId) : undefined;
    if (!task) return c.json({ error: "message_required", message: "先向 Session 发送消息" }, 409);
    const idempotencyKey = c.req.header("idempotency-key");
    if (idempotencyKey) {
      const cached = options.workItems.getIdempotencyResponse(`session:run:${session.id}`, idempotencyKey);
      if (cached !== undefined) return c.json(cached, 202);
    }
    const model = body && Object.hasOwn(body, "model") ? asNullableString(body.model) : session.model;
    const effort = body && Object.hasOwn(body, "effort") ? asNullableString(body.effort) : session.effort;
    const permissionMode = body && Object.hasOwn(body, "permission_mode")
      ? asNullableString(body.permission_mode)
      : session.permissionMode;
    options.catalog.updateSession(session.id, { model, effort, permissionMode });
    const runId = `run_${randomUUID().replaceAll("-", "")}`;
    const run = options.workItems.createRun({
      id: runId,
      workItemId: task.id,
      mode: "auto",
      executionKind: "agent",
      agentId: session.agentId,
      planId: null,
      planIrHash: null,
      workflowRevision: null,
    });
    if (options.executor) void options.executor.execute(run.id).catch(() => {});
    const response = {
      run_id: run.id,
      status: run.status,
      plan_id: run.planId,
      workflow_revision: run.workflowRevision,
    };
    if (idempotencyKey) options.workItems.putIdempotencyResponse(`session:run:${session.id}`, idempotencyKey, response);
    return c.json(response, 202);
  });

  app.post("/v1/sessions/:session_id/resume", (c) => {
    const session = options.catalog.getSession(c.req.param("session_id"));
    if (!session) return c.json({ error: "session_not_found" }, 404);
    if (!session.providerSessionId) return c.json({ error: "provider_session_not_bound" }, 409);
    return c.json(toApiSession(options.catalog.updateSession(session.id, { status: "active" })!));
  });

  app.post("/v1/sessions/:session_id/fork", async (c) => {
    const session = options.catalog.getSession(c.req.param("session_id"));
    if (!session) return c.json({ error: "session_not_found" }, 404);
    if (!options.runner) return c.json({ error: "runner_unavailable" }, 503);
    if (!session.providerSessionId || !session.cwd) {
      return c.json({ error: "provider_session_not_bound" }, 409);
    }
    const body = await readJson(c);
    const targetCwd = asNullableString(body?.target_cwd) ?? session.cwd;
    const result = await options.runner.forkSession(
      session.agentId,
      session.cwd,
      session.providerSessionId,
      targetCwd,
    );
    if (!result.ok || !result.sessionId) return c.json(result, 409);
    const forked = options.catalog.createSession({
      agentId: session.agentId,
      providerSessionId: result.sessionId,
      model: asNullableString(body?.model) ?? session.model,
      effort: asNullableString(body?.effort) ?? session.effort,
      configOverrides: session.configOverrides,
      permissionMode: asNullableString(body?.permission_mode) ?? session.permissionMode,
      folderId: session.folderId,
      cwd: result.cwd ?? targetCwd,
      additionalDirectories: session.additionalDirectories,
      title: asNullableString(body?.title) ?? session.title,
    });
    return c.json(toApiSession(forked), 201);
  });

  app.post("/v1/directories/authorize", async (c) => {
    if (!options.runner) return c.json({ ok: false, error: "runner_unavailable" }, 503);
    const body = await readJson(c);
    if (!body || typeof body.path !== "string" || !body.path.trim()) return c.json({ ok: false, error: "path is required" }, 400);
    const result = await options.runner.authorizeDirectory(body.path);
    return c.json(result, result.ok ? 200 : 403);
  });

  app.post("/v1/sessions/:session_id/close", async (c) => {
    const session = options.catalog.getSession(c.req.param("session_id"));
    if (!session) return c.json({ error: "session_not_found" }, 404);
    if (options.runner && session.providerSessionId && session.cwd) {
      const result = await options.runner.closeSession(session.agentId, session.cwd, session.providerSessionId);
      if (!result.ok) return c.json(result, 409);
    }
    return c.json(toApiSession(options.catalog.updateSession(session.id, { status: "closed" })!));
  });

  app.delete("/v1/sessions/:session_id", async (c) => {
    const session = options.catalog.getSession(c.req.param("session_id"));
    if (!session) return c.json({ error: "session_not_found" }, 404);
    if (trash && (!session.archivedAt || trash.read()[session.id]!==session.archivedAt ||
        c.req.header("if-match")!==session.updatedAt || !isLocalManagementRequest(c.req.raw) || c.req.header("x-codebridge-run-id")))
      return c.json({error:"trash_required",message:"请在回收站核对最新会话，再确认永久删除"},409);
    if (isBusy(session.id)) return c.json({error:"session_busy",message:"会话仍有运行或排队中的消息"},409);
    if (options.runner && session.providerSessionId && session.cwd) {
      const result = await options.runner.deleteSession(session.agentId, session.cwd, session.providerSessionId);
      if (!result.ok) return c.json(result, 409);
    }
    if (!options.catalog.deleteSession(session.id)) return c.json({ error: "session_not_found" }, 404);
    if(trash?.read()[session.id]) trash.update(rows=>{delete rows[session.id];return rows});
    return c.body(null, 204);
  });

  app.use("/v1/deliveries/:turn_id/*", async (c,next) => {
    if (!isNativeChannelRequest(c.req.raw)) return c.json({error:"untrusted_channel"},403);
    const id = c.req.param("turn_id");
    const channel = options.workItems.getTurn(id)?.message.actorRef?.channel;
    if (isPairedChannel(channel)) {
      const paired = channel === "slack" ? options.slack?.() : options.bot?.(channel);
      if (c.req.path.endsWith("/complete")) {
        const body = await readJson(c);
        if (typeof body?.owner !== "string" || !paired?.canComplete(id,body.owner))
          return c.json({error:channel==="slack" ? "slack_delivery_pending" : "bot_delivery_pending"},409);
      }
    }
    await next();
  });

  app.get("/v1/deliveries", (c) => {
    if (isPairedChannel(c.req.query("channel")) && !isNativeChannelRequest(c.req.raw))
      return c.json({error:"untrusted_channel"},403);
    const channel = c.req.query("channel");
    if (!channel) return c.json({ error: "channel_required" }, 400);
    return c.json({
      deliveries: options.workItems.listDeliveries(channel, c.req.query("surface_message_id"), c.req.query("message_id")),
    });
  });

  app.post("/v1/deliveries/:turn_id/claim", async (c) => {
    const body = await readJson(c);
    const owner = typeof body?.owner === "string" && body.owner
      ? body.owner
      : null;
    if (!owner) return c.json({ error: "owner_required" }, 400);
    const now = new Date();
    const claimed = options.workItems.withSessionTransaction((tx) =>
      tx.claimDelivery(
        c.req.param("turn_id"),
        owner,
        now.toISOString(),
        new Date(now.getTime() + 60_000).toISOString(),
      ),
    );
    return c.json({ claimed });
  });

  app.post("/v1/deliveries/:turn_id/ack", async (c) => {
    const body = await readJson(c);
    const owner = typeof body?.owner === "string" && body.owner
      ? body.owner
      : null;
    const surfaceMessageId = typeof body?.surface_message_id === "string"
      ? body.surface_message_id
      : null;
    const surfaceCardId = typeof body?.surface_card_id === "string"
      ? body.surface_card_id
      : undefined;
    if (!owner || !surfaceMessageId) {
      return c.json({ error: "owner_and_surface_message_id_required" }, 400);
    }
    const acked = options.workItems.withSessionTransaction((tx) =>
      tx.ackDelivery(
        c.req.param("turn_id"),
        owner,
        surfaceMessageId,
        surfaceCardId,
      ),
    );
    return c.json({ acked });
  });

  app.post("/v1/deliveries/:turn_id/complete", async (c) => {
    const body = await readJson(c);
    const owner = typeof body?.owner === "string" && body.owner
      ? body.owner
      : null;
    if (!owner) return c.json({ error: "owner_required" }, 400);
    const completed = options.workItems.withSessionTransaction((tx) =>
      tx.completeDelivery(c.req.param("turn_id"), owner),
    );
    return c.json({ completed });
  });

  app.post("/v1/sessions/:session_id/approval", async (c) => {
    if (!options.approvals) {
      return c.json({ resolved: false, error: "approval_unavailable" }, 503);
    }
    const session = options.catalog.getSession(c.req.param("session_id"));
    if (!session?.taskRecordId) return c.json({ resolved: false });
    const body = await readJson(c);
    const runId = typeof body?.run_id === "string" ? body.run_id : undefined;
    const approvalId = typeof body?.approval_id === "string"
      ? body.approval_id
      : undefined;
    if (!runId || !approvalId) {
      return c.json({ error: "run_id_and_approval_id_required" }, 400);
    }
    const runs = options.workItems.listRuns(session.taskRecordId);
    const run = runs.find((candidate) => candidate.id === runId);
    if (!run) return c.json({ resolved: false });
    const pending = options.approvals
      .listForRun(run.id)
      .find((approval) =>
        approval.status === "requested"
        && approval.id === approvalId,
      );
    if (!pending) return c.json({ resolved: false });
    const approve = body?.approve === true;
    const record = approve
      ? options.approvals.grant(pending.id, "channel")
      : options.approvals.revoke(pending.id, "channel");
    if (
      !record
      || (approve ? record.status !== "granted" : record.status !== "revoked")
    ) {
      return c.json({ resolved: false });
    }
    if (approve) {
      options.workItems.requeueRun(run.id);
      if (options.executor) void options.executor.execute(run.id).catch(() => {});
    } else if (options.executor) {
      options.executor.cancelRun(run.id);
    } else {
      options.workItems.updateRunStatus(run.id, "cancelled");
      options.workItems.appendEvent({
        workItemId: run.workItemId,
        runId: run.id,
        type: "RUN_CANCELLED",
        actor: "channel",
        target: run.id,
        payload: { approval_id: record.id, reason: "approval_rejected" },
      });
    }
    return c.json({ resolved: true, approval_id: record.id });
  });

  app.post("/v1/channels/:channel/conversations/:conversation_id/reset", async (c) => {
    const body = await readJson(c);
    const rawAgentId = body?.agent_id;
    const rawWorkspaceKey = body?.workspace_key;
    const rawGeneration = body?.generation;
    if (
      typeof rawAgentId !== "string"
      || typeof rawWorkspaceKey !== "string"
      || !Number.isSafeInteger(rawGeneration)
    ) {
      return c.json({ reset: false });
    }
    return c.json({
      reset: options.catalog.unbindChannelConversation({
        channel: c.req.param("channel"),
        conversationId: c.req.param("conversation_id"),
        agentId: rawAgentId,
        workspaceKey: rawWorkspaceKey,
        generation: Number(rawGeneration),
      }),
    });
  });

  // D6：/resume —— 幂等先于建 Session，Lease 预检（UX）后原子建+绑。
  // 真 Claim 由 executor 在 Run 前执行；此处 busy 只读预检，不影响旧 Run。
  app.post("/v1/channels/:channel/conversations/:conversation_id/resume", async (c) => {
    const body = await readJson(c);
    if (
      !body
      || typeof body.provider_session_id !== "string"
      || !body.provider_session_id.trim()
    ) {
      return c.json({ error: "provider_session_id is required" }, 400);
    }
    const channel = c.req.param("channel");
    const conversationId = c.req.param("conversation_id");
    // 禁止 fallback：agent 必须显式存在且健康，否则 lease 键 (agent_id, provider_session_id)
    // 会用错 agent，导致跨 agent 开同一 ACP session。
    const agent = typeof body.agent_id === "string"
      ? currentProfiles().get(body.agent_id)
      : undefined;
    if (!agent) {
      return c.json({ error: "agent_id must reference a registered Agent" }, 400);
    }
    if (agent.status !== "healthy") {
      return c.json({ error: "agent_unavailable", status: agent.status }, 409);
    }
    const generation = Number.isSafeInteger(body.generation)
      ? Number(body.generation)
      : 0;
    const slot: ChannelSlot = {
      channel,
      conversationId,
      agentId: agent.agentId,
      workspaceKey: typeof body.workspace_key === "string" && body.workspace_key
        ? body.workspace_key
        : canonicalWorkspaceKey(options.defaultCwd ?? "").key,
      generation,
    };
    const providerSessionId = body.provider_session_id;
    // 幂等：槽位已绑同 provider session → 直接返回，不重复建 Session。
    const bound = options.catalog.getChannelSession(slot);
    if (bound?.providerSessionId === providerSessionId) {
      return c.json({ session_id: bound.id });
    }
    // Lease 预检（UX，只读）：provider session 正被其他 run 持有 → busy。
    const liveLease = options.workItems.findLiveProviderLease(
      agent.agentId,
      providerSessionId,
      new Date().toISOString(),
    );
    if (liveLease) {
      return c.json({
        error: "provider_session_busy",
        detail: `provider session ${providerSessionId} 正被 run ${liveLease.runId} 使用`,
      }, 409);
    }
    try {
      const session = options.catalog.createAndBindHistoricalSession(
        slot,
        providerSessionId,
      );
      return c.json({ session_id: session.id });
    } catch (error) {
      if (error instanceof Error && error.message === "slot_already_bound") {
        return c.json({ error: "slot_already_bound" }, 409);
      }
      throw error;
    }
  });

  app.post("/v1/channels/command-context", async (c) => {
    const body = await readJson(c);
    const slot = parseChannelSlot(body?.slot);
    if (!slot) return c.json({ error: "invalid_slot" }, 400);
    const session = options.catalog.getChannelSession(slot);
    if (!session) {
      return c.json({
        session_id: null,
        active_run_id: null,
        provider_session_id: null,
      });
    }
    const runtime = options.workItems.getSessionRuntime(session.id);
    const usage = options.workItems.getContextUsage(session.id);
    // The catalog row is bumped at submit/run start; runtime is bumped by every event, incl. run end.
    const lastActivityAt = [session.updatedAt, runtime?.updatedAt]
      .filter((value): value is string => Boolean(value))
      .sort()
      .at(-1) ?? null;
    return c.json({
      session_id: session.id,
      active_run_id: runtime?.activeRunId ?? null,
      provider_session_id: session.providerSessionId,
      last_activity_at: lastActivityAt,
      context_used: usage?.latest.used ?? null,
      context_size: usage?.latest.size ?? null,
      context_first_used: usage?.first.used ?? null,
      queued_turns: options.workItems.listQueuedTurns(session.id, { limit: 1 }).total,
    });
  });

  app.post("/v1/runs/:run_id/permission", async (c) => {
    if (!options.runner) {
      return c.json({ resolved: false, error: "runner_unavailable" }, 503);
    }
    const body = await readJson(c);
    if (typeof body?.approve !== "boolean" || body.request_id !== undefined && (typeof body.request_id !== "string" || !body.request_id)) {
      return c.json({ error: "approve (boolean) is required" }, 400);
    }
    const run=options.workItems.getRun(c.req.param("run_id"));
    const source=run?.turnId ? options.workItems.getTurn(run.turnId)?.message : undefined;
    if(isPairedChannel(source?.actorRef?.channel) || (source?.acpRevision &&
        (!localWorkbench(c.req.raw) || !body.request_id))) return c.json({resolved:false,error:"permission_scope_invalid"},403);
    const resolved = await options.runner.resolvePermission(
      c.req.param("run_id"),
      body.approve,
      ...(typeof body.request_id === "string" ? [body.request_id] : []),
    );
    if (!resolved && body.request_id) return c.json({ resolved: false, message: "权限请求已变化或已处理，未批准其他请求；请刷新后处理当前请求" }, 409);
    return c.json({ resolved });
  });

  app.post("/v1/runs/:run_id/steer", async (c) => {
    if (!options.runner) {
      return c.json({ ok: false, error: "runner_unavailable" }, 503);
    }
    const body = await readJson(c);
    if (typeof body?.prompt !== "string" || !body.prompt.trim()) {
      return c.json({ ok: false, error: "prompt is required" }, 400);
    }
    const run=options.workItems.getRun(c.req.param("run_id"));
    const message=run?.turnId ? options.workItems.getTurn(run.turnId)?.message : undefined;
    if (isPairedChannel(message?.actorRef?.channel) || message?.acpRevision) {
      return c.json({ok:false,error:"steer_unsupported",message:"这个会话不支持运行中补充，请等本轮结束后再发。"},409);
    }
    // Register before forwarding. Timeout or rejected ACK never resurrects the previous source.
    try {
      options.beforeSteer?.(c.req.param("run_id"), isNativeChannelRequest(c.req.raw)
        && typeof body.source_ref === "string" ? body.source_ref : undefined);
    } catch {
      // The Runner has not been called: this failure is provably not injected.
      return c.json({ ok: false, outcome: "not_sent", error: "当前任务来源或状态已变化，补充指令未发送；请刷新任务后再试" });
    }
    // 按 runId 直接打 Runner，不依赖 orchestrator 的 activeChatRuns。
    try {
      return c.json(await options.runner.steer(c.req.param("run_id"), body.prompt));
    } catch {
      return c.json({ ok: false, outcome: "unknown", error: "插队送达未确认，请查看当前任务进展；不会恢复旧消息的结案授权" });
    }
  });

  return app;
}

function providerHistoryError(c: Context, error: unknown) {
  const code = error instanceof Error ? error.message : String(error);
  if (code === "session_not_found") {
    return c.json({ error: code }, 404);
  }
  if (
    code === "provider_session_not_bound"
    || code === "provider_history_busy"
    || code === "provider_history_prefix_changed"
    || code === "provider_history_cursor_conflict"
  ) {
    return c.json({ error: code }, 409);
  }
  return c.json({ error: "provider_history_unavailable" }, 502);
}

async function syncProviderSessions(
  options: SessionApiOptions,
  profiles: Map<string, AgentProfile>,
  agentId: string | undefined,
  cwd: string,
): Promise<{ errors: string[] }> {
  if (!options.runner) return { errors: [] };
  const ids = agentId ? [agentId] : [...profiles.keys()];
  const errors: string[] = [];
  for (const id of ids) {
    const profile = profiles.get(id);
    if (!profile || profile.status !== "healthy" || options.instances?.get(id)) continue;
    try {
      const result = await options.runner.listSessions(id, cwd, { all: true, limit: 100 });
      for (const provider of result.sessions) {
        const existing = options.catalog.getByProviderSession(id, provider.id);
        const session = existing ?? options.catalog.createSession({
          agentId: id,
          providerSessionId: provider.id,
          cwd: provider.cwd,
          additionalDirectories: provider.additionalDirectories,
          title: provider.preview || null,
          updatedAt: provider.updatedAt,
        });
        options.catalog.updateSession(session.id, {
          providerSessionId: provider.id,
          cwd: provider.cwd,
          additionalDirectories: provider.additionalDirectories,
          title: session.title || provider.preview || null,
          status: session.status,
          updatedAt: provider.updatedAt,
        });
      }
      if (result.error) errors.push(result.error);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return { errors };
}

function resolveEffectiveDefaultAgentId(
  agents: AgentProfile[],
  defaultAgentId: string | null,
): string | null {
  if (defaultAgentId) {
    const saved = agents.find((agent) => agent.agentId === defaultAgentId && agent.setup?.canSelectDefault);
    if (saved) return saved.agentId;
    if (defaultAgentId.startsWith("acp-")) return null;
  }
  return agents.find((agent) => agent.setup?.canSelectDefault)?.agentId ?? null;
}

function mergeAgentSetup(
  agent: AgentProfile,
  setup: Parameters<typeof projectSetupState>[0],
): AgentProfile {
  const nextSetup = projectSetupState(setup);
  return {
    ...agent,
    status: projectAgentStatus(nextSetup),
    setup: nextSetup,
    setupManifest: cloneSetupManifest(agent.setupManifest),
    capabilities: [...agent.capabilities],
    models: [...agent.models],
    sessionFeatures: [...agent.sessionFeatures],
  };
}

function formatAgentSetupError(
  error: unknown,
  agent?: AgentProfile,
): Record<string, unknown> {
  const message = error instanceof Error ? error.message : String(error);
  const details = error && typeof error === "object" && "details" in error && typeof (error as { details?: unknown }).details === "string"
    ? (error as { details: string }).details
    : undefined;
  const code = error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : "agent_setup_failed";
  return {
    error: code,
    message,
    details,
    ...(agent ? { agent: toApiAgent(agent) } : {}),
  };
}

function errorStatus(error: unknown, fallback: number): number {
  if (error && typeof error === "object" && "status" in error && typeof (error as { status?: unknown }).status === "number") {
    return (error as { status: number }).status;
  }
  return fallback;
}

function toApiAgent(agent: AgentProfile): Record<string, unknown> {
  return {
    agent_id: agent.agentId,
    display_name: agent.displayName,
    adapter: agent.adapter,
    status: agent.status,
    capabilities: agent.capabilities,
    models: agent.models,
    session_features: agent.sessionFeatures,
    setup: agent.setup ? {
      installation: agent.setup.installation,
      configuration: agent.setup.configuration,
      runtime: agent.setup.runtime,
      version: agent.setup.version,
      executable_path: agent.setup.executablePath,
      diagnostic: agent.setup.diagnostic ? {
        stage: agent.setup.diagnostic.stage,
        code: agent.setup.diagnostic.code,
        message: agent.setup.diagnostic.message,
        details: agent.setup.diagnostic.details,
        exit_code: agent.setup.diagnostic.exitCode,
      } : undefined,
      can_select_default: agent.setup.canSelectDefault,
      can_create_session: agent.setup.canCreateSession,
    } : undefined,
    setup_manifest: agent.setupManifest ? {
      agent_id: agent.setupManifest.agentId,
      display_name: agent.setupManifest.displayName,
      adapter: agent.setupManifest.adapter,
      install_strategies: agent.setupManifest.installStrategies.map((strategy) => ({
        id: strategy.id,
        label: strategy.label,
        command: strategy.command,
        args: [...strategy.args],
        available: strategy.available,
        requires_confirmation: strategy.requiresConfirmation,
      })),
      configuration_owner: agent.setupManifest.configurationOwner,
      configuration_path: agent.setupManifest.configurationPath,
      documentation_url: agent.setupManifest.documentationUrl,
      supports_managed_configuration: agent.setupManifest.supportsManagedConfiguration,
    } : undefined,
  };
}

function toApiSession(session: ReturnType<SessionCatalogStore["getSession"]>): Record<string, unknown> {
  if (!session) throw new Error("session is required");
  return {
    schema_version: session.schemaVersion,
    session_id: session.id,
    agent_id: session.agentId,
    provider_session_id: session.providerSessionId,
    task_record_id: session.taskRecordId,
    model: session.model,
    effort: session.effort,
    config_overrides: session.configOverrides,
    permission_mode: session.permissionMode,
    folder_id: session.folderId,
    cwd: session.cwd,
    additional_directories: session.additionalDirectories,
    title: session.title,
    status: session.status,
    pinned_at: session.pinnedAt,
    archived_at: session.archivedAt,
    created_at: session.createdAt,
    updated_at: session.updatedAt,
  };
}

function toApiRun(run: ReturnType<SqliteEventStore["getRun"]>, sessionId: string): Record<string, unknown> {
  if (!run) throw new Error("run is required");
  return {
    schema_version: run.schemaVersion,
    run_id: run.id,
    session_id: sessionId,
    work_item_id: run.workItemId,
    agent_id: run.agentId,
    plan_id: run.planId,
    workflow_revision: run.workflowRevision,
    mode: run.mode,
    status: run.status,
    created_at: run.createdAt,
    updated_at: run.updatedAt,
  };
}

function toApiAttachment(attachment: ReturnType<SqliteEventStore["getMessageAttachment"]>): Record<string, unknown> {
  if (!attachment) throw new Error("attachment is required");
  return {
    schema_version: attachment.schemaVersion,
    id: attachment.id,
    work_item_id: attachment.workItemId,
    name: attachment.name,
    mime_type: attachment.mimeType,
    byte_size: attachment.byteSize,
    content_hash: attachment.contentHash,
    created_at: attachment.createdAt,
  };
}

const NATIVE_COMMAND_SOURCES = "channel:compact:source";

interface BoundCommandReceipt {
  namespace: string;
  key: string;
  requestId: string;
  sessionId: string;
  providerId: string;
  command: NativeSessionCommand;
}

interface ChannelCommandReceipt extends BoundCommandReceipt {
  senderId: string;
  conversationId: string;
}

function commandRequestId(namespace: string, key: string): string {
  return createHash("sha256").update(JSON.stringify([namespace, key])).digest("hex");
}

function publicReviewReceipt(output: string, reportId: string): SessionCompactionResult {
  const summary = { p0: 0, p1: 0, p2: 0, p3: 0 };
  for (const match of output.matchAll(/^\s*(?:[-*]|\d+\.)\s+(?:\*\*)?\[P([0-3])\]/gm)) {
    summary[`p${match[1]}` as keyof typeof summary]++;
  }
  return { status: "completed", reportId, reviewSummary: summary };
}

function nativeCommandSourceKey(slot: ChannelSlot, sourceMessageId: string): string {
  return createHash("sha256").update(JSON.stringify([slot.channel, slot.conversationId.split("|", 1)[0], sourceMessageId])).digest("hex");
}

function observationNamespace(sessionId: string, providerId: string, kind: "goal" | "review"): string {
  return `session:observed-${kind}:${sessionId}:${createHash("sha256").update(providerId).digest("hex")}`;
}

function describeSessionObservation(kind: SessionObservationKind, observation?: { payload: unknown; observedAt: string }): string {
  const data = observation?.payload as Record<string, unknown> | undefined;
  const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const tokens = new Intl.NumberFormat("zh-CN");
  const stamp = observation?.observedAt ? `（${observation.observedAt}）` : "";
  if (kind === "goal") {
    const goal = data?.goal as { status?: unknown; tokensUsed?: unknown; tokenBudget?: unknown } | null | undefined;
    if (goal === null) return "当前会话尚未设置目标。";
    const names = { active: "进行中", paused: "已暂停", blocked: "受阻", complete: "已完成", limited: "已达用量限制" };
    if (typeof goal?.status !== "string" || !Object.hasOwn(names, goal.status)) return "当前会话尚未上报目标状态。";
    const usage = count(goal.tokensUsed) ? `，目标已用 ${tokens.format(goal.tokensUsed)} tokens`
      + (count(goal.tokenBudget) ? `，预算 ${tokens.format(goal.tokenBudget)} tokens` : "") : "";
    return `目标最近状态${stamp} · ${names[goal.status as keyof typeof names]}${usage}。`;
  }
  if (data?.type === "pi_session_metrics") {
    if (kind === "context") {
      if (!count(data.contextWindow) || data.contextWindow === 0) return `Pi 最近上报${stamp} · 暂无上下文窗口数据。`;
      if (!count(data.contextTokens)) return `Pi 最近上报${stamp} · 窗口上限 ${tokens.format(data.contextWindow)} tokens，暂无上下文占用估算。`;
      return `Pi 最近上下文估算${stamp} · ${tokens.format(data.contextTokens)} / ${tokens.format(data.contextWindow)} tokens（${(data.contextTokens / data.contextWindow * 100).toFixed(1)}%）。`;
    }
    const fields = [["输入", data.inputTokens], ["输出", data.outputTokens], ["缓存读取", data.cacheReadTokens], ["缓存写入", data.cacheWriteTokens]] as const;
    const usage = fields.flatMap(([label, value]) => count(value) ? [`${label} ${tokens.format(value)} tokens`] : []);
    if (typeof data.cost === "number" && Number.isFinite(data.cost) && data.cost >= 0) usage.push(`SDK 成本估算 ${data.cost} USD`);
    return usage.length ? `Pi 会话累计统计${stamp} · ${usage.join("，")}。` : "当前会话尚未上报 Pi 用量。";
  }
  if (!count(data?.used) || !count(data.size) || data.size === 0) return "当前会话尚未上报上下文用量。";
  const window = `${tokens.format(data.used)} / ${tokens.format(data.size)} tokens（${(data.used / data.size * 100).toFixed(1)}%）`;
  if (kind === "context") return `最近上下文${stamp} · ${window}。`;
  const cost = data.cost as { amount?: unknown; currency?: unknown } | null | undefined;
  const amount = typeof cost?.amount === "number" && Number.isFinite(cost.amount) && cost.amount >= 0
    && typeof cost.currency === "string" && /^[A-Z]{3}$/.test(cost.currency)
    ? `，同次上报费用 ${cost.amount} ${cost.currency}` : "，同次上报未提供费用";
  return `会话最近用量${stamp} · ${window}${amount}。`;
}

async function readJson(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown> | null> {
  const body = await c.req.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;
}

function channelInputRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function parseChannelSlot(value: unknown): {
  channel: string;
  conversationId: string;
  agentId: string;
  workspaceKey: string;
  generation: number;
} | undefined {
  if (!value || typeof value !== "object") return undefined;
  const slot = value as Record<string, unknown>;
  if (
    typeof slot.channel !== "string"
    || typeof slot.conversation_id !== "string"
    || typeof slot.agent_id !== "string"
    || typeof slot.workspace_key !== "string"
    || !Number.isSafeInteger(slot.generation)
  ) {
    return undefined;
  }
  return {
    channel: slot.channel,
    conversationId: slot.conversation_id,
    agentId: slot.agent_id,
    workspaceKey: slot.workspace_key,
    generation: Number(slot.generation),
  };
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function parseConfigOverrides(value: unknown): Record<string, string | boolean> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const overrides: Record<string, string | boolean> = {};
  for (const [key, candidate] of Object.entries(value)) {
    if (!key.trim()) return null;
    if (typeof candidate === "boolean") overrides[key] = candidate;
    else if (typeof candidate === "string" && candidate.trim()) overrides[key] = candidate;
    else return null;
  }
  return overrides;
}

function parseMessageAttachments(value: unknown): Array<{ name: string; mimeType: string; dataBase64: string }> | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 10) return null;
  let totalBytes = 0;
  const attachments = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    if (typeof record.name !== "string" || !record.name.trim() || typeof record.data_base64 !== "string") return null;
    if (record.mime_type !== undefined && typeof record.mime_type !== "string") return null;
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(record.data_base64) || record.data_base64.length % 4 === 1) return null;
    const byteSize = Buffer.byteLength(record.data_base64, "base64");
    if (byteSize === 0 || byteSize > 10_000_000) return null;
    totalBytes += byteSize;
    if (totalBytes > 25_000_000) return null;
    attachments.push({
      name: record.name,
      mimeType: typeof record.mime_type === "string" && record.mime_type ? record.mime_type : "application/octet-stream",
      dataBase64: record.data_base64,
    });
  }
  return attachments;
}

function deriveTitle(message: string): string {
  const compact = message.replace(/\s+/g, " ").trim();
  return compact.length > 48 ? `${compact.slice(0, 47)}…` : compact;
}
