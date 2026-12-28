import { asTime, connectSocket, identifier, jsonApi, post, record, type PairedConfig, type PrivateMessage,
  type SocketFactory, type TransportEvents } from "./direct-transport.js";

const topic="/v1.0/im/bot/messages/get";
const api="https://api.dingtalk.com/v1.0";
export function dingtalkMessage(body:unknown,appId:string):PrivateMessage|undefined {
  if (!record(body) || body.robotCode!==appId || body.conversationType!=="1" || body.msgtype!=="text" ||
      !record(body.text) || typeof body.text.content!=="string" || !identifier(body.senderStaffId) ||
      !identifier(body.msgId) || !identifier(body.senderCorpId) || body.senderCorpId!==body.chatbotCorpId ||
      !identifier(body.senderId) || !identifier(body.chatbotUserId) || body.senderId===body.chatbotUserId || body.isRobot===true ||
      !Number.isFinite(asTime(body.createAt))) return;
  // Staff identifiers may repeat across organisations. Bind the native corporation too.
  return {event:body.msgId,dm:body.senderStaffId,user:body.senderCorpId+":"+body.senderStaffId,
    ts:body.msgId,text:body.text.content,createdAt:asTime(body.createAt)};
}

export async function openDingtalk(config:PairedConfig,events:TransportEvents,http=fetch,socket?:SocketFactory) {
  const {appId,botToken}=config;
  if (!appId || !botToken) throw Error("incomplete_dingtalk_config");
  const {ok,body}=await jsonApi(http,api+"/gateway/connections/open",post({
    clientId:appId,clientSecret:botToken,userAgent:"CodeBridge/1.0",
    subscriptions:[{type:"CALLBACK",topic}],
  }),events.signal);
  if (!ok || typeof body.endpoint!=="string" || typeof body.ticket!=="string" || !body.ticket)
    throw Error("dingtalk_open_failed");
  const url=new URL(body.endpoint);
  if (url.protocol!=="wss:" || !/^(?:[a-z0-9-]+\.)+dingtalk\.com$/.test(url.hostname) ||
      url.port || url.password || url.username || url.hash || url.search) throw Error("dingtalk_untrusted_endpoint");
  url.searchParams.set("ticket",body.ticket);
  let token:{value:string;until:number}|undefined;
  return connectSocket(url.href,events,link=>({
    opened() {
      link.ready({
        identity:{bot:appId},verified:true,format:"text",
        async peer(user,dm) {
          return !link.signal.aborted && user.endsWith(":"+dm) ? user : undefined;
        },
        async post(dm,_thread,text) {
          // Only the private robot API may receive a final result. Ignore sessionWebhook.
          if (!token || token.until<=Date.now()) {
            const auth=await jsonApi(http,api+"/oauth2/accessToken",post({appKey:appId,appSecret:botToken}),link.signal);
            // No message POST has been attempted at this point.
            if (auth.status===429 || auth.status>=500) return {state:"throttled",delay:30_000};
            if (!auth.ok || typeof auth.body.accessToken!=="string" || !auth.body.accessToken) return {state:"rejected"};
            const ttl=typeof auth.body.expireIn==="number"?Math.min(auth.body.expireIn,7200):0;
            token={value:auth.body.accessToken,until:Date.now()+Math.max(0,ttl-60)*1000};
          }
          const req=post({robotCode:appId,userIds:[dm],msgKey:"sampleText",msgParam:JSON.stringify({content:text})});
          const result=await jsonApi(http,api+"/robot/oToMessages/batchSend",{
            ...req,headers:{...req.headers,"x-acs-dingtalk-access-token":token.value},
          },link.signal);
          if (result.status===401) token=undefined;
          if (Object.entries(result.body).some(([k,v])=>/StaffIdList$/i.test(k) && Array.isArray(v) && v.length))
            return {state:"rejected"};
          if (result.ok && identifier(result.body.processQueryKey)) return {state:"sent",ts:result.body.processQueryKey};
          return {state:[400,401,403,404].includes(result.status) ? "rejected":"unknown"};
        },
      });
    },
    incoming(frame) {
      if (!record(frame.headers) || !identifier(frame.headers.messageId)) return;
      const headers=frame.headers;
      if (frame.type==="SYSTEM" && headers.topic==="disconnect") return link.stop();
      const ping=frame.type==="SYSTEM" && headers.topic==="ping";
      if (frame.type==="CALLBACK" && headers.topic===topic && typeof frame.data==="string") {
        const msg=dingtalkMessage(JSON.parse(frame.data),appId);
        if (msg) events.receive(msg);
      }
      if (ping || frame.type==="CALLBACK") link.send({
        code:200,headers:{messageId:headers.messageId,contentType:"application/json"},
        message:"OK",data:ping ? frame.data : JSON.stringify({response:null}),
      });
    },
  }),socket);
}
