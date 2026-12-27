import type { WorkbenchEdit, WorkbenchLibrary, WorkbenchProject, WorkbenchSidebar } from "@codebridge/core";
import { useCallback, useMemo, useState } from "react";
import { api } from "@/lib/api";
import type { AgentSession } from "@/lib/types";

export type WorkspaceView = ReturnType<typeof useWorkspace>;

// Old gateways keep their complete session list. There is no local shadow copy of
// the host's preferences and a detached project must never become a launch target.
function reconcile(data: WorkbenchLibrary | undefined, sessions: AgentSession[]) {
  const spaces = data?.spaces ?? [{ id: "home", name: "我的工作空间" }];
  const projects = [...data?.projects ?? []];
  const active = projects.filter((p) => !p.trashed);
  const byId = new Map(active.map((p) => [p.id, p]));
  const byPath = new Map(active.map((p) => [p.cwd, p]));
  const home = spaces.find((s) => !s.trashed)!;
  const belongs = new Map<string, WorkbenchProject>();
  for (const row of sessions) {
    let p = byId.get(data?.assignment[row.session_id] ?? row.folder_id ?? "") ?? byPath.get(row.cwd);
    if (!p) {
      // A newly imported session may arrive on the event stream before a catalog refresh.
      p = {
        id: "pending:" + row.session_id,
        name: row.cwd?.split(/[\\/]/).filter(Boolean).at(-1) || row.cwd || "未指定目录",
        spaceId: home.id,
        cwd: row.cwd,
      };
      byPath.set(row.cwd, p);
      projects.push(p);
    }
    belongs.set(row.session_id, p);
  }
  return { home, spaces, projects, belongs, byId, favorites: new Set(data?.favorites) };
}

export function useWorkspace(sessions: AgentSession[], selectedId: string | null) {
  const [sidebar, setSidebar] = useState<WorkbenchSidebar>();
  const [choice, setChoice] = useState<{ spaceId: string; projectId?: string }>();
  const data = sidebar?.library;
  const library = useMemo(() => reconcile(data, sessions), [sessions, data]);
  const selected = selectedId ? library.belongs.get(selectedId) : undefined;
  const project = selected ?? (choice?.projectId ? library.byId.get(choice.projectId) : undefined);
  const space = library.spaces.find((s) => s.id === (project?.spaceId ?? choice?.spaceId) && !s.trashed) ??
    library.home;
  const stale = !selectedId && !!choice && (space.id !== choice.spaceId || project?.id !== choice.projectId);
  const receive = useCallback((next?: WorkbenchSidebar) => {
    setSidebar((previous) =>
      previous?.library && next?.library && previous.library.revision > next.library.revision ? previous : next
    );
  }, []);
  const change = async (edit: WorkbenchEdit) => {
    if (!data) throw new Error("当前连接仅支持查看目录");
    const result = await api.changeLibrary(data.revision, edit);
    setSidebar((prev) =>
      (prev?.library?.revision ?? -1) > result.library.revision ? prev : {
        states: prev?.states ?? {},
        library: result.library,
      }
    );
    return result;
  };
  return { ...library, space, project, stale, choice, setChoice, change, receive, sidebar, editable: !!data };
}
