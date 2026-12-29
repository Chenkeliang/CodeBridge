export type TaskNotificationMode = "result" | "errors" | "progress";
export interface AgentTaskTarget { channel: "local" | "feishu" | "telegram"; chatId?: string; topicId?: string }
export interface TaskDependencies { cli?: string[]; mcp?: string[] }
export interface TaskWatch {
  source: "git_head" | "feishu_topic";
  maxIntervalMinutes?: number;
  skipInitial?: boolean;
}
export interface TaskProbe {
  source: TaskWatch["source"];
  status: "changed" | "unchanged" | "error";
  checkedAt: string;
  fingerprint?: string;
}
export interface TaskCoverageRange { from: string; through: string }
export interface TaskCoverage {
  planned: number; observed: number; skipped: number; failed: number;
  coveredThrough?: string;
  gaps: TaskCoverageRange[];
  sources?: Array<{ source: string; observed: number; coveredThrough?: string; gaps: TaskCoverageRange[] }>;
  probes?: { changed: number; unchanged: number; errors: number };
}
export interface FollowupRequest {
  watch?: TaskWatch;
  sources?: string[];
  dependencies?: TaskDependencies;
  condition?: string;
  name: string; prompt: string; skills?: string[]; intervalMinutes?: number; timeoutMinutes?: number;
  notifyNames?: string[]; allowedNotifyNames?: string[];
}
export interface FollowupObservation {
  evidence?: Array<{ source: string; coveredFrom: string; coveredThrough: string }>;
  checkpoint?: string;
  coveredFrom?: string;
  coveredThrough?: string;
  status: "waiting" | "progress" | "completed" | "blocked";
  summary: string; key?: string; notifyNames?: string[];
  caseStatus?: "resolved" | "no_action" | "waiting" | "blocked";
}
export interface FollowupRecipient { name: string; id: string; kind: "user" | "bot" }
export interface AgentTaskFollowup {
  progressCard?: true;
  sources?: string[];
  deadlineResult?: "window_elapsed" | "timeout";
  condition?: string;
  checkpoint?: string;
  coveredFrom?: string;
  coveredThrough?: string;
  origin: { runId: string; sourceMessageId: string; creatorId: string; managerIds: string[]; isGroup: boolean };
  deadlineAt: string;
  status: "waiting" | "completed" | "blocked" | "expired" | "cancelled";
  recipients: FollowupRecipient[];
  defaultRecipientIds: string[];
  lastSummary?: string;
  lastObservedAt?: string;
  lastObservationKey?: string;
}
export interface AgentTaskDraft {
  /** Set only on the server when an approved ACP instance is selected. */
  acpRevision?: string;
  watch?: TaskWatch;
  dependencies?: TaskDependencies;
  name: string;
  prompt: string;
  agentId: string;
  cwd: string;
  skills: string[];
  model: string | null;
  effort: string | null;
  permissionMode: string | null;
  schedule: string;
  timezone: string;
  catchUp: "once" | "skip";
  notification: TaskNotificationMode;
  target: AgentTaskTarget;
  enabled: boolean;
  /** Backend-bound provenance; ordinary task draft endpoints do not accept this field. */
  followup?: AgentTaskFollowup;
}
export type AgentTaskSchedule =
  | { kind: "once"; at: string; label: string }
  | { kind: "interval"; minutes: number; label: string }
  | { kind: "cron"; expression: string; label: string };
export interface AgentTaskDefinition extends AgentTaskDraft {
  lifecycle?: "archived" | "trash";
  watchState?: { fingerprint?: string; pendingFingerprint?: string; lastCheckedAt: string; intervalMinutes: number; failures: number };
  id: string; version: number; createdAt: string; updatedAt: string;
  parsedSchedule: AgentTaskSchedule;
  nextRunAt: string | null; activeAttemptId: string | null;
  lastRunAt: string | null; pausedReason: string | null;
  /** Omitted when clear. Null means an old interrupted task has no surviving attempt record. */
  pendingReviewAttemptId?: string | null;
}
export type AgentTaskAttemptStatus = "claimed" | "queued" | "running" | "waiting" | "succeeded" | "failed" | "cancelled" | "interrupted" | "skipped";
export type TaskNoticeState = "sending" | "sent" | "failed" | "unknown" | "acknowledged" | "suppressed";
export interface TaskNotice {
  id: string; attemptId: string; kind: "start" | "progress" | "approval" | "result" | "resend" | "acknowledgement";
  state: TaskNoticeState; text: string; error: string | null; messageId: string | null;
  createdAt: string; finishedAt: string | null;
  notifyNames?: string[];
}
export interface AgentTaskAttempt {
  probe?: TaskProbe;
  id: string; taskId: string; trigger: "scheduled" | "manual" | "retry";
  scheduledAt: string; startedAt: string; finishedAt: string | null;
  status: AgentTaskAttemptStatus; reason: string | null; outcomeUncertain: boolean;
  sessionId: string; runId: string | null; turnId: string | null; workItemId: string | null;
  definition: AgentTaskDraft;
  retryOf: string | null;
  result: string;
  deliveryState: "pending" | "sent" | "failed" | "unknown" | "suppressed" | "local" | "acknowledged";
  observation?: FollowupObservation;
  followupApplied?: boolean;
}
export interface TaskFile {
  id: string; attemptId: string; name: string; path: string; size: number; sha256: string; createdAt: string; deliveryOwner: "task" | "agent";
}
export interface AgentTaskAttemptDetail {
  noticeExpired?: boolean;
  attempt: AgentTaskAttempt; notices: TaskNotice[]; files: TaskFile[]; sessionAvailable: boolean;
  events: Array<{ sequence: number; type: string; at: string; summary: string }>;
  eventsTruncated: boolean;
}
export interface TaskPreflight {
  valid: boolean;
  checks: Array<{ name: string; ok: boolean; message: string }>;
  schedule: AgentTaskSchedule;
  nextRuns: string[];
}
export interface AgentTaskOptions {
  agents: Array<{ id: string; name: string; ready: boolean }>;
  skills: Array<{ id: string; name: string; description: string; agentIds: string[] }>;
  targets: Array<{ label: string; target: AgentTaskTarget }>;
  defaultCwd: string;
  timezone: string;
}
export interface TaskAttentionItem {
  id: string; kind: "runtime_approval" | "agent_permission" | "paused_queue" | "failed_run" | "task_delivery";
  title: string; summary: string; sessionId: string | null; agentId: string | null;
  runId: string | null; taskId?: string; attemptId?: string;
  updatedAt: string; approvalId?: string; expiresAt?: string | null;
}
export interface AlertIncidentView {
  id: string; chatId: string; status: string; summary: string; content: string;
  senderAppId: string; firstSeenAt: string; lastSeenAt: string;
  repeatCount: number; sourceMessageIds: string[];
  responsibleOpenIds: string[]; approverOpenIds: string[];
  sessionId: string | null;
  dismissal: { reason: string; at: string } | null;
}

/** Model-selected intent; actor, source message, scope and newer decisions are verified by Bridge. */
export interface AlertClosureRequest {
  mode: "direct" | "propose" | "confirm" | "cancel";
  /** Source/version issued by the native channel input, never the original Turn actor. */
  sourceRef: string;
  /** Display label only; never used to select cases. */
  subject?: string;
  incidentIds?: string[];
  proposalId?: string;
}
export type AlertClosureResult =
  | { status: "dismissed"; incidentCount: number; cardCount: number; emoji: "DONE" }
  | { status: "dismissed"; incidentCount: number; cardCount: number; pending: true }
  | { status: "waiting" | "investigating"; pending: true; incidentCount?: number; cardCount?: number; proposalId?: string };
