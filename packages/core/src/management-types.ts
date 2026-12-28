/** Local read projection. Keys identify records, never approval or execution authority. */
export interface FollowupEvent {
  kind: "case" | "operation" | "task" | "alert" | "personal";
  title: string;
  at: number;
  owner: string;
  execution: string;
  verification: string;
  delivery: string;
  outcome: string;
  manualClosure?: boolean;
  actionNeeded?: boolean;
  approval?: string;
  deadline?: number;
  nextCheck?: number;
  taskId?: string;
  attemptId?: string;
  sessions?: Array<{ sessionId:string; turnId:string; runId:string }>;
}
export interface FollowupView {
  items: Array<{ ref: string; events: FollowupEvent[] }>;
  issues: string[];
  total: number;
  nextOffset: number | null;
  checkedAt: number;
}

export interface ManagedChannelConnection {
  state: "unconfigured" | "unknown" | "connected" | "disconnected" | "pending" | "applying" | "error";
  canApply: boolean; environmentManaged: boolean; appId?: string; identity?: string;
  message?: string; blockedReason?: string;
}
export interface ChannelVerification { valid: true; identity: string; message: string }
/** Public contracts only. Values are loaded from private per-host runtime configuration. */
export interface ManagedChannel {
  catalog?: Array<{epoch?:number;id:string;name:string;status:string;version:string;risk:string;
    summary?: string; environments?:string[]; confirmation?:string; privatePreview?:boolean; expectedCount?:number;
    visibility?:string; adapter?:string; phases?:string[]; parameters?:string[]; aliases?:string[]}>;
  groupAccess?: Array<{
    grantVersion?:number;
    bindings?:Record<string,Array<{id:string;version:string;epoch:number;reason?:string}>>;
    temporary?: Array<{id:string;grantedBy:string;expiresAt:number}>;
    effectiveRules?:Record<string, Record<string,{readOnly:boolean;confirm:string}>>;
    denied?: Record<string,string[]>;
    direct?: Record<string,string[]>;
    chat: string; environment: string; writes: boolean; defaults: string[];
    users: Array<{ id: string; effective: string[] }>;
    audit: Array<{ actor: string; action: string; state: string; at: number; confirmedBy?: string }>;
  }>;
  superAdmin?: string;
  collaborationModel?: string;
  feishuGrants?: NonNullable<import("./config-schema.js").AppConfig["access"]>["feishuGrants"];
  channel: "feishu" | "telegram"; configured: boolean; connected: boolean | null; credentialSource: string;
  administrators: string[]; allowedUsers: string[]; allowedChats: string[];
  connection?: ManagedChannelConnection;
  dmMode?: string; dmAllowlist?: string[]; requireMention?: boolean;
  scenarios?: Array<{ name: string; chats: string[]; requireMention?: boolean; enabled?: boolean }>;
}
export interface ManagedChat { id: string; name: string }
/** The sample is a recent message, not a verified bot display name. */
export interface ManagedAlertSource { id: string; preview: string }
export interface ManagedAlertSourcePage { sources: ManagedAlertSource[]; nextPageToken?: string }
export interface ManagedAlert {
  channel?: "feishu";
  chatId: string; name?: string; senderAppIds: string[]; approverOpenIds: string[]; responsibleOpenIds?: string[];
  /** Group preference before the global switch. The existing enabled field remains the effective state. */
  groupEnabled?: boolean;
  runbookPath?: string; enabled: boolean; pollIntervalMs: number;
}
export interface ManagedPublisher { label: string; chatId: string; topicId?: string; routes: string[] }
export interface ManagedCalendar { Hour?: number; Minute?: number; Weekday?: number; Day?: number; Month?: number }
export interface ManagedLocalTask {
  id: string; name: string; source: string; label: string; command: string; calendar: ManagedCalendar[];
  interval: number | null; loaded: boolean; running: boolean; lastExitCode: number | null; revision: string;
}
export interface ManagementSnapshot {
  revision: string; backup?: string; channels: ManagedChannel[]; alerts: ManagedAlert[]; publishers: ManagedPublisher[];
  alertMonitorEnabled?: boolean;
  local: { tasks: ManagedLocalTask[]; issues: Array<{ id: string; name: string; message: string }>; supported: boolean };
}
export interface ManagedRule {
  readOnly?: boolean;
  root: string; entry: string; name: string; description: string; files: string[];
  relative: string; content: string; revision: string; issues?: string[];
}

/** Workbench-only organization. These labels never change the Runner's allowed roots. */
export interface WorkbenchSpace {
  id: string;
  name: string;
  trashed?: boolean;
}
export interface WorkbenchProject extends WorkbenchSpace {
  spaceId: string;
  cwd: string | null;
}
export interface WorkbenchLibrary {
  revision: number;
  spaces: WorkbenchSpace[];
  projects: WorkbenchProject[];
  assignment: Record<string, string>;
  favorites: string[];
}
export type WorkbenchEdit =
  | { action: "addSpace"; name: string }
  | { action: "addProject"; spaceId: string; name: string; cwd: string }
  | { action: "renameSpace" | "renameProject"; id: string; name: string }
  | { action: "trashSpace" | "restoreSpace" | "trashProject" | "restoreProject"; id: string }
  | { action: "moveProject"; id: string; spaceId: string }
  | { action: "moveSession"; id: string; projectId: string }
  | { action: "favorite"; id: string; value: boolean };

export interface WorkbenchSidebar {
  library?: WorkbenchLibrary;
  problem?: string;
  states: Record<string, "running" | "paused" | "queued">;
}
export interface BotSummary { total: number; enabled: number; ready: number; attention: number; }
/** Keep the historical shape for periods without Slack or named bot turns. */
export type WorkbenchActivity = Record<"web" | "feishu" | "telegram" | "other", number> & { slack?: number; bots?: number };
