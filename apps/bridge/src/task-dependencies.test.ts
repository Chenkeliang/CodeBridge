import { McpServerRegistry } from "@codebridge/mcp-runtime";
import { expect, it, vi } from "vitest";
import { checkTaskDependencies, readTaskDependencies } from "./task-dependencies.js";

const draft = { agentId: "codex", skills: [] };

it("keeps old tasks unchanged and validates dependency names before reaching Runner", async () => {
  expect(readTaskDependencies(undefined)).toEqual({});
  expect(readTaskDependencies({ cli: ["git", "git", "g++"], mcp: [] })).toEqual({ cli: ["git", "g++"] });
  for (const value of [null, [], { path: "pwd" }, { cli: ["git status"] }, { cli: ["/bin/sh"] },
    { cli: Array(21).fill("cli") }, { mcp: ["catalog/tool"] }, { mcp: ["ID"] }]) {
    expect(() => readTaskDependencies(value)).toThrow();
  }
  const runner = { checkTaskDependencies: vi.fn() };
  expect(await checkTaskDependencies(draft, runner)).toEqual([]);
  expect(runner.checkTaskDependencies).not.toHaveBeenCalled();
});

it("fails closed on missing, incomplete or failing Runner and checks Skill dependencies too", async () => {
  const task = { ...draft, dependencies: { cli: ["git"] } };
  const runner = { checkTaskDependencies: vi.fn().mockResolvedValueOnce({ cli: [], mcp: [] })
    .mockRejectedValueOnce(new Error("private details"))
    .mockResolvedValueOnce({ cli: [{ name: "git", available: false }], mcp: ["codebridge-internal"], internalMcp: true }) };
  for (const client of [{}, runner, runner]) {
    const checks = await checkTaskDependencies(task, client);
    expect(checks).toMatchObject([{ ok: false }]);
    expect(JSON.stringify(checks)).not.toContain("private details");
  }
  expect(await checkTaskDependencies({ ...draft, skills: ["fixture"] }, runner)).toMatchObject([
    { name: "CLI · git", ok: false }, { name: "MCP · codebridge-internal", ok: true },
  ]);
});

it("distinguishes MCP registration, health and capability approval from Agent tool access", async () => {
  const registry = new McpServerRegistry(":memory:");
  const check = async () => (await checkTaskDependencies({ ...draft, dependencies: { mcp: ["catalog"] } }, {}, registry))[0];
  expect(await check()).toMatchObject({ ok: false, message: expect.stringContaining("未注册") });
  registry.registerServer({ id: "catalog", transport: "stdio", command: "fixture-only" });
  expect(await check()).toMatchObject({ ok: false, message: expect.stringContaining("未知") });
  registry.recordHealth("catalog", "healthy");
  const [candidate] = registry.recordTools("catalog", [{ name: "lookup" }]);
  expect(await check()).toMatchObject({ ok: false, message: expect.stringContaining("没有已批准") });
  registry.approveCandidate(candidate.id);
  expect(await check()).toMatchObject({ ok: false, message: expect.stringContaining("当前 Agent") });
  registry.recordHealth("catalog", "unavailable", "sensitive");
  expect(await check()).toMatchObject({ ok: false, message: expect.not.stringContaining("sensitive") });
});
