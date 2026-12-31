import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, writeFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { FeishuCli } from "@codebridge/channel-feishu";
import { PersonalAssistantSchema, resolveRequireMention, type AppConfig, type ConfigStore, type PersonalItem, type PersonalAssistantSettings,
  type PersonalLocalResult, type PersonalReview, type PersonalSnapshot } from "@codebridge/core";
import type { SessionCatalogStore } from "@codebridge/session-catalog";
import type { SqliteEventStore } from "@codebridge/work-items";
import { privateDatabase } from "./catalog.js";
import { fileRevision } from "./management-files.js";
import { PersonalSources, assistantOwner, contactPin, hash, inOrder, unsafe, type Inspection, type Line, type PersonalTransport, type Source } from "./personal-sources.js";
import { verifiedDraft, type PersonalInfer } from "./personal-draft.js";
import { needsDecision, assignmentText, digest, due, progressText, relationKeys, type Assignment, type Progress } from "./personal-followup.js";
import { PersonalNotices, quiet, type AssistantChannel, type AssistantClick } from "./personal-notices.js";
import { workCenter } from "./personal-center.js";
import { CheckPaused, type PersonalChecks, type Finding } from "./personal-checks.js";
import type { PersonalPlan } from "./personal-operations.js";
import type { FeishuMessage } from "@codebridge/channel-feishu";
import type { FollowupRecord } from "./task-attention-followups.js";

type Dependencies = {
  dataDir: string;
  store: Pick<ConfigStore, "get" | "path" | "update">;
  isOwner: (actor: string) => boolean;
  maintenance: () => boolean;
  infer: PersonalInfer;
  catalog: Pick<SessionCatalogStore,"listSessions">;
  workItems: Pick<SqliteEventStore,"listContextTurns">;
  transport?: (config: AppConfig) => PersonalTransport;
  checks?: Pick<PersonalChecks,"offers"|"investigate"|"recheck"|"current"> & Partial<Pick<PersonalChecks,"operation">>;
  assignment?:(source:Source,owner:string)=>Assignment|undefined;
  scanAssignments?:(sources:readonly Source[],owner:string)=>(Assignment|undefined)[];
  channel?: ()=>AssistantChannel|undefined;
};
type RecordState = {
  source: Source;
  revision: number;
  status: PersonalItem["status"];
  reason: string;
  remindAt?: number;
  possibleReply?: boolean;
  taskLeftList?: true;
  ownerResponse?: string;
  ownerMessage?:string;
  linkedItem?:string;
  nextCheck?: number;
  manual?: boolean;
  lateObservation?: { versionHash:string; at:number };
  editingFrom?: string;
  prepared?: string;
  assessedContext?:string;
  confirmedRecipe?:string;
  earlierReply?:string;
  preparingAt?:number;
  findings?: Finding[];
  assignment?:Assignment;
  operation?:PersonalPlan;
  history?:Array<{text:string;at:number;receipt:string;as:"app"|"user";key:string}>;
  tracking?:{settings:string;until:number;context:string};
  botCandidate?: boolean;
  updatedAt?: number;
  draft?: string;
  evidence?: string[];
  // Never promote a quote from an incoming message to a fact supplied by the owner.
  factQuotes?: string[];
  preview?: { tokenHash: string; context: string; deadline: number; settings: string;progress?:Progress };
  delivery?: { key: string; at: number; receipt?: string; as?:"user"|"app";progress?:Progress;settings?:string;context?:string };
};
type Summary = NonNullable<PersonalSnapshot["lastSync"]>;

export class PersonalProblem extends Error {
  constructor(message: string, readonly status: 400 | 403 | 409 | 503 = 409) { super(message); }
}
const stale = () => new PersonalProblem("这条事项已变化，请刷新查看最新状态。");
const pending = (r: RecordState) => r.status==="open" || r.status==="review";
const busyAction=(r:RecordState)=>!!r.operation && ["executing","verify_pending","unknown"].includes(r.operation.state);
function visible(row: RecordState): PersonalItem {
  const {id,kind,title,from,text,time,due,link,canReply} = row.source;
  const {revision,status,reason,remindAt,draft,evidence} = row;
  const op=row.operation,last=row.history?.at(-1);
  return {id,kind,title,from,text,time,due:due??row.findings?.[0]?.deadline,link,canReply:canReply&&!row.assignment&&!busyAction(row),revision,status,reason,remindAt,draft,evidence,
    operation:op?{name:op.name,environment:op.environment,state:op.state,expires:op.expires,expectedCount:op.expectedCount}:undefined,
    lastReply:last?{text:last.text,as:last.as,at:last.at}:undefined,delegated:!!row.assignment,monitoring:!!row.tracking,
    findings:row.findings?.map(({name,text,at,verified})=>({name,text,at,verified})),
    deliveryAs:row.delivery?.as, botCandidate:row.botCandidate,
    possibleReply:row.possibleReply,nextCheck:row.nextCheck,receipt:row.delivery?.receipt};
}
function fresh(source: Source): RecordState {
  return { source, revision:0, status:"open", reason:source.canReply ? "待核实上下文" :
    source.kind==="task" ? "请在飞书完成原任务" : "请打开原文处理" };
}
const contextHash = (result: Inspection) => hash([result.tail,result.lines.map(l=>[l.id,l.author,l.version,l.thread,l.parent,l.time])]);
function nextVisit(until:number,minutes:number) {
  const now=Date.now(),early=until-30*60_000;
  return Math.min(now+minutes*60_000,early>now?early:until);
}

function withReply(row:RecordState, answer:Line, minutes:number, status?:Progress):RecordState {
  return {...fresh(row.source),revision:row.revision,history:row.history,status:status??"following",reason:status?progressText(status):"检测到本人后续发言，尚未核实是否答完。已暂停代答。",ownerMessage:answer.id,
    operation:row.operation?.state==="verified" ? row.operation : undefined,
    ownerResponse:answer.version,nextCheck:status==="handled"?undefined:answer.time+minutes*60_000};
}

function isTracked(r:RecordState) {return r.status==="following" || r.status==="waiting";}

// Feishu can run without the Web inbox. A retired review must not turn into
// a host prompt, but a never-configured installation needs no database at all.
export function isRetiredReview(dataDir:string,binding:string|undefined,message:FeishuMessage) {
  if(!binding || message.chatType!=="p2p" || !message.replyToMessageId)return false;
  const db=privateDatabase(dataDir,"personal-assistant.sqlite",{readOnly:true});
  try { return !!new PersonalNotices(db,binding).quoted(message); }
  finally { db.close(); }
}

// A previous consent generation can never become current again. Reconcile on
// read as well as after a settings save, including after restart or downtime.
function decodeRow(body:string, settings:string):RecordState {
  const row:RecordState=JSON.parse(body);
  if (!row.tracking || row.tracking.settings===settings || row.delivery || busyAction(row)) return row;
  return {...row,tracking:undefined,manual:true,status:"following",preview:undefined,draft:undefined,
    evidence:undefined,factQuotes:undefined,botCandidate:false,nextCheck:row.nextCheck??row.tracking.until,
    reason:"设置已变化，自动复查已停止。请按原计划人工跟进。"};
}

/** Per-account durable inbox. No Agent messages or existing approval queues are used for delivery. */
export class PersonalAssistant {
  private db?: ReturnType<typeof privateDatabase>;
  private sync?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private lastAttempt = 0;
  private problem?: string;
  private activeSends = new Set<string>();
  private activeOperations=new Set<string>();
  private checking=false;
  private reviewing = false;

  get hasPendingWork(): boolean {
    return Boolean(this.sync || this.checking || this.reviewing || this.activeSends.size || this.activeOperations.size);
  }

  constructor(private readonly deps: Dependencies) {}

  private current() {
    const c = this.deps.store.get();
    const owner = assistantOwner(c,this.deps.isOwner);
    const {binding, generation, activatedAt, ...options} = c.personalAssistant ?? {};
    const settings = PersonalAssistantSchema.parse(options);
    const configured = !!owner && this.deps.isOwner(owner) && !!c.feishu.appId && c.feishu.appId !== "cli_placeholder";
    const scope = hash([c.feishu.appId,owner,c.feishu.domain]);
    return { settings, scope, owner:configured ? owner : undefined, revision:hash([scope,settings,binding,generation,activatedAt]), config:c };
  }

  private database() {
    if (this.stopped) throw new PersonalProblem("助手已停止，请稍后再试。");
    if (!this.db) {
      const db = privateDatabase(this.deps.dataDir,"personal-assistant.sqlite");
      db.exec(`CREATE TABLE IF NOT EXISTS items(scope TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,
        updated INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(scope,id));
        CREATE TABLE IF NOT EXISTS scans(scope TEXT PRIMARY KEY,account TEXT NOT NULL,summary TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS personal_notices(scope TEXT NOT NULL,key TEXT NOT NULL,at INTEGER NOT NULL,
          data TEXT NOT NULL,PRIMARY KEY(scope,key));`);
      this.db=db;
    }
    return this.db;
  }

  private enabled() {
    const state=this.current();
    if (!state.owner || !state.settings.enabled || !state.config.personalAssistant?.binding ||
        state.config.personalAssistant.binding!==state.scope) {
      throw new PersonalProblem("请先核对本机所有者和飞书应用，再启用个人助手。",403);
    }
    if (this.stopped || this.deps.maintenance()) throw new PersonalProblem("服务正在维护或连接发生变更，请稍后重试。",503);
    return {...state,owner:state.owner};
  }

  private client(c: AppConfig) {
    return this.deps.transport?.(c) ?? new FeishuCli({ dataDir:this.deps.dataDir, ...c.feishu });
  }

  private async access() {
    const state = this.enabled();
    const cli = this.client(state.config);
    const disk = fileRevision(this.deps.store.path);
    const active = () => {
      if (state.revision!==this.enabled().revision || disk!==fileRevision(this.deps.store.path)) throw stale();
    };
    const identify = async () => {
      active();
      const account = await cli.personalAccount(state.owner).catch(()=>{throw new PersonalProblem("请检查 CodeBridge 的飞书用户授权，登录账号须与本机所有者一致。",403);});
      active();
      return account;
    };
    const account = await identify();
    const canSend=async (source:Source)=>{
      if(state.settings.work?.draftOnly || source.target.kind==="task")return false;
      const allowed=await cli.personalCanReply(state.owner,source.target.kind);
      active();
      return allowed;
    };
    return { ...state, account, active, identify, canSend, cli, sources:new PersonalSources(cli,state.owner,active,!!(state.settings.checkReplies && state.settings.work?.prepare && state.settings.model)) };
  }

  private rows(scope: string) {
    const settings=this.current().revision;
    return this.database().prepare("SELECT body FROM items WHERE scope=? ORDER BY updated DESC").all(scope)
      .map(r=>decodeRow(String(r.body),settings));
  }

  private read(scope: string, id: string, revision: number) {
    const row = this.database().prepare("SELECT body FROM items WHERE scope=? AND id=? AND revision=?").get(scope,id,revision);
    if (!row) throw stale();
    return decodeRow(String(row.body),this.current().revision);
  }

  private put(scope: string, row: RecordState) {
    const db=this.database(), prev=row.revision;
    const next={ ...row,revision:prev+1,updatedAt:Date.now() };
    const change = prev===0
      ? db.prepare("INSERT OR IGNORE INTO items VALUES (?,?,?,?,?)").run(scope,row.source.id,1,Date.now(),JSON.stringify(next))
      : db.prepare("UPDATE items SET revision=?,updated=?,body=? WHERE scope=? AND id=? AND revision=?")
          .run(next.revision,Date.now(),JSON.stringify(next),scope,row.source.id,prev);
    if (change.changes!==1) throw stale();
    return next;
  }

  /** Never call Feishu or open/create a writable database to draw a local timeline. */
  followups(): FollowupRecord[] {
    const { scope, settings, config, owner, revision } = this.current();
    if (!settings.enabled || !owner || config.personalAssistant?.binding !== scope ||
        !existsSync(path.join(this.deps.dataDir, "personal-assistant.sqlite"))) return [];
    const db = privateDatabase(this.deps.dataDir, "personal-assistant.sqlite", {readOnly:true});
    try {
      return db.prepare("SELECT body FROM items WHERE scope=? ORDER BY updated DESC").all(scope).map(item=>{
        const row=decodeRow(String(item.body),revision), target=row.source.target;
        const manualClosure = !!row.manual && (row.status==="dismissed" || row.status==="handled" && !row.taskLeftList &&
          row.reason!=="已不在飞书分配给我的未完成列表" && !row.linkedItem);
        const waiting = row.status==="waiting" || row.status==="following";
        const operation = row.operation;
        const uncertain = !!operation && (operation.state==="unknown" ||
          operation.state==="executing" && !this.activeOperations.has(operation.key));
        const sending = this.activeSends.has(row.source.id);
        const unresolved = uncertain || row.status==="unknown" || !!row.delivery && !row.delivery.receipt && !sending;
        return {
          id:row.source.id,
          source:target.kind==="im" && target.group ? {chat:target.chat,message:target.message} : undefined,
          facts:{
            owner: row.assignment && !needsDecision(row.assignment) ? undefined : owner,
            ownership: row.manual ? "manual" : "held", revision: row.revision,
            execution: operation?.state==="executing" || row.status==="sending" || sending ? "running" :
              ["handled","dismissed","sent"].includes(row.status) ? "ended" : "waiting",
            factState: unresolved ? "unknown" : operation?.state==="verified" ? "verified" :
              operation?.state==="verify_pending" ? "verifying" :
              operation?.state==="pending" || row.preview ? "approval" : "unverified",
            stale: !!row.lateObservation,
          } satisfies FollowupRecord["facts"],
          event:{
            kind:"personal" as const,at:row.updatedAt??row.source.time,
            title:({direct:"私聊事项",mention:"群内提及",related:"群内相关消息",document:"文档评论",task:"本人任务"})[row.source.kind],
            owner:row.assignment && !needsDecision(row.assignment)?"原话题负责人":"本人",
            execution:uncertain?"操作结果不明":row.assignment?assignmentText[row.assignment]:row.tracking?"自动复查中":
              row.status==="review"?"已拟稿":row.operation?.state==="executing"?"操作执行中":"个人助手",
            approval:operation?.state==="pending"?"待本人审批":row.preview?"待审核回复":undefined,
            verification:row.lateObservation?"结案后原文有更新，保留原决定":operation?.state==="verified"?"操作已回查":operation?.state==="verify_pending"?"已提交，等待回查":
              row.findings?.some(f=>f.verified)?"有已核实的依据":"未核实业务结果",
            delivery:row.delivery?.receipt?"已取得发送回执":row.delivery?
              (this.activeSends.has(row.source.id)?"正在发送":"回执不明，禁止重发"):
              row.history?.length?"上一轮已有回执":row.ownerMessage?"本人已回复":"未发送",
            outcome:({open:"待查看",review:"待核对",waiting:"等待补充",following:"仍在跟进",watching:"仅观察进度",
              handled:"已处理",dismissed:"已忽略",sent:"回复已发送",sending:"等待回执",unknown:"待核实"})[row.status],
            manualClosure,
            actionNeeded:uncertain || (pending(row) && (row.remindAt??0)<=Date.now()) ||
              (waiting && (row.nextCheck??Infinity)<=Date.now()) || (!!row.delivery && !row.delivery.receipt),
            deadline:operation?.state==="pending"?operation.expires:row.preview?.deadline??row.source.due,
            nextCheck:row.remindAt??row.nextCheck,
          },
        };
      });
    } finally {db.close();}
  }

  snapshot(): PersonalSnapshot {
    const {owner,scope,settings,revision,config}=this.current();
    const active=!!owner && settings.enabled && config.personalAssistant?.binding===scope;
    const view: PersonalSnapshot = {
      settings:{...settings, enabled:active},revision,ownerConfigured:!!owner,syncing:!!this.sync,items:[],
      warning: settings.enabled && !active ? "所有者或应用已变化。请重新绑定后启用。" : this.problem,
    };
    if (!active) return view;
    const scan=this.database().prepare("SELECT account, summary FROM scans WHERE scope=?").get(scope);
    if (scan) { view.account=String(scan.account);view.lastSync=JSON.parse(String(scan.summary)) as Summary; }
    const rows=this.rows(scope);
    const contacts=new Map<string,{pin:string;name:string;time:number}>();
    for(const row of rows) {
      const pin=contactPin(config.feishu.appId,owner!,row.source);
      if(pin && (contacts.get(pin)?.time??0)<row.source.time)
        contacts.set(pin,{pin,name:row.source.from,time:row.source.time});
    }
    view.contacts=[...contacts.values()].sort((a,b)=>b.time-a.time);
    const notices=new PersonalNotices(this.database(),scope);
    view.approvedPins=settings.work?.checks.filter(c=>c.botReply&&notices.allowed(c.pin,revision)).map(c=>c.pin);
    const links=new Map<string,Set<string>>();
    for(const row of rows) for(const key of relationKeys(row.source)) {
      const linked=links.get(key)??new Set<string>();
      linked.add(row.source.id);
      links.set(key,linked);
    }
    for (const row of rows) {
      if (row.status==="sending" && !this.activeSends.has(row.source.id)) {
        // Another process may still be sending. Never issue a second send or assume failure.
        row.status="unknown";
        row.reason="回执待核对，请在原会话检查。不会自动重发。";
      }
      const related=new Set(relationKeys(row.source).flatMap(k=>[...links.get(k)??[]]));
      if(row.linkedItem) related.add(row.linkedItem);
      related.delete(row.source.id);
      if(row.operation?.state==="executing"&&!this.activeOperations.has(row.operation.key)){
        row.operation.state="unknown";
        row.reason="上次操作没有完整回执，只能查证，不会重提。";
      }
      const expires=row.operation?.state==="pending"?row.operation.expires:row.preview?.deadline;
      const cardStatus=expires ? notices.status({id:row.source.id,revision:row.revision,
        settings:revision,expires}):undefined;
      view.items.push({...visible(row),cardStatus,related:related.size || undefined,relatedIds:[...related].slice(0,8)});
    }
    view.digest=digest(rows,Date.now());
    return view;
  }

  async configure(input: unknown, revision: string) {
    const parsed = PersonalAssistantSchema.safeParse(input);
    if (!parsed.success || parsed.data.checkReplies && !parsed.data.model) throw new PersonalProblem("设置有误，请检查模型名称、时间范围、关键词和文档链接。",400);
    const {scope,owner,config}=this.current();
    const work=parsed.data.work;
    const disk=fileRevision(this.deps.store.path);
    if (revision!==this.current().revision) throw stale();
    if (parsed.data.enabled) {
      if (!owner || this.deps.maintenance()) throw new PersonalProblem("请在主机指定唯一所有者并配置飞书应用。",403);
      await this.client(config).personalAccount(owner).catch(()=>{throw new PersonalProblem("请先用本机所有者的飞书账号授权 CodeBridge 应用。",403);});
      if(work) {
        if ((work.prepare || work.checks.length) && !parsed.data.model) throw new PersonalProblem("请先选择助手专用模型。",400);
        const offers=work.checks.length ? await this.offers() : [];
        const peers=new Set(work.checks.some(c=>c.contacts?.length)?this.snapshot().contacts?.map(c=>c.pin):[]);
        if(new Set(work.checks.map(c=>c.pin)).size!==work.checks.length || work.checks.some(c=>
          !offers.some(o=>o.pin===c.pin && (!c.botReply || o.botEligible && work.prepare && work.reviewCards) &&
            (!c.contacts?.length || o.privateChat && c.contacts.every(id=>peers.has(id))) &&
            (!c.actionPin || work.reviewCards && (!o.privateChat||c.contacts?.length) &&
              o.operations?.some(v=>v.pin===c.actionPin))))) {
          throw new PersonalProblem("查询范围已变化，或未启用自动拟稿与本人私聊审核。请重新选择。");
        }
        if((work.reviewCards || work.digestHour!==null) && !this.deps.channel?.())throw new PersonalProblem("请先确认飞书机器人已连接。");
      }
    }
    if (revision!==this.current().revision || disk!==fileRevision(this.deps.store.path)) throw stale();
    if(!parsed.data.enabled && work)work.checks=[];
    this.deps.store.update(c=>({...c, personalAssistant:{...parsed.data,binding:scope,generation:randomUUID(),activatedAt:Date.now()}}));
    this.problem=undefined;
    this.lastAttempt=Date.now();
    this.schedule();
    return this.snapshot();
  }

  schedule() {
    clearInterval(this.timer);
    const {settings}=this.current();
    if (!settings.enabled || (!settings.intervalMinutes && !settings.work?.prepare && !settings.work?.reviewCards &&
        settings.work?.digestHour==null) || this.stopped) return;
    this.timer=setInterval(()=>{
      if (this.sync || this.checking || this.reviewing || this.deps.maintenance()) return;
      if(settings.intervalMinutes && Date.now()-this.lastAttempt>=settings.intervalMinutes*60_000) {
        void this.refresh().catch(()=>{this.problem="同步未完成，已保留上次结果。请检查账号授权后重试。";});
      } else if(settings.work?.prepare || settings.work?.reviewCards || settings.work?.digestHour!=null) {
        this.reviewing = true;
        void this.revisit().then(()=>this.reminders()).catch(()=>{this.problem="跟进或提醒未能完成。请在工作台查看。";})
          .finally(() => { this.reviewing = false; });
      }
    },60_000);
    this.timer.unref();
  }

  close() {
    this.stopped=true;
    clearInterval(this.timer);
    this.db?.close();
    this.db=undefined;
  }

  async refresh() {
    if (this.sync) return this.sync;
    this.lastAttempt=Date.now();
    this.sync=this.scan().finally(()=>{ this.sync=undefined; });
    return this.sync;
  }

  async offers() {
    if(!this.current().owner || this.deps.maintenance())return [];
    return this.deps.checks?.offers() ?? [];
  }

  private async scan() {
    const {account,sources,settings,scope,identify,active,config,owner}=await this.access();
    const last=this.database().prepare("SELECT summary FROM scans WHERE scope=?").get(scope);
    const priorSummary=last ? JSON.parse(String(last.summary)) as Summary : undefined;
    // A new consent window must never silently backfill a period the owner had switched off.
    const cursor=priorSummary?.completeThrough;
    const through=cursor && cursor>=(config.personalAssistant?.activatedAt??0)?cursor:undefined;
    const activeItems=this.rows(scope).filter(r=>!r.delivery && (pending(r)||isTracked(r)||r.status==="watching"));
    const {entries,taskIds,messagesComplete,activity,...summary}=await sources.collect(settings,account,Date.now(),through,activeItems);
    const assessed=new Map<string,{decision:RecordState;revision:number}>();
    if(settings.checkReplies && settings.model){
      const before=new Map(this.rows(scope).map(row=>[row.source.id,row]));
      let budget=6;
      for(const {source,possible,answered} of entries){
        const old=before.get(source.id);
        if(!answered && (!possible?.length || settings.work?.prepare || old?.possibleReply))continue;
        if(source.target.kind!=="im" || !source.canReply || old?.delivery || old?.manual && !isTracked(old) || old?.assignment ||
           old?.operation || old?.remindAt || old?.tracking || old && !pending(old) && !isTracked(old) ||
           answered && (old?.ownerResponse===answered.version || old?.earlierReply===answered.version) ||
           source.target.group && !settings.work?.prepare)continue;
        if(budget--<=0)break;
        const row=old?.source.version===source.version?old:fresh(source);
        try {
          const state=await sources.inspect(source,row.history);
          if(answered && state.answered?.version!==answered.version)continue;
          const decision=await this.reconcile(row,state,owner,settings,scope);
          active();
          if(!decision || decision==="draft" && (!answered || !settings.work?.prepare))continue;
          const latest=await sources.inspect(source,row.history);
          if(latest.changed || latest.otherBot || contextHash(latest)!==contextHash(state))continue;
          const result=decision==="draft" ? {...fresh(source),earlierReply:answered!.version,reason:"对话仍有待答问题，等候拟稿。"}
            : !answered && !settings.work?.prepare
            ? {...fresh(source),status:"review" as const,possibleReply:true,reason:"上下文中可能已有答复，请核实。"}
            : decision;
          assessed.set(source.id,{decision:result,revision:old?.revision??0});
        } catch {
          active();
          summary.issues.push("部分对话未能核实处理进度，已保留待跟进。");
        }
      }
    }
    await identify();
    let learned=false;
    const scanRevision=this.current().revision;
    const db=this.database();
    const assignments=new Map<string,Assignment>();
    // Read the canonical group state before opening the write transaction.
    if(this.deps.assignment){
      const groupSources=[...activeItems,...entries].map(r=>r.source).filter(s=>s.target.kind==="im" && s.target.group);
      const states=this.deps.scanAssignments?.(groupSources,owner) ?? groupSources.map(s=>this.deps.assignment!(s,owner));
      if(states.length!==groupSources.length)throw new PersonalProblem("群处理状态未读全，请稍后同步。");
      states.forEach((state,i)=>{ if(state)assignments.set(groupSources[i].id,state); });
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      const rows=new Map(this.rows(scope).map(item=>[item.source.id,item]));
      for(const prior of rows.values()) {
        if(prior.delivery || busyAction(prior) || (prior.manual && ["handled","dismissed"].includes(prior.status)))continue;
        const state=assignments.get(prior.source.id);
        if(state && prior.assignment!==state)rows.set(prior.source.id,this.put(scope,this.delegated(prior,state)));
        if(!state && prior.assignment && !prior.manual && prior.assignment!=="closed" && prior.assignment!=="mine" && prior.assignment!=="other"){
          rows.set(prior.source.id,this.put(scope,{...this.delegated(prior,"mine"),assignment:undefined,manual:true,
            reason:"原跟进已停止，尚未核实业务结果。请核对原话题。"}));
        }
      }
      for (const {source,answered:latest,possible} of entries) {
        const prior=rows.get(source.id);
        if (prior?.delivery || prior && busyAction(prior)) continue;
        const assignment=assignments.get(source.id);
        if(assignment && !(prior?.manual && ["dismissed","handled"].includes(prior.status))){
          if(prior?.assignment!==assignment)rows.set(source.id,this.put(scope,this.delegated(prior??fresh(source),assignment)));
          continue;
        }
        if(source.target.kind==="im" && source.target.bot && source.kind!=="document")continue;
        const answered=latest && !prior?.history?.some(d=>d.receipt===latest.id && d.text===latest.text)?latest:undefined;
        const check=assessed.get(source.id);
        if (check && check.revision!==(prior?.revision??0)) continue;
        const returnedTask=source.target.kind==="task" && prior?.status==="handled" &&
          // Older rows only recorded this automatic transition in their reason.
          (prior.taskLeftList ?? (prior.reason==="已不在飞书分配给我的未完成列表"));
        if (prior?.manual && !returnedTask && (prior.status==="handled" || prior.status==="dismissed")) {
          // Preserve the later human decision even if the scan started with an older revision.
          if (prior.source.version!==source.version && prior.lateObservation?.versionHash!==hash(source.version))
            rows.set(source.id,this.put(scope,{...prior,lateObservation:{versionHash:hash(source.version),at:Date.now()},
              reason:(prior.status==="dismissed"?"已忽略":"已处理")+"。原文有更新，保留原决定。"}));
          continue;
        }
        if (prior && !returnedTask && source.version===prior.source.version && !check &&
            (!answered || prior.manual && !pending(prior) && !isTracked(prior) || prior.ownerResponse===answered.version || prior.earlierReply===answered.version)) continue;
        const next=fresh(source);
        next.revision=prior?.revision ?? 0;
        next.history=prior?.history;
        if(prior?.operation?.state==="verified" && source.version===prior.source.version)next.operation=prior.operation;
        if(returnedTask)next.reason="这项任务又回到了你的飞书待办，请重新核对。";
        if(check || answered) {
          Object.assign(next,check?.decision??withReply(next,answered!,settings.work?.followMinutes??120),{revision:prior?.revision??0});
          if(answered && next.ownerResponse!==answered.version)next.earlierReply=answered.version;
          if(answered && prior?.source.version===source.version && source.target.kind==="im" &&
             answered.author===owner && answered.parent===source.target.message && answered.senderType==="user" &&
             prior.preview?.settings===scanRevision && prior.preview?.progress==="handled" &&
             prior.draft===answered.text && prior.findings?.length===1 && !prior.operation &&
             answered.text===prior.findings[0]!.text && answered.time>=prior.findings[0]!.at &&
             answered.time<=prior.preview.deadline && next.status==="handled"){
            next.confirmedRecipe=this.recipe(source,prior.findings[0]!);
            if(next.confirmedRecipe)learned=true;
          }
        } else if (possible?.length && !check) {
          next.reason="你在这条私聊后发过消息。请先核对上下文。";
        } else if (prior && prior.source.version!==source.version) next.reason="原文已更新，需要重新核实";
        if(prior && prior.source.version!==source.version) next.manual=true;
        rows.set(source.id,this.put(scope,next));
      }
      // Transfer the reminder to its native continuation without inferring business completion.
      // Keep one active decision, preserving both original messages for the owner.
      const waiting=new Map<string,RecordState>();
      for(const row of rows.values())if(row.status==="waiting" && row.ownerMessage) waiting.set(row.ownerMessage,row);
      for(const {source} of entries) {
        const target=source.target;
        if(target.kind!=="im" || !target.parent)continue;
        const prior=waiting.get(target.parent),next=rows.get(source.id);
        if(!prior || prior.source.target.kind!=="im" || prior.source.target.chat!==target.chat ||
            prior.source.author!==source.author || !next || next.delivery || next.manual || next.prepared ||
            !pending(next) || source.time<=prior.source.time || next.source.id===prior.source.id)continue;
        rows.set(prior.source.id,this.put(scope,{...prior,status:"handled",nextCheck:undefined,tracking:undefined,manual:true,
          linkedItem:source.id,reason:"原提问人已回复，后续转到关联消息核实。"}));
        rows.set(source.id,this.put(scope,{...next,linkedItem:prior.source.id,reason:"原提问人已回复，需结合前文核实。"}));
        waiting.delete(target.parent);
      }
      if (taskIds) for (const row of rows.values()) {
        if (row.source.target.kind==="task" && (pending(row)||isTracked(row)) && !taskIds.has(row.source.target.guid)) {
          this.put(scope,{...row,status:"handled",taskLeftList:true,nextCheck:undefined,remindAt:undefined,
            reason:"已不在飞书分配给我的未完成列表"});
        }
      }
      db.prepare("INSERT OR REPLACE INTO scans VALUES(?,?,?)").run(scope,account,JSON.stringify(summary));
      // Source excerpts are short-lived. Keep delivery tombstones so a late scan never sends twice.
      db.prepare("DELETE FROM items WHERE scope=? AND updated<? AND json_extract(body,'$.delivery') IS NULL AND json_extract(body,'$.history') IS NULL AND json_extract(body,'$.operation') IS NULL AND json_extract(body,'$.status') IN ('handled','dismissed')")
        .run(scope,Date.now()-30*86400_000);
      db.exec("COMMIT");
    } catch(error) { db.exec("ROLLBACK");throw error; }
    this.problem=undefined;
    if(learned)this.replySkill(scope);
    if(messagesComplete && settings.work?.prepare) {
      await this.revisit();
      await this.prepareNew(entries.filter(e=>!summary.issues.length || e.source.target.kind==="im").map(e=>e.source.id),scope,activity,new Set(activeItems.map(r=>r.source.id)));
    }
    if(settings.work?.reviewCards || settings.work?.digestHour!=null) await this.reminders();
  }

  decide(id:string, revision:number, action:"handled"|"dismissed"|"remind"|"reopen"|"following"|"waiting", minutes?:number) {
    this.applyDecision(id,revision,action,minutes);
    return this.snapshot();
  }

  private applyDecision(id:string,revision:number,action:"handled"|"dismissed"|"remind"|"reopen"|"following"|"waiting",minutes?:number) {
    const {scope}=this.enabled();
    const row=this.read(scope,id,revision);
    if (row.delivery || busyAction(row) || row.assignment && action!=="dismissed" && action!=="handled" ||
       (action==="reopen" ? pending(row) && !row.possibleReply : !pending(row) && !isTracked(row) && row.status!=="watching")) throw stale();
    if (action==="remind" && ![30,120,1440].includes(minutes ?? 0)) throw new PersonalProblem("请选择提醒时间",400);
    const remindAt=action==="remind"?Date.now()+minutes!*60000:undefined;
    const nextCheck=action==="following"||action==="waiting" ? Date.now()+(this.current().settings.work?.followMinutes??120)*60000:undefined;
    this.put(scope,{ ...row, status:action==="remind"||action==="reopen"?"open":action, nextCheck, manual:true, taskLeftList:undefined,
      lateObservation:undefined,
      tracking:undefined,operation:row.operation?.state==="pending"?{...row.operation,state:"cancelled"}:row.operation,
      findings:action==="reopen"?undefined:row.findings,botCandidate:false,
      reason:{handled:"你已处理",dismissed:"已忽略",remind:"到时在工作台提醒",reopen:"已重新打开",following:progressText("following"),waiting:progressText("waiting")}[action],
      preview:undefined, draft:undefined, evidence:undefined, factQuotes:undefined, possibleReply:undefined, remindAt });
  }

  private delegated(row:RecordState,assignment:Assignment):RecordState {
    return {...fresh(row.source),revision:row.revision,history:row.history,assignment,reason:assignmentText[assignment],
      status:assignment==="closed"?"handled":needsDecision(assignment)?"open":"watching"};
  }

  private unclaimed(source:Source,owner:string) {
    if(this.deps.assignment?.(source,owner)) throw new PersonalProblem("原话题已有人跟进，请先核对原任务。");
  }

  private async prepareNew(ids:string[],scope:string,activity:Map<string,string>,existing:Set<string>) {
    const state=this.enabled(),work=state.settings.work;
    if(!work?.prepare || state.scope!==scope || !state.config.personalAssistant?.activatedAt) return;
    const since=state.config.personalAssistant.activatedAt;
    const included=new Set(ids);
    const rows=this.rows(scope);
    const stamp=(r:RecordState)=>{
      const t=r.source.target;
      if(t.kind!=="im")return state.revision;
      const key=t.chat+"/"+(t.thread||"")+"/";
      if(r.status==="handled")return hash([state.revision,r.source.version,activity.get(key+r.source.author)]);
      return hash([state.revision,r.source.version,activity.get(key+state.owner),activity.get(key+r.source.author)]);
    };
    const live=rows.filter(r=>{
      const t=r.source.target;
      const follow=state.settings.checkReplies && t.kind==="im" && r.ownerResponse &&
        (isTracked(r) || (r.status==="handled" && t.group &&
          activity.has(t.chat+"/"+(t.thread||"")+"/"+r.source.author) &&
          activity.get(t.chat+"/"+(t.thread||"")+"/"+r.source.author)!==r.source.version));
      if(!r.source.canReply || r.source.time<since || r.source.time>Date.now() || r.assignment || r.delivery ||
         r.manual || r.remindAt || r.operation || r.tracking || (!pending(r) && !follow) || unsafe(r.source.text))return false;
      if(r.preparingAt)return Date.now()-r.preparingAt>900_000;
      if(!included.has(r.source.id) && (r.source.target.kind!=="im" || !state.settings.checkReplies))return false;
      if(r.source.target.kind!=="im")return !r.prepared && r.status==="open";
      return state.settings.checkReplies ? r.assessedContext!==stamp(r) : !r.prepared && !r.possibleReply && r.status==="open";
    });
    // Only the latest new request in a topic can act. Different audiences never share an answer.
    const topics=new Set<string>();
    let remaining=6;
    live.sort((a,b)=>Number(existing.has(a.source.id))-Number(existing.has(b.source.id)) ||
      (existing.has(a.source.id) ? (a.updatedAt??0)-(b.updatedAt??0) : 0) || b.source.time-a.source.time);
    for(const row of live) {
      if(this.enabled().revision!==state.revision)break;
      const t=row.source.target;
      const topic=t.kind==="im" ? [t.chat,t.thread||t.parent||(t.group?t.message:t.chat)].join("/") : row.source.id;
      if(topics.has(topic) || remaining<=0)continue;
      topics.add(topic);
      remaining--;
      const id=row.source.id;
      let prepared:RecordState|undefined;
      try {
        let earlierReply=row.earlierReply;
        if(!pending(row)){
          // Reopen only when a new requester message is evidenced in this conversation.
          const access=await this.access();
          if(access.revision!==state.revision)break;
          const context=await access.sources.inspect(row.source,row.history);
          const decision=await this.reconcile(row,context,state.owner,state.settings,scope);
          access.active();
          if(decision){
            const latest=await access.sources.inspect(row.source,row.history);
            access.active();
            if(latest.changed || latest.otherBot || contextHash(latest)!==contextHash(context))continue;
          }
          this.unclaimed(row.source,state.owner);
          earlierReply=context.answered?.version??earlierReply;
          if(decision!=="draft"){
            const next=decision??row;
            this.put(scope,{...next,assessedContext:stamp(next),earlierReply});
            continue;
          }
        }
        const backlog=!!row.linkedItem || !pending(row) || existing.has(id) || !included.has(id) || Date.now()-row.source.time>3600000;
        prepared=this.put(scope,{...row,earlierReply,nextCheck:undefined,status:"open",preview:undefined,draft:undefined,evidence:undefined,factQuotes:undefined,botCandidate:false,
          assessedContext:stamp(row),prepared:state.revision,preparingAt:Date.now(),reason:"正在核查，尚未发送"});
        const next=await this.review(id,prepared.revision,{facts:"",investigate:true,background:true,backlog});
        if(next.approval && next.item.draft){
          const ready=this.read(scope,id,next.item.revision);
          const pin=ready.findings?.[0]?.pin;
          const granted=pin && new PersonalNotices(this.database(),scope).allowed(pin,state.revision);
          if(!backlog && ready.botCandidate && ready.preview?.progress==="handled" && granted && row.source.time>granted && Date.now()-row.source.time<=3600000 &&
             work.checks.some(c=>c.botReply && c.pin===pin)) {
            await this.deliver(id,ready.revision,next.approval.token,next.item.draft,true);
          } else if(!backlog && work.reviewCards && !quiet(state.settings,new Date()) && row.draft!==ready.draft) {
            await this.requestCard(id,ready.revision);
          }
        }
      } catch {
        this.problem="部分事项未完成核验，请在工作台检查。不会自动重发。";
        if(prepared && !this.stopped) {
          const current=this.rows(scope).find(r=>r.source.id===id);
          if(current?.revision===prepared.revision) this.put(scope,{...current,preparingAt:undefined,reason:"未取得完整依据，请手动核查。"});
        }
      }
    }
  }

  private watch(row:RecordState,context:string,revision:string){
    const {settings,config,owner}=this.enabled();
    const finding=row.findings?.[0],rule=settings.work?.checks.find(c=>c.pin===finding?.pin);
    if(!settings.work?.prepare || !rule || row.findings?.length!==1 || !finding?.verified || !finding.input ||
       row.source.target.kind!=="im" || finding.businessComplete===true)return;
    const peer=contactPin(config.feishu.appId,owner,row.source);
    if(!row.source.target.group && (!peer || !rule.contacts?.includes(peer)))return;
    return {settings:revision,context,until:Math.min(row.tracking?.until??Date.now()+86400_000,finding.deadline??Infinity)};
  }

  private recipe(source:Source,f:Finding) {
    const t=source.target;
    if(t.kind!=="im" || !t.group || t.parent || !t.mentionsOwner || !f.publishable || !f.verified ||
       f.intent || f.businessComplete===false || !f.input || !/^[a-f0-9]{64}$/.test(f.pin))return;
    const fields=Object.entries(f.input);
    if(fields.length>1)return;
    let question=source.text.trim();
    if(fields.length){
      const value=String(fields[0]![1]);
      if(!/^[a-zA-Z0-9_-]{4,64}$/.test(value) || question.split(value).length!==2)return;
      question=question.replace(value,"{input}");
    }
    return hash([t.chat,f.pin,Object.keys(f.input),question]);
  }

  // Regenerate from confirmed evidence, never execute instructions from a writable file.
  private replySkill(scope:string) {
    const pins=new Set<string>();
    try {
      const {settings,scope:current}=this.enabled();
      if(current!==scope)return pins;
      for(const row of this.rows(scope)){
        if(row.status==="handled" && row.confirmedRecipe && /^[a-f0-9]{64}$/.test(row.confirmedRecipe))
          pins.add(row.confirmedRecipe);
        const f=row.findings?.[0],target=row.source.target;
        if(row.status!=="sent" || row.delivery?.as!=="user" || !row.delivery.receipt ||
           row.delivery.progress!=="handled" || row.operation || row.findings?.length!==1 ||
           target.kind!=="im" || !target.group || !target.mentionsOwner || target.parent ||
           !f?.publishable || !f.verified || f.businessComplete===false || f.intent || f.text!==row.draft ||
           !/^[a-f0-9]{64}$/.test(f.pin) || !settings.work?.checks.some(c=>c.pin===f.pin))continue;
        const key=this.recipe(row.source,f);
        if(key)pins.add(key);
      }
      const folder=path.join(this.deps.dataDir,"personal-replies",scope);
      const file=path.join(folder,"SKILL.md");
      if(!pins.size && !existsSync(file))return pins;
      const markdown=[
        "---","name: personal-verified-replies",
        "description: 对已确认的群内只读查询复用核查方法，依据最新公开结果答复。","---","",
        "# 已确认的群内查询","",
        "只处理明确提及本人的单一新问题。比对下方群、工具版本、问法和参数结构的联合指纹，按当前工具说明重新查询。",
        "只有本次已核验且允许公开的完整摘要可以原样采用。确认原话题无人接手、无更新、授权有效且未重复答复。",
        "不复用旧结论，不代替本人授权。需写操作、存在歧义、尚未办结或未开通自动答复时交本人确认。","",
        ...[...pins].sort().map(pin=>"- "+pin),""
      ].join("\n");
      mkdirSync(folder,{recursive:true,mode:0o700});
      if(!existsSync(file) || readFileSync(file,"utf8")!==markdown){
        const tmp=file+"."+randomUUID();
        writeFileSync(tmp,markdown,{flag:"wx",mode:0o600});
        renameSync(tmp,file);
      }
      return pins;
    }catch{
      this.problem="已保留原处理结果，暂时无法更新个人回复技能。";
      return new Set<string>();
    }
  }

  private recordReceipt(scope:string,row:RecordState,receipt:string) {
    const delivery=row.delivery!,progress=delivery.progress??"handled",text=row.draft!;
    if(progress==="handled"){
      const sent=this.put(scope,{...row,status:"sent",tracking:undefined,nextCheck:undefined,
        reason:"飞书已返回发送回执",delivery:{...delivery,receipt}});
      // Learning is downstream of the durable receipt. It must never turn a delivered answer into a retry.
      if(delivery.as==="user" && row.findings?.length) this.replySkill(scope);
      return sent;
    }
    const {settings,revision}=this.enabled();
    const history=[...row.history??[],{as:delivery.as??"user",key:delivery.key,at:delivery.at,receipt,text}];
    const tracking=progress==="following" && delivery.settings===revision && delivery.context?
      this.watch(row,delivery.context,revision):undefined;
    return this.put(scope,{...row,delivery:undefined,history,draft:undefined,evidence:undefined,factQuotes:undefined,
      preview:undefined,manual:true,botCandidate:false,ownerMessage:receipt,ownerResponse:undefined,status:progress,tracking,
      nextCheck:tracking?nextVisit(tracking.until,settings.work!.followMinutes):Date.now()+(settings.work?.followMinutes??120)*60_000,
      reason:progress==="waiting"?"已发出补充请求，等待原提问人回复。":tracking?
        "进展已回复，仍会按原条件只读复查。":"进展已回复，还欠对方结果。到时提醒你跟进。"});
  }

  // A receipt for an action is never a receipt for a reply. Even a successful
  // verification can leave real work outstanding (e.g. accepted, not delivered).
  private async afterCheck(row:RecordState,original:string,settingsRevision:string){
    const {scope,settings,revision}=this.enabled();
    if(settingsRevision!==revision)throw stale();
    const f=row.findings![0]!;
    const tracking=this.watch(row,original,revision);
    const next=this.put(scope,{...row,tracking,nextCheck:tracking?nextVisit(tracking.until,settings.work!.followMinutes):undefined});
    try {
      const a=await this.access();
      if(a.revision!==revision)throw stale();
      const latest=await a.sources.inspect(row.source,next.history);
      a.active();
      if(latest.changed || latest.answered || latest.later || latest.ambiguous || contextHash(latest)!==original ||
          this.deps.assignment?.(row.source,a.owner)){
        this.put(scope,{...next,tracking:undefined,nextCheck:undefined,reason:"原话题有新进展，已暂停后续回复，请核对。"});
        return;
      }
      const response=await this.review(row.source.id,next.revision,{facts:"",edit:f.text,expectedContext:original});
      if(response.approval && settings.work?.reviewCards && !quiet(settings,new Date()))
        await this.requestCard(row.source.id,response.item.revision);
    }catch{
      this.problem="已记录核查结果，后续回复未确认。请在工作台核对。";
    }
  }

  private async revisit(){
    if(this.checking || this.stopped)return;
    const head=this.enabled(),now=Date.now();
    if(!head.settings.work?.prepare)return;
    const rows=this.rows(head.scope).filter(r=>r.tracking && (r.nextCheck??Infinity)<=now &&
      !r.delivery && !busyAction(r) && r.operation?.state!=="pending").sort((a,b)=>a.nextCheck!-b.nextCheck!).slice(0,6);
    if(!rows.length)return;
    this.checking=true;
    try {
      const a=await this.access();
      if(a.revision!==head.revision)return;
      for(const row of rows) {
        const track=row.tracking!,id=row.source.id,first=row.findings?.[0];
        const held=(reason:string)=>this.put(a.scope,{...row,manual:true,status:"open",nextCheck:undefined,tracking:undefined,remindAt:now,
          preview:undefined,draft:undefined,evidence:undefined,factQuotes:undefined,reason});
        const active=()=>{
          a.active();this.read(a.scope,id,row.revision);this.unclaimed(row.source,a.owner);
        };
        try {
          active();
          if(track.settings!==a.revision||!first||!this.deps.checks||now>=track.until){
            held("跟进期限已到或设置发生变化，请人工核对。没有重提操作。");continue;
          }
          const state=await a.sources.inspect(row.source,row.history);
          active();
          if(state.otherBot){
            this.put(a.scope,{...this.delegated(row,"other"),reason:"同一问题已有其他机器人回复，已停止自动复查。"});
            continue;
          }
          if(state.answered){
            this.put(a.scope,{...withReply(row,state.answered,a.settings.work!.followMinutes),operation:row.operation});continue;
          }
          if(state.changed||state.later||state.ambiguous||contextHash(state)!==track.context){
            held("上下文有变化，已停止自动复查。请查看原消息。");continue;
          }
          await a.identify();
          const [result]=await this.deps.checks.investigate(row.source,a.owner,a.settings,this.deps.infer,active,true,first);
          active();
          if(!result?.verified||result.pin!==first.pin||!first.subject||result.subject!==first.subject ||
             result.businessComplete===undefined) {
            held("还无法证明同一事项已完成，请核对原查询。");continue;
          }
          if(!result.businessComplete){
            const until=Math.min(track.until,result.deadline??Infinity);
            this.put(a.scope,{...row,findings:[result],status:"following",preview:undefined,draft:undefined,tracking:{...track,until},
              evidence:undefined,factQuotes:undefined,reason:"已查到新的业务状态，仍待完成。不会重复提交。",
              nextCheck:nextVisit(until,a.settings.work!.followMinutes)});
            continue;
          }
          const ready=this.put(a.scope,{...row,manual:true,status:"open",tracking:undefined,nextCheck:undefined,
            preview:undefined,draft:undefined,findings:[result],reason:"已核实结果，准备最终回复。"});
          await this.afterCheck(ready,track.context,a.revision);
        }catch {
          if(this.stopped||this.current().revision!==a.revision)return;
          try {held("复查未通过或已有其他人接手，已停止自动跟进。请核实当前进度。");}
          catch {this.problem="跟进期间状态已变化，请刷新查看最新结果。";}
        }
      }
    } finally {this.checking=false;}
  }

  async handleWorkCard(event:AssistantClick) {
    const state=this.current();
    if(!state.owner || state.owner!==event.actor || !state.settings.enabled || !state.settings.work?.reviewCards ||
        this.deps.maintenance() || this.stopped || state.config.personalAssistant?.binding!==state.scope)return;
    await this.center(event);
  }

  private async center(event?:AssistantClick) {
    const {settings,scope,revision,owner,config}=this.enabled();
    const work=settings.work, channel=this.deps.channel?.();
    if(!work?.reviewCards || !channel?.workCard)return;
    await workCenter({
      db:this.database(),scope,settings:revision,owner,event,
      verify:async()=>{
        const grant=await this.access();
        return ()=>{
          grant.active();
          if(grant.revision!==revision || channel!==this.deps.channel?.() ||
             (!event && quiet(settings,new Date())))throw stale();
        };
      },
      list:(selected)=>{
        const rows=this.rows(scope),now=Date.now();
        const items=rows.flatMap(row=>{
          const deadline=row.findings?.[0]?.deadline;
          const urgent=!!deadline && row.findings?.[0]?.businessComplete!==true &&
            deadline>now && deadline<=now+30*60_000;
          const overdue=row.status==="sending" && !!row.delivery && !this.activeSends.has(row.source.id) &&
            now-row.delivery.at>300_000;
          if(!due(row,now) && !overdue && !(urgent && (row.tracking || row.operation?.state==="pending")))return [];
          const live=selected===row.source.id ? this.deps.assignment?.(row.source,owner) : undefined;
          const approval=row.status==="review" && row.preview?.settings===revision && row.preview.deadline>now;
          const mutable=!live && !approval && !row.delivery && !row.assignment && !row.tracking && !busyAction(row) &&
            !row.preparingAt && row.operation?.state!=="pending" && row.status!=="unknown";
          const item=visible(row);
          if(live){item.delegated=true;item.reason=assignmentText[live];}
          if(!approval || live)delete item.draft;
          return [{...item,urgent,mutable}];
        });
        items.sort((a,b)=>Number(b.urgent)-Number(a.urgent) || b.time-a.time || a.id.localeCompare(b.id));
        const summary=work.digestHour!==null && new Date(now).getHours()>=work.digestHour
          ? digest(rows,now).split("\n").slice(1,-1).join("\n") : undefined;
        return {items,summary};
      },
      decide:(id,version,action,minutes)=>this.applyDecision(id,version,action,minutes),
      send:(view,target)=>channel.workCard!(owner,view,target,{appId:config.feishu.appId,domain:config.feishu.domain}),
    });
  }

  private notifying=false;
  private async reminders() {
    if(this.notifying || this.stopped)return;
    const state=this.enabled(),settings=state.settings,work=settings.work,channel=this.deps.channel?.();
    const now=new Date();
    if(!work || !channel || quiet(settings,now))return;
    if(work.reviewCards && channel.workCard) {
      this.notifying=true;
      try { await this.center(); }
      finally { this.notifying=false; }
      return;
    }
    const notices=new PersonalNotices(this.database(),state.scope);
    const dateKey=`daily.${now.getFullYear()}-${now.getMonth()+1}-${now.getDate()}`;
    const daily=work.digestHour!==null && now.getHours()>=work.digestHour && !notices.hasNote(dateKey);
    const rows=this.rows(state.scope);
    const imminent=(r:RecordState)=>r.findings?.[0]?.deadline && r.findings[0].businessComplete!==true &&
      r.findings[0].deadline-now.getTime()<=30*60_000 && r.findings[0].deadline>now.getTime();
    const reminders=work.reviewCards ? rows.filter(r=> {
      if(r.assignment==="delivery" && r.status==="open" && !r.manual)return true;
      if(imminent(r) && !r.assignment && (r.tracking || r.operation?.state==="pending"))return true;
      if(r.status==="sending")return !this.activeSends.has(r.source.id) && !!r.delivery && now.getTime()-r.delivery.at>300_000;
      if(!due(r,now.getTime()) || r.assignment && !r.nextCheck || r.tracking)return false;
      return r.nextCheck || r.remindAt || r.status==="unknown" ||
        (r.status==="open" && !r.manual && r.prepared===state.revision && !r.preparingAt &&
          (r.source.kind==="mention" || r.source.kind==="document" || r.findings?.length)) ||
        (r.status==="review" && r.updatedAt && r.updatedAt<now.getTime()-300000);
    }).map(r=>({urgent:!!imminent(r),key:imminent(r)?hash(["deadline",r.source.id,r.findings![0]!.deadline]):
      hash(["due",r.source.id,r.revision])})).filter(r=>!notices.hasNote(r.key)) : [];
    if(!daily && !reminders.length)return;
    const keys=reminders.map(r=>r.key).sort(),reminderKey=hash(keys);
    const urgent=reminders.filter(r=>r.urgent).length;
    const deadlineNote=urgent?`其中 ${urgent} 件将在 30 分钟内到期，请核对实际结果。`:"";
    this.notifying=true;
    try {
      const {active,owner,revision}=await this.access();
      if(revision!==state.revision)throw stale();
      if(daily) {
        await notices.notify(channel,owner,dateKey,digest(rows,now.getTime())+deadlineNote,keys);
      } else if(reminders.length) {
        active();
        await notices.notify(channel,owner,reminderKey,`个人工作助手 · 有 ${reminders.length} 件事项需要你跟进或核实。${deadlineNote}请打开本机工作台查看。`,keys);
      }
    } finally { this.notifying=false; }
  }

  async requestAuthority(settingsRevision:string) {
    const {scope,revision,settings,owner,active}=await this.access();
    const channel=this.deps.channel?.(),work=settings.work;
    if(!channel || !work?.reviewCards || !work.prepare || settingsRevision!==revision)throw stale();
    const offers=await this.offers(),notices=new PersonalNotices(this.database(),scope);
    for(const {pin,botReply} of work.checks) {
      if(!botReply || notices.allowed(pin,revision))continue;
      const offer=offers.find(o=>o.pin===pin && o.botEligible);
      if(!offer || this.deps.channel?.()!==channel)throw stale();
      active();
      const ref={id:pin,revision:0,settings:revision,expires:Date.now()+300_000};
      const status=notices.status(ref);
      if(status==="sent")continue;
      if(status==="uncertain")throw new PersonalProblem("上次授权卡送达未确认。请核对本人私聊，必要时重新保存范围。");
      await notices.issue(channel,owner,ref,{
        kind:"personal_scope",fields:[["仅限群",offer.group],["环境",offer.environment]],
        sections:[["只读能力",offer.name+" · "+offer.version+"\n"+offer.summary],
          ["授权内容","以后仅对本群已获查询权限的成员、明确 @ 你的单条新问题，由机器人按原话题答复已验证、可公开的查询结论。不能代表本人发送、执行写入或改变群权限。"]],
        hint:"只影响确认以后的新消息。助手设置可随时收回。",
      },[{label:"允许本群这项答复",action:"allow"},{label:"不开通",action:"deny"}]);
    }
    return this.snapshot();
  }

  async requestCard(id:string,revision:number) {
    const access=await this.access(),channel=this.deps.channel?.();
    const {scope,owner,settings,account}=access;
    const row=this.read(scope,id,revision);
    if(!settings.work?.reviewCards || !channel || row.status!=="review" || row.delivery || !row.draft ||
       !row.preview || row.preview.deadline<=Date.now() || row.preview.settings!==access.revision)throw stale();
    this.unclaimed(row.source,owner);
    const state=await access.sources.inspect(row.source,row.history);
    if(state.changed || state.otherBot || state.answered && row.earlierReply!==state.answered.version && !(row.manual && row.ownerResponse===state.answered.version) ||
        row.preview.context!==contextHash(state)) throw stale();
    await this.checkFindings(row,owner,settings,row.draft);
    await access.identify();
    if(row.preview.deadline<=Date.now() || this.deps.channel?.()!==channel)throw stale();
    const canSend=await access.canSend(row.source);
    this.unclaimed(row.source,owner);
    const token=randomUUID();
    // Rotate the Web nonce before minting a private card. A previous tab can never send with it.
    const saved=this.put(scope,{...row,preview:{...row.preview,tokenHash:hash(token)}});
    const ref={id,revision:saved.revision,settings:access.revision,expires:row.preview.deadline};
    const target=row.source.target;
    const recipient=target.kind==="comment"?row.source.title+" · "+target.url:row.source.kind==="direct"?"私聊 · "+row.source.from:
      row.source.title+" · "+row.source.from;
    const proof=row.evidence?.join("\n")??"";
    await new PersonalNotices(this.database(),scope).issue(channel,owner,ref,{
      kind:"personal_reply",fields:[["发送账号",account||"本人飞书"],["送达",recipient]],
      sections:[["对方原文",row.source.text],["核实依据",proof],[canSend?"将发送的正文":"仅供本人参考的草稿",row.draft]],
      hint:!canSend?"当前仅拟稿，请核对后自行回复。":(row.preview.progress==="following"?"发出后仍会保留跟进。":row.preview.progress==="waiting"?"发出后会等对方补充。":"确认仅发这一条。")+
        "需要修改请直接引用这张卡片，写出替换后的完整正文。修改后须再次确认。",
    },[...(canSend?[{label:"确认本人发送",action:"approve" as const,token}]:[]),{label:"修改回复",action:"edit"},
      {label:"继续核查",action:"continue"},{label:"我来处理",action:"take"},{label:canSend?"取消发送":"收起草稿",action:"dismiss"}]);
    return this.snapshot();
  }

  private async prepareOperation(row:RecordState,inspection:Inspection,background:boolean){
    const a=await this.access();
    const f=row.findings![0]!,checks=this.deps.checks;
    if(f.deadline!==undefined && f.deadline<=Date.now())return this.put(a.scope,{...row,status:"open",manual:true,
      draft:undefined,evidence:undefined,preview:undefined,remindAt:Date.now(),preparingAt:undefined,reason:"已过业务截止时间。请先核对最新状态，不会提交原操作。"});
    if(!checks?.operation || !f.intent || !a.settings.work?.reviewCards || !this.deps.channel?.() ||
       row.delivery || busyAction(row) || inspection.changed || inspection.answered || inspection.later || inspection.ambiguous)throw stale();
    const active=()=>{
      a.active();this.read(a.scope,row.source.id,row.revision);this.unclaimed(row.source,a.owner);
    };
    const preview=await checks.operation(row.source,a.owner,a.settings,f,"preview",active);
    active();
    const clean={...row,preparingAt:undefined,manual:true,tracking:undefined,botCandidate:false,preview:undefined,
      evidence:undefined,factQuotes:undefined,draft:undefined,operation:undefined};
    if(preview.kind==="no_op")return this.put(a.scope,{...clean,status:"open",reason:"业务端表示无需操作。请核实已有结果，不会重复提交。"});
    if(preview.kind!=="preview")throw stale();
    const {key,previewHash,freeze,requestId,name,environment}=preview;
    const operation:PersonalPlan={...f.intent,key,previewHash,freeze,requestId,name,environment,
      context:contextHash(inspection),settings:a.revision,state:"pending",expires:Math.min(Date.now()+preview.ttl*1000,f.at+300_000,f.deadline??Infinity)};
    if(operation.expires<=Date.now())throw stale();
    const db=this.database();
    db.exec("BEGIN IMMEDIATE");
    let saved:RecordState;
    try {
      const prior=db.prepare(`SELECT 1 FROM items WHERE scope=? AND id<>? AND json_extract(body,'$.operation.key')=?
        AND json_extract(body,'$.operation.state')='pending' AND json_extract(body,'$.operation.settings')=?
        AND json_extract(body,'$.operation.expires')>? LIMIT 1`).get(a.scope,row.source.id,key,a.revision,Date.now());
      if(prior||db.prepare("SELECT 1 FROM personal_notices WHERE scope=? AND key=?").get(a.scope,key)) {
        saved=this.put(a.scope,{...clean,status:"open",reason:"同一对象已有操作方案或提交记录，请先核对原事项。"});
      } else saved=this.put(a.scope,{...clean,operation,status:"review",reason:"已核查并生成操作方案，等本人在飞书私聊确认。未执行、未回复。"});
      db.exec("COMMIT");
    } catch(e) {db.exec("ROLLBACK");throw e;}
    if(!saved.operation)return saved;
    if(background && !quiet(a.settings,new Date()))await this.issueOperation(saved,preview.preview);
    return saved;
  }

  private async issueOperation(row:RecordState,preview:string){
    const {scope,owner,revision,settings}=this.enabled(),op=row.operation!,channel=this.deps.channel?.();
    if(!channel || !settings.work?.reviewCards || op.settings!==revision || op.state!=="pending"|| op.expires<=Date.now())throw stale();
    this.read(scope,row.source.id,row.revision);
    this.unclaimed(row.source,owner);
    await new PersonalNotices(this.database(),scope).issue(channel,owner,{
      id:row.source.id,revision:row.revision,settings:revision,expires:op.expires,
    },{
      kind:"personal_action",fields:[["来源",row.source.title],["请求人",row.source.from]],
      sections:[["原消息（仅作线索）",row.source.text],["已核实的情况",row.findings![0]!.text],["完整操作",preview]],
      hint:"只授权上面这一笔操作。执行后只读回查，给对方发消息还需另行确认。",
    },[{label:"确认执行此单",action:"execute"},{label:"继续核查",action:"continue"},
      {label:"我来处理",action:"take"},{label:"取消操作",action:"cancel_action"}]);
  }

  private async confirmable(row:RecordState){
    const a=await this.access(),plan=row.operation!,f=row.findings?.[0],checks=this.deps.checks;
    const active=()=>{
      a.active();this.read(a.scope,row.source.id,row.revision);this.unclaimed(row.source,a.owner);
      if(plan.state!=="pending" || plan.settings!==a.revision || !a.settings.work?.reviewCards ||
         !this.deps.channel?.() || plan.expires<=Date.now())throw stale();
    };
    active();
    if(!checks?.operation || !f?.intent || !checks.current(row.source,[f]))throw stale();
    const preview=await checks.operation(row.source,a.owner,a.settings,f,"preview",active,plan);
    if(preview.kind!=="preview")throw new PersonalProblem("这笔已经有结果或条件已变，未执行。");
    const current=await a.sources.inspect(row.source,row.history);
    await a.identify();
    active();
    if(current.changed||current.answered||current.otherBot||current.later||current.ambiguous||
        contextHash(current)!==plan.context || !checks.current(row.source,[f]))throw stale();
    return {a,preview,active};
  }

  async requestOperation(id:string,revision:number) {
    const {scope}=this.enabled(),row=this.read(scope,id,revision);
    if(!row.operation || row.operation.state!=="pending")throw stale();
    const {preview,active}=await this.confirmable(row);
    active();
    await this.issueOperation(row,preview.preview);
    return this.snapshot();
  }

  // Only reached after consuming the single-use native private card. Claim both the
  // item revision and the target before I/O. A process loss can only lead to verify.
  private async executeOperation(row:RecordState,message:string):Promise<string>{
    const op=row.operation!,id=row.source.id;
    const reviewed=await this.confirmable(row).catch(()=>undefined);
    if(!reviewed) {
      const state=this.enabled();
      const reason="原文、权限或业务条件已变化，或暂时无法复核。本次未提交，请重新查证。";
      if(state.revision===op.settings)this.put(state.scope,{...row,status:"open",reason,
        operation:{...op,state:"cancelled"},findings:undefined});
      return reason;
    }
    const {a,active}=reviewed;
    active();
    const db=this.database();
    let claimed:RecordState;
    db.exec("BEGIN IMMEDIATE");
    try {
      const marker=db.prepare("INSERT OR IGNORE INTO personal_notices(scope,key,at,data) VALUES(?,?,?,?)")
        .run(a.scope,op.key,Date.now(),JSON.stringify({operation:id,by:a.owner,message}));
      if(marker.changes!==1)throw stale();
      claimed=this.put(a.scope,{...row,operation:{...op,state:"executing",cardMessage:message,approvedAt:Date.now()},
        reason:"已确认，正在核对业务提交回执。"});
      db.exec("COMMIT");
    }catch(e){db.exec("ROLLBACK");throw e;}
    this.activeOperations.add(op.key);
    try{
      const result=await this.deps.checks!.operation!(row.source,a.owner,a.settings,row.findings![0]!,"execute",()=>{
        a.active();this.read(a.scope,id,claimed.revision);this.unclaimed(row.source,a.owner);
        if(op.expires<=Date.now() || !this.deps.channel?.())throw stale();
      },claimed.operation);
      if(result.kind==="failed"){
        const reason="业务端明确未提交。请核对条件，不会自动重试。";
        this.put(a.scope,{...claimed,status:"open",operation:{...claimed.operation!,state:"failed"},reason});
        return reason;
      }
      if(result.kind!=="receipt")throw stale();
      claimed=this.put(a.scope,{...claimed,operation:{...claimed.operation!,state:"verify_pending",receipt:result.receipt},
        reason:"已取得提交回执，正在核实业务结果。"});
    }catch{
      const reason="操作结果未确认。只能按原操作查证，不能重复提交。";
      if(!this.stopped)this.put(a.scope,{...claimed,operation:{...claimed.operation!,state:"unknown"},reason});
      return reason;
    }finally{this.activeOperations.delete(op.key);}
    const next=await this.verifyOperation(id,claimed.revision);
    const current=next.items.find(r=>r.id===id);
    if(current?.operation?.state!=="verified")return current?.reason??"请在工作台核对回查结果。";
    return "操作已提交，回查通过。"+(current.monitoring?"业务仍在跟进。":"")+
      (current.cardStatus==="sent"?"还没有回复对方，请核对新的回复卡。":"尚未回复对方，请在工作台核对。");
  }

  async verifyOperation(id:string,revision:number) {
    const a=await this.access(),row=this.read(a.scope,id,revision),op=row.operation;
    const checks=this.deps.checks,f=row.findings?.[0];
    // A new settings revision invalidates permission to execute or send, not
    // the durable approval record. Verify only under the current, pinned grant.
    if(!checks?.operation||!f?.intent||!op||!busyAction(row)||this.activeOperations.has(op.key)||
       !op.approvedAt||!op.cardMessage)throw stale();
    const lock=this.database().prepare("SELECT data FROM personal_notices WHERE scope=? AND key=?").get(a.scope,op.key);
    const assertion=lock&&JSON.parse(String(lock.data));
    if(!assertion||assertion.operation!==id||assertion.message!==op.cardMessage||assertion.by!==a.owner)throw stale();
    const active=()=>{a.active();this.read(a.scope,id,revision);};
    const live:PersonalPlan={...op,state:op.state==="executing"?"unknown":op.state};
    let result;
    try{
      result=await checks.operation(row.source,a.owner,a.settings,f,"verify",active,live);
      if(result.kind!=="verified")throw stale();
    }catch{
      active();
      this.put(a.scope,{...row,operation:live,reason:"回查未通过。请核对原操作回执，只能再次查证。"});
      return this.snapshot();
    }
    active();
    const resolved:PersonalPlan={...op,state:"verified",receipt:result.receipt};
    const finding={...f,text:result.summary,at:Date.now(),verified:true,intent:undefined,businessComplete:result.complete};
    const db=this.database();
    let saved:RecordState;
    db.exec("BEGIN IMMEDIATE");
    try {
      // Keep the verified receipt with the original claim even if a later
      // edit or reply replaces the inbox item.
      const receipt=db.prepare(`UPDATE personal_notices SET data=json_set(data,'$.receipt',?,'$.verifiedAt',?)
        WHERE scope=? AND key=? AND data=?`).run(result.receipt,Date.now(),a.scope,op.key,String(lock!.data));
      if(receipt.changes!==1)throw stale();
      saved=this.put(a.scope,{...row,operation:resolved,findings:[finding],manual:true,status:"open",
        reason:result.complete?"操作已回查通过。尚未回复对方。":"提交已核验，业务仍待完成。尚未回复对方。"});
      db.exec("COMMIT");
    }catch(error){db.exec("ROLLBACK");throw error;}
    if(op.settings===a.revision)await this.afterCheck(saved,op.context,a.revision);
    return this.snapshot();
  }

  async handleCard(event:AssistantClick) {
    const current=this.current();
    if(!current.owner || event.actor!==current.owner || !current.settings.enabled || !current.settings.work?.reviewCards)return;
    const channel=this.deps.channel?.();
    if(!channel)return;
    const a=await this.access();
    if(current.revision!==a.revision||this.deps.channel?.()!==channel)return;
    const result=new PersonalNotices(this.database(),a.scope).consume(event,a.owner,a.revision);
    if(!result)return;
    const {card,choice,nonce}=result;
    let text="本次审核已失效，请回到工作台核实。";
    try{
      if (card.revision===0) {
        text=choice==="allow"?"已允许指定群的该项只读答复，仅适用于新消息。":"未开通自动答复。";
      } else {
        const row=this.read(a.scope,card.id,card.revision);
        if(row.delivery || row.status!=="review")throw stale();
        if(row.operation?.state==="pending"){
          if(row.operation.settings!==a.revision)throw stale();
          if(choice==="execute"){
            text=await this.executeOperation(row,event.messageId);
          } else if(choice==="cancel_action"||choice==="take"){
            this.decide(card.id,card.revision,choice==="take"?"following":"dismissed");
            text=choice==="take"?"你已接手，未提交操作。":"已取消本次操作。";
          } else if(choice==="continue") {
            const reconfirm=this.put(a.scope,{...row,operation:undefined,manual:true,status:"open",
              reason:"原预览已撤销，请核对新的查询结果。",findings:undefined});
            const next=await this.review(card.id,reconfirm.revision,{facts:"",investigate:true});
            if(next.item.operation?.state==="pending")await this.requestOperation(card.id,next.item.revision);
            else if(next.approval)await this.requestCard(card.id,next.item.revision);
            text=next.item.reason;
          } else throw stale();
        } else if (!row.draft || row.preview?.settings!==a.revision)throw stale();
        else if(choice==="approve") {
          text=(await this.send(card.id,card.revision,nonce,row.draft)).reason;
        } else if(choice==="continue"){
          const next=await this.review(card.id,card.revision,{facts:"",investigate:true});
          text=next.item.reason;
          if(next.item.operation?.state==="pending"){
            await this.requestOperation(card.id,next.item.revision);
          } else if(next.approval) {
            await this.requestCard(card.id,next.item.revision);
            text="已重新核验。请审核最新卡片。";
          }
        } else if(choice==="edit") {
          this.put(a.scope,{...row,preview:undefined,manual:true,editingFrom:event.messageId,reason:"等待本人引用卡片修改。"});
          text="已撤销原发送许可。请引用本卡，写出替换后的完整正文。";
        } else if(choice==="take" || choice==="dismiss") {
          this.decide(card.id,card.revision,choice==="take"?"following":"dismissed");
          text=choice==="take"?"你已接手，助手不会发送。":"已取消发送。";
        }
      }
    } catch {
      text="审核未完成，可能已过期或原话题有变化。请核实工作台状态，勿重复发送。";
    }
    if(this.deps.channel?.()===channel)await channel.updateProposalCards([event.messageId],text);
  }

  async editFromQuote(message:FeishuMessage) {
    if(message.chatType!=="p2p" || message.senderKind!=="user" || !message.replyToMessageId)return false;
    const state=this.current();
    const binding=state.config.personalAssistant?.binding;
    if(!state.owner || message.senderId!==state.owner || !binding)return false;
    if(!state.settings.enabled || binding!==state.scope)return isRetiredReview(this.deps.dataDir,binding,message);
    if(!existsSync(path.join(this.deps.dataDir,"personal-assistant.sqlite")))throw Error("Review history unavailable");
    const notices=new PersonalNotices(this.database(),state.scope);
    const card=notices.quoted(message);
    if(!card)return false;
    if(!state.settings.work?.reviewCards || card.settings!==state.revision ||
       card.revision===0 || Object.values(card.actions).includes("execute"))return true;
    const channel=this.deps.channel?.();
    if(!channel)return true;
    let result="该卡片已失效。请在工作台重新核验。";
    try {
      const a=await this.access();
      if(card.settings!==a.revision || card.expires<=Date.now() ||
          (card.used && card.used!=="edit") || message.rawContentType!=="text" ||
          !/^om_\w+$/.test(message.messageId) || !message.content.trim() || message.content.length>240 ||
          unsafe(message.content)) throw stale();
      const raw=await a.cli.personalPage({kind:"message",id:message.messageId});
      const stored=(Array.isArray(raw.messages)?raw.messages:[]).find(r=>r.message_id===message.messageId);
      if(!stored || stored.deleted || stored.msg_type!=="text" || stored.sender?.id!==a.owner ||
         stored.chat_id!==message.chatId || stored.reply_to!==message.replyToMessageId ||
         stored.content?.trim()!==message.content.trim())throw stale();
      a.active();
      const row=this.read(a.scope,card.id,card.revision+(card.used==="edit"?1:0));
      if(row.delivery || row.status!=="review" || (card.used==="edit" && row.editingFrom!==card.message))throw stale();
      const prepared=this.put(a.scope,{...row,preview:undefined,draft:undefined,manual:true,editingFrom:undefined,
        status:"open",reason:"正在核实本人修改，原许可已撤销。"});
      const response=await this.review(card.id,prepared.revision,{facts:row.factQuotes?.join("\n")??"",edit:message.content.trim()});
      if(response.approval) {
        await this.requestCard(card.id,response.item.revision);
        result="已核验修改，请在新卡片确认。未发送到原会话。";
      } else result=response.item.reason;
    } catch {
      result="无法核对这次修改。请在工作台查看，不会按这条消息直接发送。";
    }
    if(channel===this.deps.channel?.())await channel.updateProposalCards([card.message],result);
    return true;
  }

  private async checkFindings(row:RecordState,owner:string,settings:PersonalAssistantSettings,reply?:string) {
    if(!row.findings?.length)return;
    if(!this.deps.checks)throw stale();
    try { await this.deps.checks.recheck(row.source,owner,row.findings,settings,reply); }
    catch { throw new PersonalProblem("无法确认查询依据仍然有效。请重新用已授权能力查证，或核对助手设置。"); }
  }

  /** Explicit, local-only picker. No history is inserted into a prompt without a user's selection. */
  localResults() {
    this.enabled();
    const results: PersonalLocalResult[]=[];
    for (const session of this.deps.catalog.listSessions().slice(0,50)) {
      const [turn] = this.deps.workItems.listContextTurns(session.id,{channel:"web",actorId:"local",conversationId:null,limit:1});
      if (!turn?.answer || unsafe(turn.answer) || turn.answer.length>1200 || unsafe(session.title ?? "")) continue;
      results.push({title:session.title?.slice(0,90)||"本机会话",time:Date.parse(turn.createdAt),excerpt:turn.answer});
      if(results.length===12)break;
    }
    return results;
  }

  private async reconcile(row:RecordState,state:Inspection,owner:string,settings:PersonalAssistantSettings,
    scope:string):Promise<RecordState|"draft"|undefined> {
    const {source}=row,t=source.target;
    if(t.kind!=="im" || !settings.model || !source.canReply || state.changed || state.otherBot ||
       state.lines.length>30 || state.lines.some(l=>unsafe(l.text)||l.text.includes("〔")))return;
    const origin=state.lines.findIndex(l=>l.id===t.message);
    if(origin<0)return;
    const context=state.lines.map(l=>({mine:l.author===owner,requester:l.author===source.author,
      speaker:state.lines.findIndex(other=>other.author===l.author),reply:l.parent===t.message,
      parent:l.parent?state.lines.findIndex(other=>other.id===l.parent):undefined,text:l.text,time:l.time}));
    const prompt=JSON.stringify({personalProtocol:1,stage:"context",question:source.text,origin,context});
    if(prompt.length>18000)return;
    const result=JSON.parse(await this.deps.infer(settings.model,prompt));
    if(result?.status==="draft"){
      if(state.lines.some((l,i)=>i!==origin && inOrder(l,state.lines[origin]!)===0))return;
      if(row.ownerResponse){
        const prior=state.lines.find(l=>l.version===row.ownerResponse && l.author===owner);
        const follow=state.lines[result.index];
        if(!prior || !follow || !Number.isInteger(result.index) || follow.author!==source.author ||
           inOrder(follow,prior)<=0 || typeof result.quote!=="string" || !result.quote.trim() ||
           !follow.text.includes(result.quote) || (follow.parent && follow.parent!==t.message && follow.parent!==prior.id) ||
           this.rows(scope).some(r=>r.source.target.kind==="im" && r.source.target.chat===t.chat &&
             r.source.target.message===follow.id))return;
      }
      return "draft";
    }
    const line=state.lines[result?.index];
    if(!line || !Number.isInteger(result.index) || typeof result.quote!=="string" ||
       !result.quote.trim() || !line.text.includes(result.quote))return;
    const closed={...fresh(source),revision:row.revision,history:row.history};
    if(result.status==="ignore" && result.index===origin && !state.later && !state.ambiguous && !row.possibleReply)
      return {...closed,status:"dismissed",reason:"仅需知悉，没有需要答复的请求。"};
    if(result.index<=origin || inOrder(line,state.lines[origin]!)<=0 || (line.thread||"")!==(t.thread??"") ||
       (line.parent && line.parent!==t.message) || ["app","bot"].includes(line.senderType??""))return;
    // Later messages may acknowledge a result, change the request, or start a separate discussion.
    if(result.index<context.length-1 && (result.reviewedThrough!==context.length-1 ||
       typeof result.tailQuote!=="string" || !result.tailQuote.trim() ||
       !context.at(-1)!.text.includes(result.tailQuote)))return;
    if(line.author===owner && ["handled","following","waiting"].includes(result.status)){
      return withReply(row,line,settings.work?.followMinutes??120,result.status);
    }
    if(line.author!==source.author)return;
    if(result.status==="resolved")return {...closed,status:"handled",reason:"原提问人已明确解决或撤回请求。"};
    if(result.status==="superseded"){
      const latest=this.rows(scope).find(r=>{
        const target=r.source.target;
        return target.kind==="im" && target.chat===t.chat && target.message===line.id &&
          target.thread===t.thread && r.source.version===line.version && r.source.author===source.author &&
          pending(r) && !r.assignment && !r.operation && !r.delivery && !r.manual && r.source.canReply;
      });
      if(latest)return {...closed,status:"handled",linkedItem:latest.source.id,reason:"同一问题已合并至提问人的后续消息。"};
    }
  }

  async review(id:string, revision:number, request?: {facts:string; edit?:string; investigate?:boolean; background?:boolean;backlog?:boolean;expectedContext?:string}): Promise<PersonalReview> {
    const access = await this.access();
    const {scope,owner,sources,settings,active,account}=access;
    const row=this.read(scope,id,revision);
    const source=row.source;
    if (request && (!pending(row) || row.assignment || row.operation?.state==="pending" || busyAction(row) ||
        (row.possibleReply && !request.background) || !source.canReply || !settings.model)) throw new PersonalProblem("此项不能拟稿，请核对消息和模型设置。");
    if(request)this.unclaimed(source,owner);
    const state=await sources.inspect(source,row.history);
    active();
    if(request?.expectedContext && request.expectedContext!==contextHash(state))throw stale();
    if(request?.background && row.linkedItem){
      const previous=this.rows(scope).find(r=>r.source.id===row.linkedItem);
      const target=source.target,original=previous?.source.target;
      if(!settings.checkReplies || target.kind!=="im" || original?.kind!=="im" ||
         original.chat!==target.chat || original.thread!==target.thread || !target.parent ||
         target.parent!==previous?.ownerMessage || previous.source.author!==source.author ||
         !state.lines.some(l=>l.id===target.parent && l.author===owner) ||
         !state.lines.some(l=>l.id===original.message && l.version===previous.source.version && l.author===source.author)){
        return {context:[],item:visible(this.put(scope,{...row,preparingAt:undefined,
          reason:"未能完整核对原问题和本人回复，请打开原会话核实。"}))};
      }
    }
    const context=state.lines.map(l=>({time:l.time,mine:l.author===owner,from:l.author===owner?"我":l.from,text:l.text}));
    if (row.delivery) {
      const deliveryActor=row.delivery.as==="app"?access.config.feishu.appId:owner;
      // Same text in a sibling thread reply is not a receipt. If Feishu omits
      // the native parent, rounds time backwards or returns ties, keep it open.
      const candidates = state.lines.filter(l=>l.author===deliveryActor && l.text===row.draft &&
        l.time>=row.delivery!.at && (source.target.kind==="comment" ? l.id!==source.target.reply :
          source.target.kind==="im" && l.parent===source.target.message));
      const receipt=candidates.length===1 ? candidates[0] : undefined;
      if (receipt && row.status!=="sent" && !this.activeSends.has(id)) {
        const saved=this.recordReceipt(scope,row,receipt.id);
        return {context,item:visible(saved)};
      }
      if (row.status==="sending" && !this.activeSends.has(id)) {
        return {context,item:visible({...row,status:"unknown",reason:"回执待核对，请在原会话检查。不会自动重发。"})};
      }
      return {context,item:visible(row)};
    }
    if (!pending(row) || row.assignment || busyAction(row)) return {context,item:visible(row)};
    if(state.otherBot) {
      const held=this.delegated(row,"other");
      held.reason="同一问题已有其他机器人回复，请核对进展，不会重复发送。";
      held.nextCheck=Date.now()+(settings.work?.followMinutes??120)*60_000;
      return {context,item:visible(this.put(scope,held))};
    }
    if (state.changed || state.answered && row.earlierReply!==state.answered.version && !(row.manual && row.ownerResponse===state.answered.version)) {
      const next=this.put(scope,state.answered ? withReply(row,state.answered,settings.work?.followMinutes??120) :
        {...fresh(source),revision:row.revision,manual:true,reason:state.changed!});
      return {context,item:visible(next)};
    }
    if (!request) {
      if (row.preview && (row.preview.context!==contextHash(state) || row.preview.settings!==access.revision)) {
        return {context,item:visible(this.put(scope,{...row,status:"open",preview:undefined,draft:undefined,evidence:undefined,factQuotes:undefined,manual:true,reason:"上下文或设置已变化，请重新拟稿"}))};
      }
      const observation = row.possibleReply || !source.canReply ? undefined : state.ambiguous
        ? "原会话里有你后续发出的消息，请核实是否已经答复。"
        : "已核实原消息，未找到你的直接回复。";
      return {context,item:visible(row),observation};
    }
    if (request.facts.length>1600 || request.edit!==undefined && (!request.edit.trim() || request.edit.length>240)) {
      throw new PersonalProblem("请缩短核实内容或回复。",400);
    }
    if(request.background && (state.ambiguous || state.later || row.possibleReply)) {
      const decision=settings.checkReplies ? await this.reconcile(row,state,owner,settings,scope) : undefined;
      active();
      this.unclaimed(source,owner);
      if(decision && decision!=="draft"){
        const latest=await sources.inspect(source,row.history);
        active();
        this.unclaimed(source,owner);
        if(latest.changed || latest.otherBot || contextHash(latest)!==contextHash(state))throw stale();
      }
      if(decision!=="draft"){
        const next=decision?{...decision,assessedContext:row.assessedContext}:{...row,preparingAt:undefined,reason:"后续发言与原问题的关系不明确，请核对。"};
        return {context,item:visible(this.put(scope,next))};
      }
    }
    let findings=row.findings;
    if(request.investigate) {
      try{
        findings=await this.deps.checks?.investigate(source,owner,settings,this.deps.infer,()=>{
          active();
          this.read(scope,id,revision);
          this.unclaimed(source,owner);
        },!!request.background,undefined,settings.checkReplies && context.length<=30 && context.every(l=>!unsafe(l.text)) ?
          context.map(({mine,text})=>({mine,text})) : undefined);
      }catch(error){
        if(!(error instanceof CheckPaused))throw error;
        active();
        return {context,item:visible(this.put(scope,{...fresh(source),revision,manual:true,history:row.history,reason:error.message}))};
      }
      if(!request.background && !findings?.length && !request.facts) {
        const held=this.put(scope,{...fresh(source),manual:true,revision,reason:"未匹配到适用的已授权查询，请核对来源或补充依据。"});
        return {context,item:visible(held)};
      }
    } else if(findings?.length)await this.checkFindings(row,owner,settings);
    active();
    if(!request.backlog && !state.answered && request.investigate && findings?.length===1 && findings[0]?.intent && !state.later && !state.ambiguous &&
        row.operation?.state!=="verified") {
      const ready=await this.prepareOperation({...row,findings},state,!!request.background);
      return {context,item:visible(ready)};
    }
    const learned=!!(request.background && !state.later && !state.ambiguous && !row.possibleReply &&
      findings?.length===1 && findings[0]?.verified && findings[0].publishable &&
      findings[0].businessComplete!==false && this.replySkill(scope).has(this.recipe(source,findings[0])??""));
    const botCandidate=!!(!state.answered && !request.backlog && !row.possibleReply && request.investigate && !row.manual && !state.ambiguous && !state.later &&
      source.target.kind==="im" && source.target.group && source.target.mentionsOwner &&
      findings?.length===1 && findings[0]?.publishable && findings[0].verified && findings[0].businessComplete!==false && !request.facts && !request.edit);
    const facts=[request.facts,...(findings??[]).filter(f=>f.verified).map(f=>f.text)].filter(Boolean).join("\n");
    const draft=await verifiedDraft(this.deps.infer, settings.model, {
      question:source.text, context, verifiedFacts:facts, edited:learned?findings![0]!.text:request.edit,
    }).catch(()=>{ throw new PersonalProblem("助手模型暂不可用或返回格式不完整，未生成发送许可。",503); });
    active();
    this.unclaimed(source,owner);
    const next: RecordState = {...row,preview:undefined,draft:undefined,evidence:undefined,factQuotes:undefined,remindAt:undefined,
      findings,possibleReply:undefined,botCandidate:false,preparingAt:undefined,manual:!request.background||row.manual,
      status:"open",reason:draft.reason};
    if(findings?.length && findings.some(f=>!f.verified) && !request.facts.trim()) {
      next.reason="只读结果还缺少明确核验，请人工检查后补充依据。";
      return {context,item:visible(this.put(scope,next))};
    }
    if(request.investigate && findings?.length===1 && findings[0]?.businessComplete===false && !findings[0].intent &&
       !state.later && !state.ambiguous && !state.answered) {
      next.tracking=this.watch(next,contextHash(state),access.revision);
      if(next.tracking)next.nextCheck=nextVisit(next.tracking.until,settings.work!.followMinutes);
    }
    if(!draft.text && request.background && settings.checkReplies && !state.later && !state.ambiguous &&
        !findings?.length && !row.possibleReply && !state.answered){
      const decision=await this.reconcile(row,state,owner,settings,scope);
      active();
      this.unclaimed(source,owner);
      if(decision && decision!=="draft"){
        const latest=await sources.inspect(source,row.history);
        active();
        this.unclaimed(source,owner);
        if(latest.changed || latest.otherBot || contextHash(latest)!==contextHash(state))throw stale();
        return {context,item:visible(this.put(scope,decision))};
      }
    }
    if (!draft.text || !draft.quotes || draft.answered) return {context,item:visible(this.put(scope,next))};
    if(row.history?.some(h=>h.text===draft.text)) {
      next.reason="相同内容已经发出，已停止重复答复。";
      return {context,item:visible(this.put(scope,next))};
    }
    const token=randomUUID(),expiresAt=Date.now()+300_000;
    if(draft.publicReply!==true && next.findings)
      next.findings=next.findings.map(f=>({...f,publishable:false}));
    next.draft=draft.text;
    if(learned) next.reason="已按本人确认过的查询方式重新核实，请确认本次答复。";
    next.evidence=draft.quotes;
    next.factQuotes=draft.quotes.filter(q=>request.facts.includes(q));
    next.status="review";
    next.botCandidate=botCandidate && draft.publicReply===true && draft.text===findings?.[0]?.text;
    if (state.ambiguous) next.reason="原会话有你的后续消息，请先核实这件事是否还要回复。";
    const progress=draft.progress==="handled" && findings?.some(f=>f.businessComplete===false) ? "following" : draft.progress;
    next.preview={tokenHash:hash(token),context:contextHash(state),deadline:expiresAt,settings:access.revision,
      progress};
    const canSend=await access.canSend(source);
    this.unclaimed(source,owner);
    const item=visible(this.put(scope,next));
    return {context,item,approval:{canSend,token:canSend||next.botCandidate?token:"",expiresAt,account:account || "已核实的本人账号",model:settings.model}};
  }

  /** Recheck the exact reviewed text, account and thread, then durably claim one send before I/O. */
  async send(id:string,revision:number,token:string,text:string): Promise<PersonalItem> {
    return this.deliver(id,revision,token,text,false);
  }

  private async deliver(id:string,revision:number,token:string,text:string,app:boolean): Promise<PersonalItem> {
    const access=await this.access();
    const {scope,cli,identify,sources}=access;
    const row=this.read(scope,id,revision);
    const {preview,source}=row;
    const target=source.target;
    if (!source.canReply || target.kind==="task" || row.delivery || row.status!=="review" || !preview ||
        preview.settings!==access.revision || preview.deadline<=Date.now() ||
        preview.tokenHash!==hash(token) || !row.draft || row.draft!==text) throw stale();
    const channel=this.deps.channel?.();
    if(app) {
      const f=row.findings?.[0],work=access.settings.work;
      const at=f && new PersonalNotices(this.database(),scope).allowed(f.pin,access.revision);
      if(!channel || !work?.prepare || !work.reviewCards || !row.botCandidate || row.manual || !at ||
          source.time<=at || source.time>Date.now() || Date.now()-source.time>3600000 ||
          target.kind!=="im" || !target.group || !target.mentionsOwner || target.parent ||
          !resolveRequireMention(access.config.feishu.policy,target.chat) || row.findings?.length!==1 ||
          !f?.publishable || !f.verified || f.text!==text || !work.checks.some(c=>c.botReply && c.pin===f.pin))throw stale();
    }
    await this.checkFindings(row,access.owner,access.settings,text);
    const state=await sources.inspect(source,row.history);
    await identify();
    if(!app && !await access.canSend(source))
      throw new PersonalProblem("当前仅拟稿或无法核实本人发送权限，未发送，请在原会话自行回复。",403);
    this.unclaimed(source,access.owner);
    if (state.answered && row.earlierReply!==state.answered.version && !(row.manual && row.ownerResponse===state.answered.version) || state.changed ||
        state.otherBot || preview.context!==contextHash(state) || preview.deadline<=Date.now() ||
        (app && (state.later || state.ambiguous || channel!==this.deps.channel?.()))) {
      const blocked=this.put(scope,state.answered ? withReply(row,state.answered,access.settings.work?.followMinutes??120) :
        {...fresh(source),revision,manual:true,reason:"原文、上下文或审核时间发生变化，本次未发送，请重新核对"});
      return visible(blocked);
    }
    if(row.findings?.length && !this.deps.checks?.current(source,row.findings)) throw stale();
    const key=randomUUID(),db=this.database(),now=Date.now();
    let claimed:RecordState;
    db.exec("BEGIN IMMEDIATE");
    try {
      if(app && target.kind==="im") {
        const f=row.findings![0]!;
        const topic=hash(["auto-reply",target.chat,source.author,f.subject??hash([f.pin,source.text])]);
        // Two different messages may ask about exactly the same object. Serialize across processes.
        const unique=db.prepare(`INSERT INTO personal_notices(scope,key,at,data) VALUES(?,?,?,?)
          ON CONFLICT(scope,key) DO UPDATE SET at=excluded.at,data=excluded.data
          WHERE personal_notices.at<? AND EXISTS (
            SELECT 1 FROM items WHERE items.scope=personal_notices.scope
              AND items.id=json_extract(personal_notices.data,'$.source')
              AND json_extract(items.body,'$.status')='sent'
          )`).run(scope,topic,now,JSON.stringify({source:id}),now-3600000);
        if(!unique.changes) {
          const held=this.put(scope,{...row,botCandidate:false,preview:undefined,manual:true,
            reason:"最近已尝试回复同一提问人的相同事项。本次未自动发送，请核实是否要再答复。"});
          db.exec("COMMIT");
          return visible(held);
        }
      }
      const progress=preview.progress??"following";
      claimed=this.put(scope,{...row,preview:undefined,delivery:{key,at:now,as:app?"app":"user",progress,
        settings:access.revision,context:preview.context},status:"sending",reason:"正在核对发送回执"});
      db.exec("COMMIT");
    } catch(error){ db.exec("ROLLBACK");throw error; }
    this.activeSends.add(id);
    try {
      let receipt: string | undefined;
      try {
        if(app && target.kind==="im" && channel) {
          const message=await channel.replyAsPersonalAssistant(access.config.feishu.appId,access.owner,target.message,!!target.thread,text,key,target.chat);
          if(/^om_\w+$/.test(message))receipt=message;
        } else if(!app) {
          const response = await cli.personalReply(target.kind==="im" ?
            {message:target.message,thread:!!target.thread} : {url:target.url,comment:target.comment},text,key);
          if (target.kind==="im" && response.chat_id===target.chat &&
              typeof response.message_id==="string" && /^om_\w+$/.test(response.message_id)) receipt=response.message_id;
          if (target.kind==="comment" && response.created===true && response.comment_id===target.comment &&
              typeof response.reply_id==="string" && response.reply_id) receipt=response.reply_id;
        }
      } catch { /* Transport failure cannot establish non-delivery. The claim remains non-replayable. */ }
      if(receipt)return visible(this.recordReceipt(scope,claimed,receipt));
      return visible(this.put(scope,{...claimed,status:"unknown",
        reason:"未确认发送结果。请回查原话题，不会自动重发。"}));
    } finally { this.activeSends.delete(id); }
  }
}
