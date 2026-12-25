import { canonicalSlashCommand, parseNativeSessionCommand } from "@codebridge/core/native-session-command";
import { TaskWorkspace } from "@/components/task-workspace";
import type { TaskAttentionItem } from "@codebridge/core";
import { TaskAttentionPage, type AttentionListPosition } from "@/components/task-attention-page";
import type { TaskLocation } from "@/components/agent-tasks-page";
import { CollaborationPage } from "./collaboration-page";
import { ManagementPage } from "@/components/management-page";
import { BrandAgentIcon } from "@/components/brand-agent-icon";
import { CommandPalette } from "@/components/command-palette";
import { Composer } from "@/components/composer";
import { LoadingConversation } from "@/components/conversation";
import { PixelMark } from "@/components/pixel-mark";
import {
  providerHistoryErrorPresentation,
  ProviderHistoryImportCard,
  type ProviderHistoryImportState,
} from "@/components/provider-history-import-card";
import type { RuntimeApprovalAction, RuntimeApprovalStatus } from "@/components/runtime-approval-card";
import { AgentRail, SessionHeader, SessionPanel } from "@/components/session-chrome";
import { SessionQueue } from "@/components/session-queue";
import { SessionTimeline } from "@/components/session-timeline";
import { SettingsPage } from "@/components/settings-page";
import { SkillControlPlanePage } from "@/components/skill-control-plane";
import {
  areaLabels,
  messageOf,
  statusLabel,
  type Density,
  type MenuView,
  type PanelArea,
  type WorkbenchTarget,
  type Theme,
} from "@/components/workbench-shared";
import { api } from "@/lib/api";
import { SessionConnection } from "@/lib/session-connection";
import { sessionViewStore, useSessionView } from "@/lib/session-store";
import { submitSessionMessage } from "@/lib/submit-session-message";
import type {
  AgentCommand,
  AgentProfile,
  AgentSession,
  ConfigOption,
  MessageAttachmentInput,
  ProviderHistoryPreview,
  WorkspaceListing,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import {
  applyComposerSuggestion,
  composerTrigger,
  isModelOption,
  isPermissionOption,
  isSpeedOption,
  isThoughtLevelOption,
  orderSessions,
  restoreSessionSelection,
  selectInitialAgent,
  serializeConfigOverride,
  workspacePaths,
} from "@/lib/workbench-logic";
import { useDecision } from "./decision-dialog";
import { Overview } from "./overview";
import { SystemConfig } from "./system-config";
import "./console.css";
import "./interactions.css";
import { ArrowLeft, ChevronDown, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

const WORKBENCH_READ_COMMANDS: AgentCommand[] = [
  { name: "context", description: "查看上下文占用" },
  { name: "usage", description: "查看会话累计用量" },
  { name: "goal", description: "查看当前会话目标" },
  { name: "review-result", description: "查看审查报告" },
];

export function Workbench() {
  const [theme, setTheme] = useState<Theme>(() => readTheme());
  const [area, setArea] = useState<PanelArea>(() => {
    const params = new URLSearchParams(window.location.search);
    const start = params.get("area");
    if (params.has("session")) return "agents";
    return start && Object.hasOwn(areaLabels, start) ? start as PanelArea : "overview";
  });
  const [destination, setDestination] = useState<WorkbenchTarget>({});
  const [ask, decision] = useDecision();
  const [dirty, setDirty] = useState(false);
  const [editorEpoch, setEditorEpoch] = useState(0);
  const [attentionItem, setAttentionItem] = useState<TaskAttentionItem>();
  const [listPosition, setListPosition] = useState<AttentionListPosition>();
  const navigation = useRef(0);
  const [inboxCount, setInboxCount] = useState<number | null>(null);
  const [taskLocation, setTaskLocation] = useState<TaskLocation | null>(null);
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [defaultAgentId, setDefaultAgentId] = useState<string | null>(null);
  const [effectiveDefaultAgentId, setEffectiveDefaultAgentId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [configOptions, setConfigOptions] = useState<ConfigOption[]>([]);
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [configOverrides, setConfigOverrides] = useState<Record<string, string | boolean>>({});
  const [permissionMode, setPermissionMode] = useState("");
  const [resolvingApprovalId, setResolvingApprovalId] = useState<string | null>(null);
  const [approvalStatusOverrides, setApprovalStatusOverrides] = useState<Record<string, RuntimeApprovalStatus>>({});
  const [panelOpen, setPanelOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState("");
  const [nativeComposerEpoch, setNativeComposerEpoch] = useState(0);
  const [attachments, setAttachments] = useState<MessageAttachmentInput[]>([]);
  const [sending, setSending] = useState(false);
  const pendingSubmissionKey = useRef<string | null>(null);
  const compactRequests = useRef(new Map<string, string>());
  const [providerHistory, setProviderHistory] = useState<ProviderHistoryImportState>({ kind: "idle" });
  const providerHistoryRequestVersion = useRef(0);
  const pendingHistoryImportKey = useRef<{ sessionId: string; key: string } | null>(null);
  const activeHistoryImportRequest = useRef<{ sessionId: string; requestVersion: number } | null>(null);
  const providerHistoryPreview = useRef<ProviderHistoryPreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [sessionRetry,retrySession]=useState(0);
  const [loadingSession, setLoadingSession] = useState(false);
  const [pickingDirectory, setPickingDirectory] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nativeReview, setNativeReview] = useState<{ sessionId: string; text: string } | null>(null);
  const [notice, setNotice] = useState<{ text: string; kind: "info" | "error" } | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [loadingBlockId, setLoadingBlockId] = useState<string | null>(null);
  const [loadingQueue, setLoadingQueue] = useState(false);
  const [cancellingTurnId, setCancellingTurnId] = useState<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuView, setMenuView] = useState<MenuView>("actions");
  const [renameDraft, setRenameDraft] = useState("");
  const [commandOpen, setCommandOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [workspaceListing, setWorkspaceListing] = useState<WorkspaceListing | null>(null);
  const [workspaceLoading, setWorkspaceLoading] = useState(false);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const deepLinkHandled = useRef(false);
  const conversationViewport = useRef<HTMLElement | null>(null);
  const selectedAgentRef = useRef<string | null>(null);
  const selectedSessionRef = useRef<string | null>(null);
  const sessionConnection = useMemo(() => new SessionConnection({
    store: sessionViewStore,
    openSession: api.openSession,
  }), []);
  const sessionView = useSessionView(selectedSessionId);
  const observedCommands = sessionView?.snapshot.commands;
  const [liveCommands, setLiveCommands] = useState<{ sessionId: string; observed?: AgentCommand[]; commands: AgentCommand[]; failed?: boolean } | null>(null);
  const activeCatalog = liveCommands?.sessionId === selectedSessionId && liveCommands.observed === observedCommands
    ? liveCommands : null;
  const agentCommands = activeCatalog?.commands ?? [];
  const commandCatalogState = !selectedSessionId ? undefined
    : !activeCatalog ? "loading" : activeCatalog.failed ? "unavailable" : undefined;
  const commands = selectedSessionId
    ? [...WORKBENCH_READ_COMMANDS.filter(({ name }) => !agentCommands.some((entry) => entry.name === name && entry.status === "available")), ...agentCommands]
    : agentCommands;
  useEffect(() => {
    if (!commandOpen || !selectedSessionId) return;
    const sessionId = selectedSessionId;
    let active = true;
    void api.commands(sessionId).then((list) => {
      if (active) setLiveCommands({ sessionId, observed: observedCommands, commands: list });
    }).catch(() => {
      if (active) setLiveCommands({ sessionId, observed: observedCommands, commands: [], failed: true });
    });
    return () => { active = false; };
  }, [commandOpen, selectedSessionId, observedCommands]);

  const selectedSession = sessions.find((session) => session.session_id === selectedSessionId) ?? null;
  const selectedAgent = agents.find((agent) => agent.agent_id === (selectedSession?.agent_id ?? selectedAgentId)) ?? null;
  const selectedAgentSetup = selectedAgent?.setup ?? null;
  const selectedAgentManifest = selectedAgent?.setup_manifest ?? null;
  const selectedAgentNeedsSetup = Boolean(selectedAgent && selectedAgent.status === "needs_setup" && !selectedSession);
  const selectedAgentUnavailable = Boolean(selectedAgent && selectedAgent.status === "unavailable" && !selectedSession);
  const [chatNames,saveNames]=useState<Record<string,string>>({});
  const showSource=panelOpen&&sessions.some(s=>s.channel_source?.channel==="feishu");
  useEffect(()=>{
    if(!showSource)return;
    let live=true;
    void api.managementChats().then(r=>{
      if(live)saveNames(Object.fromEntries(r.chats.map(chat=>[chat.id,chat.name])));
    }).catch(()=>{if(live)saveNames({})});
    return ()=>{live=false};
  },[showSource]);
  const agentSessions = useMemo(
    () => orderSessions(sessions.filter((session) => session.agent_id === selectedAgentId))
      .filter((session) => showArchived ? Boolean(session.archived_at) : !session.archived_at)
      .map(s=>({...s,source_label:s.related_task?"定时任务 · "+s.related_task.name:s.channel_source?.channel==="feishu"?
        "飞书"+(chatNames[s.channel_source.chat]?" · "+chatNames[s.channel_source.chat]:""):s.channel_source?.channel==="telegram"?"Telegram":"本地会话"}))
      .filter(s=>[s.title??"未命名会话",s.source_label,s.cwd].join(" ").toLowerCase().includes(query.trim().toLowerCase())),
    [query, selectedAgentId, sessions, showArchived,chatNames],
  );
  const activeSessionCount = sessions.filter((session) => session.agent_id === selectedAgentId && !session.archived_at).length;
  const archivedSessionCount = sessions.filter((session) => session.agent_id === selectedAgentId && session.archived_at && !session.trashed).length;
  const observedRunId = sessionView?.snapshot.runtime.active_run?.run_id;
  const observedAgent = selectedSession?.agent_id;
  const observedRun = useMemo(() => observedRunId && observedAgent
    ? {id:observedRunId, agent:observedAgent} : undefined, [observedAgent, observedRunId]);
  const sessionRunning = Boolean(sessionView?.snapshot.runtime.active_run);
  const runState = sessionRunning
    ? "running" as const
    : sessionView?.snapshot.runtime.queue_state === "paused"
      ? "paused" as const
      : "idle" as const;
  const modelOption = useMemo(() => configOptions.find(isModelOption), [configOptions]);
  const thoughtLevelOption = useMemo(() => configOptions.find(isThoughtLevelOption), [configOptions]);
  const speedOption = useMemo(() => configOptions.find(isSpeedOption), [configOptions]);
  const permissionOption = useMemo(() => configOptions.find(isPermissionOption), [configOptions]);
  const waitingRuntimeApprovals = useMemo(() =>
    sessionView?.snapshot.timeline.turns.flatMap((turn) =>
      turn.blocks.flatMap((block) => {
        const approvalId = typeof block.metadata.approval_id === "string"
          ? block.metadata.approval_id
          : null;
        return block.kind === "approval" && block.status === "waiting" && approvalId
          ? [{ runId: turn.run_id, approvalId }]
          : [];
      }),
    ) ?? [],
  [sessionView?.snapshot.timeline.turns]);
  const notify = useCallback((message: string, kind: "info" | "error" = "info") => {
    setNotice({ text: message, kind });
    window.setTimeout(() => setNotice((current) => current?.text === message ? null : current), 4000);
  }, []);

  const previewProviderHistory = useCallback(async (sessionId: string): Promise<void> => {
    const requestVersion = ++providerHistoryRequestVersion.current;
    setProviderHistory({ kind: "previewing", sessionId });
    try {
      const preview = await api.previewProviderHistory(sessionId);
      if (
        selectedSessionRef.current !== sessionId
        || providerHistoryRequestVersion.current !== requestVersion
      ) return;
      providerHistoryPreview.current = preview;
      if (preview.importableEvents > 0) {
        setProviderHistory({ kind: "available", sessionId, preview });
        return;
      }
      const timelineEmpty = (sessionViewStore.get(sessionId)?.snapshot.timeline.turns.length ?? 0) === 0;
      setProviderHistory(timelineEmpty ? { kind: "empty", sessionId } : { kind: "idle" });
    } catch (caught) {
      if (
        selectedSessionRef.current !== sessionId
        || providerHistoryRequestVersion.current !== requestVersion
      ) return;
      const presentation = providerHistoryErrorPresentation(caught, "preview");
      setProviderHistory({ kind: "error", sessionId, ...presentation });
    }
  }, []);

  const reload = useCallback(async (importProvider = false, silent = false) => {
    if (!silent) setLoading(true);
    if (!silent) setError(null);
    try {
      if (importProvider) await api.importSessions();
      const [agentList, nextSessions] = await Promise.all([
        api.agents(),
        api.sessions(false, true),
      ]);
      const nextAgents = agentList.agents;
      setAgents(nextAgents);
      setDefaultAgentId(agentList.default_agent_id);
      setEffectiveDefaultAgentId(agentList.effective_default_agent_id);
      setSessions(nextSessions);
      const nextAgentId = selectedAgentRef.current && nextAgents.some((agent) => agent.agent_id === selectedAgentRef.current)
        ? selectedAgentRef.current
        : selectInitialAgent(nextAgents, agentList.effective_default_agent_id);
      setSelectedAgentId(nextAgentId);
      setSelectedSessionId(nextAgentId
        ? restoreSessionSelection(
          nextSessions,
          selectedSessionRef.current,
          nextAgentId,
          window.localStorage.getItem(`codebridge:last-session:${nextAgentId}`),
        )
        : null);
    } catch (caught) {
      if (!silent) setError(messageOf(caught));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => { void reload(false).then(() => void reload(true, true)); }, [reload]);

  useEffect(() => { selectedAgentRef.current = selectedAgentId; }, [selectedAgentId]);
  useEffect(() => {
    selectedSessionRef.current = selectedSessionId;

    providerHistoryRequestVersion.current += 1;
    pendingHistoryImportKey.current = null;
    activeHistoryImportRequest.current = null;
    providerHistoryPreview.current = null;
    setProviderHistory({ kind: "idle" });
  }, [selectedSessionId]);

  useEffect(() => {
    if (loading || deepLinkHandled.current) return;
    const params = new URLSearchParams(window.location.search);
    const sessionId = params.get("session");
    if (!sessionId) return;
    deepLinkHandled.current = true;
    queueMicrotask(() => {
      if (sessionId) {
        const session = sessions.find((candidate) => candidate.session_id === sessionId);
        if (!session) {
          notify("深链中的 Session 不存在或不可访问", "error");
          return;
        }
        setSelectedAgentId(session.agent_id);
        setSelectedSessionId(session.session_id);
      }
    });
  }, [loading, notify, sessions]);

  useEffect(() => {
    let active = true;
    if (!selectedSessionId || !waitingRuntimeApprovals.length) {
      queueMicrotask(() => {
        if (active) setApprovalStatusOverrides({});
      });
      return () => { active = false; };
    }
    const byRun = new Map<string, string[]>();
    for (const approval of waitingRuntimeApprovals) {
      byRun.set(approval.runId, [...(byRun.get(approval.runId) ?? []), approval.approvalId]);
    }
    void Promise.all(Array.from(byRun, async ([runId, approvalIds]) => {
      const records = await api.approvals(runId).catch(() => []);
      return records.filter((record) =>
        approvalIds.includes(record.id) && record.status === "expired"
      );
    })).then((groups) => {
      if (!active) return;
      setApprovalStatusOverrides(Object.fromEntries(
        groups.flat().map((record) => [record.id, "expired" as const]),
      ));
    });
    return () => { active = false; };
  }, [selectedSessionId, waitingRuntimeApprovals]);

  useEffect(() => {
    window.localStorage.setItem("codebridge:web-theme", theme);
    // The boot script in index.html primes <html data-theme> before first paint;
    // it must follow runtime switches too or <body>/scrollbars keep the old theme.
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    if (!selectedSessionId) {
      sessionConnection.close();
      setConfigOptions([]);
      setModel("");
      setEffort("");
      setConfigOverrides({});
      setPermissionMode("");

      setLoadingSession(false);
      setWorkspaceListing(null);
      return;
    }

    const sessionId = selectedSessionId;
    let active = true;
    const deadline=window.setTimeout(()=>{
      if (!active) return;
      active=false;
      setLoadingSession(false);
      setError("会话加载超时，请重试或切换会话。");
    },20000);
    setLoadingSession(!sessionViewStore.get(sessionId));
    setError(null);
    setMenuOpen(false);
    setMenuView("actions");
    setCommandOpen(false);
    setContextOpen(false);
    setWorkspaceListing(null);

    void (async () => {
      try {
        const snapshot = await api.openSession(sessionId);
        if (!active) return;
        sessionViewStore.hydrate(snapshot);
        const { session } = snapshot;
        setSessions((current) => current.map((value) => value.session_id === session.session_id ? {...value,...session} : value));
        const options = await api.configOptions(sessionId);
        if (!active) return;
        window.clearTimeout(deadline);
        setConfigOptions(options);
        setModel(session.model ?? "");
        setEffort(session.effort ?? "");
        setConfigOverrides(session.config_overrides ?? {});
        setPermissionMode(session.permission_mode ?? "");

        setLoadingSession(false);
        if (session.provider_session_id) void previewProviderHistory(sessionId);
        await sessionConnection.open(sessionId);
      } catch (caught) {
        window.clearTimeout(deadline);
        if (active) setError(messageOf(caught));
        if (active) setLoadingSession(false);
      }
    })();

    return () => {
      window.clearTimeout(deadline);
      active = false;
      sessionConnection.close();
    };
  }, [previewProviderHistory, selectedSessionId, sessionConnection,sessionRetry]);

  const [stuckToBottom, setStuckToBottom] = useState(true);
  const sessionSwitch = useRef(true);
  const ignoreConversationScroll = useRef(false);
  const previousPosition = useRef<{id: string|null; top: number}|null>(null);
  useEffect(() => {
    const viewport = conversationViewport.current;
    const saved = previousPosition.current;
    if (area === "agents" && viewport && saved) {
      previousPosition.current = null;
      viewport.scrollTop = saved.id === selectedSessionId && !stuckToBottom ? saved.top : viewport.scrollHeight;
    }
  }, [area, selectedSessionId, stuckToBottom]);

  useEffect(() => {
    sessionSwitch.current = true;
    setStuckToBottom(true);
  }, [selectedSessionId]);

  useEffect(() => {
    if (loadingSession || !selectedSessionId || !conversationViewport.current) return;
    if (!sessionSwitch.current && !stuckToBottom) return;
    const viewport = conversationViewport.current;
    const snapToLatest = () => {
      ignoreConversationScroll.current = true;
      viewport.scrollTop = viewport.scrollHeight;
      window.requestAnimationFrame(() => {
        ignoreConversationScroll.current = false;
      });
    };
    snapToLatest();
    const frame = window.requestAnimationFrame(() => {
      snapToLatest();
      if (sessionSwitch.current) {
        sessionSwitch.current = false;
        setStuckToBottom(true);
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [sessionView, selectedSessionId, loadingSession, stuckToBottom]);

  // Look up an approval by its original binding, never by position or by label.
  const approvalTarget = area === "agents" && attentionItem?.kind === "runtime_approval" &&
    attentionItem.sessionId === selectedSessionId && attentionItem.runId && attentionItem.approvalId
    ? attentionItem : undefined;
  const approvalLoaded = approvalTarget && sessionView?.snapshot.timeline.turns.some(turn =>
    turn.run_id === approvalTarget.runId && turn.blocks.some(block =>
      block.kind === "approval" && block.metadata.approval_id === approvalTarget.approvalId));
  const previousCursor = sessionView?.snapshot.timeline.previous_cursor;
  const searchPages = useRef(new Set<number>());
  useEffect(() => { searchPages.current.clear(); }, [approvalTarget]);
  useEffect(() => {
    if (!approvalTarget || !selectedSessionId || approvalLoaded || loadingSession || loadingEarlier ||
        previousCursor == null) return;
    // Bound background reads. More history is still available with the explicit load-earlier action.
    const seen = searchPages.current;
    if (seen.size >= 4 || seen.has(previousCursor)) return;
    let alive = true;
    void api.timeline(selectedSessionId, previousCursor).then(page => {
      if (!alive || sessionViewStore.get(selectedSessionId)?.snapshot.timeline.previous_cursor !== previousCursor) return;
      seen.add(previousCursor);
      sessionViewStore.mergeTimelinePage(selectedSessionId, page);
    }).catch(cause => { if (alive) setError(messageOf(cause)); });
    return () => { alive = false; };
  }, [approvalTarget, selectedSessionId, approvalLoaded, previousCursor, loadingSession, loadingEarlier]);

  useEffect(() => {
    if (!approvalTarget || loadingSession || !approvalLoaded) return;
    const match = Array.from(conversationViewport.current?.querySelectorAll<HTMLElement>("[data-runtime-approval]") ?? [])
      .find(el => el.dataset.approval === approvalTarget.approvalId && el.dataset.run === approvalTarget.runId);
    if (!match) return;
    const frame = window.requestAnimationFrame(() => {
      if (!match.isConnected) return;
      sessionSwitch.current = false;
      ignoreConversationScroll.current = false;
      match.focus({preventScroll:true});
      match.scrollIntoView({block:"center"});
      match.classList.add("cb-focus-step");
      const viewport = conversationViewport.current;
      if (viewport) setStuckToBottom(viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 80);
    });
    return () => {
      window.cancelAnimationFrame(frame);
      match.classList.remove("cb-focus-step");
    };
  }, [approvalTarget, loadingSession, approvalLoaded]);

  function handleConversationScroll() {
    if (ignoreConversationScroll.current) return;
    const viewport = conversationViewport.current;
    if (!viewport) return;
    setStuckToBottom(viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 80);
  }

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [density, setDensity] = useState<Density>(() => window.localStorage.getItem("codebridge:web-density") === "comfortable" ? "comfortable" : "compact");
  const [reading, setReading] = useState(() => window.localStorage.getItem("codebridge:web-reading") === "serif");

  useEffect(() => { window.localStorage.setItem("codebridge:web-density", density); }, [density]);
  useEffect(() => { window.localStorage.setItem("codebridge:web-reading", reading ? "serif" : "sans"); }, [reading]);

  function toggleTheme() {
    const next = theme === "paper" ? "carbon" : "paper";
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    // View Transitions crossfade a captured frame, so the theme flip never
    // reads as a full re-render; fall back to an instant switch.
    const startViewTransition = (document as Document & { startViewTransition?: (update: () => void) => void }).startViewTransition;
    if (reduced || !startViewTransition) { setTheme(next); return; }
    startViewTransition.call(document, () => setTheme(next));
  }

  useEffect(() => {
    function onGlobalKey(event: globalThis.KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.isComposing) return;
      if (document.querySelector("dialog[open]:not(.cb-find)")) return;
      if (event.key === "k" || event.key === "K") {
        event.preventDefault();
        setPaletteOpen((current) => !current);
      }
      if (!paletteOpen && (event.key === "n" || event.key === "N")) {
        event.preventDefault();
        const agentId = selectedAgentRef.current;
        if (agentId) void createSession(agentId);
      }
    }
    window.addEventListener("keydown", onGlobalKey);
    return () => window.removeEventListener("keydown", onGlobalKey);
  });

  // Only store non-sensitive navigation state. Deep links are consumed on initial load.
  function rememberArea(next: PanelArea) {
    if (!["http:", "https:"].includes(window.location.protocol)) return;
    const url = new URL(window.location.href);
    url.searchParams.delete("session");
    if (next === "overview") url.searchParams.delete("area");
    else url.searchParams.set("area", next);
    window.history.replaceState(window.history.state, "", url);
    deepLinkHandled.current = true;
  }

  async function enterArea(
    nextArea: PanelArea, target?: WorkbenchTarget,
    context?: { item?: TaskAttentionItem; position?: AttentionListPosition; task?: TaskLocation },
  ): Promise<boolean> {
    if (area === nextArea && !target && !(area === "tasks" && taskLocation)) return true;
    if (dirty) {
      const result = await ask({
        title: "放弃未保存的更改？",
        detail: "离开后将清除当前页面的修改。已保存的设置不受影响。",
        confirmLabel: "放弃修改", cancelLabel: "继续编辑", danger: true,
      });
      if (result === null) return false;
      setDirty(false);
    }
    // A shortcut can target the same initial group after an internal tab change.
    if (target || dirty) setEditorEpoch(value => value + 1);
    if (area === "agents" && nextArea !== area && conversationViewport.current) {
      previousPosition.current = {id: selectedSessionId, top: conversationViewport.current.scrollTop};
    }
    navigation.current++;
    if (nextArea !== "agents") setPanelOpen(false);
    if (nextArea === "agents" && target?.archived) {
      setShowArchived(true);
      setPanelOpen(true);
      setQuery("");
    }
    // Set the initial focus and pagination in the same render that mounts the destination.
    setAttentionItem(context?.item);
    if (area !== "inbox") setListPosition(context?.position);
    setTaskLocation(context?.task ?? null);
    rememberArea(nextArea);
    setDestination(target ?? {});
    setArea(nextArea);
    return true;
  }

  async function selectAgent(agentId: string) {
    if (!await enterArea("agents")) return;
    setAttentionItem(undefined);
    if (area !== "agents") setPanelOpen(true);
    selectedAgentRef.current = agentId;
    setSelectedAgentId(agentId);
    setQuery("");
    setShowArchived(false);
    const remembered = window.localStorage.getItem(`codebridge:last-session:${agentId}`);
    const nextSessionId = restoreSessionSelection(sessions, selectedSessionRef.current, agentId, remembered);
    selectedSessionRef.current = nextSessionId;
    // Composer config (model/effort/options) is per-Agent: if the session id
    // doesn't change (both null), the load effect won't rerun and the previous
    // Agent's options would leak into this one's selector.
    if (nextSessionId === selectedSessionId && agentId !== selectedAgentId) {
      setConfigOptions([]);
      setModel("");
      setEffort("");
      setConfigOverrides({});
      setPermissionMode("");
    }
    setSelectedSessionId(nextSessionId);
  }

  async function openTaskSession(id: string, item?: TaskAttentionItem): Promise<void> {
    const current = ++navigation.current;
    try {
      const {session} = await api.openSession(id);
      if (current !== navigation.current) return;
      if (session.session_id !== id) throw new Error("关联会话已变化，请返回待处理刷新。");
      setSessions((all) => [...all.filter(s => s.session_id !== id), {...all.find(s=>s.session_id===id),...session}]);
      await selectSession(session);
      if (item && item.sessionId === id) setAttentionItem(item);
      else if (area === "tasks" && taskLocation && attentionItem?.sessionId === id &&
          attentionItem.taskId === taskLocation.taskId && attentionItem.attemptId === taskLocation.attemptId) {
        setListPosition(listPosition);
        setAttentionItem(attentionItem);
      }
    } catch (caught) {
      if (current !== navigation.current) return;
      if (item) throw caught;
      setError(messageOf(caught));
    }
  }

  function returnToInbox() {
    void enterArea("inbox", undefined, {item: attentionItem, position: listPosition});
  }

  async function selectSession(session: AgentSession) {
    if (!await enterArea("agents")) return;
    setAttentionItem(undefined);
    setShowArchived(Boolean(session.archived_at));
    if (area !== "agents") setQuery("");
    setPanelOpen(false);
    selectedAgentRef.current = session.agent_id;
    selectedSessionRef.current = session.session_id;
    setSelectedAgentId(session.agent_id);
    setSelectedSessionId(session.session_id);
    window.localStorage.setItem(`codebridge:last-session:${session.agent_id}`, session.session_id);
  }

  async function createSession(agentId: string): Promise<AgentSession | undefined> {
    if (!await enterArea("agents")) return undefined;
    const creating = ++navigation.current;
    setError(null);
    try {
      const session = await api.createSession(agentId);
      setSessions((current) => [session, ...current]);
      if (creating === navigation.current) await selectSession(session);
      return session;
    } catch (caught) {
      setError(messageOf(caught));
      return undefined;
    }
  }

  async function importSelectedProviderHistory(): Promise<void> {
    const sessionId = selectedSessionRef.current;
    const preview = providerHistoryPreview.current;
    if (!sessionId || !preview || activeHistoryImportRequest.current) return;

    const requestVersion = ++providerHistoryRequestVersion.current;
    activeHistoryImportRequest.current = { sessionId, requestVersion };
    const releaseRequest = () => {
      const active = activeHistoryImportRequest.current;
      if (active?.sessionId === sessionId && active.requestVersion === requestVersion) {
        activeHistoryImportRequest.current = null;
      }
    };
    const pending = pendingHistoryImportKey.current;
    const key = pending?.sessionId === sessionId ? pending.key : crypto.randomUUID();
    pendingHistoryImportKey.current = { sessionId, key };
    setProviderHistory({ kind: "importing", sessionId, preview });

    let result;
    try {
      result = await api.importProviderHistory(sessionId, key);
    } catch (caught) {
      releaseRequest();
      if (
        selectedSessionRef.current !== sessionId
        || providerHistoryRequestVersion.current !== requestVersion
      ) return;
      const presentation = providerHistoryErrorPresentation(caught, "import");
      if (presentation.code === "provider_history_cursor_conflict") {
        pendingHistoryImportKey.current = null;
        await previewProviderHistory(sessionId);
        return;
      }
      if (presentation.retry === null) pendingHistoryImportKey.current = null;
      setProviderHistory({ kind: "error", sessionId, ...presentation });
      if (presentation.code === "session_not_found") void reload(false, true);
      return;
    }

    if (
      selectedSessionRef.current !== sessionId
      || providerHistoryRequestVersion.current !== requestVersion
    ) {
      releaseRequest();
      return;
    }
    pendingHistoryImportKey.current = null;

    try {
      const snapshot = await api.openSession(sessionId);
      if (
        selectedSessionRef.current !== sessionId
        || providerHistoryRequestVersion.current !== requestVersion
      ) {
        releaseRequest();
        return;
      }
      sessionViewStore.hydrate(snapshot);
      setSessions((current) => current.map((item) =>
        item.session_id === snapshot.session.session_id ? snapshot.session : item
      ));
      releaseRequest();
      setProviderHistory({ kind: "imported", sessionId, result });
    } catch {
      releaseRequest();
      if (
        selectedSessionRef.current !== sessionId
        || providerHistoryRequestVersion.current !== requestVersion
      ) return;
      setProviderHistory({
        kind: "error",
        sessionId,
        code: "session_refresh_failed",
        message: "历史已导入，但刷新 Session 失败，请重新检查。",
        retry: "preview",
      });
    }
  }

  async function stopRun() {
    const runtime = sessionView?.snapshot.runtime;
    const activeRun = runtime?.active_run;
    if (!activeRun) return;
    try {
      const result = await api.cancelRun(activeRun.run_id, runtime.version, crypto.randomUUID());
      notify(result.disposition === "already_terminal" ? "当前 Run 已结束" : "已请求停止当前 Run");
      if (selectedSessionId) await sessionConnection.refresh(selectedSessionId);
    } catch (caught) {
      notify(messageOf(caught), "error");
    }
  }

  async function resolveRuntimeApproval(
    action: RuntimeApprovalAction,
    approve: boolean,
  ): Promise<void> {
    if (!selectedSessionId || resolvingApprovalId) return;
    setResolvingApprovalId(action.approvalId);
    try {
      if (approve) await api.approve(action.runId, action.approvalId);
      else await api.reject(action.runId, action.approvalId);
      setApprovalStatusOverrides((current) => {
        const next = { ...current };
        delete next[action.approvalId];
        return next;
      });
      await sessionConnection.refresh(selectedSessionId);
    } catch (caught) {
      await sessionConnection.refresh(selectedSessionId).catch(() => {});
      const records = await api.approvals(action.runId).catch(() => []);
      const current = records.find((record) => record.id === action.approvalId);
      if (current?.status === "expired") {
        setApprovalStatusOverrides((value) => ({
          ...value,
          [action.approvalId]: "expired",
        }));
      }
      notify(messageOf(caught), "error");
    } finally {
      setResolvingApprovalId(null);
    }
  }

  async function submit() {
    const message = draft.trim();
    if (!message || sending) return;
    const [name] = message.split(/\s/, 1);
    const commandName = canonicalSlashCommand(name!.toLowerCase());
    const args = message.slice(name!.length).trim();
    const query = commandName.startsWith("/") ? commandName.slice(1) : "";
    if (!args && (query === "context" || query === "usage" || query === "goal")) {
      if (!selectedSessionId || attachments.length) {
        setError(attachments.length ? "会话状态命令不能携带附件。" : "请先选择要查询的会话。");
        return;
      }
      setSending(true);
      setError(null);
      try {
        const result = await api.sessionObservation(selectedSessionId, query);
        notify(result.text);
      } catch (error) {
        setError(messageOf(error));
      } finally {
        setSending(false);
      }
      return;
    }
    if (commandName === "/review-result") {
      if (args && !/^[0-9a-f]{64}$/i.test(args)) {
        setError("请使用 /review-result，或附加原话题给出的报告编号。");
        return;
      }
      if (!selectedSessionId || attachments.length) {
        setError("请选择要查看的会话。查看审查报告时请勿附带文件。");
        return;
      }
      setSending(true);
      setError(null);
      try {
        const result = await api.latestNativeReview(selectedSessionId, args ? args.toLowerCase() : undefined);
        if (result.text) setNativeReview({ sessionId: selectedSessionId, text: result.text });
        else notify("当前会话暂无原生审查报告。");
      } catch (error) {
        setError(messageOf(error));
      } finally {
        setSending(false);
      }
      return;
    }
    const nativeCommand = parseNativeSessionCommand(draft);
    if (nativeCommand) {
      const { command, instructions } = nativeCommand;
      if (!selectedSession?.provider_session_id || attachments.length) {
        setError(attachments.length ? "原生命令不能携带附件。" : "请先在当前会话中开始对话，再执行原生命令。");
        return;
      }
      const sessionId = selectedSession.session_id;
      const providerId = selectedSession.provider_session_id;
      const scope = JSON.stringify([sessionId, providerId, command, instructions]);
      const key = compactRequests.current.get(scope) ?? crypto.randomUUID();
      compactRequests.current.set(scope, key);
      setSending(true);
      setError(null);
      try {
        const result = await api.compactSession(sessionId, providerId, instructions, key, command);
        if (result.status === "unknown") {
          setError("命令结果未知。再次发送同一命令只会查询原请求。");
          return;
        }
        compactRequests.current.delete(scope);
        if (result.status === "completed") {
          if (selectedSessionRef.current === sessionId) {
            setDraft((current) => {
              const parsed = parseNativeSessionCommand(current);
              return parsed?.command === command && parsed.instructions.trimEnd() === instructions.trimEnd() ? "" : current;
            });
            setNativeComposerEpoch((epoch) => epoch + 1);
          }
          if (result.output) setNativeReview({ sessionId, text: result.output });
          else notify(command === "compact" ? "当前会话上下文已压缩。" : "当前会话目标已更新。");
        } else {
          const reasons = {
            busy: "当前会话有进行中或排队的任务，请结束后重试。", session_missing: "原会话已不可用，请重新选择会话。",
            unsupported: "当前 Agent 暂未开放此原生命令。", invalid_arguments: "命令参数无效或当前 Agent 不支持这些参数。",
            forbidden: "当前入口没有执行权限。", failed: "原生命令失败。", cancelled: "原生命令已取消。",
          };
          setError(reasons[result.reason]);
        }
      } catch {
        setError("命令回执未收到。再次提交同一命令将沿用原请求编号，避免重复执行。");
      } finally {
        setSending(false);
      }
      return;
    }
    setSending(true);
    setError(null);
    const pendingAttachments = attachments;
    setDraft("");
    setAttachments([]);
    let sessionId = selectedSessionId;
    if (!sessionId) {
      if (!selectedAgent || selectedAgent.status !== "healthy") {
        setDraft(message);
        setAttachments(pendingAttachments);
        setError(selectedAgent
          ? `${selectedAgent.display_name} 当前不可用（${statusLabel[selectedAgent.status] ?? selectedAgent.status}），请先在设置中完成安装/配置`
          : "请选择一个可用的 Agent");
        setSending(false);
        return;
      }
      sessionId = (await createSession(selectedAgent.agent_id))?.session_id ?? null;
    }
    if (!sessionId) {
      setDraft(message);
      setAttachments(pendingAttachments);
      setSending(false);
      return;
    }
    const idempotencyKey = pendingSubmissionKey.current ?? crypto.randomUUID();
    pendingSubmissionKey.current = idempotencyKey;
    const result = await submitSessionMessage({
      send: api.sendMessage,
      lookup: api.submission,
      sessionId,
      idempotencyKey,
      input: {
        message,
        model: model || null,
        attachments: pendingAttachments,
        permissionMode: permissionMode || null,
        effort: effort || null,
      },
    });
    if (result.kind === "unknown") {
      setDraft(message);
      setAttachments(pendingAttachments);
      setError(`发送结果未知。重试时将使用请求 ${result.idempotencyKey}`);
      setSending(false);
      return;
    }
    if (result.kind === "rejected") {
      pendingSubmissionKey.current = null;
      setDraft(message);
      setAttachments(pendingAttachments);
      setError(messageOf(result.error));
      setSending(false);
      return;
    }
    pendingSubmissionKey.current = null;

    try {
      if (
        result.receipt.acceptance === "queued"
        && result.receipt.runtime.queue_state === "paused"
        && !result.receipt.runtime.active_run
      ) {
        await api.resumeQueue(sessionId, result.receipt.runtime.version, crypto.randomUUID());
      }
      await sessionConnection.refresh(sessionId);
      setSessions((current) => current.map((session) => session.session_id === sessionId
        ? { ...session, status: "active", title: session.title ?? message.slice(0, 60), updated_at: new Date().toISOString() }
        : session));
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setSending(false);
    }
  }

  async function applySessionUpdate(sessionId: string, update: Record<string, unknown>) {
    setError(null);
    try {
      const updated = await api.updateSession(sessionId, update);
      setSessions((current) => current.map((session) => session.session_id === updated.session_id ? {...session,...updated} : session));
      if (selectedSessionId === sessionId) {
        setModel(updated.model ?? "");
        setEffort(updated.effort ?? "");
        setConfigOverrides(updated.config_overrides ?? {});
        setPermissionMode(updated.permission_mode ?? "");
        // Model capabilities differ per model — refetch options so the
        // reasoning/speed controls follow the new model (agent-providers §2.6).
        if (Object.hasOwn(update, "model")) {
          const nextOptions = await api.configOptions(sessionId).catch(() => null);
          if (nextOptions) setConfigOptions(nextOptions);
        }
      }
      if (updated.archived_at && selectedSessionId === sessionId) {
        window.localStorage.removeItem(`codebridge:last-session:${updated.agent_id}`);
        selectedSessionRef.current = null;
        setSelectedSessionId(null);
        setShowArchived(false);
      }
      if(update.trashed) notify("已移入回收站");
      setMenuOpen(false);
    } catch (caught) {
      setError(messageOf(caught));
      notify(messageOf(caught),"error");
    }
  }

  async function updateSession(update: Record<string, unknown>) {
    if (selectedSessionId) await applySessionUpdate(selectedSessionId, update);
  }

  function setSessionPermissionMode(value: string) {
    setPermissionMode(value);
    void updateSession({ permission_mode: value || null });
  }

  function setSessionEffort(value: string) {
    setEffort(value);
    void updateSession({ effort: value || null });
  }

  function setSessionConfigOverride(option: ConfigOption, value: string) {
    const next = { ...configOverrides };
    if (value) next[option.id] = serializeConfigOverride(option, value);
    else delete next[option.id];
    setConfigOverrides(next);
    void updateSession({ config_overrides: next });
  }

  async function deleteSessionById(sessionId: string) {
    try {
      const row=sessions.find(s=>s.session_id===sessionId);
      if(!row?.trashed){await applySessionUpdate(sessionId,{archived:true,trashed:true});return;}
      if(await ask({title:"永久删除会话？",detail:(row.title||"未命名会话")+" 将无法恢复，可能同时删除本机 Agent 的原始历史。",danger:true,confirmLabel:"永久删除",inputLabel:"输入 删除 确认"})!=="删除")return;
      await api.deleteSession(sessionId,row.updated_at);
      setSessions((current) => current.filter((session) => session.session_id !== sessionId));
      if (selectedSessionId === sessionId) {
        if (selectedSession) window.localStorage.removeItem(`codebridge:last-session:${selectedSession.agent_id}`);
        selectedSessionRef.current = null;
        setSelectedSessionId(null);
        setMenuOpen(false);
      }
      notify("Session 已删除");
    } catch (caught) {
      setError(messageOf(caught));
    }
  }

  async function deleteSelected() {
    if (selectedSessionId) await deleteSessionById(selectedSessionId);
  }

  async function detectSelectedAgent() {
    if (!selectedAgent) return;
    try {
      await api.detectAgent(selectedAgent.agent_id);
      await reload(false, true);
      notify(`${selectedAgent.display_name} 已重新检测`);
    } catch (caught) {
      notify(messageOf(caught), "error");
    }
  }

  async function setSelectedAgentDefault() {
    if (!selectedAgent || !selectedAgentSetup?.can_select_default) return;
    try {
      await api.setDefaultAgent(selectedAgent.agent_id);
      await reload(false, true);
      notify(`${selectedAgent.display_name} 已设为默认`);
    } catch (caught) {
      notify(messageOf(caught), "error");
    }
  }

  async function pickDirectory() {
    if (!selectedSessionId || pickingDirectory) return;
    setPickingDirectory(true);
    setError(null);
    try {
      const result = await api.pickDirectory(selectedSessionId);
      if (!("cancelled" in result)) {
        setSessions((current) => current.map((session) => session.session_id === result.session_id ? result : session));
        notify("Workspace 已添加");
      }
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setPickingDirectory(false);
    }
  }

  async function addFiles(files: FileList | File[]) {
    const results = await Promise.allSettled(Array.from(files).map(readAttachment));
    const successful = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
    if (successful.length) setAttachments((current) => [...current, ...successful]);
    const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failed) setError(messageOf(failed.reason));
  }

  async function browseWorkspace(relativePath = "", root?: string) {
    if (!selectedSessionId) return;
    setContextOpen(true);
    setWorkspaceLoading(true);
    try {
      setWorkspaceListing(await api.workspaceEntries(selectedSessionId, root, relativePath));
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setWorkspaceLoading(false);
    }
  }

  function toggleContext(open: boolean) {
    setContextOpen(open);
    if (open && !workspaceListing && selectedSessionId) void browseWorkspace();
  }

  function handleDraftChange(value: string) {
    const nextTrigger = composerTrigger(value);
    setCommandOpen(nextTrigger?.kind === "command");
    // Opening the context popup via typing "@" must also load the listing;
    // previously only the toolbar "@" button fetched it, leaving an empty panel.
    const openContext = nextTrigger?.kind === "context" && workspacePaths(selectedSession).length > 0;
    setContextOpen(openContext);
    if (openContext && !workspaceListing && selectedSessionId) void browseWorkspace();
    setDraft(value);
  }

  async function loadEarlierTimeline() {
    if (!selectedSessionId || loadingEarlier) return;
    const before = sessionView?.snapshot.timeline.previous_cursor;
    if (before === null || before === undefined) return;
    setLoadingEarlier(true);
    try {
      sessionViewStore.mergeTimelinePage(selectedSessionId, await api.timeline(selectedSessionId, before));
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setLoadingEarlier(false);
    }
  }

  async function loadBlockSegments(blockId: string, after: number) {
    if (!selectedSessionId || loadingBlockId) return;
    setLoadingBlockId(blockId);
    try {
      sessionViewStore.mergeSegmentPage(selectedSessionId, blockId, await api.segments(selectedSessionId, blockId, after));
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setLoadingBlockId(null);
    }
  }

  async function cancelQueuedTurn(turnId: string, version: number) {
    if (!selectedSessionId || cancellingTurnId) return;
    setCancellingTurnId(turnId);
    try {
      await api.cancelQueuedTurn(selectedSessionId, turnId, version, crypto.randomUUID());
      await sessionConnection.refresh(selectedSessionId);
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setCancellingTurnId(null);
    }
  }

  async function resumeQueue(version: number) {
    if (!selectedSessionId) return;
    try {
      await api.resumeQueue(selectedSessionId, version, crypto.randomUUID());
      await sessionConnection.refresh(selectedSessionId);
    } catch (caught) {
      setError(messageOf(caught));
    }
  }

  async function loadMoreQueue() {
    if (!selectedSessionId || loadingQueue) return;
    const cursor = sessionView?.snapshot.runtime.queue.next_cursor;
    if (cursor === null || cursor === undefined) return;
    setLoadingQueue(true);
    try {
      sessionViewStore.mergeQueuePage(selectedSessionId, await api.queue(selectedSessionId, cursor));
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setLoadingQueue(false);
    }
  }

  const selectedProviderHistory = providerHistory.kind !== "idle"
    && providerHistory.sessionId === selectedSessionId
    ? providerHistory
    : null;
  const providerHistorySurface = selectedProviderHistory ? <ProviderHistoryImportCard
    onImport={() => { void importSelectedProviderHistory(); }}
    onRetryImport={() => { void importSelectedProviderHistory(); }}
    onRetryPreview={() => {
      const sessionId = selectedSessionRef.current;
      if (sessionId) void previewProviderHistory(sessionId);
    }}
    state={selectedProviderHistory}
  /> : null;
  const hasTimeline = Boolean(sessionView?.snapshot.timeline.turns.length);
  const showProviderHistoryAboveTimeline = hasTimeline && selectedProviderHistory != null
    && ["available", "importing", "error", "imported"].includes(selectedProviderHistory.kind);

  return (
    <div data-area={area}
      className="cb-shell flex flex-col h-[100dvh] min-h-[100dvh] overflow-hidden bg-canvas font-sans text-sm tracking-[-0.01em] text-ink"
      data-density={density} data-reading={reading ? "serif" : "sans"} data-theme={theme}>
      <AgentRail
        area={area}
        theme={theme}
        onArea={enterArea}
        pending={area === "overview" ? inboxCount : undefined}
        onSearch={()=>setPaletteOpen(true)}
        onTheme={toggleTheme}
      />

      {panelOpen && area === "agents" && <div className="contents"><SessionPanel
        trashCount={sessions.filter(s=>s.agent_id===selectedAgentId&&s.trashed).length}
        agent={selectedAgent}
        agents={agents}
        onAgent={selectAgent}
        activeSessionCount={activeSessionCount}
        area={area}
        archivedSessionCount={archivedSessionCount}
        loading={loading}
        query={query}
        sessions={agentSessions}
        selectedSessionId={selectedSessionId}
        onClose={() => setPanelOpen(false)}
        onCreate={() => { if (selectedAgent) { setPanelOpen(false); void createSession(selectedAgent.agent_id); } }}
        onQuery={setQuery}
        onRefresh={() => {
          void reload(true);
        }}
        onSession={selectSession}
        onUpdateSession={(session, update) => applySessionUpdate(session.session_id, update)}
        onDeleteSession={(session) => deleteSessionById(session.session_id)}
        onToggleArchived={() => setShowArchived((current) => !current)}
        showArchived={showArchived}
      /></div>}

      <main className={cn("relative flex min-h-0 min-w-0 flex-col overflow-hidden", "bg-canvas text-ink")}>
        {attentionItem && (area === "agents" || area === "tasks") && <div className="cb-return">
          <button type="button" onClick={returnToInbox}><ArrowLeft size={15}/>返回待处理</button>
          <span>{attentionItem.title}</span>
          {approvalTarget && !approvalLoaded && !loadingSession && sessionView &&
            <small role="status">{previousCursor == null ? "未找到原审批，请返回核对" : "审批不在当前记录中，可加载更早对话"}</small>}
        </div>}
        {area==="agents"&&selectedSession?.related_task&&<button className="px-5 py-2 text-left text-xs text-muted" onClick={()=>void enterArea("tasks",undefined,{task:{taskId:selectedSession.related_task!.id,attemptId:selectedSession.related_task!.attempt}})}>查看关联任务 · {selectedSession.related_task.name} →</button>}
        {area === "agents" && <SessionHeader
          onNew={()=>{ if(selectedAgent) void createSession(selectedAgent.agent_id); }}
          agent={selectedAgent}
          session={selectedSession}
          runState={runState}
          menuOpen={menuOpen}
          menuView={menuView}
          panelOpen={panelOpen}
          renameDraft={renameDraft}
          onDelete={() => void deleteSelected()}
          onTogglePanel={() => setPanelOpen((current) => !current)}
          onMenu={() => { setMenuOpen((current) => !current); setMenuView("actions"); }}
          onMenuView={setMenuView}
          onRenameDraft={setRenameDraft}
          onUpdate={(update) => void updateSession(update)}
        />}

        {error && <div className={cn("mx-8 mt-4 flex items-start gap-2 rounded-md border px-3 py-2.5 text-xs", "bg-danger-soft", "text-danger", "border-line-strong")} role="alert"><X className="mt-0.5 size-3.5 shrink-0" /><span className="min-w-0 flex-1">{error}</span>{area==="agents"&&selectedSessionId&&<button onClick={()=>retrySession(x=>x+1)}>重新加载会话</button>}<button aria-label="关闭错误" onClick={() => setError(null)} type="button"><X className="size-3.5" /></button></div>}

        {area === "overview" ? (
          <Overview activeRun={observedRun} agents={agents} sessions={sessions} theme={theme} loading={loading} onReload={reload}
            onAgent={selectAgent} onSession={selectSession} onArea={enterArea} onPending={setInboxCount}
            onItem={item=>void enterArea("inbox",undefined,{item})}
            onNew={() => {
              const agent = selectedAgent?.status === "healthy" ? selectedAgent : agents.find(a => a.status === "healthy");
              if (agent) void createSession(agent.agent_id);
            }} />
        ) : area === "system" ? (
          <SystemConfig key={[editorEpoch, destination.config].join("/")} initialGroup={destination.config} onDirtyChange={setDirty} onSaved={() => void reload(false, true)} />
        ) : area === "tasks" ? (
          <TaskWorkspace initialTab={destination.taskTab} initial={taskLocation} key={[editorEpoch,taskLocation?.attemptId ?? taskLocation?.taskId ?? destination.taskTab ?? "tasks"].join("/")} onNotify={notify} onOpenSession={openTaskSession} />
        ) : area === "inbox" ? (
          <TaskAttentionPage initialItem={attentionItem} initialPosition={listPosition}
            onLeave={setListPosition} onOpenSession={openTaskSession}
            onOpenTask={(taskId,attemptId,item) => void enterArea("tasks",undefined,{item,task:{taskId,attemptId}})} />
        ) : area === "collaboration" ? (
          <CollaborationPage key={editorEpoch} initial={destination.collaboration} navigate={(area,target)=>void enterArea(area,target)} />
        ) : area === "channels" ? (
          <ManagementPage area="channels" onCollaboration={() => void enterArea("collaboration")} key={[editorEpoch, destination.channel, destination.section].join("/")}
            initialChannel={destination.channel} initialSection={destination.section} onDirtyChange={setDirty} onNotify={notify} />
        ) : area === "skills" ? (
          <SkillControlPlanePage onNotify={notify} />
        ) : area === "settings" ? (
          <section aria-label="设置" className="min-h-0 flex-1 overflow-y-auto">
            <SettingsPage
              density={density}
              agents={agents}
              defaultAgentId={defaultAgentId}
              effectiveDefaultAgentId={effectiveDefaultAgentId}
              onAgentsChanged={() => reload(false, true)}
              reading={reading}
              onDensity={setDensity}
              onNotify={notify}
              onProvidersChanged={() => {
                if (selectedSession?.agent_id !== "pi") return;
                void api.configOptions(selectedSession.session_id)
                  .then(setConfigOptions)
                  .catch((caught) => setError(messageOf(caught)));
              }}
              onReading={setReading}
            />
          </section>
        ) : !selectedSession ? selectedAgentNeedsSetup || selectedAgentUnavailable ? (
          <div className="flex min-h-0 flex-1 items-center justify-center px-8 pb-20">
            <div className="w-full max-w-[760px]">
              <div className="mb-7 text-center">
                <div className={cn("mx-auto mb-4 grid size-10 place-items-center rounded-md border", "bg-accent", "text-accent-ink", "border-line-strong")}>{selectedAgent ? <BrandAgentIcon agentId={selectedAgent.agent_id} className="size-[18px]" /> : <PixelMark className="size-5" />}</div>
                <h1 className={cn("font-brand text-2xl font-normal leading-none tracking-normal", "text-ink")}>{selectedAgent ? selectedAgent.display_name : "CodeBridge"}</h1>
                <p className={cn("mt-2 text-xs", "text-muted")}>
                  {selectedAgentNeedsSetup
                    ? "先完成安装或配置后再创建 Session"
                    : "Agent 当前运行不可用，先排查诊断"}
                </p>
              </div>
              <div className={cn("grid gap-3 rounded-xl border px-5 py-5", "bg-surface", "border-line-strong")}>
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className={cn("rounded-full border px-2 py-0.5", "bg-surface-soft", "text-ink-soft", "border-line")}>{statusLabel[selectedAgent?.status ?? "needs_setup"] ?? selectedAgent?.status ?? "未知"}</span>
                  {selectedAgentSetup?.version && <span className="text-muted">版本 {selectedAgentSetup.version}</span>}
                </div>
                <div className="grid gap-1 text-xs leading-5 text-muted">
                  <div>安装：{selectedAgentSetup ? (selectedAgentSetup.installation === "installed" ? "已安装" : selectedAgentSetup.installation === "missing" ? "未安装" : "状态未知") : "未知"}</div>
                  <div>配置：{selectedAgentSetup ? (selectedAgentSetup.configuration === "configured" ? "已配置" : selectedAgentSetup.configuration === "needs_configuration" ? "待配置" : "状态未知") : "未知"}</div>
                  <div>运行：{selectedAgentSetup ? (selectedAgentSetup.runtime === "healthy" ? "健康" : selectedAgentSetup.runtime === "unavailable" ? "不可用" : "未启动") : "未知"}</div>
                  {selectedAgentSetup?.diagnostic && <div className="rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-danger">
                    <div>{selectedAgentSetup.diagnostic.stage} · {selectedAgentSetup.diagnostic.code}</div>
                    <div>{selectedAgentSetup.diagnostic.message}</div>
                    {selectedAgentSetup.diagnostic.details && <div className="mt-1 font-mono text-[11px]">{selectedAgentSetup.diagnostic.details}</div>}
                    {selectedAgentSetup.diagnostic.exit_code !== undefined && <div className="mt-1 font-mono text-[11px]">exit code: {selectedAgentSetup.diagnostic.exit_code}</div>}
                  </div>}
                  {selectedAgentManifest?.install_strategies[0] && selectedAgentNeedsSetup && (
                    <div className="rounded-lg border border-line px-3 py-2 font-mono text-xs text-ink-soft">
                      {selectedAgentManifest.install_strategies[0].command} {selectedAgentManifest.install_strategies[0].args.join(" ")}
                    </div>
                  )}
                  {selectedAgentManifest?.configuration_path && <div className="font-mono">{selectedAgentManifest.configuration_path}</div>}
                  {selectedAgentManifest?.documentation_url && <a className="text-accent hover:underline" href={selectedAgentManifest.documentation_url} rel="noreferrer" target="_blank">打开文档</a>}
                </div>
                <div className="flex flex-wrap gap-2">
                  <button className={cn("rounded-md border px-3 py-1.5 text-xs", "bg-surface", "text-ink", "border-line-strong")} onClick={() => enterArea("settings")} type="button">打开设置</button>
                  <button className={cn("rounded-md border px-3 py-1.5 text-xs", "bg-surface", "text-ink", "border-line-strong")} onClick={() => void detectSelectedAgent()} type="button">重新检测</button>
                  <button className={cn("rounded-md border px-3 py-1.5 text-xs", "bg-accent", "text-accent-ink", "border-line-strong", !selectedAgentSetup?.can_select_default && "opacity-50")} disabled={!selectedAgentSetup?.can_select_default} onClick={() => void setSelectedAgentDefault()} type="button">设为默认</button>
                </div>
              </div>
            </div>
          </div>
        ) : (
          <div className="cb-welcome flex min-h-0 flex-1 items-center justify-center px-8 pb-20">
            <div className="w-full max-w-[760px]">
              <div className="mb-7 text-center">
                <div className={cn("cb-seal mx-auto mb-7 grid size-10 place-items-center rounded-md border", "bg-accent", "text-accent-ink", "border-line-strong")}>{selectedAgent ? <BrandAgentIcon agentId={selectedAgent.agent_id} className="size-[18px]" /> : <PixelMark className="size-5" />}</div>
                <h1 className={cn("font-brand text-2xl font-normal leading-none tracking-normal", "text-ink")}>{selectedAgent ? selectedAgent.display_name : "CodeBridge"}</h1>
                <p className={cn("mt-2 text-xs", "text-muted")}>{selectedAgent ? "输入目标，开始新会话" : "选择一个可用的 Agent"}</p>
              </div>
              <Composer
                key={nativeComposerEpoch}
                attachments={attachments}
                commands={commands}
                commandCatalogState={commandCatalogState}
                contextOpen={contextOpen}
                workspaceListing={null}
                workspaceLoading={false}
                disabled={!selectedAgent || selectedAgent.status !== "healthy"}
                draft={draft}
                model={model}
                modelOption={modelOption}
                effort={effort}
                thoughtLevelOption={thoughtLevelOption}
                configOverrides={configOverrides}
                speedOption={speedOption}
                permissionMode={permissionMode}
                permissionOption={permissionOption}
                sending={sending}
                session={null}
                commandOpen={commandOpen}
                onAddFiles={addFiles}
                onCommandOpen={setCommandOpen}
                onContext={() => undefined}
                onContextNavigate={() => undefined}
                onContextOpen={toggleContext}
                onDraft={handleDraftChange}
                onFiles={() => fileInput.current?.click()}
                onModel={(value) => { setModel(value); void updateSession({ model: value || null }); }}
                onEffort={setSessionEffort}
                onConfigOverride={setSessionConfigOverride}
                onPermissionMode={setSessionPermissionMode}
                onPickDirectory={() => notify("Session 创建后可添加 Workspace")}
                onRemoveAttachment={(index) => setAttachments((current) => current.filter((_, valueIndex) => valueIndex !== index))}
                onSubmit={() => void submit()}
                onStop={() => void stopRun()}
                running={false}
              />
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            <section aria-label="Session conversation" className="min-h-0 flex-1 overflow-y-auto px-8 pt-7" onScroll={handleConversationScroll} ref={conversationViewport}>
              <div className="mx-auto w-full max-w-[880px] pb-7">

                {!loadingSession && showProviderHistoryAboveTimeline && <div className="mb-5">{providerHistorySurface}</div>}
                {loadingSession ? <LoadingConversation /> : sessionView && hasTimeline ? (
                  <SessionTimeline
                    agent={selectedAgent}
                    activeRunId={sessionView.snapshot.runtime.active_run?.run_id ?? null}
                    approvalStatusOverrides={approvalStatusOverrides}
                    hasEarlier={sessionView.snapshot.timeline.previous_cursor !== null}
                    key={selectedSessionId}
                    loadingBlockId={loadingBlockId}
                    loadingEarlier={loadingEarlier}
                    onLoadEarlier={() => void loadEarlierTimeline()}
                    onLoadSegments={(blockId, after) => void loadBlockSegments(blockId, after)}
                    onResolveApproval={(action, approve) => void resolveRuntimeApproval(action, approve)}
                    resolvingApprovalId={resolvingApprovalId}
                    turns={sessionView.snapshot.timeline.turns}
                  />
                ) : providerHistorySurface ? <div className="flex min-h-[42vh] items-center justify-center">
                  <div className="w-full max-w-[680px]">{providerHistorySurface}</div>
                </div> : <div aria-label="Empty Session" className="flex min-h-[42vh] flex-col items-center justify-center text-center">
                  <div className={cn("cb-seal mb-7 grid size-10 place-items-center rounded-md border", "bg-accent", "text-accent-ink", "border-line-strong")}>{selectedAgent ? <BrandAgentIcon agentId={selectedAgent.agent_id} className="size-[18px]" /> : <PixelMark className="size-5" />}</div>
                  <h2 className={cn("font-brand text-xl font-normal tracking-[-0.02em]", "text-ink")}>{selectedSession.title || (selectedAgent ? `${selectedAgent.display_name} Session` : "Session")}</h2>
                  <p className={cn("mt-2 text-xs", "text-muted")}>输入目标开始当前 Session</p>
                </div>}
              </div>
            </section>
            {!stuckToBottom && <button aria-label="回到底部" className={cn("absolute bottom-32 left-1/2 z-20 flex h-8 -translate-x-1/2 items-center gap-1.5 rounded-full border px-3 text-xs shadow-panel transition-opacity", "bg-surface", "text-ink-soft", "border-line-strong")} onClick={() => { const viewport = conversationViewport.current; if (viewport) viewport.scrollTo({ top: viewport.scrollHeight, behavior: "smooth" }); }} type="button"><ChevronDown className="size-3.5" />回到最新</button>}
            <footer className="px-8 pb-5 pt-3">
              <div className="mx-auto grid min-w-0 w-full max-w-[880px] gap-3">
                {sessionView && <SessionQueue
                  cancellingTurnId={cancellingTurnId}
                  loadingMore={loadingQueue}
                  onCancel={(turnId, version) => void cancelQueuedTurn(turnId, version)}
                  onLoadMore={() => void loadMoreQueue()}
                  onResume={(version) => void resumeQueue(version)}
                  runtime={sessionView.snapshot.runtime}
                  turns={sessionView.snapshot.runtime.queue.turns}
                />}
                <Composer
                  key={nativeComposerEpoch}
                  attachments={attachments}
                  commands={commands}
                  commandCatalogState={commandCatalogState}
                  contextOpen={contextOpen}
                  workspaceListing={workspaceListing}
                  workspaceLoading={workspaceLoading}
                  disabled={false}
                  draft={draft}
                  model={model}
                  modelOption={modelOption}
                  effort={effort}
                  thoughtLevelOption={thoughtLevelOption}
                  configOverrides={configOverrides}
                  speedOption={speedOption}
                  permissionMode={permissionMode}
                  permissionOption={permissionOption}
                  sending={sending}
                  session={selectedSession}
                  commandOpen={commandOpen}
                  onAddFiles={addFiles}
                  onCommandOpen={setCommandOpen}
                  onContext={(path) => setDraft((current) => applyComposerSuggestion(current, `@${path} `))}
                  onContextNavigate={(path, root) => void browseWorkspace(path, root)}
                  onContextOpen={toggleContext}
                  onDraft={handleDraftChange}
                  onFiles={() => fileInput.current?.click()}
                  onModel={(value) => { setModel(value); void updateSession({ model: value || null }); }}
                  onEffort={setSessionEffort}
                  onConfigOverride={setSessionConfigOverride}
                  onPermissionMode={setSessionPermissionMode}
                  onPickDirectory={() => void pickDirectory()}
                  onRemoveAttachment={(index) => setAttachments((current) => current.filter((_, valueIndex) => valueIndex !== index))}
                  onSubmit={() => void submit()}
                  onStop={() => void stopRun()}
                  running={sessionRunning}
                />
              </div>
            </footer>
          </div>
        )}
      </main>

      {decision}
      {paletteOpen && <CommandPalette
        onArea={enterArea}
        agents={agents}
        canCreate={Boolean(selectedAgent && selectedAgent.status === "healthy")}
        onClose={() => setPaletteOpen(false)}
        onCreateSession={() => { if (selectedAgent) void createSession(selectedAgent.agent_id); }}
        onSelectAgent={(id) => { selectAgent(id); }}
        onSelectSession={selectSession}
        onToggleTheme={toggleTheme}
        sessions={sessions}
      />}
      <input className="hidden" multiple onChange={(event) => { if (event.target.files) void addFiles(event.target.files); event.target.value = ""; }} ref={fileInput} type="file" />
      {nativeReview && nativeReview.sessionId === selectedSessionId && (
        <aside aria-label="原生审查报告" className="fixed inset-x-4 bottom-6 z-50 mx-auto max-h-[70vh] max-w-3xl overflow-auto rounded-xl border border-line-strong bg-surface p-4 shadow-panel">
          <div className="mb-3 flex items-center justify-between gap-3">
            <h2 className="text-sm font-semibold">原生审查报告</h2>
            <button type="button" aria-label="关闭审查报告" className="rounded-md p-1 hover:bg-line" onClick={() => setNativeReview(null)}><X className="size-4" /></button>
          </div>
          <pre className="whitespace-pre-wrap break-words text-sm">{nativeReview.text}</pre>
        </aside>
      )}
      {notice && <div className={cn("fixed bottom-6 right-6 z-50 flex items-center gap-2 rounded-md border px-3 py-2 text-xs", notice.kind === "error" ? cn("bg-danger-soft", "text-danger", "border-line-strong") : cn("bg-surface", "text-ink", "border-line-strong"), "shadow-panel")} role="status">{notice.kind === "error" && <X className="size-3.5 shrink-0" />}{notice.text}</div>}
    </div>
  );
}

function readTheme(): Theme {
  const stored = window.localStorage.getItem("codebridge:web-theme");
  if (stored === "paper" || stored === "carbon") return stored;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "carbon" : "paper";
}

function readAttachment(file: File): Promise<MessageAttachmentInput> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error(`无法读取 ${file.name}`));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const dataBase64 = result.includes(",") ? result.slice(result.indexOf(",") + 1) : result;
      resolve({ name: file.name, mimeType: file.type || "application/octet-stream", dataBase64 });
    };
    reader.readAsDataURL(file);
  });
}
