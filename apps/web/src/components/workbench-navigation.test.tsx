// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { Workbench } from "./workbench";

vi.mock("@/lib/api", () => ({ api: {
  channelConnections: vi.fn().mockResolvedValue({channels: []}),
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
