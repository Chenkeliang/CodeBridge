// @vitest-environment jsdom
import type { AgentProfile, AgentSession } from "@/lib/types";
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { AgentRail, SessionHeader, SessionPanel } from "./session-chrome";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const agent: AgentProfile = {
  agent_id: "pi",
  display_name: "Pi",
  adapter: "sdk",
  status: "healthy",
  capabilities: [],
  models: [],
  session_features: [],
};

const session: AgentSession = {
  session_id: "session-1",
  agent_id: "pi",
  provider_session_id: null,
  task_record_id: null,
  model: null,
  effort: null,
  permission_mode: null,
  cwd: "/workspace",
  additional_directories: [],
  title: "什么是离散数据",
  status: "active",
  pinned_at: null,
  archived_at: null,
  created_at: "2026-08-18T00:00:00.000Z",
  updated_at: "2026-08-18T00:00:00.000Z",
};

function panelProps(): ComponentProps<typeof SessionPanel> {
  return {
    agent,
    activeSessionCount: 1,
    area: "agents",
    archivedSessionCount: 0,
    loading: false,
    query: "",
    sessions: [session],
    selectedSessionId: session.session_id,
    showArchived: false,
    onClose: vi.fn(),
    onCreate: vi.fn(),
    onQuery: vi.fn(),
    onRefresh: vi.fn(),
    onSession: vi.fn(),
    onUpdateSession: vi.fn(async () => undefined),
    onDeleteSession: vi.fn(async () => undefined),
    onToggleArchived: vi.fn(),
  };
}

describe("SessionPanel menus", () => {
  it("shows the current run only and leaves the title and status accessible without motion", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    for (const [runState, waiting, pose, label] of [
      ["running", false, "work", "运行中"], ["running", true, "wait", "等待确认"],
      ["paused", false, "hmm", "已暂停"], ["idle", false, undefined, null],
    ] as const) {
      act(() => root.render(<SessionHeader agent={agent} session={session} menuOpen={false}
        menuView="actions" panelOpen={false} renameDraft="" runState={runState} waiting={waiting}
        onDelete={vi.fn()} onMenu={vi.fn()} onMenuView={vi.fn()} onRenameDraft={vi.fn()}
        onTogglePanel={vi.fn()} onUpdate={vi.fn()}/>));
      const status = host.querySelector('[role=status]');
      expect(status?.getAttribute("aria-label") ?? null).toBe(label);
      expect(status?.querySelector("[data-pose]")?.getAttribute("data-pose")).toBe(pose);
      if (status) expect(status.querySelector(".cb-run-indicator")?.classList.contains(
        pose==="work" ? "bg-success" : "bg-warning"
      )).toBe(true);
      expect(host.querySelector("#cb-thread-title")).not.toBeNull();
    }
    act(() => root.unmount());
    host.remove();
  });

  it("keeps a hostile Session title inside the variable header region", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    act(() => root.render(<SessionHeader
      agent={agent}
      menuOpen={false}
      menuView="actions"
      onDelete={vi.fn()}
      onMenu={vi.fn()}
      onMenuView={vi.fn()}
      onRenameDraft={vi.fn()}
      onTogglePanel={vi.fn()}
      onUpdate={vi.fn()}
      panelOpen
      renameDraft=""
      runState="running"
      session={{ ...session, title: "x".repeat(10_000) }}
    />));

    const header = host.querySelector("header");
    const variable = header?.firstElementChild;
    const actions = header?.lastElementChild;
    expect(variable?.className).toContain("min-w-0");
    expect(variable?.className).toContain("flex-1");
    expect(variable?.className).toContain("overflow-hidden");
    const trigger = variable?.querySelector('button[aria-haspopup="dialog"]');
    expect(trigger?.querySelector("#cb-thread-title")?.classList.contains("truncate")).toBe(true);
    expect(trigger?.textContent).toContain(agent.display_name);
    expect(trigger?.textContent).not.toContain("会话列表");
    expect(actions?.className).toContain("shrink-0");
    expect(host.querySelector('[aria-label="Session 操作"]')).not.toBeNull();

    act(() => root.unmount());
    host.remove();
  });

  it("opens Skills as a first-class navigation destination", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const onArea = vi.fn();
    act(() => root.render(<AgentRail area="agents" theme="paper" onArea={onArea} onTheme={vi.fn()} />));

    const button = host.querySelector('button[aria-label="Skills"]');
    expect(button).not.toBeNull();
    act(() => button!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(onArea).toHaveBeenCalledWith("skills");

    act(() => root.unmount());
    host.remove();
  });

  it("closes a Session row menu after clicking elsewhere", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    act(() => root.render(<SessionPanel {...panelProps()} />));

    const menuButton = host.querySelector(`button[aria-label="管理 ${session.title}"]`);
    if (!menuButton) throw new Error("Expected Session menu button");
    act(() => menuButton.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(host.textContent).toContain("置顶");

    act(() => document.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    expect(host.textContent).not.toContain("置顶");

    act(() => root.unmount());
    host.remove();
  });
});
