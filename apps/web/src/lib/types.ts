import type { SessionEventWire } from "@codebridge/core/session-event-wire";

export interface AgentDiagnostic {
  stage: "detect" | "install" | "configure" | "health";
  code: string;
  message: string;
  details?: string;
  exit_code?: number;
}

export interface AgentInstallStrategy {
  id: string;
  label: string;
  command: string;
  args: string[];
  available: boolean;
  requires_confirmation: true;
}

export interface AgentSetupManifest {
  agent_id: string;
  display_name: string;
  adapter: "sdk" | "acp" | "cli";
  install_strategies: AgentInstallStrategy[];
  configuration_owner: "codebridge" | "agent";
  configuration_path?: string;
  documentation_url?: string;
  supports_managed_configuration: boolean;
}

export interface AgentSetupState {
  installation: "installed" | "missing" | "unknown";
  configuration: "configured" | "needs_configuration" | "unknown";
  runtime: "healthy" | "unavailable" | "not_started";
  version?: string;
  executable_path?: string;
  diagnostic?: AgentDiagnostic;
  can_select_default: boolean;
  can_create_session: boolean;
}

export interface AgentProfile {
  instance?: import("@codebridge/core").AcpInstanceInfo;
  agent_id: string;
  display_name: string;
  adapter: "sdk" | "acp" | "cli";
  status: "healthy" | "unavailable" | "needs_setup";
  capabilities: string[];
  models: string[];
  session_features: string[];
  setup?: AgentSetupState;
  setup_manifest?: AgentSetupManifest;
}

export interface AgentListResponse {
  agents: AgentProfile[];
  default_agent_id: string | null;
  effective_default_agent_id: string | null;
}

export interface AgentSession {
  folder_id?: string | null;
  session_id: string;
  agent_id: string;
  provider_session_id: string | null;
  task_record_id: string | null;
  model: string | null;
  effort: string | null;
  config_overrides?: Record<string, string | boolean>;
  permission_mode: string | null;
  cwd: string | null;
  additional_directories: string[];
  title: string | null;
  status: string;
  pinned_at: string | null;
  archived_at: string | null;
  trashed?:boolean;
  channel_source?:{channel:string;chat:string;botName?:string};
  source_label?:string;
  related_task?:{id:string;attempt:string;name:string};
  created_at: string;
  updated_at: string;
}

export interface ConfigOptionValue {
  value: string;
  name?: string;
  description?: string;
}

export interface ConfigOption {
  id: string;
  name: string;
  fixed?: boolean;
  type: string;
  category?: string;
  currentValue?: string;
  values: ConfigOptionValue[];
}

export interface AgentCommand {
  name: string;
  description: string;
  input?: { hint: string };
  source?: "agent";
  status?: "discovered" | "available";
  unavailableReason?: import("@codebridge/core/native-session-command").NativeCommandUnavailableReason;
}

export type SkillAgentId = "codex" | "claude" | "cursor" | "opencode" | "pi";
export type SkillSourceKind = "shared" | "disabled" | "adopted" | "agent_native";
export type SkillGlobalState = "enabled" | "disabled" | "split_brain" | "external" | "invalid";
export type SkillDeliveryMode = "shared_native" | "symlink_projection";
export type SkillOwnership = "codebridge_managed" | "external_observed" | "native_managed";
export type SkillProjectionState = "follows_global" | "linked" | "absent" | "conflict" | "broken";
export type SkillAssignmentAction = "create_link" | "remove_link" | "noop" | "conflict";

export interface SkillTargetView {
  agent_id: SkillAgentId;
  delivery_mode: SkillDeliveryMode;
  target_path: string;
  state: SkillProjectionState;
  mutable: boolean;
  detail: string | null;
}

export interface SkillCatalogEntry {
  id: string;
  name: string;
  description: string | null;
  source_path: string;
  source_kind: SkillSourceKind;
  package_revision: string;
  revision: string;
  global_state: SkillGlobalState;
  ownership: SkillOwnership;
  can_apply: boolean;
  tags: string[];
  updated_at: string;
  targets: SkillTargetView[];
}

export interface SkillTargetDefinition {
  agent_id: SkillAgentId;
  display_name: string;
  root_path: string;
  delivery_mode: SkillDeliveryMode;
}

export interface SkillCatalogSnapshot {
  skills: SkillCatalogEntry[];
  targets: SkillTargetDefinition[];
  summary: { total: number; sources: number; linked: number; issues: number; recovery_required?: number };
  scanned_at: string;
}

export interface SkillAssignmentInput {
  skill_id: string;
  agent_id: SkillAgentId;
  enabled: boolean;
}

export interface SkillAssignmentPreview {
  skill_id: string;
  skill_name: string;
  agent_id: SkillAgentId;
  enabled: boolean;
  source_path: string;
  target_path: string;
  current_state: SkillProjectionState;
  action: SkillAssignmentAction;
  detail: string | null;
  can_apply: boolean;
}

export interface SkillAssignmentResult extends SkillAssignmentPreview {
  state: SkillProjectionState;
}

export type SkillMutationKind = "adopt" | "global_state" | "assignment" | "unmanage";

export interface SkillMutationStep {
  action: "move" | "create_link" | "remove_link" | "set_ownership" | "set_assignment";
  source_path?: string;
  target_path?: string;
  detail: string;
}

export interface SkillMutationPlan {
  plan_id: string;
  kind: SkillMutationKind;
  skill_id: string;
  package_revision: string;
  source_path: string;
  target_path: string;
  expires_at: string;
  steps: SkillMutationStep[];
  can_apply: boolean;
  detail: string | null;
  request: { enabled?: boolean; agent_id?: SkillAgentId };
}

export interface SkillMutationResult {
  plan_id: string;
  transaction_id: string;
  snapshot: SkillCatalogSnapshot;
}

export interface WorkspaceEntry {
  name: string;
  path: string;
  absolutePath: string;
  kind: "directory" | "file";
}

export interface WorkspaceListing {
  ok: boolean;
  root?: string;
  path?: string;
  relativePath?: string;
  entries: WorkspaceEntry[];
  error?: string;
}

export interface MessageAttachmentInput {
  name: string;
  mimeType: string;
  dataBase64: string;
}

export interface RunRecord {
  run_id: string;
  status: string;
}

export interface ApprovalRecord {
  id: string;
  run_id: string;
  step_id: string;
  capability_id: string;
  session_id: string;
  environment: string;
  target_resource: string;
  status: "requested" | "granted" | "revoked" | "expired" | string;
  created_at: string;
  expires_at: string | null;
}

export type SessionEvent = SessionEventWire;

export type SessionRunStatus =
  | "queued"
  | "running"
  | "waiting"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface SessionRuntimeView {
  active_run: RunRecord | null;
  queue_state: "ready" | "paused";
  queue_pause_reason: "failed" | "cancelled" | "interrupted" | "stale" | null;
  queue: {
    turns: SessionTurnView[];
    total: number;
    next_cursor: number | null;
  };
  version: number;
  last_event_sequence: number;
}

export interface SessionTurnView {
  turn_id: string;
  queue_position: number;
  status: "queued" | "dispatched" | "cancelled";
  version: number;
  message: {
    text: string;
    attachment_ids: string[];
  };
  created_at: string;
}

export interface TimelineSegmentView {
  segment_id: string;
  segment_index: number;
  content: string;
  byte_length: number;
  sealed: boolean;
}

export interface TimelineBlockView {
  block_id: string;
  block_index: number;
  kind: "user_message" | "assistant" | "thought" | "work" | "tool" | "approval" | "error";
  status: string;
  metadata: Record<string, unknown>;
  segments: TimelineSegmentView[];
  next_segment_cursor: number | null;
}

export interface TimelineTurnView {
  timeline_index: number;
  turn_id: string;
  run_id: string;
  status: SessionRunStatus;
  blocks: TimelineBlockView[];
}

export interface SessionTimelinePage {
  turns: TimelineTurnView[];
  previous_cursor: number | null;
  truncated_block_ids: string[];
}

export interface TimelineSegmentPage {
  segments: TimelineSegmentView[];
  next_cursor: number | null;
}

export interface SessionSnapshot {
  session: AgentSession;
  runtime: SessionRuntimeView;
  timeline: SessionTimelinePage;
  commands: AgentCommand[];
}

export interface SessionCompositeSnapshot extends SessionSnapshot {
  events: SessionEvent[];
  options: ConfigOption[];
  runs: RunRecord[];
}

export interface ProviderHistoryPreview {
  providerSessionId: string;
  importedPosition: number;
  providerPosition: number;
  importableEvents: number;
  nextDigest: string;
}

export interface ProviderHistoryImportResult {
  importedEvents: number;
  importedTurns: number;
  lastEventSequence: number;
}

export interface SubmitTurnReceipt {
  acceptance: "queued" | "dispatched";
  turn: SessionTurnView;
  runtime: SessionRuntimeView;
}

export interface SessionMessageReceipt extends SubmitTurnReceipt {
  event_id: string;
  sequence: number;
}

export interface SessionCancelRunResult {
  disposition: "cancelled" | "interrupting" | "already_terminal";
  run: RunRecord;
}

export interface SendMessageInput {
  message: string;
  model: string | null;
  attachments: MessageAttachmentInput[];
  permissionMode: string | null;
  effort: string | null;
  idempotencyKey: string;
}

export interface PiProviderModel {
  id: string;
  name?: string;
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null>;
  input?: Array<"text" | "image">;
  contextWindow?: number;
  maxTokens?: number;
  [key: string]: unknown;
}

export interface PiProvider {
  baseUrl: string;
  api: string;
  apiKey?: string;
  authHeader?: boolean;
  models: PiProviderModel[];
  [key: string]: unknown;
}

export interface PiProviderPreset {
  id: string;
  name: string;
  baseUrl: string;
  api: string;
  models: PiProviderModel[];
}
