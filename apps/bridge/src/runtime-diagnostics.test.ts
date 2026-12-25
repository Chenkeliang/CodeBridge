import { expect,it,vi } from "vitest";
import { diagnoseTaskRuntime } from "./runtime-diagnostics.js";

it("separates declared capabilities from verified calls and rejects command arguments",async()=>{
  const probe=vi.fn(async()=>({cli:[{name:"git",available:true}],mcp:[],internalMcp:true}));
  const runtime={
    agents:()=>[{agentId:"demo",status:"healthy",models:["fixture"]}],
    runner:{checkTaskDependencies:probe,listTaskSkills:async()=>({skills:[]})},
  } as never;
  const result=await diagnoseTaskRuntime({agentId:"demo",cli:["git"],mcp:["codebridge-internal"],skills:["not-installed"]},runtime);
  expect(result.checks.map(x=>x.state)).toEqual(["pass","unknown","fail","pass","pass","unknown"]);
  await expect(diagnoseTaskRuntime({agentId:"demo",cli:["git status"]},runtime)).rejects.toThrow();
  await expect(diagnoseTaskRuntime({agentId:"demo",cwd:"/example"},runtime)).rejects.toThrow();
  expect(probe).toHaveBeenCalledOnce();
});
