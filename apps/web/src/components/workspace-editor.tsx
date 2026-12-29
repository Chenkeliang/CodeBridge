import type { WorkbenchEdit, WorkbenchProject, WorkbenchSpace } from "@codebridge/core";
import { useEffect, useRef, useState } from "react";
import type { AgentProfile, AgentSession } from "@/lib/types";
import type { WorkspaceView } from "@/lib/use-workspace";
import { api } from "@/lib/api";
import { messageOf, statusLabel } from "./workbench-shared";
import { BrandAgentIcon } from "./brand-agent-icon";
import { Check, Folder, LayerStack, X } from "./icons";
import { Button } from "./ui/button";

export type WorkspaceAction =
  | { kind: "addSpace" | "addProject"; space: WorkbenchSpace }
  | { kind: "renameSpace" | "trashSpace"; space: WorkbenchSpace }
  | { kind: "moveProject" | "renameProject" | "trashProject" | "start"; project: WorkbenchProject }
  | { kind: "renameSession" | "moveSession" | "trashSession" | "archiveSession"; session: AgentSession };

const labels = {
  addSpace: "新建工作空间",
  addProject: "添加项目目录",
  renameSpace: "重命名工作空间",
  trashSpace: "删除工作空间",
  moveProject: "移动项目目录",
  renameProject: "重命名项目",
  trashProject: "删除项目目录",
  start: "新建会话",
  renameSession: "重命名会话",
  moveSession: "移动会话",
  trashSession: "删除会话",
  archiveSession: "归档会话",
};

export interface WorkspaceActions {
  view: WorkspaceView;
  agents: AgentProfile[];
  agentId: string | null;
  onCreate: (project: WorkbenchProject, agent: string, title: string, open: boolean, key: string) => Promise<void>;
  onUpdate: (id: string, update: Record<string, unknown>) => Promise<boolean>;
  onChange: (edit: WorkbenchEdit) => Promise<void>;
}

export function WorkspaceEditor(
  { action, view, agents, agentId, onCreate, onChange, onUpdate, onClose }: WorkspaceActions & {
    action: WorkspaceAction;
    onClose: () => void;
  },
) {
  const ref = useRef<HTMLDialogElement>(null);
  const { kind } = action;
  const session = "session" in action ? action.session : null;
  const origin = session ? view.belongs.get(session.session_id) : undefined;
  const title = "session" in action
    ? action.session.title || "未命名会话"
    : "project" in action
    ? action.project.name
    : action.space.name;
  const [name, setName] = useState(kind.startsWith("rename") ? title : "");
  const [cwd, setCwd] = useState("");
  const [target, setTarget] = useState("");
  const [agent, setAgent] = useState(agentId ?? "");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const creation = useRef<{ input: string; key: string } | null>(null);
  const trash = kind.startsWith("trash");
  const move = kind.startsWith("move");
  const named = kind.startsWith("add") || kind.startsWith("rename") || kind === "start";
  const button = trash
    ? "移入回收站"
    : move
    ? "确认移动"
    : kind === "start"
    ? "创建并进入"
    : kind === "archiveSession"
    ? "确认归档"
    : kind === "addProject"
    ? "添加目录"
    : kind === "addSpace"
    ? "创建空间"
    : "保存";
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    dialog?.querySelector("input")?.select();
    return () => dialog?.close();
  }, []);

  async function selectDirectory() {
    if (busy) return;
    setBusy(true);
    setProblem("");
    try {
      const picked = await api.pickProject();
      if ("path" in picked) {
        setCwd(picked.path);
        if (!name.trim()) setName(picked.path.split(/[\\/]/).filter(Boolean).at(-1) ?? picked.path);
      }
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setBusy(false);
    }
  }

  async function submit(enter: boolean) {
    if (busy) return;
    const label = name.trim();
    if (named && kind !== "start" && !label) {
      setProblem("请填写名称");
      return;
    }
    if (move && !target) {
      setProblem("请选择目标位置");
      return;
    }
    setBusy(true);
    setProblem("");
    try {
      switch (action.kind) {
        case "start": {
          if (!agents.some((a) => a.agent_id === agent && a.status === "healthy")) {
            throw new Error("请选择已就绪的 Agent");
          }
          const input = JSON.stringify([agent, action.project.id, label]);
          if (creation.current?.input !== input) creation.current = { input, key: crypto.randomUUID() };
          await onCreate(action.project, agent, label, enter, creation.current.key);
          break;
        }
        case "addProject":
          await onChange({ action: action.kind, spaceId: action.space.id, name: label, cwd });
          break;
        case "addSpace":
          await onChange({ action: action.kind, name: label });
          break;
        case "renameSpace":
          await onChange({ action: action.kind, id: action.space.id, name: label });
          break;
        case "trashSpace":
          await onChange({ action: action.kind, id: action.space.id });
          break;
        case "renameProject":
          await onChange({ action: action.kind, id: action.project.id, name: label });
          break;
        case "trashProject":
          await onChange({ action: action.kind, id: action.project.id });
          break;
        case "moveProject":
          await onChange({ action: action.kind, id: action.project.id, spaceId: target });
          break;
        case "moveSession":
          await onChange({ action: action.kind, id: action.session.session_id, projectId: target });
          break;
        default: {
          const change = action.kind === "renameSession"
            ? { title: label }
            : action.kind === "archiveSession"
            ? { archived: true }
            : { archived: true, trashed: true };
          if (!await onUpdate(action.session.session_id, change)) throw new Error("未完成操作，请检查会话状态后重试");
        }
      }
      onClose();
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setBusy(false);
    }
  }
  const choices = kind === "moveProject"
    ? view.spaces.filter((s) => !s.trashed && s.id !== ("project" in action && action.project.spaceId))
    : [...view.byId.values()].filter((p) => p.id !== origin?.id);
  return (
    <dialog
      className="cb-edit"
      aria-label={labels[kind]}
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(e) => {
        if (!busy && e.target === e.currentTarget) onClose();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit(true);
        }}
      >
        <header>
          <h2>{labels[kind]}</h2>
          <Button size="icon" variant="ghost" type="button" aria-label="关闭" disabled={busy} onClick={onClose}>
            <X />
          </Button>
        </header>
        <div className="cb-edit-body">
          {!kind.startsWith("rename") && kind !== "addSpace" && (
            <p className="cb-edit-path">
              {kind === "addProject" ? <LayerStack /> : <Folder />}
              <span>{title}{"project" in action && action.project.cwd && <small>{action.project.cwd}</small>}</span>
            </p>
          )}
          {named && (
            <label>
              {kind === "start" ? "会话标题（可选）" : "名称"}
              <input
                disabled={busy}
                autoComplete="off"
                maxLength={kind.includes("Session") || kind === "start" ? 160 : 80}
                placeholder={kind === "start" ? "未命名会话" : "输入名称"}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
          )}
          {kind === "addProject" && (
            <>
              <div className="cb-path-picker">
                <label htmlFor="project-path">项目路径</label>
                <button type="button" disabled={busy} onClick={() => void selectDirectory()}>
                  <Folder size={15} />选择目录
                </button>
                <input
                  id="project-path"
                  spellCheck={false}
                  required
                  placeholder="/workspace/project"
                  disabled={busy}
                  autoComplete="off"
                  value={cwd}
                  onChange={(e) => setCwd(e.target.value)}
                />
              </div>
              <p>使用已有目录的绝对路径。保存前会检查访问权限。</p>
            </>
          )}
          {kind === "start" && (
            <fieldset disabled={busy}>
              <legend>使用 Agent</legend>
              <div className="cb-choices">
                {agents.map((a) => (
                  <button
                    key={a.agent_id}
                    type="button"
                    disabled={a.status !== "healthy"}
                    aria-pressed={a.agent_id === agent}
                    onClick={() => setAgent(a.agent_id)}
                  >
                    <BrandAgentIcon agentId={a.agent_id} className="size-4" />
                    <span>{a.display_name}</span>
                    {a.status !== "healthy"
                      ? <small>{statusLabel[a.status] ?? "未就绪"}</small>
                      : a.agent_id === agent && <Check />}
                  </button>
                ))}
              </div>
            </fieldset>
          )}
          {move && (
            <>
              <p>
                {kind === "moveProject"
                  ? "整个目录随会话一起移动，磁盘文件保持原位。"
                  : "只整理列表分组，运行目录和历史保持不变。"}
              </p>
              <div className="cb-choices">
                {choices.map((choice) => (
                  <button
                    key={choice.id}
                    type="button"
                    onClick={() => setTarget(choice.id)}
                    aria-pressed={target === choice.id}
                    disabled={busy}
                  >
                    {"spaceId" in choice ? <Folder /> : <LayerStack />}
                    <span>
                      {choice.name}
                      {"spaceId" in choice && (
                        <small>
                          {view.spaces.find((s) => s.id === choice.spaceId)?.name} · {(choice as WorkbenchProject).cwd}
                        </small>
                      )}
                    </span>
                    {target === choice.id && <Check />}
                  </button>
                ))}
                {!choices.length && <p>{kind === "moveProject" ? "请先新建另一个工作空间。" : "请先添加另一个目录。"}</p>}
              </div>
            </>
          )}
          {trash && (
            <p>
              {session
                ? "回收站中的会话可恢复。要永久删除，需在回收站单独确认。"
                : "仅移入工作台回收站，磁盘文件保留。请先移走其中的项目和会话。"}
            </p>
          )}
          {kind === "archiveSession" && <p>会话将从当前列表隐藏，可在「已归档」中恢复。</p>}
          {problem && <p role="alert">{problem}</p>}
        </div>
        <footer>
          <Button disabled={busy} type="button" variant="ghost" onClick={onClose}>取消</Button>
          {kind === "start" && (
            <Button
              type="button"
              disabled={busy}
              variant="outline"
              onClick={() => void submit(false)}
            >
              仅创建
            </Button>
          )}
          <Button type="submit" disabled={busy || (move && !target)} variant={trash ? "destructive" : "secondary"}>
            {busy ? "处理中…" : button}
          </Button>
        </footer>
      </form>
    </dialog>
  );
}
