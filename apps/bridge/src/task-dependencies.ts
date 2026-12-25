import type { AgentTaskDraft, TaskDependencies, TaskPreflight } from "@codebridge/core";
import type { McpServerRegistry } from "@codebridge/mcp-runtime";
import type { RunnerClient } from "@codebridge/runner-client";

export function readTaskDependencies(value: unknown): TaskDependencies {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => key !== "cli" && key !== "mcp")) {
    throw new Error("任务依赖只支持 cli 和 mcp");
  }
  const result: TaskDependencies = {};
  for (const key of ["cli", "mcp"] as const) {
    const list = (value as Record<string, unknown>)[key];
    if (list === undefined) continue;
    const pattern = key === "cli" ? /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/ : /^[a-z0-9][a-z0-9._-]{0,63}$/;
    if (!Array.isArray(list) || list.length > 20 || list.some(name => typeof name !== "string" || !pattern.test(name))) {
      throw new Error(`${key} 依赖最多 20 项，每项只填名称，不能包含路径或参数`);
    }
    if (list.length) result[key] = [...new Set(list)];
  }
  return result;
}

export async function checkTaskDependencies(
  draft: Pick<AgentTaskDraft, "dependencies" | "skills" | "agentId">,
  runner: Partial<Pick<RunnerClient, "checkTaskDependencies">>,
  registry?: Pick<McpServerRegistry, "getServer" | "listCandidates">,
): Promise<TaskPreflight["checks"]> {
  const { cli = [], mcp = [] } = readTaskDependencies(draft.dependencies);
  const checks: TaskPreflight["checks"] = [];
  const services = new Set(mcp);
  let internalMcp = false;
  if (cli.length || draft.skills.length || services.has("codebridge-internal")) {
    try {
      const result = await runner.checkTaskDependencies?.({ agentId: draft.agentId, skills: draft.skills, cli });
      if (!result || !Array.isArray(result.cli) || !Array.isArray(result.mcp)
        || cli.some(name => !result.cli.some(item => item.name === name))) throw new Error("未返回完整依赖状态");
      readTaskDependencies({ cli: result.cli.map(item => item.name), mcp: result.mcp });
      for (const name of result.mcp) services.add(name);
      if (services.size > 20) return [{ name: "MCP", ok: false, message: "任务与所选 Skill 合计最多声明 20 个 MCP 服务" }];
      for (const { name, available } of result.cli) {
        const ok = available === true;
        checks.push({ name: `CLI · ${name}`, ok, message: ok ? `Runner 找到了可执行文件 ${name}（未检查登录状态）` : `Runner 找不到可执行的 ${name}，请检查安装和 PATH` });
      }
      internalMcp = result.internalMcp === true;
    } catch {
      checks.push({ name: "Runner 依赖", ok: false, message: "无法核验依赖，请检查 Runner 版本、连接和所选 Skill 的依赖声明" });
    }
  }
  for (const id of services) {
    const name = `MCP · ${id}`;
    if (id === "codebridge-internal") {
      checks.push({ name, ok: internalMcp, message: internalMcp ? "内置 MCP 入口可读，已配置 ACP 注入（未实测连接）" : "无法确认当前 Agent 的内置 MCP 入口，请检查适配器及 Runner 安装" });
      continue;
    }
    // Registry approvals expose policy capabilities, not necessarily tools in this Agent session.
    let reason = "无法读取注册状态";
    if (registry) {
      try {
        const server = registry.getServer(id);
        if (!server) reason = "未注册";
        else if (server.enabled === false) reason = "未启用";
        else if (server.health.status === "unavailable") reason = "上次连接失败";
        else if (server.health.status !== "healthy" || !server.health.checkedAt || server.health.checkedAt < server.updatedAt) reason = "连接状态未知";
        else if (!registry.listCandidates(id).some(tool => tool.status === "accepted")) reason = "没有已批准的工具";
        else reason = "已有工具获批，但无法确认当前 Agent 能访问";
      } catch {
        reason = "注册或工具状态未知";
      }
    }
    checks.push({ name, ok: false, message: `MCP ${id} ${reason}，请核对服务和 Agent 配置` });
  }
  return checks;
}
