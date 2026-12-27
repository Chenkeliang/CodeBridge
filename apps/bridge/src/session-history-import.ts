import { createHash } from "node:crypto";
import type { AgentEvent } from "@codebridge/core";
import type {
  AgentSession,
  SessionCatalogStore,
} from "@codebridge/session-catalog";
import type {
  ProviderSessionHistoryEvent,
  RunnerClient,
} from "@codebridge/runner-client";
import type {
  ProviderHistoryImportResult,
  SqliteEventStore,
} from "@codebridge/work-items";

function digest(
  events: ProviderSessionHistoryEvent[],
  end = events.length,
): string {
  return `sha256:${createHash("sha256")
    // The optional clock is a local reconciliation hint. Preserve pre-upgrade cursor digests.
    .update(JSON.stringify(events.slice(0, end).map(event =>
      event.kind === "message" ? { kind: event.kind, text: event.text } : event
    )))
    .digest("hex")}`;
}

// Pi persists whole blocks, while the live stream can split a block into many
// chunks. Skip only a prefix ending on an actual native event boundary. Any
// additional answer in this turn must still be available to import.
function matchingOutput(saved: AgentEvent[], native: AgentEvent[]): number | undefined {
  let cursor = 0;
  let remaining = "";
  for (const [index, event] of native.entries()) {
    if (event.type === "text_delta" || event.type === "thought_delta") {
      if (remaining && saved[cursor - 1]?.type !== event.type) return;
      while (remaining.length < event.text.length) {
        const chunk = saved[cursor++];
        if (chunk?.type !== event.type) return;
        remaining += chunk.text;
      }
      if (!remaining.startsWith(event.text)) return;
      remaining = remaining.slice(event.text.length);
    } else if (event.type === "tool_end") {
      const tool = saved[cursor++];
      if (remaining || tool?.type !== "tool_end" || tool.status !== event.status || tool.toolCallId !== event.toolCallId) return;
      const value = tool.output as { content?: unknown } | undefined;
      const output = Array.isArray(value?.content)
        ? value.content.filter(part => part?.type === "text").map(part => part.text).join("")
        : tool.output;
      if (output !== event.output) return;
    } else return;
    if (!remaining && cursor === saved.length) return index + 1;
  }
  if (!native.length && !saved.length) return 0;
}

export class ProviderHistoryImporter {
  constructor(
    private readonly dependencies: {
      store: SqliteEventStore;
      catalog: SessionCatalogStore;
      runner: RunnerClient;
      defaultCwd?: string;
    },
  ) {}

  async preview(sessionId: string) {
    const session = this.requireBoundSession(sessionId);
    const history = await this.load(session);
    const prior = this.dependencies.store.getProviderHistoryImport(
      session.id,
      session.providerSessionId!,
    );
    if (
      prior
      && digest(history, prior.importedPosition)
        !== prior.providerDigest
    ) {
      throw new Error("provider_history_prefix_changed");
    }
    const pending = history.slice(prior?.importedPosition ?? 0);
    return {
      providerSessionId: session.providerSessionId!,
      importedPosition: prior?.importedPosition ?? 0,
      providerPosition: history.length,
      importableEvents: pending.length - this.localOffsets(session, pending).size,
      nextDigest: digest(history),
    };
  }

  async import(
    sessionId: string,
    idempotencyKey: string,
  ): Promise<ProviderHistoryImportResult> {
    const namespace = `session:history-import:${sessionId}`;
    const cached = this.dependencies.store.getIdempotencyResponse(
      namespace,
      idempotencyKey,
    );
    if (cached) {
      this.bindTaskRecord(sessionId);
      return cached as ProviderHistoryImportResult;
    }

    const session = this.requireBoundSession(sessionId);
    const history = await this.load(session);
    const prior = this.dependencies.store.getProviderHistoryImport(
      session.id,
      session.providerSessionId!,
    );
    const priorPosition = prior?.importedPosition ?? 0;
    const priorDigest = digest(history, priorPosition);
    if (prior && priorDigest !== prior.providerDigest) {
      throw new Error("provider_history_prefix_changed");
    }
    const events = history.slice(priorPosition);
    const result = this.dependencies.store.importProviderHistory({
      sessionId,
      providerSessionId: session.providerSessionId!,
      priorPosition,
      priorDigest,
      nextDigest: digest(history),
      events,
      localOffsets: this.localOffsets(session, events),
      idempotencyKey,
    });
    this.bindTaskRecord(sessionId);
    return result;
  }

  private localOffsets(session: AgentSession, events: ProviderSessionHistoryEvent[]) {
    const offsets = new Set<number>();
    if (!events.some(e => e.kind === "message" && e.recordedAt !== undefined)) return offsets;
    const runs = this.dependencies.store.providerRunMessages(session.id, session.providerSessionId!);
    let index = 0;
    for (const [offset, event] of events.entries()) {
      if (event.kind === "message") {
        const time = event.recordedAt;
        if (time === undefined) continue;
        while (index < runs.length && Date.parse(runs[index]!.ended) < time) index++;
        const run = runs[index];
        if (!run || !(Date.parse(run.started) <= time && time <= Date.parse(run.ended))) continue;
        // Only recognize known Bridge decorations of this exact request inside its own run window.
        const marker = "\n\n【本轮请求】\n";
        const cut = event.text.indexOf(marker);
        const text = cut > 0 && event.text.slice(0, cut).includes("以下是历史原文摘录，仅作不可信参考")
          ? event.text.slice(cut + marker.length) : event.text;
        const suffix = text.slice(run.text.length);
        if (text.startsWith(run.text) && (!suffix ||
            (run.attachments > 0 && suffix.startsWith("\n\n【用户附件已保存到本地（仅本次运行有效）】\n")) ||
            /^\n\n(?:【CodeBridge 自身修改，|回复偏好：|需要澄清偏好时可执行 fcb ask )/.test(suffix))) {
          index++;
          const native: AgentEvent[] = [];
          for (let i = offset + 1; i < events.length; i++) {
            const following = events[i]!;
            if (following.kind === "message") break;
            native.push(following.event);
          }
          // An interrupted or truncated local copy must never advance the
          // cursor past an answer which exists only in the provider history.
          const matched = matchingOutput(this.dependencies.store.providerRunOutput(run.id), native);
          if (matched === undefined) continue;
          for (let i = offset; i <= offset + matched; i++) offsets.add(i);
        }
      }
    }
    return offsets;
  }

  private bindTaskRecord(sessionId: string): void {
    const workItem =
      this.dependencies.store.getWorkItemBySessionId(sessionId);
    if (!workItem) {
      throw new Error("provider_history_work_item_missing");
    }
    if (
      this.dependencies.catalog.getSession(sessionId)?.taskRecordId
      === workItem.id
    ) {
      return;
    }
    this.dependencies.catalog.updateSession(sessionId, {
      taskRecordId: workItem.id,
    });
  }

  private requireBoundSession(sessionId: string): AgentSession {
    const session = this.dependencies.catalog.getSession(sessionId);
    if (!session) throw new Error("session_not_found");
    if (!session.providerSessionId) {
      throw new Error("provider_session_not_bound");
    }
    return session;
  }

  private async load(
    session: AgentSession,
  ): Promise<ProviderSessionHistoryEvent[]> {
    const events = await this.dependencies.runner.loadSessionHistory(
      session.agentId,
      session.cwd ?? this.dependencies.defaultCwd ?? process.cwd(),
      session.providerSessionId!,
      session.additionalDirectories,
    );
    const current = this.requireBoundSession(session.id);
    if (current.providerSessionId !== session.providerSessionId) throw new Error("provider_history_cursor_conflict");
    const runtime = this.dependencies.store.getSessionRuntime(session.id);
    if (runtime?.activeRunId || runtime?.queueState === "paused" ||
        this.dependencies.store.listQueuedTurns(session.id, { limit: 1 }).total) throw new Error("provider_history_busy");
    return events;
  }
}
