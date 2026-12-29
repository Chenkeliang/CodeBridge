import { BotAccountsSchema } from "./bot-accounts.js";
import { groupAccess, validateGroupAccess } from "./group-policy.js";
export * from "./group-policy.js";
import { z } from "zod";

/** Single source of truth for the npm ACP adapter package versions used as spawn defaults. */
export const ACP_CLAUDE_AGENT_ACP_VERSION = "0.81.1";
export const ACP_CODEX_ACP_VERSION = "1.13.1";

export const DeployerPortSchema = z.number().int().min(1).max(65535).default(19791);

export const PolicyScenarioSchema = z.object({
  name: z.string(),
  chats: z.array(z.string()),
  requireMention: z.boolean().optional(),
  enabled: z.boolean().optional(),
});

export const FeishuPolicySchema = z.object({
  requireMention: z.boolean().default(true),
  dmMode: z.enum(["open", "disabled", "allowlist", "pair"]).default("open"),
  dmAllowlist: z.array(z.string()).optional(),
  groupAllowlist: z.array(z.string()).optional(),
  respondToMentionAll: z.boolean().default(false),
  scenarios: z.array(PolicyScenarioSchema).optional(),
});

/** Web Rail / 飞书 `/backend` 共用的五家 Agent，不再扩张。 */
export const SUPPORTED_AGENT_IDS = [
  "cursor",
  "claude",
  "codex",
  "pi",
  "opencode",
] as const;
export type SupportedAgentId = (typeof SUPPORTED_AGENT_IDS)[number];

export const BackendProfileSchema = z.object({
  type: z.enum(["cursor-cli", "claude-code", "codex", "generic-spawn", "pi-sdk"]),
  // 兼容旧配置里的显式 `transport: acp`；CLI transport 已移除；pi-sdk 不读取该字段。
  transport: z.literal("acp").optional(),
  acpCommand: z.string().optional(),
  acpArgs: z.array(z.string()).optional(),
  /** ACP 会话配置默认值；会话的 configOverrides 可逐项覆盖。 */
  acpConfig: z.record(z.union([z.string(), z.boolean()])).optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  /** true 时，若适配器未 advertise 想要的 model，本轮直接失败而非静默用适配器默认；默认 false */
  strictModel: z.boolean().optional(),
  /** Claude ACP mode 的兼容默认值，默认 bypassPermissions 避免 dontAsk 拒绝 Bash */
  claudePermissionMode: z
    .enum([
      "acceptEdits",
      "auto",
      "bypassPermissions",
      "default",
      "dontAsk",
      "plan",
    ])
    .optional(),
});

export const DEFAULT_BACKEND_PROFILES: Record<
  SupportedAgentId,
  z.infer<typeof BackendProfileSchema>
> = {
  cursor: {
    type: "cursor-cli",
    acpCommand: "cursor-agent",
    acpArgs: ["acp"],
  },
  claude: {
    type: "claude-code",
    acpCommand: "npx",
    acpArgs: ["-y", `@agentclientprotocol/claude-agent-acp@${ACP_CLAUDE_AGENT_ACP_VERSION}`],
    claudePermissionMode: "bypassPermissions",
  },
  codex: {
    type: "codex",
    acpCommand: "npx",
    acpArgs: ["-y", `@agentclientprotocol/codex-acp@${ACP_CODEX_ACP_VERSION}`],
  },
  pi: { type: "pi-sdk" },
  opencode: {
    type: "generic-spawn",
    acpCommand: "opencode",
    acpArgs: ["acp"],
  },
};

function mergeDefaultBackends(
  backends: Record<string, z.infer<typeof BackendProfileSchema>>,
): Record<string, z.infer<typeof BackendProfileSchema>> {
  return { ...DEFAULT_BACKEND_PROFILES, ...backends };
}

export const AccessConfigSchema = z.object({
  ...groupAccess,
  allowedUsers: z.array(z.string()).optional(),
  allowedChats: z.array(z.string()).optional(),
  admins: z.array(z.string()).optional(),
  // Host authority is a single explicit identity, never the first administrator.
  superAdmin: z.string().regex(/^ou_[A-Za-z0-9_]+$/).optional(),
  collaborationModel: z.string().regex(/^[^/\s]+\/[^\s]+$/).optional(),
  feishuGrants: z.array(z.object({
    chatId: z.string().regex(/^oc_[A-Za-z0-9_]+$/),
    project: z.string().regex(/^[\p{L}\d_.-]{1,64}$/u),
    environment: z.string().regex(/^[\w.-]{1,40}$/),
    action: z.enum(["query", "approval", "production_write", "deploy", "rollback", "task_pause"]),
    userId: z.string().regex(/^ou_[A-Za-z0-9_]+$/).optional(),
    candidateId: z.string().min(1).optional(),
    serverRevision: z.string().min(1).optional(),
    endpoint: z.string().url().refine(raw => {
      if (!URL.canParse(raw)) return false;
      const url = new URL(raw);
      return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
    }).optional(),
  }).strict().refine(g => (g.action === "query" || g.userId)
    && (g.action === "task_pause" ? g.environment === "local" : (g.candidateId && g.serverRevision && g.endpoint)),
  "仅查询可授予全群，其他动作必须指定管理员；业务工具必须绑定已审核的工具与服务版本")).max(500).optional(),
}).superRefine(validateGroupAccess);

export const WorkspacesConfigSchema = z.object({
  root: z.string().optional(),
  default: z.string().optional(),
  named: z.record(z.string()).optional(),
});

export const ProjectCatalogConfigSchema = z.object({
  repositoryPath: z.string().min(1),
  baseRef: z.string().min(1).default("main"),
  catalogPath: z.string().min(1).default("catalog/projects.yaml"),
});

const McpServerCommonSchema = {
  revision: z.string().min(1).optional(),
  enabled: z.boolean().default(true),
};

export const McpServerConfigSchema = z.discriminatedUnion("transport", [
  z.object({
    transport: z.literal("stdio"),
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    env: z.array(z.string().min(1)).optional(),
    ...McpServerCommonSchema,
  }),
  z.object({
    transport: z.literal("http"),
    url: z.string().url(),
    ...McpServerCommonSchema,
  }),
]);

export const SessionAutoRotateConfigSchema = z.object({
  /** Idle-session rotation is enabled by default. */
  enabled: z.boolean().optional(),
  /** Start a fresh session when the last one has been idle this long; 0 disables. Default 12. */
  idleHours: z.number().min(0).optional(),
  /** @deprecated Ignored: context length is managed by native provider compaction, without rotating sessions. */
  maxContextRatio: z.number().gt(0).max(1).optional(),
});

export const SessionRuntimeConfigSchema = z.object({
  maxQueuedTurns: z.number().int().min(1).max(1_000).default(100),
  autoRotate: SessionAutoRotateConfigSchema.optional(),
});

export const OrchestrationConfigSchema = z.object({
  projectCatalog: ProjectCatalogConfigSchema.optional(),
  mcpServers: z.record(McpServerConfigSchema).optional(),
  session: SessionRuntimeConfigSchema.optional(),
});

// An absent section must not start a poller, open a database or read a CLI login.
export const PersonalAssistantSchema = z.object({
  enabled: z.boolean().default(false),
  model: z.string().trim().max(160).regex(/^(?:[a-zA-Z0-9_.-]+\/[\w./:-]+)?$/).default(""),
  lookbackHours: z.number().int().min(1).max(168).default(24),
  intervalMinutes: z.union([z.literal(0), z.literal(15), z.literal(30), z.literal(60)]).default(0),
  includeTasks: z.boolean().default(true),
  includeDocuments: z.boolean().default(true),
  checkReplies: z.boolean().default(false),
  // Optional on older installations. Rules refer to server-issued, version-bound offers only.
  work: z.object({
    prepare: z.boolean(),
    reviewCards: z.boolean(),
    draftOnly: z.boolean().optional(),
    followMinutes: z.number().int().min(15).max(10080),
    digestHour: z.number().int().min(0).max(23).nullable(),
    quietStart: z.number().int().min(0).max(23),
    quietEnd: z.number().int().min(0).max(23),
    checks: z.array(z.object({
      pin:z.string().regex(/^[a-f0-9]{64}$/), botReply:z.boolean(),
      // The owner selects each direct conversation separately. No selection means manual only.
      contacts:z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(24).optional(),
      actionPin:z.string().regex(/^[a-f0-9]{64}$/).optional(),
    }).strict()).max(24),
  }).strict().optional(),
  watchDocuments: z.array(z.string().trim().max(320).regex(
    /^https:\/\/(?:[a-z0-9-]+\.)*(?:feishu\.cn|larksuite\.com)\/(?:docx?|wiki|sheets|base|slides)\/[A-Za-z0-9_-]+\/?$/i,
  )).max(12).default([]),
  aliases: z.array(z.string().trim().min(2).max(40).regex(/^[^\x00-\x1f\x7f]+$/)).max(16).default([]),
}).strict();
export type PersonalAssistantSettings = z.infer<typeof PersonalAssistantSchema>;

export const ConfigSchema = z.object({
  personalAssistant: PersonalAssistantSchema.extend({
    binding: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    generation: z.string().uuid().optional(),
    activatedAt: z.number().int().positive().optional(),
  }).optional(),
  contextRetrieval: z.object({
    enabled: z.boolean().optional(),
    scope: z.enum(["session", "related", "project"]).optional(),
    strategy: z.enum(["compact", "smart", "deep"]).optional(),
    warningPercent: z.number().int().min(50).max(100).optional(),
    autoCompact: z.boolean().optional(),
  }).strict().optional(),
  automation: z.object({
    enabled: z.boolean().optional(),
    maxConcurrent: z.number().int().min(0).max(100).optional(),
    reserveInteractive: z.number().int().min(0).max(100).optional(),
    failureThreshold: z.number().int().min(1).max(20).optional(),
    progressCard: z.boolean().optional(),
  }).strict().optional(),
  interaction: z.object({
    verbosity: z.enum(["inherit", "concise", "detailed"]).optional(),
    thinking: z.enum(["inherit", "show", "hide"]).optional(),
    tools: z.enum(["inherit", "hide"]).optional(),
    footer: z.enum(["standard", "compact", "hidden"]).optional(),
    progress: z.enum(["inherit", "quiet"]).optional(),
    questions: z.boolean().optional(),
    checkMissed: z.boolean().optional(),
  }).strict().optional(),
  feishu: z.object({
    domain: z.string().url().default("https://open.feishu.cn"),
    appId: z.string().min(1),
    appSecret: z.string().min(1),
    policy: FeishuPolicySchema.optional(),
    alertMonitor: z.object({
      enabled: z.boolean().optional(),
      pollIntervalMs: z.number().int().min(5_000).max(300_000).default(30_000),
      lookbackMs: z.number().int().min(1_000).max(86_400_000).default(600_000),
      dedupWindowMs: z.number().int().min(1_000).max(86_400_000).default(1_800_000),
      maxConcurrent: z.number().int().min(1).max(10).default(2),
      /** Terminal incidents older than this leave the state file and stop shaping their thread. */
      incidentRetentionMs: z.number().int().min(3_600_000).max(90 * 86_400_000).default(7 * 86_400_000),
      statusReactions: z.object({
        investigating: z.string().min(1), waiting: z.string().min(1), resolved: z.string().min(1),
        no_action: z.string().min(1), blocked: z.string().min(1),
      }).refine((mapping) => new Set(Object.values(mapping)).size === 5, "Alert statuses need distinct reactions").optional(),
      groups: z.array(z.object({
        chatId: z.string().regex(/^oc_/),
        name: z.string().max(100).optional(),
        enabled: z.boolean().optional(),
        senderAppIds: z.array(z.string().min(1)).min(1),
        /** Deprecated alias for a single approver; kept so existing configs load. */
        ownerOpenId: z.string().regex(/^ou_/).optional(),
        /** People who can authorize write actions. Anyone in the group can chat, close or reopen. */
        approverOpenIds: z.array(z.string().regex(/^ou_/)).optional(),
        /** Failure notifications only; does not grant approval rights. Omitted legacy configs use approvers. */
        responsibleOpenIds: z.array(z.string().regex(/^ou_[A-Za-z0-9_]+$/)).min(1).optional(),
        runbookPath: z.string().min(1).optional(),
      }).refine((group) => (group.approverOpenIds?.length ?? 0) > 0 || Boolean(group.ownerOpenId), "Alert group needs at least one approver")).min(1).refine((groups) => new Set(groups.map((group) => group.chatId)).size === groups.length, "Duplicate alert group"),
    }).optional(),
  }),
  botAccounts: BotAccountsSchema.optional(),
  // References only. Resolve on the Bridge when this channel is explicitly applied.
  slack: z.object({
    enabled: z.boolean().default(false),
    appId: z.string().regex(/^A[A-Z0-9]+$/),
    teamId: z.string().regex(/^T[A-Z0-9]+$/),
    botId: z.string().regex(/^B[A-Z0-9]+$/),
    agentRevision: z.string().min(1).max(128).optional(),
    appTokenRef: z.string().regex(/^(?:env:SLACK_APP_TOKEN|keychain:[a-zA-Z0-9._-]+)$/),
    botTokenRef: z.string().regex(/^(?:env:SLACK_BOT_TOKEN|keychain:[a-zA-Z0-9._-]+)$/),
    agentId: z.string().min(1),
    cwd: z.string().startsWith("/"),
  }).strict().optional(),
  telegram: z
    .object({
      botToken: z.string().min(1),
      admins: z.array(z.string()).optional(),
      allowedUsers: z.array(z.string()).optional(),
      allowedChats: z.array(z.string()).optional(),
      pollingTimeoutSec: z.number().int().min(1).max(50).default(25),
    })
    .optional(),
  runner: z.object({
    url: z.string().url().default("http://127.0.0.1:19789"),
    token: z.string().min(8),
  }),
  web: z
    .object({
      /** The Web surface is opt-in; channels and Core API remain independent. */
      enabled: z.boolean().default(false),
      /** Optional absolute path to the built React application. */
      staticDirectory: z.string().min(1).optional(),
    })
    .default({ enabled: false }),
  defaultAgent: z.string().min(1).optional(),
  defaultBackend: z.enum(SUPPORTED_AGENT_IDS).default("cursor"),
  backends: z.record(BackendProfileSchema).transform(mergeDefaultBackends),
  access: AccessConfigSchema.optional(),
  workspaces: WorkspacesConfigSchema.optional(),
  orchestration: OrchestrationConfigSchema.optional(),
  runnerHost: z
    .object({
      listen: z.string().default("127.0.0.1:19789"),
      maxConcurrentRuns: z.number().int().positive().default(4),
      /** auto_allow=全放行；prompt_deny=一律拒绝；prompt_feishu=在飞书里等 /approve /deny（超时拒绝） */
      acpPermissionPolicy: z
        .enum(["auto_allow", "prompt_deny", "prompt_feishu"])
        .default("auto_allow"),
      /** 一轮无结束信号的总超时（ms）；长任务可运行 6 小时，和停滞检测分开 */
      acpPromptTimeoutMs: z
        .number()
        .int()
        .positive()
        .default(6 * 60 * 60_000),
      /** 从发 prompt 起完全无任何输出的超时（ms） */
      acpNoOutputTimeoutMs: z
        .number()
        .int()
        .positive()
        .default(10 * 60_000),
      /** 已有输出后无新事件的 stall 超时（ms），到点判 fatal（疑似工具卡死） */
      acpStallTimeoutMs: z
        .number()
        .int()
        .positive()
        .default(30 * 60_000),
      /** 主轮 stop 后续读后台子 agent 输出（drain）总开关 */
      acpDrainBackgroundWork: z.boolean().default(true),
      /** drain probe 短窗：主轮 stop 后这么久无真实后台活动则判无后台（ms） */
      acpPostStopProbeMs: z.number().int().positive().default(8_000),
      /** drain quiet 长窗：确认有后台后这么久无新活动视为后台结束（ms） */
      acpPostStopQuietMs: z.number().int().positive().default(75_000),
      /** drain 独立硬上限：后台跑这么久仍未结束则停止跟踪（ms） */
      acpPostStopMaxMs: z.number().int().positive().default(20 * 60_000),
      /** 长驻会话池总开关：同会话消息复用适配器进程，省每轮 2-4s 冷启动 */
      acpSessionPool: z.boolean().default(true),
      /** 池内空闲会话进程的回收时限（ms） */
      acpSessionIdleMs: z
        .number()
        .int()
        .positive()
        .default(10 * 60_000),
      /** 池内最多保留多少个空闲会话进程 */
      acpSessionPoolMax: z.number().int().positive().default(4),
    })
    .optional(),
  /** Bridge 本地出站 API（供 Agent 内的 fcb 命令把文件/消息发回飞书） */
  bridge: z
    .object({
      apiPort: z.number().int().positive().default(19790),
    })
    .optional(),
});

export type AppConfig = z.infer<typeof ConfigSchema>;
export type SessionAutoRotateConfig = z.infer<typeof SessionAutoRotateConfigSchema>;
export type FeishuPolicy = z.infer<typeof FeishuPolicySchema>;

/** Web 设置页的 defaultAgent 优先；没有再回退到 defaultBackend。 */
export function resolveDefaultAgentId(
  config: Pick<AppConfig, "defaultAgent" | "defaultBackend" | "backends">,
): string {
  const preferred = config.defaultAgent?.trim();
  if (preferred && Object.hasOwn(config.backends,preferred)) return preferred;
  if (config.defaultBackend && config.backends[config.defaultBackend]) {
    return config.defaultBackend;
  }
  for (const id of SUPPORTED_AGENT_IDS) {
    if (config.backends[id]) return id;
  }
  return Object.keys(config.backends)[0] ?? "cursor";
}

export function isSupportedAgentId(id: string): id is SupportedAgentId {
  return (SUPPORTED_AGENT_IDS as readonly string[]).includes(id);
}

export function defaultConfig(): AppConfig {
  return ConfigSchema.parse({
    feishu: {
      domain: "https://open.feishu.cn",
      appId: "cli_placeholder",
      appSecret: "secret_placeholder",
      policy: {
        requireMention: true,
        dmMode: "open",
        respondToMentionAll: false,
      },
    },
    runner: {
      url: "http://127.0.0.1:19789",
      token: "change-me-runner-token",
    },
    web: {
      enabled: false,
    },
    defaultAgent: undefined,
    defaultBackend: "cursor",
    backends: DEFAULT_BACKEND_PROFILES,
    workspaces: {
      root: `${process.env.HOME ?? ""}/Projects`,
    },
  });
}

/** Resolve effective requireMention for a chat (scenarios override global). */
export function resolveRequireMention(
  policy: FeishuPolicy | undefined,
  chatId: string,
): boolean {
  const base = policy?.requireMention ?? true;
  if (!policy?.scenarios?.length) return base;
  for (const scenario of policy.scenarios) {
    if (!scenario.chats.includes(chatId)) continue;
    if (scenario.enabled === false) continue;
    if (scenario.requireMention !== undefined) return scenario.requireMention;
  }
  return base;
}
