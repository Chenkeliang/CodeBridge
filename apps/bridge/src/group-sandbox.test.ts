import { afterEach, expect, it, vi } from "vitest";
import type { GroupSandboxView } from "@codebridge/core";
import { sandboxService } from "./group-sandbox.js";

const cleanup: Array<()=>Promise<unknown>>=[];
afterEach(async()=>{for(const close of cleanup.splice(0))await close();vi.unstubAllGlobals()});

async function exercise(patch:Record<string,unknown>={}){
  vi.stubGlobal("fetch",vi.fn(()=>{throw Error("network disabled")}));
  const infer=vi.fn(async (_prompt:string)=>JSON.stringify({id:"demo.sync",phase:"inspect",input:{},process:false}));
  const api=sandboxService(infer);
  let view=await api({action:"send",text:"请帮我处理",permission:"self",room:"team",fault:"normal",...patch}) as GroupSandboxView;
  const next=async(action:string, actor="sender",other:Record<string,unknown>={})=>{
    view=await api({...other,action,actor,session:view.session,turn:view.turn}) as GroupSandboxView;
    return view;
  };
  cleanup.push(()=>next("reset"));
  return {view,next,api,infer};
}

it("uses the real group confirmation once, rejects a stale turn and never shares state",async()=>{
  const {view,next,api,infer}=await exercise({person:"lan"});
  expect(view.card).toMatchObject({reviewer:"sender",destination:"group"});
  expect((await next("approve","other")).card).toBeDefined();
  expect((await next("approve")).submissions).toBe(1);
  await expect(api({session:view.session,turn:1,action:"approve",actor:"sender"})).rejects.toThrow("Stale");
  expect((await next("send","sender",{text:"查状态"})).events.at(-1)?.text).toContain("无需重复");
  expect(infer).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});
it("isolates owner details and treats an acknowledgement loss as check-only",async()=>{
  const {view,next}=await exercise({permission:"review",fault:"lost"});
  expect(view.card?.text).toContain("DEMO-01");
  expect(view.card?.destination).toBe("private");
  expect((await next("approve")).submissions).toBe(0);
  expect(await next("approve","owner")).toMatchObject({submissions:1,checkable:true});
  const verified=await next("check");
  expect(verified.checkable).toBe(false);
  expect(verified.events.filter(e=>e.text==="尝试模拟写入")).toHaveLength(1);
  expect(verified.events.filter(e=>e.kind==="group").every(e=>!e.text.includes("DEMO-01"))).toBe(true);
});
it.each(["team","remote"])("binds %s access to the owner and asks before resuming only a read",async room=>{
  const {view,next}=await exercise({room,permission:"request"});
  expect(view.card?.destination).toBe(room==="team"?"group":"private");
  expect((await next("approve","owner")).card).toBeDefined();
  expect((await next("approve","other",{duration:"permanent"})).card).toBeDefined();
  const result=await next("approve","owner",{duration:"10h"});
  expect(result.card).toBeUndefined();
  expect(result.events.at(-2)?.text).toContain("未执行修改");
  expect((await next("send","sender",{text:"请处理一下"})).submissions).toBe(0);
});
it.each(["expire","reject","approve"])("handles %s without false success",async action=>{
  const {next}=await exercise({fault:"fail"});
  const result=await next(action);
  expect(result.card).toBeUndefined();
  expect(result.submissions).toBe(0);
  expect(result.events.some(e=>e.text.includes("回查通过"))).toBe(false);
  if(action==="approve") expect(result.events.some(e=>e.text.includes("未提交"))).toBe(true);
});
it("offers only the synthetic tool to explicitly requested model inference",async()=>{
  const {view,infer}=await exercise({model:true});
  expect(infer).toHaveBeenCalledOnce();
  expect(JSON.parse(infer.mock.calls[0]![0]).tools).toMatchObject([{id:"demo.sync"}]);
  expect(view.card).toBeUndefined();
  expect((await exercise({permission:"deny"})).view.events.some(e=>e.kind==="trace")).toBe(false);
});

it("keeps speakers separate in a shared topic and invalidates the old preview", async()=>{
  const {next}=await exercise({text:"只查原因"});
  const access=await next("send","sender",{speaker:"other",text:"请处理"});
  expect(access.card).toMatchObject({kind:"access",reviewer:"owner"});
  await next("approve","owner",{duration:"1h"});
  expect((await next("send","sender",{speaker:"other",text:"请处理"})).card).toBeUndefined();
  expect((await next("send","sender",{text:"请处理"})).card?.reviewer).toBe("sender");
  expect(await next("edit")).toMatchObject({submissions:0,state:"failed"});
});

it("runs isolated MCP and CLI matrices without calling a model",async()=>{
  const {runSandboxChecks}=await import("./group-sandbox.js");
  const infer=vi.fn();
  const service=sandboxService(infer);
  for(const kind of ["MCP","CLI"] as const){
    const report=await runSandboxChecks(service,{kind,name:"查记录",key:"sample",mode:kind==="MCP"?"write":"read",fields:{ref:"DEMO-1",count:2},detail:"test"});
    expect(report.rows).toHaveLength(kind==="MCP"?14:5);
    expect(report.rows.filter(x=>!x.passed)).toEqual([]);
    expect(report.rows.every(x=>x.submissions<=1)).toBe(true);
  }
  expect(infer).not.toHaveBeenCalled();
},60000);

it("derives the catalog template only from intact group packages without changing review state",async()=>{
  const {mkdtempSync,writeFileSync,rmSync,realpathSync,mkdirSync}=await import("node:fs");
  const {tmpdir}=await import("node:os");
  const {join}=await import("node:path");
  const {sandboxInventory}=await import("./sandbox-sources.js");
  const {CapabilityCatalog,computePackageDigest,privateDatabase}=await import("./catalog.js");
  const dataDir=realpathSync(mkdtempSync(join(tmpdir(),"sandbox-source-")));
  const catalog=new CapabilityCatalog(dataDir);
  try{
    const pack=join(dataDir,"test");
    mkdirSync(pack,{mode:0o700});
    writeFileSync(join(pack,"SKILL.md"),"Private fixture only",{mode:0o600});
    writeFileSync(join(pack,"capability.yaml"),JSON.stringify({
      id:"demo.read",version:"v1",displayName:"测试",summary:"示例查询",visibility:"group",risk:"read_only",sideEffects:false,
      allowedConfirmations:["none"],defaultConfirmation:"none",supportedPhases:["inspect"],
      inputSchema:{type:"object",additionalProperties:false,properties:{ref:{type:"string"}}},
      adapter:{kind:"http",url:"https://example.invalid/query",authSecretRef:"env:CODEBRIDGE_GROUP_FIXTURE"},
      outputGate:{maxPublicSummaryChars:100}
    }),{mode:0o600});
    catalog.publish(pack,computePackageDigest(pack).digest);
    const info=await sandboxInventory({dataDir});
    expect(info.sources).toMatchObject([{kind:"能力包",name:"测试",mode:"read",fields:{ref:"DEMO-1"}}]);
    expect(JSON.stringify(info)).not.toMatch(/Private fixture|example.invalid|CODEBRIDGE_GROUP/);
    writeFileSync(join(pack,"SKILL.md"),"changed");
    expect((await sandboxInventory({dataDir})).sources).toHaveLength(0);
    const db=privateDatabase(dataDir,"catalog.sqlite",{readOnly:true});
    try{expect(db.prepare("SELECT status FROM packages").get()?.status).toBe("published")}finally{db.close()}
  }finally{catalog.close();rmSync(dataDir,{recursive:true,force:true})}
});

it("binds the package policy, private preview and original reply instead of assuming the demo contract",async()=>{
  const simulate=sandboxService();
  const source:import("@codebridge/core").SandboxSource={
    name:"演练单",key:"cap",mode:"write",kind:"能力包",fields:{},detail:"test",
    policy:{allowedConfirmations:["requester"],defaultConfirmation:"requester",requirePrivatePreview:true,
      supportedPhases:["inspect","preview","execute","verify"],proposalTtlSec:240,processingRequest:{expectedCount:2}}};
  for(const permission of ["deny","request","self"]){
    let state=await simulate({action:"send",room:"team",permission,text:"请处理",fault:"normal"},source) as GroupSandboxView;
    const next=async(action:string)=>state=await simulate({action,actor:"sender",session:state.session,turn:state.turn}) as GroupSandboxView;
    expect(state.card).toBeUndefined();
    if(permission==="self"){
      expect(state.canRequest).toBe(true);
      expect((await next("request")).card).toMatchObject({reviewer:"sender",destination:"private"});
      expect((await next("approve")).state).toBe("verified");
    }else{
      expect(state.exposed).toBe(0);
      expect(state.phases).toEqual([]);
    }
    await next("reset");
  }
  const ownerOnly={...source,policy:{...source.policy!,allowedConfirmations:["owner" as const],defaultConfirmation:"owner" as const,
    processingRequest:{start:"message" as const,expectedCount:1}}};
  const ownerView=await simulate({action:"send",room:"team",permission:"self",text:"请处理",fault:"normal"},ownerOnly) as GroupSandboxView;
  expect(ownerView.card).toMatchObject({reviewer:"owner",destination:"private"});
  await simulate({action:"reset",session:ownerView.session,turn:ownerView.turn});
},20000);

it("retains the other speaker's access after the requester leaves",async()=>{
  const {next}=await exercise({permission:"request"});
  await next("leave");
  const other=await next("send","sender",{text:"请查询",speaker:"other"});
  expect(other.card?.kind).toBe("access");
  expect((await next("approve","owner",{duration:"once"})).phases).toEqual(["inspect"]);
},10000);

it("expects private owner approval when the package also allows public requester confirmation",async()=>{
  const {runSandboxChecks}=await import("./group-sandbox.js");
  const {sandboxDestination}=await import("./sandbox-sources.js");
  const policy:NonNullable<import("@codebridge/core").SandboxSource["policy"]>={
    allowedConfirmations:["requester","owner"],defaultConfirmation:"owner",requirePrivatePreview:false,
    supportedPhases:["inspect","preview","execute","verify"],proposalTtlSec:300,
    processingRequest:{start:"message",requesterDelivery:"group",expectedCount:1}};
  expect(sandboxDestination(policy)).toBe("private");
  expect(sandboxDestination({...policy,defaultConfirmation:"requester"})).toBe("group");
  const report=await runSandboxChecks(sandboxService(),{name:"工单处理",key:"mixed",mode:"write",kind:"能力包",fields:{},detail:"test",policy});
  expect(report.rows).toHaveLength(12);
  expect(report.rows.filter(x=>!x.passed)).toEqual([]);
},60000);
