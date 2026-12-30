import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import {
  BotAccountsSchema, botChannel, isBotChannel, ConfigStore, defaultConfig, type AgentEvent, type RunRequest,
  type SecretOptions, type BotProvider,
} from "@codebridge/core";
import { SessionCatalogStore, type AgentProfile } from "@codebridge/session-catalog";
import { SessionCoordinator, SessionLeaseService } from "@codebridge/session-coordinator";
import { RunExecutor } from "@codebridge/run-executor";
import { SqliteEventStore } from "@codebridge/work-items";
import { createChannelSessionIngress } from "./channel-ingress.js";
import { BotAccounts } from "./bot-accounts.js";
import { LocalTaskManager } from "./managed-local-tasks.js";
import { ManagedRunbooks } from "./managed-runbooks.js";
import { createManagementApp } from "./management-api.js";
import { createSessionApp } from "./session-api.js";
import type { OpenTransport, TransportEvents } from "./paired-session.js";

const release:Array<()=>Promise<void>>=[];
beforeEach(()=>{
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:01Z"));
  for(const key of ["FEISHU_APP_ID","FEISHU_APP_SECRET","RUNNER_TOKEN","TELEGRAM_BOT_TOKEN"]) vi.stubEnv(key,"");
});
afterEach(async()=>{
  for (const dispose of release.splice(0)) await dispose();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
const tick=(ms=2)=>vi.advanceTimersByTimeAsync(ms);
const token="test-connection";
const auth={authorization:"Bearer "+token};
function fixture(weixinHttp?:typeof fetch) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),"private-bot-test-")));
  const keys=new Map<string,string>();
  const env={UNIT_RUNNER:token};
  const secrets:SecretOptions={env,platform:"darwin",run:(_file,args,input)=>{
    if(args[0]==="-i"){
      const match=input?.match(/-s ([A-Za-z0-9._-]+) -a codebridge -w "([^"]+)"/);
      if (!match) throw Error("unexpected credential write");
      keys.set(match[1]!,match[2]!);return "";
    }
    if(args[0]==="find-generic-password")return keys.get(args[args.indexOf("-s")+1]!)??"";
    throw Error("unexpected credentials request");
  }};
  const config=defaultConfig();
  config.runner.token="env:UNIT_RUNNER";
  config.feishu.appId="cli_primary";
  writeFileSync(join(root,"config.yaml"),stringify(config));
  const store=new ConfigStore({dataDir:root,secrets});
  const catalog=new SessionCatalogStore(":memory:"),workItems=new SqliteEventStore(":memory:");
  const coordinator=new SessionCoordinator(workItems,{maxQueuedTurns:10});
  const runs:RunRequest[]=[];
  const delivered:Array<{app:string;dm:string;text:string}>=[];
  const drivers=new Map<string,TransportEvents>();
  const controls={revision:"1".repeat(64),maintenance:false,uncertain:false,busy:false,failing:"",next:undefined as undefined|(()=>void),delay:undefined as Promise<void>|undefined};
  const transport:OpenTransport=async(config,events)=>{
    const app=config.appId!;
    if (app===controls.failing)throw Error("platform returned "+config.botToken);
    drivers.set(app,events);
    controls.next?.();
    await controls.delay;
    return {
      identity:{bot:app},verified:true,format:"text",
      close(){drivers.delete(app);},
      async peer(id,dm){return id==="native-user"&&dm==="direct"?"Alice":undefined;},
      async post(dm,_thread,text){
        delivered.push({app,dm,text});
        if(controls.uncertain) throw Error("send did not return");
        return {state:"sent",ts:"reply-"+delivered.length};
      },
    };
  };
  const agents:AgentProfile[]=["codex","claude"].map(agentId=>({
    agentId,displayName:agentId,adapter:"acp",status:"healthy",capabilities:["session"],models:[],sessionFeatures:[],
  }));
  let bots!:BotAccounts;
  const runner={async *run(request:RunRequest):AsyncGenerator<AgentEvent>{
    runs.push(request);
    yield {type:"text_delta",phase:"commentary",text:"private-thought"};
    yield {type:"text_delta",phase:"final_answer",text:"answer "+request.prompt};
    yield {type:"done",exitCode:0};
  }};
  const executor=new RunExecutor(workItems,runner,{
    sessionCoordinator:coordinator,sessionLeaseService:new SessionLeaseService(workItems),
    executorOwner:"paired-test",resolveRequest:async(item,run)=>{
      const delivery=workItems.getTurnDelivery(run.turnId!)!;
      const actor=workItems.getTurn(run.turnId!)!.message.actorRef!;
      const cwd=item.workspaceScope[0]!;
      if (!isBotChannel(actor.channel)||actor.channel!==delivery.channel||
        !await bots.get(actor.channel)?.authorizeRun({actorId:actor.id,conversationId:delivery.conversationId,
          replyToMessageId:delivery.replyToMessageId,agentId:item.agentId!,cwd})) throw Error("not authorized");
      return {runId:run.id,sessionKey:{chatId:item.conversationId,backendId:item.agentId!,cwd},
        prompt:workItems.getTurn(run.turnId!)!.message.text,personalBot:{channel:actor.channel,actorId:actor.id,
          agentRevision:bots.revision(actor.channel)!}};
    },
  });
  const sessions=createSessionApp({catalog,workItems,coordinator,executor,agents,bot:channel=>bots.get(channel)},token);
  const ingress=createChannelSessionIngress(sessions,token);
  const create=()=>new BotAccounts({
    dataDir:root,store,ingress,secrets,weixinHttp,agents:()=>agents,agentRevision:()=>controls.revision,directories:()=>[root],
    activePrimary:()=>config,busy:()=>controls.busy,isMaintenance:()=>controls.maintenance,
    transports:{weixin:transport,wecom:transport,feishu:transport,dingtalk:transport,slack:transport,discord:transport,telegram:transport},
  });
  bots=create();
  const api=()=>createManagementApp({dataDir:root,store,token,bots,
    local:new LocalTaskManager({home:root,dataDir:root,platform:"darwin",run:()=>""}),runbooks:new ManagedRunbooks(root)});
  let app=api();
  const request=(url="",method="GET",payload?:unknown,headers:Record<string,string>={})=>
    app.request("http://localhost/v1/management/bots"+url,{method,headers:{...auth,...headers},
      body:payload===undefined?undefined:JSON.stringify(payload)});
  const snapshot=async()=>await (await request()).json() as ReturnType<BotAccounts["snapshot"]>&{revision:string};
  const change=async(path:string,payload:unknown={},method="POST")=>{
    const {revision}=await snapshot();
    return request("/"+path,method,payload,{"if-match":revision});
  };
  const save=(id:string,fields:Record<string,unknown>={})=>change(id,{provider:"wecom",appId:"app-"+id,cwd:root,
    credential:"fixture-secret-"+id,agentId:"codex",name:id,...fields},"PUT");
  const send=(id:string,text:string,ts="in-1",user="native-user")=>
    drivers.get("app-"+id)!.receive({user,dm:"direct",event:"event-"+ts,text,ts,createdAt:Date.now()});
  const pair=async(id:string)=>{
    const {pairing}=await (await change(id+"/pair")).json() as {pairing:{code:string}};
    send(id,pairing.code,"pair");
    await tick();
    const state=await snapshot();
    const candidate=state.accounts.find(a=>a.id===id)?.candidate;
    expect(JSON.stringify(state)).not.toContain(pairing.code);
    expect(candidate?.user).toBe("native-user");
    expect((await change(id+"/confirm",{candidateId:candidate!.id})).status).toBe(200);
    return candidate!.id;
  };
  release.push(async()=>{await bots.close();workItems.close();catalog.close();rmSync(root,{recursive:true,force:true});});
  return {get bots(){return bots;},root,store,config,keys,controls,drivers,delivered,workItems,runs,
    change,save,snapshot,send,pair,request,sessions,
    connections:async()=>await (await app.request("http://localhost/v1/management/connections",{headers:auth})).json() as {bots?:{ready:number;total:number}},
    async restart(){await bots.close();store.reload();bots=create();app=api();await bots.start();}};
}

it("preserves old configuration and saves only scoped references behind the local management gates",async()=>{
  const f=fixture();
  expect(f.store.get().botAccounts).toBeUndefined();
  await f.bots.start();
  expect(f.drivers.size).toBe(0);
  expect((await f.snapshot()).accounts).toEqual([]);
  expect((await f.request("","GET",undefined,{origin:"https://untrusted.invalid"})).status).toBe(403);
  expect((await f.request("","GET",undefined,{"x-codebridge-run-id":"x"})).status).toBe(403);
  expect((await f.request("","GET",undefined,{authorization:"Bearer wrong"})).status).toBe(401);
  expect((await f.request("/demo","PUT",{},{"if-match":"stale"})).status).toBe(409);
  expect((await f.save("bad_id")).status).toBe(400);
  expect((await f.save("duplicate",{provider:"feishu",appId:"cli_primary"})).status).toBe(400);
  expect((await f.save("outside",{cwd:"/"})).status).toBe(400);
  expect((await f.save("custom",{endpoint:"https://wrong.invalid"})).status).toBe(400);
  expect((await f.save("demo")).status).toBe(200);
  expect((await f.save("second",{appId:"app-demo"})).status).toBe(400);
  expect((await f.save("demo",{appId:"app-other"})).status).toBe(400);
  expect(f.keys.size).toBe(1);
  expect(f.drivers.size).toBe(0);
  expect(existsSync(join(f.root,"bot-wecom-demo.sqlite"))).toBe(false);
  const account=f.store.get().botAccounts![0]!;
  expect(account.credentialRef).toMatch(/^keychain:codebridge\./);
  expect(readFileSync(f.store.path,"utf8")).not.toContain("fixture-secret");
  expect(JSON.stringify(await f.snapshot())).not.toMatch(/fixture-secret|keychain:|credentialRef/);
  expect(BotAccountsSchema.safeParse([account,account]).success).toBe(false);
  for (const credentialRef of ["fixture-secret","env:RUNNER_TOKEN","env:CODEBRIDGE_BOT_OTHER_SECRET"])
    expect(BotAccountsSchema.safeParse([{...account,credentialRef}]).success).toBe(false);
  f.store.save({botAccounts:[{...account,enabled:true,credentialRef:"keychain:codebridge.runner.token"}]});
  await f.bots.start();
  expect(f.drivers.size).toBe(0);
});

it("scopes equal message, person and DM identifiers to independent accounts and commits each reply once",async()=>{
  const f=fixture();
  for (const id of ["work","private"]) {
    expect((await f.save(id)).status).toBe(200);
    expect((await f.change(id+"/enable")).status).toBe(200);
    f.send(id,"before-pair");
    await tick();
    expect(f.runs).toHaveLength(0);
  }
  const code=await f.pair("work");
  expect((await f.change("private/confirm",{candidateId:code})).status).toBe(400);
  await f.pair("private");
  for (const id of ["work","private"]) {
    f.send(id,"/deploy","cmd");
    f.send(id,"other","unpaired","stranger");
    f.send(id,id);
    f.send(id,id);
  }
  await tick(2600);
  expect(f.runs.map(r=>r.prompt).sort()).toEqual(["private","work"]);
  expect(f.delivered).toHaveLength(2);
  const sessions=new Set<string>();
  for (const id of ["work","private"]) {
    const channel=botChannel("wecom",id);
    const rows=f.workItems.listDeliveries(channel,undefined,"in-1");
    expect(rows).toHaveLength(1);
    const [row]=rows;
    expect(row.status).toBe("completed");
    expect(f.workItems.getTurn(row.turnId)?.message.actorRef).toEqual({channel,id:"native-user"});
    sessions.add(row.sessionId);
    expect(f.delivered).toContainEqual({dm:"direct",app:"app-"+id,text:"answer "+id});
    expect(statSync(join(f.root,channel+".sqlite")).mode&0o077).toBe(0);
    const forged=await f.sessions.request("/v1/channels/"+channel+"/conversations/"+row.conversationId+"/messages",{
      method:"POST",headers:auth,body:JSON.stringify({message:"pretend",actor_ref:{channel,id:"native-user"}})});
    expect(forged.status).toBe(403);
    expect((await f.sessions.request("/v1/deliveries?channel="+channel,{headers:auth})).status).toBe(403);
  }
  expect(sessions.size).toBe(2);
  expect((await f.connections()).bots).toMatchObject({total:2,ready:2});
  expect(f.workItems.workbenchActivity("2025-01-01","2027-01-01")).toMatchObject({bots:2,other:0});
  await f.restart();
  f.send("work","repeat");
  f.send("private","repeat");
  await tick(2500);
  expect(f.delivered).toHaveLength(2);
  expect((await f.change("work/revoke")).status).toBe(200);
  f.send("work","no","in-2");
  f.send("private","yes","in-2");
  await tick(2500);
  expect(f.delivered.slice(2)).toEqual([{dm:"direct",app:"app-private",text:"answer yes"}]);
});

it("does not enable a rotated identity or leak a failure, and an unavailable account never blocks another",async()=>{
  const f=fixture();
  await f.save("office");
  await f.save("lab");
  f.controls.failing="app-office";
  const failure=await f.change("office/enable");
  expect(failure.status).toBe(400);
  expect(await failure.text()).not.toContain("fixture-secret");
  expect((await f.snapshot()).accounts.every(a=>!a.enabled)).toBe(true);
  expect((await f.change("lab/enable")).ok).toBe(true);
  await f.pair("lab");
  expect((await f.save("lab",{agentId:"claude"})).ok).toBe(false);
  await f.restart();
  expect(f.drivers.has("app-lab")).toBe(true);
  f.controls.revision="2".repeat(64);
  expect(f.bots.get("bot-wecom-lab")).toBeUndefined();
  await f.bots.start();
  expect(f.drivers.has("app-lab")).toBe(false);
  expect((await f.change("lab/enable")).ok).toBe(false);
  expect((await f.change("lab/pause")).ok).toBe(true);
  expect((await f.save("lab",{agentId:"claude"})).ok).toBe(false);
  expect((await f.change("lab/remove")).ok).toBe(false);
  expect((await f.change("lab/revoke")).ok).toBe(true);
  expect((await f.save("lab",{agentId:"claude"})).ok).toBe(true);
  expect((await f.change("lab/remove")).ok).toBe(true);
  expect((await f.snapshot()).accounts.map(a=>a.id)).toEqual(["office"]);
});

it("quarantines ambiguous sends across restarts and ignores a stale activation",async()=>{
  const f=fixture();
  await f.save("demo");
  f.controls.next=()=>f.store.save({defaultAgent:"claude"});
  expect((await f.change("demo/enable")).status).toBe(409);
  expect(f.drivers.size).toBe(0);
  f.controls.next=undefined;
  expect((await f.change("demo/enable")).ok).toBe(true);
  await f.pair("demo");
  f.controls.uncertain=true;
  f.send("demo","once");
  await tick(3500);
  expect((await f.snapshot()).accounts[0].unknown).toBe(1);
  await f.restart();
  f.send("demo","once");
  await tick(2500);
  expect(f.delivered).toHaveLength(1);
  await f.change("demo/revoke");
  await f.change("demo/pause");
  await f.restart();
  expect((await f.snapshot()).accounts[0].unknown).toBe(1);
  expect((await f.change("demo/remove")).ok).toBe(false);
});

it("keeps bot work ineligible while reconnecting, and buffers only durable intake during maintenance",async()=>{
  const f=fixture();
  await f.save("desk");
  await f.change("desk/enable");
  await f.pair("desk");
  f.controls.maintenance=true;
  let unblock!:()=>void;
  f.controls.delay=new Promise(resolve=>{unblock=resolve;});
  const restart=f.restart();
  await tick();
  expect(f.bots.get("bot-wecom-desk")).toBeUndefined();
  expect(()=>f.drivers.get("app-desk")!.cursor!.read()).toThrow("stale_channel");
  unblock();
  await restart;
  expect(f.bots.get("bot-wecom-desk")).toBeDefined();
  f.send("desk","after");
  await tick(1100);
  expect(f.runs).toHaveLength(0);
  expect((await f.snapshot()).accounts[0].pending).toBe(1);
  f.controls.maintenance=false;
  await tick(3500);
  expect(f.delivered).toEqual([{app:"app-desk",dm:"direct",text:"answer after"}]);
});

it("registers Weixin from a confirmed scan without exposing or accepting a browser-supplied long-lived token",async()=>{
  const request=vi.fn(async(url:string,init?:RequestInit)=>{
    expect(init?.redirect).toBe("error");
    if (url.endsWith("get_bot_qrcode?bot_type=3")) return Response.json({qrcode:"private-code",qrcode_img_content:"link-for-qr"});
    if (url.includes("get_qrcode_status")) return Response.json({status:"confirmed",ilink_bot_id:"abc@im.bot",
      ilink_user_id:"alice@im.wechat",bot_token:"credential-for-fixture"});
    throw Error("unknown login request");
  });
  const f=fixture(request as typeof fetch);
  const payload={appId:"abc@im.bot",name:"Weixin",provider:"weixin",agentId:"codex",cwd:f.root};
  expect((await f.change("wx",payload,"PUT")).ok).toBe(false);
  expect((await f.change("wx",{...payload,credential:"should-be-refused"},"PUT")).ok).toBe(false);
  expect((await f.request("/wx/weixin-qr","POST",{},{"if-match":(await f.snapshot()).revision,
    "x-codebridge-run-id":"not-an-owner"})).status).toBe(403);
  expect(request).not.toHaveBeenCalled();
  const pending=await f.change("wx/weixin-qr");
  expect(pending.headers.get("cache-control")).toBe("no-store");
  const {loginId,qr}=await pending.json() as {loginId:string;qr:string};
  expect(qr).toBe("link-for-qr");
  expect((await f.change("other/weixin-status",{loginId})).ok).toBe(false);
  const confirmed=await f.change("wx/weixin-status",{loginId});
  expect(await confirmed.json()).toEqual({status:"verified",appId:"abc@im.bot"});
  expect(f.keys.size).toBe(0);
  expect((await f.change("wx",{...payload,loginId,appId:"another@im.bot"},"PUT")).ok).toBe(false);
  const saved=await f.change("wx",{...payload,loginId},"PUT");
  expect(saved.status).toBe(200);
  expect(await saved.text()).not.toMatch(/credential-for-fixture|alice@im.wechat|private-code|keychain:/);
  expect(f.store.get().botAccounts?.[0]).toMatchObject({weixinUserId:"alice@im.wechat",enabled:false});
  expect([...f.keys.values()]).toContain("credential-for-fixture");
  expect((await f.change("wx/weixin-status",{loginId})).ok).toBe(false);
  expect(f.drivers.size).toBe(0);
  expect(f.bots.deliverySources()).toMatchObject([{provider:"weixin",status:"paused"}]);
  expect((await f.change("wx/enable")).ok).toBe(true);
  expect(f.bots.deliverySources()).toMatchObject([{provider:"weixin",status:"active"}]);
  expect(JSON.stringify(f.bots.deliverySources())).not.toMatch(/credential-for-fixture|alice@im.wechat|private-code/);
});

it("validates the six manual account kinds and their credential boundaries",async()=>{
  const f=fixture();
  const samples:Record<Exclude<BotProvider,"weixin">,Record<string,string>>={
    feishu:{appId:"cli_second"},telegram:{appId:"123456",credential:"123456:sample"},
    slack:{appId:"A123",teamId:"T123",credential:"xoxb-"+"sample",appToken:"xapp-"+"sample"},
    wecom:{appId:"office"},dingtalk:{appId:"ding-example"},discord:{appId:"10000000000000001"},
  };
  for(const [provider,extra] of Object.entries(samples)) {
    const response=await f.save(provider,{provider,...extra});
    expect(response.status).toBe(200);
  }
  expect((await f.snapshot()).accounts).toHaveLength(6);
  expect(f.drivers.size).toBe(0);
  expect(f.keys.size).toBe(7);
  const [b]=f.store.get().botAccounts!;
  expect(BotAccountsSchema.safeParse([{...b!,provider:"telegram",appId:"bad"}]).success).toBe(false);
  expect(isBotChannel("bot-wecom-../../tmp")).toBe(false);
  expect(isBotChannel("bot-unknown-demo")).toBe(false);
  expect(f.bots.deliverySources().every(r=>r.status==="paused")).toBe(true);
  for (const provider of Object.keys(samples)) expect((await f.change(provider+"/enable")).ok).toBe(true);
  const projected=f.bots.deliverySources();
  expect(projected.map(r=>r.provider).sort()).toEqual(Object.keys(samples).sort());
  expect(projected.every(r=>r.status==="active" && !r.pairRef)).toBe(true);
  expect(f.runs).toHaveLength(0);
});

it("projects only the active pairing, isolates equal names and invalidates a revoked or replaced scope",async()=>{
  const f=fixture();
  for(const id of ["one","two"]) {
    expect((await f.save(id,{name:"Same"})).ok).toBe(true);
    expect((await f.change(id+"/enable")).ok).toBe(true);
    await f.pair(id);
  }
  const rows=f.bots.deliverySources();
  expect(rows).toHaveLength(2);
  expect(rows.every(r=>r.status==="active" && !!r.pairRef)).toBe(true);
  expect(rows[0].pairRef).not.toBe(rows[1].pairRef);
  expect(JSON.stringify(rows)).not.toMatch(/fixture-secret|native-user|Alice|direct|keychain:|credentialRef/);
  const prior=rows.find(r=>r.slot==="bot-wecom-one")!;
  expect((await f.change("one/revoke")).ok).toBe(true);
  expect(f.bots.deliverySources().find(r=>r.slot===prior.slot)?.pairRef).toBeUndefined();
  await f.pair("one");
  expect(f.bots.deliverySources().find(r=>r.slot===prior.slot)?.generation).not.toBe(prior.generation);
  f.controls.maintenance=true;
  expect(f.bots.deliverySources().some(r=>r.pairRef)).toBe(false);
  expect(f.runs).toHaveLength(0);
  expect(f.delivered).toHaveLength(0);
});
