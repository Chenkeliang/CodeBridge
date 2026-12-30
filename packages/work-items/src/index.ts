import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { isBotChannel, type AgentEvent } from "@codebridge/core";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { initializeSessionRuntimeSchema } from "./session-schema.js";
import { projectSessionEvent } from "./session-projector.js";
import {
  appendSessionEventInTransaction,
  createSqliteSessionRuntimeTransaction,
  importProviderHistory,
  parseSessionTurnMessage,
  resolveRunExecutionKind,
} from "./session-runtime.js";
import type {
  ChannelDeliveryRow,
  QueuePauseReason,
  QueueState,
  ProviderHistoryImportInput,
  ProviderHistoryImportResult,
  ReplaySafety,
  RunAttempt,
  SessionRuntime,
  SessionEventInput,
  SessionTimelineBlock,
  SessionTimelineSegment,
  SessionTimelineTurn,
  SessionTurn,
  SessionTurnMessage,
  SessionTurnStatus,
  SessionRuntimeTransaction,
} from "./session-runtime.js";

export type {
  ChannelDeliveryInput,
  ChannelDeliveryRow,
  ChannelDeliveryStatus,
  ChannelActorRef,
  ImportedHistoryEntry,
  ProviderHistoryImportInput,
  ProviderHistoryImportResult,
  QueuePauseReason,
  QueueState,
  ReplaySafety,
  RunAttempt,
  SessionEventInput,
  SessionRuntime,
  SessionRuntimeTransaction,
  SessionRuntimeWorkItemInput,
  SessionRunSpec,
  SessionTimelineBlock,
  SessionTimelineSegment,
  SessionTimelineTurn,
  SessionTurn,
  SessionTurnMessage,
  SessionTurnStatus,
  TimelineTurnStatus,
} from "./session-runtime.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as
  typeof import("node:sqlite");

export type WorkItemStatus =
  | "created"
  | "exploring"
  | "planned"
  | "awaiting_input"
  | "awaiting_approval"
  | "executing"
  | "verifying"
  | "manual_review"
  | "completed"
  | "failed"
  | "cancelled";

export type WorkItemMode =
  | "auto"
  | "investigation"
  | "change"
  | "review"
  | "release"
  | "observe";

export type RiskLevel =
  | "read_only"
  | "workspace_write"
  | "git_write"
  | "production_write";

export type DomainEventType =
  | "WORK_ITEM_CREATED"
  | "SESSION_HISTORY_HYDRATED"
  | "MESSAGE_RECEIVED"
  | "RUN_CREATED"
  | "AGENT_EVENT"
  | "RUN_STARTED"
  | "RUN_SUCCEEDED"
  | "RUN_FAILED"
  | "RUN_CANCELLED"
  | "RUN_CANCEL_REQUESTED"
  | "RUN_INTERRUPTED"
  | "TURN_QUEUED"
  | "TURN_DISPATCHED"
  | "TURN_CANCELLED"
  | "DISCOVERY_STARTED"
  | "PROJECT_CANDIDATE_FOUND"
  | "PLAN_PROPOSED"
  | "PLAN_VALIDATED"
  | "APPROVAL_REQUESTED"
  | "APPROVAL_GRANTED"
  | "APPROVAL_REJECTED"
  | "STEP_STARTED"
  | "STEP_SUCCEEDED"
  | "STEP_SKIPPED"
  | "STEP_RETRYING"
  | "STEP_FAILED"
  | "BRANCH_SELECTED"
  | "ARTIFACT_CREATED"
  | "VERIFICATION_COMPLETED"
  | "WORK_ITEM_COMPLETED";

export type DomainEventActor =
  | "user"
  | "agent"
  | "system"
  | "adapter"
  | "channel";

export interface WorkItem {
  schemaVersion: 1;
  id: string;
  title: string;
  status: WorkItemStatus;
  mode: WorkItemMode;
  conversationId: string;
  sessionId: string | null;
  agentId: string | null;
  workflowId: string | null;
  workflowRevision: string | null;
  workspaceScope: string[];
  identifiers: Record<string, unknown>;
  contextRevision: number;
  riskLevel: RiskLevel;
  createdAt: string;
  updatedAt: string;
}

export interface CreateWorkItemInput {
  id?: string;
  title: string;
  mode: WorkItemMode;
  conversationId: string;
  sessionId?: string | null;
  agentId?: string | null;
  workflowId?: string | null;
  workflowRevision?: string | null;
  workspaceScope?: string[];
  identifiers?: Record<string, unknown>;
  contextRevision?: number;
  riskLevel: RiskLevel;
}

export interface DomainEvent {
  schemaVersion: 1;
  eventId: string;
  sequence: number;
  workItemId: string;
  runId: string | null;
  executionKind: ExecutionKind | null;
  type: DomainEventType;
  occurredAt: string;
  actor: DomainEventActor;
  target: string | null;
  inputHash: string | null;
  resultRef: string | null;
  payload: Record<string, unknown>;
}

export interface ContextUsage {
  used: number;
  size: number;
}

export interface AppendEventInput {
  workItemId: string;
  runId?: string | null;
  type: DomainEventType;
  actor: DomainEventActor;
  target?: string | null;
  inputHash?: string | null;
  resultRef?: string | null;
  payload?: Record<string, unknown>;
}

export type RunStatus =
  | "queued"
  | "running"
  | "waiting"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "interrupted";

export type ExecutionKind = "agent" | "flow";

export interface Run {
  schemaVersion: 1;
  id: string;
  workItemId: string;
  sessionId: string | null;
  turnId: string | null;
  mode: WorkItemMode;
  status: RunStatus;
  executionKind: ExecutionKind;
  agentId: string | null;
  planId: string | null;
  planIrHash: string | null;
  workflowRevision: string | null;
  terminalReason: string | null;
  replaySafety: ReplaySafety;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  cancelRequestedAt: string | null;
  cancelDeadlineAt: string | null;
  providerSessionId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateRunInput {
  id?: string;
  workItemId: string;
  sessionId?: string | null;
  turnId?: string | null;
  mode: WorkItemMode;
  executionKind: ExecutionKind;
  agentId?: string | null;
  planId?: string | null;
  planIrHash?: string | null;
  workflowRevision?: string | null;
  providerSessionId?: string | null;
}

export interface PersistedPlanStep {
  id: string;
  capabilityId: string | null;
  risk: "read_only" | "workspace_write" | "git_write" | "production_write" | "manual";
  dependsOn: string[];
  guard: string | null;
  approval: "none" | "required";
  branches: Array<{ when: string; next: string }>;
  purpose: string | null;
  successWhen?: string | null;
  retry?: { maxAttempts: number; delayMs: number } | null;
}

export interface PersistedPlan {
  schemaVersion: 1;
  planId: string;
  source: "workflow" | "agent_generated";
  workflowId: string;
  definitionRevision: string | null;
  planIrHash: string | null;
  sessionId: string | null;
  runId: string | null;
  steps: PersistedPlanStep[];
  createdAt: string;
}

export interface SavePlanInput {
  planId: string;
  source: PersistedPlan["source"];
  workflowId: string;
  definitionRevision: string | null;
  planIrHash?: string | null;
  sessionId?: string | null;
  runId?: string | null;
  steps: PersistedPlanStep[];
}

export type ArtifactKind = "output" | "diff" | "test_report" | "log" | "image" | "other";

export interface ArtifactRecord {
  id: string;
  workItemId: string;
  runId: string;
  stepId: string | null;
  kind: ArtifactKind;
  name: string;
  mimeType: string;
  content: string;
  contentHash: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface CreateArtifactInput {
  id?: string;
  workItemId: string;
  runId: string;
  stepId?: string | null;
  kind?: ArtifactKind;
  name: string;
  mimeType?: string;
  content: string;
  metadata?: Record<string, unknown>;
  actor?: DomainEventActor;
}

export type VerificationStatus = "passed" | "failed" | "skipped";

export interface VerificationRecord {
  id: string;
  workItemId: string;
  runId: string;
  stepId: string | null;
  validator: string;
  status: VerificationStatus;
  summary: string;
  artifactIds: string[];
  createdAt: string;
}

export interface RecordVerificationInput {
  id?: string;
  workItemId: string;
  runId: string;
  stepId?: string | null;
  validator: string;
  status: VerificationStatus;
  summary: string;
  artifactIds?: string[];
}

export interface MessageAttachmentRecord {
  schemaVersion: 1;
  id: string;
  workItemId: string;
  name: string;
  mimeType: string;
  dataBase64: string;
  byteSize: number;
  contentHash: string;
  createdAt: string;
}

export interface CreateMessageAttachmentInput {
  id?: string;
  workItemId: string;
  name: string;
  mimeType?: string;
  dataBase64: string;
}

type SqliteRow = Record<string, unknown>;

const STATUS_BY_EVENT: Partial<Record<DomainEventType, WorkItemStatus>> = {
  PLAN_PROPOSED: "planned",
  APPROVAL_REQUESTED: "awaiting_approval",
  RUN_CANCELLED: "cancelled",
  STEP_STARTED: "executing",
  VERIFICATION_COMPLETED: "verifying",
  STEP_FAILED: "failed",
  WORK_ITEM_COMPLETED: "completed",
};

const turnBindingMismatch = `t.dispatched_run_id IS NOT r.id OR EXISTS (
  SELECT 1 FROM domain_events e
  WHERE e.run_id = r.id AND e.type = 'TURN_DISPATCHED'
    AND e.work_item_id = r.work_item_id AND e.target IS NOT r.turn_id
)`;

export class SqliteEventStore {
  private readonly database: DatabaseSyncType;
  private transactionDepth = 0;

  constructor(databasePath: string) {
    if (databasePath !== ":memory:") {
      fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    }
    this.database = new DatabaseSync(databasePath);
    this.database.exec("PRAGMA busy_timeout = 5000;");
    const version = this.database.prepare("PRAGMA user_version").get()?.user_version;
    if (version !== 0 && version !== 1) {
      this.database.close();
      throw new Error("Unsupported session data version " + version);
    }
    if (databasePath !== ":memory:") {
      this.database.exec("PRAGMA journal_mode = WAL;");
    }
    this.database.exec(`
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS work_items (
        id TEXT PRIMARY KEY,
        schema_version INTEGER NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        mode TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        agent_id TEXT,
        workflow_id TEXT,
        workflow_revision TEXT,
        workspace_scope TEXT NOT NULL,
        identifiers TEXT NOT NULL,
        context_revision INTEGER NOT NULL,
        risk_level TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS domain_events (
        event_id TEXT PRIMARY KEY,
        schema_version INTEGER NOT NULL,
        sequence INTEGER NOT NULL,
        work_item_id TEXT NOT NULL,
        run_id TEXT,
        execution_kind TEXT CHECK (execution_kind IN ('agent', 'flow') OR execution_kind IS NULL),
        type TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        actor TEXT NOT NULL,
        target TEXT,
        input_hash TEXT,
        result_ref TEXT,
        payload TEXT NOT NULL,
        FOREIGN KEY (work_item_id) REFERENCES work_items(id),
        UNIQUE (work_item_id, sequence)
      );

      CREATE INDEX IF NOT EXISTS domain_events_work_item_sequence
        ON domain_events (work_item_id, sequence);

      CREATE INDEX IF NOT EXISTS domain_events_target_sequence
        ON domain_events (target, sequence);

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        schema_version INTEGER NOT NULL,
        work_item_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        execution_kind TEXT NOT NULL DEFAULT 'agent'
          CHECK (execution_kind IN ('agent', 'flow')),
        agent_id TEXT,
        plan_id TEXT,
        workflow_revision TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (work_item_id) REFERENCES work_items(id)
      );

      CREATE INDEX IF NOT EXISTS runs_work_item_created
        ON runs (work_item_id, created_at);

      CREATE TABLE IF NOT EXISTS message_attachments (
        id TEXT PRIMARY KEY,
        schema_version INTEGER NOT NULL,
        work_item_id TEXT NOT NULL,
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        data_base64 TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (work_item_id) REFERENCES work_items(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS message_attachments_work_item_created
        ON message_attachments (work_item_id, created_at);

      CREATE TABLE IF NOT EXISTS plans (
        plan_id TEXT PRIMARY KEY,
        schema_version INTEGER NOT NULL,
        source TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        definition_revision TEXT,
        session_id TEXT,
        run_id TEXT UNIQUE,
        steps TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS idempotency_responses (
        namespace TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        response TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (namespace, idempotency_key)
      );

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        step_id TEXT,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        metadata TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (work_item_id) REFERENCES work_items(id),
        FOREIGN KEY (run_id) REFERENCES runs(id)
      );
      CREATE INDEX IF NOT EXISTS artifacts_run_created ON artifacts (run_id, created_at);

      CREATE TABLE IF NOT EXISTS verifications (
        id TEXT PRIMARY KEY,
        work_item_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        step_id TEXT,
        validator TEXT NOT NULL,
        status TEXT NOT NULL,
        summary TEXT NOT NULL,
        artifact_ids TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (work_item_id) REFERENCES work_items(id),
        FOREIGN KEY (run_id) REFERENCES runs(id)
      );
      CREATE INDEX IF NOT EXISTS verifications_run_created ON verifications (run_id, created_at);
    `);
    for (const statement of [
      "ALTER TABLE runs ADD COLUMN workflow_revision TEXT",
      "ALTER TABLE plans ADD COLUMN plan_ir_hash TEXT",
      "ALTER TABLE runs ADD COLUMN plan_ir_hash TEXT",
    ]) {
      try { this.database.exec(statement); } catch { /* Existing databases already contain the column. */ }
    }
    try {
      initializeSessionRuntimeSchema(this.database);
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  createWorkItem(input: CreateWorkItemInput): WorkItem {
    const now = new Date().toISOString();
    const workItem: WorkItem = {
      schemaVersion: 1,
      id: input.id ?? createId("wi"),
      title: input.title,
      status: "created",
      mode: input.mode,
      conversationId: input.conversationId,
      sessionId: input.sessionId ?? null,
      agentId: input.agentId ?? null,
      workflowId: input.workflowId ?? null,
      workflowRevision: input.workflowRevision ?? null,
      workspaceScope: [...(input.workspaceScope ?? [])],
      identifiers: { ...(input.identifiers ?? {}) },
      contextRevision: input.contextRevision ?? 1,
      riskLevel: input.riskLevel,
      createdAt: now,
      updatedAt: now,
    };

    this.withTransaction(() => {
      this.database
        .prepare(
          `INSERT INTO work_items (
            id, schema_version, title, status, mode, conversation_id,
            session_id, agent_id, workflow_id, workflow_revision, workspace_scope,
            identifiers, context_revision, risk_level, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          workItem.id,
          workItem.schemaVersion,
          workItem.title,
          workItem.status,
          workItem.mode,
          workItem.conversationId,
          workItem.sessionId,
          workItem.agentId,
          workItem.workflowId,
          workItem.workflowRevision,
          JSON.stringify(workItem.workspaceScope),
          JSON.stringify(workItem.identifiers),
          workItem.contextRevision,
          workItem.riskLevel,
          workItem.createdAt,
          workItem.updatedAt,
        );
      if (workItem.sessionId) {
        this.database
          .prepare(
            `INSERT INTO session_runtime (
              session_id, active_run_id, queue_state, queue_pause_reason,
              last_event_sequence, version, updated_at
            ) VALUES (?, NULL, 'ready', NULL, 0, 1, ?)`,
          )
          .run(workItem.sessionId, workItem.createdAt);
      }
      this.appendEventInTransaction({
        workItemId: workItem.id,
        type: "WORK_ITEM_CREATED",
        actor: "system",
      });
    });

    return workItem;
  }

  getWorkItem(workItemId: string): WorkItem | undefined {
    const row = this.database
      .prepare("SELECT * FROM work_items WHERE id = ?")
      .get(workItemId);
    return row ? toWorkItem(row) : undefined;
  }

  getWorkItemBySessionId(sessionId: string): WorkItem | undefined {
    const row = this.database
      .prepare("SELECT * FROM work_items WHERE session_id = ?")
      .get(sessionId);
    return row ? toWorkItem(row) : undefined;
  }

  /** Read the queue index only. Never ship message payloads to the navigation tree. */
  workbenchStates(): Record<string, "running" | "paused" | "queued"> {
    const rows = this.database.prepare(`SELECT session_id, CASE
        WHEN active_run_id IS NOT NULL THEN 'running'
        WHEN queue_state = 'paused' THEN 'paused'
        ELSE 'queued' END AS state
      FROM session_runtime r
      WHERE active_run_id IS NOT NULL OR queue_state = 'paused' OR EXISTS (
        SELECT 1 FROM session_turns t WHERE t.session_id = r.session_id AND t.status = 'queued'
      )`).all() as { session_id: string; state: "running" | "paused" | "queued" }[];
    return Object.fromEntries(rows.map(row => [row.session_id, row.state]));
  }

  /** Live channel turns only. Imported history and automatic task submissions are not new user messages. */
  workbenchActivity(since: string, until: string): import("@codebridge/core").WorkbenchActivity {
    const result: import("@codebridge/core").WorkbenchActivity = { web: 0, feishu: 0, telegram: 0, other: 0 };
    // Drive the join from the much smaller runtime table. The existing session index
    // excludes dormant sessions before SQLite examines the JSON for the requested window.
    const rows = this.database.prepare(`SELECT
        CASE WHEN json_valid(t.message_json)
          THEN json_extract(t.message_json, '$.actorRef.channel') END AS channel,
        count(*) AS total
      FROM session_runtime r CROSS JOIN session_turns t
      WHERE r.updated_at >= ? AND t.session_id = r.session_id
        AND t.created_at >= ? AND t.created_at <= ?
        AND t.status <> 'cancelled' AND t.turn_id NOT GLOB 'turn_import_*'
        AND NOT EXISTS (
          SELECT 1 FROM idempotency_responses receipt
          WHERE receipt.namespace = 'session:message:' || t.session_id
            AND receipt.idempotency_key GLOB 'agent-task:*'
            AND CASE WHEN json_valid(receipt.response) THEN json_extract(receipt.response, '$.turn.turnId') END = t.turn_id
        )
      GROUP BY channel`).all(since, since, until);
    for (const { channel, total } of rows) {
      if (isBotChannel(channel)) {
        result.bots = (result.bots ?? 0) + Number(total);
        continue;
      }
      if (channel === "slack") {
        result.slack = Number(total);
        continue;
      }
      const key = channel === "web" || channel === "feishu" || channel === "telegram" ? channel : "other";
      result[key] += Number(total);
    }
    return result;
  }

  getSessionRuntime(sessionId: string): SessionRuntime | undefined {
    const row = this.database
      .prepare("SELECT * FROM session_runtime WHERE session_id = ?")
      .get(sessionId);
    return row ? toSessionRuntime(row) : undefined;
  }

  /**
   * First and latest ACP usage_update persisted for a session (context tokens in use / model window).
   * INDEXED BY: without ANALYZE stats SQLite picks the (target, sequence) index and scans every
   * session's usage rows; this keeps the lookup inside one work item.
   */
  getContextUsage(sessionId: string): { first: ContextUsage; latest: ContextUsage } | undefined {
    const workItemId = this.getWorkItemBySessionId(sessionId)?.id;
    if (!workItemId) return undefined;
    const read = (order: "ASC" | "DESC"): ContextUsage | undefined => {
      const row = this.database
        .prepare(
          `SELECT payload FROM domain_events INDEXED BY domain_events_work_item_sequence
           WHERE work_item_id = ? AND target = 'usage_update'
           ORDER BY sequence ${order} LIMIT 1`,
        )
        .get(workItemId) as { payload?: string } | undefined;
      const event = row?.payload
        ? (JSON.parse(row.payload) as { event?: { used?: unknown; size?: unknown } }).event
        : undefined;
      return typeof event?.used === "number" && typeof event.size === "number"
        ? { used: event.used, size: event.size }
        : undefined;
    };
    const latest = read("DESC");
    const first = latest && read("ASC");
    return latest && first ? { first, latest } : undefined;
  }

  getProviderObservation(sessionId: string, providerSessionId: string,
    target: "usage_update" | "session_info_update" | "available_commands_update" | "pi_session_metrics"):
    { payload: unknown; observedAt: string } | undefined {
    const workItemId = this.getWorkItemBySessionId(sessionId)?.id;
    if (!workItemId) return undefined;
    const row = this.database.prepare(`SELECT e.payload, e.occurred_at
      FROM domain_events e INDEXED BY domain_events_work_item_sequence
      JOIN runs r ON r.id = e.run_id AND r.session_id = ? AND r.provider_session_id = ?
      WHERE e.work_item_id = ? AND e.target = ? AND e.type = 'AGENT_EVENT'
        AND (e.target <> 'session_info_update' OR json_type(e.payload, '$.event.goal') IS NOT NULL)
      ORDER BY e.sequence DESC LIMIT 1`).get(sessionId, providerSessionId, workItemId, target) as
      { payload: string; occurred_at: string } | undefined;
    return row ? { payload: (JSON.parse(row.payload) as { event?: unknown }).event, observedAt: row.occurred_at } : undefined;
  }

  getTurn(turnId: string): SessionTurn | undefined {
    const row = this.database
      .prepare("SELECT * FROM session_turns WHERE turn_id = ?")
      .get(turnId);
    return row ? toSessionTurn(row) : undefined;
  }

  getTurnDelivery(turnId: string): {
    channel: string; sessionId: string; runId: string | null; conversationId: string; replyToMessageId: string;
  } | undefined {
    return this.database.prepare(`SELECT channel, session_id AS sessionId, run_id AS runId,
      conversation_id AS conversationId, reply_to_message_id AS replyToMessageId
      FROM channel_turn_delivery WHERE turn_id = ?`).get(turnId) as ReturnType<SqliteEventStore["getTurnDelivery"]>;
  }

  /** Only the original request and final answer, never tool output, drafts, thoughts or attachments. */
  listContextTurns(sessionId: string, source: {
    channel: string; actorId: string; conversationId: string | null; before?: number; limit: number;
  }): Array<{ turnId: string; createdAt: string; messageId: string | null; text: string; answer: string | null }> {
    const rows = this.database.prepare(`
      SELECT t.turn_id AS turnId, t.created_at AS createdAt, d.reply_to_message_id AS messageId,
        substr(json_extract(t.message_json, '$.text'), 1, 16385) AS text,
        (SELECT substr(group_concat(content, ''), 1, 16385) FROM (
          SELECT content FROM session_output_segments WHERE block_id = (
            SELECT block_id FROM session_timeline_blocks WHERE turn_id = t.turn_id
              AND run_id = r.id AND session_id = t.session_id AND kind = 'assistant' AND status = 'completed'
            ORDER BY block_index DESC LIMIT 1
          ) ORDER BY segment_index LIMIT 2
        )) AS answer
      FROM (
        SELECT turn_id, session_id, created_at, dispatched_run_id, message_json, queue_position
        FROM session_turns WHERE session_id = ? AND status = 'dispatched' AND queue_position < ?
        ORDER BY queue_position DESC LIMIT ?
      ) t
      JOIN runs r ON r.id = t.dispatched_run_id AND r.session_id = t.session_id
        AND r.turn_id = t.turn_id AND r.status = 'succeeded' AND r.execution_kind = 'agent'
      LEFT JOIN channel_turn_delivery d ON d.turn_id = t.turn_id
      WHERE json_extract(t.message_json, '$.actorRef.channel') = ?
        AND json_extract(t.message_json, '$.actorRef.id') = ?
        AND json_extract(t.message_json, '$.replyContext.temporary') IS NULL
        AND json_extract(t.message_json, '$.replyContext.alert') IS NULL
        AND ((? = 'web' AND d.turn_id IS NULL) OR
          (d.channel = ? AND d.conversation_id = ? AND d.session_id = t.session_id AND d.run_id = r.id))
      ORDER BY t.queue_position DESC`).all(sessionId, source.before ?? Number.MAX_SAFE_INTEGER,
        Math.min(80, Math.max(1, Math.floor(source.limit))), source.channel, source.actorId,
        source.channel, source.channel, source.conversationId);
    return rows as ReturnType<SqliteEventStore["listContextTurns"]>;
  }

  listQueuedTurns(
    sessionId: string,
    options: { afterPosition?: number; limit: number },
  ): {
    turns: SessionTurn[];
    total: number;
    nextCursor: number | null;
  } {
    const afterPosition = Math.max(0, Math.floor(options.afterPosition ?? 0));
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit)));
    const rows = this.database
      .prepare(
        `SELECT * FROM session_turns
         WHERE session_id = ? AND status = 'queued' AND queue_position > ?
         ORDER BY queue_position ASC
         LIMIT ?`,
      )
      .all(sessionId, afterPosition, limit + 1) as SqliteRow[];
    const totalRow = this.database
      .prepare(
        `SELECT COUNT(*) AS total FROM session_turns
         WHERE session_id = ? AND status = 'queued'`,
      )
      .get(sessionId) as { total?: number } | undefined;
    const hasMore = rows.length > limit;
    const turns = rows.slice(0, limit).map(toSessionTurn);
    return {
      turns,
      total: Number(totalRow?.total ?? 0),
      nextCursor: hasMore
        ? turns.at(-1)?.queuePosition ?? null
        : null,
    };
  }

  listTimelineTurns(
    sessionId: string,
    options: {
      before?: number;
      limit: number;
      contentBudgetBytes?: number;
    },
  ): {
    turns: SessionTimelineTurn[];
    previousCursor: number | null;
    truncatedBlockIds: string[];
  } {
    const limit = Math.max(1, Math.min(50, Math.floor(options.limit)));
    const before = Number.isFinite(options.before)
      ? Math.max(1, Math.floor(options.before!))
      : Number.MAX_SAFE_INTEGER;
    const contentBudget = Math.max(
      1,
      Math.min(
        1_048_576,
        Math.floor(options.contentBudgetBytes ?? 1_048_576),
      ),
    );
    const rows = this.database
      .prepare(
        `SELECT * FROM session_timeline_turns
         WHERE session_id = ? AND timeline_index < ?
         ORDER BY timeline_index DESC
         LIMIT ?`,
      )
      .all(sessionId, before, limit + 1) as SqliteRow[];
    const hasEarlier = rows.length > limit;
    const selectedRows = rows.slice(0, limit).reverse();
    const truncatedBlockIds: string[] = [];
    let usedBytes = 0;
    const turns = selectedRows.map((turnRow) => {
      const blockRows = this.database
        .prepare(
          `SELECT * FROM session_timeline_blocks
           WHERE turn_id = ?
           ORDER BY block_index ASC`,
        )
        .all(String(turnRow.turn_id)) as SqliteRow[];
      const blocks: SessionTimelineBlock[] = blockRows.map((blockRow) => {
        const segmentRows = this.database
          .prepare(
            `SELECT * FROM session_output_segments
             WHERE block_id = ?
             ORDER BY segment_index ASC
             LIMIT 101`,
          )
          .all(String(blockRow.block_id)) as SqliteRow[];
        const segments: SessionTimelineSegment[] = [];
        for (const segmentRow of segmentRows.slice(0, 100)) {
          const byteLength = Number(segmentRow.byte_length);
          if (usedBytes + byteLength > contentBudget) break;
          segments.push(toTimelineSegment(segmentRow));
          usedBytes += byteLength;
        }
        const hasMore = segments.length < segmentRows.length;
        if (hasMore) truncatedBlockIds.push(String(blockRow.block_id));
        return {
          ...toTimelineBlock(blockRow),
          segments,
          nextSegmentCursor: hasMore
            ? segments.at(-1)?.segmentIndex ?? -1
            : null,
        };
      });
      return {
        ...toTimelineTurn(turnRow),
        blocks,
      };
    });
    return {
      turns,
      previousCursor: hasEarlier
        ? turns[0]?.timelineIndex ?? null
        : null,
      truncatedBlockIds,
    };
  }

  listTimelineSegments(
    blockId: string,
    options: { after?: number; limit: number },
  ): {
    segments: SessionTimelineSegment[];
    nextCursor: number | null;
  } {
    const after = Number.isFinite(options.after)
      ? Math.floor(options.after!)
      : -1;
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit)));
    const rows = this.database
      .prepare(
        `SELECT * FROM session_output_segments
         WHERE block_id = ? AND segment_index > ?
         ORDER BY segment_index ASC
         LIMIT ?`,
      )
      .all(blockId, after, limit + 1) as SqliteRow[];
    const hasMore = rows.length > limit;
    const segments = rows.slice(0, limit).map(toTimelineSegment);
    return {
      segments,
      nextCursor: hasMore
        ? segments.at(-1)?.segmentIndex ?? null
        : null,
    };
  }

  listSessionCommands(sessionId: string): Array<{
    name: string;
    description: string;
    input?: { hint: string };
  }> {
    const rows = this.database
      .prepare(
        `SELECT name, description, input_json
         FROM session_commands
         WHERE session_id = ?
         ORDER BY name ASC`,
      )
      .all(sessionId) as SqliteRow[];
    return rows.map((row) => {
      const input = row.input_json === null || row.input_json === undefined
        ? undefined
        : JSON.parse(String(row.input_json)) as { hint: string };
      return {
        name: String(row.name),
        description: String(row.description),
        ...(input ? { input } : {}),
      };
    });
  }

  countAllChanges(): number {
    const row = this.database
      .prepare("SELECT total_changes() AS value")
      .get() as { value?: number } | undefined;
    return Number(row?.value ?? 0);
  }

  /** Only dispatched local turns have a matching provider run. Never match by prompt alone. */
  providerRunMessages(sessionId: string, providerSessionId: string) {
    return this.database.prepare(
      `SELECT r.id, r.created_at AS started, r.updated_at AS ended,
              json_extract(t.message_json,'$.text') AS text,
              json_array_length(t.message_json,'$.attachmentIds') AS attachments
       FROM session_turns t JOIN runs r ON r.id = t.dispatched_run_id
       WHERE t.session_id = ? AND r.session_id = t.session_id AND r.provider_session_id = ?
         AND r.status = 'succeeded' AND t.turn_id NOT GLOB 'turn_import_*'
       ORDER BY t.queue_position`
    ).all(sessionId, providerSessionId) as Array<{id: string; started: string; ended: string; text: string; attachments: number}>;
  }

  /** Only called after the provider, request and local dispatch window match. */
  providerRunOutput(runId: string): AgentEvent[] {
    return this.database.prepare(
      `SELECT payload FROM domain_events WHERE run_id = ? AND type = 'AGENT_EVENT'
         AND json_extract(payload,'$.event.type') IN ('text_delta','thought_delta','tool_end')
       ORDER BY sequence`
    ).all(runId).map(row => (JSON.parse(String(row.payload)) as { event: AgentEvent }).event);
  }

  getProviderHistoryImport(
    sessionId: string,
    providerSessionId: string,
  ): {
    providerDigest: string;
    importedPosition: number;
    importedAt: string;
  } | undefined {
    const row = this.database
      .prepare(
        `SELECT provider_digest, imported_position, imported_at
         FROM provider_history_imports
         WHERE session_id = ? AND provider_session_id = ?`,
      )
      .get(sessionId, providerSessionId) as SqliteRow | undefined;
    return row
      ? {
          providerDigest: String(row.provider_digest),
          importedPosition: Number(row.imported_position),
          importedAt: String(row.imported_at),
        }
      : undefined;
  }

  importProviderHistory(
    input: ProviderHistoryImportInput,
  ): ProviderHistoryImportResult {
    return this.withSessionTransaction((tx) =>
      importProviderHistory(tx, input),
    );
  }

  withSessionTransaction<T>(
    operation: (transaction: SessionRuntimeTransaction) => T,
  ): T {
    return this.withTransaction(() => {
      const { transaction, deactivate } =
        createSqliteSessionRuntimeTransaction(this.database);
      try {
        return operation(transaction);
      } finally {
        deactivate();
      }
    });
  }

  private withTransaction<T>(operation: () => T): T {
    if (this.transactionDepth > 0) {
      throw new Error("nested transaction is not supported");
    }
    this.database.exec("BEGIN IMMEDIATE;");
    this.transactionDepth = 1;
    try {
      const result = operation();
      this.database.exec("COMMIT;");
      return result;
    } catch (error) {
      this.database.exec("ROLLBACK;");
      throw error;
    } finally {
      this.transactionDepth = 0;
    }
  }

  previewSessionRuntimeMigration(
    bindings: Array<{ sessionId: string; workItemId: string }>,
  ): {
    pending: typeof bindings;
    conflicts: Array<{ sessionId: string; activeRunIds: string[] }>;
  } {
    // A single indexed read covers archived sessions too. Never use a schema
    // version or projection cursor alone as evidence of a complete migration.
    const rows = this.database.prepare(
      `WITH bindings AS (
         SELECT key AS n, json_extract(value, '$.sessionId') AS sid,
                json_extract(value, '$.workItemId') AS wid
         FROM json_each(?)
       )
       SELECT b.n FROM bindings b
       LEFT JOIN work_items w ON w.id = b.wid
       LEFT JOIN session_runtime rt ON rt.session_id = b.sid
       LEFT JOIN session_projection_cursors c ON c.session_id = b.sid
       WHERE w.session_id IS NOT b.sid OR rt.session_id IS NULL
          OR EXISTS (SELECT 1 FROM domain_events
                     WHERE work_item_id = b.wid AND sequence > IFNULL(c.last_projected_sequence, 0))
          OR EXISTS (SELECT 1 FROM runs WHERE session_id = b.sid AND work_item_id != b.wid)
          OR EXISTS (
            SELECT 1 FROM runs r LEFT JOIN session_turns t ON t.turn_id = r.turn_id
            WHERE r.work_item_id = b.wid AND (
              r.session_id IS NOT b.sid OR t.session_id IS NOT b.sid OR ${turnBindingMismatch}
              OR (r.status IN ('queued', 'running', 'waiting') AND
                 (rt.active_run_id IS NOT r.id OR rt.queue_state != 'ready' OR rt.queue_pause_reason IS NOT NULL))
            )
          )
          OR (SELECT status IN ('failed', 'interrupted', 'cancelled') AND
                     (rt.active_run_id IS NOT NULL OR rt.queue_state != 'paused' OR rt.queue_pause_reason IS NOT status)
              FROM runs WHERE work_item_id = b.wid ORDER BY created_at DESC, id DESC LIMIT 1)
          OR (NOT EXISTS (SELECT 1 FROM runs WHERE work_item_id = b.wid)
              AND EXISTS (SELECT 1 FROM domain_events
                          WHERE work_item_id = b.wid AND type IN ('MESSAGE_RECEIVED', 'AGENT_EVENT')))
       ORDER BY b.n`,
    ).all(JSON.stringify(bindings)) as Array<{ n: number }>;
    const pending = rows.map(({ n }) => bindings[n]);
    const conflicts: Array<{ sessionId: string; activeRunIds: string[] }> = [];
    const active = this.database.prepare(
      `SELECT id FROM runs
       WHERE (work_item_id = ? OR session_id = ?) AND status IN ('queued', 'running', 'waiting')
       ORDER BY created_at ASC, id ASC`,
    );
    for (const { sessionId, workItemId } of pending) {
      const activeRuns = active.all(workItemId, sessionId);
      if (activeRuns.length > 1) {
        conflicts.push({ sessionId, activeRunIds: activeRuns.map((row) => String(row.id)) });
      }
    }
    return { conflicts, pending };
  }

  bindWorkItemToSession(sessionId: string, workItemId: string): void {
    this.withTransaction(() => {
      const workItem = this.database
        .prepare("SELECT session_id FROM work_items WHERE id = ?")
        .get(workItemId) as { session_id?: unknown } | undefined;
      if (!workItem) {
        throw new Error(`WorkItem not found: ${workItemId}`);
      }
      const existingBinding = this.database
        .prepare(
          "SELECT id FROM work_items WHERE session_id = ? AND id != ? LIMIT 1",
        )
        .get(sessionId, workItemId) as { id?: unknown } | undefined;
      if (existingBinding) {
        throw new Error(`Session already bound to another WorkItem: ${sessionId}`);
      }
      if (
        workItem.session_id !== null
        && workItem.session_id !== undefined
        && String(workItem.session_id) !== sessionId
      ) {
        throw new Error(`WorkItem already bound to another Session: ${workItemId}`);
      }
      const now = new Date().toISOString();
      if (workItem.session_id !== sessionId) {
        this.database
          .prepare("UPDATE work_items SET session_id = ?, updated_at = ? WHERE id = ?")
          .run(sessionId, now, workItemId);
      }
      this.database
        .prepare(
          `INSERT INTO session_runtime (
            session_id, active_run_id, queue_state, queue_pause_reason,
            last_event_sequence, version, updated_at
          ) VALUES (?, NULL, 'ready', NULL, 0, 1, ?)
          ON CONFLICT(session_id) DO NOTHING`,
        )
        .run(sessionId, now);
    });
  }

  backfillRunTurns(sessionId: string, workItemId: string): number {
    return this.withTransaction(() => {
      // A projection cursor proves nothing about turn ownership. Skip replay
      // only for an entire, reciprocal set of bindings. Any mismatch needs
      // the legacy ordinal mapping and its original conflict checks.
      const bindings = this.database.prepare(
        `SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE
           r.session_id IS NOT ? OR t.session_id IS NOT ? OR ${turnBindingMismatch}) AS mismatches
         FROM runs r LEFT JOIN session_turns t ON t.turn_id = r.turn_id
         WHERE r.work_item_id = ?`,
      ).get(sessionId, sessionId, workItemId) as { total: number; mismatches: number };
      if (bindings.total && !bindings.mismatches) return bindings.total;

      const runs = this.database
        .prepare(
          `SELECT *
           FROM runs
           WHERE work_item_id = ?
           ORDER BY created_at ASC, id ASC`,
        )
        .all(workItemId) as SqliteRow[];
      if (runs.length === 0) {
        const events = this.database
          .prepare(
            `SELECT *
             FROM domain_events
             WHERE work_item_id = ?
               AND type IN ('MESSAGE_RECEIVED', 'AGENT_EVENT')
             ORDER BY sequence ASC`,
          )
          .all(workItemId) as SqliteRow[];
        let activeGroup = false;
        let syntheticCount = 0;
        for (const row of events) {
          const event = toDomainEvent(row);
          if (event.type !== "MESSAGE_RECEIVED" && activeGroup) continue;
          const seed = event.type === "MESSAGE_RECEIVED"
            ? `message:${event.sequence}`
            : `agent:${event.sequence}`;
          const turnId = createMigrationId("turn", sessionId, seed);
          const runId = createMigrationId("run", sessionId, seed);
          const message = event.type === "MESSAGE_RECEIVED"
            ? legacyTurnMessageFromEvent(event)
            : emptyLegacyTurnMessage();
          const run = createLegacySyntheticRun({
            runId,
            turnId,
            workItemId,
            sessionId,
            occurredAt: event.occurredAt,
          });
          upsertLegacyRunTurn(
            this.database,
            {
              sessionId,
              workItemId,
              runId,
              turnId,
              queuePosition: syntheticCount + 1,
              message,
              createdAt: event.occurredAt,
            },
            run,
            event.occurredAt,
          );
          syntheticCount += 1;
          activeGroup = true;
        }
        return syntheticCount;
      }

      const messageRows = this.database
        .prepare(
          `SELECT *
           FROM domain_events
           WHERE work_item_id = ? AND type = 'MESSAGE_RECEIVED'
           ORDER BY sequence ASC`,
        )
        .all(workItemId) as SqliteRow[];
      const explicitMessagesByRunId = new Map<string, DomainEvent>();
      const unscopedMessages: DomainEvent[] = [];
      for (const row of messageRows) {
        const message = toDomainEvent(row);
        if (message.runId) {
          explicitMessagesByRunId.set(message.runId, message);
        } else {
          unscopedMessages.push(message);
        }
      }
      let unscopedIndex = 0;
      let boundCount = 0;
      for (const [index, row] of runs.entries()) {
        const run = toRun(row);
        const turnEvent = this.database
          .prepare(
            `SELECT *
             FROM domain_events
             WHERE work_item_id = ? AND run_id = ? AND type = 'TURN_DISPATCHED'
             ORDER BY sequence ASC
             LIMIT 1`,
          )
          .get(workItemId, run.id) as SqliteRow | undefined;
        const messageEvent = explicitMessagesByRunId.get(run.id)
          ?? unscopedMessages.at(unscopedIndex++)
          ?? undefined;
        const turnId = turnEvent
          ? legacyTurnIdFromEvent(sessionId, turnEvent, run.id)
          : run.turnId
            ?? (messageEvent
              ? createMigrationId("turn", sessionId, `message:${messageEvent.sequence}`)
              : createMigrationId("turn", sessionId, `run:${run.id}`));
        const queuePosition = index + 1;
        const message = messageEvent
          ? legacyTurnMessageFromEvent(messageEvent)
          : emptyLegacyTurnMessage();
        upsertLegacyRunTurn(
          this.database,
          {
            sessionId,
            workItemId,
            runId: run.id,
            turnId,
            queuePosition,
            message,
            createdAt:
              messageEvent?.occurredAt === undefined
                ? run.createdAt
                : String(messageEvent.occurredAt),
          },
          run,
          turnEvent ? String(turnEvent.occurred_at) : undefined,
        );
        boundCount += 1;
      }

      return boundCount;
    });
  }

  ensureRuntimeFromRuns(sessionId: string): SessionRuntime {
    return this.withTransaction(() => {
      const current = this.getSessionRuntime(sessionId);
      const runs = this.database
        .prepare(
          `SELECT *
           FROM runs
           WHERE session_id = ? OR work_item_id IN (
             SELECT id FROM work_items WHERE session_id = ?
           )
           ORDER BY created_at ASC, id ASC`,
        )
        .all(sessionId, sessionId) as SqliteRow[];
      const activeRuns = runs
        .map(toRun)
        .filter((run) => isActiveRunStatus(run.status));
      if (activeRuns.length > 1) {
        const error = new Error("session_runtime_migration_conflict");
        (error as Error & {
          conflicts?: Array<{ sessionId: string; activeRunIds: string[] }>;
        }).conflicts = [{
          sessionId,
          activeRunIds: activeRuns.map((run) => run.id),
        }];
        throw error;
      }
      const latestRun = runs.length > 0
        ? toRun(runs.at(-1)!)
        : undefined;
      const next = activeRuns[0]
        ? {
            activeRunId: activeRuns[0].id,
            queueState: "ready" as const,
            queuePauseReason: null,
          }
        : latestRun && (
            latestRun.status === "failed"
            || latestRun.status === "cancelled"
            || latestRun.status === "interrupted"
          )
          ? {
              activeRunId: null,
              queueState: "paused" as const,
              queuePauseReason: latestRun.status as QueuePauseReason,
            }
          : {
              activeRunId: current?.activeRunId ?? null,
              queueState: current?.queueState ?? "ready",
              queuePauseReason: current?.queuePauseReason ?? null,
            };
      if (current && current.activeRunId === next.activeRunId &&
          current.queueState === next.queueState && current.queuePauseReason === next.queuePauseReason) {
        return current;
      }
      const now = new Date().toISOString();
      if (current) {
        this.database
          .prepare(
            `UPDATE session_runtime
             SET active_run_id = ?, queue_state = ?, queue_pause_reason = ?,
               updated_at = ?
             WHERE session_id = ?`,
          )
          .run(
            next.activeRunId,
            next.queueState,
            next.queuePauseReason,
            now,
            sessionId,
          );
      } else {
        this.database
          .prepare(
            `INSERT INTO session_runtime (
              session_id, active_run_id, queue_state, queue_pause_reason,
              last_event_sequence, version, updated_at
            ) VALUES (?, ?, ?, ?, 0, 1, ?)`,
          )
          .run(
            sessionId,
            next.activeRunId,
            next.queueState,
            next.queuePauseReason,
            now,
          );
      }
      return this.getSessionRuntime(sessionId)!;
    });
  }

  getProjectionCursor(sessionId: string): number {
    const row = this.database
      .prepare(
        "SELECT last_projected_sequence FROM session_projection_cursors WHERE session_id = ?",
      )
      .get(sessionId) as { last_projected_sequence?: unknown } | undefined;
    return row ? Number(row.last_projected_sequence) : 0;
  }

  backfillSessionProjection(
    sessionId: string,
    workItemId: string,
    batchSize: number,
  ): number {
    return this.withTransaction(() => {
      const cursor = this.getProjectionCursor(sessionId);
      const boundedBatchSize = Math.max(1, Math.min(1_000, Math.floor(batchSize)));
      const rows = this.database
        .prepare(
          `SELECT *
           FROM domain_events
           WHERE work_item_id = ? AND sequence > ?
           ORDER BY sequence ASC
           LIMIT ?`,
        )
        .all(workItemId, cursor, boundedBatchSize) as SqliteRow[];
      if (!rows.length) return 0;

      const projectionBindings = this.database
        .prepare(
          `SELECT st.turn_id, st.dispatched_run_id
           FROM session_turns st
           WHERE st.session_id = ?
             AND st.dispatched_run_id IS NOT NULL
             AND NOT EXISTS (
               SELECT 1
               FROM domain_events de
               WHERE de.run_id = st.dispatched_run_id
                 AND de.type = 'MESSAGE_RECEIVED'
             )
           ORDER BY queue_position ASC, turn_id ASC`,
        )
        .all(sessionId) as Array<{
          turn_id?: unknown;
          dispatched_run_id?: unknown;
        }>;
      const priorUnscopedMessages = this.database
        .prepare(
          `SELECT COUNT(*) AS count
           FROM domain_events
           WHERE work_item_id = ? AND type = 'MESSAGE_RECEIVED'
             AND run_id IS NULL AND sequence <= ?`,
        )
        .get(workItemId, cursor) as { count?: unknown } | undefined;
      const bindings = projectionBindings.map((row) => ({
          turnId: String(row.turn_id),
          runId: String(row.dispatched_run_id),
        }));
      const bindingIndex = Number(priorUnscopedMessages?.count ?? 0);
      const bindingState = {
        index: bindingIndex,
        bindings,
      };
      const priorUnscopedMessageRow = bindingIndex > 0
        ? this.database
            .prepare(
              `SELECT *
               FROM domain_events
               WHERE work_item_id = ? AND type = 'MESSAGE_RECEIVED'
                 AND run_id IS NULL AND sequence <= ?
               ORDER BY sequence DESC
               LIMIT 1`,
            )
            .get(workItemId, cursor) as SqliteRow | undefined
        : undefined;
      const priorBinding = bindingIndex > 0
        ? bindings.at(bindingIndex - 1)
        : undefined;
      const priorMessage = priorUnscopedMessageRow
        ? toDomainEvent(priorUnscopedMessageRow)
        : undefined;
      let currentSynthetic: {
        runId: string;
        turnId: string;
        queuePosition: number;
      } | null = priorBinding
        ? {
            ...priorBinding,
            queuePosition: bindingIndex,
          }
        : priorMessage
          ? {
              runId: createMigrationId(
                "run",
                sessionId,
                `message:${priorMessage.sequence}`,
              ),
              turnId: createMigrationId(
                "turn",
                sessionId,
                `message:${priorMessage.sequence}`,
              ),
              queuePosition: bindingIndex,
            }
        : null;
      let projected = 0;
      for (const row of rows) {
        const event = toDomainEvent(row);
        const projectedEvent = normalizeLegacyProjectionEvent(
          this.database,
          sessionId,
          event,
          currentSynthetic,
          bindingState,
        );
        currentSynthetic = projectedEvent.syntheticGroup ?? currentSynthetic;
        projectSessionEvent(
          this.database,
          sessionId,
          projectedEvent.event,
        );
        projected += 1;
      }

      return projected;
    });
  }

  listWorkItems(): WorkItem[] {
    const rows = this.database
      .prepare("SELECT * FROM work_items ORDER BY updated_at DESC, rowid ASC")
      .all();
    return rows.map(toWorkItem);
  }

  appendEvent(input: AppendEventInput): DomainEvent {
    if (!this.getWorkItem(input.workItemId)) {
      throw new Error(`WorkItem not found: ${input.workItemId}`);
    }

    return this.withTransaction(() => {
      const event = this.appendEventInTransaction(input);
      return event;
    });
  }

  appendLeasedRunEvent(
    owner: string,
    input: SessionEventInput & { runId: string },
  ): DomainEvent {
    return this.withTransaction(() => {
      const lease = this.database
        .prepare(
          `SELECT 1 FROM runs
           WHERE id = ? AND session_id = ? AND status = 'running'
             AND lease_owner = ? AND lease_expires_at >= ?`,
        )
        .get(
          input.runId,
          input.sessionId,
          owner,
          new Date().toISOString(),
        );
      if (!lease) throw new Error("run_lease_lost");
      const event = appendSessionEventInTransaction(
        this.database,
        input,
      );
      return event;
    });
  }

  appendEventOnce(input: AppendEventInput & { inputHash: string }): DomainEvent {
    if (!this.getWorkItem(input.workItemId)) {
      throw new Error(`WorkItem not found: ${input.workItemId}`);
    }

    return this.withTransaction(() => {
      const existing = this.database
        .prepare("SELECT * FROM domain_events WHERE work_item_id = ? AND input_hash = ? LIMIT 1")
        .get(input.workItemId, input.inputHash) as SqliteRow | undefined;
      const event = existing ? toDomainEvent(existing) : this.appendEventInTransaction(input);
      return event;
    });
  }

  listEvents(workItemId: string, afterSequence = 0): DomainEvent[] {
    const rows = this.database
      .prepare(
        `SELECT * FROM domain_events
         WHERE work_item_id = ? AND sequence > ?
         ORDER BY sequence ASC`,
      )
      .all(workItemId, afterSequence);
    return rows.map(toDomainEvent);
  }

  listEventsByTarget(target: string): DomainEvent[] {
    const rows = this.database
      .prepare(
        `SELECT * FROM domain_events
         WHERE target = ?
         ORDER BY sequence ASC`,
      )
      .all(target) as SqliteRow[];
    return rows.map(toDomainEvent);
  }

  listEventsPage(
    workItemId: string,
    afterSequence: number,
    limit: number,
  ): DomainEvent[] {
    const boundedLimit = Math.max(1, Math.min(501, Math.floor(limit)));
    const rows = this.database
      .prepare(
        `SELECT * FROM domain_events
         WHERE work_item_id = ? AND sequence > ?
         ORDER BY sequence ASC
         LIMIT ?`,
      )
      .all(workItemId, afterSequence, boundedLimit) as SqliteRow[];
    return rows.map(toDomainEvent);
  }

  listRecentEvents(workItemId: string, limit: number): DomainEvent[] {
    const boundedLimit = Math.max(1, Math.min(10_000, Math.floor(limit)));
    const rows = this.database
      .prepare(
        `SELECT * FROM domain_events
         WHERE work_item_id = ?
         ORDER BY sequence DESC
         LIMIT ?`,
      )
      .all(workItemId, boundedLimit) as SqliteRow[];
    return rows.reverse().map(toDomainEvent);
  }

  listEventInputHashes(workItemId: string): Set<string> {
    const rows = this.database
      .prepare(
        `SELECT input_hash FROM domain_events
         WHERE work_item_id = ? AND input_hash IS NOT NULL`,
      )
      .all(workItemId) as Array<{ input_hash?: unknown }>;
    return new Set(rows.map((row) => String(row.input_hash)));
  }

  sequenceForEventId(workItemId: string, eventId: string): number {
    const row = this.database
      .prepare("SELECT sequence FROM domain_events WHERE work_item_id = ? AND event_id = ?")
      .get(workItemId, eventId) as { sequence?: number } | undefined;
    return row?.sequence ? Number(row.sequence) : 0;
  }

  savePlan(input: SavePlanInput): PersistedPlan {
    const plan: PersistedPlan = {
      schemaVersion: 1,
      planId: input.planId,
      source: input.source,
      workflowId: input.workflowId,
      definitionRevision: input.definitionRevision,
      planIrHash: input.planIrHash ?? null,
      sessionId: input.sessionId ?? null,
      runId: input.runId ?? null,
      steps: input.steps.map(clonePlanStep),
      createdAt: new Date().toISOString(),
    };
    this.database
      .prepare(
        `INSERT INTO plans (
          plan_id, schema_version, source, workflow_id, definition_revision,
          plan_ir_hash, session_id, run_id, steps, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(plan_id) DO UPDATE SET
          source = excluded.source,
          workflow_id = excluded.workflow_id,
          definition_revision = excluded.definition_revision,
          plan_ir_hash = excluded.plan_ir_hash,
          session_id = excluded.session_id,
          run_id = excluded.run_id,
          steps = excluded.steps`,
      )
      .run(
        plan.planId,
        plan.schemaVersion,
        plan.source,
        plan.workflowId,
        plan.definitionRevision,
        plan.planIrHash,
        plan.sessionId,
        plan.runId,
        JSON.stringify(plan.steps),
        plan.createdAt,
      );
    return this.getPlan(plan.planId)!;
  }

  getPlan(planId: string): PersistedPlan | undefined {
    const row = this.database.prepare("SELECT * FROM plans WHERE plan_id = ?").get(planId);
    return row ? toPlan(row) : undefined;
  }

  getPlanForRun(runId: string): PersistedPlan | undefined {
    const row = this.database.prepare("SELECT * FROM plans WHERE run_id = ?").get(runId);
    return row ? toPlan(row) : undefined;
  }

  createRun(input: CreateRunInput): Run {
    const workItem = this.getWorkItem(input.workItemId);
    if (!workItem) {
      throw new Error(`WorkItem not found: ${input.workItemId}`);
    }

    const plan = input.planId ? this.getPlan(input.planId) : undefined;
    if (input.planId && !plan) {
      throw new Error(`Plan not found: ${input.planId}`);
    }
    if (plan?.runId && input.id && plan.runId !== input.id) {
      throw new Error(`Plan ${plan.planId} is bound to another Run`);
    }

    const now = new Date().toISOString();
    const run: Run = {
      schemaVersion: 1,
      id: input.id ?? createId("run"),
      workItemId: input.workItemId,
      sessionId: input.sessionId ?? workItem.sessionId,
      turnId: input.turnId ?? null,
      mode: input.mode,
      status: "queued",
      executionKind: input.executionKind,
      agentId: input.agentId ?? workItem.agentId,
      planId: input.planId ?? null,
      planIrHash: input.planIrHash ?? plan?.planIrHash ?? null,
      workflowRevision:
        input.workflowRevision ?? plan?.definitionRevision ?? workItem.workflowRevision,
      terminalReason: null,
      replaySafety: "safe",
      leaseOwner: null,
      leaseExpiresAt: null,
      cancelRequestedAt: null,
      cancelDeadlineAt: null,
      providerSessionId: input.providerSessionId ?? null,
      createdAt: now,
      updatedAt: now,
    };

    this.withTransaction(() => {
      this.database
        .prepare(
          `INSERT INTO runs (
            id, schema_version, work_item_id, session_id, turn_id, mode, status,
            execution_kind, agent_id, plan_id, plan_ir_hash, workflow_revision, terminal_reason,
            replay_safety, lease_owner, lease_expires_at, cancel_requested_at,
            cancel_deadline_at, provider_session_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          run.id,
          run.schemaVersion,
          run.workItemId,
          run.sessionId,
          run.turnId,
          run.mode,
          run.status,
          run.executionKind,
          run.agentId,
          run.planId,
          run.planIrHash,
          run.workflowRevision,
          run.terminalReason,
          run.replaySafety,
          run.leaseOwner,
          run.leaseExpiresAt,
          run.cancelRequestedAt,
          run.cancelDeadlineAt,
          run.providerSessionId ?? null,
          run.createdAt,
          run.updatedAt,
        );
      this.appendEventInTransaction({
        workItemId: run.workItemId,
        runId: run.id,
        type: "RUN_CREATED",
        actor: "system",
        target: run.id,
        payload: {
          mode: run.mode,
          agent_id: run.agentId,
          plan_id: run.planId,
          workflow_revision: run.workflowRevision,
          execution_kind: run.executionKind,
        },
      });
      if (plan) {
        this.appendEventInTransaction({
          workItemId: run.workItemId,
          runId: run.id,
          type: "PLAN_VALIDATED",
          actor: "system",
          target: plan.planId,
          payload: {
            workflow_id: plan.workflowId,
            definition_revision: plan.definitionRevision,
            source: plan.source,
            step_count: plan.steps.length,
          },
        });
      }
    });

    return run;
  }

  getRun(runId: string): Run | undefined {
    const row = this.database.prepare("SELECT * FROM runs WHERE id = ?").get(runId);
    return row ? toRun(row) : undefined;
  }

  listRuns(workItemId: string): Run[] {
    const rows = this.database
      .prepare(
        "SELECT * FROM runs WHERE work_item_id = ? ORDER BY created_at ASC",
      )
      .all(workItemId);
    return rows.map(toRun);
  }

  /** Read model only. Do not decode private turn bodies just to order a session's runs. */
  attentionRuns() {
    // Rank before filtering failures: a later success, cancellation or queued run hides an earlier failure.
    return this.database.prepare(`
      WITH ranked AS (
        SELECT r.rowid AS row_num, r.status,
               ROW_NUMBER() OVER (PARTITION BY r.session_id ORDER BY
                 COALESCE(t.queue_position, 0) DESC, r.created_at DESC, r.rowid ASC) AS ordinal
          FROM runs r LEFT JOIN session_turns t ON t.turn_id = r.turn_id
         WHERE r.session_id IS NOT NULL
           AND r.status IN ('queued','running','waiting','failed','interrupted','succeeded','cancelled')
      )
      SELECT r.id, r.session_id AS sessionId, r.status, r.created_at AS createdAt, r.updated_at AS updatedAt,
             r.terminal_reason AS terminalReason, r.replay_safety AS replaySafety, ranked.ordinal
        FROM ranked JOIN runs r ON r.rowid = ranked.row_num
       WHERE ranked.status IN ('running','waiting')
          OR (ranked.ordinal = 1 AND ranked.status IN ('failed','interrupted'))
    `).all() as Array<Pick<Run, "id" | "status" | "createdAt" | "updatedAt" | "terminalReason" | "replaySafety">
      & { sessionId: string; ordinal: number }>;
  }

  attentionQueues() {
    const rows = this.database.prepare(`
      SELECT sr.session_id AS sessionId, sr.active_run_id AS activeRunId,
             sr.queue_state AS queueState, sr.queue_pause_reason AS queuePauseReason,
             CASE WHEN sr.queue_state='paused' THEN
               (SELECT count(*) FROM session_turns t WHERE t.session_id=sr.session_id AND t.status='queued')
               + EXISTS(SELECT 1 FROM runs r WHERE r.id=sr.active_run_id AND r.status='queued')
             ELSE 0 END AS queued
        FROM session_runtime sr WHERE sr.active_run_id IS NOT NULL OR sr.queue_state='paused'
    `).all() as Array<Pick<SessionRuntime, "sessionId" | "activeRunId" | "queueState" | "queuePauseReason"> & { queued: number }>;
    return new Map(rows.map(row => [row.sessionId, row]));
  }

  listRunsByStatus(statuses: RunStatus[]): Run[] {
    if (!statuses.length) return [];
    const placeholders = statuses.map(() => "?").join(", ");
    const rows = this.database
      .prepare(`SELECT * FROM runs WHERE status IN (${placeholders}) ORDER BY created_at ASC`)
      .all(...statuses);
    return rows.map(toRun);
  }

  updateRunStatus(runId: string, status: RunStatus): Run {
    const now = new Date().toISOString();
    const result = this.database
      .prepare("UPDATE runs SET status = ?, updated_at = ? WHERE id = ?")
      .run(status, now, runId);
    if (Number(result.changes) !== 1) throw new Error(`Run not found: ${runId}`);
    return this.getRun(runId)!;
  }

  updateRunControl(
    runId: string,
    patch: {
      status?: RunStatus;
      terminalReason?: string | null;
      replaySafety?: ReplaySafety;
      leaseOwner?: string | null;
      leaseExpiresAt?: string | null;
      cancelRequestedAt?: string | null;
      cancelDeadlineAt?: string | null;
    },
  ): Run {
    const current = this.getRun(runId);
    if (!current) throw new Error(`Run not found: ${runId}`);
    const next = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.database
      .prepare(
        `UPDATE runs
         SET status = ?, terminal_reason = ?, replay_safety = ?,
           lease_owner = ?, lease_expires_at = ?, cancel_requested_at = ?,
           cancel_deadline_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        next.status,
        next.terminalReason,
        next.replaySafety,
        next.leaseOwner,
        next.leaseExpiresAt,
        next.cancelRequestedAt,
        next.cancelDeadlineAt,
        next.updatedAt,
        runId,
      );
    return this.getRun(runId)!;
  }

  claimRun(
    runId: string,
    owner: string,
    now: string,
    expiresAt: string,
  ): Run | null {
    return this.withSessionTransaction((tx) =>
      tx.claimRun(runId, owner, now, expiresAt)
    );
  }

  renewRunLease(
    runId: string,
    owner: string,
    now: string,
    expiresAt: string,
  ): Run | null {
    return this.withSessionTransaction((tx) =>
      tx.renewRunLease(runId, owner, now, expiresAt)
    );
  }

  reclaimRunLease(
    runId: string,
    owner: string,
    expiresAt: string,
  ): Run | null {
    return this.withSessionTransaction((tx) =>
      tx.reclaimRunLease(runId, owner, expiresAt)
    );
  }

  updateLeasedRunReplaySafety(
    runId: string,
    owner: string,
    replaySafety: ReplaySafety,
  ): Run {
    const now = new Date().toISOString();
    const result = this.database
      .prepare(
        `UPDATE runs
         SET replay_safety = ?, updated_at = ?
         WHERE id = ? AND status = 'running' AND lease_owner = ?
           AND lease_expires_at >= ?`,
      )
      .run(replaySafety, now, runId, owner, now);
    if (Number(result.changes) !== 1) {
      throw new Error("run_lease_lost");
    }
    return this.getRun(runId)!;
  }

  listExpiredRunningRuns(now: string, limit: number): Run[] {
    return createSqliteSessionRuntimeTransaction(this.database)
      .transaction.listExpiredRunningRuns(now, limit);
  }

  listCancellationDeadlineRuns(now: string, limit: number): Run[] {
    return createSqliteSessionRuntimeTransaction(this.database)
      .transaction.listCancellationDeadlineRuns(now, limit);
  }

  listDeliveries(channel: string, surfaceMessageId?: string, messageId?: string): ChannelDeliveryRow[] {
    return createSqliteSessionRuntimeTransaction(this.database)
      .transaction.listDeliveries(channel, surfaceMessageId, messageId);
  }

  claimProviderSession(input: {
    agentId: string;
    providerSessionId: string;
    runId: string;
    now: string;
    expiresAt: string;
  }): boolean {
    return this.withSessionTransaction((tx) =>
      tx.claimProviderSession(input),
    );
  }

  renewProviderSession(input: {
    agentId: string;
    providerSessionId: string;
    runId: string;
    expiresAt: string;
  }): boolean {
    return this.withSessionTransaction((tx) =>
      tx.renewProviderSession(input),
    );
  }

  releaseProviderSession(input: {
    agentId: string;
    providerSessionId: string;
    runId: string;
  }): boolean {
    return this.withSessionTransaction((tx) =>
      tx.releaseProviderSession(input),
    );
  }

  findLiveProviderLease(
    agentId: string,
    providerSessionId: string,
    now: string,
  ): { runId: string } | undefined {
    return createSqliteSessionRuntimeTransaction(this.database)
      .transaction.findLiveProviderLease(agentId, providerSessionId, now);
  }

  setSessionProviderSessionId(
    sessionId: string,
    providerSessionId: string | null,
  ): void {
    this.withSessionTransaction((tx) =>
      tx.setSessionProviderSessionId(sessionId, providerSessionId),
    );
  }

  startRunAttempt(runId: string): RunAttempt {
    if (!this.getRun(runId)) throw new Error(`Run not found: ${runId}`);
    return this.withTransaction(() => {
      const row = this.database
        .prepare(
          `SELECT COALESCE(MAX(attempt_number), 0) + 1 AS next_attempt
           FROM run_attempts WHERE run_id = ?`,
        )
        .get(runId) as { next_attempt?: number } | undefined;
      const attemptId =
        `attempt_${randomUUID().replaceAll("-", "")}`;
      this.database
        .prepare(
          `INSERT INTO run_attempts (
            attempt_id, run_id, attempt_number, started_at, ended_at,
            provider_error, side_effect_boundary
          ) VALUES (?, ?, ?, ?, NULL, NULL, 'safe')`,
        )
        .run(
          attemptId,
          runId,
          Number(row?.next_attempt ?? 1),
          new Date().toISOString(),
        );
      const attempt = this.database
        .prepare("SELECT * FROM run_attempts WHERE attempt_id = ?")
        .get(attemptId) as SqliteRow;
      return toRunAttempt(attempt);
    });
  }

  finishRunAttempt(
    attemptId: string,
    input: {
      providerError: string | null;
      sideEffectBoundary: ReplaySafety;
    },
  ): RunAttempt {
    const result = this.database
      .prepare(
        `UPDATE run_attempts
         SET ended_at = ?, provider_error = ?,
           side_effect_boundary = ?
         WHERE attempt_id = ? AND ended_at IS NULL`,
      )
      .run(
        new Date().toISOString(),
        input.providerError,
        input.sideEffectBoundary,
        attemptId,
      );
    if (Number(result.changes) !== 1) {
      throw new Error(`Open Run attempt not found: ${attemptId}`);
    }
    const row = this.database
      .prepare("SELECT * FROM run_attempts WHERE attempt_id = ?")
      .get(attemptId) as SqliteRow;
    return toRunAttempt(row);
  }

  listRunAttempts(runId: string): RunAttempt[] {
    const rows = this.database
      .prepare(
        `SELECT * FROM run_attempts
         WHERE run_id = ? ORDER BY attempt_number ASC`,
      )
      .all(runId) as SqliteRow[];
    return rows.map(toRunAttempt);
  }

  findTerminalEventForRun(runId: string): DomainEvent | undefined {
    const row = this.database
      .prepare(
        `SELECT * FROM domain_events
         WHERE run_id = ?
           AND type IN (
             'RUN_SUCCEEDED', 'RUN_FAILED',
             'RUN_CANCELLED', 'RUN_INTERRUPTED'
           )
         ORDER BY sequence DESC
         LIMIT 1`,
      )
      .get(runId) as SqliteRow | undefined;
    return row ? toDomainEvent(row) : undefined;
  }

  requeueRun(runId: string): Run {
    return this.updateRunStatus(runId, "queued");
  }

  putIdempotencyResponse(namespace: string, key: string, response: unknown, createdAt?: string): void {
    this.database
      .prepare(
        `INSERT OR IGNORE INTO idempotency_responses
         (namespace, idempotency_key, response, created_at) VALUES (?, ?, ?, ?)`,
      )
      .run(namespace, key, JSON.stringify(response), createdAt ?? new Date().toISOString());
  }

  getIdempotencyRecord(namespace: string, key: string): { response: unknown; createdAt: string } | undefined {
    const row = this.database
      .prepare(
        "SELECT response, created_at FROM idempotency_responses WHERE namespace = ? AND idempotency_key = ?",
      )
      .get(namespace, key) as { response?: string; created_at?: string } | undefined;
    if (!row?.response) return undefined;
    return { response: JSON.parse(row.response), createdAt: row.created_at ?? "" };
  }

  getLatestCommandObservation(namespace: string): { response: unknown; createdAt: string } | undefined {
    const row = this.database.prepare(`SELECT response, created_at FROM idempotency_responses
      WHERE namespace = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(namespace) as
      { response: string; created_at: string } | undefined;
    return row ? { response: JSON.parse(row.response), createdAt: row.created_at } : undefined;
  }

  getIdempotencyResponse(namespace: string, key: string): unknown | undefined {
    return this.getIdempotencyRecord(namespace, key)?.response;
  }

  deleteIdempotencyResponse(namespace: string, key: string): void {
    this.database
      .prepare("DELETE FROM idempotency_responses WHERE namespace = ? AND idempotency_key = ?")
      .run(namespace, key);
  }

  createMessageAttachment(input: CreateMessageAttachmentInput): MessageAttachmentRecord {
    if (!this.getWorkItem(input.workItemId)) throw new Error(`WorkItem not found: ${input.workItemId}`);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(input.dataBase64) || input.dataBase64.length % 4 === 1) {
      throw new Error("attachment data must be valid base64");
    }
    const bytes = Buffer.from(input.dataBase64, "base64");
    if (bytes.length === 0) throw new Error("attachment data cannot be empty");
    if (bytes.length > 10_000_000) throw new Error("attachment content exceeds 10 MB");
    const record: MessageAttachmentRecord = {
      schemaVersion: 1,
      id: input.id ?? createId("attachment"),
      workItemId: input.workItemId,
      name: path.basename(input.name || "attachment"),
      mimeType: input.mimeType || "application/octet-stream",
      dataBase64: input.dataBase64,
      byteSize: bytes.length,
      contentHash: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      createdAt: new Date().toISOString(),
    };
    this.database
      .prepare(
        `INSERT INTO message_attachments (
          id, schema_version, work_item_id, name, mime_type, data_base64,
          byte_size, content_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.schemaVersion,
        record.workItemId,
        record.name,
        record.mimeType,
        record.dataBase64,
        record.byteSize,
        record.contentHash,
        record.createdAt,
      );
    return record;
  }

  getMessageAttachment(id: string): MessageAttachmentRecord | undefined {
    const row = this.database.prepare("SELECT * FROM message_attachments WHERE id = ?").get(id) as SqliteRow | undefined;
    return row ? toMessageAttachment(row) : undefined;
  }

  listMessageAttachments(workItemId: string, ids?: string[]): MessageAttachmentRecord[] {
    const rows = this.database
      .prepare("SELECT * FROM message_attachments WHERE work_item_id = ? ORDER BY created_at ASC")
      .all(workItemId) as SqliteRow[];
    const attachments = rows.map(toMessageAttachment);
    if (!ids) return attachments;
    const byId = new Map(attachments.map((attachment) => [attachment.id, attachment]));
    return ids.flatMap((id) => {
      const attachment = byId.get(id);
      return attachment ? [attachment] : [];
    });
  }

  createArtifact(input: CreateArtifactInput): ArtifactRecord {
    if (!this.getWorkItem(input.workItemId)) throw new Error(`WorkItem not found: ${input.workItemId}`);
    if (!this.getRun(input.runId)) throw new Error(`Run not found: ${input.runId}`);
    if (input.content.length > 10_000_000) throw new Error("artifact content exceeds 10 MB");
    const record: ArtifactRecord = {
      id: input.id ?? createId("artifact"),
      workItemId: input.workItemId,
      runId: input.runId,
      stepId: input.stepId ?? null,
      kind: input.kind ?? "output",
      name: input.name,
      mimeType: input.mimeType ?? "text/plain",
      content: input.content,
      contentHash: `sha256:${createHash("sha256").update(input.content).digest("hex")}`,
      metadata: { ...(input.metadata ?? {}) },
      createdAt: new Date().toISOString(),
    };
    this.database
      .prepare(
        `INSERT INTO artifacts (
          id, work_item_id, run_id, step_id, kind, name, mime_type, content,
          content_hash, metadata, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.workItemId,
        record.runId,
        record.stepId,
        record.kind,
        record.name,
        record.mimeType,
        record.content,
        record.contentHash,
        JSON.stringify(record.metadata),
        record.createdAt,
      );
    this.appendEvent({
      workItemId: record.workItemId,
      runId: record.runId,
      type: "ARTIFACT_CREATED",
      actor: input.actor ?? "adapter",
      target: record.id,
      resultRef: `artifact://${record.id}`,
      payload: {
        artifact_id: record.id,
        step_id: record.stepId,
        kind: record.kind,
        name: record.name,
        mime_type: record.mimeType,
        content_hash: record.contentHash,
      },
    });
    return record;
  }

  getArtifact(id: string): ArtifactRecord | undefined {
    const row = this.database.prepare("SELECT * FROM artifacts WHERE id = ?").get(id);
    return row ? toArtifact(row) : undefined;
  }

  listArtifacts(runId: string): ArtifactRecord[] {
    return (this.database.prepare("SELECT * FROM artifacts WHERE run_id = ? ORDER BY created_at ASC").all(runId) as SqliteRow[]).map(toArtifact);
  }

  recordVerification(input: RecordVerificationInput): VerificationRecord {
    if (!this.getWorkItem(input.workItemId)) throw new Error(`WorkItem not found: ${input.workItemId}`);
    if (!this.getRun(input.runId)) throw new Error(`Run not found: ${input.runId}`);
    const record: VerificationRecord = {
      id: input.id ?? createId("verification"),
      workItemId: input.workItemId,
      runId: input.runId,
      stepId: input.stepId ?? null,
      validator: input.validator,
      status: input.status,
      summary: input.summary,
      artifactIds: [...(input.artifactIds ?? [])],
      createdAt: new Date().toISOString(),
    };
    this.database
      .prepare(
        `INSERT INTO verifications (
          id, work_item_id, run_id, step_id, validator, status, summary,
          artifact_ids, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.workItemId,
        record.runId,
        record.stepId,
        record.validator,
        record.status,
        record.summary,
        JSON.stringify(record.artifactIds),
        record.createdAt,
      );
    this.appendEvent({
      workItemId: record.workItemId,
      runId: record.runId,
      type: "VERIFICATION_COMPLETED",
      actor: "adapter",
      target: record.stepId ?? record.runId,
      resultRef: record.artifactIds[0] ? `artifact://${record.artifactIds[0]}` : null,
      payload: {
        verification_id: record.id,
        step_id: record.stepId,
        validator: record.validator,
        status: record.status,
        summary: record.summary,
        artifact_ids: record.artifactIds,
      },
    });
    return record;
  }

  listVerifications(runId: string): VerificationRecord[] {
    return (this.database.prepare("SELECT * FROM verifications WHERE run_id = ? ORDER BY created_at ASC").all(runId) as SqliteRow[]).map(toVerification);
  }

  close(): void {
    if (this.database.isOpen) this.database.close();
  }

  private appendEventInTransaction(input: AppendEventInput): DomainEvent {
    const workItem = this.database
      .prepare("SELECT session_id FROM work_items WHERE id = ?")
      .get(input.workItemId) as
        | { session_id?: string | null }
        | undefined;
    if (workItem?.session_id) {
      return appendSessionEventInTransaction(this.database, {
        ...input,
        sessionId: String(workItem.session_id),
      });
    }
    const sequenceRow = this.database
      .prepare(
        "SELECT COALESCE(MAX(sequence), 0) + 1 AS next_sequence FROM domain_events WHERE work_item_id = ?",
      )
      .get(input.workItemId);
    const sequence = Number(sequenceRow?.next_sequence ?? 1);
    const event: DomainEvent = {
      schemaVersion: 1,
      eventId: createId("evt"),
      sequence,
      workItemId: input.workItemId,
      runId: input.runId ?? null,
      executionKind: resolveRunExecutionKind(
        this.database,
        input.runId ?? null,
      ),
      type: input.type,
      occurredAt: new Date().toISOString(),
      actor: input.actor,
      target: input.target ?? null,
      inputHash: input.inputHash ?? null,
      resultRef: input.resultRef ?? null,
      payload: { ...(input.payload ?? {}) },
    };

    this.database
      .prepare(
        `INSERT INTO domain_events (
          event_id, schema_version, sequence, work_item_id, run_id, execution_kind, type,
          occurred_at, actor, target, input_hash, result_ref, payload
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.eventId,
        event.schemaVersion,
        event.sequence,
        event.workItemId,
        event.runId,
        event.executionKind,
        event.type,
        event.occurredAt,
        event.actor,
        event.target,
        event.inputHash,
        event.resultRef,
        JSON.stringify(event.payload),
      );

    this.database
      .prepare(
        `UPDATE session_runtime
         SET last_event_sequence = ?, updated_at = ?
         WHERE session_id = (
           SELECT session_id FROM work_items WHERE id = ?
         )`,
      )
      .run(event.sequence, event.occurredAt, event.workItemId);

    const nextStatus = STATUS_BY_EVENT[event.type];
    if (nextStatus) {
      this.database
        .prepare("UPDATE work_items SET status = ?, updated_at = ? WHERE id = ?")
        .run(nextStatus, event.occurredAt, event.workItemId);
    }

    return event;
  }

}

function createId(prefix: "wi" | "evt" | "run" | "artifact" | "verification" | "attachment"): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

function createMigrationId(prefix: "run" | "turn", sessionId: string, seed: string): string {
  return `${prefix}_mig_${createHash("sha256")
    .update(`${sessionId}\0${seed}`)
    .digest("hex")
    .slice(0, 24)}`;
}

function createLegacySyntheticRun(input: {
  runId: string;
  turnId: string;
  workItemId: string;
  sessionId: string;
  occurredAt: string;
}): Run {
  return {
    schemaVersion: 1,
    id: input.runId,
    workItemId: input.workItemId,
    sessionId: input.sessionId,
    turnId: input.turnId,
    mode: "auto",
    status: "succeeded",
    executionKind: "agent",
    agentId: null,
    planId: null,
    planIrHash: null,
    workflowRevision: null,
    terminalReason: "legacy_history_import",
    replaySafety: "safe",
    leaseOwner: null,
    leaseExpiresAt: null,
    cancelRequestedAt: null,
    cancelDeadlineAt: null,
    createdAt: input.occurredAt,
    updatedAt: input.occurredAt,
  };
}

function isActiveRunStatus(status: RunStatus): boolean {
  return status === "queued" || status === "running" || status === "waiting";
}

function legacyTurnMessageFromEvent(event: DomainEvent): SessionTurnMessage {
  const payload = event.payload as Record<string, unknown>;
  return {
    text: typeof payload.message === "string" ? payload.message : "",
    attachmentIds: Array.isArray(payload.attachment_ids)
      ? payload.attachment_ids.map((value) => String(value))
      : [],
    executionKind: "agent",
    model: null,
    effort: null,
    permissionMode: null,
    plan: null,
  };
}

function emptyLegacyTurnMessage(): SessionTurnMessage {
  return {
    text: "",
    attachmentIds: [],
    executionKind: "agent",
    model: null,
    effort: null,
    permissionMode: null,
    plan: null,
  };
}

function legacyTurnIdFromEvent(
  sessionId: string,
  event: { target?: unknown },
  runId: string,
): string {
  const target = event.target === null || event.target === undefined
    ? null
    : String(event.target);
  if (target) return target;
  return createMigrationId("turn", sessionId, `run:${runId}`);
}

function nextLegacyQueuePosition(
  database: DatabaseSyncType,
  sessionId: string,
): number {
    const row = database
      .prepare(
        `SELECT COALESCE(MAX(queue_position), 0) + 1 AS next_position
         FROM session_turns
         WHERE session_id = ?`,
      )
      .get(sessionId) as { next_position?: unknown } | undefined;
    return Number(row?.next_position ?? 1);
}

function ensureSyntheticTimelineTurn(
    database: DatabaseSyncType,
    sessionId: string,
  turnId: string,
  runId: string,
  startedSequence: number,
  occurredAt: string,
): void {
  const existing = database
    .prepare(
      `SELECT 1 FROM session_timeline_turns
       WHERE turn_id = ? OR run_id = ?`,
    )
    .get(turnId, runId);
  if (existing) return;
  const row = database
    .prepare(
      `SELECT COALESCE(MAX(timeline_index), 0) + 1 AS next_index
       FROM session_timeline_turns
       WHERE session_id = ?`,
    )
    .get(sessionId) as { next_index?: unknown } | undefined;
  database
    .prepare(
      `INSERT INTO session_timeline_turns (
        session_id, timeline_index, turn_id, run_id, started_sequence,
        ended_sequence, status, updated_at
      ) VALUES (?, ?, ?, ?, ?, NULL, 'dispatched', ?)`,
    )
    .run(
      sessionId,
      Number(row?.next_index ?? 1),
      turnId,
      runId,
      startedSequence,
      occurredAt,
    );
}

function upsertLegacyRunTurn(
  database: DatabaseSyncType,
  input: {
    sessionId: string;
    workItemId: string;
    runId: string;
    turnId: string;
    queuePosition: number;
    message: SessionTurnMessage;
    createdAt: string;
  },
  run: Run,
  dispatchOccurredAt?: string,
): void {
  database
    .prepare(
      `INSERT INTO runs (
        id, schema_version, work_item_id, session_id, turn_id, mode, status,
        execution_kind, agent_id, plan_id, plan_ir_hash, workflow_revision, terminal_reason,
        replay_safety, lease_owner, lease_expires_at, cancel_requested_at,
        cancel_deadline_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        work_item_id = excluded.work_item_id,
        session_id = excluded.session_id,
        turn_id = excluded.turn_id`,
    )
    .run(
      input.runId,
      run.schemaVersion,
      input.workItemId,
      input.sessionId,
      input.turnId,
      run.mode,
      run.status,
      run.executionKind,
      run.agentId,
      run.planId,
      run.planIrHash,
      run.workflowRevision,
      run.terminalReason,
      run.replaySafety,
      run.leaseOwner,
      run.leaseExpiresAt,
      run.cancelRequestedAt,
      run.cancelDeadlineAt,
      run.createdAt,
      run.updatedAt,
    );
  upsertSessionTurnBinding(database, {
    turnId: input.turnId,
    sessionId: input.sessionId,
    queuePosition: input.queuePosition,
    message: input.message,
    dispatchedRunId: input.runId,
    createdAt: input.createdAt,
    dispatchedAt: dispatchOccurredAt ?? input.createdAt,
  });
}

function upsertSessionTurnBinding(
  database: DatabaseSyncType,
  input: {
    turnId: string;
    sessionId: string;
    queuePosition: number;
    message: SessionTurnMessage;
    dispatchedRunId: string;
    createdAt: string;
    dispatchedAt: string;
  },
): void {
  const existingTurn = database
    .prepare(
      `SELECT turn_id, session_id, dispatched_run_id
       FROM session_turns
       WHERE turn_id = ? OR dispatched_run_id = ? OR (
         session_id = ? AND queue_position = ?
       )
       ORDER BY
         CASE
           WHEN turn_id = ? THEN 0
           WHEN dispatched_run_id = ? THEN 1
           ELSE 2
         END,
         queue_position ASC
       LIMIT 1`,
    )
    .get(
      input.turnId,
      input.dispatchedRunId,
      input.sessionId,
      input.queuePosition,
      input.turnId,
      input.dispatchedRunId,
    ) as { turn_id: string; session_id: string; dispatched_run_id: string | null } | undefined;
  if (existingTurn && (existingTurn.turn_id === input.turnId || existingTurn.dispatched_run_id === input.dispatchedRunId)) {
    // Legacy events cannot reconstruct the native actor, reply context or model options.
    if (existingTurn.session_id === input.sessionId && existingTurn.turn_id === input.turnId &&
        existingTurn.dispatched_run_id === input.dispatchedRunId) return;
    throw new Error("Conflicting session turn binding during legacy backfill");
  }

  // A queued or cancelled turn may already occupy the legacy ordinal.
  database
    .prepare(
      `INSERT INTO session_turns (
        turn_id, session_id, queue_position, status, message_json, version,
        dispatched_run_id, created_at, dispatched_at, cancelled_at
      ) VALUES (?, ?, ?, 'dispatched', ?, 2, ?, ?, ?, NULL)`,
    )
    .run(
      input.turnId,
      input.sessionId,
      existingTurn ? nextLegacyQueuePosition(database, input.sessionId) : input.queuePosition,
      JSON.stringify(input.message),
      input.dispatchedRunId,
      input.createdAt,
      input.dispatchedAt,
    );
}

function normalizeLegacyProjectionEvent(
  database: DatabaseSyncType,
  sessionId: string,
  event: DomainEvent,
  currentSynthetic: {
    runId: string;
    turnId: string;
    queuePosition: number;
  } | null,
  bindingState?: {
    index: number;
    bindings: Array<{ turnId: string; runId: string }>;
  },
): {
  event: DomainEvent;
  syntheticGroup: { runId: string; turnId: string; queuePosition: number } | null;
} {
  if (event.runId) {
    if (
      event.type === "MESSAGE_RECEIVED"
      || event.type === "AGENT_EVENT"
      || event.type === "APPROVAL_REQUESTED"
    ) {
      ensureSyntheticProjectionTurnForRun(database, sessionId, event);
    }
    return { event, syntheticGroup: currentSynthetic };
  }

  let syntheticGroup = currentSynthetic;
  if (event.type !== "MESSAGE_RECEIVED" && event.type !== "AGENT_EVENT") {
    return { event, syntheticGroup };
  }
  if (event.type === "MESSAGE_RECEIVED" || !syntheticGroup) {
    const binding = bindingState && bindingState.index < bindingState.bindings.length
      ? bindingState.bindings[bindingState.index++]
      : undefined;
    if (binding) {
      syntheticGroup = {
        runId: binding.runId,
        turnId: binding.turnId,
        queuePosition: bindingState ? bindingState.index : nextLegacyQueuePosition(database, sessionId),
      };
      ensureSyntheticTimelineTurn(
        database,
        sessionId,
        binding.turnId,
        binding.runId,
        event.sequence,
        event.occurredAt,
      );
    } else {
      const seed = event.type === "MESSAGE_RECEIVED"
        ? `message:${event.sequence}`
        : `agent:${event.sequence}`;
      syntheticGroup = {
        runId: createMigrationId("run", sessionId, seed),
        turnId: createMigrationId("turn", sessionId, seed),
        queuePosition: nextLegacyQueuePosition(database, sessionId),
      };
      ensureSyntheticTimelineTurn(
        database,
        sessionId,
        syntheticGroup.turnId,
        syntheticGroup.runId,
        event.sequence,
        event.occurredAt,
      );
    }
  } else {
    ensureSyntheticTimelineTurn(
      database,
      sessionId,
      syntheticGroup.turnId,
      syntheticGroup.runId,
      event.sequence,
      event.occurredAt,
    );
  }

  if (!syntheticGroup) {
    throw new Error("legacy synthetic projection group missing");
  }

  return {
    event: {
      ...event,
      runId: syntheticGroup.runId,
      target: event.target ?? syntheticGroup.turnId,
    },
    syntheticGroup,
  };
}

function ensureSyntheticProjectionTurnForRun(
  database: DatabaseSyncType,
  sessionId: string,
  event: DomainEvent,
): void {
  const run = database
    .prepare("SELECT * FROM runs WHERE id = ?")
    .get(event.runId) as SqliteRow | undefined;
  if (!run) return;
  const turnId = run.turn_id === null || run.turn_id === undefined
    ? legacyTurnIdFromEvent(sessionId, event, event.runId!)
    : String(run.turn_id);
  ensureSyntheticTimelineTurn(
    database,
    sessionId,
    turnId,
    event.runId!,
    event.sequence,
    event.occurredAt,
  );
}

function toWorkItem(row: SqliteRow): WorkItem {
  return {
    schemaVersion: Number(row.schema_version) as 1,
    id: String(row.id),
    title: String(row.title),
    status: String(row.status) as WorkItemStatus,
    mode: String(row.mode) as WorkItemMode,
    conversationId: String(row.conversation_id),
    sessionId: row.session_id === null || row.session_id === undefined
      ? null
      : String(row.session_id),
    agentId: row.agent_id === null ? null : String(row.agent_id),
    workflowId: row.workflow_id === null ? null : String(row.workflow_id),
    workflowRevision:
      row.workflow_revision === null ? null : String(row.workflow_revision),
    workspaceScope: JSON.parse(String(row.workspace_scope)) as string[],
    identifiers: JSON.parse(String(row.identifiers)) as Record<string, unknown>,
    contextRevision: Number(row.context_revision),
    riskLevel: String(row.risk_level) as RiskLevel,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function toDomainEvent(row: SqliteRow): DomainEvent {
  const runId = row.run_id === null ? null : String(row.run_id);
  return {
    schemaVersion: Number(row.schema_version) as 1,
    eventId: String(row.event_id),
    sequence: Number(row.sequence),
    workItemId: String(row.work_item_id),
    runId,
    executionKind: executionKindValue(row.execution_kind, runId),
    type: String(row.type) as DomainEventType,
    occurredAt: String(row.occurred_at),
    actor: String(row.actor) as DomainEventActor,
    target: row.target === null ? null : String(row.target),
    inputHash: row.input_hash === null ? null : String(row.input_hash),
    resultRef: row.result_ref === null ? null : String(row.result_ref),
    payload: JSON.parse(String(row.payload)) as Record<string, unknown>,
  };
}

function toRun(row: SqliteRow): Run {
  return {
    schemaVersion: Number(row.schema_version) as 1,
    id: String(row.id),
    workItemId: String(row.work_item_id),
    sessionId: row.session_id === null || row.session_id === undefined
      ? null
      : String(row.session_id),
    turnId: row.turn_id === null || row.turn_id === undefined
      ? null
      : String(row.turn_id),
    mode: String(row.mode) as WorkItemMode,
    status: String(row.status) as RunStatus,
    executionKind: executionKindValue(row.execution_kind, String(row.id))!,
    agentId: row.agent_id === null ? null : String(row.agent_id),
    planId: row.plan_id === null ? null : String(row.plan_id),
    planIrHash: row.plan_ir_hash === null || row.plan_ir_hash === undefined ? null : String(row.plan_ir_hash),
    workflowRevision:
      row.workflow_revision === null || row.workflow_revision === undefined
        ? null
        : String(row.workflow_revision),
    terminalReason:
      row.terminal_reason === null || row.terminal_reason === undefined
        ? null
        : String(row.terminal_reason),
    replaySafety: String(row.replay_safety ?? "safe") as ReplaySafety,
    leaseOwner:
      row.lease_owner === null || row.lease_owner === undefined
        ? null
        : String(row.lease_owner),
    leaseExpiresAt:
      row.lease_expires_at === null || row.lease_expires_at === undefined
        ? null
        : String(row.lease_expires_at),
    cancelRequestedAt:
      row.cancel_requested_at === null || row.cancel_requested_at === undefined
        ? null
        : String(row.cancel_requested_at),
    cancelDeadlineAt:
      row.cancel_deadline_at === null || row.cancel_deadline_at === undefined
        ? null
        : String(row.cancel_deadline_at),
    providerSessionId:
      row.provider_session_id === null || row.provider_session_id === undefined
        ? null
        : String(row.provider_session_id),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function executionKindValue(
  value: unknown,
  runId: string | null,
): ExecutionKind | null {
  if (runId === null) {
    if (value === null || value === undefined) return null;
    throw new Error("Runless event cannot have an execution kind");
  }
  if (value === "agent" || value === "flow") return value;
  throw new Error(`Invalid Run execution kind: ${runId}`);
}

function toSessionRuntime(row: SqliteRow): SessionRuntime {
  return {
    sessionId: String(row.session_id),
    activeRunId:
      row.active_run_id === null || row.active_run_id === undefined
        ? null
        : String(row.active_run_id),
    queueState: String(row.queue_state) as QueueState,
    queuePauseReason:
      row.queue_pause_reason === null || row.queue_pause_reason === undefined
        ? null
        : String(row.queue_pause_reason) as Exclude<QueuePauseReason, null>,
    lastEventSequence: Number(row.last_event_sequence),
    version: Number(row.version),
    updatedAt: String(row.updated_at),
  };
}

function toSessionTurn(row: SqliteRow): SessionTurn {
  return {
    turnId: String(row.turn_id),
    sessionId: String(row.session_id),
    queuePosition: Number(row.queue_position),
    status: String(row.status) as SessionTurnStatus,
    message: parseSessionTurnMessage(String(row.message_json)),
    version: Number(row.version),
    dispatchedRunId:
      row.dispatched_run_id === null || row.dispatched_run_id === undefined
        ? null
        : String(row.dispatched_run_id),
    createdAt: String(row.created_at),
    dispatchedAt:
      row.dispatched_at === null || row.dispatched_at === undefined
        ? null
        : String(row.dispatched_at),
    cancelledAt:
      row.cancelled_at === null || row.cancelled_at === undefined
        ? null
        : String(row.cancelled_at),
  };
}

function toRunAttempt(row: SqliteRow): RunAttempt {
  return {
    attemptId: String(row.attempt_id),
    runId: String(row.run_id),
    attemptNumber: Number(row.attempt_number),
    startedAt: String(row.started_at),
    endedAt: row.ended_at === null
      ? null
      : String(row.ended_at),
    providerError: row.provider_error === null
      ? null
      : String(row.provider_error),
    sideEffectBoundary: String(
      row.side_effect_boundary,
    ) as ReplaySafety,
  };
}

function toTimelineSegment(row: SqliteRow): SessionTimelineSegment {
  return {
    segmentId: String(row.segment_id),
    blockId: String(row.block_id),
    segmentIndex: Number(row.segment_index),
    content: String(row.content),
    byteLength: Number(row.byte_length),
    sealed: Number(row.sealed) === 1,
  };
}

function toTimelineBlock(
  row: SqliteRow,
): Omit<SessionTimelineBlock, "segments" | "nextSegmentCursor"> {
  return {
    blockId: String(row.block_id),
    sessionId: String(row.session_id),
    turnId: String(row.turn_id),
    runId: String(row.run_id),
    blockIndex: Number(row.block_index),
    kind: String(row.kind),
    status: String(row.status),
    metadata: JSON.parse(
      String(row.metadata_json ?? "{}"),
    ) as Record<string, unknown>,
  };
}

function toTimelineTurn(
  row: SqliteRow,
): Omit<SessionTimelineTurn, "blocks"> {
  return {
    sessionId: String(row.session_id),
    timelineIndex: Number(row.timeline_index),
    turnId: String(row.turn_id),
    runId: String(row.run_id),
    startedSequence: Number(row.started_sequence),
    endedSequence:
      row.ended_sequence === null || row.ended_sequence === undefined
        ? null
        : Number(row.ended_sequence),
    status: String(row.status) as SessionTimelineTurn["status"],
  };
}

function toPlan(row: SqliteRow): PersistedPlan {
  return {
    schemaVersion: Number(row.schema_version) as 1,
    planId: String(row.plan_id),
    source: String(row.source) as PersistedPlan["source"],
    workflowId: String(row.workflow_id),
    definitionRevision:
      row.definition_revision === null ? null : String(row.definition_revision),
    planIrHash: row.plan_ir_hash === null || row.plan_ir_hash === undefined ? null : String(row.plan_ir_hash),
    sessionId: row.session_id === null ? null : String(row.session_id),
    runId: row.run_id === null ? null : String(row.run_id),
    steps: (JSON.parse(String(row.steps)) as PersistedPlanStep[]).map(clonePlanStep),
    createdAt: String(row.created_at),
  };
}

function toArtifact(row: SqliteRow): ArtifactRecord {
  return {
    id: String(row.id),
    workItemId: String(row.work_item_id),
    runId: String(row.run_id),
    stepId: row.step_id === null ? null : String(row.step_id),
    kind: String(row.kind) as ArtifactKind,
    name: String(row.name),
    mimeType: String(row.mime_type),
    content: String(row.content),
    contentHash: String(row.content_hash),
    metadata: JSON.parse(String(row.metadata)) as Record<string, unknown>,
    createdAt: String(row.created_at),
  };
}

function toMessageAttachment(row: SqliteRow): MessageAttachmentRecord {
  return {
    schemaVersion: Number(row.schema_version) as 1,
    id: String(row.id),
    workItemId: String(row.work_item_id),
    name: String(row.name),
    mimeType: String(row.mime_type),
    dataBase64: String(row.data_base64),
    byteSize: Number(row.byte_size),
    contentHash: String(row.content_hash),
    createdAt: String(row.created_at),
  };
}

function toVerification(row: SqliteRow): VerificationRecord {
  return {
    id: String(row.id),
    workItemId: String(row.work_item_id),
    runId: String(row.run_id),
    stepId: row.step_id === null ? null : String(row.step_id),
    validator: String(row.validator),
    status: String(row.status) as VerificationStatus,
    summary: String(row.summary),
    artifactIds: JSON.parse(String(row.artifact_ids)) as string[],
    createdAt: String(row.created_at),
  };
}

function clonePlanStep(step: PersistedPlanStep): PersistedPlanStep {
  return {
    ...step,
    dependsOn: [...step.dependsOn],
    branches: step.branches.map((branch) => ({ ...branch })),
    retry: step.retry ? { ...step.retry } : null,
  };
}
