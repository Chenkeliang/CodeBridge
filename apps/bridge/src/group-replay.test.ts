import {it,expect,vi,afterEach} from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {defaultConfig} from "@codebridge/core";
import {CapabilityRegistry,PolicyEngine} from "@codebridge/policy";
import {computePackageDigest} from "./catalog.js";
import {GroupDirectory,grantEntry,catalogCapability} from "./group-grants.js";
import {groupReplay,type ReplayContext} from "./group-replay.js";

const cleanup:Array<()=>void>=[];
afterEach(()=>{cleanup.splice(0).forEach(f=>f());vi.restoreAllMocks()});
function setup(){
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"replay-")));
  const chat="oc_room",user="ou_staff",messageId="om_message",app="cli_demo",bot="ou_bot";
  const cfg=defaultConfig();cfg.feishu.appId=app;
  const directory=new GroupDirectory(dir,app), registry=new CapabilityRegistry();
  cleanup.push(()=>{registry.close();directory.close();fs.rmSync(dir,{recursive:true,force:true})});
  const pack=path.join(dir,"demo"),command=path.join(dir,"test.cjs");
  fs.mkdirSync(pack,{mode:0o700});
  fs.writeFileSync(command,`#!${process.execPath}
const fs=require("node:fs"),{envelope:e,input}=JSON.parse(fs.readFileSync(0,"utf8"));
fs.appendFileSync("calls",JSON.stringify({e,input})+"\\n");
console.log(JSON.stringify({ok:true,requestId:e.requestId,phase:e.phase,status:"no_op",publicSummary:"无需重复处理。",privatePreview:"hidden"}));`,{mode:0o700});
  const publish=(id:string,write:boolean)=>{
    const p=path.join(pack,id);
    fs.mkdirSync(p,{mode:0o700});
    fs.writeFileSync(path.join(p,"SKILL.md"),write?"Private write workflow":"Check an example",{mode:0o600});
    fs.writeFileSync(path.join(p,"capability.yaml"),JSON.stringify({id,displayName:id,version:"v1",visibility:"group",
      risk:write?"production_write":"read_only",sideEffects:write,summary:"Example",environments:["test"],
      defaultConfirmation:write?"requester":"none",allowedConfirmations:[write?"requester":"none"],
      supportedPhases:write?["inspect","preview","execute","verify"]:["inspect"],requirePrivatePreview:write,
      inputSchema:{type:"object",properties:{ref:{type:"string"}},required:["ref"],additionalProperties:false},
      outputGate:{maxPublicSummaryChars:150},adapter:{kind:"cli",command}}),{mode:0o600});
    directory.catalog.publish(p,computePackageDigest(p).digest);
    return grantEntry(directory.catalog.get(id)!);
  };
  const g=directory.blank(chat,"test");g.writeEnabled=true;g.userAllows[user]=[publish("read",false),publish("change",true)];
  directory.grants.save(g,"local");
  registry.bindGroupCapabilities(id=>catalogCapability(directory.catalog.get(id)!));
  const at=Date.now()-10000,content="请核查 123456789";
  const raw={create_time:String(at),msg_type:"text",body:{content:JSON.stringify({text:"@_user_1 "+content})},
    mentions:[{key:"@_user_1",id:bot}],deleted:false};
  const item={messageId,chatId:chat,senderId:user,senderType:"user",content,createdAt:at};
  const people=[{id:user,name:"示例"}];
  const infer=vi.fn(async (prompt:string)=>{
    expect(prompt).not.toMatch(/123456789|Private write workflow|ou_staff/);
    return JSON.stringify({id:"read",input:{ref:"100001"},phase:"inspect"});
  });
  const ctx:ReplayContext={config:()=>cfg,directory,policy:new PolicyEngine(registry),bot:()=>bot,owner:()=>false,
    members:async()=>people, list:async()=>({hasMore:false,messages:[item,{...item,senderId:"ou_another"},{...item,senderType:"app"}]}),
    read:async()=>({...item,chatType:"group",raw}),infer};
  const run=groupReplay(ctx),base={chat,user},plan=()=>run({...base,action:"plan",messageId}) as Promise<import("@codebridge/core").GroupReplayPlan>;
  const execute=(ticket:string)=>run({...base,ticket,action:"inspect",input:{ref:"altered"},phase:"execute"});
  return {run,base,plan,execute,raw,people,ctx,directory,command,dir,infer};
}
it("reads only selected member history, restores local identifiers, never writes and consumes a ticket once",async()=>{
  const f=setup();
  expect(await f.run({...f.base,action:"history"})).toMatchObject({messages:[{id:"om_message"}]});
  const preview=await f.plan();
  expect(preview.selected?.input).toEqual({ref:"123456789"});
  expect(preview.rights.find(x=>x.name==="change")?.reason).toContain("写入");
  expect(fs.existsSync(path.join(f.dir,"calls"))).toBe(false);
  const [a,b]=await Promise.allSettled([f.execute(preview.ticket!),f.execute(preview.ticket!)]);
  expect(a).toMatchObject({status:"fulfilled",value:{status:"no_op",summary:"无需重复处理。"}});
  expect(b.status).toBe("rejected");
  const row=JSON.parse(fs.readFileSync(path.join(f.dir,"calls"),"utf8").trim());
  expect(row).toMatchObject({e:{phase:"inspect",actorId:f.base.user,replay:{initiator:"local",sourceMessageId:"om_message"}},input:{ref:"123456789"}});
  expect(fs.existsSync(path.join(f.dir,"group-proposals.json"))).toBe(false);
});
it.each(["leave","delete","edit","mention","revoke","tamper","app","expire"])("fails closed on %s before calling the tool",async reason=>{
  const f=setup(),p=await f.plan();
  if(reason==="leave")f.people.pop();
  if(reason==="delete")f.raw.deleted=true;
  if(reason==="edit")f.raw.body.content=JSON.stringify({text:"@_user_1 changed"});
  if(reason==="mention")f.raw.mentions[0]!.id="ou_another";
  if(reason==="revoke")f.directory.grants.revoke(f.base.chat,f.base.user);
  if(reason==="tamper")fs.appendFileSync(f.command,"\n");
  if(reason==="app")f.ctx.config().feishu.appId="cli_new";
  if(reason==="expire")vi.spyOn(Date,"now").mockReturnValue(Date.now()+121000);
  await expect(f.execute(p.ticket!)).rejects.toThrow();
  expect(fs.existsSync(path.join(f.dir,"calls"))).toBe(false);
});
it("never treats pasted text or another sender as proof",async()=>{
  const f=setup();
  expect(await f.run({...f.base,action:"plan",text:"请核查 123456789"})).not.toHaveProperty("ticket");
  await expect(f.run({...f.base,user:"ou_else",action:"plan",messageId:"om_message"})).rejects.toThrow();
  await expect(f.run({...f.base,action:"plan",messageId:"om_message",text:"changed"})).rejects.toThrow();
});
it("rejects model-invented targets, write intent and missing privileges",async()=>{
  const f=setup();
  for(const output of [{id:"read",phase:"inspect",input:{ref:"999999"}},{id:"change",phase:"inspect",input:{ref:"100001"}},
    {id:"read",phase:"execute",input:{ref:"100001"}}]){
    f.infer.mockResolvedValueOnce(JSON.stringify(output));
    await expect(f.plan()).rejects.toThrow();
  }
  f.directory.grants.revoke(f.base.chat,f.base.user);
  expect((await f.plan()).ticket).toBeUndefined();
  expect(f.infer).toHaveBeenCalledTimes(3);
});

it("discards a superseded plan without running the selected tool",async()=>{
  const f=setup(),p=await f.plan();
  await f.run({...f.base,action:"discard",ticket:p.ticket});
  await expect(f.execute(p.ticket!)).rejects.toThrow();
  expect(fs.existsSync(path.join(f.dir,"calls"))).toBe(false);
});
