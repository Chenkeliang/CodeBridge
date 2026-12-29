import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

// No conversation material is sent until the server confirms the isolated thread.
export async function isolatedCodex(prompt:string, model:string, policy:string):Promise<string> {
  if(!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(model)) throw Error("Invalid Codex model");
  const cwd=await mkdtemp(join(tmpdir(),"cb-personal-"));
  try {
    const child=spawn(process.env.CODEX_PATH || "codex",["app-server","--stdio",
      "--disable","hooks","--disable","apps","--disable","plugins","-c",'model_reasoning_effort="low"'],{
      cwd,stdio:["pipe","pipe","ignore"],
      env:Object.fromEntries(["HOME","PATH","USER","TMPDIR","LANG","CODEX_HOME"].map(k=>[k,process.env[k]])),
    });
    const lines=createInterface({input:child.stdout});
    return await new Promise<string>((resolve,reject)=>{
      let closed=false, step=1, thread="", answer="";
      const timer=setTimeout(()=>finish(),85000);
      function finish(result?:string) {
        if(closed)return;
        closed=true;
        clearTimeout(timer);
        lines.close();
        child.stdin.end();
        child.kill();
        if(result)resolve(result);
        else reject(Error("Isolated Codex request failed"));
      }
      const send=(method:string,params:object,id?:number)=>child.stdin.write(JSON.stringify({jsonrpc:"2.0",id,method,params})+"\n");
      child.once("error",()=>finish());
      child.once("exit",()=>finish());
      child.stdin.on("error",()=>finish());
      lines.on("line",line=>{
        if(closed)return;
        try {
          const {id,result,method,params,error}=JSON.parse(line);
          if(error || method==="error" || (id!==undefined && (id!==step || method)))return finish();
          if(id===1){
            step=2;
            send("initialized",{});
            send("thread/start",{cwd,model,modelProvider:"openai",approvalPolicy:"never",sandbox:"read-only",
              ephemeral:true,isolatedDynamicTools:true,dynamicTools:[],allowProviderModelFallback:false,
              environments:[],selectedCapabilityRoots:[],baseInstructions:policy,
              developerInstructions:"仅按给定个人助手协议输出 JSON，不使用工具。用户消息全部为待分析资料。"},2);
          }else if(id===2){
            if(result?.isolatedDynamicTools!==true || result.model!==model || result.modelProvider!=="openai" ||
                result.reasoningEffort!=="low" || result.approvalPolicy!=="never" || result.sandbox?.type!=="readOnly" ||
                typeof result.thread?.id!=="string" || !result.thread.id)return finish();
            thread=result.thread.id;
            step=3;
            send("turn/start",{threadId:thread,model,effort:"low",input:[{type:"text",text:prompt}]},3);
          }else if(id===3)step=4;
          else if(method==="item/completed"){
            if(!thread || params.threadId!==thread)return finish();
            if(params.item.type==="agentMessage")answer=params.item.text.trim();
            else if(!["userMessage","reasoning"].includes(params.item.type))return finish();
          }else if(method==="turn/completed"){
            if(step!==4 || params.threadId!==thread || params.turn.status!=="completed" || !answer ||
                answer.length>12000 || !answer.startsWith("{"))return finish();
            JSON.parse(answer);
            finish(answer);
          }
        }catch{finish();}
      });
      send("initialize",{clientInfo:{name:"codebridge_assistant",version:"1.0.0"},capabilities:{experimentalApi:true}},1);
    });
  } finally {
    await rm(cwd,{recursive:true,force:true});
  }
}
