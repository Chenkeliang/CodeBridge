import type { AgentTaskServiceOptions } from "./agent-tasks.js";
import { checkTaskDependencies, readTaskDependencies } from "./task-dependencies.js";

type Probe = { name: string; state: "pass" | "fail" | "unknown"; message: string };

/** Local inventory only. No command execution, credentials or remote MCP calls. */
export async function diagnoseTaskRuntime(input: unknown, runtime: Pick<AgentTaskServiceOptions, "agents" | "runner" | "mcpRegistry">) {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some(key => !["agentId", "cli", "skills", "mcp"].includes(key))) throw new Error("诊断参数无效");
  const { agentId, cli, mcp, skills = [] } = input as Record<string, unknown>;
  if (typeof agentId !== "string" || !Array.isArray(skills) || skills.length > 20 ||
      skills.some(s => typeof s !== "string" || !s.trim() || s.length > 200)) throw new Error("请选择已配置的 Agent 和最多 20 个技能");
  const dependencies = readTaskDependencies({ cli, mcp });
  const agent = runtime.agents().find(a => a.agentId === agentId);
  if (!agent) throw new Error("未找到该 Agent");
  const checks: Probe[] = [{ name: "Agent", state: agent.status === "healthy" ? "pass" : "fail",
    message: agent.status === "healthy" ? "Agent 已就绪" : "Agent 尚未就绪" }];
  checks.push({ name: "模型", state: "unknown", message: agent.models.length
    ? `适配器列出 ${agent.models.length} 个模型，未发起调用验证` : "适配器未提供模型清单" });
  if (skills.length) {
    const catalog = await runtime.runner.listTaskSkills().catch(() => null);
    for (const id of new Set<string>(skills)) {
      const skill = catalog?.skills.find(s => s.id === id);
      const visible = skill && !["disabled", "split_brain", "invalid"].includes(skill.global_state)
        && skill.targets.some(t => t.agent_id === agentId && ["linked", "follows_global"].includes(t.state));
      checks.push({ name: skill ? "Skill · " + skill.name : "Skill", state: !catalog ? "unknown" : visible ? "pass" : "fail",
        message: !catalog ? "Runner 暂时不可用" : visible ? "对所选 Agent 可见" : "技能不存在或未启用" });
    }
  }
  const deps = await checkTaskDependencies({ agentId, skills, dependencies }, runtime.runner, runtime.mcpRegistry);
  for (const { name, ok, message } of deps) {
    checks.push({ name, state: ok ? "pass" : name === "Runner 依赖" ? "unknown" : "fail", message });
  }
  if (deps.length) checks.push({ name: "实际调用", state: "unknown", message: "仅检查本机配置，未验证登录、握手或业务操作" });
  return { checks, checkedAt: new Date().toISOString() };
}
