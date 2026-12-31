import type { AlertIncidentView, PersonalStatus } from "@codebridge/core";
import { hash, type Source } from "./personal-sources.js";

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
