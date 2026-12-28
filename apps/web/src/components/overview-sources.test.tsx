// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import { Overview } from "./overview";

vi.mock("@/lib/api", () => ({ api: {
  channelConnections: vi.fn(),
  workbenchActivity: vi.fn(),
  agentTasks: vi.fn().mockResolvedValue({tasks:[],scheduler:{running:true}}),
  pendingTasks: vi.fn().mockResolvedValue({items:[],total:0,issues:[]}),
} }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const roots: Array<() => void> = [];
afterEach(() => {
  for (const dispose of roots.splice(0)) dispose();
  vi.clearAllMocks();
});
const older = [
  { channel:"telegram", configured:true, connected:true },
  { channel:"feishu", configured:true, connected:true },
] as const;
const bound = {
  channel:"slack" as const, configured:true, enabled:true, connected:true, installationVerified:true,
  paired:{ name:"Example", user:"U1", dm:"D1" },
};

async function show(hasStats: boolean) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  roots.push(() => { act(() => root.unmount()); host.remove(); });
  const onArea = vi.fn();
  await act(async () => root.render(<Overview hasStats={hasStats} theme="paper"
    agents={[{agent_id:"slack", display_name:"My Agent", adapter:"acp", status:"healthy",
      models:[], capabilities:[], session_features:[]}]}
    onSession={vi.fn()} sessions={[]} onNew={vi.fn()} loading={false} onReload={vi.fn()}
    onPending={vi.fn()} onItem={vi.fn()} onArea={onArea} onAgent={vi.fn()} />));
  const dialog = host.querySelector<HTMLDialogElement>("dialog[aria-label='连接拓扑']")!;
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  await act(async () => host.querySelector<HTMLButtonElement>(".cb-source-dial")!.click());
  expect(dialog.open).toBe(true);
  return {host,onArea};
}

it("distinguishes pending delivery from service health without inferring a count from the first page",async()=>{
  vi.mocked(api.channelConnections).mockResolvedValue({channels:[...older]});
  vi.mocked(api.pendingTasks).mockResolvedValueOnce({total:45,issues:[],nextOffset:1,checkedAt:"2026-01-01T00:00:00Z",
    items:[{id:"task-1",kind:"task_delivery",title:"示例通知",summary:"发送结果未知",sessionId:null,runId:null,agentId:null,updatedAt:"2026-01-01T00:00:00Z"}]});
  const {host}=await show(false);
  expect(host.querySelector(".cb-hero-title")?.textContent).not.toContain("一切就绪");
  expect(host.querySelector(".cb-hero-facts")?.textContent).toContain("45 项待处理");
  expect(host.querySelector(".issue")?.textContent).toContain("投递待核对");
  expect(host.querySelector(".issue .tile.error")).not.toBeNull();
  expect(host.querySelector(".issue")?.textContent).not.toContain("投递失败");
});

it("preserves three-source metrics and topology on an older Bridge", async () => {
  vi.mocked(api.channelConnections).mockResolvedValue({channels:[...older]});
  vi.mocked(api.workbenchActivity).mockResolvedValue({web:1,feishu:1,telegram:2,other:18});
  const {host} = await show(true);
  expect(host.querySelector(".cb-source-dial .cb-digits")?.textContent).toBe("4");
  expect(host.querySelectorAll(".cb-rings > g")).toHaveLength(3);
  expect(host.querySelector(".side0")?.textContent).not.toContain("Slack");
  expect(host.querySelector(".cb-share-legend")?.textContent).toContain("Telegram2占比 50%");
});

it("counts Slack separately and links its channel node to the connection editor", async () => {
  vi.mocked(api.channelConnections).mockResolvedValue({channels:[...older,bound]});
  vi.mocked(api.workbenchActivity).mockResolvedValue({web:1,feishu:1,telegram:2,slack:4,other:18});
  const {host,onArea} = await show(true);
  expect(host.querySelector(".cb-source-dial .cb-digits")?.textContent).toBe("8");
  expect(host.querySelector(".cb-share-legend")?.textContent).toContain("Slack4占比 50%");
  expect(host.querySelectorAll(".cb-rings > g")).toHaveLength(4);
  const node = host.querySelector<HTMLButtonElement>(".side0 button[aria-label='Slack · 已绑定']")!;
  expect(node.classList.contains("offline")).toBe(false);
  await act(async () => node.click());
  expect(onArea).toHaveBeenCalledWith("channels",{channel:"slack"});
});

it.each([
  {enabled:false, connected:false, expected:"已暂停"},
  {enabled:true, connected:true, expected:"待配对"},
])("does not count $expected as an active personal channel", async ({enabled,connected,expected}) => {
  vi.mocked(api.channelConnections).mockResolvedValue({channels:[...older,{...bound,enabled,connected,paired:undefined}]});
  const {host} = await show(false);
  expect(host.querySelector(".cb-source-dial .cb-digits")?.textContent).toBe("2");
  expect(host.querySelector(".side0 .offline")?.textContent).toContain("Slack"+expected);
});
