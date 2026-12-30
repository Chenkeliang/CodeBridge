import {
  BOT_PROVIDERS, BotAccountSchema, BotProfileSchema, botApplicationIds, botChannel, botEnvironment, botIdPattern,
  keychainServiceFor, primaryBotConflict, resolveSecretRef, storeKeychainSecret,
  type AppConfig, type BotAccount, type BotChannel, type BotProvider, type ConfigStore, type SecretOptions,
} from "@codebridge/core";
import { openPrivateFeishu } from "@codebridge/channel-feishu";
import type { AgentProfile } from "@codebridge/session-catalog";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { PairedSession, type OpenTransport, type PairedConfig, type PairedOptions } from "./paired-session.js";
import { record } from "./direct-transport.js";
import { openDiscord } from "./direct-discord.js";
import { openDingtalk } from "./direct-dingtalk.js";
import { openTelegram } from "./direct-telegram.js";
import { openWeixin, WeixinLogins } from "./direct-weixin.js";
import { openWecom } from "./direct-wecom.js";
import { openSlack } from "./slack.js";
import { installationFact } from "./delivery-facts.js";

const transports:Record<BotProvider,OpenTransport>={
  feishu:(config,events)=>openPrivateFeishu(config.appId!,config.botToken!,events),
  telegram:openTelegram,slack:openSlack,wecom:openWecom,dingtalk:openDingtalk,discord:openDiscord,weixin:openWeixin,
};
interface Options extends Pick<PairedOptions,"dataDir"|"ingress"|"isMaintenance"|"queueCancelled"> {
  store:ConfigStore;
  agents:()=>AgentProfile[];
  agentRevision:(agentId:string)=>string|undefined;
  directories:(agentId:string)=>string[];
  activePrimary:(provider:"feishu"|"telegram")=>AppConfig;
  busy:(channel:BotChannel)=>boolean;
  secrets?:SecretOptions;
  weixinHttp?:typeof fetch;
  transports?:Partial<Record<BotProvider,OpenTransport>>;
}
interface Entry {
  session:PairedSession;
  current?:PairedConfig;
  source?:BotAccount;
  problem?:string;
  changing:boolean;
}
type Field="credential"|"appToken";
const key=(b:BotAccount)=>botChannel(b.provider,b.id);
const changed=()=>new HTTPException(409,{message:"机器人或 Agent 已变化，请刷新后重试。"});
const invalid=(message:string)=>new HTTPException(400,{message});

/** Primary channels retain their original policy and controls. Named accounts are
 * explicitly paired private connections, each with a separate durable address. */
export class BotAccounts {
  private entries=new Map<BotChannel,Entry>();
  private closed=false;
  private readonly logins:WeixinLogins;
  constructor(private readonly opts:Options) {this.logins=new WeixinLogins(opts.weixinHttp);}

  private list() { return this.opts.store.get().botAccounts??[]; }
  private conflict(account:Pick<BotAccount,"provider"|"appId">) {
    return primaryBotConflict(account,this.opts.store.get()) ||
      (account.provider==="feishu" || account.provider==="telegram") &&
      primaryBotConflict(account,this.opts.activePrimary(account.provider));
  }
  private choices() {
    return this.opts.agents().filter(a=>a.status==="healthy" && a.adapter!=="sdk" && this.opts.agentRevision(a.agentId))
      .map(a=>({id:a.agentId,name:a.displayName,directories:this.opts.directories(a.agentId)}))
      .filter(a=>a.directories.length);
  }
  private available(b:BotAccount) {
    return !this.closed && !this.conflict(b) && this.opts.agentRevision(b.agentId)===b.agentRevision &&
      this.choices().some(a=>a.id===b.agentId && a.directories.includes(b.cwd));
  }
  private current(entry:Entry) {
    const source=entry.source;
    if (!entry.current || !source) return;
    const saved=this.list().find(a=>a.id===source.id);
    if (!saved || JSON.stringify(saved)!==JSON.stringify(source) || !this.available(saved)) return;
    return entry.current;
  }

  private entry(account:BotAccount) {
    const channel=key(account);
    const prior=this.entries.get(channel);
    if (prior) return prior;
    const opts=this.opts;
    const entry:Entry={
      changing:false,
      session:new PairedSession({
        dataDir:opts.dataDir, ingress:opts.ingress, isMaintenance:opts.isMaintenance,
        queueCancelled:opts.queueCancelled, channel, config:()=>this.current(entry),
        configured:value=>!!value?.appId && !!value.botToken,
        open:opts.transports?.[account.provider]??transports[account.provider],
      }),
    };
    this.entries.set(channel,entry);
    return entry;
  }

  get(channel:BotChannel) {
    const entry=this.entries.get(channel);
    return entry && entry.session.isConnected() && !entry.current?.pendingActivation ? entry.session : undefined;
  }
  revision(channel:BotChannel) {
    const entry=this.entries.get(channel);
    return entry && this.get(channel) ? entry.current?.agentRevision : undefined;
  }

  deliverySources() {
    return this.list().map(b => {
      const entry = this.entries.get(key(b));
      const live = b.enabled && entry && !entry.changing && !this.closed
        ? entry.session.deliveryIdentity() : undefined;
      return installationFact(b.provider, key(b), b.name, b.appId, b.enabled, live);
    });
  }

  private services(id:string,field:Field) {
    return ["a","b"].map(slot=>keychainServiceFor(["bots",id,field,slot],this.opts.dataDir));
  }
  private read(b:BotAccount,field:Field) {
    const ref=field==="credential" ? b.credentialRef : b.appTokenRef;
    if (!ref || (ref!==botEnvironment(b.id,field) && !this.services(b.id,field).some(s=>"keychain:"+s===ref)))
      throw invalid("机器人只能使用自己的凭据引用。");
    return resolveSecretRef(ref,this.opts.secrets);
  }
  private save(id:string,body:Record<string,unknown>,check:()=>void,revision:string) {
    const {credential,appToken,loginId,...fields}=body;
    const parsed=BotProfileSchema.safeParse({...fields,id});
    if (!parsed.success) throw invalid("请核对机器人标识、名称、应用 ID、Agent 和项目目录。");
    const profile=parsed.data;
    const before=this.list().find(item=>item.id===id);
    if (before && (profile.provider!==before.provider || profile.appId!==before.appId || profile.teamId!==before.teamId))
      throw invalid("不能更换账号身份，请使用新的机器人标识。");
    if (this.conflict(profile) || this.list().some(item=>item.id!==id && item.provider===profile.provider && item.appId===profile.appId))
      throw invalid("这个机器人已作为主连接或其他账号登记。");
    if (!botApplicationIds[profile.provider].test(profile.appId) ||
        (profile.provider==="slack" ? !profile.teamId : !!(profile.teamId || appToken)))
      throw invalid("请核对当前平台的应用 ID 和工作区。");
    const grant=loginId!==undefined ? this.logins.grant(id,loginId,revision) : undefined;
    if (profile.provider==="weixin" ? credential || appToken || !before && !grant ||
        grant && (grant.appId!==profile.appId || before && grant.user!==before.weixinUserId) : !!grant)
      throw invalid("请使用微信本人扫码绑定对应的机器人。");
    const agentRevision=this.opts.agentRevision(profile.agentId);
    if (!agentRevision || !this.choices().some(a=>a.id===profile.agentId && a.directories.includes(profile.cwd)))
      throw invalid("请选择可用的 Agent 和已授权目录。");
    if (before) {
      const entry=this.entry(before);
      if (before.enabled || entry.current || entry.changing) throw invalid("请先暂停该机器人。");
      if (entry.session.status().bindingStored) throw invalid("请先解除绑定，再编辑机器人。");
    }
    const credentialFor=(field:Field,value:unknown)=>{
      const previous=field==="credential" ? before?.credentialRef : before?.appTokenRef;
      if (previous && (value===undefined || value==="")) return previous;
      if (previous?.startsWith("env:")) throw invalid("此凭据由环境变量管理。");
      if (typeof value!=="string" || !/^[\x21-\x7e]{6,4096}$/.test(value)) throw invalid("请填写有效的机器人凭据。");
      if (profile.provider==="telegram" && (!/^\d+:[A-Za-z0-9_-]+$/.test(value) || value.split(":")[0]!==profile.appId))
        throw invalid("Telegram 机器人 ID 与令牌不符。");
      if (profile.provider==="slack" && !value.startsWith(field==="appToken"?"xapp-":"xoxb-"))
        throw invalid("请分别填写 Slack Bot Token 和 App Token。");
      const service=this.services(id,field).find(s=>"keychain:"+s!==previous)!;
      const ref="keychain:"+service;
      return {ref,write:()=>{
        storeKeychainSecret(service,value,this.opts.secrets);
        if (resolveSecretRef(ref,this.opts.secrets)!==value) throw Error("secret_write_failed");
      }};
    };
    const secret=credentialFor("credential",grant?.credential??credential);
    const extra=profile.provider==="slack" ? credentialFor("appToken",appToken) : undefined;
    const next=BotAccountSchema.parse({...profile,enabled:false,agentRevision,
      ...(profile.provider==="weixin" ? {weixinUserId:grant?.user??before?.weixinUserId}:{}),
      credentialRef:typeof secret==="string" ? secret : secret.ref,
      ...(extra ? {appTokenRef:typeof extra==="string"?extra:extra.ref} : {})});
    if (!before && this.list().length>=32) throw invalid("最多允许 32 个附加机器人。");
    check();
    // Write only inactive slots. A failed write leaves every saved reference unchanged.
    if (typeof secret!=="string") secret.write();
    if (extra && typeof extra!=="string") extra.write();
    check();
    if (!this.available(next)) throw changed();
    this.replace(next);
    this.logins.close(id);
  }
  private replace(account:BotAccount) {
    this.opts.store.save({botAccounts:[...this.list().filter(b=>b.id!==account.id),account]});
  }
  private async stop(entry:Entry) {
    entry.current=undefined;
    entry.source=undefined;
    await entry.session.disconnect();
  }
  private async open(b:BotAccount,entry:Entry,check:()=>void) {
    if (!this.available(b)) throw invalid("请检查应用是否重复、Agent 版本和项目目录，变化后需要重新登记。");
    try {
      entry.source=structuredClone(b);
      entry.current={
        enabled:true,pendingActivation:true,appId:b.appId,teamId:b.teamId,
        weixinUserId:b.weixinUserId,botToken:this.read(b,"credential"),appToken:b.appTokenRef?this.read(b,"appToken"):undefined,
        cwd:b.cwd,agentId:b.agentId,agentRevision:b.agentRevision,
      };
      await entry.session.connect();
      check();
      if (!this.current(entry) || !entry.session.isConnected()) throw changed();
      if (!b.enabled) {
        this.replace({...b,enabled:true});
        entry.source=structuredClone(this.list().find(item=>item.id===b.id));
      }
      entry.current.pendingActivation=false;
      entry.problem=undefined;
    } catch (error) {
      await this.stop(entry);
      entry.problem="连接失败，请核对应用身份、凭据、网络和平台订阅。";
      if (error instanceof HTTPException) throw error;
      throw invalid(entry.problem);
    }
  }

  // A failing or missing credential must not block the other channels at startup.
  async start() {
    // Permit authenticated connections and durable intake during maintenance,
    // just like primary Slack. PairedSession gates execution and external sends.
    if (this.closed) return;
    const saved=this.list();
    for (const [channel,entry] of this.entries) {
      if (!entry.changing && entry.current && (!saved.some(b=>key(b)===channel && b.enabled) || !this.current(entry)))
        await this.stop(entry);
    }
    await Promise.all(saved.filter(b=>b.enabled).map(async b=>{
      const entry=this.entry(b);
      if (entry.changing || this.closed) return;
      entry.changing=true;
      try {
        const state=entry.session.status();
        if (!state.connected && !state.connecting) await this.open(b,entry,()=>{});
      } catch { entry.problem??="Agent、项目或私聊连接不可用，请核对配置。"; }
      finally { entry.changing=false; }
    }));
  }
  async close() {
    this.closed=true;
    this.logins.close();
    await Promise.all([...this.entries.values()].map(entry=>entry.session.close()));
    this.entries.clear();
  }

  summary(): import("@codebridge/core").BotSummary {
    const list=this.list();
    let ready=0, attention=0;
    for (const account of list) {
      if (!account.enabled) continue;
      try {
        const state=this.entry(account).session.status();
        if (state.connected && state.installationVerified && state.paired) ready++;
        if (state.error || state.unknown || !state.connected || !state.paired) attention++;
      } catch { attention++; } // A damaged optional journal must not take down primary health reporting.
    }
    return {total:list.length,enabled:list.filter(b=>b.enabled).length,ready,attention};
  }

  snapshot() {
    return {providers:BOT_PROVIDERS,agents:this.choices(),accounts:this.list().map(b=>{
      const entry=this.entry(b);
      const {credentialRef,appTokenRef,agentRevision,weixinUserId,...profile}=b;
      const state=entry.session.status();
      const unavailable=b.agentRevision!==this.opts.agentRevision(b.agentId) || !this.opts.directories(b.agentId).includes(b.cwd);
      return {...profile,channel:key(b),environmentManaged:[credentialRef,appTokenRef].some(v=>v?.startsWith("env:")),
        ...state,configured:true,enabled:b.enabled,changing:entry.changing,
        error:this.conflict(b) ? "应用与主连接重复，已停止处理。" : unavailable ? "Agent 或目录已变化，请重新核对。"
          : entry.problem??state.error};
    })};
  }

  private async change(b:BotAccount,action:string,body:Record<string,unknown>,check:()=>void) {
    const entry=this.entry(b);
    if (entry.changing) throw changed();
    entry.changing=true;
    try {
      check();
      if (action==="enable") {
        if (b.enabled && entry.session.status().connected) return;
        await this.open(b,entry,check);
      } else if (action==="pause") {
        if (this.opts.busy(key(b)) || entry.session.status().pending) throw invalid("还有任务正在处理，请稍后暂停或先解除绑定。");
        if (b.enabled) this.replace({...b,enabled:false});
        await this.stop(entry);
        entry.problem=undefined;
      } else if (action==="revoke") {
        await entry.session.revoke();
      } else if (action==="remove") {
        const state=entry.session.status();
        if (state.unknown) throw invalid("仍有结果待核实，已保留这个账号和回执。");
        if (b.enabled || state.bindingStored || state.pending || this.opts.busy(key(b)))
          throw invalid("请先解除绑定、暂停并核对未完成任务。");
        this.opts.store.save({botAccounts:this.list().filter(item=>item.id!==b.id)});
        this.logins.close(b.id);
        await entry.session.close();
        this.entries.delete(key(b));
      } else if (action==="pair" && this.get(key(b))) {
        return entry.session.startPairing();
      } else if (action==="confirm" && this.get(key(b)) && typeof body.candidateId==="string") {
        await entry.session.confirmPairing(body.candidateId,check);
      } else throw invalid("请检查连接状态和配对请求。");
    } finally { entry.changing=false; }
  }

  mount(app:Hono,revision:()=>string) {
    const root="/v1/management/bots";
    app.on(["GET","PUT","POST"],[root,root+"/:id",root+"/:id/:action"],async c=>{
      c.header("Cache-Control","no-store");
      if (c.req.header("x-codebridge-run-id")!==undefined) return c.json({error:"local_management_only"},403);
      const id=c.req.param("id"),action=c.req.param("action");
      const check=()=>{
        if (this.closed || this.opts.isMaintenance() || c.req.header("if-match")!==revision()) throw changed();
      };
      try {
        const method=c.req.method;
        if (method!=="GET") {
          check();
          const body:unknown=await c.req.json().catch(()=>null);
          if (!id || !record(body)) throw invalid("请填写完整的机器人设置。");
          check();
          if (!botIdPattern.test(id)) throw invalid("请核对机器人标识。");
          if (method==="POST" && action?.startsWith("weixin-")) {
            const prior=this.list().find(b=>b.id===id);
            if (prior && (prior.provider!=="weixin" || prior.enabled || this.entry(prior).session.status().bindingStored))
              throw invalid("请先暂停这个微信机器人并解除绑定。");
            const rev=revision();
            if (action==="weixin-cancel") {
              this.logins.cancel(id,body.loginId);
              return c.json({cancelled:true});
            }
            try {
              const login=action==="weixin-qr" ? await this.logins.begin(id,rev)
                : action==="weixin-status" ? await this.logins.poll(id,body.loginId,rev,body.pin) : undefined;
              if (!login) throw invalid("未知微信操作。");
              check();
              return c.json(login);
            } catch (error) {
              if (error instanceof HTTPException) throw error;
              throw invalid("微信授权未完成。请检查网络和二维码有效期，再重新获取二维码。");
            }
          }
          if (method==="PUT" && !action) this.save(id,body,check,revision());
          else if (method==="POST" && action) {
            const b=this.list().find(item=>item.id===id);
            if (!b) throw new HTTPException(404,{message:"未找到该机器人。"});
            const pairing=await this.change(b,action,body,check);
            if (pairing) return c.json({pairing,revision:revision()});
          } else throw invalid("不支持该操作。");
        } else if (id) throw new HTTPException(404,{message:"请查询机器人列表。"});
        return c.json({...this.snapshot(),revision:revision()});
      } catch (error) {
        if (error instanceof HTTPException) throw error;
        throw invalid("操作未完成，请检查本机凭据存储和机器人状态，刷新核对后再试。");
      }
    });
  }
}
