// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Workbench } from "./workbench";
import { api } from "@/lib/api";
import type { AgentSession } from "@/lib/types";

vi.mock("@/lib/api",()=>({api:{
  agents:vi.fn().mockResolvedValue({agents:[],default_agent_id:null,effective_default_agent_id:null}),
  channelConnections:vi.fn().mockResolvedValue({channels:[],bots:{total:2,ready:2,enabled:2,attention:0}}),
  pendingTasks:vi.fn().mockResolvedValue({items:[],total:0,issues:[]}),
  agentTasks:vi.fn().mockResolvedValue({tasks:[],scheduler:{running:true}}),
  workbenchActivity:vi.fn().mockResolvedValue({web:0,feishu:0,telegram:0,bots:2,other:0}),
  sessions:vi.fn(),importSessions:vi.fn().mockResolvedValue({sessions:[],provider_errors:[]}),
}}));
(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;

it("refreshes named private sessions on the overview without re-importing Agent history",async()=>{
  vi.useFakeTimers();
  const host=document.body.appendChild(document.createElement("div")),root=createRoot(host);
  const rows:AgentSession[]=[];
  vi.mocked(api.sessions).mockImplementation(async(_import,_archive,sidebar)=>{
    sidebar?.({states:{}});
    return [...rows];
  });
  try {
    await act(async()=>root.render(<Workbench/>));
    const imports=vi.mocked(api.importSessions).mock.calls.length;
    const now=new Date().toISOString();
    rows.push({session_id:"abc",agent_id:"acp-sample",provider_session_id:null,task_record_id:null,
      model:null,effort:null,permission_mode:null,title:"Fixture inquiry",status:"idle",
      created_at:now,updated_at:now,archived_at:null,channel_source:{channel:"bot-weixin-home",chat:"hash",botName:"Example inbox"},
      cwd:"/sample/project",additional_directories:[],pinned_at:null});
    await act(async()=>{await vi.advanceTimersByTimeAsync(30_200);});
    expect(host.textContent).toContain("Fixture inquiry");
    expect(host.textContent).toContain("机器人 · Example inbox");
    expect(vi.mocked(api.importSessions).mock.calls.length).toBe(imports);
  } finally {
    await act(async()=>root.unmount());
    host.remove();
    vi.useRealTimers();
  }
});
