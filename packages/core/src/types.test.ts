import { describe, expect, it } from "vitest";
import {
  ActionSchema, alertRecovery, bindingTransitions, callbackActions, CallbackSchema,
  coordinationApi, deliveryTransitions, TeamSummarySchema,
} from "./coordination.js";
import {
  DEFAULT_DATA_DIR,
  parseSessionKey,
  serializeSessionKey,
  type AgentEvent,
} from "./types.js";
import {
  ACP_CODEX_ACP_VERSION,
  ConfigSchema,
  defaultConfig,
  resolveDefaultAgentId,
  resolveRequireMention,
} from "./config-schema.js";

describe("session key", () => {
  it("roundtrips", () => {
    const key = {
      chatId: "oc_abc",
      topicId: "om_thread",
      backendId: "cursor",
      cwd: "/Users/dev/project",
    };
    const raw = serializeSessionKey(key);
    expect(parseSessionKey(raw)).toEqual(key);
  });

  describe("AgentEvent transport", () => {
    it("preserves block identity and side-effect metadata", () => {
      const events: AgentEvent[] = [
        {
          type: "text_delta",
          blockId: "answer_1",
          messageId: "message_1",
          phase: "final_answer",
          text: "done",
        },
        {
          type: "tool_start",
          toolCallId: "tool_1",
          name: "deploy",
          sideEffects: true,
        },
      ];

      expect(JSON.parse(JSON.stringify(events))).toEqual(events);
    });
  });
});

describe("CodeBridge defaults", () => {
  it("uses the renamed data directory", () => {
    expect(DEFAULT_DATA_DIR).toMatch(/\.codebridge$/);
  });

  it("allows six-hour tasks while keeping no-output and stall watchdogs short", () => {
    const config = ConfigSchema.parse({
      ...defaultConfig(),
      runnerHost: {},
    });

    expect(config.runnerHost?.acpPromptTimeoutMs).toBe(6 * 60 * 60_000);
    expect(config.runnerHost?.acpNoOutputTimeoutMs).toBe(10 * 60_000);
    expect(config.runnerHost?.acpStallTimeoutMs).toBe(30 * 60_000);
  });
});

describe("resolveRequireMention", () => {
  it("uses scenario override", () => {
    const policy = {
      requireMention: true,
      dmMode: "open" as const,
      respondToMentionAll: false,
      scenarios: [
        { name: "trusted", chats: ["oc_trust"], requireMention: false },
      ],
    };
    expect(resolveRequireMention(policy, "oc_trust")).toBe(false);
    expect(resolveRequireMention(policy, "oc_other")).toBe(true);
  });
});

describe("ACP-only backend configuration", () => {
  it("rejects the removed CLI transport", () => {
    expect(() =>
      ConfigSchema.parse({
        feishu: { appId: "app", appSecret: "secret" },
        runner: { token: "runner-token" },
        backends: {
          cursor: {
            type: "cursor-cli",
            transport: "cli",
          },
        },
      }),
    ).toThrow();
  });

  it("does not pin default models or effort to stale values", () => {
    const config = ConfigSchema.parse({
      ...defaultConfig(),
    });

    expect(config.backends.cursor?.model).toBeUndefined();
    expect(config.backends.claude?.model).toBeUndefined();
    expect(config.backends.claude?.effort).toBeUndefined();
    expect(Object.keys(config.backends).sort()).toEqual([
      "claude",
      "codex",
      "cursor",
      "opencode",
      "pi",
    ]);
    expect(config.backends.pi?.type).toBe("pi-sdk");
    expect(config.backends.opencode).toMatchObject({
      type: "generic-spawn",
      acpCommand: "opencode",
      acpArgs: ["acp"],
    });
    expect(config.backends.codex).toMatchObject({
      type: "codex",
      acpCommand: "npx",
      acpArgs: ["-y", `@agentclientprotocol/codex-acp@${ACP_CODEX_ACP_VERSION}`],
    });
  });

  it("accepts optional Telegram and arbitrary ACP config overrides", () => {
    const config = ConfigSchema.parse({
      ...defaultConfig(),
      telegram: { botToken: "123:token", allowedChats: ["-1001"] },
    });
    expect(config.telegram?.botToken).toBe("123:token");
    expect(config.telegram?.allowedChats).toEqual(["-1001"]);
  });

  it("keeps Project Catalog Git integration explicit and scoped", () => {
    const config = ConfigSchema.parse({
      ...defaultConfig(),
      orchestration: {
        projectCatalog: {
          repositoryPath: "/srv/codebridge-catalog",
          baseRef: "origin/main",
          catalogPath: "catalog/projects.yaml",
        },
      },
    });
    expect(config.orchestration?.projectCatalog).toEqual({
      repositoryPath: "/srv/codebridge-catalog",
      baseRef: "origin/main",
      catalogPath: "catalog/projects.yaml",
    });
  });

  it("bounds the Session queue configuration", () => {
    const config = ConfigSchema.parse({
      ...defaultConfig(),
      orchestration: {
        session: { maxQueuedTurns: 250 },
      },
    });

    expect(config.orchestration?.session?.maxQueuedTurns).toBe(250);
    expect(() => ConfigSchema.parse({
      ...defaultConfig(),
      orchestration: { session: { maxQueuedTurns: 1_001 } },
    })).toThrow();
  });

  it("accepts MCP server configuration without storing credential values", () => {
    const config = ConfigSchema.parse({
      ...defaultConfig(),
      orchestration: {
        mcpServers: {
          logs: {
            transport: "stdio",
            command: "npx",
            args: ["logs-mcp"],
            env: ["LOGS_MCP_TOKEN"],
            revision: "config:1",
          },
          catalog: {
            transport: "http",
            url: "https://mcp.example.test/api",
          },
        },
      },
    });
    expect(config.orchestration?.mcpServers?.logs).toMatchObject({
      command: "npx",
      env: ["LOGS_MCP_TOKEN"],
    });
    expect(config.orchestration?.mcpServers?.catalog.transport).toBe("http");
  });
});

describe("resolveDefaultAgentId", () => {
  it("prefers Web defaultAgent over defaultBackend", () => {
    const config = ConfigSchema.parse({
      ...defaultConfig(),
      defaultAgent: "pi",
      defaultBackend: "cursor",
    });
    expect(resolveDefaultAgentId(config)).toBe("pi");
  });

  it("fills missing supported backends so /backend can switch to all five", () => {
    const config = ConfigSchema.parse({
      ...defaultConfig(),
      backends: {
        cursor: { type: "cursor-cli" },
      },
    });
    expect(config.backends.opencode?.acpCommand).toBe("opencode");
    expect(resolveDefaultAgentId({
      ...config,
      defaultAgent: "opencode",
    })).toBe("opencode");
  });
});

it("ignores a disabled reply override instead of turning on automatic replies", () => {
  expect(resolveRequireMention({ requireMention: true, dmMode: "open", respondToMentionAll: false,
    scenarios: [{ name: "Paused exception", chats: ["oc_fixture"], requireMention: false, enabled: false }] }, "oc_fixture")).toBe(true);
});

// These contracts have no live route. Keep the original entry points independent.
describe("coordination v1 contracts", () => {
  const refs = { accountRef: "account_one", generation: 1, bindingRevision: 0 };
  const challenge = {
    accountRef: refs.accountRef, expectedGeneration: 1, expectedBindingRevision: 0, requestId: "request_one",
  };

  it("keeps configuration and work revisions separate", () => {
    const endpoints = Object.values(coordinationApi);
    expect(new Set(endpoints.map(e => e.method + " " + e.path)).size).toBe(15);
    expect(endpoints.filter(e => e.ifMatch)).toHaveLength(6);
    for (const entry of endpoints) {
      expect(entry.ifMatch).toBe(entry.method === "POST" && entry.path.startsWith("/v1/management/"));
      expect(entry.path).not.toContain("/settle");
    }
    expect(coordinationApi.challenge.input.parse(challenge)).toEqual(challenge);
    expect(coordinationApi.listItems.input.parse({})).toEqual({ limit: 20 });
    for (const limit of [-1, 0, 51, null, false, "", "20", 1.1]) {
      expect(coordinationApi.listItems.input.safeParse({ limit }).success).toBe(false);
    }
    expect(defaultConfig()).not.toHaveProperty("coordination");
  });

  it("never accepts proof, actor or platform address fields from the control plane", () => {
    const input = { ...challenge, candidateRef: "candidate_one" };
    expect(coordinationApi.confirm.input.safeParse(input).success).toBe(true);
    for (const field of ["actor", "approved", "userId", "chatId", "openId", "root", "proofPath", "token", "v"]) {
      expect(coordinationApi.confirm.input.safeParse({ ...input, [field]: true }).success).toBe(false);
    }
    const view = { ...refs, state: "unbound", next: "challenge" };
    expect(coordinationApi.bindingStatus.output.parse(view)).toEqual(view);
    expect(coordinationApi.bindingStatus.output.safeParse({ ...view, code: "secret" }).success).toBe(false);
    expect(coordinationApi.confirm.output.safeParse({ ...view, state: "active" }).success).toBe(false);
  });

  it("keeps source actions separate from approvals", () => {
    const input = { expectedRevision: 1, requestId: "request_one" };
    for (const action of ["execute", "send", "approve", "reconcile", "confirm_scope", "remind"]) {
      expect(coordinationApi.applyDecision.input.safeParse({ ...input, action }).success).toBe(false);
    }
    expect(coordinationApi.applyDecision.input.parse({ ...input, action: "remind", preset: 30 }).preset).toBe(30);
    expect(coordinationApi.applyDecision.input.safeParse({ ...input, action: "handled", preset: 30 }).success).toBe(false);
  });

  it("keeps navigation, local decisions, route review and binding approval disjoint", () => {
    const kinds = Object.keys(callbackActions);
    expect(kinds.sort()).toEqual(["owner_binding_v1", "route_review_v1", "work_action_v1", "work_view_v1"]);
    for (const kind of kinds) {
      const value = { kind, token: "a".repeat(32) };
      expect(CallbackSchema.parse(value)).toEqual(value);
      expect(CallbackSchema.safeParse({ ...value, action: "approve" }).success).toBe(false);
    }
    for (const kind of ["case_choice", "group_proposal", "personal_review", "work_view_v2"]) {
      expect(CallbackSchema.safeParse({ kind, token: "a".repeat(32) }).success).toBe(false);
    }
    expect(callbackActions.work_view_v1).toContain("more");
    expect(callbackActions.work_view_v1).not.toContain("dismissed");
  });

  const card = {
    accountRef: "account_one", generation: 1, actorScope: "owner_one", cardRef: "card_one",
    conversationRef: "chat_one", messageRef: "message_one", cardRevision: 2,
    expiresAt: 1700000300000, nonceHash: "0".repeat(64),
  };
  it("allows view navigation without a selected item but binds detail to a stable reference", () => {
    const page = { ...card, kind: "work_view_v1", action: "next" };
    expect(ActionSchema.safeParse(page).success).toBe(true);
    expect(ActionSchema.safeParse({ ...page, consumedAt: null }).success).toBe(false);
    const more = { ...page, action: "more" };
    expect(ActionSchema.safeParse(more).success).toBe(false);
    expect(ActionSchema.safeParse({ ...more, sourceRef: "work_one", displayedRevision: 1 }).success).toBe(true);
  });

  it("limits scope review to matching actors and unresolved reads after safe retries", () => {
    const scope = {
      incidentRef: "case_one", accountRef: card.accountRef, generation: 1, actorRef: card.actorScope,
      conversationRef: "group_one", threadRef: "thread_one", originalRef: "original_one", sourceRevision: 1,
      purpose: "fulfillment", operationDigest: "1".repeat(64), expectedCount: 1, expiresAt: card.expiresAt,
    };
    const review = {
      ...card, kind: "work_action_v1", action: "confirm_scope", sourceRef: scope.incidentRef, expectedRevision: 1,
      requestId: "request_one", consumedAt: null, scope, reason: "transient", attempts: 3, execution: "not_started",
    };
    expect(ActionSchema.safeParse(review).success).toBe(true);
    for (const change of [{ actorScope: "other" }, { scope: { ...scope, expectedCount: 0 } },
      { attempts: 2 }, { execution: "unknown" }, { execution: "completed" }]) {
      expect(ActionSchema.safeParse({ ...review, ...change }).success).toBe(false);
    }
    for (const reason of ["forbidden", "withdrawn", "changed", "mismatch"]) {
      expect(ActionSchema.safeParse({ ...review, reason }).success).toBe(false);
    }
  });

  it("only projects allowlisted public fields", () => {
    const summary = { category: "group", status: "pending", next: "review", updatedAt: 1700000000000 };
    expect(TeamSummarySchema.parse(summary)).toEqual(summary);
    for (const extra of ["title", "text", "userId", "link", "count", "workRef", "actions"]) {
      expect(TeamSummarySchema.safeParse({ ...summary, [extra]: "private" }).success).toBe(false);
    }
    expect(TeamSummarySchema.safeParse({ ...summary, next: "@all" }).success).toBe(false);
  });

  it("does not equate intake, approval, dispatch and business completion", () => {
    expect(bindingTransitions.candidate).not.toContain("active");
    expect(bindingTransitions.pending_revocation).not.toContain("active");
    expect(deliveryTransitions.unknown).not.toContain("planned");
    expect(deliveryTransitions.accepted).toHaveLength(0);
    expect(alertRecovery.transient.retry).toBe(true);
    expect(alertRecovery.throttled.retry).toBe(true);
    for (const reason of ["forbidden", "withdrawn", "changed", "mismatch", "unavailable"] as const) {
      expect(alertRecovery[reason].retry).toBe(false);
    }
  });
});
