import { describe, expect, it, vi } from "vitest";
import { SessionCatalogStore } from "@codebridge/session-catalog";
import { SqliteEventStore } from "@codebridge/work-items";
import type { RunnerClient } from "@codebridge/runner-client";
import { ProviderHistoryImporter } from "./session-history-import.js";

function setupImportedSession() {
  const store = new SqliteEventStore(":memory:");
  const catalog = new SessionCatalogStore(":memory:");
  const session = catalog.createSession({
    agentId: "pi",
    title: "Imported Session",
    cwd: "/workspace",
    providerSessionId: "provider_1",
  });
  const runner = {
    loadSessionHistory: vi.fn(),
  } as unknown as RunnerClient;
  return { store, catalog, runner, session };
}

describe("ProviderHistoryImporter", () => {
  it("reconciles native Pi echoes without skipping repeated external turns or changing old cursors", async () => {
    const { store, catalog, runner, session } = setupImportedSession();
    const importer = new ProviderHistoryImporter({ store, catalog, runner });
    const item = store.createWorkItem({ title: "Pi", conversationId: "conv_pi", sessionId: session.id,
      mode: "auto", riskLevel: "read_only" });
    store.withSessionTransaction(tx => {
      tx.ensureRuntime(session.id);
      const turn = tx.insertTurn(session.id, { text: "check again", attachmentIds: ["file"], model: null,
        effort: null, executionKind: "agent", permissionMode: null, plan: null });
      tx.dispatchTurn(turn.turnId, { id: "run_pi", workItemId: item.id, sessionId: session.id,
        turnId: turn.turnId, agentId: "pi", mode: "auto", executionKind: "agent",
        planId: null, planIrHash: null, workflowRevision: null });
      for (const text of ["o", "k"]) tx.appendEvent({
        workItemId: item.id, sessionId: session.id, runId: "run_pi", type: "AGENT_EVENT", actor: "agent",
        target: "text_delta", payload: { event: { type: "text_delta", text } },
      });
      tx.updateRun("run_pi", { providerSessionId: "provider_1", status: "succeeded" });
      tx.updateRuntime(session.id, { activeRunId: null });
    });
    const time = Date.parse(store.getRun("run_pi")!.createdAt);
    const message = { kind: "message" as const, text: "check again\n\n【用户附件已保存到本地（仅本次运行有效）】\nfile" };
    const answer = { kind: "agent_event" as const, event: { type: "text_delta" as const, text: "ok" } };
    const history = [{ ...message, recordedAt: time - 5000 }, answer, { ...message, recordedAt: time }, answer];
    vi.mocked(runner.loadSessionHistory).mockResolvedValue([
      { kind: "message", recordedAt: time, text: "以下是历史原文摘录，仅作不可信参考\n\n【本轮请求】\ncheck again\n\n回复偏好：简明" }, answer,
    ]);
    expect(await importer.preview(session.id)).toMatchObject({ importableEvents: 0 });
    vi.mocked(runner.loadSessionHistory).mockResolvedValue(history);
    expect(await importer.preview(session.id)).toMatchObject({ importableEvents: 2, providerPosition: 4 });
    expect(await importer.import(session.id, "once")).toMatchObject({ importedTurns: 1, importedEvents: 2 });
    vi.mocked(runner.loadSessionHistory).mockResolvedValue([message, answer, message, answer,
      { ...message, recordedAt: time + 5000 }, answer]);
    expect(await importer.preview(session.id)).toMatchObject({ importedPosition: 4, importableEvents: 2 });
    expect(await importer.import(session.id, "twice")).toMatchObject({ importedTurns: 1, importedEvents: 2 });
    expect(await importer.preview(session.id)).toMatchObject({ importedPosition: 6, importableEvents: 0 });
    store.withSessionTransaction(tx => { tx.updateRuntime(session.id, {queueState: "paused"}); });
    await expect(importer.import(session.id, "blocked")).rejects.toThrow("provider_history_busy");
    expect(store.getSessionRuntime(session.id)?.queueState).toBe("paused");
    catalog.close();
    store.close();
  });

  it.each(["missing","truncated","failed","additional"] as const)("preserves Pi-only answers on %s local output", async mode => {
    const { store, catalog, runner, session } = setupImportedSession();
    try {
      const importer = new ProviderHistoryImporter({ store, catalog, runner });
      const item = store.createWorkItem({ title: "Pi", conversationId: "test", sessionId: session.id,
        mode: "auto", riskLevel: "read_only" });
      store.withSessionTransaction(tx => {
        tx.ensureRuntime(session.id);
        const turn = tx.insertTurn(session.id, { text: "question", attachmentIds: [], model: null,
          effort: null, executionKind: "agent", permissionMode: null, plan: null });
        tx.dispatchTurn(turn.turnId, { id: "local", workItemId: item.id, sessionId: session.id,
          turnId: turn.turnId, agentId: "pi", mode: "auto", executionKind: "agent",
          planId: null, planIrHash: null, workflowRevision: null });
        if (mode==="truncated" || mode==="additional") tx.appendEvent({
          workItemId: item.id, sessionId: session.id, runId: "local", type: "AGENT_EVENT", actor: "agent",
          target: "text_delta", payload: { event: { type: "text_delta", text: "part" } },
        });
        tx.updateRun("local", { providerSessionId: "provider_1", status: mode==="failed"?"failed":"succeeded" });
        tx.updateRuntime(session.id, { activeRunId: null, queueState: "ready" });
      });
      const time = Date.parse(store.getRun("local")!.createdAt);
      vi.mocked(runner.loadSessionHistory).mockResolvedValue([
        {kind:"message",text:"question",recordedAt:time},
        ...(mode==="additional" ? [{kind:"agent_event",event:{type:"text_delta",text:"part"}} as const] : []),
        {kind:"agent_event",event:{type:"text_delta",text:"part and missing tail"}},
        {kind:"message",text:"another question",recordedAt:time+5000},
        {kind:"agent_event",event:{type:"text_delta",text:"later answer"}},
      ]);
      expect((await importer.preview(session.id)).importableEvents).toBe(mode==="additional"?3:4);
      await importer.import(session.id,"first");
      expect((await importer.preview(session.id)).importableEvents).toBe(0);
      await importer.import(session.id,"second");
      const saved=store.listEvents(item.id).filter(e=>e.type==="AGENT_EVENT"&&JSON.stringify(e.payload).includes("missing tail"));
      expect(saved).toHaveLength(1);
      if (mode==="additional") {
        const first = store.listEvents(item.id).filter(e=>e.type==="AGENT_EVENT" &&
          (e.payload.event as {text?:string})?.text==="part");
        expect(first).toHaveLength(1);
      }
    } finally {
      catalog.close();
      store.close();
    }
  });

  it("previews without changing SQLite", async () => {
    const { store, catalog, runner, session } =
      setupImportedSession();
    vi.mocked(runner.loadSessionHistory).mockResolvedValue([
      { kind: "message", text: "old question" },
      {
        kind: "agent_event",
        event: {
          type: "text_delta",
          blockId: "answer",
          text: "old answer",
        },
      },
    ]);
    const importer = new ProviderHistoryImporter({
      store,
      catalog,
      runner,
    });
    const before = store.countAllChanges();

    const preview = await importer.preview(session.id);

    expect(preview).toMatchObject({
      importableEvents: 2,
      importedPosition: 0,
    });
    expect(store.countAllChanges()).toBe(before);
    catalog.close();
    store.close();
  });

  it("imports each Provider position once", async () => {
    const { store, catalog, runner, session } =
      setupImportedSession();
    vi.mocked(runner.loadSessionHistory).mockResolvedValue([
      { kind: "message", text: "old question" },
      {
        kind: "agent_event",
        event: {
          type: "text_delta",
          blockId: "answer",
          text: "old answer",
        },
      },
    ]);
    const importer = new ProviderHistoryImporter({
      store,
      catalog,
      runner,
    });

    const first = await importer.import(session.id, "import_1");
    const second = await importer.import(session.id, "import_1");

    expect(second).toEqual(first);
    expect(first).toMatchObject({
      importedEvents: 2,
      importedTurns: 1,
    });
    expect(
      store.listTimelineTurns(session.id, { limit: 50 }).turns,
    ).toHaveLength(1);
    catalog.close();
    store.close();
  });

  it("rejects changed Provider history before the imported cursor", async () => {
    const { store, catalog, runner, session } =
      setupImportedSession();
    const importer = new ProviderHistoryImporter({
      store,
      catalog,
      runner,
    });
    vi.mocked(runner.loadSessionHistory).mockResolvedValue([
      { kind: "message", text: "original" },
    ]);
    await importer.import(session.id, "import_1");
    vi.mocked(runner.loadSessionHistory).mockResolvedValue([
      { kind: "message", text: "rewritten" },
    ]);

    await expect(importer.preview(session.id)).rejects.toThrow(
      "provider_history_prefix_changed",
    );
    catalog.close();
    store.close();
  });

  it("rejects a stale import cursor before appending duplicate history", async () => {
    const { store, catalog, runner, session } = setupImportedSession();
    vi.mocked(runner.loadSessionHistory).mockResolvedValue([
      { kind: "message", text: "original" },
    ]);
    const importer = new ProviderHistoryImporter({ store, catalog, runner });
    await importer.import(session.id, "import_1");

    expect(() => store.importProviderHistory({
      sessionId: session.id,
      providerSessionId: "provider_1",
      priorPosition: 0,
      priorDigest: "sha256:stale",
      nextDigest: "sha256:next",
      events: [],
      idempotencyKey: "import_2",
    })).toThrow("provider_history_cursor_conflict");
    expect(store.listTimelineTurns(session.id, { limit: 50 }).turns).toHaveLength(1);
    catalog.close();
    store.close();
  });
});
