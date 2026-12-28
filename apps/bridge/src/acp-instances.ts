import { isBotChannel } from "@codebridge/core";
import type { SessionTurnMessage } from "@codebridge/work-items";
import type { AcpInstanceInfo, AppConfig, RunRequest } from "@codebridge/core";
import type { AgentProfile } from "@codebridge/session-catalog";
import type { RunnerClient } from "@codebridge/runner-client";

/** A projection of Runner's approved instances. Do not persist commands in legacy backends. */
export class AcpInstances {
  private entries = new Map<string, AcpInstanceInfo>();
  private refreshing?: Promise<void>;

  constructor(private runner: Pick<RunnerClient, "listAcpInstances" | "probeAcpInstance">,
    private config: () => AppConfig) {}

  get(id: string) { return this.entries.get(id); }

  refresh(): Promise<void> {
    if (!this.refreshing) {
      this.refreshing = this.runner.listAcpInstances().then(items => {
        const rows = new Map<string, AcpInstanceInfo>();
        for (const item of items) {
          if (!/^acp-[a-z0-9][a-z0-9_-]{0,47}$/.test(item.agentId) ||
            Object.hasOwn(this.config().backends, item.agentId) || rows.has(item.agentId))
            throw Error("ACP 实例标识重复或与现有配置冲突");
          rows.set(item.agentId, item);
        }
        this.entries = rows;
      }).catch(error => {
        this.entries.clear();
        throw error;
      }).finally(() => { this.refreshing = undefined; });
    }
    return this.refreshing;
  }

  async probe(id: string) {
    const instance = this.get(id);
    if (!instance?.enabled) throw Error("实例未登记或已停用");
    try {
      const result = await this.runner.probeAcpInstance(id, instance.revision);
      if (result.agentId !== id || result.revision !== instance.revision)
        throw Error("实例配置已变化，请重新检测");
    } finally {
      await this.refresh();
    }
    if (this.get(id)?.revision !== instance.revision) throw Error("实例已变更");
  }

  list(): AgentProfile[] {
    return Array.from(this.entries.values(), instance => {
      const ready = instance.enabled && instance.status === "ready";
      return {
        agentId: instance.agentId, displayName: instance.displayName,
        adapter: "acp", status: ready ? "healthy" : "needs_setup",
        models: instance.models ?? [], sessionFeatures: ready ? instance.features : [],
        capabilities: ready ? ["session", "workspace", "run"] : [],
        setup: {
          installation: "installed",
          configuration: ready ? "configured" : "unknown",
          runtime: ready ? "healthy" : "not_started",
          canCreateSession: ready,
          canSelectDefault: ready,
          ...(!ready && { diagnostic: {
            code: "acp_" + instance.status, stage: "detect",
            message: instance.status === "disabled" ? "已停用" :
              instance.status === "changed" ? "启动配置已变化，请在本机重新批准" :
                instance.status === "failed" ? "握手失败，请在本机检查登录与启动设置" : "已登记，请检测协议连接",
          } }),
        },
      };
    });
  }
}

/** Re-check the identity frozen at admission. A removed profile never inherits the default. */
export function resolveAcpRequest(input: {
  instances: AcpInstances;
  config: AppConfig;
  backendId: string;
  cwd: string;
  sessionId?: string | null;
  turn?: Pick<SessionTurnMessage, "actorRef" | "acpRevision" | "replyContext">;
  isHostOwner: (id: string) => boolean;
  telegramConversation?: string;
}): RunRequest["acpInstance"] {
  const { instances, config, backendId, cwd, sessionId, turn, isHostOwner } = input;
  const instance = instances.get(backendId);
  if (!turn?.acpRevision && !instance) {
    if (!Object.hasOwn(config.backends,backendId)) throw Error("原 Agent 已不可用，请重新选择");
    return undefined;
  }
  const actor = turn?.actorRef;
  if (!turn || !actor || !instance || !instanceAvailable(instance, cwd) || turn.acpRevision !== instance.revision ||
      !sessionId || turn.replyContext || !actor.id || actor.id === "unknown") throw Error("ACP 实例、权限或项目已变化，请重新核对");
  switch (actor.channel) {
    case "web": if (actor.id==="local") break; throw Error("不支持此工作来源");
    case "feishu": if (isHostOwner(actor.id)) break; throw Error("当前飞书用户无权使用此实例");
    case "telegram": {
      const tg=config.telegram;
      if(input.telegramConversation?.split("|")[0]!=="telegram:"+actor.id || !tg?.admins?.includes(actor.id)
        || (tg.allowedUsers?.length && !tg.allowedUsers.includes(actor.id))
        || (tg.allowedChats?.length && !tg.allowedChats.includes(actor.id))) throw Error("当前 Telegram 身份无权使用此实例");
      break;
    }
    case "slack": break; // Native binding and fresh membership are revalidated by SlackService.
    default: if (!isBotChannel(actor.channel)) throw Error("未知请求来源");
  }
  return {revision:instance.revision,actor:actor.channel+":"+actor.id,sessionId};
}

export function instanceAvailable(item: AcpInstanceInfo, cwd: string | null | undefined) {
  return item.enabled && item.status === "ready" && item.cwd === cwd;
}
