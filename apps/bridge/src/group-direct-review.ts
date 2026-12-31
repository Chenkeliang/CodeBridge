import { randomBytes } from "node:crypto";
import type { DecisionView, FeishuMessage } from "@codebridge/channel-feishu";
import type { GroupPolicy } from "@codebridge/core";
import type { CardClick, Context, GroupPolicyRuntime, Pending } from "./group-policy-runtime.js";
import type { CatalogItem } from "./catalog.js";
import { grantEntry, type GroupDirectory, type GroupGrantRecord } from "./group-grants.js";
import { checkReviewConflict, reviewCoolingDown, proposalScopeHash, readDurationMs, resolveMemberPolicy, type ReviewKey, type ReviewRecord } from "./group-policy-eval.js";

type Input = Record<string,unknown>;
type Port = {
  ctx: Context;
  dir: GroupDirectory;
  proposals: GroupPolicyRuntime["proposals"];
  current(row: Pending): GroupPolicy;
  source(id:string, actor:string, chat:string): Promise<string | {sourceHash:string}>;
  id(m: FeishuMessage): string;
  stage(m:FeishuMessage,row:Pending,text:string):string;
  queue(id:string,row:Pending,text:string,cardText?:string):void;
  deliverPending():Promise<unknown>;
  inspect(row:Pending,id:string):Promise<{summary:string;status?:unknown;verified?:unknown;diagnosticOnly?:unknown}>;
  permittedChat(chat:string):boolean;
  summary(text:string):string;
  blocked(text:string):boolean;
  hash(value:unknown):string;
  validate(item:CatalogItem,input:Input):boolean;
};

export function directReview(port: Port) {
  const {ctx, dir, proposals, hash} = port;
  const sending = new Map<string, Pending>();
  const identity = (g:GroupGrantRecord,actor:string) => ({
    ownerId:ctx.ownerId?.(), isOwner:ctx.owner(actor), temporaryAgent:dir.grants.hasAnyTemporary(g.chatId,actor),
  });
  function policy(g:GroupGrantRecord,actor:string,id:string) {
    return resolveMemberPolicy(g,dir.snapshot([id]),actor,Date.now(),identity(g,actor)).get(id);
  }
  function scope(g:GroupGrantRecord,r:Pending) {
    const capabilityId=r.binding!.id;
    return proposalScopeHash(g,dir.snapshot([capabilityId]),{
      ...identity(g,r.actor), kind:r.accessReview?"access":"operation", capabilityId,actor:r.actor,now:Date.now(),
    });
  }
  function conflict(r:Pending, capabilityId:string, access:boolean) {
    const key = (row:Pending, id:string, read:boolean):ReviewKey => ({
      chat:row.chat,actor:row.actor,source:row.source,capabilityId:id,
      ...(read ? {kind:"access" as const} : {kind:"operation" as const,objectHash:hash([id,row.input])}),
    });
    const rows:ReviewRecord[]=[];
    for (const row of [...Object.values(proposals.read()), ...sending.values()]) {
      if (!row.binding || (!row.accessReview && !row.processing?.direct)) continue;
      rows.push({...key(row,row.binding.id,!!row.accessReview),state:row.state,expires:row.expires,declinedAt:row.declinedAt});
    }
    const now = Date.now();
    const reason=checkReviewConflict(rows,key(r,capabilityId,access),now);
    if (access && (reason==="pending" || reason==="cooldown")) {
      let notice="";
      proposals.update(all=>{
        for(const row of Object.values(all)) {
          if (row.chat!==r.chat || row.actor!==r.actor || row.binding?.id!==capabilityId || !row.accessReview) continue;
          if(reason==="pending" && row.state==="pending" && row.expires>now) {
            if(row.accessReview.dm && !row.accessReview.pendingNotified) {
              row.accessReview.pendingNotified=true;
              notice="正在等待管理员确认，无需重发。";
            }
            break;
          }
          if(reason==="cooldown" && reviewCoolingDown(row.declinedAt,now)) {
            if(!row.accessReview.declineNotified) {
              row.accessReview.declineNotified=true;
              notice="负责人已拒绝该申请，请稍后再试。";
            }
            break;
          }
        }
        return all;
      });
      return notice;
    }
    if (reason) return {
      replay:"这条请求已有处理记录，请查看原话题。", pending:"已有相同申请待确认，请查看原话题。",
      cooldown:"负责人已拒绝该申请，请稍后再试。", limit:"待确认事项较多，请先处理已有请求。",
    }[reason];
  }

  async function stageDirect(m: FeishuMessage, row: Pending, result: Input & {summary:string},
    name: string, privatePreview: boolean, members: Map<string,string>) {
    const p=port.current(row), binding=row.binding!, count=row.processing!.expectedCount;
    if (row.expires<=Date.now() || !p.writeEnabled || !row.processing?.direct ||
        (binding.confirm!=="owner" && binding.confirm!=="requester")) return "确认条件已变化，未执行。";
    const duplicate=conflict(row,binding.id,false);
    if (duplicate) return duplicate;
    // A single preview may restrict visibility, never relax the reviewed package.
    if (result.privateOnly!==undefined && typeof result.privateOnly!=="boolean")
      return "无法核实预览范围，未执行。";
    const requirePrivate=privatePreview || result.privateOnly===true;
    if (!row.reviewOwner && !requirePrivate) {
      if (binding.confirm!=="requester" ||
          dir.catalog.get(binding.id)?.manifest.processingRequest?.requesterDelivery!=="group" ||
          port.blocked(result.summary))
        return "这项操作不能在群里展示，未执行。";
      return port.stage(m,row,result.summary);
    }
    const who=row.reviewOwner??row.actor;
    const send=ctx.sendPrivateCard;
    const room=await ctx.chatName?.(row.chat);
    const details=requirePrivate || (row.reviewOwner && result.privatePreview !== undefined) ? result.privatePreview : result.summary;
    if (!send || typeof details!=="string" || !details.trim() || Buffer.byteLength(details)>10000 ||
        !members.has(who) || !members.has(row.actor) ||
        p.deny?.users[who]?.some(id=>id==="*"||id===binding.id)) return "无法核实审批范围，未执行。";
    const token=randomBytes(24).toString("hex");
    const fields: DecisionView["fields"]=[["来源群",room || row.chat],["发起人",members.get(row.actor)!+" · "+row.actor.slice(-8)]];
    const sections: NonNullable<DecisionView["sections"]> = [
      ["操作",name+" · "+p.environment+" · 预计影响 "+count+" 条"],
      ["本次参数",JSON.stringify(row.input)],["完整操作",details],
    ];
    if (Buffer.byteLength(JSON.stringify(sections))>13000) return "预览内容过长，未执行。";
    port.current(row);
    const id=port.id(m);
    const repeated=conflict(row,binding.id,false);
    if (repeated) return repeated;
    // Reserve before the async DM. A replay cannot send a second active card.
    proposals.update(rows=>{
      if (rows[id]) throw Error("duplicate review");
      rows[id]={...row,previewHash:""};
      return rows;
    });
    const status=row.reviewOwner?"已提交负责人审批，确认后将在本话题反馈结果。":"已将完整操作发到你的私聊，请核对后确认。";
    try {
      const sent=await send(who,"审批 "+id+" "+hash(token),{
        kind:"group_proposal",proposalId:id,token,view:{kind:"approval",businessDecision:row.reviewOwner?"owner":"requester",deadline:row.expires,fields,sections,
          hint:row.reviewOwner?"仅批准本单，不改变成员权限":"仅本人可确认本次操作"}});
      port.current(row);
      if (!sent.messageId || !sent.chatId || !/^oc_\w+$/.test(sent.chatId) || sent.chatId===row.chat ||
          !Number.isFinite(sent.displayedThrough) || sent.displayedThrough<=0) throw Error("DM unavailable");
      proposals.update(rows=>{
        const live=rows[id];
        if (!live || live.state!=="pending" || live.expires<=Date.now()) throw Error("expired");
        live.cards={[sent.messageId]:{actor:who,dm:sent.chatId,tokenHash:hash(token)}};
        live.privateThrough=sent.displayedThrough;
        live.displayed=sent.displayedThrough;
        live.previewHash=hash(status);
        return rows;
      });
      dir.catalog.audit("direct_review",row.chat,{id,actor:row.actor,reviewer:who,operation:binding.id});
      return status;
    } catch {
      proposals.update(rows=>{if (rows[id]?.state==="pending") rows[id]!.state="failed";return rows;});
      return "未能核实审批卡送达，未执行操作。";
    }
  }


  async function requestReadAccess(m:FeishuMessage,r:Pending,item:CatalogItem,input:Input) {
    const owner=ctx.ownerId?.(), op=item.manifest.id;
    if (!owner || !ctx.owner(owner) || !ctx.chooseCase || !ctx.deliver || !ctx.chatName ||
        !port.validate(item,input) || Buffer.byteLength(JSON.stringify(input))>2000)
      return "请核对申请信息和负责人连接，未查询数据。";
    const [room,people]=await Promise.all([ctx.chatName(r.chat),ctx.members(r.chat)]);
    const from=people.find(x=>x.id===r.actor), g=dir.grants.read(r.chat);
    if (!room || !from || !g || policy(g,r.actor,op)?.read!=="ask_owner" || owner!==ctx.ownerId?.() || !ctx.owner(owner))
      return "无法核实申请范围，未查询数据。";
    port.current(r);
    const dm=g.accessRequestDelivery==="dm" || !people.some(x=>x.id===owner);
    const id=port.id(m), now=Date.now();
    const duplicate=conflict(r,op,true);
    if (duplicate!==undefined) return duplicate;
    const approve=randomBytes(24).toString("hex"), reject=randomBytes(24).toString("hex");
    const row:Pending={...r,input,expires:now+86_400_000,
      binding:{id:op,revision:item.manifest.version,readOnly:true,confirm:"none"},
      accessReview:{owner,dm,tokens:{[hash(approve)]:"approve",[hash(reject)]:"reject"}}};
    row.scopeHash=scope(g,row);
    const rows=proposals.read();
    if (rows[id] || sending.has(id)) return "这条请求已有处理记录，请查看原话题。";
    if (dm && [...Object.values(rows),...sending.values()].filter(x=>x.accessReview?.owner===owner &&
        x.accessReview.dm && (x.accessReview.sentAt ?? x.at)>now-3_600_000).length>=20)
      return "负责人收到的申请较多，请稍后再试。";
    sending.set(id,row);
    try {
      const sent=await ctx.chooseCase(owner,"申请只读权限",[
        {label:"同意",value:{kind:"case_choice",token:approve}},
        {label:"拒绝",value:{kind:"case_choice",token:reject}},
      ],{kind:"permission",deadline:row.expires,readAccess:dm?{}:{group:{chat:r.chat,source:r.source,thread:!!r.thread}},
        hint:"仅负责人可批准。仅限本群此人此项查询，批准后重新核查，不授权写入。",
        fields:[["来源群",room],["申请人",from.name+" · "+r.actor.slice(-6)]],
        sections:[["申请范围",item.manifest.displayName+" · "+g.environment],
          ...(dm ? [["原始请求",m.content.slice(0,500)],["本次参数",JSON.stringify(input)]] as const : [])]});
      if (!sent.messageId || !/^oc_\w+$/.test(sent.chatId) || dm === (sent.chatId===r.chat))
        throw Error("Unexpected access card destination");
      port.current(row);
      proposals.update(all=>{
        if (all[id] || row.expires<=Date.now()) throw Error("invalidated");
        row.accessReview!.card=sent;
        row.accessReview!.sentAt=Date.now();
        return {...all,[id]:row};
      });
      dir.catalog.audit("access_requested",r.chat,{actor:r.actor,owner,operation:op,id});
      return "已向负责人申请本项查询权限。批准后自动继续，无需重发。";
    } catch {
      dir.catalog.audit("access_delivery_failed",r.chat,{id});
      return "未能核实权限申请送达，未查询数据。请联系负责人。";
    } finally { sending.delete(id); }
  }
  async function decideAccess(id: string, r: Pending, event: CardClick, token: string) {
    const review=r.accessReview!, op=r.binding!.id;
    const action=review.tokens[hash(token)];
    if (!review.card || review.dm === (event.chatId===r.chat) || !r.scopeHash ||
        (action!=="approve" && action!=="reject") || event.option!==undefined) return;
    const duration=(event.formValue as {duration?:unknown} | undefined)?.duration;
    let decision: "once"|"permanent"|"reject"|number;
    try { decision=action==="reject"?"reject":readDurationMs(duration); } catch { return; }
    const validOwner=()=>event.actor===review.owner && ctx.owner(event.actor) &&
      ctx.ownerId?.()===event.actor && review.card?.chatId===event.chatId &&
      review.card?.messageId===event.messageId;
    if (!decision || !validOwner() || r.state!=="pending" || r.expires<=Date.now()) return;
    const invalidate = async () => {
      let closed=false;
      proposals.update(rows=>{
        const live=rows[id];
        if (live?.state==="pending" && live.accessReview?.card?.messageId===event.messageId) {
          live.state="failed";
          live.privateThrough=Date.now();
          port.queue(id,live,"原消息、人员或权限已变化，查询申请已失效。");
          closed=true;
        }
        return rows;
      });
      if (closed) {
        dir.catalog.audit("access_invalidated",r.chat,{id});
        await port.deliverPending();
      }
    };
    const [source,people]=await Promise.all([port.source(r.source,r.actor,r.chat),ctx.members(r.chat)]);
    const g=dir.grants.read(r.chat), item=dir.catalog.get(op);
    if (!g || !item || typeof source==="string" || source.sourceHash!==r.sourceHash ||
        !validOwner() || !people.some(x=>x.id===r.actor) ||
        policy(g,r.actor,op)?.read!=="ask_owner" || r.expires<=Date.now() || !r.input ||
        !port.validate(item,r.input)) return invalidate();
    const decide=()=>dir.grants.transaction(()=>{
      const g=dir.grants.read(r.chat);
      if (!g) throw Error("Grant removed");
      const live=proposals.read()[id];
      if (live?.state!=="pending" || live.accessReview?.card?.messageId!==event.messageId ||
          live.accessReview.tokens[hash(token)]!==action) return false;
      port.current(r);
      if (!dir.grants.claim(r.chat,id,event.actor,"access_"+decision)) return false;
      review.decision=decision;
      review.decidedAt=Date.now();
      r.confirmedBy=event.actor;
      r.privateThrough=review.decidedAt;
      if (decision==="reject") {
        r.state="failed";r.declinedAt=review.decidedAt;
      } else {
        const entry=grantEntry(item,true);
        if (typeof decision==="number") {
          const {capabilityId,approvedVersion,approvedDigest,approvedEpoch}=entry;
          dir.grants.grantReadLease(r.chat,r.actor,{capabilityId,approvedVersion,approvedDigest,approvedEpoch,
            grantedAt:review.decidedAt,grantedBy:event.actor,expiresAt:review.decidedAt+decision},g.grantVersion);
        } else if (decision==="permanent") {
          const others=g.userAllows[r.actor]??[];
          if (g.agents?.[r.actor] && others.length>=12) throw Error("Agent tool limit");
          g.userAllows[r.actor]=[...others,entry];
          dir.grants.save(g,event.actor);
        }
        r.scopeHash=scope(dir.grants.read(r.chat)!,r);
        r.state="executing";
      }
      proposals.update(rows=>({...rows,[id]:r}));
      return true;
    });
    try { if (!decide()) return; }
    catch { return invalidate(); }
    dir.catalog.audit("access_decided",r.chat,{id,actor:r.actor,confirmedBy:event.actor,decision,operation:op});
    let text="负责人未批准本次查询，未读取业务数据。";
    if (decision!=="reject") {
      try {
        const result=await port.inspect(r,id);
        const people=await ctx.members(r.chat);
        if (!people.some(x=>x.id===r.actor) || !validOwner()) throw Error("actor changed");
        port.current(r);
        if(result.verified===true && (result.status==="ready" || result.status==="no_op")) {
          text=result.summary+(result.status==="no_op"?"\n已获准查询，无需修改。":"\n已获准并完成查询，未执行修改。");
          r.state="verified";
        } else {
          r.state="failed";
          text=result.status==="blocked" && result.diagnosticOnly===true && result.verified===false && !port.blocked(result.summary)
            ? result.summary+"\n仅供核对，未执行修改。":
            result.status==="escalate"?"查询已获准，当前问题需要进一步排查。未执行修改。":
            result.status==="failed"?"查询已获准，查询未完成。未执行修改。":
            "查询已获准，结果尚未核实。请核对原单，勿重复提交。";
        }
      } catch {
        r.state="failed";text="查询未完成，请重新核对权限和原单。未执行写入。";
      }
    }
    const label=decision==="once"?"仅查本次":decision==="permanent"?"永久只读":
      decision===604800000?"7 天":decision===36000000?"10 小时":"1 小时";
    const status=decision==="reject"?"已拒绝。":"已批准（"+label+"），"+(r.state==="verified"?"已完成查询。":"原单查询未完成。");
    port.queue(id,r,text,status);
    proposals.update(rows=>({...rows,[id]:r}));
    await port.deliverPending();
  }

  async function alertOwner(id: string, row: Pending, reason: string) {
    const owner = ctx.ownerId?.();
    if (!dir || !owner || !ctx.owner(owner) || !ctx.notifyCase ||
        !port.permittedChat(row.chat) || dir.grants.appId!==ctx.config().feishu.appId) return false;
    const people = await ctx.members(row.chat);

    const room=await ctx.chatName?.(row.chat);
    const actor=people.find(x=>x.id===row.actor);
    if (ctx.ownerId?.()!==owner || !ctx.owner(owner) || !port.permittedChat(row.chat) ||
        dir.grants.appId!==ctx.config().feishu.appId) return false;
    const text = [reason, "来源群 "+(room || row.chat), "发起人 "+(actor?.name || "已离群成员"),
      "原消息 "+row.source, row.escalation?.summary, ...(row.escalation?.facts.slice(0,3).map(x=>port.summary(x)) ?? []),
      row.binding ? dir.catalog.get(row.binding.id)?.manifest.displayName : undefined,
      row.escalation ? "请在原群话题回复 /takeover。" : `proposalId: ${id} · ${row.state}\nreceiptId: ${row.receipt ? (/^[A-Za-z0-9_.:-]{1,160}$/.test(row.receipt) ? row.receipt : "格式异常，请在本机核对") : "尚未返回"}\n只读核查 /group-check ${id}，不会重复执行写入。`].filter(Boolean).join("\n");
    if (proposals.read()[id]?.state!==row.state) return false;
    const sent=await ctx.notifyCase(owner,text,hash(["owner-alert",owner,id]));
    return !!sent.messageId;
  }

  return {scope,policy,conflict,stageDirect,requestReadAccess,decideAccess,alertOwner};
}
