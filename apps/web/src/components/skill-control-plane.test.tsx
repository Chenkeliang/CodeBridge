// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SkillCatalogSnapshot } from "@/lib/types";

const apiMock = vi.hoisted(() => ({
  management: vi.fn(),
  skills: vi.fn(),
  pickSkillSource: vi.fn(),
  previewSkillAssignment: vi.fn(),
  previewSkillAdopt: vi.fn(),
  previewSkillGlobalState: vi.fn(),
  previewSkillUnmanage: vi.fn(),
  applySkillPlan: vi.fn(),
}));

vi.mock("@/lib/api", () => ({ api: apiMock,request:apiMock.management }));

import { SkillControlPlanePage } from "./skill-control-plane";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const snapshot: SkillCatalogSnapshot = {
  skills: [
    {
      id: "database-query",
      name: "database-query",
      description: "Query approved databases",
      source_path: "/Users/test/.agents/skills/database-query",
      source_kind: "shared",
      package_revision: "a".repeat(64),
      revision: "a".repeat(64),
      global_state: "enabled",
      ownership: "codebridge_managed",
      can_apply: true,
      tags: ["database", "readonly"],
      updated_at: "2026-08-24T00:00:00.000Z",
      targets: [
        { agent_id: "codex", delivery_mode: "shared_native", target_path: "/Users/test/.agents/skills/database-query", state: "follows_global", mutable: false, detail: null },
        { agent_id: "claude", delivery_mode: "symlink_projection", target_path: "/Users/test/.claude/skills/database-query", state: "linked", mutable: true, detail: "目标目录可见且 SKILL.md 可读" },
        { agent_id: "cursor", delivery_mode: "shared_native", target_path: "/Users/test/.agents/skills/database-query", state: "follows_global", mutable: false, detail: null },
        { agent_id: "opencode", delivery_mode: "shared_native", target_path: "/Users/test/.agents/skills/database-query", state: "follows_global", mutable: false, detail: null },
        { agent_id: "pi", delivery_mode: "shared_native", target_path: "/Users/test/.agents/skills/database-query", state: "follows_global", mutable: false, detail: null },
      ],
    },
    {
      id: "frontend-design",
      name: "frontend-design",
      description: "Build production interfaces",
      source_path: "/workspace/skills/frontend-design",
      source_kind: "adopted",
      package_revision: "b".repeat(64),
      revision: "b".repeat(64),
      global_state: "external",
      ownership: "external_observed",
      can_apply: true,
      tags: ["frontend"],
      updated_at: "2026-08-23T00:00:00.000Z",
      targets: [
        { agent_id: "codex", delivery_mode: "shared_native", target_path: "/Users/test/.agents/skills/frontend-design", state: "follows_global", mutable: false, detail: null },
        { agent_id: "claude", delivery_mode: "symlink_projection", target_path: "/Users/test/.claude/skills/frontend-design", state: "absent", mutable: true, detail: null },
        { agent_id: "cursor", delivery_mode: "shared_native", target_path: "/Users/test/.agents/skills/frontend-design", state: "follows_global", mutable: false, detail: null },
        { agent_id: "opencode", delivery_mode: "shared_native", target_path: "/Users/test/.agents/skills/frontend-design", state: "follows_global", mutable: false, detail: null },
        { agent_id: "pi", delivery_mode: "shared_native", target_path: "/Users/test/.agents/skills/frontend-design", state: "follows_global", mutable: false, detail: null },
      ],
    },
  ],
  targets: [
    { agent_id: "codex", display_name: "Codex", root_path: "/Users/test/.agents/skills", delivery_mode: "shared_native" },
    { agent_id: "claude", display_name: "Claude Code", root_path: "/Users/test/.claude/skills", delivery_mode: "symlink_projection" },
    { agent_id: "cursor", display_name: "Cursor", root_path: "/Users/test/.agents/skills", delivery_mode: "shared_native" },
    { agent_id: "opencode", display_name: "OpenCode", root_path: "/Users/test/.agents/skills", delivery_mode: "shared_native" },
    { agent_id: "pi", display_name: "Pi", root_path: "/Users/test/.agents/skills", delivery_mode: "shared_native" },
  ],
  summary: { total: 2, sources: 2, linked: 2, issues: 1 },
  scanned_at: "2026-08-24T00:00:00.000Z",
};

async function renderPage() {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => {
    root.render(<SkillControlPlanePage onNotify={() => {}} />);
    await Promise.resolve();
  });
  return { host, root };
}

function click(host: HTMLElement, text: string) {
  const button = [...host.querySelectorAll("button")].find((node) => node.textContent?.includes(text));
  if (!button) throw new Error(`button not found: ${text}`);
  act(() => button.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  return button as HTMLButtonElement;
}

beforeEach(() => {
  vi.clearAllMocks();
  apiMock.skills.mockResolvedValue(snapshot);
  apiMock.pickSkillSource.mockResolvedValue(snapshot);
  apiMock.previewSkillAssignment.mockResolvedValue({
    plan_id: "plan-1",
    kind: "assignment",
    skill_id: "database-query",
    package_revision: "a".repeat(64),
    source_path: "/Users/test/.agents/skills/database-query",
    target_path: "/Users/test/.claude/skills/database-query",
    expires_at: "2026-08-24T01:00:00.000Z",
    request: { agent_id: "claude", enabled: false },
    steps: [{ action: "remove_link", detail: "移除 Claude 软链" }],
    detail: null,
    can_apply: true,
  });
  apiMock.previewSkillAdopt.mockResolvedValue({
    plan_id: "plan-adopt", kind: "adopt", skill_id: "frontend-design",
    package_revision: "b".repeat(64), source_path: "/workspace/skills/frontend-design",
    target_path: "/Users/test/.agents/skills/frontend-design", expires_at: "2026-08-24T01:00:00.000Z",
    request: {}, steps: [{ action: "move", detail: "移动到共享目录" }], detail: null, can_apply: true,
  });
  apiMock.previewSkillGlobalState.mockResolvedValue({
    plan_id: "plan-global", kind: "global_state", skill_id: "database-query",
    package_revision: "a".repeat(64), source_path: "/Users/test/.agents/skills/database-query",
    target_path: "/Users/test/.agents/skills-disabled/database-query", expires_at: "2026-08-24T01:00:00.000Z",
    request: { enabled: false }, steps: [{ action: "move", detail: "移入停用目录" }], detail: null, can_apply: true,
  });
  apiMock.applySkillPlan.mockResolvedValue({ plan_id: "plan-1", transaction_id: "tx-1", snapshot });
});

describe("SkillControlPlanePage", () => {
  it("looks up only explicit operation tags and never grants or exposes owner-only actions",async()=>{
    const linked=structuredClone(snapshot);
    linked.skills[0]!.tags=["operation:sample.read","operation:sample.write","operation:sample.write","operation:secret","operation:!bad"];
    apiMock.skills.mockResolvedValue(linked);
    apiMock.management.mockResolvedValue({items:[
      {id:"sample.read",name:"查受阻原因",version:"v1",status:"published",adapter:"cli",risk:"read_only",visibility:"group",enabledGroups:1},
      {id:"sample.write",name:"提交修复",version:"v2",status:"disabled",adapter:"http",risk:"production_write",visibility:"group",
        expectedCount:1,messageRequest:true,groupConfirmation:true,confirmation:"requester"},
      {id:"secret",name:"隐藏的私聊操作",visibility:"owner_private"},
    ]});
    const view=await renderPage();
    expect(apiMock.management).not.toHaveBeenCalled();
    await act(async()=>click(view.host,linked.skills[0]!.name));
    expect(apiMock.management).toHaveBeenCalledWith("/v1/management/shared-operations");
    const dialog=view.host.querySelector("dialog")!;
    expect(dialog.textContent).toContain("查受阻原因");
    expect(dialog.textContent).toContain("1 个群有有效授权");
    expect(dialog.textContent).toContain("发起人可在原群确认");
    expect(dialog.textContent).not.toContain("须本人引用");
    expect(dialog.textContent).toContain("已停用");
    expect(dialog.textContent).not.toContain("隐藏的私聊操作");
    expect(apiMock.applySkillPlan).not.toHaveBeenCalled();
    act(()=>view.root.unmount());
    view.host.remove();
  });
  it("uses named Agent delivery states on cards and keeps the full package revision in details", async () => {
    const view = await renderPage();
    const first = view.host.querySelector(".resource-skill")!;
    expect(first.querySelector(".agent-chips > span")?.textContent).toBe("全部 5 个可见");
    expect(first.textContent).toContain("Claude Code");
    expect(first.textContent).not.toContain(snapshot.skills[0].package_revision.slice(0,8));
    expect(first.querySelector('[title="Claude Code · 目录可见"]')?.getAttribute("data-status")).toBe("visible");
    expect(view.host.querySelector('[title="Claude Code · 未分发"]')?.getAttribute("data-status")).toBe("idle");
    expect(view.host.querySelector('[title="Pi · 跟随全局 · 外部观察"]')?.getAttribute("data-status")).toBe("idle");
    click(view.host, snapshot.skills[0].name);
    const drawer = view.host.querySelector('dialog[aria-label="Skill 详情"]')!;
    expect(drawer.textContent).toContain(snapshot.skills[0].package_revision);
    expect(drawer.querySelectorAll(".agent-projections details")).toHaveLength(snapshot.targets.length);
    expect(apiMock.applySkillPlan).not.toHaveBeenCalled();
    act(() => view.root.unmount());
    view.host.remove();
  });

  it("surfaces an unrecognized projection and withholds its assignment control", async()=>{
    const old=structuredClone(snapshot);
    Object.assign(old.skills[0]!.targets[1]!,{state:"legacy_projection"});
    apiMock.skills.mockResolvedValueOnce(old);
    const view=await renderPage();
    expect(view.host.querySelector(".resource-skill .agent-chips > span")?.textContent).toBe("Claude Code 状态待核对");
    expect(view.host.textContent).not.toContain("undefined");
    click(view.host,"Agent 分发");
    expect(view.host.querySelector("tbody tr")?.textContent).toContain("状态待核对");
    expect(view.host.querySelector('button[aria-label*="database-query"][aria-label*="Claude Code"]')).toBeNull();
    click(view.host,"软链对账");
    expect(view.host.textContent).toContain("状态待核对");
    expect(apiMock.previewSkillAssignment).not.toHaveBeenCalled();
    act(()=>view.root.unmount());view.host.remove();
  });

  it("distinguishes several broken targets from ordinary partial distribution",async()=>{
    const partial=structuredClone(snapshot);
    partial.skills[0]!.targets[0]!.state="broken";
    partial.skills[0]!.targets[1]!.state="conflict";
    apiMock.skills.mockResolvedValueOnce(partial);
    const view=await renderPage();
    const card=view.host.querySelector(".resource-skill")!;
    expect(card.querySelector(".agent-chips > [data-status]")?.textContent).toBe("3 / 5 个可见 · 2 项分发异常");
    expect(card.textContent).toContain("全局启用");
    act(()=>view.root.unmount());view.host.remove();
  });

  it("loads the real catalog and filters without inventing records", async () => {
    const view = await renderPage();
    expect(view.host.textContent).toContain("database-query");
    expect(view.host.textContent).toContain("frontend-design");
    const input = view.host.querySelector('input[aria-label="搜索 Skill"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setter.call(input, "database");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(view.host.textContent).toContain("database-query");
    expect(view.host.textContent).not.toContain("frontend-design");
    act(() => view.root.unmount());
    view.host.remove();
  });

  it("previews before applying an Agent distribution and refreshes observed state", async () => {
    const view = await renderPage();
    click(view.host, "Agent 分发");
    expect(view.host.textContent).toContain("跟随全局");
    const toggle = view.host.querySelector('button[aria-label="移除 database-query 从 Claude Code"]') as HTMLButtonElement;
    await act(async () => {
      toggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(apiMock.previewSkillAssignment).toHaveBeenCalledWith({
      skill_id: "database-query",
      agent_id: "claude",
      enabled: false,
    });
    expect(view.host.textContent).toContain("/Users/test/.agents/skills/database-query");
    expect(view.host.textContent).toContain("/Users/test/.claude/skills/database-query");
    await act(async () => {
      click(view.host, "确认应用");
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(apiMock.applySkillPlan).toHaveBeenCalledWith("assignment", "plan-1");
    act(() => view.root.unmount());
    view.host.remove();
  });

  it("adopts a picked local Source and exposes reconciliation states", async () => {
    const view = await renderPage();
    await act(async () => {
      click(view.host, "添加 Skill");
      await Promise.resolve();
    });
    expect(apiMock.pickSkillSource).toHaveBeenCalledOnce();
    click(view.host, "frontend-design");
    await act(async () => {
      click(view.host, "纳管 Skill");
      await Promise.resolve();
    });
    expect(apiMock.previewSkillAdopt).toHaveBeenCalledWith("frontend-design");
    expect(view.host.textContent).toContain("移动到共享目录");
    act(() => view.root.unmount());
    view.host.remove();
  });

  it("previews global disable from the managed Skill drawer", async () => {
    const view = await renderPage();
    click(view.host, "database-query");
    await act(async () => {
      click(view.host, "全局停用");
      await Promise.resolve();
    });
    expect(apiMock.previewSkillGlobalState).toHaveBeenCalledWith("database-query", false);
    expect(view.host.textContent).toContain("移入停用目录");
    expect(view.host.querySelectorAll("dialog")).toHaveLength(1);
    expect(view.host.querySelector('dialog[aria-label="变更预览"]')).not.toBeNull();
    click(view.host,"取消");
    expect(view.host.querySelector('dialog[aria-label="Skill 详情"]')).not.toBeNull();
    expect(apiMock.applySkillPlan).not.toHaveBeenCalled();
    act(() => view.root.unmount());
    view.host.remove();
  });
});
