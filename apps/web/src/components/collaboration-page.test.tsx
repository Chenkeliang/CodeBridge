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

async function openAgentGroup(extraTools=0) {
  const base={visibility:"group",status:"published",version:"v2",environments:["test"],phases:["inspect"],risk:"read_only",adapter:"cli"};
  const write={...base,risk:"production_write",privatePreview:true,confirmations:["owner"],adapter:"mcp"};
  api.management.mockResolvedValue({revision:"rev1",alerts:[],channels:[{channel:"feishu",configured:true,
    superAdmin:"ou_owner",collaborationModel:"provider/default",catalog:[
      {...base,id:"lookup",name:"查状态",summary:"核对结果"},
      {...write,id:"repair",name:"修复",summary:"修复状态"},
      {...write,id:"report",name:"提交报告",confirmations:["requester"]},
      {...write,id:"notify",name:"提醒",adapter:"http",privatePreview:false},
      {...write,id:"review",name:"工单确认",messageRequest:true,groupConfirmation:true,requestAccess:true,
        privatePreview:false,confirmations:["owner","requester"]},
      {...write,id:"private",name:"私有",visibility:"owner_private"},
      {...write,id:"prod",name:"生产专用",environments:["production"]},
      {...write,id:"execute",name:"仅执行",phases:["execute"]},
      {...base,id:"old",name:"历史查询",status:"disabled"},
      ...Array.from({length:extraTools},(_,i)=>({...base,id:"tool"+i,name:"查询"+i})),
    ],groupAccess:[{chat:"oc_test",grantVersion:2,environment:"test",writes:false,defaults:["lookup"],audit:[],
      users:[{id:"ou_a",effective:["repair"]},{id:"ou_b",effective:[]}],denied:{ou_c:["repair"]},
      requestableReads:["review"],readLeases:{ou_d:[{capabilityId:"lookup",grantedAt:123,grantedBy:"ou_owner",expiresAt:Date.now()+60000}],ou_a:[{capabilityId:"review",grantedAt:456,grantedBy:"ou_owner",expiresAt:Date.now()+60000}]},
      temporary:[{id:"ou_e",grantedBy:"ou_owner",expiresAt:Date.now()+60000}],
      effectiveRules:{ou_a:{repair:{readOnly:true,confirm:"owner"}}},
      agents:{ou_a:{name:"巡检员",model:"provider/model",tools:[{id:"repair",mode:"owner"},{id:"old",mode:"read"}]},
        ou_b:{name:"空助手",tools:[]}},
      bindings:{ou_d:[{id:"lookup",version:"v2",epoch:1,expiresAt:42,reason:"限时查询已过期"}],ou_a:[{id:"repair",version:"v2",epoch:2,reason:"本群已暂停写入"},{id:"old",version:"v1",epoch:1,reason:"审核范围已变化"}]}}]}]});
  api.managementChats.mockResolvedValue({chats:[{id:"oc_test",name:"演练群"}]});
  api.managementMembers.mockResolvedValue({members:[{id:"ou_owner",name:"负责人"},{id:"ou_a",name:"甲"},
    {id:"ou_b",name:"乙"},{id:"ou_c",name:"丙"},{id:"ou_d",name:"丁"},{id:"ou_e",name:"戊"}]});
  await act(async()=>root.render(<CollaborationPage navigate={vi.fn()}/>));
  await click("演练群");
}
const field=(label:string)=>host.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
const press=async(label:string)=>act(async()=>field(label).click());
const type=async(label:string,value:string)=>act(async()=>{
  const input=field(label);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(input,value);
  input.dispatchEvent(new Event("input",{bubbles:true}));
});

it("shows effective agent scope and reviews replacement, edits and removal with the owner",async()=>{
  await openAgentGroup();
  expect(field("选择 负责人")).toBeNull();
  const row=field("选择 甲").closest(".co-row")!;
  for(const text of ["巡检员","provider/model","已生效","写入暂停","已失效","审核范围已变化"]) expect(row.textContent).toContain(text);
  expect(row.textContent).not.toContain("查状态");
  expect(field("选择 乙").closest(".co-row")!.textContent).toContain("未配置工具");
  await press("编辑 甲 的受限助手");
  expect(field("助手名称").value).toBe("巡检员");
  expect(field("助手模型").value).toBe("provider/model");
  expect(field("核对助手配置").disabled).toBe(true);
  await click("移除不可用工具");
  await press("选择 乙");
  await press("核对助手配置");
  const preview=host.querySelector("dialog")!;
  for(const text of ["甲","乙","覆盖","巡检员","所有者确认","写入暂停"]) expect(preview.textContent).toContain(text);
  await click("取消");
  expect(api.request).not.toHaveBeenCalled();
  await click("移除受限助手");
  expect(host.querySelector("dialog")!.textContent).toContain("恢复群默认");
  await click("发送给所有者");
  expect(api.request).toHaveBeenCalledTimes(1);
  const [path,init]=api.request.mock.calls[0];
  expect(path).toBe("/v1/management/groups/oc_test/propose");
  expect(init.headers).toEqual({"If-Match":"rev1"});
  expect(JSON.parse(init.body)).toEqual({action:"removeAgent",environment:"test",scope:"members",users:["ou_a","ou_b"]});
});

it("separates requester group confirmations from owner-only DMs and read requests",async()=>{
  await openAgentGroup();
  await press("选择 丁");
  await click("受限助手");
  await type("助手名称","工单助手");
  expect(field("选择工具 查状态").disabled).toBe(false);
  expect(host.textContent).toContain("当前为限时只读");
  await press("允许申请额外查询");
  expect(host.textContent).toContain("无权限时可向负责人申请查询");
  await press("选择工具 工单确认");
  expect(host.textContent).toContain("发起人在原群确认");
  expect(host.textContent).toContain("负责人审批走私聊");
  await press("工单确认 · 发起人确认");
  await press("核对助手配置");
  expect(host.querySelector("dialog")?.textContent).toContain("发起人原群确认");
  await click("取消");
  await press("工单确认 · 所有者确认");
  await press("核对助手配置");
  expect(host.querySelector("dialog")?.textContent).toContain("所有者确认");
  expect(api.request).not.toHaveBeenCalled();
});

it("limits tools and approvals to the group catalog, retains personal denials and submits just the selected members",async()=>{
  await openAgentGroup();
  await press("选择 丁");
  await press("选择 丙");
  await click("受限助手");
  expect(host.textContent).toContain("核对结果");
  for(const text of ["CLI","MCP","HTTP","Skill"]) expect(host.textContent).toContain(text);
  for(const name of ["私有","生产专用","仅执行","历史查询"]) expect(field("选择工具 "+name)).toBeNull();
  await type("助手名称","巡检员");
  await press("选择工具 修复");
  expect(field("修复 · 发起人确认")).toBeNull();
  await press("修复 · 所有者确认");
  expect(field("核对助手配置").disabled).toBe(true);
  expect(host.textContent).toContain("丙 已拒绝");
  await press("选择 丙");
  await press("选择 乙");
  await press("选择工具 提醒");
  expect(field("提醒 · 所有者确认")).toBeNull();
  await type("助手模型","bad model");
  expect(field("核对助手配置").disabled).toBe(true);
  await type("助手模型","");
  await press("核对助手配置");
  expect(api.request).not.toHaveBeenCalled();
  await click("发送给所有者");
  expect(JSON.parse(api.request.mock.calls[0][1].body)).toEqual({action:"agent",environment:"test",scope:"members",
    users:["ou_d","ou_b"],agent:{name:"巡检员",tools:[{id:"repair",mode:"owner"},{id:"notify",mode:"read"}]}});
});

it("blocks conflicting temporary grants and enforces member and tool scope while editing",async()=>{
  await openAgentGroup(12);
  await press("选择 乙");
  expect(host.textContent).toContain("所选成员已有受限助手");
  await click("配置受限助手");
  expect(field("核对助手配置").disabled).toBe(true);
  await press("选择工具 提交报告");
  await press("提交报告 · 发起人确认");
  expect(field("提交报告 · 所有者确认")).toBeNull();
  await press("选择 戊");
  expect(host.textContent).toContain("请先到「临时授权」收回权限");
  expect(field("核对助手配置").disabled).toBe(true);
  expect([...host.querySelectorAll("button")].some(button=>button.textContent==="移除受限助手")).toBe(false);
  await press("选择 戊");
  await type("助手名称","不可用!");
  expect(field("核对助手配置").disabled).toBe(true);
  await type("助手名称","审阅");
  for(let i=0;i<11;i++) await press("选择工具 查询"+i);
  expect(field("核对助手配置").disabled).toBe(false);
  expect(field("选择工具 查询11").disabled).toBe(true);
  await press("选择工具 查询0");
  expect(field("选择工具 查询11").disabled).toBe(false);
  await click("全群默认");
  expect(field("核对助手配置")).toBeNull();
  expect(field("选择 乙")).toBeNull();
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

it("separates owner proposals from immediate scoped read revocation",async()=>{
  await openAgentGroup();
  expect(host.textContent).toContain("工单确认 · 限时只读");
  await click("仅私聊");
  await click("发送给所有者");
  expect(JSON.parse(api.request.mock.calls.at(-1)![1].body)).toMatchObject({action:"delivery",accessRequestDelivery:"dm"});
  await press("开启只读提写 工单确认");
  await click("发送给所有者");
  expect(JSON.parse(api.request.mock.calls.at(-1)![1].body)).toMatchObject({action:"ownerWriteRequests",enabled:true,capability:"review"});
  await click("收回限时查询");
  await click("确认执行");
  const [url,init]=api.request.mock.calls.at(-1)!;
  expect(url).toBe("/v1/management/groups/oc_test/revoke-read");
  expect(JSON.parse(init.body)).toMatchObject({user:"ou_d",grantedAt:123,capability:"lookup"});
});

it("opens the rehearsal without reading messages, previews a topic card and resets the local copy",async()=>{
  api.management.mockResolvedValue({revision:"v1",alerts:[],channels:[{channel:"feishu",configured:true,
    connection:{identity:"机器人",appId:"cli_demo"},groupAccess:[]}]});
  api.managementChats.mockResolvedValue({chats:[{id:"oc_room",name:"普通群"}]});
  await act(async()=>root.render(<CollaborationPage navigate={vi.fn()}/>));
  await click("群聊沙盒");
  expect(host.textContent).toContain("路由与授权演练");
  expect(api.request).not.toHaveBeenCalled();
  const select=host.querySelector<HTMLSelectElement>("select")!;
  await act(async()=>{select.value="oc_room";select.dispatchEvent(new Event("change",{bubbles:true}));});
  const nowMs=Date.now(), expires=nowMs+900000;
  const source={id:"om_one",text:"样本",threadId:"omt_a",time:nowMs,user:"甲",userId:"ou_a",attachments:[]};
  api.request.mockResolvedValueOnce({sessionId:"session",revision:"0",expires})
    .mockResolvedValueOnce({revision:"1",expires,nowMs,grants:[],messages:[source],truncated:true});
  await click("读取消息");
  expect(host.textContent).toContain("列表不完整");
  expect(JSON.parse(api.request.mock.calls[0]![1].body)).toEqual({chatId:"oc_room",appId:"cli_demo",hours:1});
  api.request.mockResolvedValueOnce({revision:"2",expires,nowMs,grants:[],view:{route:"apply",
    reason:"缺少授权",messageId:source.id,threadId:source.threadId,requestId:"request",cardId:"card",
    card:{fields:[["群","普通群"]],sections:[["原问题","样本"]],deadline:expires}}});
  await click("检查路由");
  expect(host.textContent).toContain("机主私聊");
  api.request.mockResolvedValueOnce({revision:"3",expires,nowMs,grants:[],wouldResume:true});
  await click("模拟批准");
  expect(JSON.parse(api.request.mock.calls.at(-1)![1].body)).toEqual({action:"approve",scope:"topic",duration:"10h",requestId:"request",cardId:"card"});
  expect(host.textContent).toContain("未启动 Agent");
  api.request.mockResolvedValueOnce({closed:true});
  await click("重置演练");
  expect(host.textContent).not.toContain("样本");
  expect(api.request.mock.calls.every(([route])=>route.startsWith("/v1/management/group-sandbox/sessions"))).toBe(true);
});

it("clears withdrawn rehearsal text and distinguishes a failed read from an empty window",async()=>{
  api.management.mockResolvedValue({revision:"rev",alerts:[],channels:[{channel:"feishu",configured:true,
    connection:{identity:"样本",appId:"cli_demo"},groupAccess:[]}]});
  api.managementChats.mockResolvedValue({chats:[{id:"oc_room",name:"测试群"}]});
  await act(async()=>root.render(<CollaborationPage navigate={vi.fn()}/>));
  await click("群聊沙盒");
  const select=host.querySelector<HTMLSelectElement>("select")!;
  await act(async()=>{select.value="oc_room";select.dispatchEvent(new Event("change",{bubbles:true}));});
  const nowMs=Date.now(), expires=nowMs+900000;
  api.request.mockResolvedValueOnce({sessionId:"session",revision:"0",expires})
    .mockResolvedValueOnce({revision:"1",expires,nowMs,grants:[],messages:[]});
  await click("读取消息");
  expect(host.textContent).toContain("未返回可见的真人消息");
  api.request.mockResolvedValueOnce({revision:"2",expires,nowMs,grants:[],messages:[
    {id:"om_msg",text:"需清除的原文",time:nowMs,user:"甲",userId:"ou_a",attachments:[]}]});
  await click("重新读取");
  expect(host.textContent).toContain("需清除的原文");
  api.request.mockRejectedValueOnce(Object.assign(Error("原消息已变化"),{status:409})).mockResolvedValueOnce({closed:true});
  await click("检查路由");
  expect(host.textContent).not.toContain("需清除的原文");
  expect(host.textContent).toContain("原消息已变化");
  expect(api.request.mock.calls.at(-1)![1].method).toBe("DELETE");
});

it("starts a sandbox without a model and requires explicit consent on each model message",async()=>{
  await openAgentGroup();
  await click("群聊沙盒");
  await click("离线模拟");
  api.request.mockResolvedValue({session:"example",turn:1,events:[{kind:"group",text:"已完成核查"}],submissions:0});
  await click("模拟发送");
  expect(api.request.mock.calls[0]![0]).toBe("/v1/management/group-sandbox");
  expect(JSON.parse(api.request.mock.calls[0]![1].body)).toMatchObject({action:"send",model:false,permission:"self"});
  await click("只查原因");
  await act(async()=>host.querySelector<HTMLInputElement>(".sb-compose input")!.click());
  await click("模拟发送");
  expect(host.querySelector("dialog")?.textContent).toContain("可能产生费用");
  await click("取消");
  expect(api.request).toHaveBeenCalledTimes(1);
  await click("模拟发送");
  await click("发送给模型");
  expect(api.request.mock.calls[1]![1].headers["x-sandbox-model"]).toBe("confirmed");
  await click("重置演练");
  expect(JSON.parse(api.request.mock.calls[2]![1].body).action).toBe("reset");
});

it("runs the offline matrix without forwarding message text, session or model settings",async()=>{
  await openAgentGroup();
  await click("群聊沙盒");
  await click("离线模拟");
  api.request.mockResolvedValueOnce({sources:[],agents:["codex"],warnings:["无技能"]});
  await click("选择本机工具");
  expect(host.textContent).toContain("无技能");
  await act(async()=>host.querySelector<HTMLInputElement>(".sb-compose input")!.click());
  api.request.mockResolvedValueOnce({subject:"示例",rows:[{name:"本人确认",passed:true,actual:"inspect",submissions:0}]});
  await click("一键验收");
  const body=JSON.parse(api.request.mock.calls[1]![1].body);
  expect(body.action).toBe("checks");
  expect(body).not.toHaveProperty("model");
  expect(body).not.toHaveProperty("text");
  expect(host.textContent).toContain("导出验收报告");
});

it("separates replay from the offline sandbox and does not access messages on entry",async()=>{
  await openAgentGroup();
  await click("群聊沙盒");
  await click("真实消息重放");
  expect(host.textContent).toContain("按当前群授权核查");
  expect(field("已纳管群")).toBeTruthy();
  expect(host.textContent).not.toContain("一键验收");
  expect(api.request).not.toHaveBeenCalled();
});
