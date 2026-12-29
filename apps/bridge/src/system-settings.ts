import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  BackendProfileSchema, ConfigSchema, FeishuPolicySchema, SessionAutoRotateConfigSchema, SessionRuntimeConfigSchema,
  VERSION, type AppConfig, type ConfigStore,
} from "@codebridge/core";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";

// Deliberately opt in individual fields. Adding a field to config.yaml never grants Web access to it.
const host = ConfigSchema.shape.runnerHost.unwrap();
const runtime = host.pick({
  maxConcurrentRuns: true, acpPromptTimeoutMs: true, acpNoOutputTimeoutMs: true, acpStallTimeoutMs: true,
  acpDrainBackgroundWork: true, acpPostStopProbeMs: true, acpPostStopQuietMs: true, acpPostStopMaxMs: true,
  acpSessionPool: true, acpSessionIdleMs: true, acpSessionPoolMax: true,
});
const monitor = ConfigSchema.shape.feishu.shape.alertMonitor.unwrap().pick({
  enabled: true, pollIntervalMs: true, lookbackMs: true, dedupWindowMs: true, maxConcurrent: true,
  incidentRetentionMs: true, statusReactions: true,
});
const profile = BackendProfileSchema.pick({ model: true, effort: true, strictModel: true });
const session = SessionRuntimeConfigSchema.pick({ maxQueuedTurns: true }).partial().extend({
  autoRotate: SessionAutoRotateConfigSchema.pick({ enabled: true, idleHours: true }).strict().optional(),
}).strict();
const telegram = ConfigSchema.shape.telegram.unwrap().pick({ pollingTimeoutSec: true });
const feishu = FeishuPolicySchema.pick({ respondToMentionAll: true });
const statuses = ["investigating", "waiting", "resolved", "no_action", "blocked"];
const name = /^[a-zA-Z0-9][a-zA-Z0-9._+:/@\[\]-]{0,199}$/;
const safeId = (id: string) => name.test(id) && !id.includes("://") &&
  !/^(?:env:|keychain:|sk-[\w-]{12,})/i.test(id) && !Object.hasOwn(Object.prototype, id);
const preferences = ["contextRetrieval", "automation", "interaction"] as const;
const sectionNames = ["runnerHost", "session", "alertMonitor", "feishu", "telegram", "backends", "workspaces", ...preferences];

function invalid(message: string): never {
  throw new HTTPException(400, { message });
}

function fields(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length ||
      Object.keys(value).some(key => !allowed.includes(key))) invalid("含有未知或不可编辑字段，请核对设置");
  return value as Record<string, unknown>;
}

// Only directories previously configured on this host can become the default. Never probe caller-supplied paths.
function workspaceOptions(config: AppConfig) {
  const w = config.workspaces;
  return [...new Set([w?.default, w?.root, ...Object.values(w?.named ?? {})])]
    .filter((dir): dir is string => !!dir && path.isAbsolute(dir) && !/[\x00-\x1f]/.test(dir));
}

function editable(config: AppConfig) {
  const alerts = config.feishu.alertMonitor;
  const rotate = config.orchestration?.session?.autoRotate;
  return {
    runnerHost: runtime.parse(config.runnerHost ?? {}),
    contextRetrieval: { enabled: false, scope: "related", strategy: "smart", warningPercent: 80, autoCompact: false, ...config.contextRetrieval },
    automation: { enabled: true, maxConcurrent: 0, reserveInteractive: 0, failureThreshold: 3, progressCard: false, ...config.automation },
    interaction: { verbosity: "inherit", thinking: "inherit", tools: "inherit", footer: "standard", progress: "inherit", questions: false, checkMissed: false, ...config.interaction },
    session: {
      maxQueuedTurns: config.orchestration?.session?.maxQueuedTurns ?? 100,
      autoRotate: { enabled: rotate?.enabled ?? true, idleHours: rotate?.idleHours ?? 12 },
    },
    feishu: feishu.parse(config.feishu.policy ?? {}),
    telegram: config.telegram ? telegram.parse(config.telegram) : null,
    alertMonitor: alerts ? {
      ...monitor.parse(alerts), enabled: alerts.enabled ?? true, statusReactions: alerts.statusReactions ?? null,
    } : null,
    backends: Object.fromEntries(Object.entries(config.backends).filter(([id]) => safeId(id)).map(([id, p]) => [
      id, { model: p.model ?? "", effort: p.effort ?? "", strictModel: p.strictModel ?? false },
    ])),
    workspaces: { default: config.workspaces?.default ?? "" },
  };
}

function patch(current: AppConfig, input: unknown): AppConfig {
  const changes = fields(input, sectionNames);
  const next = structuredClone(current);
  for (const key of preferences) {
    if (!(key in changes)) continue;
    const parsed = ConfigSchema.shape[key].unwrap().safeParse(changes[key]);
    if (!parsed.success || !Object.keys(parsed.data).length) invalid("请检查上下文、自动化或消息偏好的字段及范围");
    Object.assign(next, { [key]: { ...current[key], ...parsed.data } });
  }
  if ("runnerHost" in changes) {
    if (!next.runnerHost && process.env.RUNNER_LISTEN) invalid("Runner 监听地址由环境管理，请先在主机配置监听地址");
    const parsed = runtime.partial().strict().safeParse(changes.runnerHost);
    if (!parsed.success || !Object.keys(parsed.data).length ||
        Object.entries(parsed.data).some(([key, value]) => typeof value === "number" &&
          (!Number.isSafeInteger(value) || (key.endsWith("Ms") && value > 2147483647))))
      invalid("请检查执行参数。并发和超时需为正整数，权限与监听地址由主机管理");
    next.runnerHost = host.parse({ ...current.runnerHost, ...parsed.data });
  }
  if ("session" in changes) {
    const parsed = session.safeParse(changes.session);
    if (!parsed.success || !Object.keys(parsed.data).length ||
        (parsed.data.autoRotate && !Object.keys(parsed.data.autoRotate).length) ||
        !Number.isFinite(parsed.data.autoRotate?.idleHours ?? 0)) invalid("会话排队上限应为 1–1000，闲置时间不能为负数");
    const previous = current.orchestration?.session;
    next.orchestration ??= {};
    next.orchestration.session = SessionRuntimeConfigSchema.parse({
      ...previous, ...parsed.data, autoRotate: { ...previous?.autoRotate, ...parsed.data.autoRotate },
    });
  }
  if ("feishu" in changes) {
    const parsed = feishu.partial().strict().safeParse(changes.feishu);
    if (!parsed.success || parsed.data.respondToMentionAll === undefined) invalid("飞书消息开关无效");
    next.feishu.policy = FeishuPolicySchema.parse({ ...current.feishu.policy, ...parsed.data });
  }
  if ("telegram" in changes) {
    if (!next.telegram) invalid("请先配置 Telegram 连接");
    const parsed = telegram.partial().strict().safeParse(changes.telegram);
    if (!parsed.success || parsed.data.pollingTimeoutSec === undefined) invalid("Telegram 长轮询时间应为 1–50 秒");
    next.telegram.pollingTimeoutSec = parsed.data.pollingTimeoutSec;
  }
  if ("alertMonitor" in changes) {
    const alerts = next.feishu.alertMonitor;
    if (!alerts) invalid("请先配置至少一个告警群");
    const edits = fields(changes.alertMonitor, Object.keys(monitor.shape));
    if ("statusReactions" in edits) {
      const value = edits.statusReactions;
      if (value === null) edits.statusReactions = undefined;
      else {
        const names = fields(value, statuses);
        if (Object.values(names).some(key => typeof key !== "string" || !/^[a-zA-Z0-9_]{1,32}$/.test(key) ||
            ["__proto__", "constructor", "prototype"].includes(key))) invalid("请填写合法的飞书表情标识");
        edits.statusReactions = { ...alerts.statusReactions, ...names };
      }
    }
    const parsed = monitor.partial().strict().safeParse(edits);
    if (!parsed.success) invalid("告警参数超出范围，或五种状态表情不完整、重复");
    Object.assign(alerts, parsed.data);
  }
  if ("backends" in changes) {
    const patches = fields(changes.backends, Object.keys(current.backends).filter(safeId));
    for (const [id, changes] of Object.entries(patches)) {
      const parsed = profile.strict().safeParse(changes);
      if (!parsed.success || !Object.keys(parsed.data).length) invalid("仅可设置已有 Agent 的模型、推理强度和严格匹配");
      const p = next.backends[id]!;
      if (p.type === "pi-sdk") {
        const model = parsed.data.model?.trim();
        const effort = parsed.data.effort?.trim();
        if (parsed.data.strictModel !== undefined) invalid("Pi 不支持 ACP 的严格模型匹配开关");
        if (model && !/^[^/:]+(?:\/[^/:]+(?:[/:][^/:]+)*|(?::[^/:]+)+)$/.test(model))
          invalid("Pi 模型请填写 provider/model 或 provider:model");
        // Pi only reads a thinking level forwarded by the active run path.
        if (effort && !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(effort))
          invalid("请填写 Pi 支持的推理强度");
      }
      for (const k of ["model", "effort"] as const) {
        const value = parsed.data[k]?.trim();
        if (value === undefined) continue;
        if (value && !safeId(value)) invalid("模型或推理强度标识无效");
        if (value) p[k] = value;
        else delete p[k];
      }
      if (parsed.data.strictModel !== undefined) p.strictModel = parsed.data.strictModel;
    }
  }
  if ("workspaces" in changes) {
    const target = fields(changes.workspaces, ["default"]).default;
    if (typeof target !== "string" || (target && (!workspaceOptions(current).includes(target) ||
        !fs.statSync(target, { throwIfNoEntry: false })?.isDirectory()))) invalid("请选择已经配置且可访问的工作目录");
    next.workspaces ??= {};
    if (target) next.workspaces.default = target;
    else delete next.workspaces.default;
  }
  if (("runnerHost" in changes || "automation" in changes) &&
      (next.automation?.reserveInteractive ?? 0) >= (next.runnerHost?.maxConcurrentRuns ?? 4)) invalid("至少保留一个后台执行位置");
  const validated = ConfigSchema.safeParse(next);
  if (!validated.success) invalid("请检查配置范围和必填项");
  return validated.data;
}

/** Mounted after the existing host, origin, Bearer and management revision middleware. */
export function registerSystemSettings(
  app: Hono, store: ConfigStore, revision: () => string, checkRevision: (expected?: string) => void,
  isHostOwner?: (id: string) => boolean,
) {
  // The runner is a separate process. A matching saved config cannot prove it has restarted.
  const initial = editable(store.get());
  function snapshot(config: AppConfig) {
    const settings = editable(config);
    const commit = process.env.CODEBRIDGE_RELEASE_COMMIT;
    const hostConfig = host.parse(config.runnerHost ?? {});
    const listen = config.runnerHost?.listen ?? process.env.RUNNER_LISTEN ?? hostConfig.listen;
    const environmentManaged = [
      "FEISHU_APP_ID", "FEISHU_APP_SECRET", "FEISHU_DOMAIN", "TELEGRAM_BOT_TOKEN",
      "RUNNER_TOKEN", "RUNNER_URL", "RUNNER_LISTEN", "DEFAULT_BACKEND",
    ].filter(key => process.env[key]);
    const restartRequired: string[] = [];
    const shared = !isDeepStrictEqual(initial.backends, settings.backends) ||
      settings.workspaces.default !== initial.workspaces.default;
    if (shared || settings.session.maxQueuedTurns !== initial.session.maxQueuedTurns) restartRequired.push("bridge");
    if (shared || !isDeepStrictEqual(initial.runnerHost, settings.runnerHost) ||
        initial.automation.reserveInteractive !== settings.automation.reserveInteractive) restartRequired.push("runner");
    return {
      revision: revision(), settings, restartRequired,
      maintenance: {
        bridgeVersion: VERSION,
        bridgeCommit: commit && /^[0-9a-f]{40}$/i.test(commit) ? commit.slice(0, 7) : undefined,
        bridgePort: config.bridge?.apiPort ?? 19790,
        webEnabled: config.web.enabled, webStaticDirectoryConfigured: !!config.web.staticDirectory,
        runnerListen: /^[a-zA-Z0-9.-]+:\d{1,5}$/.test(listen) ? listen : "由主机管理",
        runnerLocal: ["127.0.0.1", "localhost", "[::1]"].includes(new URL(config.runner.url).hostname),
        runnerTokenSource: process.env.RUNNER_TOKEN ? "env" : store.secretSources()["runner.token"],
        acpPermissionPolicy: hostConfig.acpPermissionPolicy, workspaceOptions: workspaceOptions(config),
        ownerConfigured: !!config.access?.superAdmin || !!config.access?.admins?.some(id => isHostOwner?.(id)),
        projectCatalogConfigured: !!config.orchestration?.projectCatalog,
        mcpServerCount: Object.keys(config.orchestration?.mcpServers ?? {}).length,
        environmentManaged,
        backendTypes: Object.fromEntries(Object.keys(settings.backends).map(id => [id, config.backends[id]!.type])),
        notes: [
          "监听、服务地址、访问凭据、执行命令和所有者身份由主机维护。请在主机完成变更与健康检查。",
          "重启建议以 Bridge 启动时的配置为准，保存不会自动重启服务。已有会话可保留独立的模型设置。",
          ...(!config.runnerHost && process.env.RUNNER_LISTEN ? ["Runner 监听地址由环境设置，请先在主机配置监听地址再编辑执行参数。"] : []),
        ],
      },
    };
  }

  const route = "/v1/management/system";
  app.use(route + "/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (c.req.header("x-codebridge-run-id")) return c.json({ error: "local_management_only", message: "请从本机工作台管理系统设置" }, 403);
    await next();
  });
  app.get(route, c => c.json(snapshot(store.get())));
  async function change(c: Context, save: boolean) {
    const input: unknown = await c.req.json().catch(() => null);
    checkRevision(c.req.header("if-match"));
    try {
      const candidate = patch(store.get(), input);
      const result = save ? store.update(() => candidate) : candidate;
      return c.json(snapshot(result));
    } catch (error) {
      if (error instanceof HTTPException) throw error;
      return c.json({ error: "system_settings_failed", message: "操作未能确认，请检查主机配置和存储权限后刷新。" }, 500);
    }
  }
  app.post(route + "/validate", c => change(c, false));
  app.patch(route, c => change(c, true));
}
