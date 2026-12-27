import type { WorkbenchEdit, WorkbenchLibrary, WorkbenchProject, WorkbenchSpace } from "@codebridge/core";
import type { Hono } from "hono";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isLocalManagementRequest } from "./local-management.js";
import type { SessionApiOptions } from "./session-api.js";

const same = (a: string, b: string) => a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase();
const validName = (value: unknown): value is string =>
  typeof value === "string" &&
  !!value.trim() && value.trim().length <= 80 && !/[\x00-\x1f\x7f]/.test(value);
const validPath = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 4096 && path.isAbsolute(value) && !/[\x00-\x1f\x7f]/.test(value);
export const localWorkbench = (request: Request) =>
  isLocalManagementRequest(request) && !request.headers.has("x-codebridge-run-id");

// Existing sessions, including archived ones, acquire a stable display group on read.
// Do not resolve paths on this host: the Runner owns directory authorization and may be remote.
export function workbenchLibrary(options: SessionApiOptions, trashFile: string) {
  const file = path.join(path.dirname(trashFile), "workbench-library.json");
  function read(): WorkbenchLibrary {
    const data: WorkbenchLibrary = fs.existsSync(file)
      ? JSON.parse(fs.readFileSync(file, "utf8"))
      : { revision: 0, spaces: [{ id: "home", name: "我的工作空间" }], projects: [], assignment: {}, favorites: [] };
    const validItem = (item: WorkbenchSpace) =>
      item && typeof item.id === "string" && !!item.id &&
      typeof item.name === "string" && !!item.name && (item.trashed === undefined || typeof item.trashed === "boolean");
    const home = Array.isArray(data?.spaces) && data.spaces.find((item) => item && !item.trashed);
    if (
      !home || !Number.isSafeInteger(data.revision) || data.revision < 0 || !data.spaces.every(validItem) ||
      !Array.isArray(data.projects) || !data.projects.every((p) =>
        validItem(p) &&
        (typeof p.cwd === "string" || p.cwd === null) &&
        data.spaces.some((s) => s.id === p.spaceId && (!s.trashed || p.trashed))
      ) ||
      !Array.isArray(data.favorites) || !data.favorites.every((id) => typeof id === "string") ||
      !data.assignment || Array.isArray(data.assignment) || typeof data.assignment !== "object" ||
      !Object.values(data.assignment).every((id) => typeof id === "string")
    ) {
      throw new Error("Invalid workbench library");
    }
    const projects = new Map(data.projects.filter((item) => !item.trashed).map((item) => [item.id, item]));
    const byPath = new Map(Array.from(projects.values(), (item) => [item.cwd, item]));
    const sessions = options.catalog.listSessions(undefined, { includeArchived: true });
    const assignment = new Map<string, string>();
    for (const session of sessions) {
      const cwd = session.cwd;
      let project = projects.get(data.assignment[session.id]) ?? projects.get(session.folderId ?? "") ??
        byPath.get(cwd);
      if (!project) {
        const key = "cwd-" + createHash("sha256").update(cwd ?? "").digest("hex").slice(0, 24);
        project = {
          id: data.projects.some((item) => item.id === key) ? key + "-" + data.revision : key,
          name: cwd ? path.basename(cwd) || cwd : "未指定目录",
          cwd,
          spaceId: home.id,
        };
        data.projects.push(project);
        projects.set(project.id, project);
        byPath.set(cwd, project);
      }
      assignment.set(session.id, project.id);
    }
    data.favorites = data.favorites.filter((id) => assignment.has(id));
    data.assignment = Object.fromEntries(assignment);
    return data;
  }

  function save(data: WorkbenchLibrary) {
    data.revision++;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = file + "." + randomUUID() + ".tmp";
    try {
      fs.writeFileSync(temporary, JSON.stringify(data) + "\n", { mode: 0o600, flag: "wx", flush: true });
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  function edit(data: WorkbenchLibrary, change: WorkbenchEdit): { id: string } | string {
    const spaceById = (id: string) => data.spaces.find((s) => s.id === id && !s.trashed);
    const projects = data.projects;
    const projectById = (id: string) => projects.find((p) => p.id === id && !p.trashed && spaceById(p.spaceId));
    const conflict = "目标已变更，请刷新后重试";
    const id = "id" in change ? change.id : randomUUID();
    if (typeof id !== "string") return conflict;
    if (change.action === "favorite" || change.action === "moveSession") {
      const session = options.catalog.getSession(id);
      if (!session || session.archivedAt) return "请先恢复会话";
      if (change.action === "favorite") {
        if (typeof change.value !== "boolean") return "请选择收藏状态";
        data.favorites = data.favorites.filter((item) => item !== id);
        if (change.value) data.favorites.push(id);
      } else {
        const target = projectById(change.projectId);
        if (!target) return conflict;
        if (options.workItems.workbenchStates()[id]) return "请先处理运行中或暂停的队列";
        data.assignment[id] = target.id;
      }
      return { id };
    }
    const space = data.spaces.find((item) => item.id === id);
    const project = projects.find((item) => item.id === id);
    const name = "name" in change && validName(change.name) ? change.name.trim() : "";
    const duplicate = (items: WorkbenchSpace[], label: string) =>
      items.find((item) =>
        item.id !== id && (!item.trashed || change.action !== "restoreProject") && same(item.name, label)
      );
    const siblings = (spaceId: string) => projects.filter((item) => item.spaceId === spaceId);
    switch (change.action) {
      case "addSpace":
      case "renameSpace":
      case "restoreSpace": {
        if (change.action !== "addSpace" && (!space || !!space.trashed !== (change.action === "restoreSpace"))) {
          return conflict;
        }
        const label = change.action === "restoreSpace" ? space!.name : name;
        if (!label) return "请输入 1–80 个字符的工作空间名称";
        const other = duplicate(data.spaces, label);
        if (other) return other.trashed ? "回收站中已有同名工作空间，请直接恢复" : "工作空间名称已存在";
        if (space) {
          space.name = label;
          delete space.trashed;
        } else data.spaces.push({ id, name: label });
        break;
      }
      case "trashSpace":
        if (!space || space.trashed) return conflict;
        if (data.spaces.filter((item) => !item.trashed).length < 2) return "至少保留一个工作空间";
        if (siblings(id).some((item) => !item.trashed)) return "请先移走或删除空间中的项目目录";
        space.trashed = true;
        break;
      case "addProject":
      case "moveProject":
      case "renameProject":
      case "restoreProject": {
        if (
          change.action !== "addProject" && (!project || !!project.trashed !== (change.action === "restoreProject"))
        ) return conflict;
        const spaceId = change.action === "addProject" || change.action === "moveProject"
          ? change.spaceId
          : project!.spaceId;
        if (!spaceById(spaceId)) return "请先恢复所属工作空间";
        const label = change.action === "addProject" || change.action === "renameProject" ? name : project!.name;
        if (!label) return "请输入 1–80 个字符的项目名称";
        const other = duplicate(siblings(spaceId), label);
        if (other) return other.trashed ? "回收站中已有同名目录，请直接恢复" : "该空间已有同名目录，请先改名";
        const cwd = change.action === "addProject" ? change.cwd : project!.cwd;
        if (change.action === "restoreProject" && projects.some((item) => !item.trashed && item.cwd === cwd)) {
          return "同路径的目录正在使用，请先整理该目录再恢复";
        }
        if (change.action === "addProject") {
          const previous = projects.find((item) => item.cwd === cwd);
          if (previous) return previous.trashed ? "回收站中已有此目录，请直接恢复" : "此路径已在项目目录中";
        }
        if (project) {
          project.spaceId = spaceId;
          project.name = label;
          delete project.trashed;
        } else projects.push({ id, spaceId, name: label, cwd });
        break;
      }
      case "trashProject":
        if (!project || project.trashed) return conflict;
        if (Object.values(data.assignment).includes(id)) return "请先移走目录中的会话，含已归档和回收站中的会话";
        project.trashed = true;
        break;
      default:
        return "不支持的整理操作";
    }
    return { id };
  }

  return {
    read,
    project(id: string): WorkbenchProject | undefined {
      return read().projects.find((item) => item.id === id && !item.trashed);
    },
    register(app: Hono) {
      // Picking a project is independent from adding a runtime working directory
      // to an existing session. Only the later library edit persists anything.
      app.post("/v1/workbench/directories/pick", async (c) => {
        if (!localWorkbench(c.req.raw)) return c.json({ error: "local_management_only" }, 403);
        if (!options.runner) return c.json({ error: "runner_unavailable", message: "未连接 Runner" }, 503);
        const result = await options.runner.pickDirectory().catch(() => null);
        if (result?.ok && result.cancelled) return c.json({ cancelled: true });
        if (result && !result.ok && result.path) {
          return c.json({
            error: "workspace_not_authorized",
            message: "Runner 无法读取所选目录，请检查访问权限或改选目录",
          }, 403);
        }
        if (!result?.ok || !validPath(result.path)) {
          return c.json({ error: "picker_unavailable", message: "无法打开目录选择器，可改为填写完整路径" }, 503);
        }
        return c.json({ path: result.path });
      });

      app.patch("/v1/workbench/library", async (c) => {
        if (!localWorkbench(c.req.raw)) return c.json({ error: "local_management_only" }, 403);
        const body: WorkbenchEdit | null = await c.req.json().catch(() => null);
        if (
          !body || typeof body !== "object" || typeof body.action !== "string" ||
          (body.action.startsWith("add") ? "id" in body : !("id" in body))
        ) {
          return c.json({ error: "invalid_project_edit" }, 400);
        }
        const unavailable = () =>
          c.json({ error: "library_unavailable", message: "无法读取工作空间索引，原会话和文件未改变" }, 503);
        const stale = () => c.json({ error: "library_changed", message: "目录已在其他窗口变更，请刷新后重试" }, 409);
        let data: WorkbenchLibrary;
        try {
          data = read();
        } catch {
          return unavailable();
        }
        if (c.req.header("if-match") !== String(data.revision)) return stale();
        if (body.action === "addProject") {
          if (!validPath(body.cwd)) return c.json({ error: "invalid_path", message: "请输入完整的绝对路径" }, 400);
          if (!options.runner) {
            return c.json({ error: "runner_unavailable", message: "无法核验目录，请先连接 Runner" }, 503);
          }
          const preview = edit(data, body);
          if (typeof preview === "string") return c.json({ error: "invalid_project_edit", message: preview }, 422);
          const result = await options.runner.authorizeDirectory(body.cwd).catch(() => null);
          if (!result) return c.json({ error: "runner_unavailable", message: "无法连接 Runner，请稍后重试" }, 503);
          if (!result.ok || !validPath(result.path ?? body.cwd)) {
            return c.json({
              error: "workspace_not_authorized",
              message: "目录不可访问，请核对路径与访问权限",
            }, 403);
          }
          body.cwd = result.path ?? body.cwd;
          // No async work between re-reading the revision and the atomic rename.
          try {
            data = read();
          } catch {
            return unavailable();
          }
          if (c.req.header("if-match") !== String(data.revision)) return stale();
        }
        const result = edit(data, body);
        if (typeof result === "string") return c.json({ error: "invalid_project_edit", message: result }, 422);
        try {
          save(data);
        } catch {
          return c.json({
            error: "library_write_failed",
            message: "无法保存工作空间，请检查本机目录的写权限和可用空间",
          }, 503);
        }
        return c.json({ ...result, library: data });
      });
      app.get("/v1/workbench/activity", (c) => {
        if (!localWorkbench(c.req.raw)) return c.json({ error: "local_management_only" }, 403);
        const days = Number(c.req.query("days"));
        if (![1, 7, 30].includes(days)) return c.json({ error: "invalid_window" }, 400);
        const now = Date.now();
        return c.json(
          options.workItems.workbenchActivity(
            new Date(now - days * 86_400_000).toISOString(),
            new Date(now).toISOString(),
          ),
        );
      });
    },
  };
}
