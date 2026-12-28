import { connectSocket, jsonApi, post, record, type Fields, type PairedConfig, type PrivateMessage,
  type SocketFactory, type TransportEvents } from "./direct-transport.js";

function snowflake(value:unknown):value is string {
  return typeof value==="string" && /^[1-9]\d{14,20}$/.test(value);
}
export function discordMessage(data:unknown,bot:string):PrivateMessage|undefined {
  if (!record(data) || data.guild_id!=null || data.webhook_id!=null || data.application_id!=null ||
      data.edited_timestamp!=null || data.message_snapshots!=null || (data.type!==0 && data.type!==19) ||
      !record(data.author) || data.author.bot || data.author.system || !snowflake(data.author.id) ||
      data.author.id===bot || !snowflake(data.id) || !snowflake(data.channel_id) ||
      typeof data.timestamp!=="string" || !Number.isFinite(Date.parse(data.timestamp)) ||
      typeof data.content!=="string" || (Array.isArray(data.attachments) && data.attachments.length)) return;
  return {event:data.id,user:data.author.id,dm:data.channel_id,ts:data.id,text:data.content,
    createdAt:Date.parse(data.timestamp)};
}

export async function openDiscord(config:PairedConfig,events:TransportEvents,http=fetch,socket?:SocketFactory) {
  const {appId,botToken}=config;
  if (!snowflake(appId) || !botToken) throw Error("incomplete_discord_config");
  const authorization="Bot "+botToken;
  const api=(path:string,signal:AbortSignal,body?:Fields)=>jsonApi(http,
    "https://discord.com/api/v10/"+path,body ?
      {...post(body),headers:{"content-type":"application/json",authorization}} : {headers:{authorization}},signal);
  const me=await api("users/@me",events.signal);
  if (!me.ok || me.body.bot!==true || me.body.id!==appId) throw Error("discord_app_mismatch");
  const discovery=await api("gateway/bot",events.signal);
  if (!discovery.ok || typeof discovery.body.url!=="string") throw Error("discord_gateway_unavailable");
  const gateway=new URL(discovery.body.url);
  if (gateway.origin!=="wss://gateway.discord.gg" || gateway.username || gateway.password ||
      gateway.hash || gateway.pathname!=="/" || gateway.search) throw Error("discord_untrusted_gateway");
  gateway.search="?v=10&encoding=json";
  return connectSocket(gateway.href,events,link=>{
    let timer:NodeJS.Timeout|undefined;
    let ack=true,ready=false;
    let sequence:number|null=null;
    const beat=()=>{
      if (!ack) return link.stop();
      ack=false;
      link.send({op:1,d:sequence});
    };
    link.onStop(()=>clearInterval(timer));
    return {incoming(frame) {
      if (frame.op===7 || frame.op===9) return link.stop();
      if (frame.op===11) { ack=true; return; }
      // A server-requested heartbeat is independent of the scheduled ACK deadline.
      if (frame.op===1) return link.send({op:1,d:sequence});
      if (frame.op===10) {
        if (timer || !record(frame.d) || typeof frame.d.heartbeat_interval!=="number" ||
            frame.d.heartbeat_interval<1000 || frame.d.heartbeat_interval>120_000) return link.stop();
        timer=setInterval(beat,frame.d.heartbeat_interval);
        timer.unref();
        // DIRECT_MESSAGES only. No guild intents, no channel subscriptions.
        link.send({op:2,d:{token:botToken,intents:4096,properties:{
          os:process.platform,browser:"codebridge",device:"codebridge",
        }}});
        return;
      }
      if (frame.op!==0 || typeof frame.s!=="number" || !Number.isSafeInteger(frame.s)) return;
      sequence=frame.s;
      if (frame.t==="READY") {
        const data=frame.d;
        if (!timer || ready || !record(data) || !record(data.user) || data.user.id!==appId || data.user.bot!==true ||
            !record(data.application) || data.application.id!==appId) return link.stop();
        ready=true;
        link.ready({
          identity:{bot:appId},verified:true,format:"discord",
          async peer(user,dm) {
            if (!snowflake(dm) || !snowflake(user)) return;
            const {ok,body}=await api("channels/"+dm,link.signal);
            if (!ok || body.id!==dm || body.type!==1 || !Array.isArray(body.recipients) || body.recipients.length!==1) return;
            const member=body.recipients[0];
            if (!record(member) || member.id!==user || member.bot || member.system) return;
            return typeof member.username==="string" && member.username ? member.username.slice(0,80) : user;
          },
          async post(dm,_thread,text) {
            if (!snowflake(dm)) return {state:"rejected"};
            const {ok,status,body}=await api("channels/"+dm+"/messages",link.signal,
              {content:text,allowed_mentions:{parse:[]},flags:4});
            if (status===429 && typeof body.retry_after==="number" && body.retry_after>0)
              return {state:"throttled",delay:Math.ceil(body.retry_after*1000)};
            if (ok && snowflake(body.id) && body.channel_id===dm && record(body.author) && body.author.id===appId)
              return {state:"sent",ts:body.id};
            return {state:[400,401,403,404].includes(status) ? "rejected":"unknown"};
          },
        });
      } else if (frame.t==="MESSAGE_CREATE" && ready) {
        const message=discordMessage(frame.d,appId);
        if (message) events.receive(message);
      }
    }};
  },socket);
}
