import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import type { SandboxInventory, SandboxSource } from "@codebridge/core";
import { computePackageDigest, privateDatabase } from "./catalog.js";
import type { ManagementOptions } from "./management-api.js";

export class SandboxSelectionError extends Error {}

export function sandboxDestination(policy:SandboxSource["policy"]){
  if(!policy)return "group";
  if(policy.requirePrivatePreview)return "private";
  if(policy.processingRequest?.start==="message")
    return policy.defaultConfirmation==="requester" && policy.processingRequest.requesterDelivery==="group"?"group":"private";
  // Original non-message packages use the legacy stage unless a private preview is required.
  return "group";
}

function sample(schema:unknown):SandboxSource["fields"] {
  const props=(schema as {properties?:unknown}|null)?.properties;
  if(!props || typeof props!=="object" || Array.isArray(props))return {};
  return Object.fromEntries(Object.entries(props).filter(([name])=>
    /^[a-zA-Z][\w.-]{0,47}$/.test(name) && !/token|password|key|secret|authorization|cookie|constructor|prototype/i.test(name)
  ).slice(0,12).map(([name,v],i)=>[name,
    v?.type==="boolean"?true:["integer","number"].includes(v?.type)?i+1:"DEMO-"+(i+1)]));
}

export async function sandboxInventory(options:Pick<ManagementOptions,"runtime"|"tasks"|"dataDir">, identify?: (key:string,id:string)=>void):Promise<SandboxInventory>{
  const {runtime,tasks,dataDir}=options;
  const sources:SandboxSource[]=[],warnings:string[]=[];
  const agents=runtime?.agents().map(a=>a.agentId)??[];
  const add=(id:string,row:Omit<SandboxSource,"key">)=>{
    if(row.policy && row.mode==="write")row.previewDestination=sandboxDestination(row.policy);
    const key=createHash("sha256").update(JSON.stringify([id,row])).digest("hex").slice(0,32);
    sources.push({...row,key});
    if(row.kind==="Skill")identify?.(key,id);
  };
  if(existsSync(path.join(dataDir,"catalog.sqlite"))){
    try {
      const db=privateDatabase(dataDir,"catalog.sqlite",{readOnly:true});
      try{
        for(const row of db.prepare("SELECT id,dir,digest,epoch FROM packages WHERE status='published' AND visibility='group'").all()){
          try{
            const {manifest:m,digest}=computePackageDigest(String(row.dir));
            if(digest!==row.digest||m.id!==row.id||m.visibility!=="group") throw Error("changed");
            if(!m.supportedPhases.includes("inspect")){warnings.push("已跳过不支持核查的能力包。");continue}
            const {defaultConfirmation,allowedConfirmations,requestAccess,processingRequest,requirePrivatePreview,supportedPhases,proposalTtlSec}=m;
            add(digest+":"+row.epoch,{kind:"能力包",name:m.displayName,mode:m.sideEffects?"write":"read",
              policy:{defaultConfirmation,allowedConfirmations,requestAccess,processingRequest,requirePrivatePreview,supportedPhases,proposalTtlSec},
              fields:sample(m.inputSchema),transport:m.adapter.kind==="mcp"?"mcp":"cli",detail:m.id+" · "+m.version+" · "+m.adapter.kind.toUpperCase()});
          }catch{warnings.push("有能力包未通过指纹核对，已跳过。")}
        }
      }finally{db.close()}
    }catch{warnings.push("无法只读核对能力目录。")}
  }
  if(runtime){
    try{
      const catalog=await runtime.runner.listTaskSkills();
      for(const s of catalog.skills){
        if(["invalid","disabled","split_brain"].includes(s.global_state))continue;
        const visible=s.targets.filter(t=>["linked","follows_global"].includes(t.state)&&agents.includes(t.agent_id)).map(t=>t.agent_id);
        if(visible.length)add(s.id,{kind:"Skill",name:s.name.slice(0,80),mode:"choose",fields:{},agents:visible,detail:"可见于 "+visible.join("、")});
      }
    }catch{warnings.push("Runner 未返回技能清单。")}
    try{
      const registry=runtime.mcpRegistry;
      for(const c of registry?.listCandidates()??[]){
        const server=registry?.getServer(c.serverId);
        if(!server||server.enabled===false||c.status==="rejected"||c.status==="stale")continue;
        add(c.id+":"+c.revision,{kind:"MCP",name:c.toolName.slice(0,80),mode:c.risk==="read_only"?"read":"write",
          fields:sample(c.inputSchema),transport:"mcp",detail:c.serverId+" · "+(c.status==="accepted"?"已审核":"仅发现")});
      }
    }catch{warnings.push("无法读取 MCP 缓存。")}
  }else warnings.push("当前实例未接入 Runner。");
  const cli=new Set(tasks?.tasksForRun().flatMap(t=>t.dependencies?.cli??[])??[]);
  for(const name of cli)if(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/.test(name))
    add(name,{kind:"CLI",name,mode:"choose",fields:{},detail:"任务声明，未检查登录"});
  return {sources,warnings:[...new Set(warnings)],agents};
}

export async function resolveSandboxSource(options:Pick<ManagementOptions,"runtime"|"tasks"|"dataDir">,body:Record<string,unknown>){
  const {source,cli,agent}=body;
  if(!source && !cli)return;
  const {runtime}=options;
  if(cli){
    if(source || typeof cli!=="string"||!/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/.test(cli) ||
       typeof agent!=="string"||!runtime?.agents().some(x=>x.agentId===agent))throw new SandboxSelectionError("请只填写命令名并选择 Agent。");
    const result=await runtime.runner.checkTaskDependencies?.({agentId:agent,cli:[cli],skills:[]}).catch(()=>undefined);
    if(!result)throw new SandboxSelectionError("无法联系 Runner 核对 CLI，请检查连接。");
    if(!result?.cli.some(x=>x.name===cli&&x.available===true))throw new SandboxSelectionError("Runner 未找到这个 CLI，请核对命令名和安装位置。");
    return {key:"cli:"+cli,kind:"CLI",name:cli,mode:"choose",readiness:"found",fields:{},detail:"已找到命令，未检查登录"} satisfies SandboxSource;
  }
  let skillId="";
  const item=(await sandboxInventory(options,(key,id)=>{if(source===key)skillId=id})).sources.find(x=>x.key===source);
  if(!item)throw new SandboxSelectionError("工具已变化或不可用，请刷新清单后重选。");
  if(item.kind==="CLI"){
    const id=runtime?.agents()[0]?.agentId;
    const result=id&&await runtime?.runner.checkTaskDependencies?.({agentId:id,cli:[item.name],skills:[]}).catch(()=>undefined);
    item.readiness=!result?"unknown":result.cli.some(x=>x.name===item.name&&x.available)?"found":"missing";
    item.detail=result?result.cli.some(x=>x.name===item.name&&x.available)?"Runner 找到了命令，未检查登录":"Runner 未找到命令，仅模拟":"CLI 未核实，仅模拟";
  }
  if(item.kind==="Skill")item.readiness="unknown";
  if(item.kind==="Skill" && runtime?.runner.checkTaskDependencies){
    if(!skillId)throw new SandboxSelectionError("请刷新后重选技能。");
    const dependencies=await runtime.runner.checkTaskDependencies({agentId:item.agents![0]!,cli:[],skills:[skillId]}).catch(()=>undefined);
    if(!dependencies){item.detail+=" · 依赖未核实，仅模拟";return item}
    item.readiness=dependencies.cli.some(x=>!x.available)?"missing":dependencies.mcp.length?"unknown":"found";
    const labels=[...dependencies.cli.map(x=>x.name+(x.available?" 已找到":" 未找到")),...dependencies.mcp.map(x=>"MCP "+x)];
    if(labels.length)item.detail+=" · "+labels.join("、");
  }
  return item;
}
