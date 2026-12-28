import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { ChannelDeliveryRow, ChannelSessionIngress } from "@codebridge/core";
import {
  checkInstallation, parseSlackMessage, postSlackText, record, slackReply, slackUser, socketAddress, verifySlackBot,
  type SlackIdentity, type SlackMessage,
} from "./slack-api.js";
import { SlackJournal, slackKey, type SlackBinding, type SlackReceipt } from "./slack-journal.js";
import { privateDatabase } from "./catalog.js";

export { verifySlackBot } from "./slack-api.js";
export interface SlackConfig {
  enabled: boolean;
  appId?: string;
  teamId?: string;
  botId?: string;
  appToken?: string;
  botToken?: string;
  agentId: string;
  agentRevision?: string;
  pendingActivation?: boolean;
  cwd: string;
}
interface Peer { user: string; name: string; dm: string }
interface Candidate extends Peer { id: string; expiresAt: number }
export interface SlackStatus {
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
type Socket = Pick<WebSocket, "addEventListener"|"close"|"send">;
interface SlackOptions {
  dataDir: string;
  config: () => SlackConfig | undefined;
  ingress: Pick<ChannelSessionIngress, "submit" | "listDeliveries" | "claimDelivery" | "ackDelivery" |
    "completeDelivery" | "replayEvents" | "cancelRun">;
  isMaintenance: () => boolean;
  /** Only a matching, durable cancellation is proof a queued turn never ran. */
  queueCancelled?: (row: ChannelDeliveryRow, revoke: boolean) => boolean;
  fetch?: typeof fetch;
  socket?: (url: string) => Socket;
}
interface Origin {
  conversationId: string;
  actorId: string;
  replyToMessageId: string;
  agentId: string;
  cwd: string;
}
type Configured = SlackConfig & Required<Pick<SlackConfig,"teamId"|"botId"|"appId"|"botToken"|"appToken">>;
interface Connection {
  config: Configured;
  identity: SlackIdentity;
  socket: Socket;
  installation: string;
  verified: boolean;
  scope: string;
}

function configured(c?: SlackConfig): c is Configured {
  return !!c && !!c.appId && /^A[A-Z0-9]+$/.test(c.appId) && !!c.teamId && /^T[A-Z0-9]+$/.test(c.teamId)
    && !!c.botId && /^B[A-Z0-9]+$/.test(c.botId) && !!c.botToken && !!c.appToken && !!c.agentId
    && !!c.cwd && isAbsolute(c.cwd);
}

function sameConfig(a: Configured, b?: SlackConfig) {
  return b?.enabled && a.appId===b.appId && a.teamId===b.teamId && a.botId===b.botId &&
    a.agentId===b.agentId && a.agentRevision===b.agentRevision && a.cwd===b.cwd &&
    a.appToken===b.appToken && a.botToken===b.botToken;
}

function fresh(ts: string, since: number) {
  const [seconds,microseconds] = ts.split(".");
  const at = Number(seconds)*1000 + Number(microseconds)/1000;
  return at >= since && at <= Date.now()+30_000;
}

/** An explicitly paired Slack DM may submit a normal personal turn, never an owner command. */
export class SlackService {
  private journal?: SlackJournal;
  private connection?: Connection;
  private opening?: () => void;
  private generation = 0;
  private closed = false;
  private retry?: NodeJS.Timeout;
  private retries = 0;
  private reconnecting = false;
  private error?: string;
  private gapSince?: number;
  private challenge?: { hash: string; since:number; expiresAt: number; attempts: number };
  private candidate?: Candidate;
  private timer?: NodeJS.Timeout;
  private worker?: Promise<void>;
  private postAfter = 0;
  private readonly http: typeof fetch;

  constructor(private readonly options: SlackOptions) {
    this.http = options.fetch ?? fetch;
  }

  private get db() {
    if (this.closed) throw Error("Slack 服务已关闭。");
    return this.journal ??= new SlackJournal(this.options.dataDir);
  }

  // During maintenance only durable intake and receipts for already issued requests may advance.
  private current(c: Connection) {
    const live=this.options.config();
    return this.connection===c && sameConfig(c.config,live) && !live?.pendingActivation;
  }

  private active(c: Connection) {
    return this.current(c) && !this.options.isMaintenance();
  }

  // A paused process may restart without opening Slack. A stored pairing still protects the old scope.
  private storedPairing() {
    if (!existsSync(join(this.options.dataDir,"slack.sqlite"))) return false;
    const db=privateDatabase(this.options.dataDir,"slack.sqlite",{readOnly:true});
    try { return !!db.prepare("SELECT 1 FROM pairing WHERE slot=1").get(); }
    finally { db.close(); }
  }

  status(): SlackStatus {
    const config = this.options.config();
    const c = this.connection;
    const connected = !!c && !!sameConfig(c.config,config) && !config?.pendingActivation;
    const binding = this.journal?.binding();
    const paired = binding && c && binding.scope===c.scope && connected
      ? {user:binding.user,name:binding.name,dm:binding.dm} : undefined;
    return {
      enabled: config?.enabled===true, configured: configured(config), connected,
      team: c?.identity.team, bot: c?.identity.bot, app: c?.config.appId, paired,
      bindingStored:this.journal ? !!binding : this.storedPairing(), installationVerified:connected && !!c?.verified,
      connecting:!!(this.opening || this.retry || this.reconnecting),
      candidate: connected && this.candidate && this.candidate.expiresAt>Date.now() ? {...this.candidate} : undefined,
      ...(this.journal?.counts() ?? {pending:0, unknown:0, rejected:0}),
      error:this.error, gapSince:this.gapSince,
    };
  }

  async connect(): Promise<void> {
    if (this.closed) throw Error("Slack 服务已关闭。");
    const value = this.options.config();
    if (this.connection && sameConfig(this.connection.config,value)) return;
    this.stopSocket();
    if (!value?.enabled) return;
    if (!configured(value)) throw Error("请先核对 Slack 应用、工作区、机器人、项目和 Agent。");
    const config = {...value};
    const generation = this.generation;
    try {
      const identity = await verifySlackBot(config.botToken, this.http);
      if (identity.team!==config.teamId || identity.bot!==config.botId) throw Error("身份不符");
      if (this.generation!==generation) throw Error("设置已变更");
      const verified=await checkInstallation(this.http,config.botToken,identity,config.appId);
      if (this.generation!==generation) throw Error("设置已变更");
      const url = await socketAddress(this.http, config.appToken, config.appId);
      if (this.generation!==generation || !sameConfig(config,this.options.config())) throw Error("设置已变更");
      // A started but unacknowledged POST must be investigated, never implicitly retried.
      this.db.interrupt();
      const installation = slackKey("slack",identity.team,config.appId,identity.bot,identity.user);
      const scope = slackKey(installation,config.agentId,config.cwd,config.agentRevision??"");
      const socket = this.options.socket?.(url) ?? new WebSocket(url);
      const c: Connection = {config,identity,socket,installation,scope,verified};
      await new Promise<void>((resolve,reject)=>{
        let ready = false;
        const stop = () => {
          clearTimeout(deadline);
          if (this.generation!==generation) return;
          if (ready) this.lost(c);
          else {
            this.generation++;
            this.opening=undefined;
            socket.close();
            reject(Error("Slack 尚未验证应用。"));
          }
        };
        const deadline = setTimeout(stop,10_000);
        this.opening=stop;
        socket.addEventListener("error",stop);
        socket.addEventListener("close",stop);
        socket.addEventListener("message",event=>{
          if (this.generation!==generation) return;
          try {
            if (typeof event.data!=="string" || event.data.length>1_000_000) return stop();
            const frame: unknown = JSON.parse(event.data);
            if (!record(frame) || frame.type==="disconnect") return stop();
            if (!ready) {
              if (frame.type!=="hello" || !record(frame.connection_info) || frame.connection_info.app_id!==config.appId ||
                  !sameConfig(config,this.options.config())) return stop();
              const binding=this.db.binding();
              if (binding?.scope===scope) c.verified=true;
              ready=true;
              clearTimeout(deadline);
              this.opening=undefined;
              this.connection=c;
              this.error=binding && binding.scope!==scope
                ? "绑定范围已变化，请解除旧绑定后重新配对。" : undefined;
              this.retries=0;
              this.schedule(0);
              resolve();
              return;
            }
            if (typeof frame.envelope_id!=="string" || !frame.envelope_id.trim()) {
              if (frame.type==="events_api") this.gapSince ??= Date.now();
              return;
            }
            if (frame.type==="events_api") {
              const msg = parseSlackMessage(frame.payload,identity,config.appId);
              if (msg) {
                if (this.current(c)) {
                  c.verified=true;
                  this.receive(c,msg);
                } else {
                  this.gapSince ??= Date.now();
                  this.error="连接身份变化，部分 Slack 消息可能未受理，请核对原对话。";
                }
              }
            }
            // Unsupported events are intentionally discarded. Eligible requests have already
            // committed their source identity and minimal recovery input to the journal.
            socket.send(JSON.stringify({envelope_id:frame.envelope_id}));
          } catch {
            // A failed local write cannot be acknowledged. Slack may redeliver the original event.
            stop();
          }
        });
      });
    } catch {
      if (generation===this.generation) this.error="Slack 连接未建立，请检查令牌、应用和网络。";
      throw Error("无法核对 Slack 连接，请检查应用、工作区和授权。");
    }
  }

  private lost(c: Connection) {
    if (this.connection!==c) return;
    this.gapSince ??= Date.now();
    this.error="Slack 连接中断，离线期间可能遗漏消息。";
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
    this.opening?.();
    this.generation++;
    this.challenge=undefined;
    this.candidate=undefined;
    const active = this.connection;
    this.connection=undefined;
    active?.socket.close();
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
    if (!c || !this.active(c)) throw Error("请先连接并核对 Slack。");
    if (this.db.binding()) throw Error("已有本人绑定，请先解除。");
    const code="CB-PAIR-"+randomBytes(18).toString("hex");
    const since=Date.now();
    this.challenge={hash:slackKey(code), since, expiresAt:since+5*60_000,attempts:5};
    this.candidate=undefined;
    return {code,expiresAt:this.challenge.expiresAt};
  }

  async confirmPairing(candidateId: string): Promise<void> {
    const c=this.connection, candidate=this.candidate;
    if (!candidate || !c || !this.active(c) || candidate.id!==candidateId ||
        candidate.expiresAt<=Date.now()) throw Error("配对请求已失效，请重新发起。");
    const name=await slackUser(this.http,c.config.botToken,c.identity.team,candidate.user);
    if (name!==candidate.name || this.candidate!==candidate || !this.active(c) || candidate.expiresAt<=Date.now()) {
      throw Error("当前身份已变化，请重新配对。");
    }
    this.candidate=undefined;
    this.db.bind(c.scope,candidate.user,name,candidate.dm);
  }

  async revoke(): Promise<void> {
    this.candidate=undefined;
    this.challenge=undefined;
    if (!this.journal && !existsSync(join(this.options.dataDir,"slack.sqlite"))) return;
    const binding=this.db.revoke();
    if (!binding) return;
    const ingress=this.options.ingress;
    const rows=await ingress.listDeliveries("slack").catch(()=>{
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

  private receive(c:Connection,msg:SlackMessage) {
    const text=msg.text.trim();
    if (/CB-PAIR-/i.test(text)) {
      const expected=this.challenge;
      if (!expected || expected.attempts<=0 || expected.expiresAt<=Date.now() || !fresh(msg.ts,expected.since)) return;
      if (this.options.isMaintenance()) {
        this.error="服务维护期间无法完成配对，请在恢复后重新配对。";
        this.gapSince ??= Date.now();
        return;
      }
      expected.attempts--;
      if (slackKey(text)!==expected.hash) return;
      expected.attempts=0;
      void slackUser(this.http,c.config.botToken,c.identity.team,msg.user).then(name=>{
        if (this.challenge!==expected || !name || !this.active(c) || expected.expiresAt<=Date.now()) return;
        this.candidate={id:randomUUID(),name,user:msg.user,dm:msg.dm,expiresAt:expected.expiresAt};
        this.challenge=undefined;
      }).catch(()=>{ if (this.connection===c) this.error="配对身份未核实，请重新配对。"; });
      return;
    }
    const binding=this.db.binding();
    if (!binding || binding.scope!==c.scope || msg.user!==binding.user || msg.dm!==binding.dm ||
        !fresh(msg.ts,binding.since) || text.startsWith("/")) return;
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

  async authorizeRun(input: Origin): Promise<boolean> {
    const c=this.connection;
    if (!c || !this.isCurrentRequest(input)) return false;
    try {
      const verified=await slackUser(this.http,c.config.botToken,c.identity.team,input.actorId);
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
        if (this.connection===c) this.error="Slack 待处理消息未完成，请核实本机记录。";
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
      const rows=await this.options.ingress.listDeliveries("slack",undefined,r.ts);
      if (!this.permitted(c,binding)) break;
      const matches=rows.filter(d=>d.channel==="slack" && d.conversationId===r.conversation && d.replyToMessageId===r.ts);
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
    const name=await slackUser(this.http,c.config.botToken,c.identity.team,binding.user);
    if (!this.permitted(c,binding)) return;
    if (!name || !r.prompt) {
      this.db.stop(r,"rejected");
      this.error="Slack 发送者已失效，本次未提交。";
      return;
    }
    try {
      const receipt=await this.options.ingress.submit({
        channel:"slack",conversationId:r.conversation,replyToMessageId:r.ts,
        agentId:c.config.agentId,cwd:c.config.cwd,showThinking:false,
        actorRef:{channel:"slack",id:binding.user},message:r.prompt,idempotencyKey:"slack:v1:"+r.source,
      });
      this.db.submitted(r,receipt.turnId,receipt.sessionId);
    } catch {
      // Submission may already be committed. Recover the exact delivery, never switch agents or sessions.
      const rows=await this.options.ingress.listDeliveries("slack",undefined,r.ts);
      const match=rows.find(d=>d.channel==="slack" && d.conversationId===r.conversation && d.replyToMessageId===r.ts);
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
      owner="slack:"+randomUUID();
      if (!await ingress.claimDelivery(d.turnId,owner) || !this.permitted(c,binding)) return;
      if (!this.db.owner(r,owner)) return;
    }
    let parts=this.db.parts(d.turnId);
    if (!parts.length) {
      const events=await ingress.replayEvents(d.sessionId,{afterSequence:d.acceptedSequence});
      if (!this.permitted(c,binding)) return;
      const reply=slackReply(events,d.runId,[c.config.botToken,c.config.appToken]);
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
      const verified=await slackUser(this.http,c.config.botToken,c.identity.team,binding.user);
      if (!this.permitted(c,binding)) return;
      if (!verified) {
        this.db.stop(r,"rejected");
        this.error="原私聊身份不可用，未继续发送。";
        return;
      }
      const attempt=this.db.attempt(d.turnId,next.seq,owner);
      if (!attempt) return;
      const result=await postSlackText(this.http,c.config.botToken,binding.dm,r.thread??undefined,next.text);
      this.postAfter=Date.now()+(result.state==="throttled" ? result.delay : 1000);
      this.db.received(d.turnId,next.seq,owner,attempt,result);
      if (result.state==="unknown") this.error="发送结果待核实，不会重复发送。";
      if (result.state==="rejected") this.error="Slack 拒绝发送，请检查机器人权限和原私聊。";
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
