import { randomUUID } from "node:crypto";
import { asTime, connectSocket, identifier, record, type PairedConfig, type PostResult, type PrivateMessage,
  type SocketFactory, type TransportEvents } from "./direct-transport.js";

export function wecomMessage(body:unknown,appId:string):PrivateMessage|undefined {
  if (!record(body) || body.aibotid!==appId || body.chattype!=="single" || body.msgtype!=="text" ||
      !record(body.from) || !identifier(body.from.userid) || !record(body.text) || typeof body.text.content!=="string" ||
      !identifier(body.msgid) || !Number.isFinite(asTime(body.create_time)) || body.from.userid===appId) return;
  const id=body.from.userid;
  return {event:body.msgid,dm:id,user:id,ts:body.msgid,text:body.text.content,createdAt:asTime(body.create_time)};
}

export async function openWecom(config:PairedConfig,events:TransportEvents,socket?:SocketFactory) {
  const {botToken,appId}=config;
  if (!appId || !botToken) throw Error("incomplete_wecom_config");
  return connectSocket("wss://openws.work.weixin.qq.com",events,link=>{
    const subscribe=String(randomUUID());
    let subscribed=false, heartbeat:string|undefined;
    let ping:NodeJS.Timeout|undefined;
    const pending=new Map<string,(result:PostResult)=>void>();
    link.onStop(()=>{
      clearInterval(ping);
      for (const finish of pending.values()) finish({state:"unknown"});
    });
    return {
      opened:()=>link.send({cmd:"aibot_subscribe",headers:{req_id:subscribe},body:{bot_id:appId,secret:botToken}}),
      incoming(frame) {
        if (!record(frame.headers) || !identifier(frame.headers.req_id)) return;
        const id=frame.headers.req_id;
        if (frame.cmd==="aibot_msg_callback" && subscribed) {
          const msg=wecomMessage(frame.body,appId);
          if (msg) events.receive(msg);
          return;
        }
        if (frame.cmd==="aibot_event_callback" && record(frame.body) &&
            record(frame.body.event) && frame.body.event.eventtype==="disconnected_event") return link.stop();
        if (frame.cmd) return;
        if (!subscribed) {
          if (id!==subscribe || frame.errcode!==0) return link.stop();
          subscribed=true;
          ping=setInterval(()=>{
            if (heartbeat) return link.stop();
            heartbeat=randomUUID();
            link.send({cmd:"ping",headers:{req_id:heartbeat}});
          },30_000);
          ping.unref();
          link.ready({
            identity:{bot:appId},verified:true,format:"wecom",
            // A single chat is addressed by the native userid. No directory lookup is implied.
            async peer(user,dm){return !link.signal.aborted && user===dm ? user : undefined;},
            async post(dm,_thread,text) {
              if (link.signal.aborted) return {state:"unknown"};
              const req_id=String(randomUUID());
              return new Promise<PostResult>(resolve=>{
                const timer=setTimeout(()=>finish({state:"unknown"}),10_000);
                function finish(result:PostResult) {
                  clearTimeout(timer);
                  pending.delete(req_id);
                  resolve(result);
                }
                pending.set(req_id,finish);
                link.send({cmd:"aibot_send_msg",headers:{req_id},body:{
                  chatid:dm, msgtype:"markdown", markdown:{content:text},
                }});
              });
            },
          });
          return;
        }
        if (heartbeat===id) {
          if (frame.errcode!==0) return link.stop();
          heartbeat=undefined;
        } else pending.get(id)?.(frame.errcode===0 ? {state:"sent",ts:id}
          : {state:typeof frame.errcode==="number" && frame.errcode>0 ? "rejected" : "unknown"});
      },
    };
  },socket);
}
