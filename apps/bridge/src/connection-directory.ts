import type { AppConfig, ConfigStore, SecretOptions } from "@codebridge/core";
import { keychainServiceFor, resolveSecretRef, storeKeychainSecret } from "@codebridge/core";
import type { AgentProfile } from "@codebridge/session-catalog";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ChannelConnections, ManagedChannelId } from "./channel-connections.js";
import type { SlackService, SlackConfig, SlackStatus } from "./slack.js";
import { verifySlackBot } from "./slack-api.js";
import { installationFact } from "./delivery-facts.js";

type StoredSlack = NonNullable<AppConfig["slack"]>;
type Action = (body: Record<string,unknown>, recheck: () => void) => Promise<unknown>;
interface ChannelEntry {
  metadata(): object;
  test: Action;
  save: Action;
  apply: Action;
  commands?: ReadonlyMap<string,Action>;
}

/** Transport registration is trusted application code. Request data can only select an entry. */
export class ConnectionDirectory {
  private entries = new Map<string,ChannelEntry>();
  constructor(private readonly connections: ChannelConnections) {
    for(const channel of ["feishu","telegram"] as const satisfies readonly ManagedChannelId[]) {
      this.register(channel, {
        metadata:()=>connections.metadata(channel),
        test:body=>connections.test(channel, body),
        save:(body, recheck)=>connections.save(channel, body, recheck),
        apply:async (_,recheck)=>{ recheck(); await connections.apply(channel); },
      });
    }
  }
  register(id:string, entry:ChannelEntry) {
    if (!/^[a-z][a-z0-9-]*$/.test(id) || this.entries.has(id)) throw Error("渠道 ID 无效或重复");
    this.entries.set(id,entry);
  }
  deliverySources(bots?: Pick<import("./bot-accounts.js").BotAccounts, "deliverySources">) {
    const slack = this.entries.get("slack");
    return [
      ...this.connections.deliverySources(),
      ...(slack instanceof SlackControl ? slack.deliverySources() : []),
      ...(bots?.deliverySources() ?? []),
    ];
  }
  mount(app:Hono, revision:()=>string, snapshot:()=>unknown, bots?:()=>import("@codebridge/core").BotSummary) {
    const entry=(name:string)=>{
      const channel=this.entries.get(name);
      if (!channel) throw new HTTPException(404,{message:"未知渠道"});
      return channel;
    };
    const root="/v1/management/connections";
    app.get(root,c=>c.json({channels:[...this.entries].map(([channel,v])=>({channel,...v.metadata()})),bots:bots?.()}));
    app.get(root+"/:channel",c=>c.json({ ...entry(c.req.param("channel")!).metadata(),revision:revision() }));
    app.on(["PUT","POST"],[root+"/:channel",root+"/:channel/:command"],async c=>{
      if(c.req.header("x-codebridge-run-id")) throw new HTTPException(403,{message:"请在本机管理页操作"});
      const name=c.req.param("channel")!;
      const channel=entry(name), command=c.req.param("command");
      const action=c.req.method==="PUT" ? !command && channel.save :
        command==="test"?channel.test:command==="apply"?channel.apply:command&&channel.commands?.get(command);
      if(!action) throw new HTTPException(404,{message:"未知连接操作"});
      const rev=c.req.header("if-match");
      const recheck=()=>{ if(revision()!==rev) throw new HTTPException(409,{message:"配置已变化，请刷新后重试"}); };
      const body=command==="apply"?{}:await c.req.json().catch(()=>null);
      if(!body||typeof body!=="object"||Array.isArray(body))throw new HTTPException(400,{message:"请求内容必须是对象"});
      recheck();
      const result=await action(body, recheck);
      c.header("Cache-Control","no-store");
      return c.json(result ?? snapshot());
    });
  }
}

interface SlackControlOptions {
  store: ConfigStore;
  dataDir: string;
  agents: () => AgentProfile[];
  agentRevision?: (agentId:string) => string | undefined;
  /** Directory choices must originate from a previously authorized local scope. */
  directories: (agent: string) => string[];
  busy: () => boolean;
  service: Pick<SlackService,"status"|"connect"|"disconnect"|"startPairing"|"confirmPairing"|"revoke">
    & Partial<Pick<SlackService, "deliveryIdentity">>;
  secrets?: SecretOptions;
  fetch?: typeof fetch;
}

export class SlackControl implements ChannelEntry {
  private current?: SlackConfig;
  private source?: StoredSlack;
  private switching = false;
  private problem?: string;
  constructor(private opts:SlackControlOptions) {}
  deliverySources() {
    const stored = this.opts.store.get().slack;
    if (!stored) return [];
    const live = !this.switching && stored.enabled && this.config() ? this.opts.service.deliveryIdentity?.() : undefined;
    return [installationFact("slack", "slack", "Slack", stored.appId, stored.enabled, live)];
  }
  private revision(id:string) {
    const revision=this.opts.agentRevision?.(id);
    return revision?.trim() && revision.length<=128 ? revision : undefined;
  }
  private currentSource(stored?:StoredSlack) {
    return JSON.stringify(stored)===JSON.stringify(this.opts.store.get().slack);
  }
  // Called by the adapter at each security boundary, including before resuming queued work.
  config = () => {
    const value=this.current;
    if(!value || !this.currentSource(this.source)) return;
    if(this.opts.agentRevision && (!value.agentRevision || this.revision(value.agentId)!==value.agentRevision)) return;
    if(!this.opts.directories(value.agentId).includes(value.cwd)) return;
    return value;
  };
  private choices() {
    const cfg=this.opts.store.get();
    return this.opts.agents().filter(a=>a.status==="healthy" && a.adapter!=="sdk" &&
      cfg.backends[a.agentId]?.type !== "pi-sdk" && (!this.opts.agentRevision || this.revision(a.agentId))).map(a=>({
        id:a.agentId,name:a.displayName,directories:this.opts.directories(a.agentId),
      })).filter(a=>a.directories.length);
  }
  metadata(): SlackStatus & {app?:string;team?:string;bot?:string;agentId?:string;cwd?:string;applying:boolean;revisionChanged:boolean;agents:Array<{id:string;name:string;directories:string[]}>;environmentManaged:boolean} {
    const value=this.opts.store.get().slack;
    const state=this.opts.service.status();
    const revision=value && this.revision(value.agentId);
    const revisionChanged=!!revision && value?.agentRevision!==revision;
    return {...state, configured:!!value, enabled:value?.enabled??false, applying:this.switching, revisionChanged,
      error:revisionChanged ? (state.bindingStored ? "原 Agent 已更新，请解除旧绑定后重新核对。" : "请核对新版 Agent 后重新启用连接。") : this.problem??state.error,
      app:value?.appId,team:value?.teamId,bot:value?.botId,agentId:value?.agentId,cwd:value?.cwd,
      agents:this.choices(),environmentManaged:!!value && [value.appTokenRef,value.botTokenRef].some(s=>s.startsWith("env:"))};
  }
  private tokens(cfg:StoredSlack) {
    try { return {appToken:resolveSecretRef(cfg.appTokenRef,this.opts.secrets),botToken:resolveSecretRef(cfg.botTokenRef,this.opts.secrets)}; }
    catch { throw Error("Slack 凭据不可用，请检查本机钥匙串或环境配置"); }
  }
  private async exclusive<T>(fn:()=>Promise<T>) {
    if(this.switching) throw new HTTPException(409,{message:"Slack 正在切换，请稍后重试"});
    this.switching=true;
    try { return await fn(); } finally { this.switching=false; }
  }
  private async verify(body: Record<string,unknown>) {
    const previous=this.opts.store.get().slack;
    const appId=String(body.appId??previous?.appId??"").trim();
    if(!/^A[A-Z0-9]+$/.test(appId)) throw Error("请核对 Slack 应用 ID");
    const get=(field:"appToken"|"botToken")=>{
      const input=body[field];
      if (typeof input==="string" && input.trim()) return input.trim();
      if(!previous) return "";
      try {return resolveSecretRef(previous[`${field}Ref`],this.opts.secrets);}
      catch {throw Error("请重新填写 Slack 凭据");}
    };
    const appToken=get("appToken"),botToken=get("botToken");
    if(!/^xapp-[A-Za-z0-9_-]+$/.test(appToken))throw Error("请填写 Slack 应用级令牌");
    const who=await verifySlackBot(botToken,this.opts.fetch);
    if(previous && (previous.appId!==appId || previous.teamId!==who.team || previous.botId!==who.bot))
      throw Error("Slack 安装身份变化，不能继承现有绑定。请另行迁移账号。");
    return {appId,appToken,botToken,teamId:who.team,botId:who.bot};
  }
  test:Action=async body=>{
    const v=await this.verify(body);
    return {valid:true,identity:v.teamId+" / "+v.botId,message:"机器人身份已验证，应用连接将在启用时核实"};
  };
  save:Action=(body,recheck)=>this.exclusive(async()=>{
    const before=structuredClone(this.opts.store.get().slack);
    if(before?.enabled || this.current) throw Error("请先暂停 Slack，再修改设置");
    if(before && [before.appTokenRef,before.botTokenRef].some(v=>v.startsWith("env:")))throw Error("当前凭据由启动环境管理");
    const agentId=String(body.agentId??""), cwd=String(body.cwd??"");
    if(!this.choices().some(a=>a.id===agentId&&a.directories.includes(cwd))) throw Error("请选择可用的 Agent 和已授权目录");
    const agentRevision=this.opts.agentRevision ? this.revision(agentId) : before?.agentRevision;
    const validate=()=>{
      recheck();
      if(!this.currentSource(before) || (this.opts.agentRevision && (!agentRevision || this.revision(agentId)!==agentRevision)) ||
        !this.choices().some(a=>a.id===agentId&&a.directories.includes(cwd))) {
        throw new HTTPException(409,{message:"Agent 或配置已变化，请刷新后重新核对"});
      }
      if((before?.agentId!==agentId || before.cwd!==cwd || before.agentRevision!==agentRevision) &&
        this.opts.service.status().bindingStored) throw Error("请先单独解除本人绑定，再更换 Agent 或目录");
    };
    validate();
    const {appId,teamId,botId,appToken,botToken}=await this.verify(body);
    validate();
    if (this.opts.store.get().botAccounts?.some(b=>b.provider==="slack" && b.appId===appId))
      throw Error("该 Slack 应用已登记为附加机器人，请先移除对应账号。");
    const save=(field:"appToken"|"botToken",value:string)=>{
      if(before && !String(body[field]??"").trim()) return before[`${field}Ref`];
      // Stage in the inactive slot. Until config commits, both active references are untouched.
      const service=["A","B"].map(slot=>keychainServiceFor(["slack",field,slot],this.opts.dataDir))
        .find(name=>!before || ![before.appTokenRef,before.botTokenRef].includes("keychain:"+name));
      if(!service) throw Error("无法安全轮换凭据，请核对钥匙串引用");
      try {
        storeKeychainSecret(service,value,this.opts.secrets);
        if(resolveSecretRef("keychain:"+service,this.opts.secrets)!==value) throw Error("保存校验失败");
      }
      catch {throw Error("本机钥匙串保存失败，未修改连接配置");}
      return "keychain:"+service;
    };
    const appTokenRef=save("appToken",appToken), botTokenRef=save("botToken",botToken);
    validate();
    this.opts.store.save({slack:{enabled:false,appId,teamId,botId,agentId,agentRevision,cwd,appTokenRef,botTokenRef}});
    this.problem=undefined;
  });
  private available(stored:StoredSlack) {
    return this.choices().some(a=>a.id===stored.agentId && a.directories.includes(stored.cwd));
  }
  private async stop() {
    this.current=undefined;
    this.source=undefined;
    await this.opts.service.disconnect();
  }
  private async open(stored: StoredSlack, recheck:()=>void, explicit=false) {
    const agentRevision=this.opts.agentRevision ? this.revision(stored.agentId) : stored.agentRevision;
    if(!this.available(stored) || (this.opts.agentRevision && !agentRevision)) throw Error("Slack 所选 Agent 或目录不可用");
    if(stored.agentRevision!==agentRevision && (!explicit || this.opts.service.status().bindingStored))
      throw Error("Agent 已更新，请解除旧绑定并重新核对");
    this.source=structuredClone(stored);
    try {
      this.current={enabled:true,appId:stored.appId,teamId:stored.teamId,botId:stored.botId,
        agentId:stored.agentId,agentRevision,cwd:stored.cwd,...this.tokens(stored),pendingActivation:true};
      await this.opts.service.connect();
      recheck();
      if(!this.config() || !this.available(stored)) throw new HTTPException(409,{message:"Agent 或连接已变化，请重新核对"});
      if(!stored.enabled || stored.agentRevision!==agentRevision) {
        const next={...stored,agentRevision,enabled:true};
        this.opts.store.save({slack:next});
        this.source=structuredClone(this.opts.store.get().slack);
      }
      this.current.pendingActivation=false;
      this.problem=undefined;
    } catch (error) {
      await this.stop();
      if (error instanceof HTTPException) throw error;
      throw Error("Slack 连接未建立，请核对令牌、应用和网络");
    }
  }
  async start() {
    if(this.switching) return;
    const saved=this.opts.store.get().slack;
    try {
      if(this.current && (!saved?.enabled || !this.config())) await this.exclusive(()=>this.stop());
      if(!saved?.enabled || !this.currentSource(saved)) return;
      if(!this.available(saved)) {
        this.problem="等待原 Agent 和目录就绪，期间不会处理 Slack 消息。";
        return;
      }
      if(this.opts.agentRevision && this.revision(saved.agentId)!==saved.agentRevision) return;
      const status=this.opts.service.status();
      if(status.connected || status.connecting) return;
      await this.exclusive(()=>this.open(saved,()=>{}));
    }
    catch {this.problem="Slack 启动失败，请检查配置后重新应用";}
  }
  apply:Action=(_,recheck)=>this.exclusive(async()=>{
    const saved=this.opts.store.get().slack;
    if(!saved)throw Error("请先保存 Slack 配置");
    if(this.current && (this.opts.busy()||this.opts.service.status().pending))throw Error("仍有待处理任务，请稍后应用");
    await this.open(saved,recheck,true);
  });
  commands=new Map<string,Action>([
    ["pair",async()=>this.exclusive(async()=>{
      if(!this.config()) throw Error("请先核实 Agent 并启用 Slack");
      return this.opts.service.startPairing();
    })],
    ["confirm",async body=>this.exclusive(async()=>{
      if(!body.candidateId||typeof body.candidateId!=="string")throw Error("配对请求无效");
      if(!this.config()) throw Error("Agent 或运行环境已变化，请重新核对");
      await this.opts.service.confirmPairing(body.candidateId);
    })],
    ["revoke",async()=>{await this.opts.service.revoke();}],
    ["pause",(_,check)=>this.exclusive(async()=>{
      const saved=this.opts.store.get().slack;
      if(!saved)return;
      check();
      this.opts.store.save({slack:{...saved,enabled:false}});
      await this.stop();
      this.problem=undefined;
    })],
  ]);
}
