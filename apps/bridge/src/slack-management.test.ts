import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";
import { ConfigStore, defaultConfig, type SecretOptions } from "@codebridge/core";
import { ChannelConnections } from "./channel-connections.js";
import { ConnectionDirectory, SlackControl } from "./connection-directory.js";
import type { SlackStatus } from "./slack.js";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(environmentManaged=false, versioned=false) {
  for (const key of ["FEISHU_APP_ID","FEISHU_APP_SECRET","TELEGRAM_BOT_TOKEN","RUNNER_TOKEN"]) vi.stubEnv(key,"");
  const root=mkdtempSync(join(tmpdir(),"cb-slack-management-"));
  roots.push(root);
  const appToken="xapp-"+"sample", botToken="xoxb-"+"sample";
  const body={appId:"A123",agentId:"codex",cwd:root,appToken,botToken};
  const config=defaultConfig();
  config.runner.token="env:UNIT_RUNNER";
  if (environmentManaged) config.slack={
    appId:body.appId,teamId:"T123",botId:"B123",agentId:body.agentId,cwd:root,
    enabled:true,appTokenRef:"env:SLACK_APP_TOKEN",botTokenRef:"env:SLACK_BOT_TOKEN",
  };
  const keys=new Map<string,string>();
  const run=vi.fn((_file:string,args:string[],input?:string)=>{
    if (args[0]==="-i") {
      const match=input?.match(/-s ([A-Za-z0-9._-]+) -a codebridge -w "([^"]+)"/);
      if (!match) throw Error("Unrecognized sample keychain command");
      keys.set(match[1],match[2]);
      return "";
    }
    if (args[0]==="find-generic-password") return keys.get(args[args.indexOf("-s")+1])??"";
    throw Error("Unexpected keychain command");
  });
  const secrets:SecretOptions={platform:"darwin",run,env:{UNIT_RUNNER:"test-runner",SLACK_APP_TOKEN:appToken,SLACK_BOT_TOKEN:botToken}};
  writeFileSync(join(root,"config.yaml"),stringify(config));
  const store=new ConfigStore({dataDir:root,secrets});
  const state:SlackStatus={configured:false,enabled:false,connected:false,bindingStored:false,installationVerified:false,
    pending:0,unknown:0,rejected:0};
  const service={
    status:()=>({...state}),
    connect:vi.fn(async()=>{state.connected=true;}),
    disconnect:vi.fn(async()=>{state.connected=false;}),
    startPairing:vi.fn(()=>({code:"CB-PAIR-fixture",expiresAt:1234})),
    confirmPairing:vi.fn(async (_id:string)=>{state.bindingStored=true;}),
    revoke:vi.fn(async()=>{state.bindingStored=false;}),
  };
  const busy=vi.fn(()=>false);
  const flags={team:"T123",bot:"B123",revision:"v1",changeDuringVerify:false,ready:true,agentRevision:"profile-v1"};
  const mockFetch=vi.fn(async (url:string|URL|Request,init?:RequestInit)=>{
    if (String(url)!=="https://slack.com/api/auth.test" || init?.redirect!=="error") throw Error("Unexpected external request");
    if (flags.changeDuringVerify) flags.revision="v2";
    return new Response(JSON.stringify({ok:true,team_id:flags.team,bot_id:flags.bot,user_id:"U123"}));
  });
  const control=new SlackControl({store,dataDir:root,secrets,service,busy,fetch:mockFetch,
    agentRevision:versioned ? ()=>flags.ready ? flags.agentRevision : undefined : undefined,
    agents:()=>[{agentId:"codex",adapter:"acp",displayName:"Codex",status:"healthy",capabilities:[],models:[],sessionFeatures:[]},
      {agentId:"pi",adapter:"sdk",displayName:"Pi",status:"healthy",capabilities:[],models:[],sessionFeatures:[]}],
    directories:()=>[root,join(root,"other")],
  });
  const app=new Hono();
  const channels=new ConnectionDirectory(new ChannelConnections({store,fetch:mockFetch}));
  channels.register("slack",control);
  channels.mount(app,()=>flags.revision,()=>control.metadata());
  app.onError((error,c)=>error instanceof HTTPException?error.getResponse():c.text(error.message,400));
  const request=(path:string,input:unknown={},rev=flags.revision,runId="")=>
    app.request("/v1/management/connections/slack"+path,{
      method:path?"POST":"PUT",body:JSON.stringify(input),
      headers:{"content-type":"application/json","if-match":rev,...(runId?{"x-codebridge-run-id":runId}:{})},
    });
  return {app,channels,service,state,store,control,request,run,keys,root,busy,mockFetch,flags,body};
}

describe("Slack local connection management",()=>{
  it("keeps unconfigured startup and read-only status free of credential access and network",async()=>{
    const f=setup();
    await f.control.start();
    const current=await f.app.request("/v1/management/connections/slack");
    expect(await current.json()).toMatchObject({configured:false,enabled:false,connected:false,revision:"v1"});
    expect(f.service.connect).not.toHaveBeenCalled();
    expect(f.mockFetch).not.toHaveBeenCalled();
    expect(f.run).not.toHaveBeenCalled();
    expect((await f.request("/apply")).status).toBe(400);
    expect((await f.app.request("/v1/management/connections/missing")).status).toBe(404);
    expect(()=>f.channels.register("slack",f.control)).toThrow();
    expect((await f.request("",f.body,"v1","untrusted-run")).status).toBe(403);
    expect(f.mockFetch).not.toHaveBeenCalled();
  });

  it("separates test, disabled save, apply, explicit confirmation, revocation and pause",async()=>{
    const f=setup();
    const before=readFileSync(f.store.path,"utf8");
    expect(await (await f.request("/test",f.body)).json()).toMatchObject({valid:true,identity:"T123 / B123"});
    expect(readFileSync(f.store.path,"utf8")).toBe(before);
    expect(f.keys.size).toBe(0);
    expect((await f.request("",f.body)).status).toBe(200);
    expect(f.keys.size).toBe(2);
    expect(f.store.get().slack).toMatchObject({enabled:false,teamId:"T123",botId:"B123",
      botTokenRef:expect.stringMatching(/^keychain:/),appTokenRef:expect.stringMatching(/^keychain:/)});
    expect(f.control.config()).toBeUndefined();
    expect(f.service.connect).not.toHaveBeenCalled();
    const applied=await f.request("/apply");
    expect(applied.status).toBe(200);
    expect(f.control.config()).toMatchObject({...f.body,enabled:true});
    expect(f.store.get().slack?.enabled).toBe(true);
    const response=await applied.text();
    for (const secret of [f.body.appToken,f.body.botToken]) {
      expect(response).not.toContain(secret);
      expect(readFileSync(f.store.path,"utf8")).not.toContain(secret);
    }
    const pairing=await f.request("/pair");
    expect(pairing.headers.get("cache-control")).toBe("no-store");
    expect(await pairing.json()).toEqual({code:"CB-PAIR-fixture",expiresAt:1234});
    expect((await f.request("/confirm",{})).status).toBe(400);
    expect(f.service.confirmPairing).not.toHaveBeenCalled();
    expect((await f.request("/confirm",{candidateId:"candidate"})).status).toBe(200);
    expect(f.service.confirmPairing).toHaveBeenCalledWith("candidate");
    expect((await f.request("/revoke")).status).toBe(200);
    expect(f.service.revoke).toHaveBeenCalledOnce();
    expect((await f.request("",f.body)).status).toBe(400);
    expect((await f.request("/pause")).status).toBe(200);
    expect(f.service.disconnect).toHaveBeenCalledOnce();
    expect(f.control.config()).toBeUndefined();
    expect(f.store.get().slack?.enabled).toBe(false);
  });

  it("resolves environment-only references on explicit startup and never overwrites them",async()=>{
    const f=setup(true);
    await f.control.start();
    expect(f.control.metadata()).toMatchObject({environmentManaged:true,connected:true});
    expect(f.control.config()).toMatchObject(f.body);
    await f.request("/pause");
    expect((await f.request("",f.body)).status).toBe(400);
    expect(f.run).not.toHaveBeenCalled();
    expect(f.store.get().slack?.appTokenRef).toBe("env:SLACK_APP_TOKEN");
    expect(f.mockFetch).not.toHaveBeenCalled();
  });

  it("rejects stale revisions before and after verification and refuses unknown projects or SDK profiles",async()=>{
    const f=setup();
    expect((await f.request("",f.body,"old")).status).toBe(409);
    expect((await f.request("",{...f.body,cwd:"/unknown"})).status).toBe(400);
    expect((await f.request("",{...f.body,agentId:"pi"})).status).toBe(400);
    expect(f.mockFetch).not.toHaveBeenCalled();
    f.flags.changeDuringVerify=true;
    expect((await f.request("",f.body)).status).toBe(409);
    expect(f.run).not.toHaveBeenCalled();
    expect(f.store.get().slack).toBeUndefined();
    expect((await f.request("/pair",{},"v1")).status).toBe(409);
    expect(f.service.startPairing).not.toHaveBeenCalled();
  });

  it("blocks replacement during work, but can resume a paused installation with pending records",async()=>{
    const f=setup();
    await f.request("",f.body);
    await f.request("/apply");
    f.busy.mockReturnValue(true);
    expect((await f.request("/apply")).status).toBe(400);
    f.busy.mockReturnValue(false);
    f.state.pending=1;
    expect((await f.request("/apply")).status).toBe(400);
    expect(f.service.connect).toHaveBeenCalledOnce();
    await f.request("/pause");
    expect((await f.request("/apply")).status).toBe(200);
    expect(f.service.connect).toHaveBeenCalledTimes(2);
    await f.request("/pause");
    f.flags.team="T456";
    expect((await f.request("",f.body)).status).toBe(400);
    expect(f.store.get().slack?.teamId).toBe("T123");
    expect(f.service.revoke).not.toHaveBeenCalled();
    f.flags.team="T123";
    expect((await f.request("",{...f.body,cwd:join(f.root,"other"),appToken:"",botToken:""})).status).toBe(200);
    expect(f.service.revoke).not.toHaveBeenCalled();
    expect(f.keys.size).toBe(2);
  });

  it("disconnects the candidate and preserves the revision conflict if settings change during apply",async()=>{
    const f=setup();
    expect((await f.request("",f.body)).status).toBe(200);
    f.service.connect.mockImplementationOnce(async()=>{
      f.state.connected=true;
      f.flags.revision="v2";
    });
    expect((await f.request("/apply")).status).toBe(409);
    expect(f.service.disconnect).toHaveBeenCalledOnce();
    expect(f.state.connected).toBe(false);
    expect(f.control.config()).toBeUndefined();
    expect(f.store.get().slack?.enabled).toBe(false);
  });

  it("keeps credentials out of errors and never silently enables a failed connection",async()=>{
    const f=setup();
    f.run.mockImplementationOnce(()=>{throw Error(f.body.botToken);});
    const denied=await f.request("",f.body);
    expect(denied.status).toBe(400);
    expect(await denied.text()).not.toContain(f.body.botToken);
    expect(f.store.get().slack).toBeUndefined();
    await f.request("",f.body);
    f.service.connect.mockRejectedValueOnce(Error(f.body.appToken));
    const failed=await f.request("/apply");
    expect(failed.status).toBe(400);
    expect(await failed.text()).not.toContain(f.body.appToken);
    expect(f.control.config()).toBeUndefined();
    expect(f.store.get().slack?.enabled).toBe(false);
    expect(f.service.disconnect).toHaveBeenCalledOnce();
  });

  it("waits for a verified Agent, starts once after the delay and stays stopped after pause",async()=>{
    const f=setup(true,true);
    f.store.save({slack:{...f.store.get().slack!,agentRevision:f.flags.agentRevision}});
    f.flags.ready=false;
    await f.control.start();
    expect(f.service.connect).not.toHaveBeenCalled();
    f.flags.ready=true;
    await Promise.all([f.control.start(),f.control.start()]);
    await f.control.start();
    expect(f.service.connect).toHaveBeenCalledOnce();
    expect(f.control.config()?.agentRevision).toBe("profile-v1");
    await f.request("/pause");
    await f.control.start();
    expect(f.service.connect).toHaveBeenCalledOnce();
    expect(f.control.config()).toBeUndefined();
  });

  it("never authorizes a changed launch definition on the original binding",async()=>{
    const f=setup(false,true);
    await f.request("",f.body);
    expect(f.store.get().slack?.agentRevision).toBe("profile-v1");
    await f.request("/apply");
    f.state.bindingStored=true;
    f.flags.agentRevision="profile-v2";
    expect(f.control.config()).toBeUndefined();
    expect(f.control.metadata().revisionChanged).toBe(true);
    await f.control.start();
    expect(f.service.disconnect).toHaveBeenCalledOnce();
    expect((await f.request("/apply")).status).toBe(400);
    expect((await f.request("/pair")).status).toBe(400);
    expect(f.service.connect).toHaveBeenCalledOnce();
    await f.request("/pause");
    const oldKeys=new Map(f.keys);
    expect((await f.request("",f.body)).status).toBe(400);
    expect(f.keys).toEqual(oldKeys);
    expect(f.service.revoke).not.toHaveBeenCalled();
    await f.request("/revoke");
    expect((await f.request("/apply")).status).toBe(200);
    expect(f.store.get().slack?.agentRevision).toBe("profile-v2");
    expect(f.state.bindingStored).toBe(false);
  });

  it("rejects an unversioned persisted pairing even if the new instance has the same name",async()=>{
    const f=setup(true,true);
    f.state.bindingStored=true;
    await f.control.start();
    expect(f.service.connect).not.toHaveBeenCalled();
    expect((await f.request("/apply")).status).toBe(400);
    await f.request("/revoke");
    expect((await f.request("/apply")).status).toBe(200);
    expect(f.store.get().slack?.agentRevision).toBe("profile-v1");
    expect(f.keys.size).toBe(0);
  });

  it("aborts activation when the Agent changes during the socket handshake",async()=>{
    const f=setup(false,true);
    await f.request("",f.body);
    f.service.connect.mockImplementationOnce(async()=>{
      f.state.connected=true;
      f.flags.agentRevision="profile-v2";
    });
    expect((await f.request("/apply")).status).toBe(409);
    expect(f.service.disconnect).toHaveBeenCalledOnce();
    expect(f.control.config()).toBeUndefined();
    expect(f.store.get().slack).toMatchObject({enabled:false,agentRevision:"profile-v1"});
    expect(f.service.revoke).not.toHaveBeenCalled();
  });

  it("requires a separate revoke before changing project, including after verification errors",async()=>{
    const f=setup(false,true);
    await f.request("",f.body);
    f.state.bindingStored=true;
    const changed={...f.body,cwd:join(f.root,"other")};
    expect((await f.request("",changed)).status).toBe(400);
    expect(f.service.revoke).not.toHaveBeenCalled();
    expect(f.state.bindingStored).toBe(true);
    expect(f.store.get().slack?.cwd).toBe(f.root);
    await f.request("/revoke");
    expect((await f.request("",changed)).status).toBe(200);
    expect(f.service.revoke).toHaveBeenCalledOnce();
    expect(f.store.get().slack?.cwd).toBe(changed.cwd);
  });

  it("rotates through two fixed slots per token without touching live references on save failure",async()=>{
    const f=setup(false,true);
    for (let i=0;i<4;i++) {
      expect((await f.request("",{...f.body,appToken:f.body.appToken+i,botToken:f.body.botToken+i})).status).toBe(200);
      expect(f.keys.size).toBe(i===0?2:4);
    }
    f.state.bindingStored=true;
    const config=structuredClone(f.store.get().slack!);
    const read=()=>[config.appTokenRef,config.botTokenRef].map(ref=>f.keys.get(ref.slice("keychain:".length)));
    const original=read();
    expect(original).toEqual([f.body.appToken+"3",f.body.botToken+"3"]);
    const save=vi.spyOn(f.store,"save").mockImplementationOnce(()=>{throw Error("disk unavailable");});
    expect((await f.request("",f.body)).status).toBe(400);
    save.mockRestore();
    expect(read()).toEqual(original);
    expect(f.store.get().slack).toEqual(config);
    expect(f.keys.size).toBe(4);
    expect(f.service.revoke).not.toHaveBeenCalled();
    expect(f.state.bindingStored).toBe(true);
  });
});
