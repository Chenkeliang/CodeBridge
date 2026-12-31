import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { Hono } from "hono";
import type { FeishuBridge, RehearsalMessage } from "@codebridge/channel-feishu";
import { createRehearsal, type LocalAction } from "./group-rehearsal.js";
import type { PositionedGrant } from "./trusted-access.js";

// This adapter can read facts, never deliver a message, mutate a grant or submit a run.
export interface RehearsalSource {
  verifyOwner(chat: string, hours: number): Promise<boolean>;
  binding(): { appId: string; botId: string; ownerId: string } | undefined;
  members(chat: string): Promise<Array<{id:string; name:string}>>;
  read: FeishuBridge["rehearsalMessages"];
  grants(chat: string): PositionedGrant[];
  restricted(chat: string, user: string): boolean;
  alert(chat: string, id: string): boolean | undefined;
  participated(thread: string): boolean | undefined;
  requireMention(chat: string): boolean;
}

// LocalAuthentication keeps credentials in the system dialog. No shell or user-supplied code.
export async function verifyRehearsalOwner(chat: string, hours: number) {
  if (process.platform !== "darwin") return false;
  const program = `
    import LocalAuthentication
    import Foundation
    let context = LAContext()
    let reason = "CodeBridge 只读演练，查看飞书群消息（群尾号 " + (ProcessInfo.processInfo.environment["GROUP_SUFFIX"] ?? "") + "）"
    let window = ProcessInfo.processInfo.environment["WINDOW_HOURS"] ?? ""
    context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason + " 最近 " + window + " 小时") { ok, error in
      if ok { exit(0) }
      if let e = error as? LAError, e.code == .userCancel { exit(2) }
      exit(1)
    }
    dispatchMain()
  `;
  try {
    await promisify(execFile)("/usr/bin/swift", ["-e", program], {
      cwd:"/", env:{PATH:"/usr/bin:/bin", GROUP_SUFFIX:chat.slice(-6), WINDOW_HOURS:String(hours)}, timeout:90_000,
    });
    return true;
  } catch { return false; }
}

const prefix = "/v1/management/group-sandbox/sessions";
const ttl = 15 * 60_000;
const digest = (value:unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Body = Record<string,unknown>;
type Binding = NonNullable<ReturnType<RehearsalSource["binding"]>>;
class Failure extends Error {
  constructor(readonly status:400|403|409|410|422|429|503, message:string) { super(message); }
}
function ensure(condition:unknown, status:Failure["status"], message:string): asserts condition {
  if (!condition) throw new Failure(status,message);
}
function fields(body: Body, allowed: string[]) {
  ensure(Object.keys(body).every(k=>allowed.includes(k)),400,"请求含不支持的字段");
}

async function collect(source:RehearsalSource, chat:string, start:number, end:number, current:()=>void) {
  const rows = new Map<string,RehearsalMessage>();
  const queue: {thread?:string; cursor?:string}[] = [{}];
  const threads = new Set<string>(), cursors = new Set<string>();
  for (let page=0; page<10 && queue.length; page++) {
    current();
    const query = queue.shift()!;
    const response = await source.read(chat,{...query,start,end});
    current();
    for (const item of response.messages) {
      if (item.chat!==chat || item.time<start*1000 || item.time>=end*1000 || !/^om_\w+$/.test(item.id)) continue;
      if (query.thread && item.threadId!==query.thread) continue;
      // Discover threads before filtering by person. Their roots can come from another bot.
      if (!query.thread && item.threadId && /^omt_\w+$/.test(item.threadId) && !threads.has(item.threadId)) {
        threads.add(item.threadId);
        queue.push({thread:item.threadId});
      }
      if (!rows.has(item.id)) rows.set(item.id,item);
    }
    if (response.more) {
      const key = JSON.stringify([query.thread,response.cursor]);
      ensure(response.cursor && !cursors.has(key),422,"飞书分页游标缺失或重复，请缩短时间范围");
      cursors.add(key);
      queue.push({...query,cursor:response.cursor});
    }
  }
  return {rows,truncated:queue.length>0};
}

function localSession(source:RehearsalSource, binding:Binding, chat:string, name:string, version:string,
  revision:()=>string, now:()=>number, hours:number) {
  const capturedAt = now();
  const end = Math.floor(capturedAt/1000)+1, start=end-hours*3600;
  const inWindow = (row:RehearsalMessage) => row.time>=start*1000 && row.time<end*1000;
  const grants = source.grants(chat);
  const fingerprint = digest(grants);
  const local = createRehearsal({...binding,chatId:chat},grants,capturedAt);
  const events: {step:string; outcome:string; at:number; position?:string; destination?:string; wouldResume?:boolean}[] = [];
  const requests = new Map<string,{item:RehearsalMessage; view:ReturnType<typeof local.inspect>}>();
  let listed = new Map<string,RehearsalMessage>();
  let pageStamp = "";
  let parents = new Map<string,RehearsalMessage>();
  let closed = false, expires = capturedAt + ttl;
  const current = () => {
    ensure(!closed && now()<expires,410,"演练已结束，请重新读取");
    ensure(revision()===version && digest(source.binding() ?? null)===digest(binding) &&
      digest(source.grants(chat))===fingerprint,409,"配置或授权变化，请重置演练");
  };
  const members = async () => {
    const people = await source.members(chat);
    current();
    const map = new Map(people.map(p=>[p.id,p.name]));
    ensure(map.size===people.length && map.has(binding.ownerId),403,"无法核实机主或群成员身份");
    return map;
  };
  const detail = async (row:RehearsalMessage) => {
    const {messages} = await source.read(chat,{messageId:row.id});
    current();
    const item = messages[0];
    ensure(messages.length===1 && item && !item.updated && item.kind===row.kind && item.chat===chat && inWindow(item) &&
      item.id===row.id && item.sender===row.sender && item.time===row.time &&
      item.bodyHash===row.bodyHash && item.threadId===row.threadId && item.rootId===row.rootId &&
      item.parentId===row.parentId && digest(item.mentions)===digest(row.mentions),409,"原消息已变化或无法核实，请重新读取");
    return item;
  };
  const report = () => ({
    capturedAt, nowMs:local.snapshot().nowMs, events:events.slice(),
    evidence:"路由判定和模拟授权记录",
    // A routing event log cannot prove absence of external writes. Never invent a zero.
    productionGrantWrites:null, feishuSends:null, agentStarts:null, businessCalls:null,
    observation:{valid:false,reason:"当前进程未连接独立边界观测"},
    verification:"未验证：副作用计数以独立隔离探针为准",
  });
  return {
    expires:()=>expires,
    close() { closed=true; listed.clear(); parents.clear(); requests.clear(); events.length=0; },
    async revalidate(action:string,body:Body) {
      const users=await members();
      if (action==="messages") {
        const page=await collect(source,chat,start,end,current);
        ensure(pageStamp===digest([[...page.rows],page.truncated,[...users]]),409,"原消息或成员已变化，请重新读取");
      }
      if (action==="inspect") {
        const row=typeof body.messageId==="string" && listed.get(body.messageId);
        ensure(row && users.has(row.sender),409,"原消息或成员已变化");
        await detail(row);
        if (row.parentId && parents.has(row.parentId)) await detail(parents.get(row.parentId)!);
      }
    },
    report,
    current,
    async handle(action:string, body:Body) {
      current();
      ensure(events.length<200,429,"本轮记录已满，请导出后重置");
      const users=await members();
      const {revision:rev} = local.snapshot();
      let result:Body;
      if (action==="messages") {
        fields(body,["hours","userId","scope"]);
        ensure(body.hours===hours,403,"时间窗口与本轮授权不一致");
        ensure(!body.userId || typeof body.userId==="string" && users.has(body.userId),400,"请选择本群成员");
        ensure(!body.scope || body.scope==="chat" || body.scope==="topic",400,"请选择有效位置");
        const page=await collect(source,chat,start,end,current);
        parents=page.rows;
        pageStamp=digest([[...page.rows],page.truncated,[...users]]);
        const rows=[...page.rows.values()].filter(m=>m.kind==="user" && users.has(m.sender) && (!body.userId || body.userId===m.sender) &&
          (!body.scope || body.scope===(m.threadId?"topic":"chat"))).sort((a,b)=>b.time-a.time);
        listed=new Map(rows.map(m=>[m.id,m]));
        result={truncated:page.truncated,messages:rows.map(m=>({
          id:m.id,time:m.time,user:users.get(m.sender),userId:m.sender,text:m.text,threadId:m.threadId,
          quoted:!!m.parentId,attachments:m.attachments,updated:m.updated,
        }))};
      } else if (action==="inspect") {
        fields(body,["messageId"]);
        const row=typeof body.messageId==="string" && listed.get(body.messageId);
        ensure(row,422,"请先选择本轮已读取的消息");
        const item=await detail(row);
        ensure(users.has(item.sender),409,"发送人已不在当前群");
        let parent:RehearsalMessage|undefined;
        if (item.parentId && parents.has(item.parentId)) {
          const ref=parents.get(item.parentId)!;
          if (ref.kind==="app" || users.has(ref.sender)) parent=await detail(ref);
        }
        const view=local.inspect({
          ...binding,chatId:chat,messageId:item.id,userId:item.sender,name:users.get(item.sender)!,group:name,
          content:item.text,threadId:item.threadId,verified:!item.parentId || !!parent,senderKind:"user",
          restricted:source.restricted(chat,item.sender),alert:source.alert(chat,item.rootId||item.id),
          requireMention:source.requireMention(chat),mentionedBot:item.mentions.includes(binding.botId),
          mentionedOther:item.mentions.some(id=>id!==binding.botId),
          replyingToBot:!!parent && parent.kind==="app" && parent.sender===binding.appId,
          topicActive:item.threadId ? source.participated(item.threadId) : false,
        },rev);
        if (view.requestId && view.cardId) requests.set(view.requestId,{item,view});
        const prior = view.requestId && requests.get(view.requestId);
        if (prior && prior.item.id===item.id) ensure(prior.item.bodyHash===item.bodyHash,409,"原问题发生变化，请重置演练");
        result={view:prior && prior.item.id===item.id && view.route==="pending" ? prior.view : view,
          parent:parent && {type:parent.type,time:parent.time}};
      } else {
        ensure(action==="actions",400,"未知演练操作");
        if (body.action==="approve" || body.action==="reject") {
          fields(body,body.action==="approve"?["action","cardId","requestId","scope","duration"]:["action","cardId","requestId"]);
          const row=typeof body.requestId==="string" && requests.get(body.requestId)?.item;
          ensure(row && users.has(row.sender) && !source.restricted(chat,row.sender),409,"演练申请已变化");
          await detail(row);
          if (row.parentId) {
            const parent=parents.get(row.parentId);
            ensure(parent,409,"引用不在本轮窗口中");
            await detail(parent);
          }
          ensure(source.alert(chat,row.rootId||row.id)===false,409,"消息分流已发生变化");
        } else if (body.action==="advance") fields(body,["action","milliseconds"]);
        else if (body.action==="revoke") {
          fields(body,["action","grantId"]);
          ensure(typeof body.grantId==="string" && body.grantId.startsWith("sim_"),400,"请选择演练授权");
        } else throw new Failure(400,"不支持的演练操作");
        try { result=local.act(binding.ownerId,rev,body as LocalAction); }
        catch { throw new Failure(409,"卡片、范围或时间无效，请检查最新状态"); }
        if (typeof body.requestId==="string") requests.delete(body.requestId);
      }
      const snapshot=local.snapshot();
      const view = result.view as ReturnType<typeof local.inspect> | undefined;
      events.push({step:action,outcome:view?.route ?? (action==="actions"?String(body.action):"read"),
        at:snapshot.nowMs,position:view ? (view.threadId ? "topic":"chat") : undefined,
        destination:view?.destination,wouldResume:typeof result.wouldResume==="boolean" ? result.wouldResume : undefined});
      expires=now()+ttl;
      return {...result,nowMs:snapshot.nowMs,grants:snapshot.grants.map(g=>({
        grantId:g.grantId,user:users.get(g.userId)??"已离群",topicId:g.topicId,expiresAt:g.expiresAt,
      })),expires};
    },
  };
}

export function registerRehearsals(app:Hono, source:RehearsalSource, revision:()=>string,
  groups:()=>Promise<{id:string;name:string}[]>, now:()=>number=Date.now) {
  type Session = {
    creator:string; client:string; version:number; busy:boolean; local:ReturnType<typeof localSession>;
    receipts:Map<string,{fingerprint:string; value:{revision:string}}>;
    timer:NodeJS.Timeout; creationKey:string; creation:object; fingerprint:string;
  };
  const sessions = new Map<string,Session>();
  let verifying=false;
  function close(id:string,session:Session) {
    clearTimeout(session.timer);
    session.local.close();
    session.receipts.clear();
    sessions.delete(id);
  }
  app.on(["POST","GET","DELETE"],[prefix,prefix+"/:sid",prefix+"/:sid/:step"],async c=>{
    c.header("Cache-Control","no-store");
    try {
      const method=c.req.method, sid=c.req.param("sid"), step=c.req.param("step");
      const client=c.req.header("x-rehearsal-client"), key=c.req.header("idempotency-key");
      ensure(!c.req.raw.headers.has("x-codebridge-run-id") && client && /^[a-f0-9-]{36}$/.test(client),
        403,"请从本机工作台操作");
      if (method==="DELETE") {
        ensure(sid && !step && key && c.req.header("if-match"),400,"缺少关闭参数");
        const session = sessions.get(sid);
        if (session) {
          ensure(session.creator===digest(client),403,"不能关闭其他演练");
          // Only the creator may dispose of a stale copy after a lost reply, never a future version.
          const seen=c.req.header("if-match")!;
          ensure(/^\d+$/.test(seen) && Number(seen)<=session.version,409,"无法核对演练版本");
          close(sid,session);
        }
        return c.json({closed:true});
      }
      const binding=source.binding();
      ensure(binding,503,"请确认飞书已连接并绑定机主");
      const identity=digest([client,binding]);
      if(method==="GET") {
        ensure(sid && step==="report",400,"不支持的操作");
        const session=sessions.get(sid);
        ensure(session,410,"演练已结束");
        ensure(session.client===identity,403,"不能查看其他演练");
        session.local.current();
        return c.json(session.local.report());
      }
      ensure(key && /^[a-zA-Z0-9_-]{1,96}$/.test(key),400,"缺少有效请求标识");
      const expected=c.req.header("if-match");
      let body:Body={};
      if(method==="POST"){
        ensure(c.req.header("content-type")?.startsWith("application/json"),400,"需要 JSON 请求");
        const text=await c.req.text();
        ensure(Buffer.byteLength(text)<=4096,400,"请求过大");
        try { body=JSON.parse(text); } catch {throw new Failure(400,"请求格式无效");}
        ensure(body && typeof body==="object" && !Array.isArray(body),400,"请求格式无效");
      }
      const fingerprint=digest([step,method,body]);
      if (!sid) {
        ensure(method==="POST",400,"无法创建演练");
        fields(body,["chatId","appId","hours"]);
        const hours=body.hours;
        ensure(typeof hours==="number" && [1,6,24,72].includes(hours),400,"请选择有效时间范围");
        const chat=body.chatId;
        ensure(typeof chat==="string" && /^oc_\w+$/.test(chat) && binding.appId===body.appId,403,"群或应用不匹配");
        for (const s of sessions.values()) if(s.client===identity && s.creationKey===key) {
          s.local.current();
          ensure(s.fingerprint===fingerprint,409,"请求标识已使用");
          return c.json(s.creation);
        }
        ensure(expected===revision(),409,"配置已变化，请刷新");
        ensure(!verifying && sessions.size<8,429,"已有验证进行中或演练已满");
        verifying=true;
        try {
          const group=(await groups()).find(g=>g.id===chat);
          ensure(group,403,"群不在当前机器人的可读范围");
          ensure(await source.verifyOwner(chat,hours),403,"未通过本机身份验证。请确认 macOS 命令行工具可用后重试。");
          const people=await source.members(chat);
          ensure(people.some(p=>p.id===binding.ownerId) && expected===revision() &&
            digest(source.binding())===digest(binding),409,"成员或应用已变化");
          const id=randomUUID();
          const local=localSession(source,binding,chat,group.name,expected,revision,now,hours);
          const creation={sessionId:id,revision:"0",expires:local.expires()};
          const timer=setTimeout(()=>{const live=sessions.get(id);if(live)close(id,live);},ttl).unref();
          sessions.set(id,{creator:digest(client),client:identity,version:0,busy:false,local,receipts:new Map(),timer,
            creationKey:key,creation,fingerprint});
          return c.json(creation);
        } finally {verifying=false;}
      }
      const session=sessions.get(sid);
      ensure(session,410,"演练已结束，请重新读取");
      ensure(session.client===identity,403,"不能访问其他演练");
      ensure(step && ["messages","inspect","actions"].includes(step),400,"不支持的操作");
      session.local.current();
      const prior=session.receipts.get(key);
      if (prior) ensure(prior.fingerprint===fingerprint,409,"请求标识已使用");
      ensure(!session.busy && (prior || expected===String(session.version)),409,"已有新操作，请核对演练状态");
      session.busy=true;
      try {
        if (prior) {
          ensure(String(session.version)===prior.value.revision,409,"演练已有新操作");
          await session.local.revalidate(step,body);
          return c.json(prior.value);
        }
        const output=await session.local.handle(step,body);
        session.local.current();
        session.version++;
        const value={...output,revision:String(session.version)};
        // A new read replaces the previous sensitive page. Keep only the latest response body.
        for (const receipt of session.receipts.values()) receipt.value={revision:receipt.value.revision};
        session.receipts.set(key,{fingerprint,value});
        session.timer.refresh();
        return c.json(value);
      } finally {session.busy=false;}
    } catch(error) {
      if (error instanceof Failure) return c.json({message:error.message},error.status);
      return c.json({message:"飞书读取或来源核验失败，未执行任何业务操作。"},503);
    }
  });
}
