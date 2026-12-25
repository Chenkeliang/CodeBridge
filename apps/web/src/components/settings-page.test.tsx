// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentProfile } from "@/lib/types";
import { SettingsPage } from "./settings-page";

const api = vi.hoisted(() => ({
  providers: vi.fn(), providerPresets: vi.fn(), testProvider: vi.fn(), saveProviders: vi.fn(),
  setDefaultAgent: vi.fn(), detectAgent: vi.fn(), installAgent: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ api }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function agent(id: string, available: boolean): AgentProfile {
  return {
    agent_id: id, display_name: id, adapter: "sdk", status: available ? "healthy" : "needs_setup",
    capabilities: [], models: [], session_features: [],
    setup: {
      installation: "installed", configuration: available ? "configured" : "needs_configuration",
      runtime: available ? "healthy" : "not_started", can_select_default: available, can_create_session: available,
    },
    setup_manifest: {agent_id:id,display_name:id,adapter:"sdk",configuration_owner:"agent",
      install_strategies:[],supports_managed_configuration:false},
  };
}
const changed = vi.fn(async () => {});
let root: Root;
let host: HTMLDivElement;
const button = (name:string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
const click = async (el:HTMLButtonElement) => act(async () => { el.click(); });
beforeEach(async () => {
  vi.clearAllMocks();
  api.providers.mockResolvedValue({
    example: { baseUrl:"https://example.invalid/v1", api:"openai-responses", authHeader:false, models:[{id:"example-model"}] },
  });
  api.providerPresets.mockResolvedValue([]);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => {
    root.render(<SettingsPage density="compact" reading={false} onDensity={vi.fn()} onReading={vi.fn()} onNotify={vi.fn()}
      agents={[agent("primary",true),agent("backup",true),agent("offline",false)]} defaultAgentId="primary"
      effectiveDefaultAgentId="primary" onAgentsChanged={changed} onProvidersChanged={vi.fn()} />);
  });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it("distinguishes readiness from default eligibility and refreshes only after an explicit action", async () => {
  expect(host.textContent).toContain("待配置");
  expect(button("primary 已设为默认").disabled).toBe(true);
  expect(button("offline 设为默认").disabled).toBe(true);
  expect(api.setDefaultAgent).not.toHaveBeenCalled();
  await click(button("backup 设为默认"));
  expect(api.setDefaultAgent).toHaveBeenCalledWith("backup");
  expect(changed).toHaveBeenCalledOnce();
  await click(button("重新检测 offline"));
  expect(api.detectAgent).toHaveBeenCalledWith("offline");
  expect(api.installAgent).not.toHaveBeenCalled();
});

it("tests the selected provider on demand and leaves suggested changes for review", async () => {
  await click(host.querySelectorAll<HTMLButtonElement>("nav button")[1]);
  expect(api.testProvider).not.toHaveBeenCalled();
  api.testProvider.mockResolvedValueOnce({ok:true,detail:"已响应",compatSuggestion:{reasoning:false}});
  const action = button("测试连接 example");
  await click(action);
  expect(api.testProvider).toHaveBeenCalledWith({baseUrl:"https://example.invalid/v1",api:"openai-responses",authHeader:false,model:"example-model"});
  expect(host.textContent).toContain("连接正常");
  expect(host.textContent).toContain("请在编辑页测试并确认兼容设置");
  api.testProvider.mockRejectedValueOnce(new Error("连接超时"));
  await click(action);
  expect(host.textContent).toContain("连接超时");
  expect(host.textContent).not.toContain("连接正常");
  expect(api.saveProviders).not.toHaveBeenCalled();
});
