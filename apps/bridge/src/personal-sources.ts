import { createHash } from "node:crypto";
import type { FeishuCli } from "@codebridge/channel-feishu";
import type { AppConfig, PersonalAssistantSettings, PersonalItem, PersonalKind, PersonalSnapshot } from "@codebridge/core";

export type PersonalTransport = Pick<FeishuCli, "personalAccount" | "personalCanReply" | "personalPage" | "personalReply">;
type Query = Parameters<PersonalTransport["personalPage"]>[0];
type Raw = Record<string, unknown>;
type Target =
  | { kind: "im"; chat: string; message: string; thread?: string; root?:string; parent?: string; group?: boolean; mentionsOwner?: boolean;
      nativeUser?:boolean; bot?:boolean }
  | { kind: "comment"; url: string; comment: string; reply: string }
  | { kind: "task"; guid: string };
export type Line = { id: string; author: string; from: string; text: string; time: number; parent?: string; thread?: string;
  position?:number; threadPosition?:number; version: string; senderType?:string };
export type Source = Pick<PersonalItem, "kind" | "title" | "from" | "text" | "time" | "due" | "link" | "canReply">
  & { id: string; target: Target; version: string; author: string };
export type Inspection = { lines: Line[]; answered?: Line; changed?: string; ambiguous: boolean; tail?: string; later?:boolean;otherBot?:boolean };
export type Sweep = NonNullable<PersonalSnapshot["lastSync"]> & {
  activity:Map<string,string>;
  messagesComplete:boolean;
  entries: Array<{ source: Source; answered?: Line; possible?: Line[] }>;
  taskIds?: Set<string>;
};
export const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function assistantOwner(cfg:AppConfig,isOwner?:(id:string)=>boolean) {
  const explicit=cfg.access?.superAdmin;
  if(explicit)return !isOwner||isOwner(explicit)?explicit:undefined;
  // The managed installation also supports a single admin verified by the deployment binding.
  const verified=[...new Set(cfg.access?.admins?.filter(id=>isOwner?.(id))??[])];
  return verified.length===1?verified[0]:undefined;
}
export function contactPin(app:string,owner:string,source:Source) {
  const t=source.target;
  if(t.kind!=="im"||t.group!==false||!t.nativeUser||t.bot||source.kind!=="direct"||!source.canReply||
      !/^ou_\w+$/.test(source.author)||source.author===owner||!/^oc_\w+$/.test(t.chat))return;
  return hash([app,owner,t.chat,source.author]);
}
const raw = (value: unknown): Raw => value && typeof value === "object" && !Array.isArray(value) ? value as Raw : {};
const list = (value: unknown): Raw[] => Array.isArray(value) ? value.map(raw) : [];
const str = (value: unknown) => typeof value === "string" ? value.trim() : "";
const date = (value: unknown) => {
  const n = Number(value);
  const ms = n > 0 ? (n < 10_000_000_000 ? n * 1000 : n) : Date.parse(str(value));
  return Number.isFinite(ms) && ms > 0 && ms < 8640000000000000 ? ms : 0;
};
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "+00:00");
const docLink = /https:\/\/(?:[a-z0-9-]+\.)*(?:feishu\.cn|larksuite\.com)\/(?:docx?|wiki|sheets|base|slides)\/[A-Za-z0-9_-]+/gi;
const feishuLink = (value: unknown) => {
  const href = str(value);
  return /^https:\/\/(?:[a-z0-9-]+\.)*(?:feishu\.cn|larksuite\.com)\/[^\s<>"']{1,900}$/i.test(href)
    ? href : undefined;
};
const sensitive = /(?:password|passwd|secret|token|authorization|cookie|api[-_ ]?key|密钥|密码|口令|验证码)["']?\s*[:=：]|\bbearer\s+|-----BEGIN .*PRIVATE KEY|\b(?:sk-|gh[pousr]_)[a-z\d_-]{12,}/i;
export const unsafe = (s: string) => sensitive.test(s) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]/.test(s);
function plain(text: string) {
  const result = text.replace(/<at\b[^>]*>([^<]*)<\/at>/g, "@$1").replace(/<at\b[^>]*\/>/g, "@成员").trim();
  return unsafe(result) ? "〔含敏感信息，请查看原文〕" : result.slice(0, 1600);
}
function imLine(record: Raw): Line {
  const sender = raw(record.sender);
  const text = str(record.content);
  const position=(value:unknown)=>{
    const n=typeof value==="string" && /^\d+$/.test(value)?Number(value):value;
    return typeof n==="number" && Number.isSafeInteger(n) && n>0?n:undefined;
  };
  return {
    id: str(record.message_id), author: str(sender.id) || str(sender.open_id), from: plain(str(sender.name)).slice(0,80) || "飞书成员",
    senderType:str(sender.sender_type),
    text: plain(text) || "〔非文字消息〕", time: date(record.create_time),
    parent: str(record.reply_to) || str(record.parent_id), thread: str(record.thread_id),
    position:position(record.message_position),threadPosition:position(record.thread_message_position),
    version: hash([record.chat_id, record.message_id, sender.id ?? sender.open_id, text, record.update_time, record.mentions, record.msg_type, record.thread_id]),
  };
}
function commentLine(reply: Raw, owner: string): Line {
  const parts = list(raw(reply.content).elements);
  const text = parts.map(p => p.type === "person" ? raw(p.person).user_id === owner ? "@我 " : "@成员 "
    : str(raw(p.text_run).text) || str(raw(p.docs_link).url)).join("");
  return { id: str(reply.reply_id), author: str(reply.user_id), time: date(reply.create_time),
    from: "文档评论者", text: plain(text) || "〔非文字评论〕", version: hash([reply.reply_id, reply.user_id, reply.content, reply.update_time]) };
}
const sourceKey = (target: Target) => hash(target.kind === "im" ? ["im", target.chat, target.message] :
  target.kind === "task" ? ["task", target.guid] : ["comment", target.url.split("/").at(-1), target.comment, target.reply]);
const canQuote = (s: string) => Boolean(s) && s.length <= 1600 && !s.includes("〔") && !unsafe(s);
// The official CLI renders IM timestamps at minute precision, often in descending order.
// Array order cannot break a tie. A zero result means both directions remain possible.
export function inOrder(a: Line,b: Line) {
  if (a.time!==b.time) return a.time-b.time;
  if (a.parent===b.id) return 1;
  if (b.parent===a.id) return -1;
  if (a.thread && a.thread===b.thread && a.threadPosition && b.threadPosition)
    return a.threadPosition-b.threadPosition;
  return a.position && b.position ? a.position-b.position : 0;
}
function unique(lines: Line[]) { return [...new Map(lines.map(l=>[l.id,l])).values()].sort(inOrder); }

/** A focused, bounded read of the owner's CLI. No group tool or incoming message can supply its flags. */
export class PersonalSources {
  constructor(private readonly cli: PersonalTransport, private readonly owner: string, private readonly active: () => void, private readonly reconcile=false) {}

  private async pages(query: Query, limit = 40) {
    const values: Raw[] = [];
    const seen = new Set<string>();
    let filtered=false;
    let next: string | undefined;
    for (let i = 0; i < limit; i++) {
      this.active();
      const page = await this.cli.personalPage(query, next);
      this.active();
      const rows = page.messages ?? page.items;
      // Feishu omits restricted search hits but still returns a valid continuation.
      const restricted=query.kind==="search" &&
        page.notice==="Some restricted messages were filtered from the search results; use page_token to continue when has_more is true.";
      if(restricted)filtered=true;
      if (!Array.isArray(rows) || (page.notice && !restricted) || (query.kind === "thread" && page.thread_id !== query.thread)
        || (query.kind === "replies" && page.comment_id !== query.comment)) throw new Error("incomplete_source");
      values.push(...list(rows));
      if (!page.has_more) return { values, filtered, truncated: false };
      next = str(page.page_token);
      if (!next || next.startsWith("-") || next.length > 4096 || seen.has(next)) throw new Error("bad_cursor");
      seen.add(next);
    }
    return { values, filtered, truncated: true };
  }

  private async comments(url: string) {
    const data = await this.pages({kind:"comments", url}, 10);
    if (data.truncated) throw new Error("incomplete_document");
    return data.values.filter(row => !row.is_solved && !row.is_deleted && /^\w[\w-]{0,127}$/.test(str(row.comment_id)));
  }

  private async replies(url: string, record: Raw) {
    let rows = list(raw(record.reply_list).replies);
    if (record.has_more || !rows.length) {
      const more = await this.pages({kind:"replies", url, comment:str(record.comment_id)}, 10);
      if (more.truncated) throw new Error("incomplete_replies");
      rows = more.values;
    }
    return rows.filter(r => !r.is_deleted && str(r.reply_id));
  }

  async collect(settings: PersonalAssistantSettings, user: string, now: number, through?:number,
    activeItems: ReadonlyArray<{source:Source;ownerMessage?:string}>=[]): Promise<Sweep> {
    const normalStart = now - settings.lookbackHours * 3600_000;
    const since = Math.max(now-7*86400_000, Math.min(normalStart, through ? through-120_000 : normalStart));
    const output: Sweep = { at: now, since, messages: 0, documents: 0, tasks: 0, issues: [], entries: [],activity:new Map(),messagesComplete:true };
    const missed = !!through && through<since;
    const results = new Map<string,Raw>(), atMe = new Set<string>();
    const docs = new Set(settings.watchDocuments.map(url => url.replace(/\/$/, "")));
    const names = [user, ...settings.aliases].filter(n=>n.length>=2).map(n=>n.toLowerCase());
    const searches=["mentions","people",...(settings.includeDocuments?["direct-apps" as const]:[])] as const;
    for (const lane of searches) {
      const mentions=lane==="mentions",label=mentions?"直接提及":lane==="people"?"聊天":"文档通知";
      try {
        const page = await this.pages({ kind: "search", start: iso(since), end: iso(now), atMe: mentions,
          audience:lane==="mentions"?undefined:lane });
        if(page.filtered)output.issues.push(label+"中有受限消息，飞书已过滤，已跳过这些消息。");
        if (page.truncated) {
          output.issues.push(label + "超过分页上限，请缩短时间范围");
          if(lane!=="direct-apps")output.messagesComplete=false;
        }
        for (const row of page.values) {
          const id = str(row.message_id);
          if (!id) continue;
          if (lane==="direct-apps" && (!str(row.content).match(docLink) || row.chat_type!=="p2p")) continue;
          if (mentions) atMe.add(id);
          results.set(id,row);
        }
      } catch {
        output.issues.push(label + "未读全，请检查飞书搜索权限后重试");
        if(lane!=="direct-apps")output.messagesComplete=false;
      }
    }
    this.active();
    const own = new Set<string>(), answers = new Map<string,Line>(), lastByThread = new Map<string,Line>();
    const unquoted = new Map<string,Line[]>();
    const inChat=(chat:string,id:string)=>chat+"/"+id;
    for(const {source,ownerMessage} of activeItems) {
      if(ownerMessage && source.target.kind==="im")own.add(inChat(source.target.chat,ownerMessage));
    }
    for (const row of results.values()) {
      if (row.deleted) continue;
      const line = imLine(row);
      const chat=str(row.chat_id);
      if (line.author !== this.owner || !/^oc_\w+$/.test(chat) || !/^om_\w+$/.test(line.id)) continue;
      own.add(inChat(chat,line.id));
      const parent=line.parent && inChat(chat,line.parent);
      const thread=line.thread && inChat(chat,line.thread);
      const previous=parent && answers.get(parent);
      const recent=thread && lastByThread.get(thread);
      if (parent && (!previous || inOrder(line,previous)>0)) answers.set(parent,line);
      if (thread && (!recent || inOrder(line,recent)>0)) lastByThread.set(thread,line);
      if (!line.parent && !line.thread && line.time && row.msg_type==="text" && canQuote(line.text)) {
        const messages=unquoted.get(chat) ?? [];
        messages.push(line);
        unquoted.set(chat,messages);
      }
    }
    // A change of conversation wakes up paused drafts, including older inbox items.
    const latest=new Map<string,Line>();
    for(const row of results.values()){
      const chat=str(row.chat_id),line=imLine(row);
      if(!chat || row.deleted || !line.time)continue;
      const key=chat+"/"+(line.thread||"")+"/"+line.author;
      const last=latest.get(key);
      if(!last || inOrder(line,last)>0)latest.set(key,line);
    }
    for(const [key,line] of latest)output.activity.set(key,line.version);
    output.messages = results.size;
    // Only a native reply in the same chat can update an older local item outside the search results.
    for(const {source} of activeItems) {
      const t=source.target;
      if(t.kind!=="im" || results.has(t.message))continue;
      const answered=answers.get(inChat(t.chat,t.message));
      if(answered && answered.time>=source.time)output.entries.push({source,answered});
    }
    for (const row of results.values()) {
      const line = imLine(row), chat = str(row.chat_id);
      if (!/^om_\w+$/.test(line.id) || !/^oc_\w+$/.test(chat) || row.deleted || line.author === this.owner) continue;
      const mention = atMe.has(line.id) || list(row.mentions).some(m=>m.id===this.owner || raw(m.id).open_id===this.owner);
      const direct = row.chat_type === "p2p";
      const robot=["app","bot"].includes(line.senderType??"");
      const human = /^ou_\w+$/.test(line.author) && !robot;
      const urls = str(row.content).match(docLink) ?? [];
      const notice = urls.length && !human && (direct || mention);
      if (settings.includeDocuments && (notice || mention)) for (const url of urls) docs.add(url);
      if (!human && !(notice && settings.includeDocuments) && !(robot && mention && !direct)) continue;
      if (!mention && !direct && !own.has(inChat(chat,line.parent ?? "")) && !lastByThread.has(inChat(chat,line.thread ?? "")) &&
          !names.some(n=>line.text.toLowerCase().includes(n))) continue;
      const kind: PersonalKind = notice ? "document" : mention ? "mention" : direct ? "direct" : "related";
      const target: Target = {kind:"im", chat, message:line.id, thread: /^omt_\w+$/.test(line.thread ?? "") ? line.thread : undefined,
        parent:line.parent || undefined,root:str(row.root_id)||undefined,group:row.chat_type==="group" || row.chat_type==="topic",
        nativeUser:line.senderType==="user" && row.msg_type==="text",bot:robot,
        mentionsOwner:list(row.mentions).some(m=>m.id===this.owner || raw(m.id).open_id===this.owner)};
      const source: Source = {
        id: robot && target.group && kind!=="document" ?
          hash(["agent-topic",chat,target.root||target.thread||target.parent||target.message]):sourceKey(target),
        target, kind, time: line.time, text: line.text, from: line.from, author: line.author, version: line.version,
        title: notice ? "文档通知" : direct ? line.from : plain(str(row.chat_name)).slice(0,100) || "群聊",
        link: notice ? urls[0] : feishuLink(row.message_app_link),
        canReply: !!(human && line.time && canQuote(line.text) && str(row.content).length <= 1600 &&
          (direct ? str(raw(row.sender).name) : str(row.chat_name)) && ["text","post"].includes(str(row.msg_type))),
      };
      const later = target.thread ? lastByThread.get(inChat(chat,target.thread)) : undefined;
      const answered=answers.get(inChat(chat,line.id)) ?? (!this.reconcile && later && inOrder(later,line)>0 ? later : undefined);
      // A subsequent unquoted message is not by itself a reply. Never mix different chats or topics.
      const possible = !answered && direct && source.canReply && !target.thread
        ? unquoted.get(chat)?.filter(r => inOrder(r,line)>=0 && r.time-line.time<=2*3600_000).sort(inOrder).slice(0,4)
        : undefined;
      output.entries.push({source,answered,possible});
    }
    if (settings.includeDocuments) {
      if (docs.size > 16) output.issues.push("本轮只检查前 16 份文档，请把重要文档加入关注");
      let failures = 0;
      for (const url of [...docs].slice(0,16)) {
        try {
          const comments = await this.comments(url);
          for (const comment of comments) {
            const rows = await this.replies(url,comment);
            const lines = rows.map(r=>commentLine(r,this.owner));
            for (const [i,reply] of rows.entries()) {
              const line = lines[i]!;
              if (line.author === this.owner || line.time < since ||
                  !list(raw(reply.content).elements).some(p=>p.type==="person" && raw(p.person).user_id===this.owner)) continue;
              const target: Target = {kind:"comment",url,comment:str(comment.comment_id),reply:line.id};
              const source: Source = { id: sourceKey(target), target, kind:"document", time:line.time, version:line.version,
                title: plain(str(comment.quote)).slice(0,100) || "文档评论", from: line.from, author:line.author,
                text:line.text, link:url, canReply:!!line.author && canQuote(line.text) && line.text.length<1600 };
              output.entries.push({source,answered:lines.filter(l=>l.author===this.owner && l.time>line.time).sort(inOrder).at(-1)});
            }
          }
          output.documents++;
        } catch { failures++; }
        this.active();
      }
      if (failures) output.issues.push(failures + " 份文档未读全，请检查文档和评论权限");
      // A bot notification and the original comment should not require two decisions.
      const mentioned = new Set(output.entries.filter(r=>r.source.target.kind==="comment").map(r=>r.source.link));
      output.entries = output.entries.filter(r=>r.source.kind!=="document" || r.source.target.kind==="comment" || !mentioned.has(r.source.link));
    }
    if (settings.includeTasks) {
      try {
        const page = await this.pages({kind:"tasks"});
        const ids = new Set<string>();
        for (const row of page.values) {
          const guid = str(row.guid);
          if (!guid || row.completed === true) continue;
          ids.add(guid);
          const target: Target = {kind:"task",guid};
          output.entries.push({source: { id:sourceKey(target),target,kind:"task",title:"指派给我的任务",from:"飞书任务",
            text:plain(str(row.summary)) || "未命名任务", time:date(row.created_at), due:date(row.due_at) || undefined,
            version: hash([guid,row.summary,row.due_at]), author:"", link:feishuLink(row.url), canReply:false } });
        }
        output.tasks = ids.size;
        if (page.truncated) output.issues.push("任务过多，仅显示部分未完成任务");
        else output.taskIds = ids;
      } catch { output.issues.push("未能读取本人的飞书任务，请检查任务读取权限"); }
    }
    this.active();
    output.completeThrough = output.messagesComplete ? now : through;
    if (missed) output.issues.push("离线间隔超过 7 天，仅补查最近 7 天。请在飞书核对更早的遗漏。");
    return output;
  }

  /** Re-read the origin plus later messages. A gap in the window never authorizes a reply. */
  async inspect(source: Source,receipts?:ReadonlyArray<{receipt:string;as:"app"|"user";text:string}>): Promise<Inspection> {
    const target = source.target;
    const unavailable = (changed: string): Inspection => ({ lines: [], changed, ambiguous: true });
    let rows: Line[];
    let id: string;
    if (target.kind === "task") {
      const page = await this.pages({kind:"tasks"});
      const task = page.values.find(t=>t.guid===target.guid);
      if (!task || task.completed) return unavailable("任务已不在当前待办列表，请到飞书核实");
      if (hash([target.guid, task.summary, task.due_at]) !== source.version) return unavailable("任务内容有变化，请重新同步");
      return { lines:[{...source,id:target.guid}], ambiguous:false };
    } else if (target.kind === "comment") {
      id=target.reply;
      const comment = (await this.comments(target.url)).find(r=>r.comment_id===target.comment);
      if (!comment) return unavailable("原评论已解决、撤回或无法查看");
      rows = (await this.replies(target.url,comment)).map(r=>commentLine(r,this.owner));
    } else {
      id=target.message;
      const result = await this.pages({kind:"message",id});
      const origin = result.values.find(m=>m.message_id===id && m.chat_id===target.chat && !m.deleted);
      if (!origin) return unavailable("原消息已撤回或无法核实");
      if ((target.nativeUser && (raw(origin.sender).sender_type!=="user" || origin.msg_type!=="text")) ||
          (target.parent??"")!==(str(origin.reply_to)||str(origin.parent_id)) ||
          (target.root??"")!==str(origin.root_id)) return unavailable("原消息身份或引用已变化，请重新同步");
      const thread = str(origin.thread_id);
      if (thread && !/^omt_\w+$/.test(thread)) return unavailable("无法核实原话题");
      if ((target.thread ?? "") !== thread) return unavailable("话题发生变化，请重新同步");
      const page = await this.pages(thread ? {kind:"thread",thread} :
        {kind:"chat",chat:target.chat,start:iso(Math.max(0,source.time-10*60_000))}, 10);
      if (page.truncated) return unavailable("后续消息过多，请在飞书核实后手动处理");
      const included = page.values.filter(m=>!m.deleted && (!m.chat_id || m.chat_id===target.chat) &&
        (!thread || m.thread_id===thread || m.message_id===id));
      if (!thread && !included.some(m=>m.message_id===id)) return unavailable("未能在原会话定位消息，请手动核实");
      // Search/list results can lack chat_id or mention metadata. The exact get is authoritative.
      rows = [...included.map(m=>imLine({...m,chat_id:target.chat})), imLine(origin)];
    }
    rows = unique(rows).filter(line=>!receipts?.some(d=>d.receipt===line.id&&d.text===line.text&&
      (d.as==="user"?line.author===this.owner:line.senderType==="app")));
    const pos = rows.findIndex(r=>r.id===id);
    const origin = rows[pos];
    if (!origin || origin.author!==source.author || origin.version!==source.version) {
      return unavailable("原文已更改或不可见，请重新同步并审核");
    }
    // Treat unordered ties as potential activity, even when they appear before the source.
    const later = rows.filter(r=>r.id!==id && (!r.time || inOrder(r,origin)>=0));
    const own = later.filter(r=>r.author===this.owner);
    const answered = own.filter(r=>r.parent===id ||
      ((target.kind==="comment" || (!this.reconcile && origin.thread && r.thread===origin.thread)) && inOrder(r,origin)>0)).at(-1);
    const groupRoot=target.kind==="im" && target.group && !target.thread;
    const ambiguous = own.some(l=>!groupRoot || !l.thread && !l.parent) && !answered;
    if (!answered && (later.length>24 || later.some(r=>!r.time || !r.author))) return unavailable("后续上下文无法完整核实，请在飞书查看");
    const parent=groupRoot && this.reconcile ? rows.find(l=>l.id===target.parent) : undefined;
    const lines = groupRoot
      ? rows.filter(r=>r.id===id || r.parent===id || r.id===target.parent || r.id===parent?.parent ||
          (this.reconcile && !r.thread && !r.parent && (r.author===source.author || r.author===this.owner) &&
           inOrder(r,origin)>=0))
      : rows.slice(Math.max(0,pos-4));
    if (lines.length>30 || later.some(l=>!l.time || !l.author))
      return unavailable("上下文不完整，暂停判断和代答，请回到原会话核实。");
    const relevant=later.some(l=>!groupRoot || l.parent===id || !l.thread && !l.parent);
    const otherBot=target.kind==="im" && !!target.group && later.some(l=>
      ["app","bot"].includes(l.senderType??"") && (l.parent===id || !!target.thread && l.thread===target.thread));
    return {lines,answered,ambiguous,tail:hash(later.map(l=>[l.id,l.version])),later:relevant,otherBot};
  }
}
