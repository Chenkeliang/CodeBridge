// @vitest-environment jsdom
import {act} from "react";
import {createRoot, type Root} from "react-dom/client";
import {beforeEach, afterEach, expect, it, vi} from "vitest";
import {CollaborationPage} from "./collaboration-page";
import {TaskAttentionPage} from "./task-attention-page";

const api=vi.hoisted(()=>({management:vi.fn(),managementChats:vi.fn(),managementMembers:vi.fn(),
  pendingTasks:vi.fn(),followups:vi.fn(),request:vi.fn()}));
vi.mock("@/lib/api",()=>({api,request:api.request}));
(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
let root:Root,host:HTMLDivElement;
const click=async(label:string)=>act(async()=>{
  const element=[...host.querySelectorAll("button")].find(button=>button.textContent?.includes(label));
  expect(element,label).toBeDefined();
  element!.click();
});
beforeEach(()=>{
  vi.clearAllMocks();
  host=document.body.appendChild(document.createElement("div"));
  root=createRoot(host);
});
afterEach(async()=>{await act(async()=>root.unmount());host.remove();});

it("shows inherited, blocked and superseded grants by identity without changing access",async()=>{
  api.management.mockResolvedValue({channels:[{channel:"feishu",configured:true,catalog:[
    {id:"lookup",name:"查状态",version:"v1",status:"published",risk:"read_only",visibility:"group"},
    {id:"repair",name:"修复状态",epoch:2,version:"v2",status:"published",risk:"production_write",
      visibility:"group",privatePreview:true,expectedCount:1},
  ],groupAccess:[{chat:"oc_test",grantVersion:1,environment:"test",writes:false,defaults:["lookup"],audit:[],
    users:[{id:"ou_demo1",effective:[]},{id:"ou_demo2",effective:["lookup"]}],denied:{ou_demo1:["lookup"]},
    bindings:{"":[{id:"lookup",version:"v1",epoch:1}],ou_demo2:[{id:"repair",version:"v1",epoch:1,reason:"旧授权已失效"}]}}]}],
    alerts:[]});
  api.managementChats.mockResolvedValue({chats:[{id:"oc_test",name:"演练群"}]});
  api.managementMembers.mockResolvedValue({members:[{id:"ou_demo1",name:"同名"},{id:"ou_demo2",name:"同名"}]});
  await act(async()=>root.render(<CollaborationPage navigate={vi.fn()}/>));
  await click("演练群");
  expect(host.textContent).toContain("个人拒绝优先");
  expect(host.textContent).toContain("个人追加");
  expect(host.textContent).toContain("旧授权已失效");
  const filter=host.querySelector<HTMLInputElement>('[aria-label="查成员权限"]')!;
  await act(async()=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(filter,"ou_demo1");
    filter.dispatchEvent(new Event("input",{bubbles:true}));
  });
  expect(host.textContent).not.toContain("旧授权已失效");
  await click("能力目录");
  expect(host.querySelector(".co-cap")?.textContent).toContain("1 个群已生效");
  expect(host.textContent).toContain("授权未生效，查看原因");
  await click("修复状态");
  expect(host.textContent).toContain("预期影响 1 条");
  expect(host.textContent).toContain("当前 v2");
  expect(api.request).not.toHaveBeenCalled();
});

it("discloses a blocked binding even when another group has an effective grant",async()=>{
  api.management.mockResolvedValue({channels:[{channel:"feishu",configured:true,catalog:[
    {id:"lookup",name:"查状态",status:"published",version:"v2",risk:"read_only",visibility:"group"},
  ],groupAccess:[
    {chat:"oc_enabled",grantVersion:1,environment:"test",writes:false,defaults:["lookup"],users:[],audit:[]},
    {chat:"oc_stale",grantVersion:2,environment:"test",writes:false,defaults:[],users:[],audit:[],
      bindings:{"":[{id:"lookup",version:"v1",epoch:1,reason:"需要重新审核"}]}},
  ]}],alerts:[]});
  api.managementChats.mockResolvedValue({chats:[]});
  api.managementMembers.mockResolvedValue({members:[]});
  await act(async()=>root.render(<CollaborationPage initial="catalog" navigate={vi.fn()}/>));
  expect(host.querySelector(".co-scope")?.textContent).toContain("1 个群已生效 · 部分授权未生效");
  await click("查状态");
  expect(host.textContent).toContain("需要重新审核");
  expect(api.request).not.toHaveBeenCalled();
});

it("loads linked records on demand, preserves a human closure, and opens exact source sessions",async()=>{
  api.pendingTasks.mockResolvedValue({items:[],total:0,nextOffset:null,issues:[],checkedAt:new Date().toISOString()});
  const common={at:Date.now(),owner:"负责人",execution:"本轮已完成",verification:"已回查",delivery:"回执待核验"};
  api.followups.mockResolvedValue({items:[{ref:"ref",events:[
    {...common,kind:"task",title:"计划",outcome:"继续观察",taskId:"task_demo",attemptId:"attempt_demo",
      sessions:[{sessionId:"source",turnId:"first"},{sessionId:"next",turnId:"second"}]},
    {...common,kind:"alert",title:"演练",outcome:"人工结案",manualClosure:true},
  ]}],total:1,nextOffset:null,issues:[]});
  const onOpenTask=vi.fn(),onOpenSession=vi.fn(async()=>{});
  await act(async()=>root.render(<TaskAttentionPage onOpenSession={onOpenSession} onOpenTask={onOpenTask}/>));
  expect(api.followups).not.toHaveBeenCalled();
  await click("事项跟进");
  expect(host.querySelector("summary")?.textContent).toContain("人工结案");
  expect(host.textContent).toContain("回执待核验");
  await click("打开原始会话"); await click("打开跟进会话"); await click("查看计划与记录");
  expect(onOpenSession.mock.calls).toEqual([["source"],["next"]]);
  expect(onOpenTask).toHaveBeenCalledWith("task_demo","attempt_demo");
  expect(api.request).not.toHaveBeenCalled();
});
