import { asTime, jsonApi, post, record, type PairedConfig, type PrivateMessage, type PrivateTransport,
  type TransportEvents } from "./direct-transport.js";

export function telegramMessage(update:unknown):PrivateMessage|undefined {
  if (!record(update) || !Number.isSafeInteger(update.update_id) || !record(update.message)) return;
  const m=update.message, user=m.from, chat=m.chat;
  if (!record(chat) || chat.type!=="private" || !record(user) || user.is_bot!==false ||
    !Number.isSafeInteger(user.id) || Number(user.id)<=0 || user.id!==chat.id ||
    !Number.isSafeInteger(m.message_id) || Number(m.message_id)<=0 || typeof m.text!=="string" ||
    m.forward_origin || m.forward_date || m.sender_chat || m.via_bot || m.sender_business_bot ||
    m.business_connection_id || m.edit_date || m.is_automatic_forward || m.message_thread_id ||
    !Number.isFinite(asTime(m.date))) return;
  return {event:String(update.update_id),user:String(user.id),dm:String(chat.id),ts:String(m.message_id),
    text:m.text,createdAt:asTime(m.date)};
}

export async function openTelegram(config:PairedConfig,events:TransportEvents,http=fetch):Promise<PrivateTransport> {
  const controller=new AbortController();
  const signal=AbortSignal.any([events.signal,controller.signal]);
  const token=config.botToken;
  if (!token || !/^\d+:[A-Za-z0-9_-]+$/.test(token) || token.split(":")[0]!==config.appId)
    throw Error("telegram_application_mismatch");
  const call=(method:string,data:object,ms?:number)=>jsonApi(http,
    "https://api.telegram.org/bot"+token+"/"+method,post(data),signal,ms);
  const read=async(method:string,data:object={},ms?:number)=>{
    const res=await call(method,data,ms);
    if (!res.ok || res.body.ok!==true) throw Error("telegram_request_failed");
    return res.body.result;
  };
  const me=await read("getMe");
  if (!record(me) || me.is_bot!==true || String(me.id)!==config.appId) throw Error("telegram_identity_mismatch");
  const hook=await read("getWebhookInfo");
  if (!record(hook) || hook.url!=="") throw Error("telegram_webhook_in_use");
  signal.throwIfAborted();
  let offset:number|undefined;
  async function poll() {
    while (!signal.aborted) {
      const page=await read("getUpdates",{offset,allowed_updates:["message"],limit:50,timeout:25},35_000);
      if (!Array.isArray(page) || signal.aborted) throw Error("telegram_poll_failed");
      for (const update of page) {
        if (!record(update) || !Number.isSafeInteger(update.update_id)) throw Error("telegram_sequence_missing");
        const message=telegramMessage(update);
        if (message) events.receive(message);
        // The following poll acknowledges only durably accepted or intentionally ignored input.
        offset=Math.max(offset??0,Number(update.update_id)+1);
      }
    }
  }
  const start=setTimeout(()=>void poll().catch(()=>{if (!signal.aborted) events.lost();}),0);
  return {
    identity:{bot:config.appId!},verified:true,format:"text",
    close(){clearTimeout(start); controller.abort();},
    async peer(user,dm) {
      if (dm!==user || !/^[1-9]\d+$/.test(user)) return;
      const chat=await read("getChat",{chat_id:Number(dm)});
      if (!record(chat) || String(chat.id)!==user || chat.type!=="private") return;
      return typeof chat.first_name==="string" && chat.first_name.trim() ? chat.first_name.slice(0,80) : user;
    },
    async post(dm,_thread,text) {
      const {body,ok,status}=await call("sendMessage",{chat_id:Number(dm),text,link_preview_options:{is_disabled:true}});
      if (status===429 && body.ok===false && record(body.parameters) && typeof body.parameters.retry_after==="number")
        return {state:"throttled",delay:Math.max(1000,body.parameters.retry_after*1000)};
      const message=body.result;
      if (ok && body.ok===true && record(message) && Number.isSafeInteger(message.message_id) &&
          Number(message.message_id)>0 && record(message.chat) && message.chat.type==="private" &&
          String(message.chat.id)===dm && record(message.from) && String(message.from.id)===config.appId)
        return {state:"sent",ts:String(message.message_id)};
      return {state:body.ok===false && [400,401,403,404].includes(status) ? "rejected":"unknown"};
    },
  };
}
