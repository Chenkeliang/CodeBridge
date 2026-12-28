import type { AgentEvent, ChannelSessionEvent } from "@codebridge/core";
import { createChannelStreamProjector } from "@codebridge/router";

export type SlackIdentity = { team: string; bot: string; user: string };
export type SlackMessage = {
  event: string;
  dm: string;
  user: string;
  ts: string;
  /** Other transports keep the native message ID in ts and supply this separately. */
  createdAt?: number;
  /** Private reply handle. Never use for session selection or forward to a model. */
  replyToken?: string;
  thread?: string;
  text: string;
};

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function id(value: unknown, format: RegExp): value is string {
  return typeof value === "string" && format.test(value);
}
function timestamp(value: unknown): value is string {
  return id(value, /^\d{10,11}\.\d{6}$/);
}

/** Authenticate using the trusted Socket and installed bot. The authorization is not the sender. */
export function parseSlackMessage(body: unknown, identity: SlackIdentity, app: string): SlackMessage | undefined {
  if (!record(body) || body.type !== "event_callback" || body.api_app_id !== app ||
      body.team_id !== identity.team || body.is_ext_shared_channel === true ||
      !id(body.event_id, /^Ev[A-Za-z0-9]{1,100}$/) || !Array.isArray(body.authorizations) ||
      !body.authorizations.some(a => record(a) && a.is_bot === true && a.user_id === identity.user &&
        a.team_id === identity.team && !a.is_enterprise_install)) return;
  const e = body.event;
  if (!record(e) || e.type !== "message" || e.channel_type !== "im" ||
      !id(e.channel, /^D[A-Z0-9]+$/) || !id(e.user, /^[UW][A-Z0-9]+$/) || e.user === identity.user ||
      (e.team !== undefined && e.team !== identity.team) || (e.user_team !== undefined && e.user_team !== identity.team) ||
      ["subtype","bot_id","app_id","bot_profile","edited","hidden","files","attachments","message","previous_message",
        "forwarded_message","metadata"].some(k => k in e) ||
      typeof e.text !== "string" || !e.text.trim() || e.text.length > 40_000 || !timestamp(e.ts) ||
      (e.thread_ts !== undefined && !timestamp(e.thread_ts))) return;
  return { event: body.event_id, dm: e.channel, user: e.user, ts: e.ts, thread: e.thread_ts, text: e.text };
}

async function api(fetchImpl: typeof fetch, token: string, method: string, data: Record<string,string> = {}) {
  // Never surface HTTP bodies, tokens, Socket URLs or fetch errors to callers.
  try {
    const res = await fetchImpl(`https://slack.com/api/${method}`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(data).toString(),
    });
    const json: unknown = await res.json();
    if (res.ok && record(json) && json.ok === true) return { json, scopes: res.headers.get("x-oauth-scopes") };
  } catch {
    throw Error("Slack 接口未能确认，请检查联网与授权。");
  }
  throw Error("Slack 拒绝请求，请核实应用身份、权限和工作区。");
}

export async function verifySlackBot(botToken: string, fetchImpl: typeof fetch = fetch): Promise<SlackIdentity> {
  if (!/^xoxb-[A-Za-z0-9_-]+$/.test(botToken)) throw Error("请使用 Slack 机器人令牌。");
  const {json, scopes} = await api(fetchImpl, botToken, "auth.test");
  if (!id(json.team_id, /^T[A-Z0-9]+$/) || !id(json.bot_id, /^B[A-Z0-9]+$/) ||
      !id(json.user_id, /^[UW][A-Z0-9]+$/) || json.is_enterprise_install === true) {
    throw Error("Slack 机器人身份不完整，仅支持单工作区安装。");
  }
  if (scopes !== null && !["im:history","chat:write","users:read"].every(s => scopes.split(/,\s*/).includes(s))) {
    throw Error("请为机器人启用 im:history、chat:write 和 users:read。");
  }
  return { team: json.team_id, bot: json.bot_id, user: json.user_id };
}

/** Some bot profiles don't expose api_app_id. A matching installation event must then prove the pair. */
export async function checkInstallation(fetchImpl: typeof fetch, token: string, identity: SlackIdentity, app: string) {
  const { json } = await api(fetchImpl, token, "users.info", {user:identity.user});
  const user = json.user;
  if (!record(user) || user.id!==identity.user || user.team_id!==identity.team ||
      user.is_bot!==true || user.deleted!==false || !record(user.profile) ||
      (user.profile.bot_id!==undefined && user.profile.bot_id!==identity.bot) ||
      (user.profile.api_app_id!==undefined && user.profile.api_app_id!==app)) {
    throw Error("无法确认 Slack 机器人所属应用。");
  }
  return user.profile.api_app_id===app;
}

export async function socketAddress(fetchImpl: typeof fetch, token: string, app: string) {
  if (!/^xapp-[A-Za-z0-9_-]+$/.test(token)) throw Error("请使用 Slack 应用级令牌。");
  const { json } = await api(fetchImpl, token, "apps.connections.open");
  const url = typeof json.url === "string" && URL.canParse(json.url) ? new URL(json.url) : null;
  if (!url || url.protocol !== "wss:" || url.port || url.username || url.password || url.hash ||
      !/^wss(?:-[a-z0-9-]+)?\.slack\.com$/.test(url.hostname) ||
      (url.searchParams.has("app_id") && url.searchParams.get("app_id") !== app)) {
    throw Error("无法确认 Slack Socket 连接来源。");
  }
  return url.href;
}

export async function slackUser(fetchImpl: typeof fetch, token: string, team: string, user: string) {
  const { json } = await api(fetchImpl, token, "users.info", { user });
  const u = json.user;
  if (!record(u) || u.team_id !== team || u.id !== user || u.deleted !== false || u.is_bot !== false ||
      u.is_app_user !== false || u.is_stranger || u.is_restricted || u.is_ultra_restricted ||
      u.id === "USLACKBOT") return;
  const name = record(u.profile) && u.profile.display_name || u.real_name || u.name;
  return typeof name === "string" && name.trim() ? name.trim().slice(0,100) : user;
}

export type PostResult =
  | {state:"sent"; ts:string}
  | {state:"throttled"; delay:number}
  | {state:"unknown" | "rejected"};

export async function postSlackText(fetchImpl: typeof fetch, token: string, dm: string,
  thread: string | undefined, text: string): Promise<PostResult> {
  try {
    const res = await fetchImpl("https://slack.com/api/chat.postMessage", {
      method:"POST", redirect:"error", signal:AbortSignal.timeout(12_000),
      headers:{ authorization:`Bearer ${token}`, "content-type":"application/json; charset=utf-8" },
      body:JSON.stringify({channel:dm, thread_ts:thread, text, mrkdwn:false, parse:"none",
        link_names:false, unfurl_links:false, unfurl_media:false}),
    });
    if (res.status === 429) {
      const seconds = Number(res.headers.get("retry-after"));
      return {state:"throttled", delay:Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1000 : 60_000};
    }
    const body: unknown = await res.json();
    if (!record(body) || res.status >= 500) return {state:"unknown"};
    if (body.ok === false && ["not_authed","invalid_auth","token_revoked","missing_scope","channel_not_found",
      "is_archived","not_in_channel","msg_too_long","invalid_arguments"].includes(String(body.error))) {
      return {state:"rejected"};
    }
    const sentThread = record(body.message) ? body.message.thread_ts : undefined;
    if (!res.ok || body.ok !== true || body.channel !== dm || !timestamp(body.ts) ||
        (thread !== undefined && sentThread !== thread) || (thread === undefined && sentThread && sentThread !== body.ts)) {
      return {state:"unknown"};
    }
    return {state:"sent",ts:body.ts};
  } catch {
    // A transport error after a POST never proves that the message was not sent.
    return {state:"unknown"};
  }
}

export function slackReply(events: ChannelSessionEvent[], runId: string, secrets: string[],
  format: "slack" | "text" | "discord" | "wecom" | "weixin" = "slack") {
  const projector = createChannelStreamProjector({showThinking:false,emptyFinalText:"本次运行没有可显示的回复。"});
  for (const event of events) {
    if (event.runId !== runId) continue;
    if (event.type === "RUN_FAILED") return ["本次运行失败，请在工作台查看。"];
    if (event.type === "RUN_CANCELLED") return ["本次运行已取消。"];
    if (event.type === "RUN_INTERRUPTED") return ["本次运行中断，请在工作台核实后再继续。"];
    if (event.type === "RUN_SUCCEEDED") {
      const text = projector.snapshot().finalText;
      if (secrets.some(s => text.includes(s)) || /(?:CB-PAIR-|x(?:app|ox[a-z])-[A-Za-z0-9_-]+|wss:\/\/|Bearer\s+\S+)/i.test(text)) {
        return ["回复含有敏感信息，已停止发送。请在工作台查看。"];
      }
      const parts: string[] = [];
      let part = "";
      const max = format === "discord" || format === "weixin" ? 1900 : 3500;
      let size = 0;
      for (const ch of text) {
        const piece = format !== "slack" ? ch
          : ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch;
        const cost = format === "wecom" || format === "weixin" ? Buffer.byteLength(piece) : piece.length;
        if (size + cost > max) { parts.push(part); part = ""; size = 0; }
        size += cost;
        part += piece;
      }
      if (part) parts.push(part);
      return parts;
    }
    const delta = event.payload.event;
    if (event.type === "AGENT_EVENT" && record(delta) && delta.type === "text_delta" &&
        typeof delta.text === "string" && (delta.phase === undefined || delta.phase === "final_answer")) {
      projector.apply(delta as AgentEvent);
    }
  }
  return [];
}
