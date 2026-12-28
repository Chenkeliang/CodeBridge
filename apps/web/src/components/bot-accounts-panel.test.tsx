// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach,beforeEach,expect,it,vi } from "vitest";
import { request } from "@/lib/api";
import { BotAccountsPanel } from "./bot-accounts-panel";

vi.mock("@/lib/api",()=>({request:vi.fn()}));
(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
const mock=vi.mocked(request);
let el:HTMLDivElement,root:Root;
const notify=vi.fn(),dirty=vi.fn(),summary=vi.fn();
const initial={revision:"first",providers:["feishu","telegram","slack","weixin","wecom","dingtalk","discord"],
  accounts:[],agents:[{id:"acp-demo",name:"Demo",directories:["/unit/project"]}]};
const saved={id:"desk",name:"Lab",provider:"wecom",appId:"bot-office",agentId:"acp-demo",cwd:"/unit/project",
  enabled:false,connected:false,bindingStored:false,unknown:0,rejected:0,pending:0};

beforeEach(async()=>{
  vi.useFakeTimers();
  mock.mockReset();
  el=document.createElement("div");
  document.body.appendChild(el);
  root=createRoot(el);
  Object.defineProperty(document,"hidden",{value:false,configurable:true});
});
afterEach(async()=>{
  await act(async()=>root.unmount());
  el.remove();
  vi.clearAllMocks();
  vi.useRealTimers();
});
async function show(result:unknown=initial) {
  mock.mockResolvedValueOnce(result);
  await act(async()=>root.render(<BotAccountsPanel onNotify={notify} onDirty={dirty} onSummary={summary}/>));
}
async function click(text:string,inDialog=false) {
  const target=[...el.querySelectorAll(inDialog?"dialog button":"button")].find(b=>b.textContent?.trim()===text);
  expect(target,"Missing "+text).toBeDefined();
  await act(async()=>{(target as HTMLButtonElement).click();});
}
async function type(...values:string[]) {
  const fields=[...el.querySelectorAll<HTMLInputElement>('input:not([aria-hidden])')];
  await act(async()=>{
    values.forEach((value,i)=>{
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(fields[i],value);
      fields[i].dispatchEvent(new Event("input",{bubbles:true}));
    });
  });
}
const writes=()=>mock.mock.calls.filter(([,init])=>init?.method);
it("keeps the draft off the wire until a single explicit save and never silently connects",async()=>{
  await show();
  expect(el.querySelectorAll('button[aria-label^="添加"]')).toHaveLength(7);
  await click("企业微信");
  await type("Lab","bot-office","private-test");
  expect(el.querySelector('input[type=password]')).not.toBeNull();
  expect(writes()).toHaveLength(0);
  expect(dirty).toHaveBeenCalledWith(true);
  mock.mockResolvedValueOnce({...initial,accounts:[saved]});
  await click("保存机器人");
  expect(writes()).toHaveLength(1);
  const [,init]=writes()[0];
  expect(init?.method).toBe("PUT");
  expect(init?.headers).toEqual({"if-match":"first"});
  expect(JSON.parse(String(init?.body))).toEqual({name:"Lab",provider:"wecom",appId:"bot-office",
    agentId:"acp-demo",cwd:"/unit/project",credential:"private-test"});
  expect(el.innerHTML).not.toContain("private-test");
  expect(el.textContent).toContain("已暂停");
  await click("启用连接");
  expect(el.querySelector("dialog")?.textContent).toContain("Lab");
  await click("取消",true);
  expect(writes()).toHaveLength(1);
});

it("renders only a local QR and saves an opaque confirmed handle instead of receiving or sending a token",async()=>{
  await show();
  await click("微信");
  await type("Weixin");
  expect(el.querySelector('input[type=password]')).toBeNull();
  expect(writes()).toHaveLength(0);
  let complete!:(value:unknown)=>void;
  mock.mockResolvedValueOnce({loginId:"key1",qr:"fixture-qr",until:Date.now()+60_000})
    .mockImplementationOnce(()=>new Promise(resolve=>{complete=resolve;}));
  await click("获取微信二维码");
  expect(el.querySelectorAll("img")).toHaveLength(0);
  expect(el.querySelector("svg title")?.textContent).toBe("微信机器人授权二维码");
  await act(async()=>complete({status:"verified",appId:"unit@im.bot"}));
  expect(el.textContent).toContain("微信已授权");
  expect(el.querySelector("svg title")).toBeNull();
  mock.mockResolvedValue({...initial,accounts:[]});
  await click("保存机器人");
  const [,init]=writes().find(([,i])=>i?.method==="PUT")!;
  expect(JSON.parse(String(init?.body))).toEqual({agentId:"acp-demo",appId:"unit@im.bot",cwd:"/unit/project",
    name:"Weixin",provider:"weixin",loginId:"key1"});
  expect(writes().filter(([url])=>url.endsWith("weixin-cancel"))).toHaveLength(0);
});
it("submits Enter only to the Weixin verification step, cancels failed logins and blocks stale saves",async()=>{
  await show();
  await click("微信");
  await type("Weixin");
  mock.mockResolvedValueOnce({loginId:"code-flow",qr:"local",until:Date.now()+10000})
    .mockResolvedValueOnce({status:"pin"}).mockResolvedValueOnce({status:"unsupported"}).mockResolvedValue({});
  await click("获取微信二维码");
  await type("Weixin","1234");
  const field=el.querySelector<HTMLInputElement>('input[type="password"]')!;
  const event=new KeyboardEvent("keydown",{bubbles:true,key:"Enter",cancelable:true});
  await act(async()=>{field.dispatchEvent(event);});
  expect(event.defaultPrevented).toBe(true);
  expect(writes().map(([url])=>url.split("/").at(-1))).toEqual([
    "weixin-qr","weixin-status","weixin-status","weixin-cancel",
  ]);
  expect(JSON.parse(String(writes()[2][1]?.body))).toEqual({loginId:"code-flow",pin:"1234"});
  expect(el.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(true);
  expect(el.innerHTML).not.toContain("1234");
});

it("requires explicit confirmation of a named account and its exact candidate",async()=>{
  const candidate={id:"issued",user:"owner",dm:"original",name:"Operator",expiresAt:Date.now()+100000};
  const connected={...saved,enabled:true,installationVerified:true,connected:true};
  await show({...initial,accounts:[{...connected,candidate}]});
  await click("核对并绑定");
  expect(writes()).toHaveLength(0);
  const dialog=el.querySelector("dialog")!.textContent;
  expect(dialog).toContain("owner");
  expect(dialog).toContain("Lab");
  expect(dialog).toContain("/unit/project");
  mock.mockResolvedValueOnce({...initial,accounts:[{...connected,paired:candidate,bindingStored:true}]});
  await click("确认本人配对",true);
  expect(writes()[0][0]).toBe("/v1/management/bots/desk/confirm");
  expect(JSON.parse(String(writes()[0][1]?.body))).toEqual({candidateId:"issued"});
  expect(el.textContent).toContain("解除绑定");
});

it("retains failed status and does not offer removal when receipt is unknown",async()=>{
  await show({...initial,accounts:[{...saved,unknown:1}]});
  expect(el.textContent).toContain("不会自动重发");
  expect([...el.querySelectorAll("button")].find(b=>b.textContent==="移除")?.disabled).toBe(true);
});
