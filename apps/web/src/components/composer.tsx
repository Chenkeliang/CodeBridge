import { COMMAND_DIAGNOSTIC_PAGE_SIZE, NATIVE_COMMAND_UNAVAILABLE, parseNativeSessionCommand, SLASH_COMMAND_ALIASES } from "@codebridge/core/native-session-command";
import { Dictation } from "./dictation";
import { ComposerAttachments } from "@/components/composer-attachments";
import { ComposerActions, ModelControls, PermissionControl } from "@/components/composer-controls";
import { MarkdownComposer, type ComposerPickerKey, type ComposerTrigger } from "@/components/markdown-composer/markdown-composer";
import { Button } from "@/components/ui/button";
import type {
  AgentCommand,
  AgentSession,
  ConfigOption,
  MessageAttachmentInput,
  WorkspaceListing,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import { applyComposerSuggestion, composerTrigger, filterCommands, workspacePaths } from "@/lib/workbench-logic";
import {
  AtSign, ChevronDown,
  ChevronRight,
  FileText,
  FolderOpen,
  LoaderCircle,
  ArrowUp,
  Square,
} from "@/components/icons";
import { useState } from "react";

type ComposerProps = {
  agentControl?: React.ReactNode;
  onDictation?: (text: string) => void;
  attachments: MessageAttachmentInput[];
  commands: AgentCommand[];
  commandCatalogState?: "loading" | "unavailable";
  contextOpen: boolean;
  workspaceListing: WorkspaceListing | null;
  workspaceLoading: boolean;
  disabled: boolean;
  draft: string;

  model: string;
  modelOption?: ConfigOption;
  effort: string;
  thoughtLevelOption?: ConfigOption;
  configOverrides: Record<string, string | boolean>;
  speedOption?: ConfigOption;
  permissionMode: string;
  permissionOption?: ConfigOption;
  sending: boolean;
  session: AgentSession | null;
  commandOpen: boolean;
  onAddFiles: (files: FileList | File[]) => Promise<void>;
  onCommandOpen: (open: boolean) => void;
  onContext: (path: string) => void;
  onContextNavigate: (path: string, root?: string) => void;
  onContextOpen: (open: boolean) => void;
  onDraft: (value: string) => void;
  onFiles: () => void;

  onModel: (value: string) => void;
  onEffort: (value: string) => void;
  onConfigOverride: (option: ConfigOption, value: string) => void;
  onPermissionMode: (value: string) => void;
  onPickDirectory: () => void;
  onRemoveAttachment: (index: number) => void;
  onSubmit: () => void;
  onStop: () => void;
  running: boolean;
};

export function Composer({ agentControl, onDictation, attachments, commands, commandCatalogState, contextOpen, workspaceListing, workspaceLoading, disabled, draft, model, modelOption, effort, thoughtLevelOption, configOverrides, speedOption, permissionMode, permissionOption, sending, session, commandOpen, running, onAddFiles, onCommandOpen, onContext, onContextNavigate, onContextOpen, onDraft, onFiles, onModel, onEffort, onConfigOverride, onPermissionMode, onPickDirectory, onRemoveAttachment, onSubmit, onStop }: ComposerProps) {
  const trigger = composerTrigger(draft);
  const commandQuery = trigger?.kind === "command" ? trigger.query : "";
  const matches = filterCommands(commands, commandQuery);
  const visibleCommands = matches.filter((command) => command.status !== "discovered");
  const diagnosticCommands = matches.filter((command) => command.status === "discovered");
  const contextQuery = trigger?.kind === "context" ? trigger.query.toLowerCase() : "";
  const visibleEntries = (workspaceListing?.entries ?? []).filter(
    (entry) => !contextQuery || `${entry.name} ${entry.path}`.toLowerCase().includes(contextQuery),
  );
  const hasWorkspace = workspacePaths(session).length > 0;
  const commandSelectionKey = `${commandOpen}:${commandQuery}`;
  const contextSelectionKey = `${contextOpen}:${contextQuery}:${workspaceListing?.path ?? ""}`;
  const [commandSelection, setCommandSelection] = useState({ key: commandSelectionKey, index: 0 });
  const [contextSelection, setContextSelection] = useState({ key: contextSelectionKey, index: 0 });
  const commandIndex = commandSelection.key === commandSelectionKey
    ? Math.min(commandSelection.index, Math.max(visibleCommands.length - 1, 0))
    : 0;
  const contextIndex = contextSelection.key === contextSelectionKey
    ? Math.min(contextSelection.index, Math.max(visibleEntries.length - 1, 0))
    : 0;
  const [serializationError, setSerializationError] = useState<string | null>(null);
  const [sweepKey, setSweepKey] = useState(0);

  function setCommandIndex(next: number | ((index: number) => number)) {
    setCommandSelection((current) => {
      const index = current.key === commandSelectionKey ? current.index : 0;
      return {
        key: commandSelectionKey,
        index: typeof next === "function" ? next(index) : next,
      };
    });
  }

  function setContextIndex(next: number | ((index: number) => number)) {
    setContextSelection((current) => {
      const index = current.key === contextSelectionKey ? current.index : 0;
      return {
        key: contextSelectionKey,
        index: typeof next === "function" ? next(index) : next,
      };
    });
  }

  function pickCommand(index: number) {
    const command = visibleCommands[index];
    if (!command || command.status === "discovered") return;
    onDraft(applyComposerSuggestion(draft, `/${command.name} `));
    onCommandOpen(false);
  }

  function pickEntry(index: number) {
    const entry = visibleEntries[index];
    if (!entry) return;
    if (entry.kind === "directory") {
      onContextNavigate(entry.path, workspaceListing?.root);
      return;
    }
    onContext(entry.absolutePath);
    onContextOpen(false);
  }

  function handlePickerKey(event: ComposerPickerKey): boolean {
    if (event.key === "Escape" && (commandOpen || contextOpen)) {
      onCommandOpen(false);
      onContextOpen(false);
      return true;
    }
    if (commandOpen && visibleCommands.length > 0) {
      if (event.key === "ArrowDown") {
        setCommandIndex((index) => (index + 1) % visibleCommands.length);
        return true;
      }
      if (event.key === "ArrowUp") {
        setCommandIndex((index) => (index - 1 + visibleCommands.length) % visibleCommands.length);
        return true;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        pickCommand(commandIndex);
        return true;
      }
    }
    if (commandOpen && !visibleCommands.length && diagnosticCommands.length && event.key === "Enter") return true;
    if (contextOpen && visibleEntries.length > 0) {
      if (event.key === "ArrowDown") {
        setContextIndex((index) => (index + 1) % visibleEntries.length);
        return true;
      }
      if (event.key === "ArrowUp") {
        setContextIndex((index) => (index - 1 + visibleEntries.length) % visibleEntries.length);
        return true;
      }
      if (event.key === "Tab" || event.key === "Enter") {
        pickEntry(contextIndex);
        return true;
      }
    }
    return false;
  }

  function handleTrigger(next: ComposerTrigger) {
    onCommandOpen(next?.kind === "command");
    onContextOpen(next?.kind === "context" && hasWorkspace);
  }

  function openWorkspaceContext() {
    const separator = draft && !/\s$/.test(draft) ? " " : "";
    onDraft(`${draft}${separator}@`);
    onContextOpen(true);
  }

  function submitWithSweep() {
    if (disabled || sending || !draft.trim() || serializationError) return;
    if (parseNativeSessionCommand(draft) === null) {
      setSweepKey((value) => value + 1);
      onDraft("");
    }
    onSubmit();
  }

  return <div
    className={cn(
      "surface-frosted relative rounded-xl border border-line-strong shadow-panel",
      running && "motion-safe:animate-breathe",
    )}
    data-composer
    data-composer-running={running || undefined}
  >
    <ComposerAttachments attachments={attachments} onRemove={onRemoveAttachment} />

    <MarkdownComposer
      disabled={disabled || sending}
      key={`composer-editor-${sweepKey}`}
      onChange={onDraft}
      onFiles={(files) => onAddFiles(files)}
      onPickerKey={handlePickerKey}
      onSerializationError={setSerializationError}
      onSubmit={submitWithSweep}
      onTrigger={handleTrigger}
      value={draft}
    />
    <div className="cb-tools flex items-center justify-between gap-3 px-3 pb-2.5">
      <div className="flex items-center gap-1">
        <ComposerActions

          hasWorkspace={hasWorkspace}
          onFiles={onFiles}

          onPickDirectory={onPickDirectory}
          onWorkspaceContext={openWorkspaceContext}
        />
        {hasWorkspace && <Button type="button" aria-label="浏览会话目录" title="插入文件或目录" variant="ghost" size="icon" className="cb-browse"
          disabled={disabled || sending} onClick={openWorkspaceContext}><AtSign size={17}/></Button>}
        {agentControl}
        <PermissionControl onValue={onPermissionMode} option={permissionOption} value={permissionMode} />
        {!agentControl && <ModelControls
          configOverrides={configOverrides}
          effort={effort}
          model={model}
          modelOption={modelOption}
          onConfigOverride={onConfigOverride}
          onEffort={onEffort}
          onModel={onModel}
          speedOption={speedOption}
          thoughtLevelOption={thoughtLevelOption}
        />}
      </div>
      <div className="flex items-center gap-1.5">
        {draft.length>0 && <span className="cb-count" aria-label="草稿字符数">{draft.length} 字</span>}
        {onDictation && <Dictation disabled={sending || disabled} onText={onDictation}/>}
        {running && <Button
          aria-label="停止当前 Run"
          className="size-8 bg-danger-soft px-0 text-danger"
          onClick={onStop}
          size="icon"
          title="停止当前 Run"
        >
          <Square className="size-3.5 fill-current" />
        </Button>}
        <Button
          aria-label="发送"
          className="size-8 bg-accent px-0 text-accent-ink transition-transform active:translate-y-px"
          disabled={disabled || sending || !draft.trim() || Boolean(serializationError)}
          onClick={submitWithSweep}
          size="icon"
        >
          {sending ? <LoaderCircle className="size-4 animate-spin" /> : <ArrowUp className="size-[18px]" />}
        </Button>
      </div>
    </div>
    {serializationError && <p className="px-3 pb-2 text-xs text-danger" role="alert">{serializationError}</p>}
    {contextOpen && hasWorkspace && <ContextPicker
      activeIndex={contextIndex}
      entries={visibleEntries}
      listing={workspaceListing}
      loading={workspaceLoading}
      onNavigate={onContextNavigate}
      onPick={pickEntry}
      onSelect={setContextIndex}
    />}
    {commandOpen && <CommandPicker
      key={commandQuery}
      activeIndex={commandIndex}
      commands={visibleCommands}
      diagnostics={diagnosticCommands}
      catalogState={commandCatalogState}
      onPick={pickCommand}
      onSelect={setCommandIndex}
    />}
    {sweepKey > 0 && <span aria-hidden="true" className="composer-sweep sent" key={sweepKey} />}
  </div>;
}

function ContextPicker({ activeIndex, entries, listing, loading, onNavigate, onPick, onSelect }: {
  activeIndex: number;
  entries: WorkspaceListing["entries"];
  listing: WorkspaceListing | null;
  loading: boolean;
  onNavigate: (path: string, root?: string) => void;
  onPick: (index: number) => void;
  onSelect: (index: number) => void;
}) {
  return <div className="cb-suggestions cb-file-picker absolute bottom-[calc(100%+0.5rem)] left-3 z-30 flex w-[420px] flex-col overflow-hidden rounded-lg border border-line-strong shadow-panel">
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-line px-2.5 text-xs text-muted">
      {listing?.relativePath && <button
        aria-label="返回上级目录"
        className="grid size-6 place-items-center rounded-md hover:opacity-70"
        onClick={() => onNavigate(listing.relativePath!.split("/").slice(0, -1).join("/"), listing.root)}
        type="button"
      >
        <ChevronDown className="size-3.5 rotate-90" />
      </button>}
      <FolderOpen className="size-3.5" />
      <span className="min-w-0 flex-1 truncate font-mono">{listing?.path}</span>
    </div>
    <div className="min-h-0 max-h-72 overflow-y-auto overscroll-contain p-1">
      {loading
        ? <div className="px-3 py-6 text-center text-xs text-muted">正在读取 Workspace…</div>
        : entries.length
          ? entries.map((entry, index) => <button
            aria-selected={index === activeIndex}
            className={cn(
              "flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-xs text-ink hover:opacity-80",
              index === activeIndex && "bg-surface-soft",
            )}
            key={entry.absolutePath}
            onClick={() => onPick(index)}
            onMouseEnter={() => onSelect(index)}
            ref={index === activeIndex ? (node) => node?.scrollIntoView?.({ block: "nearest" }) : undefined}
            type="button"
          >
            {entry.kind === "directory"
              ? <FolderOpen className="size-3.5 shrink-0 text-muted" />
              : <FileText className="size-3.5 shrink-0 text-muted" />}
            <span className="min-w-0 flex-1 truncate">{entry.name}</span>
            <span className="cb-file-path max-w-48 truncate font-mono text-xs text-faint">{entry.absolutePath}</span>
            {entry.kind === "directory" && <ChevronRight className="size-3.5 shrink-0 text-faint" />}
          </button>)
          : <div className="px-3 py-6 text-center text-xs text-muted">没有匹配的文件或目录</div>}
    </div>
  </div>;
}

function CommandPicker({ activeIndex, commands, diagnostics, catalogState, onPick, onSelect }: {
  activeIndex: number;
  commands: AgentCommand[];
  diagnostics: AgentCommand[];
  catalogState?: ComposerProps["commandCatalogState"];
  onPick: (index: number) => void;
  onSelect: (index: number) => void;
}) {
  return <div className="cb-suggestions absolute bottom-[calc(100%+0.5rem)] left-3 z-30 max-h-72 w-[420px] overflow-y-auto overscroll-contain rounded-lg border border-line-strong p-1 shadow-panel">
    {commands.map((command, index) => <button
      aria-selected={index === activeIndex}
      className={cn(
        "grid w-full grid-cols-1 gap-0.5 rounded-md px-3 py-2.5 text-left text-ink hover:opacity-80",
        index === activeIndex && "bg-surface-soft",
      )}
      key={command.name}
      onClick={() => onPick(index)}
      onMouseEnter={() => onSelect(index)}
      ref={index === activeIndex ? (node) => node?.scrollIntoView?.({ block: "nearest" }) : undefined}
      type="button"
    >
      <span className="truncate font-mono text-xs" title={`/${command.name}`}>
        {[`/${command.name}`, ...(SLASH_COMMAND_ALIASES[`/${command.name}`] ?? [])].join(" · ")}
      </span>
      <span className="truncate text-xs text-muted">{command.description}</span>
    </button>)}
    {catalogState
      ? <p className="px-3 py-2 text-xs text-muted" role="status">{catalogState === "loading" ? "正在读取 Agent 命令目录…" : "Agent 命令目录暂不可用，重新打开可重试。"}</p>
      : !commands.length && <p className="px-3 py-2 text-xs text-muted">没有匹配的可用命令</p>}
    {!!diagnostics.length && <CommandDiagnostics commands={diagnostics} />}
  </div>;
}

function CommandDiagnostics({ commands }: { commands: AgentCommand[] }) {
  const [page, setPage] = useState(1);
  const pageCount = Math.ceil(commands.length / COMMAND_DIAGNOSTIC_PAGE_SIZE);
  const displayedPage = Math.min(page, pageCount);
  const start = (displayedPage - 1) * COMMAND_DIAGNOSTIC_PAGE_SIZE;
  return <details className="border-t border-line px-3 py-2 text-xs text-muted">
    <summary className="cursor-pointer">待验证命令（{commands.length}）</summary>
    <ul className="mt-2 grid gap-2">
      {commands.slice(start, start + COMMAND_DIAGNOSTIC_PAGE_SIZE).map((command) =>
        <li key={command.name} className="grid gap-0.5">
          <span className="break-all font-mono">/{command.name}</span>
          <span>{NATIVE_COMMAND_UNAVAILABLE[command.unavailableReason ?? "unverified_command"]}</span>
        </li>,
      )}
    </ul>
    {pageCount > 1 && <div className="mt-2 flex items-center justify-between gap-2">
      <button disabled={displayedPage === 1} onClick={() => setPage(displayedPage - 1)} type="button" className="py-1 disabled:opacity-40">上一页</button>
      <span aria-live="polite">{displayedPage} / {pageCount}</span>
      <button disabled={displayedPage === pageCount} onClick={() => setPage(displayedPage + 1)} type="button" className="py-1 disabled:opacity-40">下一页</button>
    </div>}
  </details>;
}
