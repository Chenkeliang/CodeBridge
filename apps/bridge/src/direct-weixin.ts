import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { botApplicationIds, VERSION } from "@codebridge/core";
import { record, type Fields, type PairedConfig, type PrivateMessage, type PrivateTransport,
  type TransportEvents } from "./direct-transport.js";

// The iLink bot endpoint is independent of the enterprise WeCom socket. Never
// follow a URL supplied by a message, a browser, or a different installation.
const origin="https://ilinkai.weixin.qq.com";
const userPattern=/^[a-zA-Z0-9._-]{1,116}@im\.wechat$/;
const baseInfo={channel_version:VERSION,bot_agent:"CodeBridge/"+VERSION};
const [major=0,minor=0,patch=0]=VERSION.split(".").map(Number);
const version=String((major<<16)+(minor<<8)+patch);

export function weixinJson(source:string):Fields {
  // The service returns uint64 message identifiers as JSON numbers. Preserve
  // source digits at parse time. Never use a rounded value for idempotency.
  const body:unknown=JSON.parse(source,(key:string,value:unknown,ctx?:{source?:string})=>{
    if (key!=="message_id" || typeof value!=="number") return value;
    return ctx?.source ?? (Number.isSafeInteger(value)?String(value):undefined);
  });
  if (!record(body)) throw Error("invalid_weixin_response");
  return body;
}
function success(data:Fields) {
  // Protobuf JSON may elide zero-valued status fields. Require the
  // endpoint-specific result as well, never turn an empty POST into a receipt.
  return (data.ret===undefined || data.ret===0) && (data.errcode===undefined || data.errcode===0)
    && (!data.errmsg || data.ret===0 || data.errcode===0);
}

async function call(http:typeof fetch,signal:AbortSignal,path:string,
    body?:Fields,token?:string,timeout=12_000) {
  const headers:Record<string,string>={"iLink-App-Id":"bot","iLink-App-ClientVersion":version};
  if (body) {
    headers["Content-Type"]="application/json";
    headers.AuthorizationType="ilink_bot_token";
    headers["X-WECHAT-UIN"]=Buffer.from(String(randomBytes(4).readUInt32BE())).toString("base64");
  }
  if (token) headers.Authorization="Bearer "+token;
  const response=await http(origin+"/ilink/bot/"+path,{
    method:body?"POST":"GET",headers,body:body?JSON.stringify(body):undefined,
    redirect:"error",signal:AbortSignal.any([signal,AbortSignal.timeout(timeout)]),
  });
  if (!response.ok) throw Error("weixin_api_unavailable");
  return weixinJson(await response.text());
}

export function weixinMessage(raw:unknown,bot:string,user:string):PrivateMessage|undefined {
  if (!record(raw) || raw.message_type!==1 || raw.group_id || raw.delete_time_ms ||
      (raw.message_state!==undefined && raw.message_state!==2) ||
      !userPattern.test(user) || raw.from_user_id!==user || raw.to_user_id!==bot ||
      typeof raw.message_id!=="string" || !/^[1-9]\d{0,19}$/.test(raw.message_id) ||
      typeof raw.create_time_ms!=="number" || !Number.isSafeInteger(raw.create_time_ms) ||
      typeof raw.context_token!=="string" || !raw.context_token.trim() || raw.context_token.length>8192 ||
      !Array.isArray(raw.item_list) || raw.item_list.length!==1) return;
  const item:unknown=raw.item_list[0];
  if (!record(item) || item.type!==1 || !record(item.text_item) || typeof item.text_item.text!=="string") return;
  return {event:raw.message_id,user,dm:user,ts:raw.message_id,createdAt:raw.create_time_ms,
    text:item.text_item.text,replyToken:raw.context_token};
}

export async function openWeixin(config:PairedConfig,events:TransportEvents,http=fetch):Promise<PrivateTransport> {
  const {appId,botToken,weixinUserId}=config;
  if (!appId || !botApplicationIds.weixin.test(appId) || !botToken || !weixinUserId ||
      !userPattern.test(weixinUserId)) throw Error("invalid_weixin_account");
  const ctrl=new AbortController();
  const signal=AbortSignal.any([events.signal,ctrl.signal]);
  const info=await call(http,signal,"getconfig",{ilink_user_id:weixinUserId,base_info:baseInfo},botToken);
  if (!success(info) || info.ret!==0 && info.errcode!==0 && !info.typing_ticket) throw Error("weixin_login_required");
  signal.throwIfAborted();
  async function poll() {
    let cursor=events.cursor?.read()??"";
    while(!signal.aborted) {
      const page=await call(http,signal,"getupdates",{get_updates_buf:cursor,base_info:baseInfo},botToken,40_000);
      if (signal.aborted) return;
      if (!success(page) || page.msgs!==undefined && !Array.isArray(page.msgs) ||
          page.get_updates_buf!==undefined && typeof page.get_updates_buf!=="string") throw Error("weixin_poll_failed");
      for (const item of page.msgs??[]) {
        const msg=weixinMessage(item,appId!,weixinUserId!);
        if (msg) events.receive(msg);
      }
      if (typeof page.get_updates_buf==="string" && page.get_updates_buf && page.get_updates_buf!==cursor) {
        cursor=page.get_updates_buf;
        events.cursor?.commit(cursor);
      }
      // Some servers respond immediately even when empty.
      await delay(250,undefined,{signal});
    }
  }
  const start=setTimeout(()=>void poll().catch(()=>{if(!signal.aborted)events.lost();}),0);
  return {
    identity:{bot:appId,user:weixinUserId},verified:true,format:"weixin",
    close(){clearTimeout(start);ctrl.abort();},
    async peer(user,dm){return !signal.aborted && user===weixinUserId && dm===user ? user : undefined;},
    async post(dm,context,text) {
      if (!context || dm!==weixinUserId || signal.aborted) return {state:"rejected"};
      const data=await call(http,signal,"sendmessage",{base_info:baseInfo,msg:{
        client_id:randomUUID(),from_user_id:"",to_user_id:weixinUserId,message_type:2,message_state:2,
        context_token:context,item_list:[{type:1,text_item:{text}}],
      }},botToken);
      return success(data) && typeof data.message_id==="string" && /^[1-9]\d{0,19}$/.test(data.message_id)
        ? {state:"sent",ts:data.message_id} : {state:"unknown"};
    },
  };
}

type Grant={appId:string;user:string;credential:string};
type Login={
  account:string;id:string;revision:string;until:number;controller:AbortController;
  code?:string;busy?:boolean;pin?:boolean;verified?:Grant;timer?:NodeJS.Timeout;
};

/** QR and verification state live for at most five minutes, in this Bridge only.
 * The browser receives a short-lived handle, never a reusable bot credential. */
export class WeixinLogins {
  private pending=new Map<string,Login>();
  constructor(private http:typeof fetch=fetch) {}
  private check(account:string,id:unknown,revision:string) {
    const item=this.pending.get(account);
    if (!item || item.id!==id || item.revision!==revision || item.until<=Date.now() ||
        item.controller.signal.aborted) throw Error("expired_weixin_login");
    return item;
  }
  close(account?:string) {
    for (const [key,item] of this.pending) {
      if (account && key!==account) continue;
      this.pending.delete(key);
      clearTimeout(item.timer);
      item.controller.abort();
    }
  }
  async begin(account:string,revision:string) {
    this.close(account);
    if (this.pending.size>=8) throw Error("too_many_logins");
    const login:Login={account,id:randomUUID(),revision,controller:new AbortController(),until:Date.now()+300_000};
    this.pending.set(account,login);
    login.timer=setTimeout(()=>this.close(account),300_000);
    login.timer.unref();
    try {
      const data=await call(this.http,login.controller.signal,"get_bot_qrcode?bot_type=3",{local_token_list:[]});
      this.check(account,login.id,revision);
      if (typeof data.qrcode!=="string" || !data.qrcode || data.qrcode.length>2048 ||
          typeof data.qrcode_img_content!=="string" || !data.qrcode_img_content ||
          Buffer.byteLength(data.qrcode_img_content)>1600) throw Error("missing_qr_code");
      login.code=data.qrcode;
      return {loginId:login.id,qr:data.qrcode_img_content,until:login.until};
    } catch {
      if (this.pending.get(account)===login) this.close(account);
      throw Error("weixin_qr_unavailable");
    }
  }
  async poll(account:string,id:unknown,revision:string,pin?:unknown) {
    const item=this.check(account,id,revision);
    if (!item.code || item.busy || item.verified || (item.pin && typeof pin!=="string") ||
        pin!==undefined && (!item.pin || typeof pin!=="string" || !/^\d{4,8}$/.test(pin)))
      throw Error("invalid_weixin_poll");
    item.busy=true;
    try {
      const path="get_qrcode_status?qrcode="+encodeURIComponent(item.code)+(pin?"&verify_code="+pin:"");
      const result=await call(this.http,item.controller.signal,path,undefined,undefined,38_000);
      this.check(account,id,revision);
      item.pin=result.status==="need_verifycode";
      if (item.pin) return {status:"pin" as const};
      if (result.status==="wait" || result.status==="scaned")
        return {status:result.status==="wait" ? "waiting" as const : "scanned" as const};
      if (result.status!=="confirmed" || typeof result.bot_token!=="string" || !result.bot_token ||
          typeof result.ilink_bot_id!=="string" || !botApplicationIds.weixin.test(result.ilink_bot_id) ||
          typeof result.ilink_user_id!=="string" || !userPattern.test(result.ilink_user_id) ||
          result.baseurl && result.baseurl!==origin && result.baseurl!==origin+"/") {
        this.close(account);
        return {status:result.status==="expired"?"expired" as const:"unsupported" as const};
      }
      item.verified={credential:result.bot_token,appId:result.ilink_bot_id,user:result.ilink_user_id};
      item.code=undefined;
      return {status:"verified" as const,appId:item.verified.appId};
    } finally {item.busy=false;}
  }
  cancel(account:string,id:unknown) {
    if (this.pending.get(account)?.id===id) this.close(account);
  }
  grant(account:string,id:unknown,revision:string) {
    const grant=this.check(account,id,revision).verified;
    if (!grant) throw Error("unverified_weixin_login");
    return grant;
  }
}
