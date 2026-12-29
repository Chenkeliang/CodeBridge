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
  it("keeps icon-only destinations labelled and describes the two independent counts",()=>{
    const host=document.body.appendChild(document.createElement("div"));
    const root=createRoot(host);
    try {
      act(()=>root.render(<AgentRail pending={3} personalDue={2} area="tasks" theme="paper" onArea={vi.fn()} onTheme={vi.fn()}/>));
      const tabs=host.querySelectorAll<HTMLButtonElement>(".cb-work > button");
      expect([...tabs].map(node=>node.ariaLabel)).toEqual(["运行总览","会话","自动化任务","待处理","更多"]);
      expect([...tabs].every(node=>node.querySelector("svg"))).toBe(true);
      expect(tabs[2]!.getAttribute("aria-current")).toBe("page");
      const description=(node:HTMLElement)=>host.querySelector("#"+node.getAttribute("aria-describedby"))?.textContent;
      expect(description(tabs[3]!)).toContain("3 项待处理");
      expect(description(tabs[4]!)).toContain("工作助手有 2 项");
    } finally {act(()=>root.unmount());host.remove();}
  });
  it("enters batch mode directly, keeps the selection on cancel and retains only failed items", async () => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const props = panelProps();
    const other = {...session,session_id:"session-2",title:"另一个会话"};
    const update = vi.fn(async (row:AgentSession) => row.session_id !== session.session_id);
    const click = async (label:string) => act(async()=>{
      const button = [...host.querySelectorAll("button")].find(el=>el.textContent===label);
      expect(button,label).toBeDefined();
      button!.click();
    });
    try {
      await act(async()=>root.render(<SessionPanel {...props} initialBatch sessions={[session,other]} onUpdateSession={update}/>));
      await act(async()=>host.querySelector<HTMLLabelElement>(".cb-session-check")!.click());
      expect(props.onSession).not.toHaveBeenCalled();
      await click("归档");
      expect(host.querySelectorAll("dialog")).toHaveLength(1);
      expect(host.querySelector(".cb-inline-decision")?.textContent).toContain(session.title);
      await click("取消");
      expect(host.querySelectorAll("input:checked")).toHaveLength(1);
      expect(update).not.toHaveBeenCalled();
      await act(async()=>host.querySelectorAll<HTMLLabelElement>(".cb-session-check")[1]!.click());
      await click("归档");
      await click("确认归档");
      expect(update).toHaveBeenCalledTimes(2);
      expect(update).toHaveBeenCalledWith(session,{archived:true});
      expect(host.querySelectorAll("input:checked")).toHaveLength(1);
      expect(host.querySelector("input:checked")?.getAttribute("aria-label")).toContain(session.title);
      expect(host.querySelector('[role="alert"]')?.textContent).toContain("未完成 1 项");
    } finally {await act(async()=>root.unmount());host.remove();}
  });

  it("presents the typed deletion check inside the picker and Escape cancels just that check",async()=>{
    const props = panelProps();
    const host=document.body.appendChild(document.createElement("div"));
    const root=createRoot(host);
    const erase = vi.fn();
    const onDelete:typeof props.onDeleteSession=async (row,confirmDelete)=>{
      if(await confirmDelete({title:"永久删除会话？",detail:row.title!,inputLabel:"输入 删除 确认",confirmLabel:"永久删除"})==="删除")erase();
    };
    try {
      await act(async()=>root.render(<SessionPanel {...props} showArchived initialTrash sessions={[{...session,trashed:true,archived_at:session.updated_at}]} onDeleteSession={onDelete}/>));
      await act(async()=>host.querySelector<HTMLButtonElement>(".cb-session-row button[aria-label]")!.click());
      for (const text of ["永久删除","下一步"]) {
        await act(async()=>[...host.querySelectorAll("button")].find(el=>el.textContent===text)!.click());
      }
      expect(host.querySelectorAll("dialog")).toHaveLength(1);
      expect(host.querySelector(".cb-inline-decision input")).not.toBeNull();
      await act(async()=>{host.querySelector("dialog")!.dispatchEvent(new Event("cancel",{cancelable:true}));});
      expect(host.querySelector(".cb-inline-decision")).toBeNull();
      expect(props.onClose).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(host.querySelector('[aria-label="关闭会话列表"]'));
      expect(erase).not.toHaveBeenCalled();
    } finally {await act(async()=>root.unmount());host.remove();}
  });

  it("locks a pending deletion, validates the confirmation text and keeps a failure visible in the list",async()=>{
    const props=panelProps();
    const host=document.body.appendChild(document.createElement("div"));
    const root=createRoot(host);
    let finish!:(result:boolean)=>void;
    const remove=vi.fn(()=>new Promise<boolean>(resolve=>{finish=resolve;}));
    const onDelete:typeof props.onDeleteSession=async (row,confirmDelete)=>{
      const value=await confirmDelete({title:"永久删除会话？",detail:row.title!,inputLabel:"输入 删除 确认",expectedInput:"删除",confirmLabel:"永久删除"});
      if(value==="删除") return remove();
    };
    try {
      await act(async()=>root.render(<SessionPanel {...props} showArchived initialTrash sessions={[{...session,trashed:true,archived_at:session.updated_at}]} onDeleteSession={onDelete}/>));
      await act(async()=>host.querySelector<HTMLButtonElement>(".cb-session-row button[aria-label]")!.click());
      for(const text of ["永久删除","下一步"]) await act(async()=>[...host.querySelectorAll("button")].find(el=>el.textContent===text)!.click());
      const input=host.querySelector<HTMLInputElement>(".cb-inline-decision input")!;
      const type=async (text:string)=>act(async()=>{
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(input,text);
        input.dispatchEvent(new Event("input",{bubbles:true}));
      });
      await type("删");
      expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
      await type("删除");
      await act(async()=>input.form!.requestSubmit());
      expect(remove).toHaveBeenCalledTimes(1);
      expect(host.querySelector("[inert]")).toBeTruthy();
      await act(async()=>{host.querySelector("dialog")!.dispatchEvent(new Event("cancel",{cancelable:true}));});
      expect(props.onClose).not.toHaveBeenCalled();
      await act(async()=>finish(false));
      expect(host.querySelector("[inert]")).toBeNull();
      expect(host.querySelector('[role="alert"]')!.textContent).toContain("永久删除未确认");
    } finally {await act(async()=>root.unmount());host.remove();}
  });

  it("clears trash-only restrictions when the parent returns to active sessions",async()=>{
    const props=panelProps(),host=document.body.appendChild(document.createElement("div")),root=createRoot(host);
    try {
      await act(async()=>root.render(<SessionPanel {...props} initialBatch initialTrash showArchived sessions={[]}/>));
      await act(async()=>root.render(<SessionPanel {...props} initialBatch showArchived={false}/>));
      await act(async()=>host.querySelector<HTMLLabelElement>(".cb-session-check")!.click());
      expect(host.querySelector("footer")!.textContent).toContain("移到回收站");
    } finally {await act(async()=>root.unmount());host.remove();}
  });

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

  it.each(["rename", "delete"] as const)("returns from header %s to actions on Escape", async menuView => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const onMenu = vi.fn(), onMenuView = vi.fn(), onUpdate = vi.fn(), onDelete = vi.fn();
    try {
      await act(async () => root.render(<SessionHeader agent={agent} session={session} menuOpen
        menuView={menuView} panelOpen={false} renameDraft="标题" runState="idle"
        onMenu={onMenu} onMenuView={onMenuView} onRenameDraft={vi.fn()}
        onTogglePanel={vi.fn()} onUpdate={onUpdate} onDelete={onDelete}/>));
      const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      await act(async () => { document.activeElement!.dispatchEvent(escape); });
      expect(escape.defaultPrevented).toBe(true);
      expect(onMenuView).toHaveBeenCalledWith("actions");
      expect(onMenu).not.toHaveBeenCalled();
      expect(onUpdate).not.toHaveBeenCalled();
      expect(onDelete).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("keeps the row actions inside the session dialog but outside its scroller", async () => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const props = panelProps();
    try {
      await act(async () => root.render(<SessionPanel {...props} />));
      const dialog = host.querySelector("dialog")!;
      const row = dialog.querySelector(`button[aria-label="管理 ${session.title}"]`)!;
      await act(async () => { row.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
      const rename = [...dialog.querySelectorAll("button")].find(el => el.textContent === "重命名")!;
      expect(rename).toBeDefined();
      expect(dialog.querySelector("#workbench-session-panel")!.contains(rename)).toBe(false);
      await act(async () => {
        rename.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        rename.click();
      });
      const name = dialog.querySelector<HTMLInputElement>(`#session-name-${session.session_id}`)!;
      expect(name.value).toBe(session.title);
      const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      await act(async () => { name.dispatchEvent(escape); });
      expect(escape.defaultPrevented).toBe(true);
      expect(row.getAttribute("aria-expanded")).toBe("false");
      expect(props.onClose).not.toHaveBeenCalled();
      expect(props.onUpdateSession).not.toHaveBeenCalled();
      expect(props.onSession).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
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
