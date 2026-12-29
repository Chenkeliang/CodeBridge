import {afterEach,expect,it,vi} from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {defaultConfig,PersonalAssistantSchema} from "@codebridge/core";
import {CapabilityRegistry,PolicyEngine} from "@codebridge/policy";
import {grantEntry,GroupDirectory} from "./group-grants.js";
import {computePackageDigest} from "./catalog.js";
import {PersonalChecks} from "./personal-checks.js";
import type {Source} from "./personal-sources.js";

const owner="ou_owner", actor="ou_author", chat="oc_room";
const close:Array<()=>void>=[];
afterEach(()=>{while(close.length)close.pop()!();});
function setup(enableGroupOperation=false,mcp?:"check"|"modify") {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"personal-check-")));
  const cfg=defaultConfig();
  cfg.feishu.appId="cli_fixture";
  cfg.access={superAdmin:owner};
  const registry=new CapabilityRegistry();
  const directory=new GroupDirectory(root,cfg.feishu.appId);
  close.push(()=>{directory.close();registry.close();fs.rmSync(root,{recursive:true,force:true});});
  const bin=path.join(root,"probe");
  fs.writeFileSync(bin,[
    "#!"+process.execPath,
    "const fs=require('node:fs'), {envelope:e,input}=JSON.parse(fs.readFileSync(0,'utf8'));",
    "fs.appendFileSync('observed',JSON.stringify({phase:e.phase,actor:e.actorId,chat:e.chatId,input})+'\\n')",
    "console.log(JSON.stringify({ok:true,requestId:e.requestId,phase:e.phase,status:'ready',verified:true,replyAllowed:true,publicSummary:input.ref==='R42'?'已确认可用。':'restricted',privatePreview:'private',auditDetail:'internal'}))",
  ].join("\n"),{mode:0o700});
  const publish=(id:string,visibility:string,write=false)=>{
    const folder=path.join(root,id);
    fs.mkdirSync(folder,{mode:0o700});
    const m={id,version:"v1",displayName:"样例",summary:"核查指定编号",visibility,
      risk:write?"production_write":"read_only",sideEffects:write,requirePrivatePreview:write,
      allowedConfirmations:write?["owner"]:["none"],defaultConfirmation:write?"owner":"none",
      supportedPhases:write?(enableGroupOperation?["preview","execute","verify"]:["inspect","preview","execute","verify"]):["inspect"],
      inputSchema:{type:"object",properties:{ref:{type:"string"}},required:["ref"],additionalProperties:false},
      outputGate:{maxPublicSummaryChars:128,forbiddenPublicPatterns:[{pattern:"restricted",flags:"i"}]},
      adapter:id===mcp?{kind:"mcp",command:bin,tool:"reviewed"}:{kind:"cli",command:bin}};
    fs.writeFileSync(path.join(folder,"capability.yaml"),JSON.stringify(m),{mode:0o600});
    fs.writeFileSync(path.join(folder,"SKILL.md"),"只查指定编号。",{mode:0o600});
    directory.catalog.publish(folder,computePackageDigest(folder).digest);
    return directory.catalog.get(id)!;
  };
  const item=publish("check","group");
  const write=publish("modify","group",true);
  const priv=publish("privateCheck","owner_private");
  const g=directory.blank(chat);
  g.writeEnabled=enableGroupOperation;
  g.userAllows[actor]=[grantEntry(item,true),grantEntry(write,!enableGroupOperation)];
  directory.grants.save(g,owner);
  registry.bindGroupCapabilities((id,catalog)=>{
    const tool=catalog && directory.catalog.get(id)?.tool;
    if(!tool || !("command" in tool.endpoint))return;
    return {...tool,id,adapter:"group-cli",source:{kind:"cli",ref:tool.endpoint.command,revision:tool.revision}};
  });
  const native={messageId:"om_message",content:"请核查 R42",chatId:chat,chatType:"group" as const,senderId:actor,
    raw:{msg_type:"text",mentions:[{id:owner}]}};
  const channel={
    personalRoom:vi.fn(async()=>({name:"测试群",bot:"ou_bot"})),
    listManagedChatMembers:vi.fn(async()=>[owner,actor].map(id=>({id,name:"测试成员"}))),
    readAlertUserMessage:vi.fn(async()=>native),
  };
  const checks=new PersonalChecks({directory,policy:new PolicyEngine(registry),config:()=>cfg,channel:()=>channel});
  const source:Source={id:"source",target:{kind:"im",chat,message:"om_message",group:true,mentionsOwner:true},
    time:Date.now(),title:"测试群",text:"请核查 R42",from:"同事",author:actor,version:"initial",kind:"mention",canReply:true};
  const run=async (doc=source,input:unknown={ref:"R42"},bg=true,ref="c0")=>{
    const offers=await checks.offers();
    const settings=PersonalAssistantSchema.parse({model:"test/local",checkReplies:false,enabled:true,work:{
      prepare:true,reviewCards:false,quietStart:0,quietEnd:0,digestHour:null,followMinutes:120,
      checks:offers.map(({pin})=>({pin,botReply:false})),
    }});
    const infer=vi.fn(async()=>JSON.stringify({queries:[{pin:ref,input}]}));
    const results=await checks.investigate(doc,owner,settings,infer,()=>{},bg);
    return {results,infer,settings};
  };
  const log=()=>fs.existsSync(path.join(root,"observed"))?fs.readFileSync(path.join(root,"observed"),"utf8")
    .trim().split("\n").map(s=>JSON.parse(s)):[];
  return {checks,item,priv,run,source,log,directory,channel,bin,native,cfg};
}

it("invokes a real pinned CLI once, in the native asker's scope, and returns only gated output",async()=>{
  const f=setup();
  const offers=await f.checks.offers();
  expect(offers).toHaveLength(2);
  const {results,infer,settings}=await f.run();
  expect(results).toEqual([expect.objectContaining({verified:true,publishable:true,text:"已确认可用。" })]);
  expect(JSON.stringify(results)).not.toMatch(/private|internal/);
  expect(JSON.stringify(infer.mock.calls)).not.toContain("modify");
  expect(f.log()).toEqual([{phase:"inspect",actor,chat,input:{ref:"R42"}}]);
  await f.checks.recheck(f.source,owner,results,settings);
  f.directory.grants.revoke(chat,actor);
  await expect(f.checks.recheck(f.source,owner,results,settings)).rejects.toThrow();
  expect(f.log()).toHaveLength(1);
});
it.each(["check","modify"] as const)("never offers a group MCP %s as a personal CLI",async mcp=>{
  const f=setup(true,mcp);
  const rooms=(await f.checks.offers()).filter(o=>!o.privateChat);
  expect(rooms).toHaveLength(mcp==="check"?0:1);
  expect(rooms.flatMap(o=>o.operations)).toEqual([]);
  expect(f.log()).toHaveLength(0);
});
it("offers an owner operation only under a writable matching group grant and revokes it on pause",async()=>{
  const f=setup(true);
  const active=await f.checks.offers();
  const room=active.find(o=>!o.privateChat)!;
  expect(room.operations).toHaveLength(1);
  expect(active.find(o=>o.privateChat)?.operations).toHaveLength(0);
  f.directory.grants.revoke(chat,undefined,"local",true);
  const next=(await f.checks.offers()).find(o=>!o.privateChat)!;
  expect(next.pin).not.toBe(room.pin);
  expect(next.operations).toHaveLength(0);
  expect(f.log()).toHaveLength(0);
});
it("refuses arbitrary parameters, partial identifiers and elevated phases before the CLI",async()=>{
  const f=setup();
  for(const params of [{ref:"R4"},{ref:"else"},{ref:"R42",sql:"other"},{ref:"-exec"},{ref:42}]) {
    await expect(f.run(f.source,params)).rejects.toThrow();
  }
  expect(f.log()).toHaveLength(0);
  await expect(f.run(f.source,{ref:"R42"},true,"execute")).rejects.toThrow();
  expect(f.log()).toHaveLength(0);
});
it("blocks altered packages, a different sender, a missing member and a non-owner mention",async()=>{
  const f=setup();
  f.channel.listManagedChatMembers.mockResolvedValueOnce([{id:owner,name:"Owner"}]);
  await expect(f.run()).rejects.toThrow();
  f.native.raw.mentions[0]!.id="ou_other";
  await expect(f.run()).rejects.toThrow();
  f.native.raw.mentions[0]!.id=owner;
  f.native.senderId="ou_other";
  await expect(f.run()).rejects.toThrow();
  f.native.senderId=actor;
  fs.appendFileSync(f.bin,"\n");
  expect((await f.run()).results).toEqual([]);
  expect(f.log()).toHaveLength(0);
});
it("keeps non-case owner tools manual and never uses them for a group or background run",async()=>{
  const f=setup();
  const direct:Source={...f.source,target:{kind:"im",chat:"oc_private",message:"om_private",group:false},kind:"direct"};
  expect((await f.run(direct)).results).toEqual([]);
  const {results}=await f.run(direct,{ref:"R42"},false);
  expect(results[0]?.publishable).toBe(false);
  expect(f.log()[0]).toMatchObject({actor:owner,chat:"oc_private",phase:"inspect"});
  expect((await f.run({...f.source,author:"ou_missing"})).results).toEqual([]);
  expect(f.log()).toHaveLength(1);
});
it("refuses an output rejected by the capability gate",async()=>{
  const f=setup();
  f.native.content="核查 R21";
  await expect(f.run({...f.source,text:"核查 R21"},{ref:"R21"})).rejects.toThrow();
  expect(f.log()).toHaveLength(1);
});
it("cannot treat a quoted thread message as a fresh root just because the CLI omitted its parent",async()=>{
  const f=setup();
  Object.assign(f.native.raw,{parent_id:"om_previous",thread_id:"omt_existing"});
  const target={...f.source.target,thread:"omt_existing"};
  await expect(f.run({...f.source,target})).rejects.toThrow();
  expect(f.log()).toHaveLength(0);
});
it("withholds the public answer for a mixed request and never uses an altered native original",async()=>{
  const f=setup();
  f.native.content="核查 R42，顺便退款";
  await expect(f.run()).rejects.toThrow();
  expect(f.log()).toHaveLength(0);
  const result=await f.run({...f.source,text:f.native.content});
  expect(result.results[0]?.publishable).toBe(false);
  expect(f.log()[0]?.phase).toBe("inspect");
  f.cfg.feishu.policy!.requireMention=false;
  expect((await f.checks.offers()).every(r=>!r.botEligible)).toBe(true);
});
