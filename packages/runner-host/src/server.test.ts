import type { PiSession } from "@codebridge/backends";
import { defaultConfig, type AgentEvent, type RunContext, type RunRequest } from "@codebridge/core";
import { RunnerClient } from "@codebridge/runner-client";
import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createRunnerApp, RunnerHost } from "./server.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise((resolve) => setTimeout(resolve, 20));
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 20,
    });
  }
});

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const result: AgentEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}

function request(cwd: string): RunRequest {
  return {
    runId: "bad-cwd",
    sessionKey: { chatId: "chat", backendId: "cursor", cwd },
    prompt: "hi",
  };
}

function setupAgentSetupService(overrides: Partial<{
  list: () => Promise<unknown>;
  detect: (agentId: string) => Promise<unknown>;
  install: (agentId: string, strategyId: string) => Promise<unknown>;
}> = {}) {
  return {
    list: overrides.list ?? vi.fn().mockResolvedValue([
      {
        agentId: "opencode",
        installation: "installed",
        configuration: "configured",
        runtime: "healthy",
        canSelectDefault: true,
        canCreateSession: true,
      },
    ]),
    detect: overrides.detect ?? vi.fn().mockResolvedValue({
      agentId: "opencode",
      installation: "installed",
      configuration: "configured",
      runtime: "healthy",
      canSelectDefault: true,
      canCreateSession: true,
    }),
    install: overrides.install ?? vi.fn().mockResolvedValue({
      agentId: "opencode",
      ok: true,
      installation: "installed",
      configuration: "configured",
      runtime: "healthy",
      canSelectDefault: true,
      canCreateSession: true,
    }),
  };
}

it("reports in-flight direct Runner calls until their stream settles", async () => {
  let finish!: () => void;
  const wait = new Promise<void>(r=>{finish=r;});
  const app = createRunnerApp({ registryIds: [], activeCompactions:0, async *executeRun() {
    await wait; yield {type:"done",exitCode:0};
  } } as unknown as RunnerHost,"fixture");
  const headers = { authorization:"Bearer fixture","Content-Type":"application/json" };
  const request = await app.request("/runs",{method:"POST",headers,body:JSON.stringify({runId:"direct"})});
  const status = async () => (await app.request("/health",{headers})).json();
  expect(await status()).toMatchObject({activeRunRequests:1});
  finish();
  await request.text();
  expect(await status()).toMatchObject({activeRunRequests:0});
});

it("attests the startup command evidence only on authenticated health requests", async () => {
  const raw = JSON.stringify({ protocol: 2, piSdk: true, codexProfiles: { example: "a".repeat(64) } });
  vi.stubEnv("CODEBRIDGE_COMMAND_EVIDENCE", raw);
  try {
    const app = createRunnerApp({ registryIds: [], activeCompactions: 0 } as unknown as RunnerHost, "test");
    expect((await app.request("/health")).status).toBe(401);
    const health = await (await app.request("/health", { headers: { authorization: "Bearer test" } })).json();
    expect(health).toMatchObject({ commandProtocol: 2, commandEvidenceDigest: createHash("sha256").update(raw).digest("hex") });
    expect(JSON.stringify(health)).not.toContain("example");
  } finally {
    vi.unstubAllEnvs();
  }
});

describe("RunnerHost doctor auth probes", () => {
  it("reports each configured ACP backend's auth probe, and never aborts on a failing/throwing probe", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-doctor-"));
    tmpDirs.push(dataDir);
    const probeAuth = vi.fn(async (agentId: string) => {
      if (agentId === "claude") {
        return { ok: false, advisory: true, message: "Not logged in" };
      }
      if (agentId === "codex") {
        throw new Error("probe blew up");
      }
      return { ok: true, advisory: true, message: "ok" };
    });
    const service = { ...setupAgentSetupService(), probeAuth };
    const config = {
      ...defaultConfig(),
      backends: {
        // 无效命令让 registry.doctor() 的 ACP initialize 探测快速失败，而非真去 spawn npx
        claude: { type: "claude-code" as const, acpCommand: "definitely-not-a-real-binary-xyz" },
        codex: { type: "codex" as const, acpCommand: "definitely-not-a-real-binary-xyz" },
        cursor: { type: "cursor-cli" as const, acpCommand: "definitely-not-a-real-binary-xyz" },
        pi: { type: "pi-sdk" as const },
      },
    };
    const host = new RunnerHost({
      token: "token",
      config,
      dataDir,
      agentSetupService: service as never,
    });

    const result = await host.doctor();

    expect(result.authProbes).toEqual({
      claude: { ok: false, advisory: true, message: "Not logged in" },
      codex: { ok: false, advisory: true, message: "probe blew up" },
      cursor: { ok: true, advisory: true, message: "ok" },
      // pi-sdk 不在 AGENT_ID_BY_BACKEND_TYPE 映射内，doctor 不为它探测认证状态
    });
    expect(probeAuth).toHaveBeenCalledWith("claude");
    expect(probeAuth).toHaveBeenCalledWith("codex");
    expect(probeAuth).toHaveBeenCalledWith("cursor");
    expect(probeAuth).not.toHaveBeenCalledWith("pi");
  });
});

describe("RunnerHost Agent setup", () => {
  it("lists setup states and relays detect/install results", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-setup-"));
    tmpDirs.push(dataDir);
    const service = setupAgentSetupService();
    const host = new RunnerHost({
      token: "token",
      config: defaultConfig(),
      dataDir,
      agentSetupService: service as never,
    });
    const app = createRunnerApp(host, "token");

    const list = await app.request("/agents/setup", {
      headers: { authorization: "Bearer token" },
    });
    expect(await list.json()).toMatchObject({
      agents: [
        expect.objectContaining({
          agentId: "opencode",
          canSelectDefault: true,
        }),
      ],
    });

    const all = await app.request("/agents/detect", {
      method: "POST", headers: { authorization: "Bearer token" },
    });
    expect(await all.json()).toMatchObject({agents:[{agentId:"opencode",runtime:"healthy"}]});
    // list() already runs a full detection pass internally.
    expect(service.list).toHaveBeenCalledTimes(2);
    expect(service.detect).not.toHaveBeenCalled();

    const detect = await app.request("/agents/opencode/detect", {
      method: "POST",
      headers: { authorization: "Bearer token" },
    });
    expect(await detect.json()).toMatchObject({
      agentId: "opencode",
      installation: "installed",
    });

    const install = await app.request("/agents/opencode/install", {
      method: "POST",
      headers: { authorization: "Bearer token", "content-type": "application/json" },
      body: JSON.stringify({ strategy_id: "npm-global", command: "rm -rf /" }),
    });
    expect(await install.json()).toMatchObject({
      agentId: "opencode",
      ok: true,
    });
    expect((service.install as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith("opencode", "npm-global");
    host.shutdown();
  });

  it("returns structured setup errors for missing agents and strategies", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-setup-"));
    tmpDirs.push(dataDir);
    const service = setupAgentSetupService({
      detect: async () => {
        throw new Error("Unknown agent: missing");
      },
      install: async () => {
        throw new Error("Unknown install strategy: opencode/missing");
      },
    });
    const host = new RunnerHost({
      token: "token",
      config: defaultConfig(),
      dataDir,
      agentSetupService: service as never,
    });
    const app = createRunnerApp(host, "token");

    const detect = await app.request("/agents/missing/detect", {
      method: "POST",
      headers: { authorization: "Bearer token" },
    });
    expect(detect.status).toBe(404);
    expect(await detect.json()).toMatchObject({ error: "agent_not_found" });

    const missingStrategy = await app.request("/agents/opencode/install", {
      method: "POST",
      headers: { authorization: "Bearer token", "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(missingStrategy.status).toBe(400);
    expect(await missingStrategy.json()).toMatchObject({
      error: "install_strategy_not_found",
    });
    host.shutdown();
  });
});

describe("RunnerHost Skill control plane", () => {
  it("exposes authenticated scan, source, preview, and apply routes", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-skills-"));
    tmpDirs.push(dataDir);
    const snapshot = {
      skills: [],
      targets: [],
      summary: { total: 0, sources: 0, linked: 0, issues: 0 },
      scanned_at: "2026-08-24T00:00:00.000Z",
    };
    const plan = {
      plan_id: "plan-1",
      actor_id: "local:web",
      kind: "assignment",
      skill_id: "skill-1",
      package_revision: "revision",
      source_path: "/source/skill-one",
      target_path: "/target/skill-one",
      source_fingerprint: "source",
      target_fingerprint: "absent",
      expires_at: "2026-08-24T01:00:00.000Z",
      steps: [],
      can_apply: true,
      detail: null,
      request: { enabled: true, agent_id: "claude" },
    };
    const skillControlPlane = {
      scan: vi.fn(() => snapshot),
      addSource: vi.fn(() => snapshot),
      previewAdopt: vi.fn(() => ({ ...plan, kind: "adopt" })),
      previewAssignment: vi.fn(() => plan),
      previewGlobalState: vi.fn(() => ({ ...plan, kind: "global_state" })),
      previewUnmanage: vi.fn(() => ({ ...plan, kind: "unmanage" })),
      applyPlan: vi.fn(() => ({ plan_id: "plan-1", transaction_id: "tx-1", snapshot })),
    };
    const host = new RunnerHost({
      token: "token",
      config: defaultConfig(),
      dataDir,
      skillControlPlane: skillControlPlane as never,
    });
    const app = createRunnerApp(host, "token");

    const unauthorized = await app.request("/skills");
    expect(unauthorized.status).toBe(401);

    const list = await app.request("/skills", {
      headers: { authorization: "Bearer token" },
    });
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual(snapshot);
    expect(skillControlPlane.scan).toHaveBeenLastCalledWith(true);
    snapshot.skills.push({ id: "fixture", name: "fixture", description: null, source_path: "/skills/fixture", global_state: "enabled",
      package_revision: "must-not-be-exposed", revision: "must-not-be-exposed", targets: [{ agent_id: "codex", state: "follows_global", mutable: false }] } as never);
    expect((await app.request("/skills/selection")).status).toBe(401);
    const selection = await app.request("/skills/selection", { headers: { authorization: "Bearer token" } });
    expect(selection.status).toBe(200);
    expect(await selection.json()).toEqual({ skills: [{ id: "fixture", name: "fixture", description: null, source_path: "/skills/fixture", global_state: "enabled", targets: [{ agent_id: "codex", state: "follows_global" }] }] });
    expect(skillControlPlane.scan).toHaveBeenLastCalledWith(false);
    snapshot.skills.pop();

    const source = await app.request("/skills/sources", {
      method: "POST",
      headers: { authorization: "Bearer token", "content-type": "application/json" },
      body: JSON.stringify({ path: "/source" }),
    });
    expect(source.status).toBe(200);
    expect(skillControlPlane.addSource).toHaveBeenCalledWith("/source");

    const preview = await app.request("/skills/assignments/preview", {
      method: "POST",
      headers: { authorization: "Bearer token", "content-type": "application/json" },
      body: JSON.stringify({
        skill_id: "skill-1", agent_id: "claude", enabled: true, actor_id: "local:web",
      }),
    });
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({ plan_id: "plan-1" });

    const apply = await app.request("/skills/assignment-plans/plan-1/apply", {
      method: "POST",
      headers: { authorization: "Bearer token", "content-type": "application/json" },
      body: JSON.stringify({ actor_id: "local:web" }),
    });
    expect(apply.status).toBe(200);
    expect(await apply.json()).toMatchObject({ transaction_id: "tx-1" });
    host.shutdown();
  });

  it("validates assignment bodies and returns structured domain errors", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-skills-"));
    tmpDirs.push(dataDir);
    const skillControlPlane = {
      scan: vi.fn(),
      addSource: vi.fn(() => {
        const error = new Error("invalid source") as Error & { code: string; status: number };
        error.code = "skill_source_invalid";
        error.status = 400;
        throw error;
      }),
      previewAdopt: vi.fn(),
      previewAssignment: vi.fn(),
      previewGlobalState: vi.fn(),
      previewUnmanage: vi.fn(),
      applyPlan: vi.fn(),
    };
    const host = new RunnerHost({
      token: "token",
      config: defaultConfig(),
      dataDir,
      skillControlPlane: skillControlPlane as never,
    });
    const app = createRunnerApp(host, "token");
    const headers = { authorization: "Bearer token", "content-type": "application/json" };

    const malformed = await app.request("/skills/assignments/preview", {
      method: "POST",
      headers,
      body: JSON.stringify({ skill_id: "skill-1", agent_id: "codex" }),
    });
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ error: "invalid_skill_assignment" });

    const invalidSource = await app.request("/skills/sources", {
      method: "POST",
      headers,
      body: JSON.stringify({ path: "/missing" }),
    });
    expect(invalidSource.status).toBe(400);
    expect(await invalidSource.json()).toEqual({
      error: "skill_source_invalid",
      message: "invalid source",
    });
    host.shutdown();
  });
});

describe("RunnerHost cwd validation", () => {
  it("returns Codex ACP built-in commands without opening the provider Session", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-codex-commands-"));
    tmpDirs.push(dataDir, cwd);
    const config = defaultConfig();
    config.backends.codex = { type: "codex" };
    const host = new RunnerHost({
      token: "token",
      config,
      dataDir,
      codexSkillLister: async () => [
        { name: "$dcp", description: "Operate DCP workflows" },
      ],
    });

    await expect(host.listCommands("codex", cwd)).resolves.toMatchObject({
      commands: expect.arrayContaining([
        expect.objectContaining({ name: "plan", description: "Turn plan mode on." }),
        expect.objectContaining({ name: "mcp", description: "List configured Model Context Protocol (MCP) tools." }),
        expect.objectContaining({ name: "skills", description: "List available skills." }),
        expect.objectContaining({ name: "status", description: "Display session configuration and token usage." }),
        expect.objectContaining({ name: "review", description: "Review uncommitted changes, or review with custom instructions." }),
        expect.objectContaining({ name: "$dcp", description: "Operate DCP workflows" }),
      ]),
    });
    host.shutdown();
  });

  it("lists immediate workspace entries without traversing outside the authorized root", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-list-"));
    fs.mkdirSync(path.join(cwd, "src"));
    fs.writeFileSync(path.join(cwd, "README.md"), "readme");
    tmpDirs.push(dataDir, cwd);
    const host = new RunnerHost({ token: "token", config: defaultConfig(), dataDir });
    const listDirectory = (host as unknown as {
      listDirectory?: (root: string, relativePath?: string) => Promise<unknown>;
    }).listDirectory;

    expect(listDirectory).toBeTypeOf("function");
    if (!listDirectory) return;
    await expect(listDirectory.call(host, cwd)).resolves.toMatchObject({
      ok: true,
      root: fs.realpathSync(cwd),
      entries: [
        { name: "src", path: "src", absolutePath: path.join(fs.realpathSync(cwd), "src"), kind: "directory" },
        { name: "README.md", path: "README.md", absolutePath: path.join(fs.realpathSync(cwd), "README.md"), kind: "file" },
      ],
    });
    await expect(listDirectory.call(host, cwd, "../")).resolves.toMatchObject({ ok: false });
    host.shutdown();
  });

  it("exposes provider session history for imported Workbench sessions", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-history-"));
    tmpDirs.push(dataDir, cwd);
    const host = new RunnerHost({ token: "token", config: defaultConfig(), dataDir });
    vi.spyOn(host, "loadSessionHistory").mockResolvedValue([
      { kind: "message", text: "历史问题" },
    ]);
    const app = createRunnerApp(host, "token");

    const response = await app.request(
      `/sessions/provider-1/history?backend=claude&cwd=${encodeURIComponent(cwd)}`,
      { headers: { authorization: "Bearer token" } },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ events: [{ kind: "message", text: "历史问题" }] });
    host.shutdown();
  });

  it("picks and authorizes a directory through an injectable host picker", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    const target = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-pick-"));
    tmpDirs.push(dataDir, target);
    const host = new RunnerHost({
      token: "token",
      config: defaultConfig(),
      dataDir,
      directoryPicker: async () => target,
    });

    await expect(host.pickDirectory()).resolves.toEqual({
      ok: true,
      path: fs.realpathSync(target),
    });
    host.shutdown();
  });

  it("reports an explicit cancellation from the host picker", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    tmpDirs.push(dataDir);
    const host = new RunnerHost({
      token: "token",
      config: defaultConfig(),
      dataDir,
      directoryPicker: async () => null,
    });

    await expect(host.pickDirectory()).resolves.toEqual({ ok: true, cancelled: true });
    host.shutdown();
  });

  it("returns an explicit error for a relative cwd before spawning", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    tmpDirs.push(dataDir);
    const host = new RunnerHost({ token: "token", config: defaultConfig(), dataDir });

    const events = await collect(host.executeRun(request("mypy")));

    expect(events).toContainEqual({
      type: "error",
      message: expect.stringContaining("绝对路径"),
      fatal: true,
    });
    expect(events.at(-1)).toEqual({ type: "done", exitCode: 1 });
    host.shutdown();
  });

  it("returns an explicit error for a missing cwd before spawning", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    tmpDirs.push(dataDir);
    const host = new RunnerHost({ token: "token", config: defaultConfig(), dataDir });
    const missing = path.join(dataDir, "missing");

    const events = await collect(host.executeRun(request(missing)));

    expect(events).toContainEqual({
      type: "error",
      message: expect.stringContaining("不存在"),
      fatal: true,
    });
    expect(events.at(-1)).toEqual({ type: "done", exitCode: 1 });
    host.shutdown();
  });

  it("validates every additional directory before spawning", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-workspace-"));
    tmpDirs.push(dataDir, cwd);
    const config = defaultConfig();
    config.backends.cursor = {
      ...config.backends.cursor!,
      acpCommand: "fcb-missing-acp-adapter-for-test",
      acpArgs: [],
    };
    const host = new RunnerHost({ token: "token", config, dataDir });
    const run = request(cwd);
    run.additionalDirectories = ["relative/shared"];

    const events = await collect(host.executeRun(run));

    expect(events).toContainEqual({
      type: "error",
      message: expect.stringContaining("附加目录必须使用绝对路径"),
      fatal: true,
    });
    expect(events.at(-1)).toEqual({ type: "done", exitCode: 1 });
    host.shutdown();
  });

  it("returns an explicit error instead of an empty list for a bad session-list cwd", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    tmpDirs.push(dataDir);
    const host = new RunnerHost({ token: "token", config: defaultConfig(), dataDir });

    const result = await host.listSessions("cursor", "mypy", {
      all: true,
    });

    expect(result.sessions).toEqual([]);
    expect(result.error).toContain("绝对路径");
    host.shutdown();
  });

  it("returns an explicit error when the ACP adapter cannot list sessions", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    tmpDirs.push(dataDir);
    const config = defaultConfig();
    config.backends.cursor = {
      ...config.backends.cursor!,
      acpCommand: "fcb-missing-acp-adapter-for-test",
      acpArgs: [],
    };
    const host = new RunnerHost({ token: "token", config, dataDir });

    const result = await host.listSessions("cursor", dataDir);

    expect(result.sessions).toEqual([]);
    expect(result.error).toContain("ACP session/list failed");
    host.shutdown();
  });

  it("opens an absolute directory to verify macOS access", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    const target = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-authorize-"));
    tmpDirs.push(dataDir, target);
    const host = new RunnerHost({ token: "token", config: defaultConfig(), dataDir });

    await expect(host.authorizeDirectory(target)).resolves.toEqual({
      ok: true,
      path: fs.realpathSync(target),
    });
    await expect(host.authorizeDirectory("relative/path")).resolves.toEqual({
      ok: false,
      error: expect.stringContaining("绝对路径"),
    });
    host.shutdown();
  });

  it("uses asynchronous directory access so a TCC prompt does not block Runner", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    const target = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-authorize-"));
    tmpDirs.push(dataDir, target);
    const host = new RunnerHost({ token: "token", config: defaultConfig(), dataDir });
    const open = vi.spyOn(fs.promises, "opendir");

    await host.authorizeDirectory(target);

    expect(open).toHaveBeenCalledWith(path.resolve(target));
    host.shutdown();
  });
});

describe("RunnerHost steering", () => {
  it("forwards steering to the active ACP run", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    tmpDirs.push(dataDir);
    const host = new RunnerHost({ token: "token", config: defaultConfig(), dataDir });
    const active = (host as unknown as {
      active: Map<string, unknown>;
    }).active;
    active.set("r1", {
      runId: "r1",
      aborted: false,
      cancel: () => {},
      steer: async (prompt: string) => ({ outcome: `injected:${prompt}` }),
    });
    const api = host as unknown as {
      steer?: (
        runId: string,
        prompt: string,
      ) => Promise<{ ok: boolean; outcome?: string; error?: string }>;
    };

    expect(typeof api.steer).toBe("function");
    expect(await api.steer!("r1", "focus")).toEqual({
      ok: true,
      outcome: "injected:focus",
    });
    host.shutdown();
  });
});

describe("RunnerHost session lifecycle", () => {
  it("closes the provider through the HTTP contract when its event consumer fails", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-consumer-failure-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-workspace-consumer-failure-"));
    tmpDirs.push(dataDir, cwd);
    const config = defaultConfig();
    config.backends.pi = { type: "pi-sdk" };
    let finishPrompt!: () => void;
    const promptFinished = new Promise<void>((resolve) => { finishPrompt = resolve; });
    const abort = vi.fn(async () => { finishPrompt(); });
    const dispose = vi.fn();
    const host = new RunnerHost({
      token: "token", config, dataDir,
      piSessionFactory: async () => ({
        sessionId: "pi-consumer-failure",
        subscribe(listener) {
          listener({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "working" } });
          return () => {};
        },
        prompt: async () => { await promptFinished; },
        async steer() {}, abort, dispose,
      }),
    });
    const app = createRunnerApp(host, "token");
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => app.request(url, init));
    const client = new RunnerClient({ baseUrl: "http://runner", token: "token" });
    try {
      await expect((async () => {
        for await (const _event of client.run({
          runId: "consumer-failure",
          sessionKey: { chatId: "chat", backendId: "pi", cwd },
          prompt: "work",
        })) {
          throw new Error("run_lease_lost");
        }
      })()).rejects.toThrow("run_lease_lost");
      expect(abort).toHaveBeenCalledOnce();
      expect(dispose).toHaveBeenCalledOnce();
      expect(await host.steer("consumer-failure", "still active?")).toMatchObject({ ok: false });
    } finally {
      vi.unstubAllGlobals();
      host.shutdown();
    }
  });

  it("does not poison a retry when cancellation arrives after the prior attempt completed", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-late-cancel-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-workspace-late-cancel-"));
    tmpDirs.push(dataDir, cwd);
    const config = defaultConfig();
    config.backends.pi = { type: "pi-sdk" };
    const prompt = vi.fn(async () => {});
    const host = new RunnerHost({
      token: "token", config, dataDir,
      piSessionFactory: async () => ({
        sessionId: "pi-retry",
        subscribe(listener) {
          listener({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ok" } });
          return () => {};
        },
        prompt,
        async steer() {}, async abort() {}, dispose() {},
      }),
    });
    const attempt = {
      runId: "retry",
      sessionKey: { chatId: "chat", backendId: "pi", cwd },
      prompt: "work",
    };
    try {
      expect((await collect(host.executeRun(attempt))).at(-1)).toEqual({ type: "done", exitCode: 0 });
      expect(await host.cancelAndWait(attempt.runId)).toBe(true);
      expect((await collect(host.executeRun(attempt))).at(-1)).toEqual({ type: "done", exitCode: 0 });
      expect(prompt).toHaveBeenCalledTimes(2);
    } finally {
      host.shutdown();
    }
  });

  it("acknowledges cancellation only after the active run releases its session", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-cancel-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-workspace-cancel-"));
    tmpDirs.push(dataDir, cwd);
    const config = defaultConfig();
    config.backends.pi = { type: "pi-sdk" };
    let releaseAbort!: () => void;
    const abortReleased = new Promise<void>((resolve) => {
      releaseAbort = resolve;
    });
    let markPromptStarted!: () => void;
    const promptStarted = new Promise<void>((resolve) => {
      markPromptStarted = resolve;
    });
    let finishPrompt!: () => void;
    const promptFinished = new Promise<void>((resolve) => {
      finishPrompt = resolve;
    });
    let sessionCount = 0;
    const host = new RunnerHost({
      token: "token",
      config,
      dataDir,
      piSessionFactory: async () => {
        sessionCount += 1;
        if (sessionCount > 1) {
          return {
            sessionId: "pi-second",
            subscribe(listener) {
              listener({
                type: "message_update",
                assistantMessageEvent: { type: "text_delta", delta: "ok" },
              });
              return () => {};
            },
            async prompt() {},
            async steer() {},
            async abort() {},
            dispose() {},
          };
        }
        return {
          sessionId: "pi-first",
          subscribe: () => () => {},
          async prompt() {
            markPromptStarted();
            await promptFinished;
          },
          async steer() {},
          async abort() {
            await abortReleased;
            finishPrompt();
          },
          dispose() {},
        };
      },
    });
    const first = collect(host.executeRun({
      runId: "r1",
      sessionKey: { chatId: "chat", backendId: "pi", cwd },
      resumeSessionId: "shared-session",
      prompt: "wait",
    }));
    await promptStarted;

    let cancellationSettled = false;
    const cancellation = (async () => {
      const response = await createRunnerApp(host, "token").request("/runs/r1/cancel", {
        method: "POST",
        headers: { authorization: "Bearer token" },
      });
      cancellationSettled = true;
      return response;
    })();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cancellationSettled).toBe(false);

    releaseAbort();
    const response = await cancellation;
    expect(await response.json()).toEqual({ ok: true });
    await first;

    const second = await collect(host.executeRun({
      runId: "r2",
      sessionKey: { chatId: "chat", backendId: "pi", cwd },
      resumeSessionId: "shared-session",
      prompt: "continue",
    }));
    expect(second).not.toContainEqual(expect.objectContaining({
      type: "error",
      message: expect.stringContaining("已被另一个 Runner 任务占用"),
    }));
    expect(second.at(-1)).toEqual({ type: "done", exitCode: 0 });
    host.shutdown();
  });

  it("does not start a run whose cancellation arrived first", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-early-cancel-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-workspace-early-cancel-"));
    tmpDirs.push(dataDir, cwd);
    const config = defaultConfig();
    config.backends.pi = { type: "pi-sdk" };
    const prompt = vi.fn(async () => {});
    const host = new RunnerHost({
      token: "token",
      config,
      dataDir,
      piSessionFactory: async () => ({
        sessionId: "pi-early",
        subscribe: () => () => {},
        prompt,
        async steer() {},
        async abort() {},
        dispose() {},
      }),
    });
    const app = createRunnerApp(host, "token");

    const response = await app.request("/runs/early/cancel", {
      method: "POST",
      headers: { authorization: "Bearer token" },
    });
    expect(await response.json()).toEqual({ ok: true });
    expect(await collect(host.executeRun({
      runId: "early",
      sessionKey: { chatId: "chat", backendId: "pi", cwd },
      prompt: "must not run",
    }))).toEqual([]);
    expect(prompt).not.toHaveBeenCalled();
    host.shutdown();
  });

  it("stops an ACP run and reports a fatal error when its session lock is lost", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    tmpDirs.push(dataDir);
    const config = defaultConfig();
    config.backends.cursor = {
      ...config.backends.cursor!,
      acpCommand: "fcb-missing-acp-adapter-for-test",
      acpArgs: [],
    };
    const host = new RunnerHost({ token: "token", config, dataDir });
    const executeAcpRun = (
      host as unknown as {
        executeAcpRun(
          runId: string,
          ctx: RunContext,
          sessionLockLost: Promise<Error>,
        ): AsyncGenerator<AgentEvent>;
      }
    ).executeAcpRun.bind(host);
    const ctx: RunContext = {
      runId: "lock-lost",
      cwd: dataDir,
      prompt: "hi",
      resumeSessionId: "session-1",
      backendConfig: config.backends.cursor!,
    };

    const events = await collect(
      executeAcpRun(
        "lock-lost",
        ctx,
        Promise.resolve(new Error("holder exited")),
      ),
    );

    expect(events).toContainEqual({
      type: "error",
      message: expect.stringContaining("session 锁异常丢失"),
      fatal: true,
    });
    expect(events.at(-1)).toEqual({ type: "done", exitCode: 1 });
    host.shutdown();
  });

  it("keeps management credentials and deployment tools out of delegated runs", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "delegated-run-"));
    tmpDirs.push(dataDir);
    const host = new RunnerHost({ token:"private-runner-token", config:defaultConfig(), dataDir });
    const execute = vi.spyOn(host as unknown as {
      executeAcpRun(runId:string, ctx:RunContext, lost?:unknown, delegated?:boolean):AsyncGenerator<AgentEvent>;
    }, "executeAcpRun").mockImplementation(async function* () { yield {type:"done",exitCode:0}; });
    try {
      await collect(host.executeRun({ ...request(dataDir), delegated:true, mode:"bypassPermissions" }));
      const args = execute.mock.calls[0]!;
      expect(args[3]).toBe(true);
      expect(args[1].mcpServers).toEqual([]);
      expect(args[1].mode).toBeUndefined();
      expect(args[1].extraEnv).toMatchObject({ FCB_TOKEN:"", RUNNER_TOKEN:"", FCB_API:"" });
      expect(JSON.stringify(args[1])).not.toContain("private-runner-token");
    } finally { host.shutdown(); }
  });

  it("keeps the last slot for the host and gives a trusted run only its own delivery credential", async()=>{
    const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),"trusted-slot-"));
    tmpDirs.push(dataDir);
    const host=new RunnerHost({token:"owner-secret",config:defaultConfig(),dataDir,maxConcurrentRuns:2});
    const active=Reflect.get(host,"active") as Map<string,unknown>;
    const execute=vi.spyOn(host as unknown as {
      executeAcpRun(id:string,ctx:RunContext,lost?:unknown,delegated?:boolean,trusted?:boolean):AsyncGenerator<AgentEvent>;
    },"executeAcpRun").mockImplementation(async function*(){yield {type:"done",exitCode:0};});
    active.set("waiting",{runId:"waiting"});
    try {
      const member=collect(host.executeRun({...request(dataDir),runId:"member",delegated:true,trustedRunToken:"one-run"}));
      await collect(host.executeRun({...request(dataDir),runId:"owner"}));
      expect(execute.mock.calls.map(call=>call[0])).toEqual(["owner"]);
      active.delete("waiting");
      await member;
      const call=execute.mock.calls[1]!;
      expect(call[4]).toBe(true);
      expect(call[1].extraEnv).toMatchObject({FCB_TOKEN:"one-run",FCB_RUN_ID:"member",RUNNER_TOKEN:""});
      expect(call[1].mcpServers).toEqual([]);
      expect(JSON.stringify(call[1])).not.toContain("owner-secret");
    } finally {active.delete("waiting");host.shutdown();}
  });

  it("refuses to resume a session already running in this Runner", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    tmpDirs.push(dataDir);
    const host = new RunnerHost({ token: "token", config: defaultConfig(), dataDir });
    const active = (host as unknown as {
      active: Map<string, unknown>;
    }).active;
    active.set("existing", {
      runId: "existing",
      sessionId: "shared-session",
      aborted: false,
      cancel: () => {},
    });
    const run = request(dataDir);
    run.runId = "second";
    run.resumeSessionId = "shared-session";

    const events = await collect(host.executeRun(run));

    expect(events).toContainEqual({
      type: "error",
      message: expect.stringContaining("正在运行"),
      fatal: true,
    });
    expect(events.at(-1)).toEqual({ type: "done", exitCode: 1 });
    host.shutdown();
  });

  it.each(["codex", "codex-profile"])("refuses to resume %s owned by desktop or TUI", async (backendId) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    tmpDirs.push(dataDir);
    const config = defaultConfig();
    config.backends[backendId] = { type: "codex" };
    const restore = vi.fn();
    const host = new RunnerHost({
      token: "token",
      config,
      dataDir,
      inspectSessionOwners: async () => [37540],
      codexSessionRestorer: restore,
    });
    const run = request(dataDir);
    run.runId = "second";
    run.sessionKey.backendId = backendId;
    run.resumeSessionId = "shared-session";

    const events = await collect(host.executeRun(run));

    expect(events).toContainEqual({
      type: "error",
      message: expect.stringContaining("桌面端/TUI"),
      fatal: true,
    });
    expect(events.at(-1)).toEqual({ type: "done", exitCode: 1 });
    expect(restore).not.toHaveBeenCalled();
    host.shutdown();
  });

  it.each(["codex", "codex-profile"])("restores %s before continuing the original ID", async (backendId) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    tmpDirs.push(dataDir);
    const config = defaultConfig();
    config.backends[backendId] = { type: "codex" };
    const order: string[] = [];
    const restore = vi.fn(async () => { order.push("restore"); });
    const host = new RunnerHost({ token: "token", config, dataDir,
      inspectSessionOwners: async () => [], codexSessionRestorer: restore });
    const contexts: RunContext[] = [];
    vi.spyOn(host as unknown as {
      executeAcpRun: (runId: string, ctx: RunContext) => AsyncGenerator<AgentEvent>;
    }, "executeAcpRun").mockImplementation(async function* (_runId, ctx) {
      order.push("resume"); contexts.push(ctx);
      yield { type: "done", exitCode: 0 };
    });
    const run = request(dataDir);
    run.sessionKey.backendId = backendId;
    run.resumeSessionId = "original-session";
    expect((await collect(host.executeRun(run))).at(-1)).toEqual({ type: "done", exitCode: 0 });
    expect(order).toEqual(["restore", "resume"]);
    expect(restore).toHaveBeenCalledWith("original-session", fs.realpathSync(dataDir));
    expect(contexts[0]?.resumeSessionId).toBe("original-session");
    host.shutdown();
  });

  it.each([
    ["codex", undefined],
    ["codex-profile", undefined],
    ["cursor", "original-session"],
  ])("does not restore for %s with resume ID %s", async (backendId, resumeSessionId) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    tmpDirs.push(dataDir);
    const config = defaultConfig();
    config.backends[backendId!] = { type: backendId === "cursor" ? "cursor-cli" : "codex" };
    const restore = vi.fn();
    const host = new RunnerHost({ token: "token", config, dataDir,
      inspectSessionOwners: async () => [], codexSessionRestorer: restore });
    vi.spyOn(host as unknown as {
      executeAcpRun: (runId: string, ctx: RunContext) => AsyncGenerator<AgentEvent>;
    }, "executeAcpRun").mockImplementation(async function* () { yield { type: "done", exitCode: 0 }; });
    const run = request(dataDir);
    run.sessionKey.backendId = backendId!;
    run.resumeSessionId = resumeSessionId;
    await collect(host.executeRun(run));
    expect(restore).not.toHaveBeenCalled();
    host.shutdown();
  });

  it("reports restore failure without dispatching a prompt and releases the session lease", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    tmpDirs.push(dataDir);
    const restore = vi.fn().mockRejectedValue(new Error("unarchive failed"));
    const host = new RunnerHost({ token: "token", config: defaultConfig(), dataDir,
      inspectSessionOwners: async () => [], codexSessionRestorer: restore });
    const dispatch = vi.spyOn(host as unknown as {
      executeAcpRun: (runId: string, ctx: RunContext) => AsyncGenerator<AgentEvent>;
    }, "executeAcpRun");
    const run = request(dataDir);
    run.sessionKey.backendId = "codex";
    run.resumeSessionId = "original-session";
    for (const runId of ["first", "retry"]) {
      const events = await collect(host.executeRun({ ...run, runId }));
      expect(events).toContainEqual({ type: "error", fatal: true,
        message: expect.stringContaining("unarchive failed") });
      expect(events.at(-1)).toEqual({ type: "done", exitCode: 1 });
    }
    expect(restore).toHaveBeenCalledTimes(2);
    expect(dispatch).not.toHaveBeenCalled();
    host.shutdown();
  });

  it("returns an explicit error for an unknown backend", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    tmpDirs.push(dataDir);
    const host = new RunnerHost({ token: "token", config: defaultConfig(), dataDir });

    await expect(host.closeSession("missing", dataDir, "s1")).resolves.toEqual({
      ok: false,
      error: "Unknown backend: missing",
    });
    host.shutdown();
  });

  it("validates cwd before trying to delete a session", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    tmpDirs.push(dataDir);
    const host = new RunnerHost({ token: "token", config: defaultConfig(), dataDir });

    const result = await host.deleteSession("cursor", "relative", "s1");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("绝对路径");
    host.shutdown();
  });

  it("refuses to close or delete a session while that session is running", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    tmpDirs.push(dataDir);
    const config = defaultConfig();
    config.backends.cursor = {
      ...config.backends.cursor!,
      acpCommand: "fcb-missing-acp-adapter-for-test",
      acpArgs: [],
    };
    const host = new RunnerHost({ token: "token", config, dataDir });
    const active = (host as unknown as {
      active: Map<string, unknown>;
    }).active;
    active.set("r1", {
      runId: "r1",
      sessionId: "s1",
      aborted: false,
      cancel: () => {},
    });
    expect(host.cancel("r1")).toBe(true);

    await expect(host.deleteSession("cursor", dataDir, "s1")).resolves.toEqual({
      ok: false,
      error: "ACP session s1 正在运行，请先 /stop 后重试",
    });
    host.shutdown();
  });

  it("does not claim to close a historical session without an owned ACP connection", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    tmpDirs.push(dataDir);
    const host = new RunnerHost({ token: "token", config: defaultConfig(), dataDir });

    await expect(host.closeSession("cursor", dataDir, "s1")).resolves.toEqual({
      ok: false,
      error: "Runner 当前未持有该 ACP session；历史 session 请使用 /session delete",
    });
    host.shutdown();
  });
});

describe("RunnerHost Pi SDK backend", () => {

  it("forks a Pi provider session into a target directory", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-pi-fork-"));
    const sourceCwd = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-workspace-pi-source-"));
    const targetCwd = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-workspace-pi-target-"));
    tmpDirs.push(dataDir, sourceCwd, targetCwd);
    const config = defaultConfig();
    config.backends.pi = { type: "pi-sdk" };
    const host = new RunnerHost({
      token: "token",
      config,
      dataDir,
      piSessionForker: async (_cwd, _sessionId, target) => ({
        ok: true,
        sessionId: "pi-forked",
        cwd: target,
      }),
    });

    await expect(host.forkSession("pi", sourceCwd, "pi-source", targetCwd)).resolves.toMatchObject({
      ok: true,
      cwd: fs.realpathSync(targetCwd),
    });
    host.shutdown();
  });

  it("lists Pi sessions without spawning an ACP process", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-pi-list-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-workspace-pi-list-"));
    tmpDirs.push(dataDir, cwd);
    const config = defaultConfig();
    config.backends.pi = { type: "pi-sdk" };
    const host = new RunnerHost({ token: "token", config, dataDir });

    await expect(host.listSessions("pi", cwd)).resolves.toEqual({ sessions: [] });
    host.shutdown();
  });

  it("runs a configured pi-sdk profile through the native session adapter", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-pi-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-workspace-pi-"));
    tmpDirs.push(dataDir, cwd);
    const config = defaultConfig();
    config.backends.pi = { type: "pi-sdk" };
    const session: PiSession = {
      sessionId: "pi-native-session",
      subscribe(listener) {
        listener({
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: "native-pi" },
        });
        return () => {};
      },
      async prompt() {},
      async steer() {},
      async abort() {},
      dispose() {},
    };
    const host = new RunnerHost({
      token: "token",
      config,
      dataDir,
      piSessionFactory: async () => session,
    });

    const events = await collect(
      host.executeRun({
        runId: "pi-run",
        sessionKey: { chatId: "chat", backendId: "pi", cwd },
        prompt: "hello pi",
      }),
    );

    expect(events).toContainEqual({
      type: "session",
      sessionId: "pi-native-session",
    });
    expect(events).toContainEqual({
      type: "text_delta",
      text: "native-pi",
    });
    expect(events.at(-1)).toEqual({ type: "done", exitCode: 0 });
    host.shutdown();
  });
});

it("keeps the candidate path when macOS denies directory access", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fcb-runner-"));
    tmpDirs.push(dataDir);
    const host = new RunnerHost({ token: "token", config: defaultConfig(), dataDir });
    const denied = Object.assign(new Error("operation not permitted"), {
      code: "EPERM",
    });
    vi.spyOn(fs.promises, "opendir").mockRejectedValueOnce(denied);

    await expect(host.authorizeDirectory("/Users/tester/Desktop")).resolves.toEqual({
      ok: false,
      path: "/Users/tester/Desktop",
      error: expect.stringContaining("尚未获得目录访问权限"),
    });
    host.shutdown();
  });

it("runs only the fixed Git HEAD probe in an authorized repository root", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "runner-watch-"));
  tmpDirs.push(dataDir);
  const host = new RunnerHost({ token: "token", config: defaultConfig(), dataDir });
  const app = createRunnerApp(host, "token");
  const client = new RunnerClient({ baseUrl: "http://runner", token: "token" });
  const cwd = path.join(dataDir, "repository with spaces");
  const head = "a".repeat(40);
  for (const folder of ["refs", "objects"]) fs.mkdirSync(path.join(cwd, ".git", folder), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".git", "HEAD"), head + "\n");
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => app.request(url, init));
  try {
    expect((await app.request("/tasks/git-head", { method: "POST" })).status).toBe(401);
    expect((await app.request("/tasks/git-head", { method: "POST", headers: { authorization: "Bearer token" },
      body: JSON.stringify({ cwd, args: ["log"] }) })).status).toBe(400);
    await expect(client.readTaskGitHead(".")).rejects.toMatchObject({ status: 400 });
    await expect(client.readTaskGitHead(dataDir)).rejects.toMatchObject({ status: 422 });
    await expect(client.readTaskGitHead(cwd)).resolves.toEqual({ head });
    vi.spyOn(host, "authorizeDirectory").mockResolvedValueOnce({ ok: false });
    await expect(client.readTaskGitHead(cwd)).rejects.toMatchObject({ status: 403 });
  } finally {
    vi.unstubAllGlobals();
    host.shutdown();
  }
});

it("checks only named executables and selected Skill declarations without running or exposing paths", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "runner-dependencies-"));
  tmpDirs.push(dataDir);
  const binary = path.join(dataDir, "fixture-cli");
  const marker = path.join(dataDir, "executed");
  fs.writeFileSync(binary, `#!/bin/sh\necho unsafe > "${marker}"\n`, { mode: 0o700 });
  const entry = path.join(dataDir, "SKILL.md");
  fs.writeFileSync(entry, "---\nname: fixture\ndependencies: {cli: [fixture-cli], mcp: [catalog]}\nmetadata: {openclaw: {requires: {bins: [fixture-other]}}}\n---\n");
  const scan = vi.fn(() => ({ skills: [{ id: "fixture", global_state: "enabled", source_path: dataDir,
    targets: [{ agent_id: "codex", state: "linked" }] }] }));
  const host = new RunnerHost({ token: "token", config: defaultConfig(), dataDir,
    deploymentMcpServerPath: binary, skillControlPlane: { scan } as never });
  const app = createRunnerApp(host, "token");
  const client = new RunnerClient({ baseUrl: "http://runner", token: "token" });
  const input = { agentId: "codex", skills: ["fixture"], cli: ["fixture-missing"] };
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => app.request(url, init));
  vi.stubEnv("PATH", dataDir);
  try {
    expect((await app.request("/tasks/dependencies", { method: "POST" })).status).toBe(401);
    for (const invalid of [binary, "fixture-cli -v", "../fixture", "env;x"]) {
      await expect(client.checkTaskDependencies({ ...input, cli: [invalid] })).rejects.toMatchObject({ status: 400 });
    }
    expect(scan).not.toHaveBeenCalled();
    await expect(client.checkTaskDependencies(input)).resolves.toEqual({
      cli: [{ name: "fixture-missing", available: false }, { name: "fixture-cli", available: true }, { name: "fixture-other", available: false }],
      mcp: ["catalog"], internalMcp: true,
    });
    expect(scan).toHaveBeenCalledWith(false);
    fs.chmodSync(binary, 0o600);
    await expect(client.checkTaskDependencies({ agentId: "pi", skills: [], cli: ["fixture-cli"] })).resolves.toEqual({
      cli: [{ name: "fixture-cli", available: false }], mcp: [], internalMcp: false,
    });
    await expect(client.checkTaskDependencies({ ...input, skills: ["missing"] })).rejects.toMatchObject({ status: 422 });
    fs.writeFileSync(entry, "\uFEFF---\r\nrequires:\r\n  bins: [fixture-other]\r\n---\r\n");
    await expect(client.checkTaskDependencies({ ...input, cli: [] })).resolves.toMatchObject({
      cli: [{ name: "fixture-other", available: false }],
    });
    for (const metadata of ["[fixture]", "{packages: [fixture], cli: [fixture-cli]}"]) {
      fs.writeFileSync(entry, `---\ndependencies: ${metadata}\n---\n`);
      await expect(client.checkTaskDependencies(input)).resolves.toMatchObject({internalMcp:true});
    }
    fs.writeFileSync(entry, "---\ndependencies: {cli: ['fixture-cli --help']}\n---\n");
    await expect(client.checkTaskDependencies(input)).rejects.toMatchObject({ status: 422 });
    expect(fs.existsSync(marker)).toBe(false);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it("uses the restricted ACP policy and scoped internal MCP for background observations", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "followup-run-"));
  tmpDirs.push(dataDir);
  const host = new RunnerHost({token:"fixture",config:defaultConfig(),dataDir});
  const execute = vi.spyOn(host as unknown as {
    executeAcpRun(runId:string, ctx:RunContext, lost?:unknown, restricted?:boolean):AsyncGenerator<AgentEvent>;
  }, "executeAcpRun").mockImplementation(async function* () { yield {type:"done",exitCode:0}; });
  try {
    await collect(host.executeRun({...request(dataDir),backgroundReadOnly:true,mode:"bypassPermissions",acpConfig:{mode:"auto_allow"}}));
    const [,ctx,,restricted] = execute.mock.calls[0]!;
    expect(restricted).toBe(true);
    expect(ctx.mode).toBeUndefined();
    expect(ctx.acpConfig).toBeUndefined();
    expect(ctx.mcpServers).toMatchObject([{name:"codebridge-internal",env:{FCB_FOLLOWUP:"1"}}]);
  } finally { host.shutdown(); }
});

it("rejects background observations before entering an unrestricted Pi session", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "followup-pi-"));
  tmpDirs.push(dataDir);
  const host = new RunnerHost({token:"fixture",config:defaultConfig(),dataDir});
  try {
    const run = request(dataDir);
    run.sessionKey.backendId = "pi";
    expect(await collect(host.executeRun({...run,backgroundReadOnly:true}))).toContainEqual({
      type:"error",message:expect.stringContaining("Pi SDK"),fatal:true,
    });
  } finally { host.shutdown(); }
});

it("reserves configured capacity for interactive work without cancelling a scheduled wait", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "scheduled-capacity-"));
  tmpDirs.push(dataDir);
  const config = defaultConfig();
  config.automation = {reserveInteractive:1};
  const host = new RunnerHost({token:"fixture", config, dataDir,maxConcurrentRuns:2});
  const active = (host as unknown as {active: Map<string,unknown>}).active;
  active.set("other",{runId:"other"});
  const execute = vi.spyOn(host as unknown as {
    executeAcpRun(runId:string):AsyncGenerator<AgentEvent>;
  }, "executeAcpRun").mockImplementation(async function* () { yield {type:"done",exitCode:0}; });
  try {
    const scheduled=collect(host.executeRun({...request(dataDir),scheduledTask:true,runId:"background"}));
    await collect(host.executeRun({...request(dataDir),runId:"interactive"}));
    expect(execute.mock.calls.map(([run])=>run)).toEqual(["interactive"]);
    active.delete("other");
    await scheduled;
    expect(execute.mock.calls.map(([run])=>run)).toEqual(["interactive","background"]);
  } finally { active.delete("other"); host.shutdown(); }
});
