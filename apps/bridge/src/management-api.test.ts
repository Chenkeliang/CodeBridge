import { ChannelConnections } from "./channel-connections.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stringify, parse } from "yaml";
import { ConfigStore, VERSION, defaultConfig } from "@codebridge/core";
import type { RehearsalSource } from "./group-rehearsal-api.js";
import type { RehearsalMessage } from "@codebridge/channel-feishu";
import { createManagementApp } from "./management-api.js";
import { LocalTaskManager } from "./managed-local-tasks.js";
import { ManagedRunbooks } from "./managed-runbooks.js";
import { FeishuAlertMonitor } from "./feishu-alert-monitor.js";

const keys = vi.hoisted(() => new Map<string, string>());
vi.mock("@codebridge/core", async (original) => {
  const real = await original<typeof import("@codebridge/core")>();
  return { ...real, storeKeychainSecret: (service: string, value: string) => keys.set(service, value),
    resolveSecretRef: (ref: string, options?: Parameters<typeof real.resolveSecretRef>[1]) => ref.startsWith("keychain:") ? keys.get(ref.slice(9))! : real.resolveSecretRef(ref, options) };
});
const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); keys.clear(); roots.splice(0).forEach((p) => fs.rmSync(p, { recursive: true, force: true })); });
function fixture(connectionFactory?: (store: ConfigStore) => ChannelConnections, rehearsal?:RehearsalSource) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codebridge-management-test-")); roots.push(root);
  const dataDir = path.join(root, "data"); fs.mkdirSync(dataDir);
  const skill = path.join(root, "skills", "fixture-rules"); fs.mkdirSync(path.join(skill, "references"), { recursive: true });
  const runbook = path.join(skill, "SKILL.md");
  fs.writeFileSync(runbook, "---\nname: fixture-rules\ndescription: Synthetic test instructions\n---\nRead [matrix](references/matrix.md).\n");
  fs.writeFileSync(path.join(skill, "references/matrix.md"), "# Synthetic matrix\n");
  const config = defaultConfig(); config.feishu = { ...config.feishu, appId: "cli_fixture", appSecret: "env:UNIT_FEISHU_SECRET", policy: { ...config.feishu.policy!, groupAllowlist: ["oc_fixture"] },
    alertMonitor: { enabled: true, pollIntervalMs: 30_000, lookbackMs: 600_000, dedupWindowMs: 1_800_000, maxConcurrent: 2, incidentRetentionMs: 604_800_000,
      groups: [{ chatId: "oc_fixture", senderAppIds: ["cli_fixture_alarm"], approverOpenIds: ["ou_fixture_old"], runbookPath: runbook }] } };
  config.runner.token = "env:UNIT_RUNNER_SECRET";
  config.telegram = { botToken: "env:UNIT_TELEGRAM_SECRET", allowedUsers: ["101"], allowedChats: ["-202"], pollingTimeoutSec: 25 };
  fs.writeFileSync(path.join(dataDir, "config.yaml"), stringify(config), { mode: 0o600 });
  const token = "fixture-management-runner";
  const store = new ConfigStore({ dataDir, secrets: { platform: "darwin", run: (_file, args, input) => {
    if (args[0] === "-i") { const match = input!.match(/-s ([A-Za-z0-9._-]+) -a codebridge -w "([^"]+)"/)!; keys.set(match[1]!, match[2]!); return ""; }
    if (args[0] === "find-generic-password") return keys.get(args[args.indexOf("-s") + 1]!) ?? "";
    return "";
  }, env: { UNIT_FEISHU_SECRET: "fixture-feishu-secret", UNIT_RUNNER_SECRET: token, UNIT_TELEGRAM_SECRET: "fixture-telegram-secret" } } });
  const members = vi.fn().mockResolvedValue([{ id: "ou_fixture_new", name: "Fixture member" }]);
  const chats = vi.fn().mockResolvedValue([{ id: "oc_fixture", name: "Fixture group" }, { id: "oc_other", name: "Other group" }]);
  const sources = vi.fn().mockResolvedValue({ sources: [{ id: "cli_fixture_alarm", preview: "Synthetic alarm" }] });
  const app = createManagementApp({ dataDir, store, token, members, chats, sources, rehearsal, connections: connectionFactory?.(store), local: new LocalTaskManager({ dataDir, home: root, platform: "darwin", run: vi.fn(() => "") }), runbooks: new ManagedRunbooks(dataDir) });
  const request = (url: string, method = "GET", body?: unknown, revision?: string, origin?: string) => app.request(`/v1/management${url}`, { method,
    headers: { authorization: `Bearer ${token}`, ...(revision ? { "if-match": revision } : {}), ...(origin ? { origin } : {}), "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const snapshot = async () => (await request("")).json() as Promise<any>;
  return { root, dataDir, store, app, members, chats, sources, request, snapshot, runbook, token };
}

describe("system settings in the local management app", () => {
  it("identifies the running Bridge without copying raw deployment variables into the response", async () => {
    const f = fixture();
    const commit = "abc1234" + "f".repeat(33);
    vi.stubEnv("CODEBRIDGE_RELEASE_COMMIT", commit);
    vi.stubEnv("CODEBRIDGE_RELEASE_ID", "fixture-private-release");
    const text = await (await f.request("/system")).text();
    const data = JSON.parse(text);
    expect(data.maintenance).toMatchObject({ bridgeVersion: VERSION, bridgeCommit: "abc1234" });
    expect(text).not.toContain(commit);
    expect(text).not.toContain("fixture-private-release");
    expect(data.settings).not.toHaveProperty("bridgeCommit");
    for (const value of [undefined, "bootstrap", "abc1234", commit + "-private"]) {
      vi.stubEnv("CODEBRIDGE_RELEASE_COMMIT", value);
      const raw = await (await f.request("/system")).text();
      expect(JSON.parse(raw).maintenance).not.toHaveProperty("bridgeCommit");
      expect(raw).not.toContain(commit);
    }
  });

  const reactions = { investigating: "OnIt", waiting: "OneSecond", resolved: "DONE", no_action: "CrossMark", blocked: "Sigh" };

  it("projects only the allowed fields, never raw connection details or executable arguments", async () => {
    const f = fixture();
    f.store.update(config => {
      config.feishu.domain = "https://example.invalid/private";
      config.backends.codex!.acpCommand = "/private/fixture-adapter";
      config.backends.codex!.acpArgs = ["fixture-arg-secret"];
      config.backends.codex!.acpConfig = { example: "fixture-meta-secret" };
      config.runner.url = "https://example.invalid/fixture-url-secret";
      config.orchestration = { mcpServers: { sample: { transport: "stdio", enabled: true, command: "hidden-cmd" } } };
      return config;
    });
    const response = await f.request("/system");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const raw = await response.text();
    expect(raw).not.toMatch(/fixture-(feishu|telegram|arg|url|meta)-secret|fixture-management-runner|fixture-adapter|example\.invalid|hidden-cmd|runbookPath|UNIT_RUNNER_SECRET|ou_fixture_old/);
    const data = JSON.parse(raw);
    expect(data.settings.runnerHost).toMatchObject({ maxConcurrentRuns: 4, acpPostStopProbeMs: 8000 });
    expect(data.settings.runnerHost).not.toHaveProperty("listen");
    expect(data.settings.session).toMatchObject({ maxQueuedTurns: 100, autoRotate: { enabled: true, idleHours: 12 } });
    expect(data.maintenance).toMatchObject({ runnerTokenSource: "env", mcpServerCount: 1, runnerLocal: false, bridgePort: 19790 });
    expect(data.restartRequired).toEqual([]);
    expect(data.revision).toBe((await f.snapshot()).revision);
  });

  it("previews without saving or notifying, applies only selected settings and preserves secrets and unrelated fields", async () => {
    const f = fixture(), spy = vi.fn();
    f.store.update(config => {
      config.workspaces = { root: f.root, named: { demo: f.dataDir } };
      config.orchestration = { session: { maxQueuedTurns: 50, autoRotate: { maxContextRatio: 0.7 } } };
      return config;
    });
    const original = fs.readFileSync(f.store.path, "utf8");
    const before = await f.snapshot();
    f.store.onChange(spy);
    const patch = {
      session: { maxQueuedTurns: 88, autoRotate: { idleHours: 0 } },
      runnerHost: { maxConcurrentRuns: 6, acpDrainBackgroundWork: false, acpPromptTimeoutMs: 1234 },
      feishu: { respondToMentionAll: true }, telegram: { pollingTimeoutSec: 45 },
      alertMonitor: { statusReactions: reactions, maxConcurrent: 3, pollIntervalMs: 5000 },
      backends: { codex: { strictModel: true, effort: "high", model: "example/model-x" } },
      workspaces: { default: f.dataDir },
    };
    const preview = await f.request("/system/validate", "POST", patch, before.revision);
    expect(preview.status).toBe(200);
    const projected = await preview.json() as any;
    expect(projected.settings).toMatchObject(patch);
    expect(projected.restartRequired).toEqual(["bridge", "runner"]);
    expect(projected.revision).toBe(before.revision);
    expect(fs.readFileSync(f.store.path, "utf8")).toBe(original);
    expect(spy).not.toHaveBeenCalled();
    const saved = await f.request("/system", "PATCH", patch, before.revision);
    expect(saved.status).toBe(200);
    const written = await saved.json() as any;
    expect(written.revision).not.toBe(before.revision);
    expect(written.settings).toEqual(projected.settings);
    expect(spy).toHaveBeenCalledOnce();
    expect(await (await f.request("/system")).json()).toEqual(written);
    const disk = parse(fs.readFileSync(f.store.path, "utf8"));
    expect(disk.feishu).toMatchObject({ appSecret: "env:UNIT_FEISHU_SECRET", policy: { requireMention: true, respondToMentionAll: true, groupAllowlist: ["oc_fixture"] } });
    expect(disk.telegram.botToken).toBe("env:UNIT_TELEGRAM_SECRET");
    expect(disk.runner.token).toBe("env:UNIT_RUNNER_SECRET");
    expect(disk.orchestration.session.autoRotate).toMatchObject({ idleHours: 0, maxContextRatio: 0.7 });
    expect(disk.feishu.alertMonitor.groups[0].runbookPath).toBe(f.runbook);
    expect(disk.workspaces.named.demo).toBe(f.dataDir);
    expect(disk.backends.codex.type).toBe("codex");
    const clear = await f.request("/system", "PATCH", { alertMonitor: { statusReactions: null }, backends: { codex: { model: "" } }, workspaces: { default: "" } }, written.revision);
    expect(clear.status).toBe(200);
    expect(f.store.get().feishu.alertMonitor?.statusReactions).toBeUndefined();
    expect(f.store.get().backends.codex!.model).toBeUndefined();
    expect(f.store.get().workspaces?.default).toBeUndefined();
  });

  it("rejects arbitrary properties, credential injection, unknown profiles and invalid bounds without partial updates", async () => {
    const f = fixture(), before = await f.snapshot();
    const original = fs.readFileSync(f.store.path, "utf8");
    for (const bad of [
      { runner: { token: "fixture-attack-secret" } }, { access: { superAdmin: "ou_other" } },
      { runnerHost: { listen: "0.0.0.0:9000" } }, { runnerHost: { acpPermissionPolicy: "auto_allow" } },
      { runnerHost: { maxConcurrentRuns: 0 } }, { runnerHost: { acpNoOutputTimeoutMs: 2147483648 } },
      { backends: { codex: { acpCommand: "ignored" } } }, { backends: { other: { model: "x" } } },
      { backends: { codex: { model: "https://example.invalid/fixture-attack-secret" } } },
      { backends: JSON.parse('{"__proto__":{"effort":"max"}}') }, { workspaces: { default: "/not-configured" } },
      { feishu: { appSecret: "fixture-attack-secret" } }, { telegram: { pollingTimeoutSec: 51 } },
      { session: { autoRotate: { idleHours: -1 } } }, { session: { maxQueuedTurns: 1001 } },
      { session: { autoRotate: { maxContextRatio: 0.8 } } }, { alertMonitor: { maxConcurrent: 11 } },
      { alertMonitor: { groups: [] } }, { alertMonitor: { statusReactions: { ...reactions, failed: "bad" } } },
      { alertMonitor: { statusReactions: { ...reactions, waiting: "OnIt" } } },
      { alertMonitor: { statusReactions: { ...reactions, waiting: "invalid-key" } } },
    ]) {
      const res = await f.request("/system", "PATCH", { session: { maxQueuedTurns: 2 }, ...bad }, before.revision);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(await res.text()).not.toContain("fixture-attack-secret");
    }
    expect(fs.readFileSync(f.store.path, "utf8")).toBe(original);
  });

  it("rechecks the revision after reading a body, including concurrent saves and out-of-band changes", async () => {
    const f = fixture(), { revision } = await f.snapshot();
    const responses = await Promise.all([11,12].map(maxQueuedTurns => f.request("/system", "PATCH", { session: { maxQueuedTurns } }, revision)));
    expect(responses.map(r => r.status).sort()).toEqual([200,409]);
    const { revision: next } = await f.snapshot();
    const disk = parse(fs.readFileSync(f.store.path, "utf8"));
    disk.orchestration.session.maxQueuedTurns = 33;
    fs.writeFileSync(f.store.path, stringify(disk));
    expect((await f.request("/system/validate", "POST", { session: { maxQueuedTurns: 40 } }, next)).status).toBe(409);
    expect((await f.request("/system","PATCH",{feishu:{respondToMentionAll:true}})).status).toBe(409);
    expect(f.store.get().orchestration?.session?.maxQueuedTurns).toBe(33);
  });

  it("validates Pi preferences by profile type and keeps legacy fields readable", async () => {
    const f = fixture();
    f.store.update(config => {
      config.backends.custom = { type: "pi-sdk", model: "legacy", strictModel: true };
      return config;
    });
    const before = await (await f.request("/system")).json() as any;
    expect(before.settings.backends.custom).toMatchObject({ model: "legacy", strictModel: true });
    for (const invalid of [{ model: "single" }, { model: "provider/" }, { model: "provider:" },
      { model: "provider:/model" }, { strictModel: false }, { strictModel: true }, { effort: "unknown" }]) {
      const change = { backends: { custom: invalid } };
      expect((await f.request("/system/validate", "POST", change, before.revision)).status).toBe(400);
      expect((await f.request("/system", "PATCH", change, before.revision)).status).toBe(400);
    }
    expect((await f.snapshot()).revision).toBe(before.revision);
    for (const model of ["provider/model", "provider:model", "provider/org/model:tag", ""]) {
      const change = { backends: { custom: { model, effort: model ? "high" : "" } } };
      const res = await f.request("/system", "PATCH", change, (await f.snapshot()).revision);
      expect(res.status).toBe(200);
      expect(f.store.get().backends.custom).toEqual(model
        ? { type: "pi-sdk", model, effort: "high", strictModel: true }
        : { type: "pi-sdk", strictModel: true });
    }
  });

  it("requires authenticated local requests and does not return parser details", async () => {
    const f = fixture(), { revision } = await f.snapshot();
    const headers = { authorization: "Bearer fixture-management-runner", "if-match": revision };
    const route = "/v1/management/system";
    expect((await f.app.request(route)).status).toBe(401);
    expect((await f.app.request("https://remote.example" + route, { headers })).status).toBe(403);
    expect((await f.app.request(route, { headers: { ...headers, "x-codebridge-run-id": "run_example" } })).status).toBe(403);
    expect((await f.request("/system","PATCH",{},revision,"https://remote.example")).status).toBe(403);
    fs.writeFileSync(f.store.path, "feishu: [fixture-do-not-echo");
    const response = await f.request("/system");
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("fixture-do-not-echo");
  });

  it("keeps disabled channels absent, respects the host listen override and accepts live-only patches", async () => {
    vi.stubEnv("RUNNER_LISTEN", "127.0.0.1:18788");
    const f = fixture();
    f.store.update(config => { delete config.telegram; delete config.feishu.alertMonitor; return config; });
    const snap = await (await f.request("/system")).json() as any;
    expect(snap.settings).toMatchObject({ telegram: null, alertMonitor: null });
    expect(snap.maintenance.environmentManaged).toContain("RUNNER_LISTEN");
    for (const diff of [{ runnerHost: { maxConcurrentRuns: 2 } }, { telegram: { pollingTimeoutSec: 40 } }, { alertMonitor: { enabled: true } }])
      expect((await f.request("/system", "PATCH", diff, snap.revision)).status).toBe(400);
    const next = await f.request("/system", "PATCH", { session: { autoRotate: { enabled: false } }, feishu: { respondToMentionAll: true } }, snap.revision);
    expect(next.status).toBe(200);
    expect(await next.json()).toMatchObject({ restartRequired: [] });
  });
});

describe("local channel/task management", () => {
  it("scopes delegated operations to an administrator and never changes the host owner from the web form", async () => {
    const f = fixture(), before = await f.snapshot();
    const grant = { chatId: "oc_fixture", project: "example", environment: "prod", action: "deploy",
      userId: "ou_example_admin", candidateId: "example_candidate", serverRevision: "v1", endpoint: "https://example.invalid/mcp" };
    const body = { ...before.channels[0], administrators: ["ou_example_admin", "ou_example_other"], feishuGrants: [grant] };
    expect((await f.request("/channels/feishu", "PATCH", { ...body, superAdmin: "ou_example_admin" }, before.revision)).status).toBe(400);
    expect((await f.request("/channels/feishu", "PATCH", { ...body, administrators: [] }, before.revision)).status).toBe(400);
    expect((await f.request("/channels/feishu", "PATCH", body, before.revision)).status).toBe(200);
    expect((await f.snapshot()).channels[0].feishuGrants).toEqual([grant]);
    expect(f.store.get().access?.superAdmin).toBeUndefined();
  });
  it("requires bearer authentication and never returns resolved credentials", async () => {
    const f = fixture(); expect((await f.app.request("/v1/management")).status).toBe(401);
    const response = await f.request(""); expect(response.status).toBe(200);
    const text = await response.text();
    for (const secret of ["fixture-feishu-secret", "fixture-telegram-secret", "fixture-management-runner"]) expect(text).not.toContain(secret);
    expect(JSON.parse(text).channels[0].allowedChats).toEqual(["oc_fixture"]);
  });
  it("edits channel-scoped roles, preserves unrelated fields/references, and rejects stale writes", async () => {
    const f = fixture(), before = await f.snapshot();
    const body = { ...before.channels[0], administrators: ["ou_fixture_new"], allowedChats: ["oc_fixture"] };
    const saved = await f.request("/channels/feishu", "PATCH", body, before.revision); expect(saved.status).toBe(200);
    expect(f.store.get().access?.admins).toEqual(["ou_fixture_new"]);
    expect(f.store.get().telegram?.allowedUsers).toEqual(["101"]);
    expect(f.store.get().feishu.alertMonitor?.groups[0]?.runbookPath).toBe(f.runbook);
    expect(fs.readFileSync(f.store.path, "utf8")).toContain("env:UNIT_FEISHU_SECRET");
    expect((await f.request("/channels/feishu", "PATCH", body, before.revision)).status).toBe(409);
  });
  it("rejects cross-origin writes, unknown channels and identities from the wrong channel", async () => {
    const f = fixture(), before = await f.snapshot();
    expect((await f.request("/channels/feishu", "PATCH", before.channels[0], before.revision, "https://untrusted.example")).status).toBe(403);
    expect((await f.request("/channels/telegram", "PATCH", { ...before.channels[1], administrators: ["ou_fixture"] }, before.revision)).status).toBe(400);
    expect((await f.request("/channels/unknown", "PATCH", {}, before.revision)).status).toBe(404);
    expect(f.store.get().telegram?.allowedUsers).toEqual(["101"]);
  });
  it("rejects a concurrent save with the same configuration revision", async () => {
    const f = fixture(), before = await f.snapshot();
    const responses = await Promise.all(["ou_first", "ou_second"].map((id) => f.request("/channels/feishu", "PATCH", { ...before.channels[0], administrators: [id] }, before.revision)));
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
  });
  it("reloads external edits before returning a revision or saving", async () => {
    const f = fixture(); const disk = parse(fs.readFileSync(f.store.path, "utf8"));
    disk.backends.codex.model = "fixture-model"; fs.writeFileSync(f.store.path, stringify(disk));
    const fresh = await f.snapshot();
    expect((await f.request("/channels/feishu", "PATCH", fresh.channels[0], fresh.revision)).status).toBe(200);
    expect(f.store.get().backends.codex?.model).toBe("fixture-model");
  });
  it("only reads members of configured groups and does not infer cross-app roles", async () => {
    const f = fixture(); expect((await f.request("/feishu/members/oc_unknown")).status).toBe(403);
    expect(f.members).not.toHaveBeenCalled();
    expect((await f.request("/feishu/members/oc_fixture")).status).toBe(200);
    expect(f.members).toHaveBeenCalledWith("oc_fixture");
  });
  it("preserves incident state, the external Skill and current approver revocation", async () => {
    const f = fixture(), before = await f.snapshot();
    const statePath = path.join(f.dataDir, "feishu-alert-monitor.json");
    const alert = { messageId: "om_fixture", chatId: "oc_fixture", createdAt: 1, senderId: "cli_fixture_alarm", senderType: "app", content: "Synthetic incident" };
    fs.writeFileSync(statePath, JSON.stringify({ oc_fixture: { cursor: 100, activatedAt: 1, seen: {}, incidents: { om_fixture: {
      alert, ownerOpenId: "ou_fixture_old", approverOpenIds: ["ou_fixture_old"], fingerprint: "fixture", lastSeen: 100,
      submitted: true, active: false, replies: [], runbookPath: f.runbook, status: "waiting",
    } } } }));
    const original = fs.readFileSync(statePath, "utf8"), rule = fs.readFileSync(f.runbook, "utf8");
    const response = await f.request("/alerts/oc_fixture", "PUT", { ...before.alerts[0], approverOpenIds: ["ou_fixture_new"], enabled: false }, before.revision);
    expect(response.status).toBe(200); expect(fs.readFileSync(statePath, "utf8")).toBe(original); expect(fs.readFileSync(f.runbook, "utf8")).toBe(rule);
    const monitor = new FeishuAlertMonitor({ statePath, config: () => f.store.get().feishu.alertMonitor,
      transport: { readAlertMessages: vi.fn().mockResolvedValue({ messages: [], hasMore: false }), investigateAlert: vi.fn(), isAlertActive: vi.fn().mockResolvedValue(false) }, log: vi.fn() });
    const message = { messageId: "om_reply", chatId: "oc_fixture", chatType: "group" as const, senderKind: "user" as const, senderId: "ou_fixture_old", content: "/approve", rootId: "om_fixture" };
    expect((await monitor.prepareReply(message, "om_fixture"))?.allowed).toBe(false);
    expect((await monitor.prepareReply({ ...message, senderId: "ou_fixture_new" }, "om_fixture"))?.allowed).toBe(true);
  });
  it("keeps reconciling existing incident reactions after new collection is disabled", async () => {
    const f = fixture();
    f.store.update((config) => { config.feishu.alertMonitor!.groups[0]!.enabled = false; return config; });
    const statePath = path.join(f.dataDir, "feishu-alert-monitor.json");
    fs.writeFileSync(statePath, JSON.stringify({ oc_fixture: { cursor: 100, activatedAt: 1, seen: {}, incidents: { om_fixture: {
      alert: { messageId: "om_fixture", chatId: "oc_fixture", createdAt: 1, senderId: "cli_fixture_alarm", senderType: "app", content: "Synthetic incident" },
      ownerOpenId: "ou_fixture_old", approverOpenIds: ["ou_fixture_old"], fingerprint: "fixture", lastSeen: 100, submitted: true, active: false, replies: [], status: "waiting",
    } } } }));
    const readAlertDone = vi.fn().mockResolvedValue(undefined), readAlertMessages = vi.fn();
    const monitor = new FeishuAlertMonitor({ statePath, config: () => f.store.get().feishu.alertMonitor,
      transport: { readAlertDone, readAlertMessages, investigateAlert: vi.fn(), isAlertActive: vi.fn().mockResolvedValue(false) }, log: vi.fn() });
    await monitor.tick();
    expect(readAlertMessages).not.toHaveBeenCalled(); expect(readAlertDone).toHaveBeenCalledWith("om_fixture", undefined);
  });
  it("validates Skill layout before accepting alert changes", async () => {
    const f = fixture(), before = await f.snapshot();
    const response = await f.request("/alerts/oc_fixture", "PUT", { ...before.alerts[0], runbookPath: path.join(f.root, "missing.md") }, before.revision);
    expect(response.status).toBe(400); expect(f.store.get().feishu.alertMonitor?.groups[0]?.runbookPath).toBe(f.runbook);
    expect((await f.request("/alerts/oc_fixture/rules")).status).toBe(200);
    expect((await f.request("/alerts/oc_fixture/rules?file=../../../outside.md")).status).toBe(400);
  });
  it("keeps group preferences separate from a paused global monitor and restores them on resume", async () => {
    const f = fixture();
    f.store.update((config) => {
      const groups = config.feishu.alertMonitor!.groups;
      groups[0]!.enabled = false;
      groups.push({ chatId: "oc_other", senderAppIds: ["cli_other"], approverOpenIds: ["ou_other"] });
      return config;
    });
    const initial = await f.snapshot();
    expect((await f.request("/system", "PATCH", { alertMonitor: { enabled: false } }, initial.revision)).status).toBe(200);
    const before = await f.snapshot();
    expect(before.alertMonitorEnabled).toBe(false);
    expect(before.alerts.every((group: { enabled: boolean }) => !group.enabled)).toBe(true);
    expect(before.alerts[0].groupEnabled).toBe(false);
    expect(before.alerts[1].groupEnabled).toBe(true);
    const response = await f.request("/alerts/oc_fixture", "PUT", { ...before.alerts[0], enabled: true }, before.revision);
    expect(response.status).toBe(200);
    const after = await response.json() as any;
    expect(after.alertMonitorEnabled).toBe(false);
    expect(after.alerts).toMatchObject([{ enabled: false, groupEnabled: true }, { enabled: false, groupEnabled: true }]);
    expect(parse(fs.readFileSync(f.store.path, "utf8")).feishu.alertMonitor.enabled).toBe(false);
    expect((await f.request("/system", "PATCH", { alertMonitor: { enabled: true } }, after.revision)).status).toBe(200);
    expect((await f.snapshot()).alerts).toMatchObject([{ enabled: true }, { enabled: true }]);
  });
  it("initializes monitoring on first group creation without overwriting a later global pause", async () => {
    const f = fixture();
    const [group] = (await f.snapshot()).alerts;
    f.store.update(config => { delete config.feishu.alertMonitor; return config; });
    const empty = await f.snapshot();
    expect(empty.alertMonitorEnabled).toBeUndefined();
    const first = await f.request("/alerts/oc_fixture", "PUT", group, empty.revision);
    expect(await first.json()).toMatchObject({ alertMonitorEnabled: true, alerts: [{ enabled: true, groupEnabled: true }] });
    f.store.update(config => { config.feishu.alertMonitor!.enabled = false; return config; });
    const added = await f.request("/alerts/oc_other", "PUT", { ...group, enabled: false }, (await f.snapshot()).revision);
    expect(await added.json()).toMatchObject({
      alertMonitorEnabled: false,
      alerts: [{ chatId: "oc_fixture", enabled: false, groupEnabled: true }, { chatId: "oc_other", enabled: false, groupEnabled: false }],
    });
  });
  it("changes publisher destinations without rotating the caller token", async () => {
    const f = fixture(); const token = "fixture-publisher-value-unchanged";
    keys.set("fixture-publisher", token);
    fs.writeFileSync(path.join(f.dataDir, "publisher-tokens.json"), JSON.stringify([{ label: "fixture-report", token: "keychain:fixture-publisher", chatId: "oc_fixture", routes: ["markdown"] }]), { mode: 0o600 });
    const before = await f.snapshot();
    expect((await f.request("/publishers/fixture-report", "PATCH", { chatId: "telegram:-202", routes: ["markdown", "mention"] }, before.revision)).status).toBe(200);
    const disk = JSON.parse(fs.readFileSync(path.join(f.dataDir, "publisher-tokens.json"), "utf8"));
    expect(disk[0].token).toMatch(/^keychain:/); expect(keys.get(disk[0].token.slice(9))).toBe(token);
    expect(JSON.stringify(await f.snapshot())).not.toContain(token);
  });
});

it("round-trips group reply exceptions through the canonical policy", async () => {
  const f = fixture();
  f.store.update((config) => { config.feishu.policy!.scenarios = [{ name: "Fixture group", chats: ["oc_fixture"], requireMention: false }]; return config; });
  const before = await f.snapshot();
  expect(before.channels[0].scenarios).toEqual([{ name: "Fixture group", chats: ["oc_fixture"], requireMention: false }]);
  const response = await f.request("/channels/feishu", "PATCH", { ...before.channels[0], scenarios: [] }, before.revision);
  expect(response.status).toBe(200);
  expect(f.store.get().feishu.policy!.scenarios).toEqual([]);
});
it("rejects invalid reply exceptions without modifying configuration", async () => {
  const f = fixture(), before = await f.snapshot();
  for (const scenarios of [[{ name: "Invalid", chats: ["telegram:-1"], requireMention: false }],
    [{ name: "Invalid", chats: ["oc_fixture"], requireMention: "false" }], [{ name: "Invalid", chats: [], requireMention: false }]]) {
    expect((await f.request("/channels/feishu", "PATCH", { ...before.channels[0], scenarios }, before.revision)).status).toBe(400);
  }
});
it("saves responsible people independently and uses current recipients for existing incidents", async () => {
  const f = fixture(), before = await f.snapshot();
  const response = await f.request("/alerts/oc_fixture", "PUT", { ...before.alerts[0], responsibleOpenIds: ["ou_responsible"] }, before.revision);
  expect(response.status).toBe(200);
  expect((await response.json() as any).alerts[0].responsibleOpenIds).toEqual(["ou_responsible"]);
  expect(f.store.get().feishu.alertMonitor!.groups[0]!.approverOpenIds).toEqual(["ou_fixture_old"]);
  const statePath = path.join(f.dataDir, "responsibility-state.json");
  fs.writeFileSync(statePath, JSON.stringify({ oc_fixture: { cursor: 100, activatedAt: 1, seen: {}, incidents: { om_fixture: {
    alert: { messageId: "om_fixture", chatId: "oc_fixture", createdAt: 1, senderId: "cli_fixture_alarm", senderType: "app", content: "Synthetic failure" },
    ownerOpenId: "ou_fixture_old", fingerprint: "fixture", lastSeen: 100, submitted: true, active: false, replies: [], status: "waiting",
  } } } }));
  const notifyAlertOwner = vi.fn();
  const monitor = new FeishuAlertMonitor({ statePath, config: () => f.store.get().feishu.alertMonitor, transport: {
    readAlertMessages: vi.fn(), investigateAlert: vi.fn(), isAlertActive: vi.fn(), notifyAlertOwner,
  }, log: vi.fn() });
  await monitor.setStatus("oc_fixture", "om_fixture", "blocked", "Synthetic failure");
  expect(notifyAlertOwner).toHaveBeenLastCalledWith("oc_fixture", "om_fixture", ["ou_responsible"], expect.any(String), "om_fixture", expect.any(Function), expect.any(String));
  const next = await f.snapshot();
  await f.request("/alerts/oc_fixture", "PUT", { ...next.alerts[0], responsibleOpenIds: ["ou_next"] }, next.revision);
  await monitor.setStatus("oc_fixture", "om_fixture", "blocked", "Synthetic failure");
  expect(notifyAlertOwner).toHaveBeenLastCalledWith("oc_fixture", "om_fixture", ["ou_next"], expect.any(String), "om_fixture", expect.any(Function), expect.any(String));
  await monitor.setStatus("oc_fixture", "om_fixture", "waiting", "Synthetic decision");
  expect(notifyAlertOwner).toHaveBeenLastCalledWith("oc_fixture", "om_fixture", ["ou_fixture_old"], expect.any(String), "om_fixture", expect.any(Function), expect.any(String));
  expect((await monitor.prepareReply({ messageId: "om_answer", chatId: "oc_fixture", chatType: "group", senderKind: "user" as const, senderId: "ou_next", content: "/approve" }, "om_fixture"))?.allowed).toBe(false);
  const last = await f.snapshot();
  expect((await f.request("/alerts/oc_fixture", "PUT", { ...last.alerts[0], responsibleOpenIds: [] }, last.revision)).status).toBe(400);
});

it("does not replay legacy notifications merely because the application was upgraded", async () => {
  const f = fixture(), statePath = path.join(f.dataDir, "legacy-notice.json");
  fs.writeFileSync(statePath, JSON.stringify({ oc_fixture: { cursor: 100, activatedAt: 1, seen: {}, incidents: { om_fixture: {
    alert: { messageId: "om_fixture", chatId: "oc_fixture", createdAt: 1, senderId: "cli_fixture_alarm", senderType: "app", content: "Synthetic failure" },
    ownerOpenId: "ou_fixture_old", fingerprint: "fixture", lastSeen: 100, submitted: true, active: false, replies: [], status: "blocked", summary: "Legacy summary",
    ownerNotice: JSON.stringify(["blocked", "Legacy summary"]),
  } } } }));
  const notifyAlertOwner = vi.fn();
  const monitor = new FeishuAlertMonitor({ statePath, config: () => f.store.get().feishu.alertMonitor, transport: {
    readAlertMessages: vi.fn().mockResolvedValue({ messages: [], hasMore: false }), investigateAlert: vi.fn(), isAlertActive: vi.fn(), notifyAlertOwner,
  }, log: vi.fn() });
  await monitor.tick();
  expect(notifyAlertOwner).not.toHaveBeenCalled();
});

it("discovers named bot groups without expanding existing allowed chats", async () => {
  const f = fixture();
  const response = await f.request("/feishu/chats");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ chats: [{ id: "oc_fixture", name: "Fixture group" }] });
  expect(f.store.get().feishu.policy!.groupAllowlist).toEqual(["oc_fixture"]);
  f.store.update((config) => { config.access = { allowedChats: ["oc_other"] }; return config; });
  expect((await (await f.request("/feishu/chats")).json() as any).chats).toEqual([]);
});
it.each([
  { access: ["oc_other"], policy: ["oc_fixture"], visible: [] },
  { access: ["oc_extra", "oc_fixture"], policy: ["oc_other", "oc_fixture"], visible: ["oc_fixture"] },
  { access: ["oc_fixture", "oc_other"], policy: undefined, visible: ["oc_fixture", "oc_other"] },
  { access: ["oc_fixture"], policy: [], visible: ["oc_fixture"] },
  { access: [], policy: ["oc_fixture"], visible: ["oc_fixture"] },
  { access: undefined, policy: ["oc_fixture"], visible: ["oc_fixture"] },
  { access: undefined, policy: [], visible: [] },
  { access: [], policy: [], visible: [] },
])("preserves independent Feishu filters on reply edits ($access / $policy)", async ({ access, policy, visible }) => {
  const f = fixture();
  f.store.update(config => {
    config.access = { allowedChats: access };
    config.feishu.policy!.groupAllowlist = policy;
    return config;
  });
  const before = await f.snapshot();
  expect(before.channels[0].allowedChats).toEqual(visible);
  const res = await f.request("/channels/feishu", "PATCH", {
    ...before.channels[0], allowedChats: [...visible].reverse(), requireMention: false,
  }, before.revision);
  expect(res.status).toBe(200);
  const saved = f.store.reload();
  expect(saved.feishu.policy?.requireMention).toBe(false);
  expect(saved.access?.allowedChats).toEqual(access);
  expect(saved.feishu.policy?.groupAllowlist).toEqual(policy);
  if (access?.length && policy?.length && !visible.length) {
    expect(await (await f.request("/feishu/chats")).json()).toEqual({ chats: [] });
    expect((await f.request("/feishu/members/oc_fixture")).status).toBe(403);
    expect((await f.request("/feishu/members/oc_other")).status).toBe(403);
  }
});
it("synchronizes both Feishu filters only for explicit changes to the visible set", async () => {
  const f = fixture();
  for (const allowedChats of [["oc_other"], []]) {
    const before = await f.snapshot();
    const response = await f.request("/channels/feishu", "PATCH", { ...before.channels[0], allowedChats }, before.revision);
    expect(response.status).toBe(200);
    const saved = f.store.reload();
    expect(saved.access?.allowedChats).toEqual(allowedChats);
    expect(saved.feishu.policy?.groupAllowlist).toEqual(allowedChats);
  }
});
it("loads members and observed bot sources for a joined group when chat access is open", async () => {
  const f = fixture(); f.store.update((config) => { config.feishu.policy!.groupAllowlist = []; return config; });
  expect((await f.request("/feishu/members/oc_other")).status).toBe(200);
  const response = await f.request("/feishu/sources/oc_other");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ sources: [{ id: "cli_fixture_alarm", preview: "Synthetic alarm" }] });
  expect((await f.request("/feishu/sources/oc_unknown")).status).toBe(403);
  expect(f.sources).toHaveBeenCalledTimes(1);
});
it("rejects unsupported alert channels instead of saving them as Feishu", async () => {
  const f = fixture(), before = await f.snapshot();
  expect((await f.request("/alerts/oc_fixture", "PUT", { ...before.alerts[0], channel: "telegram" }, before.revision)).status).toBe(400);
  expect(f.store.get().feishu.alertMonitor!.groups[0]!.senderAppIds).toEqual(["cli_fixture_alarm"]);
});
it("reports discovery errors without changing saved identities", async () => {
  const f = fixture(); f.chats.mockRejectedValueOnce(new Error("Missing chat read permission"));
  const response = await f.request("/feishu/chats");
  expect(response.status).toBeGreaterThanOrEqual(400);
  expect(await response.text()).toContain("Missing chat read permission");
  expect(f.store.get().feishu.alertMonitor!.groups[0]!.approverOpenIds).toEqual(["ou_fixture_old"]);
});

it("applies both chat restrictions to direct member and source requests", async () => {
  const f = fixture();
  f.store.update((config) => { config.access = { allowedChats: ["oc_other"] }; return config; });
  expect((await f.request("/feishu/members/oc_fixture")).status).toBe(403);
  expect((await f.request("/feishu/sources/oc_fixture")).status).toBe(403);
  expect(f.members).not.toHaveBeenCalled(); expect(f.sources).not.toHaveBeenCalled();
});

it("exposes verification/save metadata without returning credentials and preserves revision checks", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: 0 }), { status: 200 }));
  vi.stubGlobal("fetch", fetch);
  const f = fixture(), before = await f.snapshot();
  const original = fs.readFileSync(f.store.path, "utf8");
  const tested = await f.request("/connections/feishu/test", "POST", { appSecret: "fixture-new-secret" }, before.revision);
  expect(tested.status).toBe(200); expect(await tested.text()).not.toContain("fixture-new-secret");
  expect(fs.readFileSync(f.store.path, "utf8")).toBe(original);
  fetch.mockResolvedValue(new Response(JSON.stringify({ code: 0 }), { status: 200 }));
  const saved = await f.request("/connections/feishu", "PUT", { appSecret: "fixture-new-secret" }, before.revision);
  expect(saved.status).toBe(200); const result = await saved.text();
  for (const secret of ["fixture-new-secret", "fixture-feishu-secret", "fixture-management-runner"]) expect(result).not.toContain(secret);
  expect(JSON.parse(result).channels[0].connection.state).toBe("pending");
  expect(fs.readFileSync(f.store.path, "utf8")).toContain("keychain:");
  expect((await f.request("/connections/feishu", "PUT", { appSecret: "fixture-next-secret" }, before.revision)).status).toBe(409);
});
it("checks revision freshness after an asynchronous credential verification", async () => {
  let finish!: (response: Response) => void;
  const fetch = vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })); vi.stubGlobal("fetch", fetch);
  const f = fixture(), before = await f.snapshot();
  const pending = f.request("/connections/feishu", "PUT", { appSecret: "fixture-new-secret" }, before.revision);
  await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
  f.store.update((config) => ({ ...config, defaultBackend: "codex" }));
  finish(new Response(JSON.stringify({ code: 0 }), { status: 200 }));
  expect((await pending).status).toBe(409); expect(f.store.get().feishu.appSecret).toBe("fixture-feishu-secret");
});
it("rejects unsafe management hosts and does not test credentials or return state", async () => {
  const f = fixture(); const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
  const response = await f.app.request("http://attacker.example/v1/management", { headers: { authorization: "Bearer fixture-management-runner" } });
  expect(response.status).toBe(403); expect(await response.text()).not.toContain("oc_fixture"); expect(fetch).not.toHaveBeenCalled();
});

it("completes verification, save and activation through the actual management contract", async () => {
  let connected = false;
  const connect = vi.fn(async () => { connected = true; });
  const fetch = vi.fn(async () => new Response(JSON.stringify({ code: 0 }), { status: 200 }));
  const f = fixture((store) => {
    const adapter = { get isConnected() { return connected; }, displayName: "Fixture runtime bot", connect,
      disconnect: vi.fn(async () => { connected = false; }), updateConfig: vi.fn(), setSessionIngress: vi.fn() };
    const service = new ChannelConnections({ store, fetch: fetch as typeof globalThis.fetch, initial: { feishu: adapter }, create: () => adapter });
    service.bindIngress({ submit: vi.fn() } as never); store.onChange(() => service.syncConfig()); return service;
  });
  const before = await f.snapshot(); expect(before.channels[0].connection.state).toBe("disconnected");
  const saved = await f.request("/connections/feishu", "PUT", { appSecret: "fixture-runtime-secret" }, before.revision);
  expect(saved.status).toBe(200); const snapshot = await saved.json() as any;
  expect(snapshot.channels[0].connection.state).toBe("pending"); expect(connect).not.toHaveBeenCalled();
  const applied = await f.request("/connections/feishu/apply", "POST", {}, snapshot.revision);
  expect(applied.status).toBe(200); expect(connect).toHaveBeenCalledOnce();
  const status = await (await f.request("/connections")).json() as any;
  expect(status.channels[0]).toMatchObject({ configured: true, connected: true, connection: { state: "connected", identity: "Fixture runtime bot" } });
  expect(JSON.stringify(status)).not.toContain("fixture-runtime-secret");
});

it("requires the current revision before applying a local group restriction", async () => {
  const f = fixture();
  const restrict = vi.fn();
  const app = createManagementApp({
    store: f.store, dataDir: f.dataDir, token: "fixture-management-runner",
    local: new LocalTaskManager({ dataDir: f.dataDir, home: f.root, platform: "darwin", run: vi.fn(() => "") }),
    runbooks: new ManagedRunbooks(f.dataDir), groups: { summary: () => [], restrict, management:()=>[],grantVersions:()=>[] },
  });
  const revoke = (version:string) => app.request("/v1/management/groups/oc_example/restrict", {
    method: "POST", headers: { authorization: "Bearer fixture-management-runner", "if-match": version,
      "content-type": "application/json" }, body: JSON.stringify({ user: "ou_example_member" }),
  });
  expect((await revoke("stale")).status).toBe(409);
  expect(restrict).not.toHaveBeenCalled();
  expect((await revoke((await f.snapshot()).revision)).status).toBe(200);
  expect(restrict).toHaveBeenCalledWith("oc_example", "ou_example_member");
});

it("keeps interaction opt-ins off and validates scoped system patches before writing", async () => {
  const f = fixture();
  const before = await (await f.request("/system")).json() as any;
  expect(before.settings).toMatchObject({ interaction: { questions: false, checkMissed: false, thinking: "inherit" },
    contextRetrieval: { enabled: false }, automation: { progressCard: false, enabled: true } });
  expect(f.store.get().interaction).toBeUndefined();
  for (const changes of [
    { automation: { reserveInteractive: 4 } }, { automation: { command: "git status" } },
    { interaction: { footer: "unsafe" } }, { contextRetrieval: { scope: "global" } },
  ]) expect((await f.request("/system/validate", "POST", changes, before.revision)).status).toBe(400);
  const changes = { interaction:{ questions:true, footer:"compact" }, contextRetrieval:{ enabled:true, scope:"related" },
    automation:{ reserveInteractive:1, maxConcurrent:2, progressCard:true } };
  const preview = await f.request("/system/validate", "POST", changes, before.revision);
  expect(await preview.json()).toMatchObject({ settings:changes, restartRequired:["runner"] });
  expect(f.store.get().automation).toBeUndefined();
  expect((await f.request("/system", "PATCH", changes, before.revision)).status).toBe(200);
  expect(f.store.reload()).toMatchObject(changes);
  expect((await f.request("/runtime-check", "POST", {}, before.revision)).status).toBe(409);
});

it("isolates sandbox sessions from management, requires model opt-in and rejects run callers",async()=>{
  const f=fixture(), {revision}=await f.snapshot();
  const body={action:"send",room:"team",permission:"request",fault:"normal",text:"请查询"};
  const path="/group-sandbox";
  const call=(input:unknown)=>f.request(path,"POST",input,revision);
  expect((await call({...body,model:true})).status).toBe(403);
  expect((await f.request(path,"POST",body,revision,"https://example.invalid")).status).toBe(403);
  expect((await f.app.request("/v1/management"+path,{method:"POST",headers:{
    authorization:"Bearer fixture-management-runner","x-codebridge-run-id":"demo","if-match":revision,
    "content-type":"application/json"},body:JSON.stringify(body)})).status).toBe(403);
  const result=await (await call(body)).json() as {session:string;turn:number;card:{kind:string}};
  expect(result.card.kind).toBe("access");
  expect(await f.snapshot()).toMatchObject({revision});
  expect(f.chats).not.toHaveBeenCalled();
  expect(f.members).not.toHaveBeenCalled();
  const close={action:"reset",session:result.session,turn:result.turn};
  expect((await call(close)).status).toBe(200);
  expect((await call(close)).status).toBe(400);
});

it("generates isolated templates from local metadata without exposing paths, values or secrets",async()=>{
  const f=fixture();
  const check=vi.fn(async()=>({cli:[{name:"sampletool",available:true}],mcp:[]}));
  const skills=[{name:"Example",id:"demo",source_path:"/hidden/local",description:"private-description",
    targets:[{agent_id:"codex",state:"linked"}],global_state:"enabled"}];
  const candidate={toolName:"lookup",serverId:"local",status:"accepted",id:"tool",risk:"read_only",revision:"v1",
    inputSchema:{properties:{name:{default:"private-value"},secret:{type:"string"},limit:{type:"integer"}}}};
  const runtime={agents:()=>[{agentId:"codex"}],runner:{listTaskSkills:async()=>({skills}),checkTaskDependencies:check},
    mcpRegistry:{listCandidates:()=>[candidate,{...candidate,status:"stale",id:"old"}],getServer:()=>({enabled:true})}};
  const app=createManagementApp({store:f.store,dataDir:f.dataDir,token:"test",runtime:runtime as never,
    local:new LocalTaskManager({dataDir:f.dataDir,home:f.root,platform:"darwin",run:()=>""}),runbooks:new ManagedRunbooks(f.dataDir)});
  const headers={authorization:"Bearer test","content-type":"application/json","if-match":(await f.snapshot()).revision};
  const url="/v1/management/group-sandbox";
  const sources=async()=>app.request(url+"/sources",{headers});
  expect((await app.request(url+"/sources",{headers:{...headers,"x-codebridge-run-id":"run"}})).status).toBe(403);
  const list=await (await sources()).json() as import("@codebridge/core").SandboxInventory;
  expect(list.sources).toHaveLength(2);
  expect(JSON.stringify(list)).not.toMatch(/private-|hidden|secret/);
  expect(list.sources[1]?.fields).toEqual({name:"DEMO-1",limit:2});
  const send=(body:object)=>app.request(url,{method:"POST",headers,body:JSON.stringify({action:"send",text:"请处理",room:"team",permission:"self",fault:"normal",...body})});
  expect((await send({action:"checks",session:"stale"})).status).toBe(400);
  expect((await send({cli:"invalid --arg",agent:"codex"})).status).toBe(400);
  expect(check).not.toHaveBeenCalled();
  for(const input of [{source:list.sources[0]!.key},{source:list.sources[1]!.key},{cli:"sampletool",agent:"codex"}]){
    const res=await send(input);
    expect(res.status).toBe(200);
    const view=await res.json() as import("@codebridge/core").GroupSandboxView;
    expect(view.submissions).toBe(0);
    expect(view.card).toBeUndefined();
    expect(view.phases).toEqual(["inspect"]);
    expect((await send({action:"reset",session:view.session,turn:view.turn})).status).toBe(200);
  }
  candidate.revision="v2";
  expect((await send({source:list.sources[1]!.key})).status).toBe(400);
  expect(check).toHaveBeenCalledTimes(2);
  check.mockResolvedValueOnce({cli:[{name:"missing",available:false}],mcp:[]});
  expect(await (await send({cli:"missing",agent:"codex"})).json()).toMatchObject({error:"sandbox_source"});
},30000);

it("rejects replay without local consent or with a runner identity before accessing a message",async()=>{
  const f=fixture(), revision=(await f.snapshot()).revision;
  const members=vi.fn();
  const app=createManagementApp({dataDir:f.dataDir,store:f.store,token:"example",replay:{members} as never,
    chats:async()=>[{id:"oc_fixture",name:"示例"}],
    local:new LocalTaskManager({dataDir:f.dataDir,home:f.root,platform:"darwin",run:()=>""}),runbooks:new ManagedRunbooks(f.dataDir)});
  const replay=(action:string,headers:Record<string,string>={})=>app.request("/v1/management/group-replay",{
    method:"POST",headers:{authorization:"Bearer example","if-match":revision,"content-type":"application/json",...headers},
    body:JSON.stringify({action,chat:"oc_fixture",user:"ou_example"})});
  expect((await replay("plan")).status).toBe(403);
  expect((await replay("inspect")).status).toBe(403);
  expect((await replay("history",{"x-codebridge-run-id":"run"})).status).toBe(403);
  expect((await replay("history",{origin:"https://example.invalid"})).status).toBe(403);
  expect(members).not.toHaveBeenCalled();
});

describe("read-only group rehearsal",()=>{
  const chatId="oc_fixture",appId="cli_fixture",ownerId="ou_owner",botId="ou_bot",user="ou_staff";
  async function setup(){
    const base:RehearsalMessage={id:"om_a",chat:chatId,sender:user,kind:"user",time:Date.now()-5000,
      type:"text",threadId:null,mentions:[],text:"private sample",updated:false,attachments:[],bodyHash:"original"};
    const quote={...base,id:"om_b",parentId:base.id,rootId:base.id,mentions:[botId]};
    const root={...base,id:"om_root",kind:"app",sender:"cli_other",type:"interactive",threadId:"omt_a"};
    const child={...quote,id:"om_child",parentId:root.id,rootId:root.id,threadId:root.threadId};
    const other={...base,id:"om_other",chat:"oc_other"};
    const read=vi.fn<RehearsalSource["read"]>(async(_chat,query)=>{
      if("messageId" in query) return {messages:[base,quote,root,child].filter(row=>row.id===query.messageId),more:false,cursor:undefined};
      if(query.thread) return {messages:[child],more:false,cursor:undefined};
      if(query.cursor) return {messages:[quote,base],more:false,cursor:undefined};
      return {messages:[root,other,base],more:true,cursor:"second"};
    });
    const verifyOwner=vi.fn(async()=>true);
    const people=[{id:user,name:"甲"},{id:ownerId,name:"机主"}];
    const source:RehearsalSource={verifyOwner,read,binding:()=>({appId,ownerId,botId}),members:async()=>people,
      grants:()=>[],alert:()=>false,participated:()=>false,restricted:()=>false,requireMention:()=>true};
    const f=fixture(undefined,source);
    const snapshot=await f.snapshot();
    const client=crypto.randomUUID();
    const call=(path:string,body:unknown,rev:string,key=crypto.randomUUID() as string,method="POST",headers:Record<string,string>={})=>
      f.app.request("/v1/management/group-sandbox/sessions"+path,{method,headers:{authorization:"Bearer "+f.token,
        "x-rehearsal-client":client,"content-type":"application/json","idempotency-key":key,"if-match":rev,...headers},
        body:method==="POST"?JSON.stringify(body):undefined});
    const open=async()=>{
      const response=await call("",{chatId,appId,hours:1},snapshot.revision);
      expect(response.status).toBe(200);
      const result=await response.json() as {sessionId:string};
      return "/"+result.sessionId;
    };
    return {call,read,verifyOwner,source,revision:snapshot.revision,open,people,quote,child};
  }

  it("requires verified local presence, valid binding, revision and client",async()=>{
    const f=await setup();
    const blocked:Record<string,string>[]=[{"x-codebridge-run-id":"run_example"},{origin:"https://example.invalid"},{"x-rehearsal-client":""}];
    for (const headers of blocked)
      expect((await f.call("",{chatId,appId,hours:1},f.revision,"create","POST",headers)).status).toBe(403);
    expect((await f.call("",{chatId,appId,hours:1},"outdated")).status).toBe(409);
    expect((await f.call("",{chatId:"oc_other",appId,hours:1},f.revision)).status).toBe(403);
    expect(f.verifyOwner).not.toHaveBeenCalled();
    f.verifyOwner.mockResolvedValueOnce(false);
    expect((await f.call("",{chatId,appId,hours:1},f.revision)).status).toBe(403);
    const path=await f.open();
    expect((await f.call(path+"/messages",{hours:1},"0","abc","POST",{"x-rehearsal-client":crypto.randomUUID()})).status).toBe(403);
    expect(f.read).not.toHaveBeenCalled();
  });

  it("discovers threads before filtering, checks original quotes, consumes one simulated click and redacts reports",async()=>{
    const f=await setup(), path=await f.open();
    expect(f.read).not.toHaveBeenCalled();
    const history=await f.call(path+"/messages",{hours:1,userId:user},"0");
    expect(history.headers.get("cache-control")).toBe("no-store");
    const list=await history.json() as {messages:RehearsalMessage[]};
    expect(list.messages.map(m=>m.id).sort()).toEqual(["om_a","om_b","om_child"]);
    expect(f.read).toHaveBeenCalledTimes(3);
    const inspect=async (id:string,revision:string)=>{
      const res=await f.call(path+"/inspect",{messageId:id},revision);
      expect(res.status).toBe(200);
      return (await res.json() as {view:{requestId:string;cardId:string;route:string;threadId:string|null}}).view;
    };
    expect((await inspect("om_a","1")).route).toBe("ignored");
    const a=await inspect("om_b","2");
    expect(a).toMatchObject({threadId:null,route:"apply"});
    const b=await inspect("om_child","3");
    expect(b.threadId).toBe("omt_a");
    expect((await inspect("om_b","4")).cardId).toBe(a.cardId);
    const body={action:"approve",scope:"chat",duration:"10h",requestId:a.requestId,cardId:a.cardId};
    const decide=()=>f.call(path+"/actions",body,"5","one");
    const [left,right]=await Promise.all([decide(),decide()]);
    expect([left.status,right.status].sort()).toEqual([200,409]);
    const replay=await decide();
    expect(await replay.json()).toMatchObject({wouldResume:true,revision:"6"});
    expect((await f.call(path+"/actions",{...body,duration:"long"},"5","one")).status).toBe(409);
    expect((await inspect("om_b","6")).route).toBe("allowed");
    expect((await inspect("om_child","7")).route).toBe("apply");
    expect((await f.call(path+"/actions",{action:"advance",milliseconds:36000000},"8")).status).toBe(200);
    expect((await inspect("om_b","9")).route).toBe("apply");
    const report=await f.call(path+"/report",null,"10","report","GET");
    const text=await report.text();
    expect(text).not.toMatch(/private sample|ou_staff|oc_fixture|om_child|cardId/);
    expect(JSON.parse(text)).toMatchObject({productionGrantWrites:null,feishuSends:null,agentStarts:null,businessCalls:null});
    expect((await f.call(path,null,"10","done","DELETE")).status).toBe(200);
    expect((await decide()).status).toBe(410);
  });

  it("does not expand the approved time window or return a stale card on retry",async()=>{
    const f=await setup(), path=await f.open();
    expect((await f.call(path+"/messages",{hours:72},"0")).status).toBe(403);
    expect(f.read).not.toHaveBeenCalled();
    await f.call(path+"/messages",{hours:1},"0");
    const inspect=()=>f.call(path+"/inspect",{messageId:f.quote.id},"1","same");
    expect((await inspect()).status).toBe(200);
    f.quote.updated=true;
    expect((await inspect()).status).toBe(409);
    f.quote.updated=false;
    f.people.shift();
    expect((await inspect()).status).toBe(409);
    f.source.binding=()=>undefined;
    expect((await f.call(path,null,"1","close","DELETE")).status).toBe(200);
    expect((await f.call(path,null,"1","close","DELETE")).status).toBe(200);
  });

  it("revalidates a retried page without appending another event or returning withdrawn text",async()=>{
    const f=await setup(), path=await f.open();
    const read=()=>f.call(path+"/messages",{hours:1},"0","repeat");
    const first=await (await read()).json();
    expect(await (await read()).json()).toEqual(first);
    const report=await f.call(path+"/report",null,"1","report","GET");
    expect((await report.json() as {events:unknown[]}).events).toHaveLength(1);
    f.read.mockResolvedValueOnce({messages:[],more:false,cursor:undefined});
    const retry=await read();
    expect(retry.status).toBe(409);
    expect(await retry.text()).not.toContain("private sample");
    expect((await f.call(path,null,"333","close","DELETE")).status).toBe(409);
  });

  it("does not return pending data after the creating session is closed during a read",async()=>{
    const f=await setup(), path=await f.open();
    let release!:()=>void;
    const delayed=new Promise<void>(resolve=>{release=resolve;});
    f.read.mockImplementationOnce(async()=>{await delayed;return {messages:[f.quote],more:false,cursor:undefined};});
    const loading=f.call(path+"/messages",{hours:1},"0");
    await vi.waitFor(()=>expect(f.read).toHaveBeenCalledOnce());
    const closed=await f.call(path,null,"0","closed","DELETE");
    release();
    expect(closed.status).toBe(200);
    const result=await loading;
    expect(result.status).toBe(410);
    expect(await result.text()).not.toContain("private sample");
  });

  it("expires by real idle time even when the rehearsal clock has not advanced",async()=>{
    vi.useFakeTimers();
    try {
      const f=await setup(), path=await f.open();
      await vi.advanceTimersByTimeAsync(15*60*1000);
      expect((await f.call(path+"/messages",{hours:1},"0")).status).toBe(410);
      expect(f.read).not.toHaveBeenCalled();
    } finally {vi.useRealTimers();}
  });

  it("stops on repeated cursors and marks a bounded scan incomplete",async()=>{
    const f=await setup(), path=await f.open();
    f.read.mockResolvedValue({messages:[],more:true,cursor:"repeat"});
    expect((await f.call(path+"/messages",{hours:1},"0")).status).toBe(422);
    let n=0;
    f.read.mockImplementation(async()=>({messages:[],more:true,cursor:String(++n)}));
    const response=await f.call(path+"/messages",{hours:1},"0");
    expect(await response.json()).toMatchObject({truncated:true,messages:[]});
    expect(n).toBe(10);
  });

  it("fails closed on out-of-scope reads, edited messages, withdrawal, drift and stale sessions",async()=>{
    const f=await setup(), path=await f.open();
    for (const op of ["send","runs","compare"]) expect((await f.call(path+"/"+op,{},"0")).status).toBe(400);
    expect((await f.call(path+"/inspect",{messageId:"om_other"},"0")).status).toBe(422);
    expect((await f.call(path+"/messages",{hours:1,as:"owner"},"0")).status).toBe(400);
    await f.call(path+"/messages",{hours:1},"0");
    f.quote.updated=true;
    expect((await f.call(path+"/inspect",{messageId:"om_b"},"1")).status).toBe(409);
    f.read.mockResolvedValueOnce({messages:[],more:false,cursor:undefined});
    expect((await f.call(path+"/inspect",{messageId:"om_child"},"1")).status).toBe(409);
    f.people.shift();
    expect((await f.call(path+"/inspect",{messageId:"om_child"},"1")).status).toBe(409);
    f.source.binding=()=>undefined;
    expect((await f.call(path+"/messages",{hours:1},"1")).status).toBe(503);
  });
});
