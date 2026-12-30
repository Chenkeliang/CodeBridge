import { createHash } from "node:crypto";
import { alertRecovery, limits } from "@codebridge/core/coordination";
import type { FeishuMessage } from "@codebridge/channel-feishu";

export type Reason = keyof typeof alertRecovery | "unknown";
export const explanations: Record<Reason,string> = {
  transient:"飞书连接暂时中断，未能核对原话。",
  throttled:"飞书限制了原消息读取频率。",
  forbidden:"机器人无权读取原消息。请管理员核对该群的消息读取权限。",
  withdrawn:"原消息已撤回，之前的请求已失效。",
  changed:"原消息已修改，之前的请求已失效。",
  mismatch:"原消息的来源、话题或格式不符，无法用作授权。",
  unavailable:"飞书暂未返回这条消息。",
  unknown:"无法确认原消息的读取结果，请检查飞书连接。",
};
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// The webhook and GET may order JSON keys differently or wrap a post in a locale.
// Keep text, links, order, attributes and every native mention identity significant.
export function originalDigest(message: FeishuMessage) {
  type Mention={key?:string;id?:string|{open_id?:string};open_id?:string};
  const raw=message.raw as {message?:{content?:unknown;mentions?:Mention[];message_type?:string};
    body?:{content?:unknown};mentions?:Mention[];msg_type?:string}|undefined;
  const body=raw?.message?.content??raw?.body?.content;
  if(typeof body!=="string" || !body.trim())return;
  const mentions=raw?.message?.mentions??raw?.mentions??[];
  if(!Array.isArray(mentions))return;
  const ids=new Map<string,string>();
  for(const m of mentions){
    const id=typeof m?.id==="string"?m.id:m?.id?.open_id??m?.open_id;
    if(!m?.key || !id || !/^ou_[\w-]+$/.test(id) || ids.has(m.key))return;
    ids.set(m.key,id);
  }
  function canonical(value:unknown):unknown {
    if(typeof value==="string")return value.replace(/\r\n/g,"\n");
    if(Array.isArray(value))return value.map(canonical);
    if(!value || typeof value!=="object")return value;
    const obj=value as Record<string,unknown>;
    return Object.fromEntries(Object.keys(obj).sort().map(k=>[k,canonical(obj[k])]));
  }
  try {
    let parsed=JSON.parse(body);
    if(!parsed || typeof parsed!=="object" || Array.isArray(parsed))return;
    const keys=Object.keys(parsed);
    if(keys.length===1 && /^[a-z]{2}_[a-z]{2}$/i.test(keys[0]!) && Array.isArray(parsed[keys[0]!]?.content))
      parsed=parsed[keys[0]!];
    const type=raw?.message?.message_type??raw?.msg_type??message.rawContentType??(Array.isArray(parsed.content)?"post":"text");
    if(type==="text" ? typeof parsed.text!=="string" : type!=="post" || !Array.isArray(parsed.content))return;
    return digest([type,canonical(parsed),[...ids].sort(([a],[b])=>a.localeCompare(b))]);
  } catch {return;}
}

function readFailure(error: unknown): {reason: Reason; delay?: number} {
  const e = error as {code?: string|number; status?:number; data?:{code?:number}; response?:{status?:number;data?:{code?:number};headers?:Record<string,string>}};
  const status = e?.response?.status ?? e?.status;
  const code=e?.response?.data?.code ?? e?.data?.code ?? e?.code;
  if (status === 403 || status === 401 || code === 99991672 || code===99991401 || code === 230027 || code===230002) return {reason:"forbidden"};
  if (status === 410 || code === "withdrawn" || code===230011) return {reason:"withdrawn"};
  if (e?.code === "changed" || e?.code === "mismatch") return {reason:e.code};
  const limited = status === 429 || code === 99991400 || code===230020;
  if (limited || [408,500,502,503,504].includes(status ?? 0) ||
      ["ETIMEDOUT","ECONNABORTED","ECONNRESET","EAI_AGAIN","EPIPE","ENETUNREACH"].includes(String(e?.code))) {
    const header=e?.response?.headers?.["retry-after"];
    return { reason:limited ? "throttled":"transient", delay: !header ? 0 : /^\d+$/.test(header)
      ? Number(header)*1000 : Date.parse(header)-Date.now() };
  }
  return {reason:"unknown"};
}

export type ExpectedInput = {
  actorId:string; messageId:string; topicId:string; nativeRoot?:string; chatId:string; body?:string; content?:string;
};
export async function checkOriginal(expected: ExpectedInput, read:()=>Promise<FeishuMessage|undefined>,
  wait:(ms:number)=>Promise<void> = ms=>new Promise(resolve=>setTimeout(resolve,ms))) {
  const deadline = Date.now() + 5_000;
  for(let attempts=1;;attempts++) {
    let m:FeishuMessage|undefined;
    try { m=await read(); }
    catch (error) {
      const {reason,delay}=readFailure(error);
      const backoff=Math.max(delay??0,250*attempts);
      if(reason!=="unknown" && alertRecovery[reason].retry && attempts<limits.sourceReadAttempts) {
        if (!(Date.now()+backoff<deadline)) return {reason, attempts, deferred:true};
        await wait(backoff);
        if (Date.now()>=deadline) return {reason, attempts, deferred:true};
        continue;
      }
      return {reason, attempts};
    }
    if(!m) return {reason:"unavailable" as const,attempts};
    const raw=m.raw as {deleted?:boolean; updated?:boolean; root_id?:string; msg_type?:string}|undefined;
    if(raw?.deleted) return {reason:"withdrawn" as const,attempts};
    if(m.senderId!==expected.actorId || m.chatId!==expected.chatId || m.chatType!=="group" ||
        m.messageId!==expected.messageId || (m.senderKind && m.senderKind!=="user") ||
        (raw?.msg_type && !["text","post"].includes(raw.msg_type)) ||
        (expected.body && !raw?.root_id && !m.rootId) ||
        (raw?.root_id && raw.root_id!==(expected.nativeRoot??expected.topicId)) ||
        (m.rootId && m.rootId!==(expected.nativeRoot??expected.topicId)))
      return {reason:"mismatch" as const,attempts};
    if(raw?.updated || !m.content.trim() || (expected.body ? originalDigest(m)!==expected.body : m.content!==expected.content))
      return {reason:"changed" as const,attempts};
    return {native:m,attempts};
  }
}
