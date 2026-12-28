import type { WorkbenchEdit, WorkbenchLibrary, WorkbenchSidebar } from "@codebridge/core";
import type { RunnerClient } from "@codebridge/runner-client";
import { SessionCatalogStore } from "@codebridge/session-catalog";
import { SqliteEventStore } from "@codebridge/work-items";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createSessionApp, type SessionApiOptions } from "./session-api.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "workbench-library-"));
  const file = join(dir, "workbench-library.json");
  const catalog = new SessionCatalogStore(":memory:");
  const workItems = new SqliteEventStore(join(dir, "history.sqlite"));
  const db = new DatabaseSync(join(dir, "history.sqlite"));
  const authorizeDirectory = vi.fn(async (path: string) => ({ ok: path.startsWith("/workspace/"), path }));
  const pickDirectory = vi.fn(async (): Promise<{ ok: boolean; path?: string; cancelled?: boolean }> => ({
    ok: true,
    cancelled: true,
  }));
  const runner = { authorizeDirectory, pickDirectory } as unknown as RunnerClient;
  const options: SessionApiOptions = {
    catalog,
    workItems,
    runner,
    trashFile: join(dir, "trash.json"),
    agents: [{
      agentId: "codex",
      displayName: "Codex",
      status: "healthy",
      adapter: "acp",
      models: [],
      capabilities: [],
      sessionFeatures: [],
    }],
  };
  const session = catalog.createSession({ agentId: "codex", cwd: "/workspace/one" });
  const open = () => createSessionApp(options, "local-test");
  let app = open();
  onTestFinished(() => {
    db.close();
    workItems.close();
    catalog.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const request = (url: string, method: string, body?: unknown, headers?: Record<string, string>) =>
    app.request("http://localhost/v1/" + url, {
      method,
      headers: { authorization: "Bearer local-test", "content-type": "application/json", ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
  const sidebar = async () => {
    const res = await request("sessions?workbench=true&include_archived=true", "GET");
    return ((await res.json()) as { workbench: WorkbenchSidebar }).workbench;
  };
  const patch = (version: number, change: WorkbenchEdit, headers?: Record<string, string>) =>
    request("workbench/library", "PATCH", change, { "if-match": String(version), ...headers });
  const edit = async (version: number, change: WorkbenchEdit) => {
    const result = await patch(version, change);
    expect(result.status).toBe(200);
    return (await result.json()) as { id: string; library: WorkbenchLibrary };
  };
  return {
    catalog,
    db,
    workItems,
    session,
    file,
    request,
    edit,
    patch,
    sidebar,
    authorizeDirectory,
    pickDirectory,
    restart: () => {
      app = open();
    },
  };
}

describe("Workbench library", () => {
  it("keeps the optional index local and rejects stale writes before accessing paths", async () => {
    const { patch, request, authorizeDirectory } = fixture();
    const add: WorkbenchEdit = { action: "addProject", spaceId: "home", name: "Two", cwd: "/workspace/two" };
    expect(await (await request("sessions", "GET")).json()).not.toHaveProperty("workbench");
    for (
      const headers of [{ origin: "https://elsewhere.invalid" }, { "x-codebridge-run-id": "r" }, {
        host: "another.invalid",
      }] as Record<string, string>[]
    ) {
      expect((await patch(0, add, headers)).status).toBe(403);
      expect((await request("workbench/activity?days=1", "GET", undefined, headers)).status).toBe(403);
      expect(await (await request("sessions?workbench=true", "GET", undefined, headers)).json()).not.toHaveProperty(
        "workbench",
      );
    }
    expect((await patch(1, add)).status).toBe(409);
    expect((await patch(0, { ...add, name: " " })).status).toBe(422);
    expect(authorizeDirectory).not.toHaveBeenCalled();
    expect((await patch(0, { ...add, cwd: "/outside" })).status).toBe(403);
  });

  it("only fills the form on an explicit local pick, without changing the active session", async () => {
    const { request, catalog, session, pickDirectory, sidebar } = fixture();
    const pick = () => request("workbench/directories/pick", "POST");
    expect((await request("workbench/directories/pick", "POST", undefined, { "x-codebridge-run-id": "turn" })).status)
      .toBe(403);
    expect(pickDirectory).not.toHaveBeenCalled();
    expect(await (await pick()).json()).toEqual({ cancelled: true });
    pickDirectory.mockResolvedValueOnce({ ok: false, path: "/inaccessible" });
    expect((await pick()).status).toBe(403);
    pickDirectory.mockResolvedValueOnce({ ok: true, path: "/workspace/two" });
    expect(await (await pick()).json()).toEqual({ path: "/workspace/two" });
    expect(catalog.getSession(session.id)).toEqual(session);
    expect((await sidebar()).library?.revision).toBe(0);
  });

  it("creates one project session when the same submission overlaps a directory check", async () => {
    const { request, authorizeDirectory, catalog, sidebar } = fixture();
    const project = (await sidebar()).library!.projects[0]!;
    const waiting: Array<() => void> = [];
    authorizeDirectory.mockImplementation(path => new Promise(resolve => {
      waiting.push(() => resolve({ ok: true, path }));
    }));
    const count = catalog.listSessions().length;
    const create = () => request("sessions", "POST", {
      agent_id: "codex", folder_id: project.id, workbench_project: project.id, cwd: project.cwd,
    }, { "idempotency-key": "concurrent-create" });
    const replies = Promise.all([create(), create()]);
    await vi.waitFor(() => expect(waiting).toHaveLength(2));
    waiting.reverse().forEach(finish => finish());
    const [first, second] = await replies;
    expect([first.status, second.status]).toEqual([201, 201]);
    const session = await first.json();
    expect(await second.json()).toEqual(session);
    expect(await (await create()).json()).toEqual(session);
    const foreign = await request("sessions", "POST", {
      agent_id: "codex", folder_id: project.id, workbench_project: project.id, cwd: project.cwd,
    }, { "idempotency-key": "concurrent-create", "x-codebridge-run-id": "not-the-local-workbench" });
    expect(foreign.status).toBe(403);
    expect((await request("sessions", "POST", { agent_id: "codex", workbench_project: project.id },
      { "idempotency-key": "concurrent-create", origin: "https://another.invalid" })).status).toBe(403);
    expect(catalog.listSessions()).toHaveLength(count + 1);
  });

  it("rechecks the revision after authorizing a directory and never creates a session in a fallback directory", async () => {
    const { patch, edit, request, authorizeDirectory, catalog } = fixture();
    const add: WorkbenchEdit = { action: "addProject", spaceId: "home", name: "Two", cwd: "/workspace/two" };
    authorizeDirectory.mockImplementationOnce(async (path) => {
      await edit(0, { action: "addSpace", name: "Studio" });
      return { ok: true, path };
    });
    expect((await patch(0, add)).status).toBe(409);
    const { id } = await edit(1, add);
    const body = { agent_id: "codex", folder_id: id, workbench_project: id };
    expect((await request("sessions", "POST", body)).status).toBe(409);
    expect((await request("sessions", "POST", { ...body, cwd: "/workspace/other" })).status).toBe(409);
    const create = () => request("sessions", "POST", { ...body, cwd: add.cwd }, { "idempotency-key": "same" });
    authorizeDirectory.mockRejectedValueOnce(new Error("offline"));
    expect((await create()).status).toBe(503);
    const first = await (await create()).json();
    expect(first).toMatchObject({ cwd: add.cwd, folder_id: id });
    expect(await (await create()).json()).toEqual(first);
    expect(catalog.listSessions()).toHaveLength(2);
  });

  it("keeps the original cwd and restores empty groups without losing preferences", async () => {
    const { catalog, session, patch, edit, sidebar, file, restart } = fixture();
    const original = (await sidebar()).library!.assignment[session.id]!;
    expect((await patch(0, { action: "trashSpace", id: "home" })).status).toBe(422);
    expect((await patch(0, { action: "trashProject", id: original })).status).toBe(422);
    const space = await edit(0, { action: "addSpace", name: "Studio" });
    expect((await patch(1, { action: "addSpace", name: " studio " })).status).toBe(422);
    const target = await edit(1, { action: "addProject", spaceId: space.id, name: "Two", cwd: "/workspace/two" });
    await edit(2, { action: "favorite", id: session.id, value: true });
    await edit(3, { action: "moveSession", id: session.id, projectId: target.id });
    await edit(4, { action: "trashProject", id: original });
    await edit(5, { action: "restoreProject", id: original });
    await edit(6, { action: "moveProject", id: target.id, spaceId: "home" });
    await edit(7, { action: "trashSpace", id: space.id });
    await edit(8, { action: "restoreSpace", id: space.id });
    restart();
    const library = (await sidebar()).library!;
    expect(library.favorites).toEqual([session.id]);
    expect(library.assignment[session.id]).toBe(target.id);
    expect(library.revision).toBe(9);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(catalog.getSession(session.id)).toEqual(session);
    catalog.updateSession(session.id, { archived: true });
    expect((await patch(9, { action: "trashProject", id: target.id })).status).toBe(422);
  });

  it("leaves an unreadable index untouched and keeps old sessions accessible", async () => {
    const { file, patch, sidebar, catalog, session } = fixture();
    for (const invalid of ["{", "null", '{"revision":0,"spaces":[],"projects":[],"assignment":[],"favorites":[]}']) {
      writeFileSync(file, invalid);
      expect((await sidebar()).problem).toBeTruthy();
      expect((await patch(0, { action: "addSpace", name: "Test" })).status).toBe(503);
      expect(statSync(file).size).toBe(invalid.length);
      expect(catalog.getSession(session.id)).toBeDefined();
    }
  });

  it("does not move queued, running or paused work, or count imports, cancellations and scheduler receipts", async () => {
    const { db, edit, session, patch, request, sidebar, workItems } = fixture();
    const target = await edit(0, { action: "addProject", spaceId: "home", name: "Two", cwd: "/workspace/two" });
    const move: WorkbenchEdit = { action: "moveSession", id: session.id, projectId: target.id };
    const now = new Date().toISOString();
    db.prepare("INSERT INTO session_runtime(session_id,queue_state,updated_at) VALUES(?,'paused',?)").run(
      session.id,
      now,
    );
    for (const expected of ["paused", "running"]) {
      if (expected === "running") db.exec("UPDATE session_runtime SET active_run_id='test-run',queue_state='ready'");
      expect((await sidebar()).states[session.id]).toBe(expected);
      expect((await patch(1, move)).status).toBe(422);
    }
    db.exec("UPDATE session_runtime SET active_run_id=NULL");
    const insert = db.prepare(
      "INSERT INTO session_turns(turn_id,session_id,queue_position,status,message_json,version,created_at) VALUES(?,?,?,?,?,1,?)",
    );
    for (
      const [i, turn] of ["web", "feishu", "telegram", "turn_import_old", "cancelled", "task", "later-human", "old"]
        .entries()
    ) {
      insert.run(
        turn,
        session.id,
        i + 1,
        i === 4 ? "cancelled" : "queued",
        JSON.stringify({ actorRef: { channel: i < 3 ? turn : "web" } }),
        i === 7 ? new Date(Date.now() - 86400000 * 2).toISOString() : now,
      );
    }
    workItems.putIdempotencyResponse("session:message:" + session.id, "agent-task:attempt", {
      turn: { turnId: "task" },
    });
    expect((await sidebar()).states[session.id]).toBe("queued");
    expect((await patch(1, move)).status).toBe(422);
    expect(await (await request("workbench/activity?days=1", "GET")).json()).toEqual({
      web: 2,
      feishu: 1,
      telegram: 1,
      other: 0,
    });
    expect(await (await request("workbench/activity?days=7", "GET")).json()).toEqual({
      web: 3,
      feishu: 1,
      telegram: 1,
      other: 0,
    });
    for (const [index,channel] of ["slack","slack","unclassified"].entries()) {
      insert.run("live-" + index, session.id, 10 + index, "queued", JSON.stringify({actorRef:{channel}}), now);
    }
    insert.run("turn_import_slack", session.id, 15, "queued", JSON.stringify({actorRef:{channel:"slack"}}), now);
    expect(await (await request("workbench/activity?days=1", "GET")).json()).toEqual({
      web: 2, feishu: 1, telegram: 1, slack: 2, other: 1,
    });
    expect((await request("workbench/activity?days=2", "GET")).status).toBe(400);
  });
});
