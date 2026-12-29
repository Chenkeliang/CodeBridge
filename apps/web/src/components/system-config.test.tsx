// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setRuntimeToken } from "@/lib/api";
import { SystemConfig } from "./system-config";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
function snapshot() {
  return {
    revision: "example-1",
    settings: {
      runnerHost: {
        maxConcurrentRuns: 4, acpPromptTimeoutMs: 21600000, acpSessionPool: true,
        acpNoOutputTimeoutMs: 600000, acpStallTimeoutMs: 1800000, acpSessionIdleMs: 600000,
        acpSessionPoolMax: 4, acpDrainBackgroundWork: true, acpPostStopProbeMs: 8000,
        acpPostStopQuietMs: 75000, acpPostStopMaxMs: 1200000,
      },
      session: { maxQueuedTurns: 100, autoRotate: { enabled: true, idleHours: 12 } },
      feishu: { respondToMentionAll: false }, telegram: null, alertMonitor: null,
      backends: { codex: { model: "", effort: "", strictModel: false } }, workspaces: { default: "" },
    },
    restartRequired: [] as string[],
    maintenance: {
      bridgePort: 19790, webEnabled: true, webStaticDirectoryConfigured: false,
      runnerListen: "127.0.0.1:19789", runnerLocal: true, runnerTokenSource: "env",
      acpPermissionPolicy: "prompt_deny", workspaceOptions: [], ownerConfigured: true,
      projectCatalogConfigured: false, mcpServerCount: 0, environmentManaged: ["RUNNER_TOKEN"],
      backendTypes: {codex:"codex"}, notes: [],
    },
  };
}
const send = vi.fn<typeof fetch>();
const respond = (data: unknown, status = 200) => send.mockResolvedValueOnce(Response.json(data, { status }));
const mount = async () => { await act(async () => root.render(<SystemConfig/>)); };
const button = (s: string) => [...container.querySelectorAll("button")].find(node=>node.textContent?.includes(s))!;
const field = (label: string) => container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
async function click(label: string) { await act(async () => button(label).click()); }
async function fill(label: string, value: string) {
  const input = field(label);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(input,value);
    input.dispatchEvent(new Event("input",{bubbles:true}));
  });
}
beforeEach(()=>{
  send.mockReset();
  vi.stubGlobal("fetch",send);
  setRuntimeToken("example-token");
  container=document.createElement("div");
  document.body.appendChild(container);
  root=createRoot(container);
});
afterEach(async()=>{
  await act(async()=>root.unmount());
  container.remove();
  setRuntimeToken("");
  vi.unstubAllGlobals();
});

describe("system configuration",()=>{
  it("previews private messages locally and preserves unchanged channel and automation defaults",async()=>{
    const data=snapshot();
    const settings={...data.settings,
      interaction:{verbosity:"inherit",thinking:"inherit",tools:"inherit",footer:"standard",questions:false,progress:"inherit",checkMissed:false},
      contextRetrieval:{enabled:false,scope:"related",strategy:"smart",warningPercent:80,autoCompact:false},
      automation:{enabled:true,maxConcurrent:0,reserveInteractive:0,failureThreshold:3,progressCard:false},
    };
    respond({...data,settings});
    await mount();
    await click("消息与交互");
    const sample=()=>container.querySelector('[aria-label="飞书私聊预览"]')!.textContent;
    expect(sample()).toContain("本轮回复已结束");
    expect(sample()).not.toContain("接下来查看");
    await click("详细");
    expect(sample()).toContain("8 项");
    await click("隐藏");
    expect(sample()).not.toContain("本轮回复已结束");
    const toggle=async(label:string)=>act(async()=>container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="'+label+'"]')!.click());
    await toggle("选项问答");
    expect(sample()).toContain("接下来查看");
    await click("上下文检索");
    await click("当前会话");
    await fill("容量提醒阈值","49");
    expect(button("核对变更").disabled).toBe(true);
    await fill("容量提醒阈值","80");
    await click("自动化调度");
    await fill("后台并发上限","2");
    expect(send).toHaveBeenCalledTimes(1);
    const patch={interaction:{verbosity:"detailed",footer:"hidden",questions:true},contextRetrieval:{scope:"session"},automation:{maxConcurrent:2}};
    respond({...data,settings:{...settings,interaction:{...settings.interaction,...patch.interaction},
      contextRetrieval:{...settings.contextRetrieval,...patch.contextRetrieval},automation:{...settings.automation,...patch.automation}}});
    await click("核对变更");
    expect(JSON.parse(send.mock.calls[1][1]?.body as string)).toEqual(patch);
    expect(container.textContent).toContain("新值 · 详细");
    expect(container.textContent).toContain("原值 · 关联会话");
  });

  it("keeps legacy snapshots editable without advertising absent settings as active",async()=>{
    respond(snapshot());
    await mount();
    await click("自动化调度");
    expect(container.textContent).toContain("当前 Bridge 尚未提供");
    await click("消息与交互");
    expect(container.querySelector('[aria-label="飞书私聊预览"]')).toBeNull();
    expect(container.querySelector('[aria-label="飞书响应 @所有人"]')).not.toBeNull();
  });

  it("moves focus across horizontal groups and keeps edits while navigating",async()=>{
    respond(snapshot());
    await mount();
    const list=container.querySelector('[role="tablist"]')!;
    expect(list.getAttribute("aria-orientation")).toBe("horizontal");
    const selected=()=>list.querySelector<HTMLButtonElement>('[aria-selected=true]')!;
    const press=async(key:string)=>{
      await act(async()=>{selected().dispatchEvent(new KeyboardEvent("keydown",{key,bubbles:true}));});
      expect(document.activeElement).toBe(selected());
      expect(list.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
      expect(container.querySelector('[role="tabpanel"]')?.getAttribute("aria-labelledby")).toBe(selected().id);
    };
    await fill("排队上限","18");
    await press("ArrowRight");
    expect(selected().getAttribute("aria-label")).toBe("执行与并发");
    await press("End");
    expect(selected().getAttribute("aria-label")).toBe("主机与安全");
    await press("ArrowRight");
    expect(field("排队上限").value).toBe("18");
    await press("ArrowLeft");
    await press("Home");
    expect(selected().getAttribute("aria-label")).toBe("会话与工作区");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps edits and reports unsaved counts through the compact group selector",async()=>{
    respond(snapshot());
    await mount();
    const previous=Object.getOwnPropertyDescriptor(HTMLElement.prototype,"scrollIntoView");
    Object.defineProperty(HTMLElement.prototype,"scrollIntoView",{configurable:true,value:vi.fn()});
    const picker=()=>container.querySelector<HTMLButtonElement>('[aria-label="切换配置分组"]')!;
    const choose=async(label:string)=>{
      await act(async()=>{picker().dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));});
      const target=[...document.querySelectorAll<HTMLElement>('[role="option"]')].find(el=>el.textContent?.includes(label))!;
      expect(target,label).toBeDefined();
      await act(async()=>{target.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));});
    };
    try {
      await fill("排队上限","18");
      await choose("执行与并发");
      expect(picker().textContent).toBe("执行与并发");
      await choose("1 项未保存");
      expect(picker().textContent).toBe("会话与工作区");
      expect(field("排队上限").value).toBe("18");
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      if(previous) Object.defineProperty(HTMLElement.prototype,"scrollIntoView",previous);
      else Reflect.deleteProperty(HTMLElement.prototype,"scrollIntoView");
    }
  });

  it("marks the modified field, section and review bar while keeping the saved summary intact",async()=>{
    respond(snapshot());
    await mount();
    expect(button("会话与工作区").textContent).toContain("队列上限 100 条");
    await fill("排队上限","27");
    expect(field("排队上限").closest(".sys-field")?.getAttribute("data-changed")).toBe("true");
    expect(button("会话与工作区").getAttribute("data-changed")).toBe("true");
    expect(button("会话与工作区").textContent).toContain("队列上限 100 条");
    expect(container.querySelector(".sys-bar")?.textContent).toContain("1 项变更");
    await click("还原");
    expect(button("会话与工作区").getAttribute("data-changed")).toBe("false");
    expect(container.querySelector(".sys-bar")).toBeNull();
  });

  it("previews only modified fields and saves with the reviewed revision",async()=>{
    respond(snapshot());
    await mount();
    expect(send.mock.calls[0][0]).toBe("/v1/management/system");
    expect((send.mock.calls[0][1]?.headers as Headers).get("Authorization")).toBe("Bearer example-token");
    await click("执行与并发");
    expect(field("后台等待上限")).toBeNull();
    expect(field("单轮最长运行时间").value).toBe("6");
    await fill("单轮最长运行时间","4");
    await click("会话与工作区");
    await fill("排队上限","200");
    const next=snapshot();
    next.restartRequired=["bridge","runner"];
    next.settings.runnerHost.acpPromptTimeoutMs=14400000;
    next.settings.session.maxQueuedTurns=200;
    respond(next);
    await click("核对变更");
    expect(container.textContent).toContain("重启 Bridge 和 Runner");
    expect(send.mock.calls[1][0]).toBe("/v1/management/system/validate");
    expect(send.mock.calls[1][1]?.method).toBe("POST");
    const body=send.mock.calls[1][1]?.body as string;
    expect(JSON.parse(body)).toEqual({runnerHost:{acpPromptTimeoutMs:14400000},session:{maxQueuedTurns:200}});
    respond({...next,revision:"example-2"});
    await click("确认保存");
    expect(send.mock.calls[2][1]?.body).toBe(body);
    expect(send.mock.calls[2][1]?.method).toBe("PATCH");
    expect((send.mock.calls[2][1]?.headers as Headers).get("If-Match")).toBe("example-1");
    expect(container.textContent).toContain("配置已保存");
    expect(field("排队上限").value).toBe("200");
  });

  it("retains a conflicting draft and requires fresh validation after rebasing",async()=>{
    respond(snapshot());
    await mount();
    await fill("排队上限","12");
    const newer=snapshot();
    newer.revision="example-2";
    newer.settings.session.maxQueuedTurns=24;
    respond({error:"management_revision_conflict",message:"refresh"},409);
    respond(newer);
    await click("核对变更");
    expect(container.textContent).toContain("最新 · 24 条");
    expect(container.textContent).toContain("草稿 · 12 条");
    await click("保留草稿");
    expect(field("排队上限").value).toBe("12");
    expect(button("确认保存")).toBeUndefined();
    respond(newer);
    await click("核对变更");
    expect((send.mock.calls[3][1]?.headers as Headers).get("If-Match")).toBe("example-2");
  });

  it("shows the Bridge release separately from the saved Web startup preference", async () => {
    const data = snapshot();
    respond({ ...data, maintenance: { ...data.maintenance, bridgeVersion: "1.2.3", bridgeCommit: "abc1234", webEnabled: false } });
    await mount();
    await click("主机与安全");
    const host = container.querySelector(".sys-host")!;
    expect(host.textContent).toContain("1.2.3");
    expect(host.textContent).toContain("abc1234");
    expect(host.textContent).toContain("按需开启");
    expect(host.querySelector("input,button")).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps host configuration read-only, and validates advanced settings across sections",async()=>{
    respond(snapshot());
    await mount();
    await click("主机与安全");
    expect(container.textContent).toContain("环境变量");
    expect(container.textContent).not.toContain("example-token");
    expect(container.querySelector(".sys-panel input")).toBeNull();
    await click("告警策略");
    expect(container.textContent).toContain("告警群");
    await fill("搜索配置","acpPostStopProbeMs");
    await fill("探测窗口","0");
    expect(button("核对变更").disabled).toBe(true);
    await click("还原");
    expect(button("核对变更")).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("disables status reactions without resubmitting other alert settings, and keeps failed edits",async()=>{
    const data=snapshot();
    const alertMonitor={
      enabled:true, pollIntervalMs:30000, lookbackMs:600000, dedupWindowMs:1800000,
      maxConcurrent:2, incidentRetentionMs:604800000,
      statusReactions:{ investigating:"OnIt", waiting:"OneSecond", resolved:"DONE", no_action:"CrossMark", blocked:"Sigh" },
    };
    respond({...data,settings:{...data.settings,alertMonitor}});
    await mount();
    await click("告警策略");
    await click("高级设置");
    const reactions=container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="自动状态表情"]')!;
    expect(reactions.getAttribute("aria-checked")).toBe("true");
    await act(async()=>reactions.click());
    respond({error:"validation",message:"请检查设置"},400);
    await click("核对变更");
    expect(JSON.parse(send.mock.calls[1][1]?.body as string)).toEqual({alertMonitor:{statusReactions:null}});
    expect(container.textContent).toContain("请检查设置");
    expect(reactions.getAttribute("aria-checked")).toBe("false");
    expect(button("确认保存")).toBeUndefined();
    await click("还原");
    expect(reactions.getAttribute("aria-checked")).toBe("true");
  });

  it("uses the adapter type for Pi model precedence, supported controls and provider paths",async()=>{
    const data=snapshot();
    const custom={model:"example/old",effort:"low",strictModel:true};
    respond({
      ...data,
      settings:{...data.settings,backends:{...data.settings.backends,custom}},
      maintenance:{...data.maintenance,backendTypes:{...data.maintenance.backendTypes,custom:"pi-sdk"}},
    });
    await mount();
    await click("模型偏好");
    expect(container.textContent).toContain("严格匹配模型");
    await click("custom");
    expect(container.textContent).not.toContain("严格匹配模型");
    expect(container.textContent).toContain("优先于会话");
    expect(container.querySelector('[role="combobox"][aria-label="推理强度"]')?.textContent).toContain("low");
    expect(container.textContent).toContain("仅对");
    for (const model of ["model-only","example/","example:group/name","example//name","/missing"]) {
      await fill("默认模型",model);
      expect(button("核对变更").disabled).toBe(true);
    }
    for (const model of ["","example:next","example/group/name:tag"]) {
      await fill("默认模型",model);
      expect(button("核对变更").disabled).toBe(false);
    }
    await fill("搜索配置","strictModel");
    expect(container.textContent).not.toContain("custom");
    respond({...data,settings:{...data.settings,backends:{...data.settings.backends,custom:{...custom,model:"example/group/name:tag"}}},
      maintenance:{...data.maintenance,backendTypes:{...data.maintenance.backendTypes,custom:"pi-sdk"}}});
    await click("核对变更");
    expect(JSON.parse(send.mock.calls[1][1]?.body as string)).toEqual({backends:{custom:{model:"example/group/name:tag"}}});
  });

  it("synchronizes numeric presets with exact values and compares reviewed changes across sections",async()=>{
    respond(snapshot());
    await mount();
    const preset=(label:string)=>container.querySelector<HTMLInputElement>(`input[type="radio"][aria-label="${label}"]`)!;
    expect(preset("100 条").checked).toBe(true);
    await act(async()=>preset("50 条").click());
    expect(field("排队上限").value).toBe("50");
    await fill("排队上限","27");
    expect(preset("50 条").checked).toBe(false);
    await click("执行与并发");
    await act(async()=>preset("30 分钟").click());
    expect(field("单轮最长运行时间").value).toBe("30");
    await click("高级设置");
    await click("收起高级设置");
    expect(container.querySelector(".sys-extra")?.hasAttribute("inert")).toBe(true);
    const next=snapshot();
    next.settings.runnerHost.acpPromptTimeoutMs=1_800_000;
    next.settings.session.maxQueuedTurns=27;
    respond(next);
    await click("核对变更");
    expect(JSON.parse(send.mock.calls[1][1]?.body as string)).toEqual({runnerHost:{acpPromptTimeoutMs:1_800_000},session:{maxQueuedTurns:27}});
    expect(container.textContent).toContain("原值 · 6 小时");
    expect(container.textContent).toContain("新值 · 30 分钟");
    expect(container.textContent).toContain("新值 · 27 条");
  });
});
