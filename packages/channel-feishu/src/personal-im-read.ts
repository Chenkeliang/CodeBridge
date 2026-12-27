import { extractMessageText } from "./feishu-quoted-message.js";

export type PersonalIMQuery =
  | { kind:"search"; start:string; end:string; atMe?:boolean; audience?:"people"|"direct-apps" }
  | { kind:"message"; id:string }
  | { kind:"chat"; chat:string; start:string }
  | { kind:"thread"; thread:string };

// CLI 1.0.98 validates the reaction permission even for --no-reactions. Only this
// one preflight failure permits the equivalent, non-enriched user reads below.
export class ReactionScopeMissing extends Error {}
export function onlyReactionScope(stderr: string) {
  try {
    const {ok,identity,error}=JSON.parse(stderr);
    return ok===false && identity==="user" && error?.type==="authorization" && error.subtype==="missing_scope"
      && Array.isArray(error.missing_scopes) && error.missing_scopes.length===1
      && error.missing_scopes[0]==="im:message.reactions:read";
  } catch { return false; }
}
type Row = Record<string,unknown>;
const invalid=()=>Error("未能完整核实飞书原始消息");
const obj=(v:unknown):Row=>{
  if(!v || typeof v!=="object" || Array.isArray(v))throw invalid();
  return v as Row;
};
function rows(page:Row) {
  if(page.items===null && page.has_more===false && !page.page_token)return [];
  if(!Array.isArray(page.items))throw invalid();
  return page.items.map(obj);
}
function text(v:unknown){return typeof v==="string"?v:"";}
function message(raw:Row,domain:string,room?:Row) {
  const sender=obj(raw.sender),chat=text(raw.chat_id),id=text(raw.message_id);
  if(!/^oc_\w+$/.test(chat)||!/^om_\w+$/.test(id)||!text(sender.id)|| !text(sender.sender_type))throw invalid();
  const mentions=(Array.isArray(raw.mentions)?raw.mentions:[]).map(v=>{
    const m=obj(v);
    return {key:text(m.key),id:text(m.id),name:text(m.name)};
  });
  const type=text(raw.msg_type),thread=text(raw.thread_id);
  const body=raw.deleted?"":text(obj(raw.body).content);
  let content=(type==="text"||type==="post") ? extractMessageText(type,body,mentions.filter(m=>m.key)):"";
  if(!raw.deleted && sender.sender_type!=="user") {
    // Do not retain a raw interactive card (which may contain callback tokens).
    const links=body.replaceAll("\\/","/").match(/https:\/\/(?:[\w-]+\.)*(?:feishu\.cn|larksuite\.com)\/(?:docx?|wiki|sheets|base|slides)\/[\w-]+/gi);
    if(links)content=[content,...new Set(links)].join(" ").trim();
  }
  const host=domain==="https://open.larksuite.com"?"applink.larksuite.com":"applink.feishu.cn";
  const pos=Number(raw.message_position),threadPos=Number(raw.thread_message_position);
  const route=/^omt_\w+$/.test(thread)&&Number.isSafeInteger(threadPos)&&threadPos>=0 ?
    `thread/open?openchatid=${chat}&open_chat_id=${chat}&openthreadid=${thread}&open_thread_id=${thread}&thread_position=${threadPos}` :
    Number.isSafeInteger(pos)&&pos>=0?`chat/open?openChatId=${chat}&position=${pos}`:undefined;
  return {chat_id:chat,chat_type:room?.chat_mode,chat_name:room?.name,message_id:id,msg_type:type,content,
    sender:{id:sender.id,sender_type:sender.sender_type,name:sender.sender_name},mentions,
    ...(route?{message_app_link:`https://${host}/client/${route}`}:{}),thread_id:thread,reply_to:raw.parent_id,root_id:raw.root_id,
    message_position:raw.message_position,thread_message_position:raw.thread_message_position,
    create_time:raw.create_time,update_time:raw.updated?raw.update_time:undefined,deleted:raw.deleted===true};
}

// This is deliberately not a general API adapter. There is no caller-supplied path,
// body, user identity, or support for sending, reacting, downloading or marking read.
export async function readPersonalIM(query:PersonalIMQuery,cursor:string|undefined,domain:string,run:(args:string[])=>Promise<Row>):Promise<Row> {
  const params={page_size:"50",...(cursor?{page_token:cursor}:{})};
  const batch=async(ids:string[])=>{
    if(!ids.length)return [];
    if(ids.length>50||ids.some(id=>!/^om_\w+$/.test(id)))throw invalid();
    const records=rows(await run(["api","GET","/open-apis/im/v1/messages/mget","--params",
      JSON.stringify({message_ids:ids,with_sender_name:"true",card_msg_content_type:"raw_card_content"})]));
    if(records.some(x=>!ids.includes(text(x.message_id)))||new Set(records.map(x=>x.message_id)).size!==ids.length)throw invalid();
    return records;
  };
  if(query.kind==="message")return {messages:(await batch([query.id])).map(r=>message(r,domain))};
  if(query.kind==="search") {
    const filter={time_range:{start_time:query.start,end_time:query.end},...(query.atMe?{is_at_me:true}:{}),
      ...(query.audience==="people"?{from_types:["user"]}:query.audience==="direct-apps"?{from_types:["bot"],chat_type:"p2p"}:{})};
    const hits=await run(["api","POST","/open-apis/im/v1/messages/search","--params",JSON.stringify(params),
      "--data",JSON.stringify({query:"",filter})]);
    const ids=rows(hits).map(v=>text(v.id));
    const found=await batch(ids);
    const chats=[...new Set(found.map(v=>text(v.chat_id)))];
    if(chats.some(c=>!/^oc_\w+$/.test(c)))throw invalid();
    const map=new Map<unknown,Row>();
    if(chats.length)for(const room of rows(await run(["api","POST","/open-apis/im/v1/chats/batch_query",
      "--params",JSON.stringify({user_id_type:"open_id"}),"--data",JSON.stringify({chat_ids:chats})]))) map.set(room.chat_id,room);
    if(chats.some(id=>!map.has(id)))throw invalid();
    return {messages:found.map(v=>message(v,domain,map.get(v.chat_id))),has_more:hits.has_more,page_token:hits.page_token,notice:hits.notice};
  }
  const container=query.kind==="thread"?{container_id_type:"thread",container_id:query.thread}:
    {container_id_type:"chat",container_id:query.chat,start_time:String(Math.floor(Date.parse(query.start)/1000))};
  const data=await run(["api","GET","/open-apis/im/v1/messages","--params",
    JSON.stringify({...params,...container,sort_type:"ByCreateTimeDesc",with_sender_name:"true"})]);
  const list=rows(data).map(r=>message(r,domain));
  if(list.some(m=>query.kind==="chat"?m.chat_id!==query.chat:m.thread_id!==query.thread))throw invalid();
  return {messages:list,has_more:data.has_more,page_token:data.page_token,thread_id:query.kind==="thread"?query.thread:undefined};
}
