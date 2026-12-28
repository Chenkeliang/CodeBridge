import { createLarkChannel, LoggerLevel, type EventHandles } from "@larksuiteoapi/node-sdk";

type RawMessage = Parameters<NonNullable<EventHandles["im.message.receive_v1"]>>[0];
type Message = {event:string;user:string;dm:string;ts:string;createdAt:number;text:string};
interface Events {
  signal:AbortSignal;
  receive(message:Message):void;
  lost():void;
  gap():void;
}

function parseText(content:string|undefined) {
  try {
    const value:unknown=JSON.parse(content??"");
    if (value && typeof value==="object" && "text" in value && typeof value.text==="string") return value.text;
  } catch { return; }
}

// No group handler, deployment tools, access policy inheritance or card callbacks.
export async function openPrivateFeishu(appId:string,appSecret:string,events:Events) {
  const channel=createLarkChannel({
    appId,appSecret,includeRawEvent:true,
    loggerLevel:LoggerLevel.error,
    // The caller surfaces a bounded status. SDK errors can include request headers.
    logger:{trace(){},debug(){},info(){},warn(){},error(){}},
    safety:{batch:{text:{maxMessages:1}}},
    policy:{requireMention:true,dmMode:"open"},
  });
  let closed=false;
  let poll:NodeJS.Timeout|undefined;
  const close=()=>{
    if (closed) return;
    closed=true;
    clearInterval(poll);
    events.signal.removeEventListener("abort",close);
    channel.rawWsClient?.close({force:true});
    void channel.disconnect().catch(()=>events.gap());
  };
  channel.on("message",msg=>{
    if (closed || msg.chatType!=="p2p" || msg.rawContentType!=="text" || msg.resources.length) return;
    const raw=msg.raw as RawMessage|undefined;
    if (!raw || raw.app_id!==appId || raw.sender?.sender_type!=="user" ||
        raw.sender.sender_id?.open_id!==msg.senderId || !/^ou_\w+$/.test(msg.senderId) ||
        raw.message?.chat_type!=="p2p" || raw.message.chat_id!==msg.chatId || !/^oc_\w+$/.test(msg.chatId) ||
        raw.message.message_id!==msg.messageId || !/^om_\w+$/.test(msg.messageId) ||
        raw.message.message_type!=="text" || !/^\d{13}$/.test(raw.message.create_time)) return;
    const text=parseText(raw.message.content);
    if (!text) return;
    try {
      events.receive({event:raw.event_id??msg.messageId,user:msg.senderId,dm:msg.chatId,
        ts:msg.messageId,createdAt:Number(raw.message.create_time),text});
    } catch { events.lost(); }
  });
  try {
    events.signal.throwIfAborted();
    events.signal.addEventListener("abort",close,{once:true});
    await channel.connect();
    events.signal.throwIfAborted();
    const bot=channel.botIdentity?.openId;
    if (!bot || !/^ou_\w+$/.test(bot)) throw Error("missing_bot_identity");
    poll=setInterval(()=>{
      if (!closed && channel.getConnectionStatus()?.state!=="connected") events.lost();
    },5000);
    poll.unref();
    return {
      identity:{bot}, verified:true, format:"text" as const, close,
      // Re-read the exact source before accepting or executing. The SDK's updated
      // flag alone does not establish that human-visible text changed.
      async peer(user:string,dm:string,sourceId:string,match?:(text:string)=>boolean) {
        if (closed || user===bot || !/^om_\w+$/.test(sourceId)) return;
        const res=await channel.rawClient.im.v1.message.get({path:{message_id:sourceId}});
        const item=res.data?.items?.find(row=>row.message_id===sourceId);
        if (closed || res.code!==0 || !item || item.deleted || item.chat_id!==dm ||
            item.msg_type!=="text" || item.sender?.sender_type!=="user" ||
            (item.sender.id_type!==undefined && item.sender.id_type!=="open_id") || item.sender.id!==user) return;
        const text=parseText(item.body?.content);
        return text && (!match || match(text)) ? user : undefined;
      },
      async post(dm:string,_thread:string|undefined,text:string) {
        if (closed || !/^oc_\w+$/.test(dm)) return {state:"rejected" as const};
        const result=await channel.rawClient.im.v1.message.create({
          params:{receive_id_type:"chat_id"},
          data:{receive_id:dm,msg_type:"text",content:JSON.stringify({text})},
        });
        const data=result.data;
        return result.code===0 && data?.chat_id===dm && data.message_id
          ? {state:"sent" as const,ts:data.message_id} : {state:"unknown" as const};
      },
    };
  } catch {
    close();
    throw Error("feishu_private_connection_failed");
  }
}
