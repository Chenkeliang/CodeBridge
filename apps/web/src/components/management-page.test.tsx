// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManagementSnapshot } from "@codebridge/core";
import { ManagementPage } from "./management-page";
import { api } from "@/lib/api";

vi.mock("@/lib/api", () => ({ api: { management: vi.fn(), channelConnections: vi.fn(), testChannelConnection: vi.fn(), changeManagement: vi.fn(), managementMembers: vi.fn(), managementChats: vi.fn(), managementAlertSources: vi.fn(), availableLocalTasks: vi.fn(), managedRule: vi.fn(), saveManagedRule: vi.fn() } }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root, container: HTMLDivElement;
const data: ManagementSnapshot = { revision: "fixture-revision", channels: [
  { channel: "feishu", configured: true, connected: true, credentialSource: "keychain", administrators: [], allowedUsers: [], allowedChats: ["oc_fixture"], dmMode: "open", dmAllowlist: [], requireMention: true },
  { channel: "telegram", configured: false, connected: null, credentialSource: "missing", administrators: [], allowedUsers: [], allowedChats: [] },
], alerts: [{ chatId: "oc_fixture", name: "Fixture alert", senderAppIds: ["cli_fixture"], approverOpenIds: ["ou_fixture"], enabled: true, pollIntervalMs: 30_000, runbookPath: "/fixture/skills/fixture/SKILL.md" }],
publishers: [{ label: "Fixture report", chatId: "oc_fixture", routes: ["markdown"] }], local: { tasks: [{ id: "fixture-task", name: "Fixture local task", source: "/fixture/LaunchAgents/fixture.plist", label: "fixture.report", command: "/fixture/report.py", calendar: [{ Hour: 9, Minute: 30 }], interval: null, loaded: true, running: false, lastExitCode: 0, revision: "fixture-file" }], issues: [], supported: true } };
beforeEach(() => {
  vi.clearAllMocks(); vi.mocked(api.management).mockResolvedValue(structuredClone(data)); vi.mocked(api.changeManagement).mockResolvedValue(structuredClone(data));
  vi.mocked(api.managementMembers).mockResolvedValue({ members: [{ id: "ou_fixture_new", name: "Fixture member" }] });
  vi.mocked(api.managementChats).mockResolvedValue({ chats: [{ id: "oc_fixture", name: "Fixture group" }, { id: "oc_new", name: "New project group" }] });
  vi.mocked(api.managementAlertSources).mockResolvedValue({ sources: [{ id: "cli_fixture", preview: "Synthetic alarm" }] });
  vi.mocked(api.channelConnections).mockResolvedValue({ channels: structuredClone(data.channels) });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });
const button = (text: string) => [...container.querySelectorAll("button")].find((el) => el.textContent?.includes(text))!;
async function show(area: "channels" | "tasks") { await act(async () => root.render(<ManagementPage area={area} onNotify={vi.fn()} />)); }
async function click(text: string) { await act(async () => button(text).click()); }
describe("Channels and Tasks active surface", () => {
  it("replaces the channel grid with details and checks a draft before returning to the grid", async()=>{
    let release!:(result:ManagementSnapshot)=>void;
    vi.mocked(api.management).mockReturnValueOnce(new Promise(resolve=>{release=resolve;}));
    await act(async()=>root.render(<ManagementPage area="channels" onHost={vi.fn()} startAtIndex onNotify={vi.fn()}/>));
    expect(container.querySelectorAll(".cb-channel-placeholder")).toHaveLength(3);
    await act(async()=>release(structuredClone(data)));
    expect(container.querySelectorAll('.resource-channels[data-index=true] > button')).toHaveLength(3);
    await click("飞书");
    expect(container.querySelector(".resource-channels")).toBeNull();
    await click("回复规则");
    const auto=()=>container.querySelector<HTMLInputElement>('input[aria-label="自动回复"]')!;
    await act(async()=>auto().click());
    await click("全部渠道");
    expect(container.querySelector("dialog")?.textContent).toContain("返回消息渠道");
    await click("继续编辑");
    expect(auto().checked).toBe(true);
    await click("全部渠道");
    await click("放弃修改并继续");
    expect(container.querySelector(".resource-channels")).not.toBeNull();
    expect(api.changeManagement).not.toHaveBeenCalled();
  });
  it("displays the protected owner and removes a scoped admin grant without changing other admins", async () => {
    const snapshot = structuredClone(data);
    Object.assign(snapshot.channels[0]!, { superAdmin: "ou_example_owner", administrators: ["ou_example_admin"],
      feishuGrants: [{ chatId: "oc_fixture", userId: "ou_example_admin", project: "example", environment: "local", action: "task_pause" }] });
    vi.mocked(api.management).mockResolvedValueOnce(snapshot);
    await show("channels");
    expect(container.textContent).toContain("ou_example_owner");
    expect((container.querySelector('[aria-label="项目"]') as HTMLInputElement).value).toBe("example");
    await click("撤销这项授权");
    await click("保存渠道设置");
    expect(api.changeManagement).toHaveBeenCalledWith("/channels/feishu", "PATCH", "fixture-revision",
      expect.objectContaining({ feishuGrants: [], administrators: ["ou_example_admin"] }));
  });
  it("loads channel configuration and saves with the current revision", async () => {
    await show("channels"); expect(container.textContent).toContain("密钥");
    await act(async () => container.querySelector('[aria-label="渠道访问设置"]')!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(api.changeManagement).toHaveBeenCalledWith("/channels/feishu", "PATCH", "fixture-revision", expect.objectContaining({ channel: "feishu" }));
  });
  it("selects verified member identities into the visible role field", async () => {
    await show("channels"); await click("读取成员"); await click("Fixture member");
    expect((container.querySelector('[aria-label="管理员"]') as HTMLTextAreaElement).value).toContain("ou_fixture_new");
  });
  it("shows failures and retains the current form for correction", async () => {
    vi.mocked(api.changeManagement).mockRejectedValueOnce(new Error("配置已更新，请刷新"));
    await show("channels"); await act(async () => container.querySelector('[aria-label="渠道访问设置"]')!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("配置已更新"); expect(container.querySelector('[aria-label="允许的聊天"]')).not.toBeNull();
  });
  it("opens a local task and sends only an explicit run action", async () => {
    await show("tasks"); expect(api.changeManagement).not.toHaveBeenCalled(); await click("Fixture local task");
    expect(container.textContent).toContain("执行时间"); await click("运行一次");
    expect(api.changeManagement).toHaveBeenCalledWith("/local/fixture-task/run", "POST", "fixture-revision", { revision: "fixture-file" });
  });
  it("preserves a rule draft when saving fails and reports the encrypted backup after retry", async () => {
    vi.mocked(api.managedRule).mockResolvedValue({ root: "/fixture/skills/fixture", entry: "SKILL.md", relative: "SKILL.md", name: "fixture", description: "Fixture", files: ["SKILL.md"], content: "# Original fixture", revision: "rule-v1" });
    vi.mocked(api.saveManagedRule).mockRejectedValueOnce(new Error("文件已被修改，请重新读取"))
      .mockResolvedValueOnce({ revision: "rule-v2", backup: "/fixture/data/management-backups/fixture.json" });
    await show("tasks"); await click("Fixture alert"); await click("维护规则");
    const textarea = container.querySelector('[aria-label="规则内容"]') as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "# Updated fixture");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("保存规则"); expect(textarea.value).toBe("# Updated fixture"); expect(container.textContent).toContain("文件已被修改");
    await click("保存规则"); expect(api.saveManagedRule).toHaveBeenLastCalledWith("oc_fixture", "fixture-revision", { file: "SKILL.md", revision: "rule-v1", content: "# Updated fixture" });
    expect(container.querySelector('[role="status"]')?.textContent).toContain("management-backups/fixture.json");
  });
  it("keeps an existing alert's group identity fixed while allowing new task entry", async () => {
    await show("tasks"); await click("Fixture alert");
    expect((container.querySelector('[aria-label="告警群"]') as HTMLSelectElement).disabled).toBe(true);
    await click("所有任务"); await click("新增告警");
    expect((container.querySelector('[aria-label="告警群"]') as HTMLSelectElement).disabled).toBe(false);
  });
  it("keeps alert approval and delivery policy in the selected task", async () => {
    await show("tasks"); await click("Fixture alert"); expect([...container.querySelectorAll("legend")].some((element) => element.textContent === "操作审批人")).toBe(true);
    expect(container.querySelector('[aria-label="Skill 规则入口（可选）"]')).not.toBeNull(); await click("所有任务"); await click("Fixture report");
    expect(container.textContent).toContain("不需要修改现有推送脚本");
  });
});

it("saves automatic or mentioned-only replies and preserves editable group exceptions", async () => {
  const snapshot = structuredClone(data);
  snapshot.channels[0]!.scenarios = [{ name: "Fixture exception", chats: ["oc_fixture"], requireMention: false }];
  vi.mocked(api.management).mockResolvedValueOnce(snapshot);
  await show("channels");
  expect((container.querySelector('[aria-label="例外名称 1"]') as HTMLInputElement).value).toBe("Fixture exception");
  await act(async () => (container.querySelector('input[aria-label="自动回复"]') as HTMLInputElement).click());
  await click("保存渠道设置");
  expect(api.changeManagement).toHaveBeenLastCalledWith("/channels/feishu", "PATCH", "fixture-revision", expect.objectContaining({ requireMention: false, scenarios: snapshot.channels[0]!.scenarios }));
});
it("selects responsible people independently from approvers and saves the selected task", async () => {
  await show("tasks"); await click("Fixture alert");
  await act(async () => (container.querySelector('input[aria-label="Fixture member，设为负责人"]') as HTMLInputElement).click());
  expect(container.querySelector('[aria-label="已选负责人"]')?.textContent).toContain("Fixture member");
  await click("保存告警设置");
  expect(api.changeManagement).toHaveBeenLastCalledWith("/alerts/oc_fixture", "PUT", "fixture-revision", expect.objectContaining({ responsibleOpenIds: expect.arrayContaining(["ou_fixture_new"]), approverOpenIds: ["ou_fixture"] }));
});

it("automatically loads a named group and member choices when opening an existing alert", async () => {
  await show("tasks"); await click("Fixture alert");
  expect(api.managementChats).toHaveBeenCalled();
  expect(api.managementMembers).toHaveBeenCalledWith("oc_fixture");
  expect(container.querySelector('[aria-label="告警群"]')?.tagName).toBe("SELECT");
  expect(container.textContent).toContain("Fixture group");
  expect(container.querySelector('[aria-label="读取成员的群 ID"]')).toBeNull();
});
it("creates an alert by names with automatic task name and unique source, preserving role separation", async () => {
  const snapshot = structuredClone(data); snapshot.channels[0]!.administrators = ["ou_fixture", "ou_fixture_new"];
  snapshot.channels[0]!.superAdmin = "ou_fixture";
  vi.mocked(api.management).mockResolvedValueOnce(snapshot);
  vi.mocked(api.managementMembers).mockResolvedValue({ members: [{ id: "ou_fixture", name: "Approver member" }, { id: "ou_fixture_new", name: "Responsible member" }] });
  await show("tasks"); await click("新增告警");
  const choice = container.querySelector('[aria-label="告警群"]') as HTMLSelectElement;
  expect(choice.value).toBe("oc_new");
  const person = container.querySelector('input[aria-label="Responsible member，设为负责人"]') as HTMLInputElement;
  await act(async () => person.click()); await click("保存告警设置");
  expect(api.changeManagement).toHaveBeenLastCalledWith("/alerts/oc_new", "PUT", "fixture-revision", expect.objectContaining({
    name: "New project group告警", senderAppIds: ["cli_fixture"], responsibleOpenIds: ["ou_fixture_new"], approverOpenIds: ["ou_fixture"], channel: "feishu",
  }));
});

it("discards stale member and source responses after switching groups", async () => {
  const snapshot = structuredClone(data); snapshot.channels[0]!.administrators = ["ou_fixture"];
  snapshot.channels[0]!.superAdmin = "ou_fixture";
  vi.mocked(api.management).mockResolvedValueOnce(snapshot);
  vi.mocked(api.managementChats).mockResolvedValueOnce({ chats: [{ id: "oc_a", name: "Group A" }, { id: "oc_b", name: "Group B" }] });
  let resolveA!: (value: { members: Array<{ id: string; name: string }> }) => void;
  vi.mocked(api.managementMembers).mockImplementation((chat) => chat === "oc_a" ? new Promise((resolve) => { resolveA = resolve; }) : Promise.resolve({ members: [{ id: "ou_fixture", name: "Approver" }, { id: "ou_b", name: "Member B" }] }));
  vi.mocked(api.managementAlertSources).mockImplementation(async (chat) => ({ sources: [{ id: chat === "oc_a" ? "cli_a" : "cli_b", preview: chat === "oc_a" ? "Alarm A" : "Alarm B" }] }));
  await show("tasks"); await click("新增告警");
  const select = container.querySelector('[aria-label="告警群"]') as HTMLSelectElement;
  await act(async () => { select.value = "oc_a"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => { const rule = container.querySelector('[aria-label="Skill 规则入口（可选）"]') as HTMLInputElement; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(rule, "/fixture/old-group/SKILL.md"); rule.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => { select.value = "oc_b"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => resolveA({ members: [{ id: "ou_a", name: "Stale member A" }] }));
  expect(container.textContent).not.toContain("Stale member A"); expect(container.textContent).toContain("Member B");
  await act(async () => (container.querySelector('input[aria-label="Member B，设为负责人"]') as HTMLInputElement).click());
  await click("保存告警设置");
  expect(api.changeManagement).toHaveBeenLastCalledWith("/alerts/oc_b", "PUT", "fixture-revision", expect.objectContaining({ senderAppIds: ["cli_b"], responsibleOpenIds: ["ou_b"], runbookPath: undefined }));
});
it("retains saved identities and explains recovery when directory permissions fail", async () => {
  vi.mocked(api.managementMembers).mockRejectedValueOnce(new Error("Missing members permission"));
  vi.mocked(api.managementAlertSources).mockRejectedValueOnce(new Error("Missing messages permission"));
  await show("tasks"); await click("Fixture alert");
  expect(container.textContent).toContain("Missing members permission"); expect(container.textContent).toContain("Missing messages permission");
  expect(container.textContent).toContain("已保存设置保留");
  await click("保存告警设置");
  expect(api.changeManagement).toHaveBeenLastCalledWith("/alerts/oc_fixture", "PUT", "fixture-revision", expect.objectContaining({ responsibleOpenIds: ["ou_fixture"], approverOpenIds: ["ou_fixture"], senderAppIds: ["cli_fixture"] }));
});

it("distinguishes people with identical names using their app-scoped identity", async () => {
  vi.mocked(api.managementMembers).mockResolvedValueOnce({ members: [{ id: "ou_first000001", name: "同名成员" }, { id: "ou_second000002", name: "同名成员" }] });
  await show("tasks"); await click("Fixture alert");
  await act(async () => (container.querySelector('input[aria-label="同名成员（…000002），设为负责人"]') as HTMLInputElement).click());
  expect(container.querySelector('[aria-label="已选负责人"]')?.textContent).toContain("同名成员（…000002）");
  await click("保存告警设置");
  const body = vi.mocked(api.changeManagement).mock.calls.at(-1)![3] as { responsibleOpenIds: string[] };
  expect(body.responsibleOpenIds).toContain("ou_second000002"); expect(body.responsibleOpenIds).not.toContain("ou_first000001");
});

describe("management confirmations", () => {
  const proto = HTMLDialogElement.prototype;
  const methods = Object.getOwnPropertyDescriptors(proto);
  beforeEach(() => {
    Object.defineProperties(proto, {
      showModal: { configurable: true, value() { this.open = true; } },
      close: { configurable: true, value() { this.open = false; } },
    });
  });
  afterEach(() => {
    for (const method of ["showModal", "close"] as const) {
      if (methods[method]) Object.defineProperty(proto, method, methods[method]);
      else Reflect.deleteProperty(proto, method);
    }
  });
  const dialog = () => container.querySelector<HTMLDialogElement>("dialog[open]");
  const cancel = async () => act(async () => { dialog()!.dispatchEvent(new Event("cancel", { cancelable: true })); });
  async function openAccess() {
    const snapshot = structuredClone(data);
    snapshot.channels[0]!.groupAccess = [{chat:"oc_fixture",environment:"test",grantVersion:2,writes:true,defaults:["example.read"],
      users:[{id:"ou_example_member",effective:["example.read","example.write"]}],audit:[]}];
    vi.mocked(api.management).mockResolvedValueOnce(snapshot);
    await show("channels");
    await click("协作权限");
    await act(async () => container.querySelector<HTMLElement>('[aria-label="协作权限"] summary')!.click());
  }
  async function enterMember(id: string) {
    await click("按成员 ID 撤权");
    const input = dialog()!.querySelector("input")!;
    expect(document.activeElement).toBe(input);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, id);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("核对成员");
  }

  it("shows group permissions and restricts only the selected member after explicit confirmation", async () => {
    await openAccess();
    expect(container.textContent).toContain("example.write");
    await click("撤销本群权限");
    expect(dialog()?.textContent).toContain("ou_example_member");
    expect(dialog()?.textContent).toContain("oc_fixture");
    expect(api.changeManagement).not.toHaveBeenCalled();
    await click("确认撤权");
    expect(api.changeManagement).toHaveBeenCalledTimes(1);
    expect(api.changeManagement).toHaveBeenCalledWith("/groups/oc_fixture/restrict","POST","fixture-revision",{user:"ou_example_member"});
  });

  it("rejects wildcard member IDs and separates ID entry from final confirmation", async () => {
    await openAccess();
    await enterMember(" * ");
    expect(dialog()).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("成员 Open ID 无效");
    await enterMember("ou_example_a");
    expect(dialog()?.textContent).toContain("ou_example_a");
    await cancel();
    await enterMember("  ou_example_b  ");
    expect(dialog()?.textContent).toContain("ou_example_b");
    expect(dialog()?.textContent).toContain("oc_fixture（test）");
    expect(dialog()?.textContent).toContain("禁止该成员继承群默认权限");
    expect(dialog()?.textContent).toContain("临时 Agent 授权");
    expect(api.changeManagement).not.toHaveBeenCalled();
    await click("确认撤权");
    expect(api.changeManagement).toHaveBeenCalledTimes(1);
    expect(api.changeManagement).toHaveBeenCalledWith("/groups/oc_fixture/restrict","POST","fixture-revision",{user:"ou_example_b"});
  });

  it("requires explicit confirmation to pause all writes and does not retry stale decisions", async () => {
    await openAccess();
    await click("暂停本群写入");
    expect(dialog()?.textContent).toContain("oc_fixture（test）");
    await click("取消");
    expect(api.changeManagement).not.toHaveBeenCalled();
    vi.mocked(api.changeManagement).mockRejectedValueOnce(new Error("配置已更新"));
    await click("暂停本群写入");
    await click("确认暂停");
    expect(api.changeManagement).toHaveBeenCalledTimes(1);
    expect(api.changeManagement).toHaveBeenCalledWith("/groups/oc_fixture/restrict","POST","fixture-revision",{user:"*"});
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("配置已更新");
  });

  it("keeps drafts on cancellation and discards only when refresh or channel switch is confirmed", async () => {
    await show("channels");
    await click("回复规则");
    const auto = () => container.querySelector<HTMLInputElement>('input[aria-label="自动回复"]')!;
    await act(async () => auto().click());
    await click("刷新");
    expect(dialog()?.textContent).toContain("刷新");
    await cancel();
    expect(auto().checked).toBe(true);
    expect(api.management).toHaveBeenCalledTimes(1);
    await click("刷新");
    await click("放弃修改并继续");
    expect(api.management).toHaveBeenCalledTimes(2);
    expect(auto().checked).toBe(false);
    await act(async () => auto().click());
    await click("Telegram");
    expect(dialog()?.textContent).toContain("切换到 Telegram");
    await click("继续编辑");
    expect(auto().checked).toBe(true);
    await click("Telegram");
    await click("放弃修改并继续");
    expect(button("Telegram").getAttribute("aria-pressed")).toBe("true");
    expect(api.changeManagement).not.toHaveBeenCalled();
  });
});

it("routes to each existing task type without mixing operations or fabricating counters", async () => {
  const { TaskWorkspace } = await import("./task-workspace");
  await act(async () => root.render(<TaskWorkspace initialTab="publisher" onNotify={vi.fn()} onOpenSession={vi.fn()} />));
  const nav = container.querySelector('nav[aria-label="任务类型"]')!;
  expect([...nav.querySelectorAll("button")].map(b => b.textContent?.replace(/\d+$/, ""))).toEqual(["定时任务", "本地计划", "推送", "告警"]);
  expect(nav.querySelector("button")!.querySelector("span")).toBeNull();
  expect(nav.querySelector('[aria-pressed="true"] span')?.textContent).toBe(String(data.publishers.length));
  expect(container.textContent).toContain("Fixture report");
  expect(container.textContent).not.toContain("Fixture alert");
  await click("本地计划");
  expect(container.textContent).toContain("Fixture local task");
  expect(container.textContent).toContain("接入本地计划");
  expect(container.textContent).not.toContain("新增告警");
  await click("告警");
  expect(container.textContent).toContain("Fixture alert");
  expect(container.textContent).toContain("新增告警");
  expect(container.textContent).not.toContain("Fixture local task");
  expect(api.changeManagement).not.toHaveBeenCalled();
});

it("moves keyboard focus between resource controls without activating or discarding drafts", async () => {
  await show("channels");
  const nav = container.querySelector('[aria-label="渠道设置分类"]')!;
  const items = nav.querySelectorAll("button");
  const key = (key: string) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  items[0]!.focus();
  key("ArrowRight");
  expect(document.activeElement).toBe(items[1]);
  expect(items[0]!.getAttribute("aria-pressed")).toBe("true");
  key("End");
  expect(document.activeElement).toBe(items[3]);
  key("ArrowRight");
  expect(document.activeElement).toBe(items[0]);
  key("ArrowLeft");
  expect(document.activeElement).toBe(items[3]);
  key("Home");
  expect(document.activeElement).toBe(items[0]);
  expect(api.changeManagement).not.toHaveBeenCalled();
});
