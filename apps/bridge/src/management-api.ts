import { registerRehearsals, type RehearsalSource } from "./group-rehearsal-api.js";
import {groupReplay,ReplayError,type ReplayContext} from "./group-replay.js";
import { resolveSandboxSource, sandboxInventory, SandboxSelectionError } from "./sandbox-sources.js";
import { runSandboxChecks, sandboxService } from "./group-sandbox.js";
import { registerTaskManagementRoutes } from "./task-management-api.js";
import { registerSystemSettings } from "./system-settings.js";
import { diagnoseTaskRuntime } from "./runtime-diagnostics.js";
import type { AgentTaskService } from "./agent-tasks.js";
import type { TaskAttentionService } from "./task-attention.js";
import type { AlertIncidentView, AppConfig } from "@codebridge/core";
import { ConnectionDirectory, type SlackControl } from "./connection-directory.js";
import { ChannelConnections } from "./channel-connections.js";
import { isLocalManagementRequest } from "./local-management.js";
import { registerPersonalAssistant } from "./personal-api.js";
import type { PersonalAssistant } from "./personal-assistant.js";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { AccessConfigSchema, ConfigSchema, ConfigStore, type ManagedChat, type ManagedAlertSourcePage, type ManagedChannel } from "@codebridge/core";
import { listPublishers, updatePublisher, publishersPath } from "./outbound-publishers.js";
import { fileRevision } from "./management-files.js";
import { ManagedRunbooks } from "./managed-runbooks.js";
import { LocalTaskManager, type CalendarTime } from "./managed-local-tasks.js";
import type { FeishuMessage } from "@codebridge/channel-feishu";
import { ClosureRuleCheckError, maintainClosureRule } from "./closure-rule-maintenance.js";

export interface ChannelSettings {
  catalog?:ManagedChannel["catalog"];
  groupAccess?: ManagedChannel["groupAccess"];
  superAdmin?: string; collaborationModel?: string; feishuGrants?: ManagedChannel["feishuGrants"];
  channel: "feishu" | "telegram"; configured: boolean; connected: boolean | null;
  credentialSource: string; administrators: string[]; allowedUsers: string[]; allowedChats: string[];
  dmMode?: string; dmAllowlist?: string[]; requireMention?: boolean;
  connection?: import("@codebridge/core").ManagedChannelConnection;
  scenarios?: Array<{ name: string; chats: string[]; requireMention?: boolean; enabled?: boolean }>;
}
export interface AlertSettings {
  channel: "feishu";
  chatId: string; senderAppIds: string[]; approverOpenIds: string[]; responsibleOpenIds?: string[]; runbookPath?: string;
  name?: string; enabled: boolean; groupEnabled?: boolean; pollIntervalMs: number;
}
export interface ManagementOptions {
  rehearsal?:RehearsalSource;
  replay?:ReplayContext;
  sandboxInfer?: (prompt:string)=>Promise<string>;
  personal?: PersonalAssistant;
  runtime?: Parameters<typeof diagnoseTaskRuntime>[1];
  groups?: Pick<import("./group-policy-runtime.js").GroupPolicyRuntime,"summary"|"restrict"|"management"|"grantVersions"> & Partial<Pick<import("./group-policy-runtime.js").GroupPolicyRuntime,"requestAccessChange"|"manageCapability"|"revokeTemporaryAccess"|"revokeReadLease"|"followups">>;
  isHostOwner?: (id: string) => boolean;
  store: ConfigStore; dataDir: string; token: string; local: LocalTaskManager; runbooks: ManagedRunbooks;
  connections?: ChannelConnections;
  slack?: SlackControl;
  bots?: import("./bot-accounts.js").BotAccounts;
  tasks?: AgentTaskService;
  attention?: TaskAttentionService;
  incidents?: (chatId: string) => AlertIncidentView[] | Promise<AlertIncidentView[]>;
  feishuConnected?: () => boolean;
  chats?: () => Promise<ManagedChat[]>;
  sources?: (chatId: string, pageToken?: string) => Promise<ManagedAlertSourcePage>;
  members?: (chatId: string) => Promise<Array<{ id: string; name: string }>>;
  readAlertAuthorization?: (messageId: string) => Promise<FeishuMessage | undefined>;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("请求内容必须是对象");
  return value as Record<string, unknown>;
}
function strings(value: unknown, pattern?: RegExp): string[] {
  if (!Array.isArray(value) || value.length > 500 || value.some((s) => typeof s !== "string" || !s.trim() || s.length > 200 || pattern && !pattern.test(s))) throw new Error("身份或目标列表无效，请检查当前渠道的 ID");
  return [...new Set(value as string[])];
}
const feishuUser = /^ou_[A-Za-z0-9_]+$/, feishuChat = /^oc_[A-Za-z0-9_]+$/, telegramId = /^-?\d+$/;

function effectiveFeishuChats(config: AppConfig): string[] {
  const access = config.access?.allowedChats;
  const policy = config.feishu.policy?.groupAllowlist;
  if (!access?.length) return policy ?? [];
  return policy?.length ? access.filter(id => policy.includes(id)) : access;
}

/** Local management uses the same canonical config/publisher files as the active channel paths. */
export function createManagementApp(options: ManagementOptions): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    if (!isLocalManagementRequest(c.req.raw)) return c.json({ error: "local_management_only", message: "管理入口只接受本机同源访问" }, 403);
    await next();
  });
  const connections = options.connections ?? new ChannelConnections({ store: options.store });
  let diskRevision = fileRevision(options.store.path);
  const revision = () => createHash("sha256").update([options.store.path, publishersPath(options.dataDir), path.join(options.dataDir, "managed-local-tasks.json")].map(fileRevision).concat(JSON.stringify(options.groups?.grantVersions()??[])).join(":")).digest("hex");
  const checkRevision = (expected: string | undefined) => {
    if (expected !== revision()) throw new HTTPException(409, { message: "配置已更新，请刷新后再保存；当前草稿不会自动覆盖" });
  };
  function snapshot() {
    const config = options.store.get();
    const channels: ChannelSettings[] = [
      { channel: "feishu", ...connections.metadata("feishu"),
        groupAccess: options.groups?.summary(), catalog:options.groups?.management?.(),
        superAdmin: config.access?.superAdmin ?? config.access?.admins?.find(id => options.isHostOwner?.(id)),
        collaborationModel: config.access?.collaborationModel,
        feishuGrants: config.access?.feishuGrants ?? [],
        credentialSource: options.store.secretSources()["feishu.appSecret"] ?? "missing", administrators: config.access?.admins ?? [],
        allowedUsers: config.access?.allowedUsers ?? [], allowedChats: effectiveFeishuChats(config),
        dmMode: config.feishu.policy?.dmMode ?? "open", dmAllowlist: config.feishu.policy?.dmAllowlist ?? [], requireMention: config.feishu.policy?.requireMention ?? true, scenarios: config.feishu.policy?.scenarios ?? [] },
      { channel: "telegram", ...connections.metadata("telegram"),
        credentialSource: options.store.secretSources()["telegram.botToken"] ?? "missing", administrators: config.telegram?.admins ?? [],
        allowedUsers: config.telegram?.allowedUsers ?? [], allowedChats: config.telegram?.allowedChats ?? [] },
    ];
    const monitor = config.feishu.alertMonitor;
    const alerts: AlertSettings[] = (monitor?.groups ?? []).map((group) => ({
      channel: "feishu", chatId: group.chatId, name: group.name, senderAppIds: group.senderAppIds,
      approverOpenIds: group.approverOpenIds?.length ? group.approverOpenIds : (group.ownerOpenId ? [group.ownerOpenId] : []),
      responsibleOpenIds: group.responsibleOpenIds ?? (group.approverOpenIds?.length ? group.approverOpenIds : group.ownerOpenId ? [group.ownerOpenId] : []), runbookPath: group.runbookPath,
      groupEnabled: group.enabled !== false, enabled: monitor?.enabled !== false && group.enabled !== false,
      pollIntervalMs: monitor?.pollIntervalMs ?? 30_000,
    }));
    return { revision: revision(), channels, alerts, alertMonitorEnabled: monitor && monitor.enabled !== false,
      publishers: listPublishers(options.dataDir, config.runner.token), local: options.local.list() };
  }
  app.use("*", async (c, next) => {
    if (c.req.header("authorization") !== `Bearer ${options.token}`) return c.json({ error: "unauthorized" }, 401);
    const currentDisk = fileRevision(options.store.path);
    if (currentDisk !== diskRevision) {
      try { options.store.reload(); }
      catch { throw new HTTPException(400, { message: "无法加载最新配置，请在主机检查配置文件与凭据来源" }); }
      diskRevision = currentDisk;
    }
    const origin = c.req.header("origin");
    if (origin && origin !== new URL(c.req.url).origin) return c.json({ error: "management_origin_forbidden" }, 403);
    await next();
  });
  // The authenticated rehearsal routes check their own per-session revision after creation.
  if (options.rehearsal) registerRehearsals(app,options.rehearsal,revision,availableChats);
  // This app is mounted at "/" before /deploy/command. Only management writes
  // edit a versioned snapshot; sibling routes retain the origin and token checks.
  app.use("/v1/management/*", async (c, next) => {
    if (!["GET", "HEAD"].includes(c.req.method) && c.req.header("if-match") !== revision()) {
      return c.json({ error: "management_revision_conflict", message: "配置已更新，请刷新后再保存；当前草稿不会自动覆盖" }, 409);
    }
    await next();
  });
  app.onError((error, c) => c.json({ error: "management_action_failed", message: error.message }, error instanceof HTTPException ? error.status : "status" in error && error.status === 409 ? 409 : 400));
  app.get("/v1/management", (c) => c.json(snapshot()));
  // A Skill detail view needs neither the member roster nor local service discovery.
  app.get("/v1/management/shared-operations",c=>{
    if(c.req.header("x-codebridge-run-id")!==undefined)return c.json({error:"local_management_only"},403);
    const groups=options.groups?.summary()??[];
    const items=(options.groups?.management()??[]).filter(op=>op.visibility==="group").map(op=>({
      id:op.id,name:op.name,summary:op.summary,visibility:op.visibility,version:op.version,status:op.status,
      adapter:op.adapter,risk:op.risk,expectedCount:op.expectedCount,
      messageRequest:op.messageRequest,groupConfirmation:op.groupConfirmation,confirmation:op.confirmation,
      enabledGroups:groups.filter(group=>group.defaults.includes(op.id) ||
        group.users.some(user=>user.effective.includes(op.id))).length,
    }));
    c.header("Cache-Control","no-store");
    return c.json({items});
  });
  if (options.personal) registerPersonalAssistant(app, options.personal);
  registerSystemSettings(app, options.store, revision, checkRevision, options.isHostOwner);
  app.post("/v1/management/runtime-check", async c => {
    c.header("Cache-Control", "no-store");
    if (c.req.header("x-codebridge-run-id")) return c.json({ error: "local_management_only" }, 403);
    if (!options.runtime) return c.json({ error: "诊断服务尚未就绪" }, 503);
    return c.json(await diagnoseTaskRuntime(await c.req.json().catch(() => null), options.runtime));
  });
  app.post("/v1/management/catalog/:id/:action", async c=>{
    const action=c.req.param("action");
    if(!options.groups?.manageCapability || c.req.header("x-codebridge-run-id") || (action!=="disable"&&action!=="test"))
      return c.json({error:"local_management_only"},403);
    const body=record(await c.req.json());
    checkRevision(c.req.header("if-match"));
    return c.json(options.groups.manageCapability(c.req.param("id"),action,body.epoch));
  });
  const replay=options.replay&&groupReplay(options.replay);
  app.post("/v1/management/group-replay",async c=>{
    if(!replay||c.req.header("x-codebridge-run-id")!==undefined||!c.req.header("content-type")?.startsWith("application/json"))
      return c.json({error:"local_management_only",message:"仅支持已连接的本机工作台。"},403);
    c.header("Cache-Control","no-store");
    try{
      const payload=await c.req.text();
      if(Buffer.byteLength(payload)>12000)return c.json({error:"input_too_large"},413);
      const body=record(JSON.parse(payload));
      if(typeof body.chat!=="string"||!await canReadChat(body.chat)||
         (body.action==="plan"&&c.req.header("x-sandbox-model")!=="confirmed")||
         (body.action==="inspect"&&c.req.header("x-replay-read")!=="confirmed"))
        return c.json({error:"replay_denied",message:"请核对群和本次确认。"},403);
      checkRevision(c.req.header("if-match"));
      return c.json(await replay(body));
    }catch(e){
      return c.json({error:"replay_failed",message:e instanceof ReplayError?e.message:"无法核实消息、权限或工具结果，已停止。"},400);
    }
  });
  const simulate=sandboxService(options.sandboxInfer);
  let checking=false;
  app.get("/v1/management/group-sandbox/sources", async c=>{
    if(c.req.header("x-codebridge-run-id")!==undefined)return c.json({error:"local_management_only"},403);
    return c.json(await sandboxInventory(options));
  });
  app.post("/v1/management/group-sandbox",async c=>{
    if(c.req.header("x-codebridge-run-id")!==undefined || !c.req.header("content-type")?.startsWith("application/json"))
      return c.json({error:"local_management_only"},403);
    try {
      const payload=await c.req.text();
      if(Buffer.byteLength(payload)>4096)return c.json({error:"sandbox_input_too_large"},413);
      const body=record(JSON.parse(payload));
      if(body.model===true && c.req.header("x-sandbox-model")!=="confirmed")
        return c.json({error:"sandbox_model_consent_required"},403);
      if(body.action==="checks" && body.session!==undefined)
        return c.json({error:"sandbox_session",message:"请先重置当前演练。"},400);
      const source=body.session===undefined?await resolveSandboxSource(options,body):undefined;
      if(body.action==="checks"){
        if(checking)return c.json({error:"sandbox_busy",message:"已有自动验收正在运行。"},409);
        checking=true;
        try{return c.json(await runSandboxChecks(simulate,source,body.mode))}
        finally{checking=false}
      }
      return c.json(await simulate(body,source));
    } catch (error) {
      if(error instanceof SandboxSelectionError)return c.json({error:"sandbox_source",message:error.message},400);
      return c.json({error:"sandbox_failed",message:"演练已失效或未能完成，请重置后重试。真实权限未变更。"},400);
    }
  });
  app.post("/v1/management/groups/:chat/revoke-read", async c=>{
    const chat=c.req.param("chat");
    if(!options.groups?.revokeReadLease || c.req.header("x-codebridge-run-id") || !await canReadChat(chat))
      return c.json({error:"local_management_only"},403);
    const body=record(await c.req.json());
    checkRevision(c.req.header("if-match"));
    options.groups.revokeReadLease(chat,body.user,body.capability,body.grantedAt);
    return c.json({ok:true});
  });
  app.post("/v1/management/groups/:chat/revoke-temporary", async c=>{
    if(!options.groups?.revokeTemporaryAccess || c.req.header("x-codebridge-run-id"))return c.json({error:"local_management_only"},403);
    const body=record(await c.req.json());
    checkRevision(c.req.header("if-match"));
    options.groups.revokeTemporaryAccess(c.req.param("chat"),body.user,body.scope,body.topicId,body.grantId);
    return c.json({ok:true});
  });
  app.post("/v1/management/groups/:chat/propose", async c => {
    const chat = c.req.param("chat");
    if (!options.groups?.requestAccessChange || c.req.header("x-codebridge-run-id") || !await canReadChat(chat))
      return c.json({ error:"local_management_only", message:"仅允许从工作台管理已准入的群" },403);
    const input = record(await c.req.json());
    checkRevision(c.req.header("if-match"));
    return c.json(await options.groups.requestAccessChange(chat,input));
  });
  app.post("/v1/management/groups/:chat/restrict", async c => {
    const body = record(await c.req.json());
    if (!options.groups || typeof body.user !== "string") throw Error("群策略不可用");
    checkRevision(c.req.header("if-match"));
    options.groups.restrict(c.req.param("chat"),body.user);
    return c.json(snapshot());
  });
  const directory = new ConnectionDirectory(connections);
  if (options.slack) directory.register("slack",options.slack);
  options.bots?.mount(app,revision);
  directory.mount(app, revision, snapshot, options.bots && (()=>options.bots!.summary()));
  app.patch("/v1/management/channels/:channel", async (c) => {
    const channel = c.req.param("channel"), body = record(await c.req.json());
    checkRevision(c.req.header("if-match"));
    const config = options.store.get();
    if (channel === "feishu") {
      const admins = strings(body.administrators, feishuUser), users = strings(body.allowedUsers, feishuUser), chats = strings(body.allowedChats, feishuChat);
      // An empty intersection can mean "no chats". Writing [] to both filters would allow every chat.
      const visible = new Set(effectiveFeishuChats(config));
      const changeChats = visible.size !== chats.length || chats.some(id => !visible.has(id));
      const dmAllowlist = strings(body.dmAllowlist, feishuUser);
      if (!["open", "disabled", "allowlist", "pair"].includes(String(body.dmMode)) || typeof body.requireMention !== "boolean") throw new Error("飞书私聊或群聊策略无效");
      const scenarios = body.scenarios === undefined ? config.feishu.policy?.scenarios : (() => {
        if (!Array.isArray(body.scenarios) || body.scenarios.length > 100) throw new Error("群聊例外配置无效");
        return body.scenarios.map((value) => {
          const scenario = record(value), chats = strings(scenario.chats, feishuChat);
          if (!chats.length || typeof scenario.name !== "string" || scenario.name.length > 100
            || scenario.requireMention !== undefined && typeof scenario.requireMention !== "boolean"
            || scenario.enabled !== undefined && typeof scenario.enabled !== "boolean") throw new Error("群聊例外配置无效");
          return { name: scenario.name, chats, requireMention: scenario.requireMention as boolean | undefined, enabled: scenario.enabled as boolean | undefined };
        });
      })();
      const access = AccessConfigSchema.safeParse({
        ...config.access, admins, allowedUsers: users, ...(changeChats ? { allowedChats: chats } : {}),
        ...(body.feishuGrants !== undefined ? { feishuGrants: body.feishuGrants } : {}),
        ...(body.collaborationModel !== undefined ? { collaborationModel: body.collaborationModel === "" ? undefined : body.collaborationModel } : {}),
      });
      if (!access.success) throw new Error("请检查协作模型、授权群、项目和工具配置");
      if (body.superAdmin !== undefined && body.superAdmin !== snapshot().channels[0]?.superAdmin) throw new Error("请通过主机配置指定唯一超级管理员");
      if (access.data.feishuGrants?.some(g => g.action !== "query" && !admins.includes(g.userId!))) {
        throw new Error("操作授权必须选择现有管理员，移除管理员前请同时撤销其操作授权");
      }
      options.store.update((current) => ({ ...current, access: access.data,
        feishu: { ...current.feishu, policy: { ...current.feishu.policy, dmMode: body.dmMode as "open", dmAllowlist, requireMention: body.requireMention as boolean, scenarios,
          ...(changeChats ? { groupAllowlist: chats } : {}), respondToMentionAll: current.feishu.policy?.respondToMentionAll ?? false } } }));
    } else if (channel === "telegram") {
      if (!config.telegram) throw new Error("请先通过 codebridge init 配置 Telegram 凭据");
      const admins = strings(body.administrators, telegramId), users = strings(body.allowedUsers, telegramId), chats = strings(body.allowedChats, telegramId);
      if (!users.length && !chats.length) throw new Error("Telegram 必须至少保留一个允许的用户或聊天");
      options.store.update((current) => ({ ...current, telegram: { ...current.telegram!, admins, allowedUsers: users, allowedChats: chats } }));
    } else return c.json({ error: "unknown_channel" }, 404);
    return c.json(snapshot());
  });
  async function availableChats(): Promise<ManagedChat[]> {
    if (!options.chats) throw new HTTPException(503, { message: "飞书尚未连接，无法读取群列表" });
    const config = options.store.get(), chats = await options.chats();
    return chats.filter((chat) => (!config.access?.allowedChats?.length || config.access.allowedChats.includes(chat.id))
      && (!config.feishu.policy?.groupAllowlist?.length || config.feishu.policy.groupAllowlist.includes(chat.id)));
  }
  async function canReadChat(chat: string): Promise<boolean> {
    if (!feishuChat.test(chat)) return false;
    const config = options.store.get();
    if (config.access?.allowedChats?.length && !config.access.allowedChats.includes(chat)
      || config.feishu.policy?.groupAllowlist?.length && !config.feishu.policy.groupAllowlist.includes(chat)) return false;
    const known = new Set([...(config.access?.allowedChats ?? []), ...(config.feishu.policy?.groupAllowlist ?? []), ...(config.feishu.alertMonitor?.groups.map((g) => g.chatId) ?? [])]);
    if (known.has(chat)) return true;
    return options.chats ? (await availableChats()).some((group) => group.id === chat) : false;
  }
  app.get("/v1/management/followups", async c=>{
    if(c.req.header("x-codebridge-run-id")!==undefined)return c.json({error:"local_management_only"},403);
    if(!options.attention)return c.json({error:"followups_unavailable",message:"当前实例尚未接入事项跟进"},503);
    const offset=Number(c.req.query("offset")??"0");
    if(!Number.isSafeInteger(offset)||offset<0||offset>1_000_000)return c.json({error:"invalid_offset"},400);
    const config=options.store.get(), start=revision();
    const incidents:AlertIncidentView[]=[], issues:string[]=[];
    const records:import("./task-attention-followups.js").FollowupRecord[]=[];
    for (const group of config.feishu.alertMonitor?.groups??[]) {
      // Configured alert groups are local records. Never resolve names or run probes on page load.
      if(!await canReadChat(group.chatId))continue;
      if(!options.incidents){issues.push("告警状态不可用。");break;}
      try { incidents.push(...(await options.incidents(group.chatId)).filter(row=>row.chatId===group.chatId)); }
      catch { issues.push("部分告警暂时无法读取。"); }
    }
    if (start!==revision() || config.feishu.appId!==options.store.get().feishu.appId)
      return c.json({error:"config_changed",message:"配置已变化，请重新读取。"},409);
    try {records.push(...options.groups?.followups?.()??[]);} catch {issues.push("协作状态暂时无法读取。");}
    try {records.push(...options.personal?.followups()??[]);} catch {issues.push("个人助手状态暂时无法读取。");}
    c.header("Cache-Control","no-store");
    return c.json(options.attention.followups({config,incidents,records,issues,offset}));
  });
  registerTaskManagementRoutes(app, { tasks: options.tasks, attention: options.attention, incidents: options.incidents,
    canReadChat: async (chatId) => Boolean(options.store.get().feishu.alertMonitor?.groups.some((group) => group.chatId === chatId)) && await canReadChat(chatId),
    revision, checkRevision });
  app.get("/v1/management/feishu/chats", async (c) => c.json({ chats: await availableChats() }));
  app.get("/v1/management/feishu/members/:chat", async (c) => {
    const chat = c.req.param("chat");
    if (!await canReadChat(chat)) return c.json({ error: "chat_not_configured", message: "请选择机器人已加入且允许访问的群" }, 403);
    if (!options.members) return c.json({ error: "feishu_not_connected", message: "飞书尚未连接" }, 503);
    return c.json({ members: await options.members(chat) });
  });
  app.get("/v1/management/feishu/sources/:chat", async (c) => {
    const chat = c.req.param("chat");
    if (!await canReadChat(chat)) return c.json({ error: "chat_not_configured", message: "请选择机器人已加入且允许访问的群" }, 403);
    if (!options.sources) return c.json({ error: "feishu_not_connected", message: "飞书尚未连接" }, 503);
    return c.json(await options.sources(chat, c.req.query("pageToken")));
  });
  app.put("/v1/management/alerts/:chat", async (c) => {
    const chat = c.req.param("chat"), body = record(await c.req.json());
    checkRevision(c.req.header("if-match"));
    if (body.channel !== undefined && body.channel !== "feishu") throw new Error("当前告警采集仅支持飞书");
    if (!feishuChat.test(chat) || typeof body.enabled !== "boolean") throw new Error("告警群或启停状态无效");
    const approvers = strings(body.approverOpenIds, feishuUser), senders = strings(body.senderAppIds, /^cli_[A-Za-z0-9_]+$/);
    if (!approvers.length || !senders.length) throw new Error("请至少选择一位审批人和一个告警来源");
    const runbookPath = typeof body.runbookPath === "string" && body.runbookPath.trim() ? body.runbookPath.trim() : undefined;
    if (runbookPath) options.runbooks.inspect(runbookPath);
    const config = options.store.get(), previous = config.feishu.alertMonitor;
    const existing = previous?.groups.find((g) => g.chatId === chat);
    const responsible = body.responsibleOpenIds === undefined ? existing?.responsibleOpenIds : strings(body.responsibleOpenIds, feishuUser);
    if (responsible && !responsible.length) throw new Error("请至少选择一位告警负责人；负责人不会自动获得审批权限");
    const group = { ...existing, chatId: chat, senderAppIds: senders, approverOpenIds: approvers, responsibleOpenIds: responsible, runbookPath,
      enabled: body.enabled, name: typeof body.name === "string" ? body.name.trim().slice(0, 100) : existing?.name };
    // A group edit must never resume a globally paused monitor or clear other groups' preferences.
    const monitor = ConfigSchema.parse({ ...config, feishu: { ...config.feishu, alertMonitor: {
      ...previous, enabled: previous?.enabled ?? true, groups: [...(previous?.groups ?? []).filter((g) => g.chatId !== chat), group],
    } } }).feishu.alertMonitor;
    options.store.update((current) => ({ ...current, feishu: { ...current.feishu, alertMonitor: monitor } }));
    return c.json(snapshot());
  });
  app.get("/v1/management/alerts/:chat/rules", (c) => {
    const group = options.store.get().feishu.alertMonitor?.groups.find((g) => g.chatId === c.req.param("chat"));
    if (!group?.runbookPath) return c.json({ error: "runbook_not_configured", message: "请先配置标准 Skill 入口" }, 404);
    const info = options.runbooks.inspect(group.runbookPath, false);
    return c.json(options.runbooks.read(group.runbookPath, c.req.query("file") ?? info.entry));
  });
  app.put("/v1/management/alerts/:chat/rules", async (c) => {
    const group = options.store.get().feishu.alertMonitor?.groups.find((g) => g.chatId === c.req.param("chat"));
    if (!group?.runbookPath) return c.json({ error: "runbook_not_configured" }, 404);
    const body = record(await c.req.json());
    checkRevision(c.req.header("if-match"));
    if (typeof body.file !== "string" || typeof body.content !== "string" || typeof body.revision !== "string") throw new Error("规则保存参数无效");
    return c.json(options.runbooks.save(group.runbookPath, body.file, body.content, body.revision));
  });
  app.post("/v1/management/alerts/:chat/closure-rule", async (c) => {
    const chat = c.req.param("chat"), body = record(await c.req.json());
    const disable = body.action === "disable";
    const currentGroup = () => {
      const monitor = options.store.get().feishu.alertMonitor;
      return !disable && monitor?.enabled === false ? undefined : monitor?.groups.find(g => g.chatId === chat);
    };
    const group = currentGroup();
    if (!group?.runbookPath || (!disable && group.enabled === false)) return c.json({ error: "group_unavailable", message: "本群告警监控或 SKILL 入口未配置" }, 404);
    if (!disable && (!options.incidents || !options.readAlertAuthorization)) return c.json({ error: "feishu_not_connected", message: "飞书告警校验尚未就绪" }, 503);
    if (typeof body.ruleId !== "string" || (!disable && typeof body.sampleId !== "string")
      || (body.action !== "check" && body.action !== "save" && !disable)
      || (body.action === "save" && body.draft === undefined) || (disable && body.draft !== undefined)) {
      return c.json({ error: "invalid_request", message: "请提供规则 ID；预检和保存需要样本 ID，保存还需要草稿" }, 400);
    }
    const sample = disable ? undefined
      : (await options.incidents!(chat)).find(i => i.id === body.sampleId || i.sourceMessageIds.includes(String(body.sampleId)));
    if (!disable && !sample) return c.json({ error: "sample_not_found", message: "当前群没有这条告警样本" }, 404);
    // Shared SKILL packages are allowed; sharing a rules file would cross the group authorization boundary.
    const actualDirectory = (entry: string) => {
      try { return path.dirname(fs.realpathSync(entry)); } catch { return undefined; }
    };
    const directory = actualDirectory(group.runbookPath);
    const sharedDirectory = () => options.store.get().feishu.alertMonitor?.groups.some(g => g.chatId !== chat && g.runbookPath
      && actualDirectory(g.runbookPath) === directory);
    if (directory && sharedDirectory()) {
      return c.json({ error: "shared_rule_directory", message: "告警群须使用各自独立的规则目录" }, 400);
    }
    try {
      return c.json(await maintainClosureRule({
        group, currentGroup: () => {
          checkRevision(c.req.header("if-match"));
          return sharedDirectory() ? undefined : currentGroup();
        },
        dataDir: options.dataDir, id: body.ruleId, draft: body.draft, save: body.action === "save", disable,
        sample: sample && { messageId: sample.id, chatId: sample.chatId, senderType: "app", senderId: sample.senderAppId,
          createdAt: Date.parse(sample.firstSeenAt), content: sample.content },
        sampleRoots: sample && [sample.id, ...sample.sourceMessageIds], readApproval: options.readAlertAuthorization ?? (async () => undefined),
      }));
    } catch (error) {
      if (error instanceof ClosureRuleCheckError) return c.json({ error: error.code, message: error.message, approvalLine: error.approvalLine }, 400);
      throw error;
    }
  });
  app.patch("/v1/management/publishers/:label", async (c) => {
    const body = record(await c.req.json());
    checkRevision(c.req.header("if-match"));
    if (typeof body.chatId !== "string" || !Array.isArray(body.routes)) throw new Error("推送目标或发送能力无效");
    updatePublisher(options.dataDir, options.store.get().runner.token, c.req.param("label"), { chatId: body.chatId, topicId: typeof body.topicId === "string" ? body.topicId : undefined, routes: body.routes as string[] });
    return c.json(snapshot());
  });
  app.get("/v1/management/local/available", (c) => c.json({ tasks: options.local.available() }));
  app.post("/v1/management/local", async (c) => {
    const body = record(await c.req.json());
    checkRevision(c.req.header("if-match"));
    if (typeof body.source !== "string" || typeof body.name !== "string") throw new Error("请选择已有本地计划并填写名称");
    options.local.register(body.source, body.name);
    return c.json(snapshot());
  });
  app.post("/v1/management/local/:id/:action", async (c) => {
    const action = c.req.param("action"), body = record(await c.req.json());
    checkRevision(c.req.header("if-match"));
    if (action === "detach") {
      const item=options.local.list().tasks.find(t=>t.id===c.req.param("id"));
      if (!item || item.revision!==body.revision || item.running || c.req.header("x-codebridge-run-id"))
        throw new HTTPException(409,{message:"计划正在运行或内容已变化，请刷新后核对"});
      options.local.unregister(item.id);
      return c.json(snapshot());
    }
    if (!["run", "enable", "disable"].includes(action) || typeof body.revision !== "string") throw new Error("本地任务操作无效");
    options.local.act(c.req.param("id"), action as "run", body.revision);
    return c.json(snapshot());
  });
  app.put("/v1/management/local/:id/schedule", async (c) => {
    const body = record(await c.req.json());
    checkRevision(c.req.header("if-match"));
    if (typeof body.revision !== "string" || !Array.isArray(body.calendar) || body.interval !== null && typeof body.interval !== "number") throw new Error("计划参数无效");
    const result = options.local.schedule(c.req.param("id"), body.calendar as CalendarTime[], body.interval as number | null, body.revision);
    return c.json({ ...snapshot(), backup: result.backup });
  });
  return app;
}
