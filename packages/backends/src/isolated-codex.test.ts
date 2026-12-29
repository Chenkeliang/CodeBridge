import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { isolatedCodex } from "./isolated-codex.js";

afterEach(()=>vi.unstubAllEnvs());

it.each(["ok","wrongModel","wrongEffort","tools","approval","sandbox","badJSON","interrupted"])(
  "gates isolated Codex prompts and results: %s",async mode=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"cb-model-test-"));
    try {
      const bin=path.join(dir,"codex"),marker=path.join(dir,"turn");
      fs.writeFileSync(bin,`#!${process.execPath}
const mode=${JSON.stringify(mode)};
const send=o=>console.log(JSON.stringify(o));
require("readline").createInterface({input:process.stdin}).on("line",s=>{
  const {id,params:p}=JSON.parse(s);
  if(id===1)send({id,result:{}});
  if(id===2){
    if(!p.ephemeral || !p.isolatedDynamicTools || p.dynamicTools.length || p.environments.length ||
       p.allowProviderModelFallback!==false || p.sandbox!=="read-only" || s.includes("PRIVATE_INPUT"))process.exit(1);
    send({id,result:{thread:{id:"one"},modelProvider:"openai",model:mode==="wrongModel"?"fallback":p.model,
      isolatedDynamicTools:mode!=="tools",reasoningEffort:mode==="wrongEffort"?"high":"low",
      approvalPolicy:mode==="approval"?"on-request":"never",sandbox:{type:mode==="sandbox"?"workspaceWrite":"readOnly"}}});
  }
  if(id===3){
    if(p.effort!=="low" || p.model!=="example" || p.input[0].text!=="PRIVATE_INPUT")process.exit(2);
    require("fs").writeFileSync(${JSON.stringify(marker)},"ok");
    send({id,result:{}});
    send({method:"item/completed",params:{threadId:"one",item:{type:"agentMessage",text:mode==="badJSON"?"not JSON":"{}"}}});
    send({method:"turn/completed",params:{threadId:"one",turn:{status:mode==="interrupted"?"interrupted":"completed"}}});
  }
});
`,{mode:0o700});
      vi.stubEnv("CODEX_PATH",bin);
      const run=isolatedCodex("PRIVATE_INPUT","example","return JSON");
      if(mode==="ok")await expect(run).resolves.toBe("{}");
      else await expect(run).rejects.toThrow();
      expect(fs.existsSync(marker)).toBe(["ok","badJSON","interrupted"].includes(mode));
    }finally{fs.rmSync(dir,{recursive:true,force:true});}
  },
);
