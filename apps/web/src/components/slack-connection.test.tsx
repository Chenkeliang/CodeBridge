// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { request } from "@/lib/api";
import { SlackConnection } from "./slack-connection";

vi.mock("@/lib/api",()=>({request:vi.fn()}));
(globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
let root:Root, el:HTMLDivElement;
const url="/v1/management/connections/slack";
const initial={
  revision:"version-1",configured:false,enabled:false,connected:false,applying:false,
  environmentManaged:false,bindingStored:false,pending:0,rejected:0,unknown:0,
  agents:[{id:"sample",name:"Example ACP",directories:["/sample/project"]}],
};
const saved={...initial,configured:true,revision:"version-2",app:"A123",bot:"B123",team:"T123",agentId:"sample",cwd:"/sample/project"};
const online={...saved,enabled:true,connected:true,installationVerified:true};
const peer={name:"Example User",user:"U123",dm:"D123"};
const paired={...online,bindingStored:true,paired:peer};
const mock=vi.mocked(request);
const onNotify=vi.fn(), onSaved=vi.fn(async()=>{}), onDirty=vi.fn();
const credentials=["A123","xapp-"+"sample","xoxb-"+"sample"];

beforeEach(()=>{
  vi.resetAllMocks();
  onSaved.mockResolvedValue(undefined);
  vi.useFakeTimers();
  vi.spyOn(document,"hidden","get").mockReturnValue(false);
  el=document.createElement("div");
  document.body.append(el);
  root=createRoot(el);
});
afterEach(async()=>{
  await act(async()=>root.unmount());
  el.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
async function show() {
  await act(async()=>root.render(<SlackConnection onDirty={onDirty} onSaved={onSaved} onNotify={onNotify}/>));
}
function find(label:string) {
  return [...el.querySelectorAll("button")].find(node=>node.textContent?.trim()===label);
}
async function click(label:string) {
  const target=find(label);
  expect(target,`Missing button ${label}`).toBeDefined();
  await act(async()=>target!.click());
}
function inputs() {return [...el.querySelectorAll<HTMLInputElement>('input:not([aria-hidden])')];}
async function typeCredentials() {
  const fields=inputs();
  expect(fields).toHaveLength(3);
  await act(async()=>{
    fields.forEach((node,i)=>{
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(node,credentials[i]);
      node.dispatchEvent(new Event("input",{bubbles:true}));
    });
  });
}
const tick=(ms:number)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms);});
const writes=()=>mock.mock.calls.filter(([,init])=>init?.method);

describe("Slack connection controls",()=>{
  it("shows an explicit retry when the status is unavailable and never sends a write on mount",async()=>{
    mock.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(initial);
    await show();
    expect(el.querySelector('[role="alert"]')?.textContent).toContain("未能读取");
    await click("重新读取");
    expect(find("验证并保存")?.disabled).toBe(true);
    expect(el.querySelectorAll('[role="combobox"]')).toHaveLength(2);
    expect(el.querySelector("select:not([aria-hidden])")).toBeNull();
    expect(writes()).toEqual([]);
  });

  it("tests without saving, sends If-Match on save and clears credentials before applying separately",async()=>{
    mock.mockResolvedValue(initial);
    await show();
    await typeCredentials();
    expect(onDirty).toHaveBeenLastCalledWith(true);
    mock.mockResolvedValueOnce({identity:"T123 / B123"});
    await click("仅验证机器人");
    expect(onSaved).not.toHaveBeenCalled();
    expect(el.textContent).toContain("本次未保存");
    expect(find("验证并保存")?.disabled).toBe(false);
    expect(inputs().slice(1).every(f=>f.type==="password")).toBe(true);
    mock.mockResolvedValueOnce({}).mockResolvedValue(saved);
    await click("验证并保存");
    const [path,req]=writes()[1];
    expect(path).toBe(url);
    expect(req).toMatchObject({method:"PUT",headers:{"If-Match":"version-1"}});
    expect(JSON.parse(String(req!.body))).toEqual({
      appId:"A123",appToken:credentials[1],botToken:credentials[2],agentId:"sample",cwd:"/sample/project",
    });
    expect(onDirty).toHaveBeenLastCalledWith(false);
    expect(onSaved).toHaveBeenCalledOnce();
    expect(writes()).toHaveLength(2);
    await click("修改配置");
    expect(inputs().slice(1).map(f=>f.value)).toEqual(["",""]);
    await click("取消修改");
    await click("启用连接");
    expect(writes()).toHaveLength(2);
    expect(el.querySelector("dialog")?.textContent).toContain("/sample/project");
    mock.mockResolvedValueOnce({}).mockResolvedValue(online);
    await click("确认启用");
    expect(writes()[2]).toEqual([url+"/apply",expect.objectContaining({method:"POST",headers:{"If-Match":"version-2"}})]);
    expect(find("生成配对码")).toBeDefined();
  });

  it("keeps a dirty draft on a stale revision, never overwrites it from polling and asks before discarding",async()=>{
    mock.mockResolvedValue(initial);
    await show();
    await typeCredentials();
    mock.mockRejectedValueOnce(Object.assign(new Error("conflict"),{status:409}));
    await click("验证并保存");
    await tick(12_000);
    expect(mock).toHaveBeenCalledTimes(2);
    expect(inputs().map(node=>node.value)).toEqual(credentials);
    expect(el.querySelector('[role="alert"]')?.textContent).toContain("输入已保留");
    await click("刷新连接状态");
    await click("取消");
    expect(inputs().map(node=>node.value)).toEqual(credentials);
    await click("刷新连接状态");
    await click("放弃并刷新");
    expect(inputs().slice(1).map(node=>node.value)).toEqual(["",""]);
    expect(onDirty).toHaveBeenLastCalledWith(false);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("replaces the one-time code with the verified identity, requiring a local confirmation before binding",async()=>{
    mock.mockResolvedValue(online);
    await show();
    const expiresAt=Date.now()+300_000;
    mock.mockResolvedValueOnce({code:"CB-PAIR-sample",expiresAt});
    await click("生成配对码");
    expect(el.querySelector("code")?.textContent).toBe("CB-PAIR-sample");
    mock.mockResolvedValue({...online,candidate:{...peer,id:"one-time",expiresAt}});
    await tick(2100);
    expect(el.querySelector("code")).toBeNull();
    expect(el.textContent).toContain(peer.name);
    expect(writes()).toHaveLength(1);
    await click("核对并绑定");
    const detail=el.querySelector("dialog")?.textContent;
    for (const part of ["T123","D123","U123","/sample/project","登录态"]) expect(detail).toContain(part);
    await click("取消");
    expect(writes()).toHaveLength(1);
    await click("核对并绑定");
    mock.mockResolvedValueOnce({}).mockResolvedValue(paired);
    await click("确认绑定本人");
    expect(writes()[1][0]).toBe(url+"/confirm");
    expect(JSON.parse(String(writes()[1][1]?.body))).toEqual({candidateId:"one-time"});
    expect(find("解除绑定")).toBeDefined();
    expect(JSON.stringify(onNotify.mock.calls)).not.toContain("CB-PAIR");
  });

  it("expires the pairing challenge locally even in a background tab",async()=>{
    mock.mockResolvedValue(online);
    await show();
    mock.mockResolvedValueOnce({code:"CB-PAIR-short",expiresAt:Date.now()+500});
    await click("生成配对码");
    await tick(600);
    expect(el.querySelector("code")).toBeNull();
    expect(el.textContent).toContain("配对已过期");
    expect(writes()).toHaveLength(1);
  });

  it("keeps environment credentials read-only and distinguishes pause from explicit revocation",async()=>{
    const env={...paired,environmentManaged:true,unknown:1};
    mock.mockResolvedValue(env);
    await show();
    expect(el.textContent).toContain("待核实");
    expect(find("修改配置")).toBeUndefined();
    await click("暂停连接");
    await click("取消");
    expect(writes()).toEqual([]);
    await click("暂停连接");
    mock.mockResolvedValueOnce({}).mockResolvedValue({...env,connected:false,enabled:false,paired:undefined});
    await click("确认暂停");
    expect(writes()[0][0]).toBe(url+"/pause");
    expect(find("解除绑定")).toBeDefined();
    expect(find("修改配置")).toBeUndefined();
    await click("解除绑定");
    expect(el.querySelector("dialog")?.textContent).toContain("不会自动撤销");
    await click("确认解除");
    expect(writes()[1][0]).toBe(url+"/revoke");
  });

  it("requires a separate revoke before changing the paired Agent, launch revision or project",async()=>{
    const paused={...saved,bindingStored:true};
    mock.mockResolvedValue(paused);
    await show();
    await click("修改配置");
    expect([...el.querySelectorAll<HTMLButtonElement>('[role="combobox"]')].every(control=>control.disabled)).toBe(true);
    expect(el.textContent).toContain("请先单独解除");
    mock.mockResolvedValue({...paused,revisionChanged:true});
    await click("取消修改");
    expect(find("启用连接")?.disabled).toBe(true);
    expect(find("修改配置")?.disabled).toBe(true);
    expect(find("解除绑定")?.disabled).toBe(false);
    expect(writes()).toHaveLength(0);
  });

  it("resists accidental duplicate saves and doesn't leak tokens in errors",async()=>{
    mock.mockResolvedValue(initial);
    await show();
    await typeCredentials();
    let reject!:(reason:Error)=>void;
    mock.mockImplementationOnce(()=>new Promise((_,fail)=>{reject=fail;}));
    await act(async()=>{
      const form=el.querySelector("form")!;
      form.dispatchEvent(new Event("submit",{bubbles:true,cancelable:true}));
      form.dispatchEvent(new Event("submit",{bubbles:true,cancelable:true}));
    });
    expect(writes()).toHaveLength(1);
    await act(async()=>reject(Error("失败 "+credentials[1])));
    expect(el.textContent).not.toContain(credentials[1]);
    expect(el.textContent).toContain("未能核实");
    expect(onSaved).not.toHaveBeenCalled();
  });
});
