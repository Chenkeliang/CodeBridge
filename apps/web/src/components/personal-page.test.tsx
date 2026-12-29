// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { PersonalItem, PersonalSnapshot } from "@codebridge/core";
import { request } from "@/lib/api";
import PersonalPage from "./personal-page";

vi.mock("@/lib/api",()=>({request:vi.fn(),api:{providers:vi.fn(async()=>({}))}}));
(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;

const rootNode = document.createElement("div");
const question: PersonalItem = {
  id:"a".repeat(64),revision:1,status:"open",kind:"mention",from:"提问人",
  text:"评审是什么时间？",title:"测试项目",reason:"待核实上下文",time:Date.now(),canReply:true,
};
const draft = {...question,status:"review" as const,draft:"评审在下午三点。",evidence:["下午三点"],revision:2};
function snapshot(items:PersonalItem[]):PersonalSnapshot {
  return {ownerConfigured:true,items,syncing:false,revision:"fixture",settings:{
    enabled:true,model:"local/demo",lookbackHours:24,intervalMinutes:0,checkReplies:false,
    includeDocuments:true,includeTasks:true,aliases:[],watchDocuments:[],
  }};
}
const button = (text:string)=>[...rootNode.querySelectorAll("button")].find(el=>el.textContent?.includes(text))!;
const click = async (text:string)=>act(async()=>{button(text).click();});
const planned = () => vi.mocked(request).mockResolvedValueOnce({
  context:[{from:question.from,mine:false,text:question.text,time:question.time}],
  item:draft,approval:{canSend:true,account:"本人",model:"local/demo",expiresAt:Date.now()+300_000,token:"test-approval"},
});
let root:ReturnType<typeof createRoot>;
async function open(items:PersonalItem[]) {
  document.body.append(rootNode);
  root=createRoot(rootNode);
  const dirty=vi.fn();
  vi.mocked(request).mockResolvedValueOnce(snapshot(items));
  await act(async()=>{root.render(<PersonalPage onDirty={dirty} onInbox={vi.fn()} onDue={vi.fn()}/>);});
  return dirty;
}
afterEach(async()=>{
  await act(async()=>root.unmount());
  rootNode.remove();
  vi.resetAllMocks();
});

it("directs a delegated decision to the existing thread without a second send path",async()=>{
  const reason="等待你批准查询。请在原群打开权限申请卡。";
  await open([{...question,delegated:true,canReply:false,reason,link:"https://applink.feishu.cn/client/chat/open?openChatId=oc_example"}]);
  await click(question.title);
  expect(rootNode.querySelector(".pa-summary")?.textContent).toContain(reason);
  expect(rootNode.querySelector(".pa-meta a")?.textContent).toContain("查看原话题");
  expect(button("帮我拟回复")).toBeUndefined();
  expect(button("审核并发送")).toBeUndefined();
});

it("shows inbox placeholders on first read and exposes no sync or send action while loading",async()=>{
  document.body.append(rootNode);
  root=createRoot(rootNode);
  let release!:(result:PersonalSnapshot)=>void;
  vi.mocked(request).mockReturnValueOnce(new Promise(resolve=>{release=resolve;}));
  await act(async()=>root.render(<PersonalPage onDirty={vi.fn()} onInbox={vi.fn()} onDue={vi.fn()}/>));
  expect(rootNode.querySelectorAll(".pa-loading .pa-list .pa-item")).toHaveLength(3);
  expect(rootNode.querySelector('[role="status"]')?.textContent).toContain("正在读取个人事项");
  expect(rootNode.textContent).not.toContain("正在读取会话");
  expect(rootNode.textContent).not.toContain("同步飞书");
  await act(async()=>release(snapshot([question])));
  expect(rootNode.querySelector(".pa-loading")).toBeNull();
  expect(rootNode.textContent).toContain(question.title);
  expect(request).toHaveBeenCalledTimes(1);
});

it("shows a draft without a send control when scope is absent",async()=>{
  await open([question]);
  await click(question.title);
  vi.mocked(request).mockResolvedValueOnce({context:[],item:draft,approval:{
    token:"",account:"本人",canSend:false,model:"local/demo",expiresAt:Date.now()+300000}});
  await click("帮我拟回复");
  expect(button("审核并发送")).toBeUndefined();
  expect(rootNode.textContent).toContain("在原会话自行回复");
});
it("never treats review or editing as delivery and requires an explicit confirmation of the exact draft",async()=>{
  await open([question]);
  await click(question.title);
  planned();
  await click("帮我拟回复");
  expect(button("审核并发送").disabled).toBe(true);
  expect(rootNode.querySelector(".pa-thread")).toBeNull();
  await act(async()=>rootNode.querySelector<HTMLInputElement>(".pa-approval input")!.click());
  await click("审核并发送");
  expect(rootNode.querySelector("dialog")?.textContent).toContain(draft.draft);
  await click("返回修改");
  expect(request).toHaveBeenCalledTimes(2);
  await act(async()=>{
    const area=rootNode.querySelector<HTMLTextAreaElement>('[aria-label="回复草稿"]')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value")!.set!.call(area,"有变化。");
    area.dispatchEvent(new Event("input",{bubbles:true}));
  });
  expect(button("审核并发送")).toBeUndefined();
  expect(button("核验这条回复")).toBeTruthy();
  expect(request).toHaveBeenCalledTimes(2);
});

it("sends the reviewed target once and renders an unknown outcome with only a receipt check",async()=>{
  await open([question]);
  await click(question.title);
  planned();
  await click("帮我拟回复");
  await act(async()=>rootNode.querySelector<HTMLInputElement>(".pa-approval input")!.click());
  await click("审核并发送");
  vi.mocked(request).mockResolvedValueOnce({...draft,status:"unknown",reason:"待查证",revision:4});
  await click("确认发送到飞书");
  expect(JSON.parse(String(vi.mocked(request).mock.calls.at(-1)![1]!.body))).toEqual({
    action:"send",id:draft.id,revision:2,token:"test-approval",text:draft.draft,
  });
  expect(request).toHaveBeenCalledTimes(3);
  expect(button("核对发送回执")).toBeTruthy();
  expect(button("帮我拟回复")).toBeUndefined();
  expect(button("审核并发送")).toBeUndefined();
});

it("keeps possible replies out of the composer and an old server draft has no reusable approval",async()=>{
  await open([draft,{...question,id:"b".repeat(64),title:"可能已答复",status:"review",possibleReply:true}]);
  await click("待审核");
  await click("可能已答复");
  expect(button("仍需回复")).toBeTruthy();
  expect(button("帮我拟回复")).toBeUndefined();
  await click(question.title);
  expect(button("核验这条回复")).toBeTruthy();
  expect(button("审核并发送")).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(1);
});

it("keeps the owner's follow-ups out of the send path and opens the associated item on request",async()=>{
  const linked={...question,id:"b".repeat(64),title:"其他提问",status:"waiting" as const};
  await open([{...question,status:"following",nextCheck:Date.now()+3600000,related:1,relatedIds:[linked.id]},linked]);
  await click("跟进");
  await click(question.title);
  expect(button("确认结束")).toBeTruthy();
  expect(button("帮我拟回复")).toBeUndefined();
  expect(rootNode.textContent).toContain("期间不会代你回复");
  await act(async()=>rootNode.querySelector<HTMLButtonElement>(".pa-related")!.click());
  expect(rootNode.querySelector(".pa-reading h2")!.textContent).toBe(linked.title);
  expect(request).toHaveBeenCalledTimes(1);
});

it("shows the source of a verified application reply and never offers to resend",async()=>{
  await open([{...draft,status:"sent",deliveryAs:"app",findings:[{name:"状态核查",text:"结果正常",at:Date.now(),verified:true}]}]);
  await click("已处理");
  await click(question.title);
  expect(rootNode.textContent).toContain("机器人以应用身份答复");
  expect(rootNode.textContent).toContain("状态核查");
  expect(button("帮我拟回复")).toBeUndefined();
  expect(button("审核并发送")).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(1);
});

it("shows private business approval separately and never exposes a workbench execute command",async()=>{
  const item:PersonalItem={...question,status:"review",operation:{name:"创建单据",state:"pending",
    environment:"test",expectedCount:1,expires:Date.now()+60000}};
  await open([item]);
  await click("待审核");await click(item.title);
  expect(rootNode.textContent).toContain("预计影响 1 项");
  expect(button("确认执行")).toBeUndefined();
  expect(button("帮我拟回复")).toBeUndefined();
  await click("发到本人私聊核对");
  expect(request).toHaveBeenCalledTimes(1);
  vi.mocked(request).mockResolvedValueOnce(snapshot([{...item,cardStatus:"sent"}]));
  await click("发送预览");
  expect(JSON.parse(String(vi.mocked(request).mock.calls.at(-1)?.[1]?.body))).toEqual({action:"operationCard",id:item.id,revision:item.revision});
  expect(rootNode.textContent).toContain("请在飞书私聊确认");
});
it("only offers verification of an unknown submission and no writable shortcut",async()=>{
  const item:PersonalItem={...question,status:"review",operation:{name:"创建单据",state:"unknown",
    environment:"test",expectedCount:1,expires:Date.now()-5000}};
  await open([item]);await click("待审核");await click(item.title);
  expect(button("发到本人私聊核对")).toBeUndefined();
  expect(button("重新打开")).toBeUndefined();
  expect(button("帮我拟回复")).toBeUndefined();
  vi.mocked(request).mockResolvedValueOnce(snapshot([item]));
  await click("只读查证结果");
  expect(JSON.parse(String(vi.mocked(request).mock.calls.at(-1)?.[1]?.body)).action).toBe("verifyOperation");
});
it("shows a pending promise and a delegated investigation separately",async()=>{
  await open([{...question,status:"following",monitoring:true,nextCheck:Date.now()+60_000,
    lastReply:{text:"有进展再回复。",as:"user",at:Date.now()}},
    {...question,id:"c".repeat(64),title:"原群调查",delegated:true,status:"watching"}]);
  await click("跟进");await click(question.title);
  expect(rootNode.textContent).toContain("下次只读复查");
  expect(rootNode.textContent).toContain("有进展再回复");
  await click("原群调查");
  expect(button("帮我拟回复")).toBeUndefined();
  expect(button("收起本机提醒")).toBeTruthy();
});
