// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { Workbench } from "./workbench";
import { api } from "@/lib/api";
import type { AgentProfile } from "@/lib/types";

vi.mock("@/lib/api", () => ({ api: {
  channelConnections: vi.fn().mockResolvedValue({channels: []}),
  agentTasks: vi.fn().mockResolvedValue({tasks:[],scheduler:{running:true}}),
  pendingTasks: vi.fn().mockResolvedValue({items: [], total: 0, issues: []}),
  agents: vi.fn().mockResolvedValue({ agents: [], default_agent_id: null, effective_default_agent_id: null }),
  sessions: vi.fn().mockResolvedValue([]), importSessions: vi.fn().mockResolvedValue({ sessions: [], provider_errors: [] }),
} }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const width = window.innerWidth;
const originalShow = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
afterEach(() => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  if (originalShow) Object.defineProperty(HTMLDialogElement.prototype, "showModal", originalShow);
  else delete (HTMLDialogElement.prototype as unknown as Record<string, unknown>).showModal;
  localStorage.clear();
  window.history.replaceState(null,"",window.location.pathname);
});
const readyPi: AgentProfile = {
  agent_id: "pi", display_name: "Pi", adapter: "sdk", status: "healthy",
  models: [], capabilities: [], session_features: [],
};
it("does not hide a usable agent behind a slow channel or report unused agents as broken", async () => {
  const host=document.body.appendChild(document.createElement("div")),root=createRoot(host);
  let release!: () => void;
  const list={agents:[readyPi,{...readyPi,agent_id:"codex",display_name:"Codex",status:"needs_setup" as const}],
    default_agent_id:"pi",effective_default_agent_id:"pi"};
  vi.mocked(api.agents).mockResolvedValue(list);
  vi.mocked(api.channelConnections).mockImplementationOnce(()=>new Promise(resolve=>{release=()=>resolve({channels:[]});}));
  try{
    await act(async()=>root.render(<Workbench/>));
    const button=host.querySelector<HTMLButtonElement>(".cb-hero-action")!;
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe("新建会话");
    expect(host.querySelector(".cb-hero-facts")?.textContent).toContain("0 项待处理");
    await act(async()=>release());
    expect(host.querySelector(".cb-hero-title")?.textContent).toContain("一切就绪");
  }finally{
    vi.mocked(api.agents).mockResolvedValue({agents:[],default_agent_id:null,effective_default_agent_id:null});
    await act(async()=>root.unmount());host.remove();
  }
});

it("recognizes an agent that becomes ready after the initial health error without a session refresh",async()=>{
  vi.useFakeTimers();
  const host=document.body.appendChild(document.createElement("div")),root=createRoot(host);
  const during:AgentProfile={...readyPi,status:"needs_setup",setup:{installation:"unknown",configuration:"unknown",runtime:"unavailable",
    diagnostic:{stage:"health",code:"health_check_failed",message:"not yet"},can_create_session:false,can_select_default:false}};
  const ready:AgentProfile={...readyPi,setup:{installation:"installed",configuration:"configured",runtime:"healthy",can_create_session:true,can_select_default:true}};
  const response=(agent:AgentProfile)=>({agents:[agent],default_agent_id:"pi",effective_default_agent_id:"pi"});
  vi.mocked(api.agents).mockResolvedValueOnce(response(during)).mockResolvedValueOnce(response(during)).mockResolvedValue(response(ready));
  try{
    await act(async()=>root.render(<Workbench/>));
    const calls=vi.mocked(api.sessions).mock.calls.length;
    expect(host.querySelector(".cb-hero-title")?.textContent).toContain("检测");
    await act(async()=>vi.advanceTimersByTimeAsync(1100));
    expect(host.querySelector(".cb-hero-action")?.textContent).toBe("新建会话");
    expect(vi.mocked(api.sessions)).toHaveBeenCalledTimes(calls);
    await act(async()=>host.querySelector<HTMLButtonElement>('button[aria-label="会话"]')!.click());
    expect(host.querySelector(".cb-welcome")?.textContent).toContain("Pi");
  }finally{
    vi.mocked(api.agents).mockReset().mockResolvedValue({agents:[],default_agent_id:null,effective_default_agent_id:null});
    await act(async()=>root.unmount());host.remove();vi.useRealTimers();
  }
});

it("opens the real workbench's mobile session picker and returns to the workspace on cancel", async () => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value() { this.setAttribute("open", ""); } });
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<Workbench />));
    expect(host.querySelector("h1")?.textContent).toBe("运行总览");
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="会话"]')!.click());
    expect(host.querySelector('dialog[aria-label="会话列表"]')).toBeNull();
    const project=host.querySelector('.cb-thread-head button[aria-label="选择项目目录"]')!;
    expect(host.querySelector("#"+project.getAttribute("aria-describedby"))?.textContent).toBe("默认工作目录");
    expect(host.querySelector('.cb-welcome .cb-pick-directory')).toBeNull();
    expect(host.querySelector('.cb-thread-head')?.textContent).not.toContain("新建会话");
    const toggle = host.querySelector('[aria-controls="workbench-session-panel"]') as HTMLButtonElement;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () => toggle.click());
    expect(host.querySelector('dialog[open][aria-label="会话列表"]')).not.toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await act(async () => host.querySelector('dialog[aria-label="会话列表"]')!.dispatchEvent(new Event("cancel", { cancelable: true })));
    expect(host.querySelector('dialog[aria-label="会话列表"]')).toBeNull(); expect(toggle.getAttribute("aria-expanded")).toBe("false");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("shows the dashboard first, switches time windows, and routes the full session list to the requested page", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<Workbench />));
    expect(host.querySelector('[data-area="overview"]')).not.toBeNull();
    const period = [...host.querySelectorAll(".period button")].find(b=>b.textContent==="7 天") as HTMLButtonElement;
    await act(async () => period.click());
    expect(period.getAttribute("aria-pressed")).toBe("true");
    const metric=host.querySelector<HTMLButtonElement>(".metric")!;
    await act(async()=>metric.click());
    expect(metric.getAttribute("aria-pressed")).toBe("true");
    expect(host.textContent).toContain("这个时间段没有匹配的会话");
    await act(async()=>metric.click());
    const motion=host.querySelector<HTMLButtonElement>('button[aria-label="暂停动效"]')!;
    await act(async()=>motion.click());
    expect(motion.getAttribute("aria-label")).toBe("播放动效");
    expect(host.querySelector(".empty")?.textContent).toContain("暂无会话");
    await act(async()=>host.querySelector<HTMLButtonElement>('button[aria-label="切换主题"]')!.click());
    expect(host.querySelector("[data-area]")?.getAttribute("data-theme")).toBe(localStorage.getItem("codebridge:web-theme"));
    await act(async()=>host.querySelector<HTMLButtonElement>(".feedrow, .lower section .textbtn")!.click());
    expect(host.querySelector('[data-area="agents"]')).not.toBeNull();
  } finally {
    await act(async()=>root.unmount());
    host.remove();
  }
});
