import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isPairedChannel, type BotChannel, type ChannelDeliveryRow, type ChannelSessionIngress } from "@codebridge/core";
import { slackReply, type PostResult, type SlackMessage } from "./slack-api.js";
import { SlackJournal, slackKey, type SlackBinding, type SlackReceipt } from "./slack-journal.js";
import { privateDatabase } from "./catalog.js";
import { connectionEpoch } from "./delivery-facts.js";

export type PrivateMessage = SlackMessage;
export type { PostResult };
export type DirectSocket = Pick<WebSocket,"addEventListener"|"close"|"send">;
export interface PairedConfig {
  enabled: boolean;
  appId?: string;
  botId?: string;
  teamId?: string;
  weixinUserId?: string;
  botToken?: string;
  appToken?: string;
  agentId: string;
  agentRevision?: string;
  cwd: string;
  pendingActivation?: boolean;
}
export interface PrivateTransport {
  /** Native installation proved by platform authentication, never by message content. */
  identity: { team?: string; bot: string; user?: string };
  verified: boolean;
  format: "slack"|"text"|"wecom"|"discord"|"weixin";
  peer(id:string, dm:string, sourceId:string, match?:(text:string)=>boolean): Promise<string | undefined>;
  post(dm:string, thread:string|undefined, text:string): Promise<PostResult>;
  close():void;
}
export interface TransportEvents {
  signal: AbortSignal;
  receive(message:PrivateMessage):void;
  lost():void;
  gap():void;
  cursor?:{read:()=>string;commit:(value:string)=>void};
}
export type OpenTransport = (config:PairedConfig, events:TransportEvents) => Promise<PrivateTransport>;
export interface Peer { user: string; name: string; dm: string }
export interface Candidate extends Peer { id: string; expiresAt: number }
export interface PairedStatus {
  enabled: boolean;
  configured: boolean;
  connected: boolean;
  connecting?: boolean;
  team?: string;
  app?: string;
  bot?: string;
  candidate?: Candidate;
  paired?: Peer;
  bindingStored: boolean;
  installationVerified: boolean;
  pending: number;
  unknown: number;
  rejected: number;
  gapSince?: number;
  error?: string;
}

export interface PairedOptions {
  dataDir: string;
  config: () => PairedConfig | undefined;
  ingress: Pick<ChannelSessionIngress, "submit" | "listDeliveries" | "claimDelivery" | "ackDelivery" |
    "completeDelivery" | "replayEvents" | "cancelRun">;
  isMaintenance: () => boolean;
  /** Only a matching, durable cancellation is proof a queued turn never ran. */
  queueCancelled?: (row: ChannelDeliveryRow, revoke: boolean) => boolean;
  channel: "slack"|BotChannel;
  open: OpenTransport;
  configured: (value?:PairedConfig)=>boolean;
}
interface Origin {
  conversationId: string;
  actorId: string;
  replyToMessageId: string;
  agentId: string;
  cwd: string;
}

interface Connection {
  config:PairedConfig;
  transport:PrivateTransport;
  installation:string;
  verified:boolean;
  scope:string;
}

function sameConfig(a: PairedConfig, b?: PairedConfig) {
  return b?.enabled && a.appId===b.appId && a.teamId===b.teamId && a.botId===b.botId &&
    a.agentId===b.agentId && a.weixinUserId===b.weixinUserId && a.agentRevision===b.agentRevision && a.cwd===b.cwd &&
    a.appToken===b.appToken && a.botToken===b.botToken;
}

function fresh(message: PrivateMessage, since: number) {
  const [seconds,microseconds] = message.ts.split(".");
  const at = message.createdAt ?? (Number(seconds)*1000 + Number(microseconds)/1000);
  return at >= since && at <= Date.now()+30_000;
}


/** A paired private chat can submit one ordinary turn. It cannot approve host operations.
 * Each named bot owns a journal, credentials, pairing generation and delivery leases. */
export class PairedSession {
  private journal?: SlackJournal;
  private connection?: Connection;
  private opening?: AbortController;
  private generation = 0;
  private closed = false;
  private retry?: NodeJS.Timeout;
  private retries = 0;
  private reconnecting = false;
  private error?: string;
  private gapSince?: number;
  private challenge?: { hash: string; since:number; expiresAt: number; attempts: number };
  private candidate?: Candidate & {sourceId:string;hash:string};
  private timer?: NodeJS.Timeout;
  private worker?: Promise<void>;
  private postAfter = 0;

  constructor(private readonly options: PairedOptions) {
    if (!isPairedChannel(options.channel)) throw Error("invalid_bot_channel");
  }

  private get db() {
    if (this.closed) throw Error("私聊服务已关闭。");
    return this.journal ??= new SlackJournal(this.options.dataDir,this.options.channel);
  }

  // During maintenance only durable intake and receipts for already issued requests may advance.
  private current(c: Connection) {
    const live=this.options.config();
    return this.connection===c && sameConfig(c.config,live) && !live?.pendingActivation;
  }

  private active(c: Connection) {
    return this.current(c) && !this.options.isMaintenance();
  }

  // Paused accounts can have outstanding receipts after a restart. Read them
  // without creating the database or opening a network connection.
  private storedPairing() {
    if (!existsSync(join(this.options.dataDir,this.options.channel+".sqlite"))) return;
    const db=privateDatabase(this.options.dataDir,this.options.channel+".sqlite",{readOnly:true});
    try {
      const bindingStored=!!db.prepare("SELECT 1 FROM pairing WHERE slot=1").get();
      const counts=db.prepare(`SELECT count(*) FILTER (WHERE state IN ('received','submitted','sending')) pending,
        count(*) FILTER (WHERE state='unknown') AS unknown, count(*) FILTER (WHERE state='rejected') rejected FROM inbox`).get();
      return {bindingStored,pending:Number(counts?.pending),unknown:Number(counts?.unknown),rejected:Number(counts?.rejected)};
    } finally { db.close(); }
  }

  isConnected() {
    return !!this.connection && !!sameConfig(this.connection.config,this.options.config());
  }

  // Observe an already open transport and journal only. Pairing is not proactive-send authority.
  deliveryIdentity() {
    const c = this.connection;
    if (!c || !this.active(c) || !c.transport.verified) return;
    const binding = this.journal?.binding();
    const pairRef = binding && this.permitted(c, binding)
      ? slackKey(c.installation, binding.id, binding.user, binding.dm) : undefined;
    return { epoch: connectionEpoch(c), botRef: c.installation, pairRef };
  }

  status(): PairedStatus {
    const config = this.options.config();
    const c = this.connection;
    const connected = !!c && !!sameConfig(c.config,config) && !config?.pendingActivation;
    const binding = this.journal?.binding();
    const stored = this.journal ? undefined : this.storedPairing();
    const paired = binding && c && binding.scope===c.scope && connected
      ? {user:binding.user,name:binding.name,dm:binding.dm} : undefined;
    return {
      enabled: config?.enabled===true, configured: this.options.configured(config), connected,
      team: c?.transport.identity.team, bot: c?.transport.identity.bot, app: c?.config.appId, paired,
      bindingStored:!!binding || !!stored?.bindingStored, installationVerified:connected && !!c?.verified,
      connecting:!!(this.opening || this.retry || this.reconnecting),
      candidate: connected && this.candidate && this.candidate.expiresAt>Date.now() ? {
        id:this.candidate.id,user:this.candidate.user,dm:this.candidate.dm,
        name:this.candidate.name,expiresAt:this.candidate.expiresAt,
      } : undefined,
      ...(this.journal?.counts() ?? stored ?? {pending:0, unknown:0, rejected:0}),
      error:this.error, gapSince:this.gapSince,
    };
  }


  async connect(): Promise<void> {
    if (this.closed) throw Error("私聊服务已关闭。");
    const value = this.options.config();
    if (this.connection && sameConfig(this.connection.config,value)) return;
    this.stopSocket();
    if (!value?.enabled) return;
    if (!this.options.configured(value) || !isAbsolute(value.cwd)) throw Error("请先核对应用、项目和 Agent。");
    const config = {...value};
    const generation = this.generation;
    const controller = this.opening = new AbortController();
    const timeout = setTimeout(()=>controller.abort(),30_000);
    let transport:PrivateTransport|undefined;
    let connection:Connection|undefined;
    const gap = () => { if (this.generation===generation) this.gapSince ??= Date.now(); };
    try {
      transport = await this.options.open(config,{
        signal:controller.signal,
        lost:()=>{
          if (this.generation!==generation) return;
          if (connection) this.lost(connection);
          else controller.abort();
        },
        gap,
        cursor:{
          read:()=>{
            if (!connection || !this.current(connection)) throw Error("stale_channel");
            return this.db.cursor(connection.installation);
          },
          commit:value=>{
            if (!connection || !this.current(connection)) throw Error("stale_channel");
            this.db.cursor(connection.installation,value);
          },
        },
        receive:msg=>{
          if (this.generation!==generation) return;
          if (!connection || !this.current(connection)) {
            gap();
            throw Error("private_channel_not_ready");
          }
          connection.verified=true;
          this.receive(connection,msg);
        },
      });
      if (this.generation!==generation || controller.signal.aborted || !sameConfig(config,this.options.config()))
        throw Error("stale_connection");
      this.db.interrupt();
      const {team,bot,user} = transport.identity;
      const installation = slackKey(this.options.channel,team??"",config.appId!,bot,user??"");
      const scope = slackKey(installation,config.agentId,config.cwd,config.agentRevision??"");
      const binding=this.db.binding();
      connection={config,transport,installation,scope,verified:transport.verified || binding?.scope===scope};
      this.connection=connection;
      this.error=binding && binding.scope!==scope ? "绑定范围已变化，请解除旧绑定后重新配对。" : undefined;
      this.retries=0;
      this.schedule(0);
    } catch {
      controller.abort();
      transport?.close();
      if (generation===this.generation) this.error="连接未建立，请检查凭据、应用和网络。";
      throw Error("无法核对私聊连接，请检查应用、身份和授权。");
    } finally {
      clearTimeout(timeout);
      if (this.opening===controller) this.opening=undefined;
    }
  }

  private lost(c: Connection) {
    if (this.connection!==c) return;
    this.gapSince ??= Date.now();
    this.error="连接中断，离线期间可能遗漏消息。";
    this.stopSocket();
    this.reconnect();
  }

  private reconnect() {
    if (this.closed || this.connection || !this.options.config()?.enabled || this.retry) return;
    const delay=Math.min(60_000,1000 * 2**Math.min(6,this.retries++));
    this.retry=setTimeout(()=>{
      this.retry=undefined;
      const attempt=this.generation+1;
      this.reconnecting=true;
      void this.connect().catch(()=>{ if (this.generation===attempt) this.reconnect(); })
        .finally(()=>{this.reconnecting=false;});
    },delay);
    this.retry.unref();
  }

  async disconnect(): Promise<void> {
    this.stopSocket();
  }

  private stopSocket() {
    clearTimeout(this.retry);
    this.retry=undefined;
    clearTimeout(this.timer);
    this.timer=undefined;
    this.opening?.abort();
    this.opening=undefined;
    this.generation++;
    this.challenge=undefined;
    this.candidate=undefined;
    const active = this.connection;
    this.connection=undefined;
    active?.transport.close();
    if (active) this.journal?.interrupt();
  }

  async close(): Promise<void> {
    this.stopSocket();
    await this.worker;
    this.closed=true;
    this.journal?.close();
    this.journal=undefined;
  }

  startPairing() {
    const c=this.connection;
    if (!c || !this.active(c)) throw Error("请先连接并核对机器人。");
    if (this.db.binding()) throw Error("已有本人绑定，请先解除。");
    const code="CB-PAIR-"+randomBytes(18).toString("hex");
    const since=Date.now();
    this.challenge={hash:slackKey(code), since, expiresAt:since+5*60_000,attempts:5};
    this.candidate=undefined;
    return {code,expiresAt:this.challenge.expiresAt};
  }

  async confirmPairing(candidateId: string,recheck?:()=>void): Promise<void> {
    const c=this.connection, candidate=this.candidate;
    if (!candidate || !c || !this.active(c) || candidate.id!==candidateId ||
        candidate.expiresAt<=Date.now()) throw Error("配对请求已失效，请重新发起。");
    const name=await c.transport.peer(candidate.user,candidate.dm,candidate.sourceId,
      raw=>slackKey(raw.trim())===candidate.hash);
    if (name!==candidate.name || this.candidate!==candidate || !this.active(c) || candidate.expiresAt<=Date.now()) {
      throw Error("当前身份已变化，请重新配对。");
    }
    recheck?.();
    this.candidate=undefined;
    this.db.bind(c.scope,candidate.user,name,candidate.dm);
  }

  async revoke(): Promise<void> {
    this.candidate=undefined;
    this.challenge=undefined;
    if (!this.journal && !existsSync(join(this.options.dataDir,this.options.channel+".sqlite"))) return;
    const binding=this.db.revoke();
    if (!binding) return;
    const ingress=this.options.ingress;
    const rows=await ingress.listDeliveries(this.options.channel).catch(()=>{
      this.error="绑定已撤销，原任务的停止结果待核实。";
      return [];
    });
    for (const row of rows) {
      const original=this.db.find(row.conversationId,row.replyToMessageId);
      if (original?.binding!==binding || row.runTerminalAt) continue;
      try {
        if (!row.runId) {
          if (!this.options.queueCancelled?.(row,true)) this.error="绑定已撤销，原排队任务仍需核对。";
          continue;
        }
        if (!await ingress.cancelRun(row.sessionId,row.runId)) this.error="绑定已撤销，原任务的停止结果待核实。";
      } catch { this.error="绑定已撤销，原任务的停止结果待核实。"; }
    }
  }

  private receive(c:Connection,msg:PrivateMessage) {
    const text=msg.text.trim();
    if (!text || text.length>48_000 || !msg.user || msg.user==="unknown" || msg.user.length>160 ||
        /[\s\x00-\x1f\x7f]/.test(msg.user) || !msg.dm || !msg.ts || !msg.event) return;
    if (/CB-PAIR-/i.test(text)) {
      const expected=this.challenge;
      if (!expected || expected.attempts<=0 || expected.expiresAt<=Date.now() || !fresh(msg,expected.since)) return;
      if (this.options.isMaintenance()) {
        this.error="服务维护期间无法完成配对，请在恢复后重新配对。";
        this.gapSince ??= Date.now();
        return;
      }
      expected.attempts--;
      if (slackKey(text)!==expected.hash) return;
      expected.attempts=0;
      void c.transport.peer(msg.user,msg.dm,msg.ts,raw=>raw.trim()===text).then(name=>{
        if (this.challenge!==expected || !name || !this.active(c) || expected.expiresAt<=Date.now()) return;
        this.candidate={id:randomUUID(),name,user:msg.user,dm:msg.dm,expiresAt:expected.expiresAt,
          sourceId:msg.ts,hash:expected.hash};
        this.challenge=undefined;
      }).catch(()=>{ if (this.connection===c) this.error="配对身份未核实，请重新配对。"; });
      return;
    }
    const binding=this.db.binding();
    if (!binding || binding.scope!==c.scope || msg.user!==binding.user || msg.dm!==binding.dm ||
        !fresh(msg,binding.since) || text.startsWith("/")) return;
    this.db.record(c.installation,binding,msg);
    this.schedule(0);
  }

  isCurrentRequest(input: Origin): boolean {
    const c=this.connection;
    if (!c?.verified || !this.active(c) || c.config.agentId!==input.agentId || c.config.cwd!==input.cwd) return false;
    const binding=this.db.binding();
    if (!binding || binding.user!==input.actorId || binding.scope!==c.scope) return false;
    const row=this.db.find(input.conversationId,input.replyToMessageId);
    return row?.binding===binding.id && (row.state==="received" || row.state==="submitted");
  }

  async authorizeRun(input: Origin & {text?:string}): Promise<boolean> {
    const c=this.connection;
    if (!c || !this.isCurrentRequest(input)) return false;
    try {
      const verified=await c.transport.peer(input.actorId,this.db.binding()!.dm,input.replyToMessageId,
        raw=>input.text===undefined || raw.trim()===input.text.trim());
      return !!verified && this.connection===c && this.isCurrentRequest(input);
    } catch {
      return false;
    }
  }

  canComplete(turnId:string,owner:string) {
    const c=this.connection, binding=this.journal?.binding();
    return !!c && !!binding && this.permitted(c,binding) && this.db.completeAllowed(turnId,owner);
  }
  private schedule(delay:number) {
    if (!this.connection || this.worker) return;
    clearTimeout(this.timer);
    this.timer=setTimeout(()=>{
      this.timer=undefined;
      const c=this.connection;
      if (!c) return;
      this.worker=this.drain(c).catch(()=>{
        if (this.connection===c) this.error="待处理消息未完成，请核实本机记录。";
      }).finally(()=>{
        this.worker=undefined;
        if (this.connection && this.journal?.counts().pending) this.schedule(1000);
      });
    },delay);
    this.timer.unref();
  }

  private permitted(c:Connection,binding:SlackBinding) {
    return c.verified && this.active(c) && binding.scope===c.scope && this.db.binding()?.id===binding.id;
  }

  private async drain(c:Connection) {
    const binding=this.db.binding();
    if (!binding || !this.permitted(c,binding)) return;
    // Do not start a new platform POST while the deployment controller is verifying
    // that no sends are in flight. Keep pending parts for the next compatible reader.
    const batch=this.db.next(binding.id);
    for (const r of batch) {
      if (!this.permitted(c,binding)) break;
      const rows=await this.options.ingress.listDeliveries(this.options.channel,undefined,r.ts);
      if (!this.permitted(c,binding)) break;
      const matches=rows.filter(d=>d.channel===this.options.channel && d.conversationId===r.conversation && d.replyToMessageId===r.ts);
      if (matches.length>1) {
        this.db.stop(r,"unknown");
        continue;
      }
      const d=matches[0];
      if (d?.status==="pending" && !d.runId && !d.surfaceMessageId &&
          (!r.turn || r.turn===d.turnId) && this.options.queueCancelled?.(d,false)) {
        this.db.stop(r,"cancelled");
        continue;
      }
      if (r.state==="received") {
        // Recover the original Turn on a crash between Bridge commit and local receipt.
        if (d) this.db.submitted(r,d.turnId,d.sessionId);
        else await this.submit(c,binding,r);
      } else if (!d || d.turnId!==r.turn || d.sessionId!==r.session) {
        this.db.stop(r,"unknown");
      } else if (d.status==="completed") {
        this.db.finish(r,d);
      } else if (d.runId && d.runTerminalAt) {
        await this.deliver(c,binding,r,d);
      }
    }
  }

  private async submit(c:Connection,binding:SlackBinding,r:SlackReceipt) {
    const name=await c.transport.peer(binding.user,binding.dm,r.ts,raw=>raw===r.prompt);
    if (!this.permitted(c,binding)) return;
    if (!name || !r.prompt) {
      this.db.stop(r,"rejected");
      this.error="发送者已失效，本次未提交。";
      return;
    }
    try {
      const receipt=await this.options.ingress.submit({
        channel:this.options.channel,conversationId:r.conversation,replyToMessageId:r.ts,
        agentId:c.config.agentId,cwd:c.config.cwd,showThinking:false,
        actorRef:{channel:this.options.channel,id:binding.user},message:r.prompt,idempotencyKey:this.options.channel+":v1:"+r.source,
      });
      this.db.submitted(r,receipt.turnId,receipt.sessionId);
    } catch {
      // Submission may already be committed. Recover the exact delivery, never switch agents or sessions.
      const rows=await this.options.ingress.listDeliveries(this.options.channel,undefined,r.ts);
      const match=rows.find(d=>d.channel===this.options.channel && d.conversationId===r.conversation && d.replyToMessageId===r.ts);
      if (match) this.db.submitted(r,match.turnId,match.sessionId);
      else {
        this.db.stop(r,"unknown");
        this.gapSince ??= Date.now();
        this.error="无法确认本次请求是否受理，请在工作台核对。";
      }
    }
  }

  private async deliver(c:Connection,binding:SlackBinding,r:SlackReceipt,d:ChannelDeliveryRow) {
    const ingress=this.options.ingress;
    if (!ingress.replayEvents || !d.runId) throw Error("无法读取运行结果。");
    let owner=r.owner;
    if (!owner || d.claimOwner!==owner || d.status!=="delivering") {
      owner=this.options.channel+":"+randomUUID();
      if (!await ingress.claimDelivery(d.turnId,owner) || !this.permitted(c,binding)) return;
      if (!this.db.owner(r,owner)) return;
    }
    const replyTarget=this.db.replyTarget(r);
    let parts=this.db.parts(d.turnId);
    if (!parts.length) {
      const events=await ingress.replayEvents(d.sessionId,{afterSequence:d.acceptedSequence});
      if (!this.permitted(c,binding)) return;
      const secrets=[c.config.botToken,c.config.appToken,c.transport.format==="weixin"?replyTarget:undefined].filter((v):v is string=>!!v);
      const reply=slackReply(events,d.runId,secrets,c.transport.format);
      if (!reply.length) return;
      this.db.prepareParts(d.turnId,reply);
      parts=this.db.parts(d.turnId);
    }
    const first=parts[0];
    if (!first || (d.surfaceMessageId && first.ts!==d.surfaceMessageId)) {
      this.db.stop(r,"unknown");
      return;
    }
    const next=parts.find(p=>p.state!=="sent");
    if (next) {
      if (this.postAfter>Date.now()) return;
      if (next.state!=="ready") {
        this.db.stop(r,"unknown");
        return;
      }
      const verified=await c.transport.peer(binding.user,binding.dm,r.ts);
      if (!this.permitted(c,binding)) return;
      if (!verified) {
        this.db.stop(r,"rejected");
        this.error="原私聊身份不可用，未继续发送。";
        return;
      }
      const attempt=this.db.attempt(d.turnId,next.seq,owner);
      if (!attempt) return;
      const result=await c.transport.post(binding.dm,replyTarget,next.text)
        .catch(():PostResult=>({state:"unknown"}));
      this.postAfter=Date.now()+(result.state==="throttled" ? result.delay : 1000);
      this.db.received(d.turnId,next.seq,owner,attempt,result);
      if (result.state==="unknown") this.error="发送结果待核实，不会重复发送。";
      if (result.state==="rejected") this.error="平台拒绝发送，请检查机器人权限和原私聊。";
      if (result.state!=="sent" || !this.permitted(c,binding) || next.seq<parts.length-1) return;
      next.state="sent";
      next.ts=result.ts;
    }
    // Publish the primary receipt only once all required fragments have durable proof.
    if (!first.ts || !this.canComplete(d.turnId,owner)) return;
    if (!d.surfaceMessageId && !await ingress.ackDelivery(d.turnId,owner,first.ts)) return;
    if (!this.permitted(c,binding) || !this.canComplete(d.turnId,owner)) return;
    if (await ingress.completeDelivery(d.turnId,owner)) this.db.finish(r,{...d,claimOwner:owner});
  }
}
