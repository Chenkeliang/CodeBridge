import type { AlertIncidentView, PersonalStatus } from "@codebridge/core";
import { hash, unsafe, type Line, type Source } from "./personal-sources.js";
import type { PersonalInfer } from "./personal-draft.js";

export type Progress = "following" | "waiting" | "handled";
export type Assignment = "active"|"mine"|"other"|"closed"|"inspecting"|"requester"|"accessPrivate"|"access"|"approval"|"executing"|"verifying"|"unknown"|"delivery";
export function needsDecision(state:Assignment) {
  return state==="mine" || state==="access" || state==="accessPrivate" || state==="approval" || state==="unknown" || state==="delivery";
}
export function assignedCase(source:Source,owner:string,incidents:AlertIncidentView[],active:(chat:string,id:string)=>boolean):Assignment|undefined {
  const t=source.target;
  if(t.kind!=="im"||!t.group)return;
  const anchors=[t.message,t.root,t.parent,t.thread].filter((v):v is string=>!!v);
  const item=incidents.find(x=>x.chatId===t.chat && anchors.some(id=>x.id===id||x.sourceMessageIds.includes(id)));
  if(item && ["resolved","no_action","dismissed"].includes(item.status))return "closed";
  if(item?.status==="investigating" || [...new Set([...anchors,...(item?.sourceMessageIds??[])])].some(id=>active(t.chat,id)))return "active";
  if(!item)return;
  return item.responsibleOpenIds.includes(owner)?"mine":"other";
}
export const assignmentText:Record<Assignment,string>={
  inspecting:"群助手正在核查，等待原话题结果。",
  requester:"等待发起人确认操作。请勿另行提交。",
  access:"等待你批准查询。请在原群打开权限申请卡，仅授权查询。",
  accessPrivate:"等待你批准查询。请在机器人私聊核对权限申请卡，仅授权查询。",
  approval:"等待你审批单笔操作。请在机器人私聊核对原审批卡。",
  executing:"群助手正在执行，请等待原操作回执。",
  verifying:"操作已提交，等待群助手回查。请勿重复提交。",
  unknown:"执行结果不明。请在原话题核对操作回执，勿重新提交。",
  delivery:"业务已经核实，群反馈仍待确认。请检查原话题，不要重复操作。",
  active:"原话题已有排查或跟进任务。助手只看进度，不重复查询和回复。",
  mine:"原任务正在等你决定。请在原话题核实并处理。",
  other:"原任务在等其他负责人处理，不重复提醒。",
  closed:"原任务已结束，助手不再跟进。",
};
export function replyProgress(text:string,complete?:boolean):Progress {
  if(/(?:稍后|晚点|稍等|尽快|明天|下午|晚上|一会儿|再|等.{1,10}后).{0,16}(?:给你|发你|反馈|同步|回复|告诉你|跟进)|尚未完成|还没完成|等(?:仓库|平台|系统|第三方|业务侧)(?:回|处|出|确)/u.test(text))return "following";
  if(/请.{0,12}(?:发|给|补充|提供)|(?:发我|给我|麻烦补|等你|等对方|需要你|能否提供|[?？]$)/u.test(text))return "waiting";
  if(complete===false || /(?:我[再会来]?(?:去|帮你|继续)?(?:核|查|看|确认|跟|问|安排)|稍[等后]|回头|等下|一会|再同步|再回[复你]|再告诉|再通知|到时|有结果|有消息|后(?:给你|通知|同步)|尚未|还[在需没]|处理中|等待|待(?:核|查|确认|发货|处理)|已(?:提交|转交|安排|受理)|^(?:好[的哒]?|收到|了解|明白|ok)[。！!…~]*)/iu.test(text))return "following";
  return "handled";
}
export function responseState(source:Source, answer:Line): Progress {
  // A reference in the same topic can concern a different question. Never infer resolution from a greeting.
  if (source.target.kind==="im" && answer.parent && answer.parent!==source.target.message) return "following";
  const s=answer.text.trim();
  const progress=replyProgress(s);
  if(progress!=="handled")return progress;
  if (/再查|稍后|等下|还没|尚未|未能|待确认|处理中|没解决|我看看|看一?下|跟进|我来|排查中|再确认|稍等|待核|是否|不确定|还在|暂时无法|未确认|不清楚|^(?:好[的哒]?|收到|了解|明白|ok|在看|正在处理)[。！!…~]*$/iu.test(s)) return "following";
  return /已(?:经)?(?:回[复了]?|解决|处理|修复|发放|生效|发[送出]|确认|完成|到[账帐])|无需处理|不用再|均通过|验收通过|已查明|可以重试|已恢复|已结案|问题解决/u.test(s) ? "handled" : "following";
}

export async function classifyResponse(infer:PersonalInfer, model:string, source:Source, answer:Line) {
  const fallback=responseState(source,answer);
  if (!model || unsafe(answer.text) || !source.canReply || answer.text.includes("〔") || fallback==="handled" ||
      (source.target.kind==="im" && answer.parent && answer.parent!==source.target.message)) return fallback;
  const response=await infer(model,JSON.stringify({personalProtocol:1,stage:"progress",question:source.text,
    context:[{mine:true,text:answer.text}]}));
  const r=JSON.parse(response);
  if (!["following","waiting","handled"].includes(r?.status) ||
      typeof r.quote!=="string" || r.quote.trim().length<2 || !answer.text.includes(r.quote)) throw Error("unverified_progress");
  // Do not let the model close a mere acknowledgement or a request for data.
  if(r.status==="handled" && (fallback==="waiting" || answer.text.length<8 ||
      /我查|我看|稍|再查|还没|待核|处理中|跟进|等我|收到|我来|稍后|核对中|尽快|是否|不确定|还在|未确认|不清楚/u.test(answer.text))) return fallback;
  return r.status as Progress;
}

export function progressText(status:Progress) {
  return {
    following:"你已接手，助手已停下回复。还需要跟进结果。",
    waiting:"已请对方补充资料，等对方回复。",
    handled:"你已给出答复，助手不再发送。",
  }[status];
}

// Correlate for display only. Never move text, permission or resolution from one audience to another.
export function relationKeys(source:Source) {
  const t=source.target;
  const keys:string[]=[];
  if(t.kind==="im") {
    keys.push(hash(["reply",t.chat,t.parent??t.message]));
    if(t.thread) keys.push(hash(["thread",t.chat,t.thread]));
  } else if(t.kind==="comment") keys.push(hash(["comment",t.url,t.comment]));
  const ids=source.text.match(/\b(?=[A-Za-z0-9_-]*\d)(?:[A-Za-z][A-Za-z0-9_-]{5,47}|\d{8,32})\b/g)??[];
  for(const id of ids.slice(0,3)) keys.push(hash(["reference",id]));
  return [...new Set(keys)];
}

type Activity = {status:PersonalStatus; nextCheck?:number;remindAt?:number;updatedAt?:number;delivery?:{as?:"app"|"user";at:number};
  history?:Array<{as:"user"|"app";at:number}>;findings?:Array<{at:number}>};
export function due(row:Activity,now:number) {
  if (row.remindAt && row.remindAt>now)return false;
  if(row.status==="waiting"||row.status==="following"||row.status==="watching")return !!row.nextCheck && row.nextCheck<=now;
  return row.status==="open"||row.status==="review"||row.status==="unknown";
}

export function digest(rows:Activity[],now:number) {
  const count=(status:PersonalStatus)=>rows.filter(r=>r.status===status).length;
  const overdue=rows.filter(r=>r.nextCheck && due(r,now)).length;
  const today=new Date(now).setHours(0,0,0,0);
  const sent=rows.flatMap(r=>[...r.history??[],...(r.status==="sent"&&r.delivery?[r.delivery]:[])]).filter(d=>d.at>=today);
  const app=sent.filter(r=>r.as==="app").length;
  const checked=rows.filter(r=>r.findings?.some(f=>f.at>=today)).length;
  return [
    "个人工作清单 · 当前状态",
    `今日已核查 ${checked} 项 · 机器人答复 ${app} · 本人确认发送 ${sent.length-app}`,
    `待查看 ${rows.filter(r=>r.status==="open" && due(r,now)).length} · 待审核 ${count("review")} · 回执待核对 ${count("unknown")}`,
    `本人跟进 ${count("following")} · 等对方 ${count("waiting")} · 其他助手 ${count("watching")} · 到期 ${overdue}`,
    "在工作台的「个人工作助手」查看详情。",
  ].join("\n");
}
