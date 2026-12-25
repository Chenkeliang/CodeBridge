import type { AppConfig } from "@codebridge/core";
import type { LarkChannel } from "@larksuiteoapi/node-sdk";

const windowMs = 10 * 60_000;
const maxGroups = 8;
const maxPages = 2;
const pageSize = 50;

function allowedGroups(config: AppConfig): string[] {
  if (!config.interaction?.checkMissed) return [];
  const monitor = config.feishu.alertMonitor;
  const groups = new Set([
    ...(monitor?.enabled === false ? [] : monitor?.groups.filter(g => g.enabled !== false) ?? []),
    ...config.access?.groupPolicies ?? [],
    ...config.access?.feishuGrants ?? [],
  ].map(g => g.chatId));
  const policy = config.feishu.policy?.groupAllowlist, chats = config.access?.allowedChats;
  return [...groups].filter(chat => /^oc_\w+$/.test(chat) && (!policy?.length || policy.includes(chat)) &&
    (!chats?.length || chats.includes(chat)));
}

/** Read-only, in memory. An observed mention never becomes a submitted user message. */
export class MissedMentions {
  private gap?: { start: number; chats: string[]; checking: boolean };
  private readonly received = new Set<string>();
  private readonly missing = new Map<string, { chat: string; time: number }>();
  private warnings: Array<{ chat?: string; message: string }> = [];

  reset(): void {
    this.gap = undefined;
    this.warnings = [];
    this.received.clear();
    this.missing.clear();
  }

  receivedMessage(chat: string, id: string): void {
    const key = `${chat}|${id}`;
    this.missing.delete(key);
    if (this.gap?.chats.includes(chat) && this.received.size < 1000) this.received.add(key);
  }

  reconnecting(config: AppConfig): void {
    const chats = allowedGroups(config);
    if (!chats.length) return;
    this.gap = { start: this.gap?.start ?? Date.now(), chats, checking: false };
  }

  async reconnected(options: {
    channel: Pick<LarkChannel, "botIdentity" | "rawClient">;
    current: () => AppConfig | undefined;
    handled: (chat: string, id: string) => Promise<boolean>;
  }): Promise<void> {
    const gap = this.gap;
    if (!gap || gap.checking) return;
    gap.checking = true;
    const end = Date.now(), start = Math.max(end - windowMs, gap.start);
    const warnings: typeof this.warnings = [];
    const active = (chat: string) => {
      const config = options.current();
      return gap === this.gap && !!config && allowedGroups(config).includes(chat);
    };
    try {
      const bot = options.channel.botIdentity?.openId;
      if (!bot || !/^ou_\w+$/.test(bot)) {
        warnings.push({ message: "无法核实飞书机器人身份，未检查断线期间的 @ 消息。请在飞书中核对。" });
        return;
      }
      if (start > gap.start || gap.chats.length > maxGroups) {
        warnings.push({ message: "飞书重连核对仅覆盖最近 10 分钟内的前 8 个已纳管群。请在飞书中核对其余消息。" });
      }
      for (const chat of gap.chats.slice(0, maxGroups)) {
        let token: string | undefined;
        const seen = new Set<string>();
        try {
          for (let page = 0; page < maxPages; page++) {
            if (!active(chat)) break;
            const result = await options.channel.rawClient.im.v1.message.list({ params: {
              container_id_type: "chat", container_id: chat, sort_type: "ByCreateTimeDesc",
              start_time: String(Math.floor(start / 1000)), end_time: String(Math.floor(end / 1000) + 1),
              page_size: pageSize, page_token: token,
            } });
            if (!active(chat)) break;
            if (result.code !== 0 || !result.data) throw new Error("history_unavailable");
            for (const item of result.data.items?.slice(0, pageSize) ?? []) {
              const id = item.message_id, time = Number(item.create_time);
              if (!id || seen.has(id) || item.deleted || item.chat_id !== chat || !Number.isSafeInteger(time) ||
                  time < start || time > end || item.sender?.sender_type !== "user" ||
                  !/^ou_\w+$/.test(item.sender.id) || item.sender.id === bot ||
                  !item.mentions?.some(m => m.id_type === "open_id" && m.id === bot)) continue;
              seen.add(id);
              const key = `${chat}|${id}`;
              if (!active(chat)) break;
              if (this.received.has(key) || await options.handled(chat, id)) continue;
              if (active(chat) && !this.received.has(key)) this.missing.set(key, { chat, time });
            }
            if (!result.data.has_more) break;
            if (!result.data.page_token || result.data.page_token === token || page + 1 === maxPages) {
              warnings.push({ chat, message: `飞书群 ${chat} 的历史消息未读完，请在群内核对断线期间的 @ 消息。` });
              break;
            }
            token = result.data.page_token;
          }
        } catch {
          if (active(chat)) warnings.push({ chat, message: `飞书群 ${chat} 的断线消息核对失败，请检查群历史读取权限和网络。` });
        }
      }
    } catch {
      warnings.push({ message: "飞书断线消息核对未完成，请到原群核对。" });
    } finally {
      if (gap === this.gap) {
        const limit = maxGroups * maxPages * pageSize;
        while (this.missing.size > limit) this.missing.delete(this.missing.keys().next().value!);
        this.warnings = warnings;
        this.gap = undefined;
        this.received.clear();
      }
    }
  }

  issues(config: AppConfig): string[] {
    const chats = allowedGroups(config);
    if (!chats.length) return [];
    const issues = this.warnings.filter(w => !w.chat || chats.includes(w.chat)).map(w => w.message);
    for (const chat of chats.slice(0, maxGroups)) {
      const times = [...this.missing.values()].filter(item => item.chat === chat).map(item => item.time);
      if (!times.length) continue;
      const first = new Date(Math.min(...times)).toLocaleString("zh-CN", { hour12: false });
      issues.push(`飞书群 ${chat} 疑似漏收 ${times.length} 条 @ 消息，最早一条在 ${first}。请到原群核对，未自动执行或回复。`);
    }
    return issues;
  }
}
