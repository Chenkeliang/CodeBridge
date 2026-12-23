import { createLarkChannel, LoggerLevel } from "@larksuiteoapi/node-sdk";
import type { AppConfig } from "@codebridge/core";
import { feishuHttpClient } from "./feishu-http.js";
import { redactingLogger } from "./redacting-logger.js";

type State = "PASS" | "FAIL" | "WARN" | "UNKNOWN";
export interface GroupCheck {
  name: string;
  status: State;
  hint: string;
}
export async function probeGroupAccess(
  config: AppConfig,
  options: {
    live?: boolean;
    chat?: string;
    message?: string;
    connected?: boolean;
    events?: string[];
    requiresPrivate?: boolean;
  } = {},
) {
  const f = config.feishu;
  const checks: GroupCheck[] = [];
  const add = (name: string, status: State, hint: string) => checks.push({ name, status, hint });
  const ready = !!f.appId && !!f.appSecret && f.appId !== "cli_placeholder";
  const client =
    options.live && ready
      ? createLarkChannel({
          appId: f.appId,
          appSecret: f.appSecret,
          domain: f.domain,
          loggerLevel: LoggerLevel.error,
          logger: redactingLogger(() => [f.appSecret]),
          httpInstance: feishuHttpClient(),
        }).rawClient
      : undefined;
  const test = async (fn: () => Promise<boolean>): Promise<State> => {
    try {
      return (await fn()) ? "PASS" : "FAIL";
    } catch (error) {
      const status = (error as { response?: { status?: number } })?.response?.status;
      if (status === 401 || status === 403) return "FAIL";
      return "UNKNOWN";
    }
  };
  let bot: State = ready ? "UNKNOWN" : "FAIL";
  if (client) {
    bot = await test(async () => {
      const r = await client.request<{ code: number; bot?: { open_id?: string } }>({
        method: "GET",
        url: "/open-apis/bot/v3/info",
        timeout: 5000,
      });
      return r.code === 0 && !!r.bot?.open_id;
    });
    if (bot === "PASS" && !options.connected) bot = "WARN";
  }
  add("identity", bot, "检查应用凭据、机器人身份和 Bridge 长连接。");
  const chat = options.chat;
  const message = options.message;
  const permitted =
    chat &&
    /^oc_\w+$/.test(chat) &&
    [config.access?.allowedChats, f.policy?.groupAllowlist].every((xs) => !xs?.length || xs.includes(chat));
  add(
    "members",
    client && chat && permitted
      ? await test(async () => {
          const r = await client.im.v1.chatMembers.get({
            path: { chat_id: chat },
            params: { member_id_type: "open_id", page_size: 1 },
          });
          return r.code === 0 && Array.isArray(r.data?.items);
        })
      : chat && !permitted
        ? "FAIL"
        : "UNKNOWN",
    "使用 --probe-chat 指定允许的测试群，检查 im:chat.members:read 权限。",
  );
  add(
    "source",
    client && permitted && message && /^om_\w+$/.test(message)
      ? await test(async () => {
          const r = await client.im.v1.message.get({ path: { message_id: message } });
          return (
            r.code === 0 &&
            !!r.data?.items?.some((x) => x.chat_id === chat && x.message_id === message && !x.deleted)
          );
        })
      : "UNKNOWN",
    "使用 --probe-message 指定测试群消息，检查 im:message:readonly 权限。",
  );
  const seen = new Set(options.events);
  add(
    "privateDelivery",
    seen.has("privateDelivery") ? "WARN" : "UNKNOWN",
    (options.requiresPrivate ? "有能力需要私聊确认。" : "") +
      (seen.has("privateDelivery")
        ? "近一天有私聊送达记录，无法保证其他确认人可达。"
        : "请核对 im:message:send_as_bot 及确认人的可达性。自检不发消息。"),
  );
  const missing = ["im.chat.member.user.deleted_v1", "card.action.trigger"].filter((x) => !seen.has(x));
  add(
    "subscriptions",
    missing.length ? "UNKNOWN" : "WARN",
    missing.length
      ? "近一天未观察到 " + missing.join("、") + "，请核对订阅并用测试群验证。"
      : "近一天已观察到两种回调，请在飞书后台核对当前订阅。",
  );
  return checks;
}
