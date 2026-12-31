import type { RehearsalMessage } from "./bridge.js";
import { extractMessageText } from "./feishu-quoted-message.js";
import { groupPostUuid } from "./group-post-reply.js";

type NativeMessage = {
  message_id?:string; chat_id?:string; create_time?:string; sender?:{id?:string;sender_type?:string};
  thread_id?:string; parent_id?:string; root_id?:string; msg_type?:string; body?:{content?:string};
  mentions?:Array<{key?:string;name?:string;id?:string}>; deleted?:boolean; updated?:boolean;
};

export function normalizeRehearsalMessages(chat:string, botId:string|undefined, rows:NativeMessage[]) {
  const messages: RehearsalMessage[] = [];
  for (const item of rows) {
    if (item.deleted || item.chat_id !== chat || !item.message_id || !item.sender?.id ||
        !item.create_time || !Number.isSafeInteger(Number(item.create_time))) continue;
    const type = item.msg_type ?? "unknown";
    const raw = item.body?.content ?? "";
    if (item.sender.sender_type === "user" && (type === "post" || type === "text") && !raw)
      throw Error("无法核实飞书正文");
    const mentions = item.mentions ?? [];
    let display = raw;
    if (type === "post" && botId && raw) {
      // Preserve human names even when the display name matches the bot.
      const post = JSON.parse(raw, (_key, node) => {
        if (node?.tag !== "at" || !node.user_id) return node;
        const id = mentions.find(m => m.key === node.user_id)?.id ?? node.user_id;
        if (id !== botId) return node;
        return { tag:"text", text:"" };
      });
      display = JSON.stringify(post);
    }
    const attachments: RehearsalMessage["attachments"] = [];
    if (["image","file","audio","media","post"].includes(type)) {
      const collect = (value:unknown,depth=0):void => {
        if (!value || typeof value!=="object" || depth>8 || attachments.length>=10) return;
        if (Array.isArray(value)) {
          for (const child of value) collect(child,depth+1);
          return;
        }
        const record = value as Record<string,unknown>;
        if (record.image_key || record.file_key) {
          attachments.push({ type:record.image_key ? "image" : type,
            name:typeof record.file_name==="string" ? record.file_name.slice(0,128) : undefined,
            size:typeof record.file_size==="number" ? record.file_size : undefined });
        }
        for (const child of Object.values(record)) collect(child,depth+1);
      };
      try { collect(JSON.parse(raw)); } catch { if (type!=="post") attachments.push({type}); }
    }
    let text = display && ["text","post"].includes(type) ? extractMessageText(type,display) : "["+type+"]";
    for (const mention of mentions) {
      if (!mention.key) continue;
      text=text.split(mention.key).join(mention.id===botId ? "" : "@"+(mention.name??""));
    }
    messages.push({
      id:item.message_id,chat,sender:item.sender.id,kind:item.sender.sender_type ?? "unknown",
      time:Number(item.create_time),type,threadId:item.thread_id ?? null,
      rootId:item.root_id || undefined,parentId:item.parent_id || undefined,
      mentions:mentions.map(m=>m.id ?? ""),updated:!!item.updated,attachments,bodyHash:groupPostUuid(raw),
      text:text.trim().slice(0,2000),
    });
  }
  return messages;
}
