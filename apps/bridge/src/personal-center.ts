import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { PersonalItem } from "@codebridge/core";
import { CallbackSchema, limits } from "@codebridge/core/coordination";
import type { WorkCardView } from "@codebridge/channel-feishu";
import { hash, unsafe } from "./personal-sources.js";
import type { AssistantClick } from "./personal-notices.js";

type Item = PersonalItem & { urgent:boolean; mutable:boolean };
type Listing = { items:Item[]; summary?:string };
type Decision = "handled"|"remind"|"dismissed";
const snoozes = [[30,"稍后 30 分钟"],[120,"2 小时后"],[1440,"明天此时"]] as const;
type Minutes = typeof snoozes[number][0];
type Move = {kind:"work_view_v1"; page:number; detail?:string}
  | {kind:"work_action_v1"; id:string; revision:number; action:Decision; expires:number; minutes?:Minutes};
type Receipt = {
  revision:0; settings:string; chat?:string; message?:string; updated:number; lastAutomatic?:number;
  pendingCard?:true; patching?:true; fingerprint:string; urgent:string; page:number; digest?:boolean;
  moves:Record<string,Move>;
};
const labels = {direct:"私聊",mention:"群里提到我",related:"关注的话题",document:"文档评论",task:"飞书任务"};
const two=(n:number)=>String(n).padStart(2,"0");
const dayKey=(d:Date)=>[d.getFullYear(),d.getMonth()+1,d.getDate()].join("-");
const clock=(date:Date)=>two(date.getHours())+":"+two(date.getMinutes());
const safe=(text:string,n:number)=>unsafe(text)?"含敏感内容，请查看原消息。":text.length>n?text.slice(0,n)+"…":text;
const fingerprint = (list:Listing)=>hash([list.summary,list.items.map(i=>[i.id,i.revision,i.urgent,i.mutable])]);
const deadlines = (list:Listing)=>hash(list.items.filter(i=>i.urgent).map(i=>i.id));

function render(list:Listing, receipt:Receipt, now:Date, detail?:string, note?:string) {
  const count=list.items.length, pages=Math.max(1,Math.ceil(count/3));
  const page=receipt.page=Math.min(receipt.page,pages);
  const view:WorkCardView={day:dayKey(now),time:clock(now),count,page,pages,entries:[],buttons:[],
    note:note??"仅更新本机清单 · 业务审批请使用原卡"};
  const button=(label:string,move:Move,row?:number)=>{
    const token="pc_"+randomBytes(24).toString("base64url");
    receipt.moves[hash(token)]=move;
    view.buttons.push({label,value:{kind:move.kind,token},row,
      ...(move.kind==="work_action_v1" && move.action==="remind" ? {snooze:true} : {})});
  };
  const item=detail && list.items.find(i=>i.id===detail);
  if (item) {
    view.entries.push({title:labels[item.kind]+" · "+safe(item.from||item.title,48),body:safe(item.text,420)},
      {title:"当前进度",body:safe(item.reason,200)});
    if(item.draft && !item.delegated) view.entries.push({title:"草稿 · 未发送",body:safe(item.draft,300)});
    if(item.mutable) {
      const base={kind:"work_action_v1" as const,id:item.id,revision:item.revision,expires:now.getTime()+limits.actionMs};
      button("已处理",{...base,action:"handled"});
      button("忽略",{...base,action:"dismissed"});
      for(const [minutes,label] of snoozes)button(label,{...base,action:"remind",minutes});
    }
    button("返回清单",{kind:"work_view_v1",page});
    button("刷新详情",{kind:"work_view_v1",page,detail:item.id});
  } else {
    if(detail) view.note="这项已不在当前清单中，未修改其他事项。";
    view.summary=list.summary;
    list.items.slice((page-1)*3,page*3).forEach((i,row)=>{
      const date=new Date(i.time);
      const time=(dayKey(date)===dayKey(now)?"":(date.getMonth()+1)+"/"+date.getDate()+" ")+clock(date);
      // Proactive updates contain no message bodies, private drafts, identifiers or titles.
      const status=i.urgent?"即将到期":i.status==="unknown"||i.status==="sending"?"回执待核对":
        i.delegated?"原话题待跟进":i.status==="review"?"待审核":i.remindAt?"提醒到期":"待跟进";
      view.entries.push({title:(row+1)+" · "+labels[i.kind],body:time+"  "+status});
      button("查看 "+(row+1),{kind:"work_view_v1",page,detail:i.id},row);
    });
    if (page>1) button("上一页",{kind:"work_view_v1",page:page-1});
    button("刷新",{kind:"work_view_v1",page});
    if (page<pages) button("下一页",{kind:"work_view_v1",page:page+1});
  }
  return view;
}

// One durable reservation per local day and owner. An uncertain create is never replayed.
// Only the verified private receipt permits a PATCH. No transport I/O inside the transaction.
export async function workCenter(opts:{
  db:DatabaseSync; scope:string; settings:string; owner:string; event?:AssistantClick;
  list:(selected?:string)=>Listing; verify:()=>Promise<()=>void>; decide:(id:string,revision:number,action:Decision,minutes?:Minutes)=>void;
  send:(view:WorkCardView,target?:{messageId:string;chatId:string})=>Promise<{messageId:string;chatId:string}>;
}) {
  const {db,scope,settings,event}=opts;
  const day=dayKey(new Date()), key=hash(["personal-center-v1",scope,day]);
  const read=db.prepare("SELECT data FROM personal_notices WHERE scope=? AND key=?");
  let data=read.get(scope,key)?.data;
  let saved:Receipt|undefined=data?JSON.parse(String(data)):undefined;
  let move:Move|undefined;
  let tokenHash:string|undefined;
  if (event) {
    const payload=CallbackSchema.safeParse(event.value);
    if (!saved || saved.settings!==settings || event.actor!==opts.owner || event.messageId!==saved.message ||
        event.chatId!==saved.chat || !payload.success || !payload.data.token.startsWith("pc_")) return;
    tokenHash=hash(payload.data.token);
    move=saved.moves[tokenHash];
    if(!move || move.kind!==payload.data.kind) return;
  } else {
    if (saved?.pendingCard) return;
    const list=opts.list();
    if(!saved && !list.items.length && !list.summary)return;
    if(saved) {
      const elapsed=Date.now()-saved.updated;
      if(saved.patching && elapsed<60_000)return;
      if(!saved.patching && saved.settings===settings) {
        if(saved.fingerprint===fingerprint(list)) return;
        const imminent=list.items.some(i=>i.urgent) && saved.urgent!==deadlines(list);
        const scheduled=!!list.summary && !saved.digest;
        // A user-selected due time is independent of both browsing and automatic coalescing.
        const dueNow=list.items.some(i=>i.remindAt!==undefined && i.remindAt>saved!.updated && i.remindAt<=Date.now());
        const automatic=Date.now()-(saved.lastAutomatic??saved.updated);
        if(!dueNow && automatic < (imminent || scheduled ? limits.coalesceMs : limits.reminderIntervalMs))return;
      }
    }
  }
  const current=await opts.verify();
  const now=new Date();
  if (dayKey(now)!==day)return;
  current();
  // A PATCH acknowledgement can race the CLI identity check. Accept the
  // still-current token only, never a replacement action for the same item.
  if (event && tokenHash) {
    const latest=read.get(scope,key)?.data;
    if(latest!==data) {
      if (!latest) return;
      const fresh:Receipt=JSON.parse(String(latest));
      if(fresh.settings!==settings || fresh.chat!==event.chatId || fresh.message!==event.messageId ||
         !fresh.moves[tokenHash] || hash(fresh.moves[tokenHash])!==hash(move))return;
      data=latest;saved=fresh;
    }
  }
  const target=saved?.message && saved.chat?{messageId:saved.message,chatId:saved.chat}:undefined;
  if(saved && !target)return;
  const next:Receipt={revision:0,settings,updated:now.getTime(),moves:{},page:saved?.page??1,
    lastAutomatic:event && saved ? saved.lastAutomatic??saved.updated : now.getTime(),
    fingerprint:"",urgent:"",...(target?{message:target.messageId,chat:target.chatId,patching:true}:{pendingCard:true})};
  // Keep a bounded set of read-only navigation buttons while the client may
  // still show the previous page. Drop every old decision in the same commit.
  const navigation=Object.fromEntries(Object.entries(saved?.settings===settings?saved.moves:{})
    .filter(([,button])=>button.kind==="work_view_v1").slice(-12));
  const pending=JSON.stringify({...next,moves:navigation});
  const replace=db.prepare("UPDATE personal_notices SET data=?,at=? WHERE scope=? AND key=? AND data=?");
  let note:string|undefined, detail:string|undefined;
  if(move?.kind==="work_view_v1") { next.page=move.page;detail=move.detail; }
  const selected=move?.kind==="work_action_v1"?move.id:detail;
  let list=opts.list(selected);
  // Re-read group ownership outside the SQLite write lock. The item update
  // below also compares its revision, so a concurrent Web decision wins.
  const row=selected ? list.items.find(i=>i.id===selected) : undefined;
  db.exec("BEGIN IMMEDIATE");
  try {
    const changed=data ? replace.run(pending,Date.now(),scope,key,data).changes :
      db.prepare("INSERT OR IGNORE INTO personal_notices(scope,key,at,data) VALUES(?,?,?,?)")
        .run(scope,key,Date.now(),pending).changes;
    if(changed!==1) { db.exec("ROLLBACK");return; }
    if(move?.kind==="work_action_v1") {
      if(move.expires<=Date.now() || !row?.mutable || row.revision!==move.revision ||
          !db.prepare("SELECT 1 FROM items WHERE scope=? AND id=? AND revision=?").get(scope,move.id,move.revision)) {
        detail=row?.id;
        note="事项已变化或按钮已过期，未操作。请核对最新状态。";
      } else {
        // A prior-version button without a duration always meant 30 minutes.
        const minutes=move.action==="remind" ? move.minutes??30 : undefined;
        opts.decide(move.id,move.revision,move.action,minutes);
        note=minutes ? (minutes===1440?"明天此时":minutes===120?"2 小时后":"30 分钟后")+"提醒。"
          :move.action==="handled"?"本机已标记为已处理。":"已从本机清单忽略。";
      }
    }
    db.exec("COMMIT");
  } catch(error) {db.exec("ROLLBACK");throw error;}
  if(move?.kind==="work_action_v1")list=opts.list(detail);
  const view=render(list,next,now,detail,note);
  next.fingerprint=fingerprint(list);next.urgent=deadlines(list);next.digest=!!list.summary;
  current();
  let inflight=pending;
  if(target) {
    // A known DM can display the new buttons before the PATCH completes.
    inflight=JSON.stringify({...next,moves:{...navigation,...next.moves}});
    if(replace.run(inflight,Date.now(),scope,key,pending).changes!==1)return;
  }
  const sent=await opts.send(view,target);
  if(!/^om_\w+$/.test(sent?.messageId) || !/^oc_\w+$/.test(sent?.chatId) ||
     target && (sent.chatId!==target.chatId || sent.messageId!==target.messageId))throw Error("工作卡送达未确认");
  delete next.pendingCard;
  delete next.patching;
  next.chat=sent.chatId;next.message=sent.messageId;
  const recorded=replace.run(JSON.stringify(next),Date.now(),scope,key,inflight).changes;
  // A newer verified click may have advanced the same message already.
  if(!target && recorded!==1)throw Error("工作卡回执已变更");
}
