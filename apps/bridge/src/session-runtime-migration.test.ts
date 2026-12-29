import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { SessionCatalogStore } from "@codebridge/session-catalog";
import { SessionCoordinator } from "@codebridge/session-coordinator";
import { defaultConfig } from "@codebridge/core";
import { followupSource } from "./task-followup.js";
import { SqliteEventStore } from "@codebridge/work-items";
import { SessionRuntimeMigration } from "./session-runtime-migration.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as
  typeof import("node:sqlite");

const tempDirectories: string[] = [];

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function createDataDir(): string {
  const directory = fs.mkdtempSync(
    path.join(process.cwd(), ".codebridge-session-runtime-migration-"),
  );
  tempDirectories.push(directory);
  return directory;
}

function createFixture() {
  const dataDir = createDataDir();
  const catalog = new SessionCatalogStore(path.join(dataDir, "sessions.sqlite"));
  const store = new SqliteEventStore(path.join(dataDir, "orchestration.sqlite"));
  const workItem = store.createWorkItem({
    id: "wi_legacy",
    title: "Legacy conversation",
    mode: "auto",
    conversationId: "conv_sess_legacy",
    riskLevel: "read_only",
  });
  const session = catalog.createSession({
    id: "sess_legacy",
    agentId: "pi",
    taskRecordId: workItem.id,
    title: "Legacy conversation",
  });
  const run = store.createRun({
    id: "run_legacy",
    workItemId: workItem.id,
    mode: "auto",
    executionKind: "agent",
  });
  return {
    dataDir,
    catalog,
    store,
    session,
    workItem,
    run,
  };
}

function insertDomainEvents(
  databasePath: string,
  events: Array<{
    sequence: number;
    workItemId: string;
    runId?: string | null;
    type: string;
    actor: string;
    target?: string | null;
    payload?: Record<string, unknown>;
  }>,
): void {
  const db = new DatabaseSync(databasePath);
  const statement = db.prepare(
    `INSERT INTO domain_events (
      event_id, schema_version, sequence, work_item_id, run_id, execution_kind, type,
      occurred_at, actor, target, input_hash, result_ref, payload
    ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
  );
  const now = new Date("2026-08-14T00:00:00.000Z");
  db.exec("BEGIN IMMEDIATE;");
  try {
    for (const event of events) {
      statement.run(
        `evt_${randomUUID().replaceAll("-", "")}`,
        event.sequence,
        event.workItemId,
        event.runId ?? null,
        event.runId ? "agent" : null,
        event.type,
        now.toISOString(),
        event.actor,
        event.target ?? null,
        JSON.stringify(event.payload ?? {}),
      );
    }
    db.exec("COMMIT;");
  } catch (error) {
    db.exec("ROLLBACK;");
    throw error;
  } finally {
    db.close();
  }
}

describe("Session runtime migration", () => {
  it("does not touch an unknown future schema", () => {
    const file = path.join(createDataDir(), "future.sqlite");
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA user_version = 2");
      expect(() => new SqliteEventStore(file)).toThrow("Unsupported session data version 2");
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 2 });
      expect(db.prepare("SELECT name FROM sqlite_schema").all()).toEqual([]);
    } finally { db.close(); }
  });

  it("skips fully migrated archives, but notices late data and cursor-independent drift", () => {
    const { store, catalog, workItem, session, dataDir, run } = createFixture();
    const migration = new SessionRuntimeMigration(catalog, store);
    const check = () => migration.run({ batchSize: 1000 });
    const db = new DatabaseSync(path.join(dataDir, "orchestration.sqlite"));
    try {
      catalog.updateSession(session.id, { archived: true });
      expect(check().migratedSessions).toBe(1);
      expect(check()).toMatchObject({ migratedSessions: 0, skippedSessions: 1 });
      const late = store.createWorkItem({
        title: "Late", mode: "auto", conversationId: "late", riskLevel: "read_only",
      });
      catalog.createSession({ agentId: "pi", taskRecordId: late.id, title: "Late" });
      expect(check()).toMatchObject({ migratedSessions: 1, skippedSessions: 1 });
      db.prepare("UPDATE runs SET status='failed' WHERE id=?").run(run.id);
      expect(check().migratedSessions).toBe(1);
      expect(store.getSessionRuntime(session.id)).toMatchObject({
        activeRunId: null, queueState: "paused", queuePauseReason: "failed",
      });
      expect(check()).toMatchObject({ migratedSessions: 0, skippedSessions: 2 });
      db.prepare("UPDATE session_runtime SET queue_state='ready' WHERE session_id=?").run(session.id);
      expect(check().migratedSessions).toBe(1);
      expect(store.getSessionRuntime(session.id)?.queueState).toBe("paused");
      expect(store.getWorkItem(workItem.id)?.sessionId).toBe(session.id);
    } finally { db.close(); store.close(); catalog.close(); }
  });

  it("keeps the repair marker transactional and heals late legacy writes after an interrupted upgrade", () => {
    const { store, catalog, workItem, run, dataDir } = createFixture();
    const file = path.join(dataDir, "orchestration.sqlite");
    const db = new DatabaseSync(file);
    const reopen = () => new SqliteEventStore(file);
    try {
      new SessionRuntimeMigration(catalog, store).run({ batchSize: 1000 });
      store.close();
      db.exec(`
        DROP TRIGGER cb_events_update;
        DROP INDEX session_turns_missing_kind;
        PRAGMA user_version=0;
        UPDATE runs SET workflow_revision='legacy';
        UPDATE domain_events SET execution_kind='flow' WHERE run_id IS NULL;
        UPDATE session_turns SET message_json=json_remove(message_json,'$.executionKind');
        CREATE TRIGGER reject_missing_kind BEFORE UPDATE ON session_turns
          BEGIN SELECT RAISE(ABORT, 'fixture interrupted'); END;
      `);
      expect(reopen).toThrow("fixture interrupted");
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 0 });
      expect(db.prepare("SELECT execution_kind FROM runs WHERE id=?").get(run.id)).toEqual({ execution_kind: "agent" });
      db.exec("DROP TRIGGER reject_missing_kind");
      const restored = reopen();
      try {
        expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 1 });
        expect(restored.getRun(run.id)?.executionKind).toBe("flow");
        expect(restored.listEvents(workItem.id).every(e => e.executionKind === (e.runId ? "flow" : null))).toBe(true);
        db.exec("UPDATE domain_events SET execution_kind='agent' WHERE run_id IS NOT NULL");
        expect(restored.listEvents(workItem.id).filter(e => e.runId).every(e => e.executionKind === "flow")).toBe(true);
        expect(db.prepare("SELECT json_extract(message_json, '$.executionKind') AS kind FROM session_turns")
          .get()).toEqual({ kind: "agent" });
      } finally { restored.close(); }
    } finally { db.close(); store.close(); catalog.close(); }
  });

  it("does not rewrite history on a second startup, even after reopening the database", () => {
    const { store, catalog, session, workItem, run, dataDir } = createFixture();
    const options = { batchSize: 1000 };
    new SessionRuntimeMigration(catalog, store).run(options);
    const stamp = store.getWorkItem(workItem.id)?.updatedAt;
    const before = store.getSessionRuntime(session.id);
    const id = store.getRun(run.id)?.turnId;
    store.close();
    const reopened = new SqliteEventStore(path.join(dataDir, "orchestration.sqlite"));
    try {
      expect(reopened.countAllChanges()).toBe(0);
      expect(new SessionRuntimeMigration(catalog, reopened).run(options).projectedEvents).toBe(0);
      expect(reopened.countAllChanges()).toBe(0);
      expect(reopened.getWorkItem(workItem.id)?.updatedAt).toBe(stamp);
      expect(reopened.getSessionRuntime(session.id)).toEqual(before);
      expect(reopened.getRun(run.id)?.turnId).toBe(id);
    } finally { reopened.close(); catalog.close(); }
  });

  it("repairs missing run bindings and stale execution kinds even when projection is current", () => {
    const f = createFixture();
    const { catalog, session, run, dataDir } = f;
    new SessionRuntimeMigration(catalog, f.store).run({ batchSize: 1000 });
    const turnId = f.store.getRun(run.id)!.turnId;
    const cursor = f.store.getProjectionCursor(session.id);
    f.store.close();
    const dbPath = path.join(dataDir, "orchestration.sqlite");
    const db = new DatabaseSync(dbPath);
    db.prepare("UPDATE runs SET turn_id=NULL,session_id=NULL WHERE id=?").run(run.id);
    db.prepare("UPDATE session_runtime SET active_run_id=NULL WHERE session_id=?").run(session.id);
    db.prepare("UPDATE domain_events SET execution_kind='flow' WHERE run_id=? OR run_id IS NULL").run(run.id);
    db.close();
    const store = new SqliteEventStore(dbPath);
    try {
      expect(new SessionRuntimeMigration(catalog,store).run({batchSize:1000}).projectedEvents).toBe(0);
      expect(store.getProjectionCursor(session.id)).toBe(cursor);
      expect(store.getRun(run.id)).toMatchObject({sessionId:session.id,turnId});
      expect(store.getSessionRuntime(session.id)?.activeRunId).toBe(run.id);
      expect(store.listEvents(f.workItem.id).every(event=>event.executionKind===(event.runId ? "agent" : null))).toBe(true);
    } finally { store.close(); catalog.close(); }
  });

  it("still checks dispatch evidence for a fully bound run", () => {
    const f = createFixture();
    const migration = new SessionRuntimeMigration(f.catalog, f.store);
    try {
      migration.run({batchSize:1000});
      insertDomainEvents(path.join(f.dataDir,"orchestration.sqlite"), [{
        sequence: 3, workItemId:f.workItem.id, runId:f.run.id, type:"TURN_DISPATCHED",
        actor:"system", target:"different-turn", payload:{turn_id:"different-turn"},
      }]);
      expect(()=>migration.run({batchSize:1000})).toThrow(/Conflicting session turn binding/);
    } finally { f.store.close(); f.catalog.close(); }
  });

  it.each(["feishu", "telegram"] as const)("keeps the original %s turn across two startups", channel => {
    const catalog = new SessionCatalogStore(":memory:");
    const dbPath = path.join(createDataDir(), "turns.sqlite");
    const store = new SqliteEventStore(dbPath);
    try {
      const coordinator = new SessionCoordinator(store, { maxQueuedTurns: 5 });
      const session = catalog.createSession({ agentId: "codex", cwd: "/example" });
      const conversationId = channel === "feishu" ? "oc_example|om_root" : "telegram:1234|9";
      const submitted = coordinator.submitTurn({
        sessionId: session.id, idempotencyKey: "om_root:message",
        message: { text: "核查示例", attachmentIds: [], model: "example", effort: "high", permissionMode: null,
          executionKind: "agent", plan: null, actorRef: { channel, id: channel === "feishu" ? "ou_example" : "1234" },
          ...(channel === "feishu" ? { replyContext: { deliveryMode: "group_post" as const, threadId: "omt_demo", alert: true as const } } : {}) },
        workItem: { title: "Example", mode: "auto", agentId: "codex", conversationId, workspaceScope: ["/example"], riskLevel: "read_only" },
        delivery: { channel, conversationId, replyToMessageId: "om_root", showThinking: false },
      });
      const runId = submitted.run!.id, turnId = submitted.turn.turnId;
      catalog.updateSession(session.id, { taskRecordId: submitted.workItemId });
      store.updateRunStatus(runId, "running");
      coordinator.finishRun({ sessionId: session.id, runId, status: "succeeded" });
      store.withSessionTransaction(tx => {
        expect(tx.claimDelivery(turnId, "worker", "2026-01-01T00:00:00Z", "2026-01-01T00:01:00Z")).toBe(true);
        expect(tx.ackDelivery(turnId, "worker", "om_sent")).toBe(true);
        expect(tx.completeDelivery(turnId, "worker")).toBe(true);
      });
      const before = store.getTurn(turnId)!;
      for (let i = 0; i < 2; i++) {
        new SessionRuntimeMigration(catalog, store).run({ batchSize: 1000 });
        expect(store.getTurn(turnId)).toEqual(before);
        expect(store.listDeliveries(channel)).toHaveLength(0);
        if (channel === "feishu") {
          expect(followupSource(store, catalog, defaultConfig(), runId, "om_root").origin.creatorId).toBe("ou_example");
          expect(() => followupSource(store, catalog, defaultConfig(), runId, "om_sent")).toThrow();
        }
      }
      if (channel === "feishu") {
        const db = new DatabaseSync(dbPath);
        try {
          db.prepare("UPDATE session_turns SET message_json=json_remove(message_json,'$.actorRef','$.replyContext') WHERE turn_id=?").run(turnId);
          const read = () => followupSource(store, catalog, defaultConfig(), runId, "om_root");
          expect(read().origin).toMatchObject({ creatorId: "ou_example", isGroup: true });
          expect(store.getTurn(turnId)!.message.actorRef).toBeUndefined();
          expect(() => followupSource(store, catalog, defaultConfig(), runId)).toThrow();
          const receipt = JSON.stringify(submitted);
          for (const field of ["turn.turnId", "turn.sessionId", "turn.dispatchedRunId", "workItemId", "run.id"]) {
            db.prepare("UPDATE idempotency_responses SET response=json_set(?, ?, 'other')").run(receipt, "$." + field);
            expect(read).toThrow();
          }
          db.exec("DELETE FROM idempotency_responses");
          expect(read).toThrow();
        } finally { db.close(); }
      }
    } finally { store.close(); catalog.close(); }
  });

  it("does not claim an unrelated cancelled turn at the same queue position", () => {
    const f = createFixture();
    const db = new DatabaseSync(path.join(f.dataDir, "orchestration.sqlite"));
    try {
      const value = JSON.stringify({ executionKind: "agent", text: "cancelled" });
      db.prepare(`INSERT INTO session_turns (turn_id, session_id, queue_position, status, message_json, version, created_at)
        VALUES ('turn_cancelled', ?, 1, 'cancelled', ?, 1, ?)`).run(f.session.id, value, f.run.createdAt);
      f.store.backfillRunTurns(f.session.id, f.workItem.id);
      expect(f.store.getTurn("turn_cancelled")).toMatchObject({ status: "cancelled", dispatchedRunId: null, message: { text: "cancelled" } });
      expect(f.store.getTurn(f.store.getRun(f.run.id)!.turnId!)?.queuePosition).toBe(2);
    } finally { db.close(); f.store.close(); f.catalog.close(); }
  });

  it("backfills Session bindings, Turns, runtime and projections", () => {
    const fixture = createFixture();
    const turnId = "turn_legacy";
    insertDomainEvents(path.join(fixture.dataDir, "orchestration.sqlite"), [
      {
        sequence: 3,
        workItemId: fixture.workItem.id,
        runId: fixture.run.id,
        type: "TURN_DISPATCHED",
        actor: "system",
        target: turnId,
        payload: { turn_id: turnId },
      },
      {
        sequence: 4,
        workItemId: fixture.workItem.id,
        runId: null,
        type: "MESSAGE_RECEIVED",
        actor: "user",
        target: turnId,
        payload: { message: "检查这个会话", attachment_ids: [] },
      },
      {
        sequence: 5,
        workItemId: fixture.workItem.id,
        runId: fixture.run.id,
        type: "AGENT_EVENT",
        actor: "agent",
        target: "answer_1",
        payload: {
          event: {
            type: "text_delta",
            blockId: "answer_1",
            phase: "final_answer",
            text: "已完成",
          },
        },
      },
      {
        sequence: 6,
        workItemId: fixture.workItem.id,
        runId: fixture.run.id,
        type: "RUN_SUCCEEDED",
        actor: "system",
        target: fixture.run.id,
        payload: {},
      },
    ]);

    const migration = new SessionRuntimeMigration(fixture.catalog, fixture.store);
    expect(migration.run({ batchSize: 4, maximumBatches: 1 })).toMatchObject({
      migratedSessions: 1,
      projectedEvents: expect.any(Number),
      conflicts: [],
    });
    expect(fixture.store.getProjectionCursor(fixture.session.id)).toBe(4);
    migration.run({ batchSize: 4 });
    expect(fixture.store.getWorkItemBySessionId(fixture.session.id)?.id)
      .toBe(fixture.workItem.id);
    expect(fixture.store.getRun(fixture.run.id)).toMatchObject({
      sessionId: fixture.session.id,
      turnId,
    });
    expect(fixture.store.getTurn(turnId)?.message.text).toBe("检查这个会话");
    expect(fixture.store.getSessionRuntime(fixture.session.id)?.activeRunId)
      .toBe(fixture.run.id);
    expect(fixture.store.getProjectionCursor(fixture.session.id)).toBe(6);
    expect(fixture.store.listTimelineTurns(fixture.session.id, { limit: 50 }).turns[0])
      .toMatchObject({
        status: "succeeded",
      });

    fixture.catalog.close();
    fixture.store.close();
  });

  it("projects no-Run legacy conversations without losing the user block", () => {
    const dataDir = createDataDir();
    const catalog = new SessionCatalogStore(path.join(dataDir, "sessions.sqlite"));
    const store = new SqliteEventStore(path.join(dataDir, "orchestration.sqlite"));
    const workItem = store.createWorkItem({
      id: "wi_norun",
      title: "Legacy unbound conversation",
      mode: "auto",
      conversationId: "conv_sess_norun",
      riskLevel: "read_only",
    });
    const session = catalog.createSession({
      id: "sess_norun",
      agentId: "pi",
      taskRecordId: workItem.id,
    });
    insertDomainEvents(path.join(dataDir, "orchestration.sqlite"), [
      {
        sequence: 2,
        workItemId: workItem.id,
        type: "MESSAGE_RECEIVED",
        actor: "user",
        target: "turn_norun_1",
        payload: { message: "先看一眼", attachment_ids: [] },
      },
      {
        sequence: 3,
        workItemId: workItem.id,
        type: "AGENT_EVENT",
        actor: "agent",
        target: "answer_1",
        payload: {
          event: {
            type: "text_delta",
            blockId: "answer_1",
            phase: "final_answer",
            text: "看到了",
          },
        },
      },
    ]);
    expect(store.listRuns(workItem.id)).toHaveLength(0);

    const migration = new SessionRuntimeMigration(catalog, store);
    const first = migration.run({ batchSize: 2, maximumBatches: 1 });
    expect(first.migratedSessions).toBe(1);
    expect(store.getProjectionCursor(session.id)).toBe(2);
    migration.run({ batchSize: 2 });
    expect(store.getProjectionCursor(session.id)).toBe(3);
    const timelinePage = store.listTimelineTurns(session.id, { limit: 50 });
    expect(timelinePage.turns).toHaveLength(1);
    const timeline = timelinePage.turns[0]!;
    expect(timeline.blocks).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "user_message" }),
      expect.objectContaining({ kind: "assistant" }),
    ]));

    catalog.close();
    store.close();
  });

  it("stops before writing when one Session has multiple active Runs", () => {
    const fixture = createFixture();
    fixture.store.createRun({
      id: "run_conflict_1",
      workItemId: fixture.workItem.id,
      mode: "auto",
      executionKind: "agent",
    });
    fixture.store.createRun({
      id: "run_conflict_2",
      workItemId: fixture.workItem.id,
      mode: "auto",
      executionKind: "agent",
    });
    const before = fixture.store.countAllChanges();

    expect(() => new SessionRuntimeMigration(fixture.catalog, fixture.store).run({
      batchSize: 1_000,
    })).toThrow("session_runtime_migration_conflict");
    expect(fixture.store.countAllChanges()).toBe(before);

    fixture.catalog.close();
    fixture.store.close();
  });

  it("resumes projection from its persisted cursor", () => {
    const fixture = createFixture();
    const turnId = "turn_resume";
    const totalEvents = 2_500;
    const events = [
      {
        sequence: 3,
        workItemId: fixture.workItem.id,
        runId: fixture.run.id,
        type: "TURN_DISPATCHED",
        actor: "system",
        target: turnId,
        payload: { turn_id: turnId },
      },
      {
        sequence: 4,
        workItemId: fixture.workItem.id,
        runId: fixture.run.id,
        type: "MESSAGE_RECEIVED",
        actor: "user",
        target: turnId,
        payload: { message: "继续", attachment_ids: [] },
      },
      ...Array.from({ length: totalEvents - 4 }, (_, index) => ({
        sequence: index + 5,
        workItemId: fixture.workItem.id,
        runId: fixture.run.id,
        type: "AGENT_EVENT",
        actor: "agent",
        target: `block_${index + 1}`,
        payload: {
          event: {
            type: "text_delta",
            blockId: `block_${index + 1}`,
            phase: "final_answer",
            text: `chunk-${index + 1}`,
          },
        },
      })),
    ];
    insertDomainEvents(path.join(fixture.dataDir, "orchestration.sqlite"), events);

    const migration = new SessionRuntimeMigration(fixture.catalog, fixture.store);
    migration.run({ batchSize: 1_000, maximumBatches: 1 });
    expect(fixture.store.getProjectionCursor(fixture.session.id)).toBe(1_000);
    migration.run({ batchSize: 1_000 });
    expect(fixture.store.getProjectionCursor(fixture.session.id)).toBe(totalEvents);

    fixture.catalog.close();
    fixture.store.close();
  });

  it("keeps existing Run bindings when legacy queue positions drift", () => {
    const fixture = createFixture();
    const secondRun = fixture.store.createRun({
      id: "run_second",
      workItemId: fixture.workItem.id,
      mode: "auto",
      executionKind: "agent",
    });
    fixture.store.updateRunStatus(fixture.run.id, "succeeded");
    fixture.store.updateRunStatus(secondRun.id, "succeeded");
    const migration = new SessionRuntimeMigration(fixture.catalog, fixture.store);
    migration.run({ batchSize: 1_000 });

    const databasePath = path.join(fixture.dataDir, "orchestration.sqlite");
    const database = new DatabaseSync(databasePath);
    const bindings = database
      .prepare(
        `SELECT turn_id, dispatched_run_id
         FROM session_turns
         WHERE session_id = ?
         ORDER BY queue_position ASC`,
      )
      .all(fixture.session.id) as Array<{
        turn_id: string;
        dispatched_run_id: string;
      }>;
    expect(bindings).toHaveLength(2);
    database.exec("BEGIN IMMEDIATE;");
    database
      .prepare("UPDATE session_turns SET queue_position = 99 WHERE turn_id = ?")
      .run(bindings[0]!.turn_id);
    database
      .prepare("UPDATE session_turns SET queue_position = 1 WHERE turn_id = ?")
      .run(bindings[1]!.turn_id);
    database
      .prepare("UPDATE session_turns SET queue_position = 2 WHERE turn_id = ?")
      .run(bindings[0]!.turn_id);
    database.exec("COMMIT;");
    database.close();

    expect(() => migration.run({ batchSize: 1_000 })).not.toThrow();

    const verification = new DatabaseSync(databasePath);
    const rebound = verification
      .prepare(
        `SELECT turn_id, dispatched_run_id
         FROM session_turns
         WHERE session_id = ?`,
      )
      .all(fixture.session.id) as Array<{
        turn_id: string;
        dispatched_run_id: string;
      }>;
    verification.close();
    expect(new Map(rebound.map((row) => [row.turn_id, row.dispatched_run_id])))
      .toEqual(new Map(bindings.map((row) => [row.turn_id, row.dispatched_run_id])));

    fixture.catalog.close();
    fixture.store.close();
  });
});
