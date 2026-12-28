import { z } from "zod";

// IDs are local durable addresses, never platform user identifiers or display names.
export const BOT_PROVIDERS = ["feishu","telegram","slack","wecom","dingtalk","discord","weixin"] as const;
export type BotProvider = typeof BOT_PROVIDERS[number];
export type BotChannel = `bot-${BotProvider}-${string}`;
export const botIdPattern = /^[a-z][a-z0-9-]{0,30}$/;
export function botChannel(provider: BotProvider, id: string): BotChannel {
  if (!BOT_PROVIDERS.includes(provider) || !botIdPattern.test(id)) throw Error("invalid_bot_account");
  return `bot-${provider}-${id}`;
}
export function isBotChannel(value:unknown): value is BotChannel {
  if (typeof value !== "string" || !value.startsWith("bot-")) return false;
  return BOT_PROVIDERS.some(p=>value.startsWith("bot-"+p+"-") && botIdPattern.test(value.slice(p.length+5)));
}
export function isPairedChannel(value: unknown): value is "slack"|BotChannel {
  return value === "slack" || isBotChannel(value);
}

export const botApplicationIds: Record<BotProvider,RegExp> = {
  feishu:/^cli_[a-zA-Z0-9_]{1,64}$/,
  telegram:/^[1-9]\d{4,18}$/,
  slack:/^A[A-Z0-9]{2,30}$/,
  wecom:/^[A-Za-z0-9_-]{3,128}$/,
  weixin:/^[a-zA-Z0-9._-]{1,110}@im\.bot$/,
  dingtalk:/^[A-Za-z0-9_-]{3,128}$/,
  discord:/^[1-9]\d{14,20}$/,
};
const clean = z.string().trim().min(1).regex(/^[^\x00-\x1f\x7f]+$/);
export const BotProfileSchema = z.object({
  id:z.string().regex(botIdPattern),
  name:clean.max(48),
  provider:z.enum(BOT_PROVIDERS),
  appId:clean.max(128),
  teamId:z.string().regex(/^T[A-Z0-9]{2,30}$/).optional(),
  agentId:z.string().regex(/^[a-z][a-z0-9_-]{0,60}$/),
  cwd:clean.max(4096).startsWith("/"),
}).strict();

export function botEnvironment(id:string, field:"credential"|"appToken") {
  return "env:CODEBRIDGE_BOT_"+id.toUpperCase().replaceAll("-","_")+(field==="appToken"?"_APP_TOKEN":"_SECRET");
}
const ref=z.string().regex(/^(?:env:CODEBRIDGE_BOT_[A-Z0-9_]+|keychain:codebridge\.[a-zA-Z0-9._-]{1,160})$/);
export const BotAccountSchema = BotProfileSchema.extend({
  weixinUserId:z.string().regex(/^[a-zA-Z0-9._-]{1,116}@im\.wechat$/).optional(),
  agentRevision:z.string().regex(/^[a-f0-9]{64}$/),
  enabled:z.boolean().default(false),
  credentialRef:ref,
  appTokenRef:ref.optional(),
}).superRefine((b,ctx)=>{
  if (!botApplicationIds[b.provider].test(b.appId) || (b.provider==="weixin")!==!!b.weixinUserId ||
      (b.provider==="slack" ? !b.appTokenRef || !b.teamId : !!b.appTokenRef || !!b.teamId))
    ctx.addIssue({code:"custom",message:"Invalid bot application identity or credentials"});
  for (const field of ["credential","appToken"] as const) {
    const value=b[`${field}Ref`];
    if (value?.startsWith("env:") && value!==botEnvironment(b.id,field))
      ctx.addIssue({code:"custom",message:"A bot may only reference its own environment"});
  }
});
export type BotAccount=z.infer<typeof BotAccountSchema>;
export const BotAccountsSchema=z.array(BotAccountSchema).max(32).refine(items=>
  new Set(items.map(b=>b.id)).size===items.length &&
  new Set(items.map(b=>b.provider+":"+b.appId)).size===items.length,
  "Duplicate bot address or application");

export function primaryBotConflict(b:Pick<BotAccount,"provider"|"appId">, config:{
  feishu:{appId?:string}; telegram?:{botToken:string}; slack?:{appId:string};
}) {
  return (b.provider==="feishu" && b.appId===config.feishu.appId) ||
    (b.provider==="telegram" && b.appId===config.telegram?.botToken?.split(":")[0]) ||
    (b.provider==="slack" && b.appId===config.slack?.appId);
}
