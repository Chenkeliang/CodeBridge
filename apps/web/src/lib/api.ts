import type { AgentTaskDraft, AgentTaskDefinition, AgentTaskAttempt, AgentTaskAttemptDetail, AgentTaskOptions, TaskCoverage, TaskPreflight, TaskAttentionItem, AlertIncidentView } from "@codebridge/core";
import type { ManagementSnapshot, ManagedRule, ManagedChat, ManagedAlertSourcePage, ManagedChannel, ChannelVerification } from "@codebridge/core";
import type { SessionCompactionResult, SessionObservationKind, WorkbenchActivity, WorkbenchEdit, WorkbenchLibrary, WorkbenchSidebar } from "@codebridge/core";
import type { NativeSessionCommand } from "@codebridge/core/native-session-command";
import { parseSessionEventWire } from "@codebridge/core/session-event-wire";
import { parseSseFrames } from "./sse";
import type {
  AgentCommand,
  AgentListResponse,
  AgentProfile,
  AgentSession,
  ApprovalRecord,
  ConfigOption,
  PiProvider,
  PiProviderPreset,
  ProviderHistoryImportResult,
  ProviderHistoryPreview,
  RunRecord,
  SendMessageInput,
  SessionCancelRunResult,
  SessionCompositeSnapshot,
  SessionEvent,
  SessionMessageReceipt,
  SessionRuntimeView,
  SessionSnapshot,
  SessionTimelinePage,
  SessionTurnView,
  SkillAssignmentInput,
  SkillCatalogSnapshot,
  SkillMutationKind,
  SkillMutationPlan,
  SkillMutationResult,
  TimelineSegmentPage,
  WorkspaceListing,
} from "./types";

let runtimeToken = "";

export function setRuntimeToken(token: string): void {
  runtimeToken = token;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly body: ErrorPayload | null = null,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

type ErrorPayload = {
  error?: string;
  code?: string;
  detail?: string;
  details?: string;
  message?: string;
  issues?: string[];
  missing?: Array<{ id: string; type: string; source: string; reason: string }>;
  source?: "binding" | "request";
  expected_definition_revision?: string;
  current_definition_revision?: string;
  requires_confirmation?: boolean;
} | null;

type SessionEventsPage = {
  events: SessionEvent[];
  next_sequence: number;
  has_more: boolean;
};

function mergeHeaders(init: RequestInit): Headers {
  const headers = new Headers(init.headers);
  if (runtimeToken && !headers.has("authorization")) {
    headers.set("authorization", `Bearer ${runtimeToken}`);
  }
  if (init.body != null && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return headers;
}

export async function request<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: mergeHeaders(init),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as ErrorPayload;
    const issueText = payload?.issues?.length ? payload.issues.join("; ") : undefined;
    const message = [payload?.message, payload?.detail ?? payload?.details ?? issueText]
      .filter((part): part is string => Boolean(part))
      .join(" · ") || `HTTP ${response.status}`;
    throw new ApiError(response.status, payload?.code ?? payload?.error ?? "http_error", message, payload);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

async function openSession(id: string): Promise<SessionCompositeSnapshot> {
  const snapshot = await request<SessionSnapshot>('/v1/sessions/' + encodeURIComponent(id));
  const composite = snapshot as SessionCompositeSnapshot;
  return {
    ...composite,
    events: composite.events ?? [],
    options: composite.options ?? [],
    runs: composite.runs ?? [],
  };
}

async function importSessions(input: { cwd?: string; agentId?: string } = {}): Promise<{ sessions: AgentSession[]; provider_errors: unknown[] }> {
  return request<{ sessions: AgentSession[]; provider_errors: unknown[] }>("/v1/sessions/import", {
    method: "POST",
    body: JSON.stringify({ cwd: input.cwd, agent_id: input.agentId }),
  });
}

function sendMessage(id: string, input: SendMessageInput): Promise<SessionMessageReceipt> {
  const headers = input.idempotencyKey ? { "Idempotency-Key": input.idempotencyKey } : undefined;
  const body = {
    message: input.message,
    model: input.model,
    permission_mode: input.permissionMode,
    effort: input.effort,
    attachments: input.attachments,
  };
  return request<SessionMessageReceipt>(`/v1/sessions/${encodeURIComponent(id)}/messages`, {
    method: "POST",
    ...(headers ? { headers } : {}),
    body: JSON.stringify(body),
  });
}

function cancelRun(id: string): Promise<{ stopped: boolean; run_id?: string }>;
function cancelRun(runId: string, runtimeVersion: number, key: string): Promise<{ stopped?: boolean; run_id?: string } & SessionCancelRunResult>;
function cancelRun(
  id: string,
  runtimeVersion?: number,
  key?: string,
): Promise<
  { stopped: boolean; run_id?: string }
  | ({ stopped?: boolean; run_id?: string } & SessionCancelRunResult)
> {
  if (typeof runtimeVersion === "number" && typeof key === "string") {
    return request<{ stopped?: boolean; run_id?: string } & SessionCancelRunResult>(`/v1/runs/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
      headers: {
        "Idempotency-Key": key,
        "If-Match": String(runtimeVersion),
      },
    });
  }
  return request<{ stopped: boolean; run_id?: string }>(`/v1/sessions/${encodeURIComponent(id)}/cancel`, {
    method: "POST",
    body: "{}",
  });
}

async function events(id: string, afterSequence = 0): Promise<SessionEventsPage> {
  const params = new URLSearchParams({ after_sequence: String(afterSequence) });
  const page = await request<{
    events: unknown;
    next_sequence: unknown;
    has_more: unknown;
  }>(`/v1/sessions/${encodeURIComponent(id)}/events?${params}`);
  if (
    !Array.isArray(page.events)
    || !Number.isInteger(page.next_sequence)
    || typeof page.has_more !== "boolean"
  ) {
    throw new Error("session_event_schema_mismatch");
  }
  return {
    events: page.events.map(parseSessionEventWire),
    next_sequence: page.next_sequence as number,
    has_more: page.has_more,
  };
}

async function queue(sessionId: string, afterPosition: number | null): Promise<SessionRuntimeView["queue"]> {
  const params = new URLSearchParams({ limit: "100" });
  if (afterPosition !== null) params.set("after_position", String(afterPosition));
  return request<SessionRuntimeView["queue"]>(`/v1/sessions/${encodeURIComponent(sessionId)}/queue?${params}`);
}

async function timeline(sessionId: string, before: number): Promise<SessionTimelinePage> {
  const params = new URLSearchParams({ before: String(before), limit: "50" });
  return request<SessionTimelinePage>(`/v1/sessions/${encodeURIComponent(sessionId)}/timeline?${params}`);
}

async function segments(sessionId: string, blockId: string, after: number): Promise<TimelineSegmentPage> {
  const params = new URLSearchParams({ after: String(after), limit: "100" });
  return request<TimelineSegmentPage>(`/v1/sessions/${encodeURIComponent(sessionId)}/blocks/${encodeURIComponent(blockId)}/segments?${params}`);
}

async function resumeQueue(sessionId: string, version: number, key: string): Promise<{ runtime: SessionRuntimeView }> {
  return request<{ runtime: SessionRuntimeView }>(`/v1/sessions/${encodeURIComponent(sessionId)}/queue/resume`, {
    method: "POST",
    headers: {
      "Idempotency-Key": key,
      "If-Match": String(version),
    },
  });
}

async function cancelQueuedTurn(sessionId: string, turnId: string, version: number, key: string): Promise<{ turn: SessionTurnView; runtime: SessionRuntimeView }> {
  return request<{ turn: SessionTurnView; runtime: SessionRuntimeView }>(`/v1/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(turnId)}`, {
    method: "DELETE",
    headers: {
      "Idempotency-Key": key,
      "If-Match": String(version),
    },
  });
}

async function submission(id: string, key: string): Promise<SessionMessageReceipt> {
  return request<SessionMessageReceipt>(`/v1/sessions/${encodeURIComponent(id)}/submissions/${encodeURIComponent(key)}`);
}

export const api = {
  agentTasks: (signal?: AbortSignal) => request<{ revision: string; tasks: AgentTaskDefinition[]; scheduler: { running: boolean; enabled?: boolean; active?: number; maxConcurrent?: number; lastCheckAt: string | null; lastError: string | null; maintenance: boolean } }>("/v1/management/agent-tasks", {signal}),
  agentTaskOptions: () => request<AgentTaskOptions>("/v1/management/agent-tasks/options"),
  agentTask: (id: string, offset = 0) => request<{ revision: string; task: AgentTaskDefinition; coverage?: TaskCoverage; runs: AgentTaskAttempt[]; total: number; nextOffset: number | null }>(`/v1/management/agent-tasks/${encodeURIComponent(id)}?offset=${offset}`),
  preflightAgentTask: (draft: AgentTaskDraft, revision: string, taskId?: string) => request<TaskPreflight>(`/v1/management/agent-tasks/preflight${taskId ? `?taskId=${encodeURIComponent(taskId)}` : ""}`, { method: "POST", headers: { "if-match": revision }, body: JSON.stringify(draft) }),
  saveAgentTask: (draft: AgentTaskDraft, revision: string, key: string, task?: AgentTaskDefinition) => request<{ revision: string; task: AgentTaskDefinition; preflight: TaskPreflight }>(`/v1/management/agent-tasks${task ? `/${encodeURIComponent(task.id)}` : ""}`, {
    method: task ? "PUT" : "POST", headers: { "if-match": revision, "idempotency-key": key }, body: JSON.stringify(task ? { version: task.version, task: draft } : draft),
  }),
  agentTaskAction: (id: string, action: "pause" | "resume" | "run" | "retry" | "resend" | "acknowledge", revision: string, body: unknown, key: string, attemptId?: string) =>
    request<{ revision: string; task?: AgentTaskDefinition; attempt?: AgentTaskAttempt }>(`/v1/management/agent-tasks/${encodeURIComponent(id)}${attemptId ? `/runs/${encodeURIComponent(attemptId)}` : ""}/${action}`, { method: "POST", headers: { "if-match": revision, "idempotency-key": key }, body: JSON.stringify(body) }),
  agentTaskAttempt: (id: string, attemptId: string) => request<AgentTaskAttemptDetail & { revision: string }>(`/v1/management/agent-tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(attemptId)}`),
  followups: (offset=0) => request<import("@codebridge/core").FollowupView>(`/v1/management/followups?offset=${offset}`),
  pendingTasks: (kind?: TaskAttentionItem["kind"], offset = 0, signal?: AbortSignal) => request<{ items: TaskAttentionItem[]; total: number; nextOffset: number | null; issues: string[]; permissionsAvailable?: boolean; checkedAt: string }>(`/v1/management/pending?offset=${offset}${kind ? `&kind=${encodeURIComponent(kind)}` : ""}`, {signal}),
  resolveAgentPermission: (runId: string, requestId: string, approve: boolean) => request<{ resolved: boolean }>(`/v1/runs/${encodeURIComponent(runId)}/permission`, { method: "POST", body: JSON.stringify({ approve, request_id: requestId }) }),
  alertIncidents: (chatId: string, status = "", offset = 0) => request<{ items: AlertIncidentView[]; total: number; nextOffset: number | null }>(`/v1/management/alerts/${encodeURIComponent(chatId)}/incidents?offset=${offset}${status ? `&status=${encodeURIComponent(status)}` : ""}`),
  downloadTaskFile: async (id: string, name: string) => {
    const response = await fetch(`/v1/management/agent-task-files/${encodeURIComponent(id)}`, { headers: mergeHeaders({}) });
    if (!response.ok) throw new Error("结果文件下载失败，请检查服务后重试");
    const url = URL.createObjectURL(await response.blob()), link = document.createElement("a");
    link.href = url; link.download = name; document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  },
  management: () => request<ManagementSnapshot>("/v1/management"),
  changeManagement: (url: string, method: string, revision: string, body: unknown) => request<ManagementSnapshot>(`/v1/management${url}`, { method, headers: { "If-Match": revision }, body: JSON.stringify(body) }),
  channelConnections: (signal?: AbortSignal) => request<{ bots?:import("@codebridge/core").BotSummary; channels: Array<Pick<ManagedChannel, "channel" | "configured" | "connected" | "connection"> |
    { channel: "slack"; configured:boolean; connected:boolean; enabled:boolean; installationVerified:boolean;
      paired?: {name:string;user:string;dm:string}; connection?: never }> }>("/v1/management/connections", {signal}),
  testChannelConnection: (channel: ManagedChannel["channel"], revision: string, body: unknown) => request<ChannelVerification>(`/v1/management/connections/${channel}/test`, { method: "POST", headers: { "If-Match": revision }, body: JSON.stringify(body) }),
  managementChats: () => request<{ chats: ManagedChat[] }>("/v1/management/feishu/chats"),
  managementAlertSources: (chat: string, pageToken?: string) => request<ManagedAlertSourcePage>(`/v1/management/feishu/sources/${encodeURIComponent(chat)}${pageToken ? "?" + new URLSearchParams({ pageToken }) : ""}`),
  managementMembers: (chat: string) => request<{ members: Array<{ id: string; name: string }> }>(`/v1/management/feishu/members/${encodeURIComponent(chat)}`),
  availableLocalTasks: () => request<{ tasks: Array<{ source: string; label: string }> }>("/v1/management/local/available"),
  managedRule: (chat: string, file?: string) => request<ManagedRule>(`/v1/management/alerts/${encodeURIComponent(chat)}/rules${file ? `?file=${encodeURIComponent(file)}` : ""}`),
  saveManagedRule: (chat: string, revision: string, body: unknown) => request<{ revision: string; backup: string }>(`/v1/management/alerts/${encodeURIComponent(chat)}/rules`, { method: "PUT", headers: { "If-Match": revision }, body: JSON.stringify(body) }),
  skills: () => request<SkillCatalogSnapshot>("/v1/skills"),
  pickSkillSource: () => request<SkillCatalogSnapshot | { cancelled: true }>(
    "/v1/skills/sources/pick",
    { method: "POST", body: "{}" },
  ),
  previewSkillAssignment: (input: SkillAssignmentInput) =>
    request<SkillMutationPlan>("/v1/skills/assignments/preview", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  previewSkillAdopt: (skillId: string) =>
    request<SkillMutationPlan>(`/v1/skills/${encodeURIComponent(skillId)}/adopt/preview`, {
      method: "POST",
    }),
  previewSkillGlobalState: (skillId: string, enabled: boolean) =>
    request<SkillMutationPlan>(`/v1/skills/${encodeURIComponent(skillId)}/global-state/preview`, {
      method: "POST",
      body: JSON.stringify({ enabled }),
    }),
  previewSkillUnmanage: (skillId: string) =>
    request<SkillMutationPlan>(`/v1/skills/${encodeURIComponent(skillId)}/unmanage/preview`, {
      method: "POST",
    }),
  applySkillPlan: (kind: SkillMutationKind, planId: string) =>
    request<SkillMutationResult>(`/v1/skills/${kind}-plans/${encodeURIComponent(planId)}/apply`, {
      method: "POST",
    }),
  agents: () => request<AgentListResponse>("/v1/agents", {signal:AbortSignal.timeout(12_000)}),
  detectAgent: (agentId: string) =>
    request<AgentProfile>(`/v1/agents/${encodeURIComponent(agentId)}/detect`, {
      method: "POST", signal:AbortSignal.timeout(30_000),
    }),
  detectAllAgents: () =>
    request<AgentListResponse>("/v1/agents/detect", { method: "POST" }),
  installAgent: (agentId: string, strategyId: string) =>
    request<AgentProfile>(`/v1/agents/${encodeURIComponent(agentId)}/install`, {
      method: "POST",
      body: JSON.stringify({ strategy_id: strategyId }),
    }),
  setDefaultAgent: (agentId: string) =>
    request<AgentListResponse>("/v1/settings/default-agent", {
      method: "PATCH",
      body: JSON.stringify({ agent_id: agentId }),
    }),
  sessions: async (importProvider = false, includeArchived = false, onSidebar?: (data?: WorkbenchSidebar) => void) => {
    const params = new URLSearchParams();
    if (importProvider) params.set("import", "true");
    if (includeArchived) params.set("include_archived", "true");
    if (onSidebar) params.set("workbench", "true");
    const query = params.toString();
    const response = await request<{ sessions: AgentSession[]; workbench?: WorkbenchSidebar }>(`/v1/sessions${query ? `?${query}` : ""}`);
    onSidebar?.(response.workbench);
    return response.sessions;
  },
  importSessions,
  session: (id: string) => request<AgentSession>(`/v1/sessions/${encodeURIComponent(id)}`),
  openSession,
  previewProviderHistory: (sessionId: string) =>
    request<ProviderHistoryPreview>(
      `/v1/sessions/${encodeURIComponent(sessionId)}/provider-history/preview`,
      { method: "POST" },
    ),
  importProviderHistory: (sessionId: string, idempotencyKey: string) =>
    request<ProviderHistoryImportResult>(
      `/v1/sessions/${encodeURIComponent(sessionId)}/provider-history/import`,
      {
        method: "POST",
        headers: { "Idempotency-Key": idempotencyKey },
        body: JSON.stringify({ confirm: true }),
      },
    ),
  pickProject: () => request<{path:string} | {cancelled:true}>("/v1/workbench/directories/pick", { method: "POST" }),
  changeLibrary: (revision: number, edit: WorkbenchEdit) =>
    request<{ library: WorkbenchLibrary; id: string }>("/v1/workbench/library", {
      method: "PATCH", body: JSON.stringify(edit), headers: { "If-Match": String(revision) },
    }),
  workbenchActivity: (days: number) => request<WorkbenchActivity>(`/v1/workbench/activity?days=${days}`),
  createSession: (agentId: string, options?: { project?: { id: string; cwd: string }; title?: string; key?: string }) =>
    request<AgentSession>("/v1/sessions", {
      method: "POST", headers: options?.key ? { "Idempotency-Key": options.key } : undefined,
      body: JSON.stringify({
        agent_id: agentId, title: options?.title, cwd: options?.project?.cwd,
        folder_id: options?.project?.id, workbench_project: options?.project?.id,
      }),
    }),
  updateSession: (id: string, update: Record<string, unknown>) =>
    request<AgentSession>(`/v1/sessions/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(update) }),
  deleteSession: (id: string, version: string) => request<void>(`/v1/sessions/${encodeURIComponent(id)}`, { method: "DELETE", headers:{"If-Match":version} }),
  configOptions: async (id: string) =>
    (await request<{ options?: ConfigOption[] }>(`/v1/sessions/${encodeURIComponent(id)}/config-options`)).options ?? [],
  providers: async () =>
    (await request<{ providers?: Record<string, PiProvider> }>("/v1/providers")).providers ?? {},
  saveProviders: (file: { providers: Record<string, PiProvider> }) =>
    request<{ ok: boolean }>("/v1/providers", { method: "PUT", body: JSON.stringify(file) }),
  providerPresets: async () =>
    (await request<{ presets?: PiProviderPreset[] }>("/v1/providers/presets")).presets ?? [],
  testProvider: (provider: { baseUrl: string; apiKey?: string; authHeader?: boolean; api?: string; model?: string }) =>
    request<{ ok: boolean; detail: string; compatSuggestion?: Record<string, unknown> }>("/v1/providers/test", { method: "POST", body: JSON.stringify(provider) }),
  commands: async (id: string) =>
    (await request<{ commands?: AgentCommand[] }>(`/v1/sessions/${encodeURIComponent(id)}/commands`)).commands ?? [],
  compactSession: (id: string, providerId: string, instructions: string, key: string, command: NativeSessionCommand = "compact") =>
    request<SessionCompactionResult>(
      `/v1/sessions/${encodeURIComponent(id)}/compact`, {
        method: "POST", headers: { "idempotency-key": key },
        body: JSON.stringify({ provider_session_id: providerId, instructions, command }),
      },
    ),
  sessionObservation: (id: string, kind: SessionObservationKind) =>
    request<{ text: string }>(`/v1/sessions/${encodeURIComponent(id)}/observations/${kind}`),
  latestNativeReview: (id: string, reportId?: string) =>
    request<{ text: string | null }>(`/v1/sessions/${encodeURIComponent(id)}/review-result${reportId ? `?${new URLSearchParams({ report: reportId })}` : ""}`),
  pickDirectory: (id: string) =>
    request<AgentSession | { cancelled: true }>(`/v1/sessions/${encodeURIComponent(id)}/directories/pick`, { method: "POST", body: "{}" }),
  workspaceEntries: (id: string, root?: string, relativePath = "") => {
    const params = new URLSearchParams({ path: relativePath });
    if (root) params.set("root", root);
    return request<WorkspaceListing>(`/v1/sessions/${encodeURIComponent(id)}/files?${params}`);
  },
  sendMessage,
  runs: async (id: string) =>
    (await request<{ runs: RunRecord[] }>(`/v1/sessions/${encodeURIComponent(id)}/runs`)).runs,
  cancelRun,
  events,
  approvals: async (runId: string) =>
    (await request<{ approvals: ApprovalRecord[] }>(`/v1/runs/${encodeURIComponent(runId)}/approvals`)).approvals,
  approve: (runId: string, approvalId: string) =>
    request(`/v1/runs/${encodeURIComponent(runId)}/approve`, { method: "POST", body: JSON.stringify({ approval_id: approvalId }) }),
  reject: (runId: string, approvalId: string) =>
    request(`/v1/runs/${encodeURIComponent(runId)}/reject`, { method: "POST", body: JSON.stringify({ approval_id: approvalId }) }),
  queue,
  timeline,
  segments,
  resumeQueue,
  cancelQueuedTurn,
  submission,
};

export async function streamSessionEvents(
  sessionId: string,
  afterSequence: number,
  signal: AbortSignal,
  onEvent: (event: SessionEvent) => void,
): Promise<void> {
  const response = await fetch(
    `/v1/sessions/${encodeURIComponent(sessionId)}/events?live=true&after_sequence=${afterSequence}`,
    { headers: mergeHeaders({}), signal },
  );
  if (!response.ok || !response.body) throw new Error("无法连接事件流");
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("text/event-stream")) {
    throw new Error("session_event_transport_mismatch");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const abort = () => {
    void reader.cancel().catch(() => undefined);
  };
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return;
      buffer += decoder.decode(chunk.value, { stream: true });
      const parsed = parseSseFrames<unknown>(buffer);
      buffer = parsed.remainder;
      parsed.events.map(parseSessionEventWire).forEach(onEvent);
    }
  } finally {
    signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
