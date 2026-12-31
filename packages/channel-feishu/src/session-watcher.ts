import type {
  AppConfig,
  AgentEvent,
  ChannelReplyContext,
  ChannelDeliveryRow,
  ChannelDeliveryRunSnapshot,
  ChannelSessionEvent,
  ChannelSessionIngress,
} from "@codebridge/core";
import { createChannelStreamProjector, type ChannelStreamProjector } from "@codebridge/router";
import { runCardJson, type RunCardParts } from "./cardkit-writer.js";
import { CoalescingCardWriter } from "./coalescing-card-writer.js";
import { type MarkdownCardStream } from "./durable-markdown-card.js";
import { escapeGroupPostMentions } from "./group-post-reply.js";
import {
  applyRunSnapshot,
  createFeishuRunStatus,
  finishFeishuRunStatus,
  recordFeishuRunActivity,
  recordRunVerificationFailure,
  renderFeishuRunStatus,
  setCoreEventStream,
  setHttpWrite,
  setInboundWebSocket,
  type FeishuConnectionState,
  type FeishuRunState,
  type FeishuRunStatus,
} from "./run-status.js";

export const FEISHU_LIVE_STATUS_TICK_MS = 15_000;
export { FEISHU_LIVE_STATUS_QUIET_MS } from "./run-status.js";
const FEISHU_LIVE_PROGRESS_CHARS = 1200;

export function classifyFeishuCardWriteError(
  error: unknown,
): "transient" | "permanent" {
  const text = error instanceof Error ? error.message : String(error);
  return /\b(?:11310|200740|200750|300311)\b|card\s*id\s*invalid|cardid\s*invalid/i.test(text)
    ? "permanent"
    : "transient";
}

export interface PendingFeishuStream {
  chatId: string;
  sourceMessageId: string;
  startedAt: string;
}

export interface FeishuCardHost {
  trustedPermission?(runId:string,requestId:string,title:string):Promise<void>;
  channel?: MarkdownCardStream;
  setGroupProcessing?(turn: PendingTurn, active: boolean): Promise<void>;
  sendGroupResult?(delivery: ChannelDeliveryRow, text: string, hasResult?: boolean): Promise<string>;
  sendMarkdown(chatId: string, markdown: string, replyTo?: string): Promise<void>;
  resolveCardId?(messageId: string): Promise<string>;
  /** Update the CardKit instance itself, never the referencing IM message. */
  updateCard(cardId: string, card: object, replyTo?: string): Promise<void>;
  registerPendingStream(messageId: string, entry: PendingFeishuStream): void;
  clearPendingStream(messageId: string): void;
  log(message: string): void;
  isDisconnecting(): boolean;
}

type CardSnapshot = { content: string; parts: RunCardParts; statusOnly: boolean };

function terminalStateForEvent(
  type: ChannelSessionEvent["type"],
): Exclude<FeishuRunState, "running"> | undefined {
  switch (type) {
    case "RUN_SUCCEEDED":
      return "succeeded";
    case "RUN_FAILED":
      return "failed";
    case "RUN_CANCELLED":
      return "cancelled";
    case "RUN_INTERRUPTED":
      return "interrupted";
    default:
      return undefined;
  }
}

/** 一个 Run 的飞书流式卡片。开卡后由 watcher 喂 AgentEvent，终态时 finalize。 */
export class FeishuRunCard {
  private readonly projector: ChannelStreamProjector;
  private readonly runStatus: FeishuRunStatus;
  private readonly abortController: AbortController;
  private readonly cardDone: Promise<void>;
  private cardDoneResolve!: () => void;
  private readyResolve!: () => void;
  private readonly ready = new Promise<void>((resolve) => { this.readyResolve = resolve; });

  private writer?: CoalescingCardWriter<CardSnapshot>;
  private lastWriteError?: unknown;
  private streamMessageId?: string;
  private streamCardId?: string;
  private queueRender: (statusOnly: boolean) => void = () => {};
  private done = false;

  constructor(
    private readonly host: FeishuCardHost,
    private readonly chatId: string,
    private readonly sourceMessageId: string,
    readonly runId: string,
    showThinking: boolean,
    private readonly replyContext?: ChannelReplyContext,
    private readonly preferences?: AppConfig["interaction"],
  ) {
    this.projector = createChannelStreamProjector({
      showThinking,
      maxProgressChars: FEISHU_LIVE_PROGRESS_CHARS,
    });
    this.runStatus = createFeishuRunStatus();
    this.abortController = new AbortController();
    this.cardDone = new Promise<void>((resolve) => { this.cardDoneResolve = resolve; });
  }

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  get cardMessageId(): string | undefined {
    return this.streamMessageId;
  }

  get cardInstanceId(): string | undefined {
    return this.streamCardId;
  }

  async open(): Promise<void> {
    if (!this.host.channel) return;
    void this.host.channel.stream(
      this.chatId,
      {
        markdown: async (s) => {
          const cardId = (s as unknown as { cardId?: unknown }).cardId;
          if (typeof cardId === "string" && cardId) {
            this.streamCardId = cardId;
          }
          this.streamMessageId = s.messageId;
          this.host.registerPendingStream(s.messageId, {
            chatId: this.chatId,
            sourceMessageId: this.sourceMessageId,
            startedAt: new Date().toISOString(),
          });
          if (this.abortController.signal.aborted) {
            this.cardDoneResolve();
            return;
          }
          this.writer = new CoalescingCardWriter<CardSnapshot>(
            async (snapshot) => {
              if (this.abortController.signal.aborted) return;
              try {
                if (s.setSnapshot) await s.setSnapshot(snapshot.parts);
                else await s.setContent(snapshot.content);
                this.lastWriteError = undefined;
                setHttpWrite(this.runStatus, "healthy");
              } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                setHttpWrite(this.runStatus, "degraded");
                if (snapshot.statusOnly) {
                  this.host.log(`飞书任务状态刷新失败（不影响 Agent 运行）：${message}`);
                  return;
                }
                this.lastWriteError = err;
                this.host.log(`飞书卡片内容写入失败，等待重放：${message}`);
                throw err;
              }
            },
            undefined,
            (pending, next) => ({
              ...next,
              statusOnly: pending.statusOnly && next.statusOnly,
            }),
          );

          this.queueRender = (statusOnly: boolean): void => {
            let status = renderFeishuRunStatus(this.runStatus);
            if (this.runStatus.state === "succeeded" && !this.runStatus.modelMismatch) {
              if (this.preferences?.footer === "hidden") status = "";
              if (this.preferences?.footer === "compact") status = "本轮回复已结束";
            }
            const snapshot = this.projector.snapshot();
            const quiet = this.preferences?.progress === "quiet" && this.runStatus.state === "running";
            if (quiet && !this.runStatus.modelMismatch && !this.runStatus.verificationError &&
                this.runStatus.transport.coreEventStream === "connected" && !this.runStatus.phase.includes("等待")) {
              status = status.split("\n")[0]!;
            }
            const agentText = this.runStatus.state === "running"
              ? quiet ? [snapshot.thinking, snapshot.result].filter(Boolean).join("\n\n") : snapshot.liveText
              : snapshot.finalText;
            const body = (agentText);
            this.writer?.enqueue({
              content: status && body ? `${body}\n\n---\n\n${status}` : body || status,
              parts: {
                answer: this.runStatus.state === "running" ? snapshot.result : agentText,
                progress: (this.runStatus.state === "running"
                    ? [snapshot.thinking, quiet ? "" : snapshot.progress].filter(Boolean).join("\n\n") : ""),
                status,
                terminal: this.runStatus.state !== "running",
                recipientId: this.replyContext?.senderId,
              },
              statusOnly,
            });
          };

          this.queueRender(false);

          this.readyResolve();
          await this.cardDone;
        },
      },
      { replyTo: this.sourceMessageId, ...(this.replyContext ? { replyContext: this.replyContext } : {}) },
    ).catch((err) => {
      this.host.log(
        `卡片建卡失败: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.readyResolve();
      this.cardDoneResolve();
    });
    await this.ready;
  }

  async onAgentEvent(event: AgentEvent): Promise<void> {
    await this.ready;
    if (this.abortController.signal.aborted) return;
    const recorded = recordFeishuRunActivity(this.runStatus, event);
    if (this.preferences?.tools === "hide" &&
        (event.type === "tool_start" || event.type === "tool_update" || event.type === "tool_end")) {
      this.runStatus.phase = "处理中";
      return;
    }
    if (event.type === "permission_request") {
      void this.host
        .sendMarkdown(
          this.chatId,
          `🔐 Agent 请求权限：**${event.title}**`,
          this.sourceMessageId,
        )
        .catch(() => {});
      if (recorded) this.queueRender(true);
      return;
    }
    const previous = this.projector.snapshot().liveText;
    const next = this.projector.apply(event);
    this.queueRender(previous === next.liveText);
  }

  async reconcileRun(
    snapshot: ChannelDeliveryRunSnapshot,
    inboundState: FeishuConnectionState,
  ): Promise<void> {
    await this.ready;
    if (this.abortController.signal.aborted) return;
    setInboundWebSocket(this.runStatus, inboundState);
    applyRunSnapshot(this.runStatus, snapshot);
    this.queueRender(false);
    await this.writer?.flush();
    if (this.runStatus.state !== "running" && this.lastWriteError) {
      throw this.lastWriteError;
    }
  }

  async setCoreEventStreamState(state: FeishuConnectionState): Promise<void> {
    await this.ready;
    if (this.abortController.signal.aborted) return;
    setCoreEventStream(this.runStatus, state);
    this.queueRender(true);
    await this.writer?.flush();
  }

  async setInboundWebSocketState(state: FeishuConnectionState): Promise<void> {
    await this.ready;
    if (this.abortController.signal.aborted) return;
    setInboundWebSocket(this.runStatus, state);
    this.queueRender(true);
    await this.writer?.flush();
  }

  async finalize(
    terminalState: Exclude<FeishuRunState, "running">,
  ): Promise<void> {
    await this.ready;
    if (this.done) return;
    finishFeishuRunStatus(this.runStatus, terminalState);
    this.queueRender(false);
    await this.writer?.flush();
    if (this.lastWriteError) throw this.lastWriteError;
    this.done = true;
    if (this.streamMessageId && !this.host.isDisconnecting()) {
      this.host.clearPendingStream(this.streamMessageId);
    }
    this.cardDoneResolve();
  }

  abort(): void {
    if (this.done) return;
    this.done = true;
    this.abortController.abort();
    this.cardDoneResolve();
  }
}

export interface PendingTurn {
  preferences?: AppConfig["interaction"];
  replyContext?: ChannelReplyContext;
  turnId: string;
  chatId: string;
  sourceMessageId: string;
  showThinking: boolean;
}

interface ResumedFeishuCard {
  replyContext?: ChannelReplyContext;
  surfaceMessageId: string;
  surfaceCardId: string;
  projector: ChannelStreamProjector;
  runStatus: FeishuRunStatus;
  resultRecovery: "pending" | "confirmed";
  projectionReady: boolean;
  pendingReplayEvents: ChannelSessionEvent[];
  projectedSequences: Set<number>;
}

function isTerminalRunSnapshot(
  snapshot: ChannelDeliveryRunSnapshot | null,
): boolean {
  return snapshot !== null
    && snapshot.status !== "queued"
    && snapshot.status !== "running"
    && snapshot.status !== "waiting";
}

/** 每 Session 一个持久 events 订阅，单订阅统一路由 Turn / Run / Delivery。 */
export class FeishuSessionWatcher {
  private readonly abortController = new AbortController();
  private afterSequence = 0;
  private started = false;
  private readonly cards = new Map<string, FeishuRunCard>();
  private readonly pendingTurns = new Map<string, PendingTurn>();
  private readonly groupTurns = new Map<string, { turn: PendingTurn; processing: Promise<void> }>();
  private readonly groupWrites = new Map<string, Promise<void>>();
  private readonly deliveries = new Map<
    string,
    { turnId: string; owner: string }
  >();
  private readonly resumedCards = new Map<string, ResumedFeishuCard>();
  private readonly fatalAgentErrorRuns = new Set<string>();
  private readonly permanentlyInvalidCardIds = new Set<string>();
  private readonly loggedPermanentCardIds = new Set<string>();

  constructor(
    private readonly host: FeishuCardHost,
    private readonly ingress: ChannelSessionIngress,
    private readonly sessionId: string,
    private readonly instanceId: string,
  ) {}

  /** 注入初始 cursor 后再启动，避免启动后登记 pending Turn/开卡前消费事件。 */
  start(afterSequence: number): void {
    if (this.started) return;
    this.started = true;
    this.afterSequence = afterSequence;
    void this.run().catch((err) => {
      this.host.log(
        `session watcher 退出: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  registerPendingTurn(turnId: string, turn: PendingTurn): void {
    this.pendingTurns.set(turnId, turn);
  }

  /** 恢复 delivering 状态：按 surfaceMessageId 重放事件投影最终回答，终态更新原卡片。 */
  resumeCardForRun(
    runId: string,
    surfaceMessageId: string,
    turnId: string,
    owner: string,
    showThinking: boolean,
    surfaceCardId: string,
    replyContext?: ChannelReplyContext,
  ): void {
    const existing = this.resumedCards.get(runId);
    if (existing) {
      this.deliveries.set(runId, { turnId, owner });
      return;
    }
    const runStatus = createFeishuRunStatus();
    this.resumedCards.set(runId, {
      replyContext,
      surfaceMessageId,
      surfaceCardId,
      projector: createChannelStreamProjector({
        showThinking,
        maxProgressChars: FEISHU_LIVE_PROGRESS_CHARS,
      }),
      runStatus,
      resultRecovery: "pending",
      projectionReady: false,
      pendingReplayEvents: [],
      projectedSequences: new Set<number>(),
    });
    this.deliveries.set(runId, { turnId, owner });
  }

  async reconcileDelivery(
    delivery: ChannelDeliveryRow,
    turn: PendingTurn,
    inboundState: FeishuConnectionState,
  ): Promise<void> {
    if (
      delivery.surfaceCardId &&
      this.permanentlyInvalidCardIds.has(delivery.surfaceCardId)
    ) {
      return;
    }
    if (!delivery.runId) {
      this.registerPendingTurn(delivery.turnId, turn);
      return;
    }
    if (delivery.replyContext?.deliveryMode === "group_post" && !delivery.surfaceCardId) {
      if (isTerminalRunSnapshot(delivery.runSnapshot)) {
        await this.finishGroupDelivery(delivery, turn);
      } else {
        await this.openCardForRun(delivery.runId, turn);
      }
      return;
    }

    let card = this.cards.get(delivery.runId);
    if (!delivery.surfaceMessageId) {
      await this.openCardForRun(delivery.runId, turn);
      card = this.cards.get(delivery.runId);
    } else if (!card) {
      let surfaceCardId = delivery.surfaceCardId;
      if (!surfaceCardId) {
        try {
          if (!this.host.resolveCardId) {
            throw new Error("CardKit id resolver is unavailable");
          }
          surfaceCardId = await this.host.resolveCardId(
            delivery.surfaceMessageId,
          );
          const persisted = await this.ingress.ackDelivery(
            delivery.turnId,
            delivery.claimOwner ?? "",
            delivery.surfaceMessageId,
            surfaceCardId,
          );
          if (!persisted) {
            throw new Error("resolved CardKit id could not be persisted");
          }
        } catch (error) {
          this.host.log(JSON.stringify({
            event: "feishu_card_id_recovery_failed",
            channel: "feishu",
            sessionId: this.sessionId,
            runId: delivery.runId,
            surfaceMessageId: delivery.surfaceMessageId,
            message: error instanceof Error ? error.message : String(error),
          }));
          return;
        }
      }
      this.resumeCardForRun(
        delivery.runId,
        delivery.surfaceMessageId,
        delivery.turnId,
        delivery.claimOwner ?? "",
        turn.showThinking,
        surfaceCardId,
        turn.replyContext,
      );
    }

    if (card) {
      try {
        if (delivery.runSnapshot) {
          await card.reconcileRun(delivery.runSnapshot, inboundState);
        } else {
          await card.setInboundWebSocketState(inboundState);
        }
      } catch (error) {
        const messageId = card.cardMessageId;
        if (messageId && this.recordPermanentCardFailure(
          delivery.runId,
          messageId,
          error,
        )) {
          card.abort();
          this.cards.delete(delivery.runId);
          return;
        }
        throw error;
      }
    }

    const resumed = card ? undefined : this.resumedCards.get(delivery.runId);
    if (resumed) {
      setInboundWebSocket(resumed.runStatus, inboundState);
      const terminal = isTerminalRunSnapshot(delivery.runSnapshot);
      if (terminal || !resumed.projectionReady) {
        await this.restorePersistedResult(delivery, resumed);
      }
      if (delivery.runSnapshot) {
        applyRunSnapshot(resumed.runStatus, delivery.runSnapshot);
        if (
          (delivery.runSnapshot.status === "running" ||
            delivery.runSnapshot.status === "waiting") &&
          delivery.runSnapshot.sessionActiveRunId !== delivery.runId
        ) {
          recordRunVerificationFailure(
            resumed.runStatus,
            "Run 与 Session activeRun 不一致",
          );
        }
      }
      const written = await this.writeResumedCard(delivery.runId, resumed);
      if (terminal && resumed.resultRecovery === "confirmed" && written) {
        await this.completeDeliveryForRun(delivery.runId);
      }
    }
  }

  private async restorePersistedResult(
    delivery: ChannelDeliveryRow,
    resumed: ResumedFeishuCard,
  ): Promise<void> {
    if (resumed.resultRecovery === "confirmed") return;
    if (!delivery.runId || !this.ingress.replayEvents) {
      this.logResultRecoveryFailure(delivery, "finite replay is unavailable");
      return;
    }
    try {
      const events = await this.ingress.replayEvents(delivery.sessionId, {
        afterSequence: delivery.acceptedSequence,
      });
      this.finishProjectionReplay(delivery.runId, resumed, events);
      if (!isTerminalRunSnapshot(delivery.runSnapshot)) return;
      const expectedTerminalState = delivery.runSnapshot?.status;
      const hasMatchingTerminalEvent = events.some((event) =>
        event.runId === delivery.runId
        && terminalStateForEvent(event.type) === expectedTerminalState
      );
      if (!hasMatchingTerminalEvent) {
        this.logResultRecoveryFailure(
          delivery,
          "matching terminal event is missing from finite replay",
        );
        return;
      }
      resumed.resultRecovery = "confirmed";
    } catch (error) {
      this.logResultRecoveryFailure(
        delivery,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  private finishProjectionReplay(runId: string, resumed: ResumedFeishuCard, events: ChannelSessionEvent[]): void {
    const ordered = [...events, ...resumed.pendingReplayEvents].sort((a, b) => a.sequence - b.sequence);
    resumed.pendingReplayEvents = [];
    resumed.projectionReady = true;
    for (const event of ordered) {
      this.applyRecoveredEvent(runId, resumed, event);
      const terminal = event.runId === runId ? terminalStateForEvent(event.type) : undefined;
      if (terminal) {
        finishFeishuRunStatus(resumed.runStatus, terminal);
        resumed.resultRecovery = "confirmed";
      }
    }
  }

  private applyRecoveredEvent(
    runId: string,
    resumed: ResumedFeishuCard,
    event: ChannelSessionEvent,
  ): void {
    if (
      event.runId !== runId
      || resumed.projectedSequences.has(event.sequence)
    ) return;
    if (!resumed.projectionReady) {
      resumed.pendingReplayEvents.push(event);
      return;
    }
    if (event.type === "AGENT_EVENT") {
      const agentEvent = event.payload.event as AgentEvent | undefined;
      if (!agentEvent) return;
      if (agentEvent.type === "error" && agentEvent.fatal) {
        this.fatalAgentErrorRuns.add(runId);
      }
      recordFeishuRunActivity(resumed.runStatus, agentEvent);
      resumed.projector.apply(agentEvent);
      resumed.projectedSequences.add(event.sequence);
      return;
    }
    if (event.type === "STEP_FAILED" && !this.fatalAgentErrorRuns.has(runId)) {
      resumed.projector.apply({
        type: "error",
        message: String(
          (event.payload as Record<string, unknown>)?.error ?? "Step failed",
        ),
      });
    }
    if (event.type === "STEP_FAILED") {
      resumed.projectedSequences.add(event.sequence);
    }
  }

  private logResultRecoveryFailure(
    delivery: ChannelDeliveryRow,
    message: string,
  ): void {
    this.host.log(JSON.stringify({
      event: "feishu_terminal_result_recovery_failed",
      channel: "feishu",
      sessionId: delivery.sessionId,
      runId: delivery.runId,
      turnId: delivery.turnId,
      message,
    }));
  }

  async setInboundWebSocketState(state: FeishuConnectionState): Promise<void> {
    await Promise.all(
      [...this.cards.values()].map((card) => card.setInboundWebSocketState(state)),
    );
    for (const resumed of this.resumedCards.values()) {
      setInboundWebSocket(resumed.runStatus, state);
      await this.writeResumedCard(undefined, resumed);
    }
  }

  private async setCoreEventStreamState(
    state: FeishuConnectionState,
  ): Promise<void> {
    await Promise.all(
      [...this.cards.values()].map((card) => card.setCoreEventStreamState(state)),
    );
    for (const resumed of this.resumedCards.values()) {
      setCoreEventStream(resumed.runStatus, state);
      await this.writeResumedCard(undefined, resumed);
    }
  }

  private recordPermanentCardFailure(
    runId: string | undefined,
    messageId: string,
    error: unknown,
  ): boolean {
    if (classifyFeishuCardWriteError(error) !== "permanent") return false;
    this.permanentlyInvalidCardIds.add(messageId);
    if (!this.loggedPermanentCardIds.has(messageId)) {
      this.loggedPermanentCardIds.add(messageId);
      this.host.log(JSON.stringify({
        event: "feishu_card_permanently_invalid",
        channel: "feishu",
        sessionId: this.sessionId,
        runId: runId ?? null,
        surfaceMessageId: messageId,
        errorClass: "permanent",
        message: error instanceof Error ? error.message : String(error),
      }));
    }
    return true;
  }

  private async writeResumedCard(
    runId: string | undefined,
    resumed: ResumedFeishuCard,
  ): Promise<boolean> {
    if (this.permanentlyInvalidCardIds.has(resumed.surfaceCardId)) return false;
    // Connection heartbeats must never replace an existing card with an empty projection.
    if (!resumed.projectionReady && resumed.resultRecovery !== "confirmed") return false;
    if (resumed.runStatus.state !== "running" && resumed.resultRecovery !== "confirmed") return false;
    try {
      await this.host.updateCard(
        resumed.surfaceCardId,
        this.resumedCardBody(resumed),
        resumed.surfaceMessageId,
      );
      setHttpWrite(resumed.runStatus, "healthy");
      return true;
    } catch (error) {
      if (this.recordPermanentCardFailure(
        runId,
        resumed.surfaceCardId,
        error,
      )) {
        setHttpWrite(resumed.runStatus, "unavailable");
        return false;
      }
      setHttpWrite(resumed.runStatus, "degraded");
      throw error;
    }
  }

  private resumedCardBody(
    resumed: ResumedFeishuCard,
  ): object {
    const status = renderFeishuRunStatus(resumed.runStatus);
    const snapshot = resumed.projector.snapshot();
    const agentText = resumed.runStatus.state === "running"
      ? snapshot.liveText
      : resumed.resultRecovery === "pending"
        ? "⏳ 结果恢复中"
        : snapshot.finalText;
    return runCardJson({
      answer: resumed.runStatus.state === "running" ? snapshot.result : agentText,
      progress: (resumed.runStatus.state === "running"
          ? [snapshot.thinking, snapshot.progress].filter(Boolean).join("\n\n") : ""),
      status,
      terminal: resumed.runStatus.state !== "running",
      recipientId: resumed.replyContext?.senderId,
    });
  }

  async openCardForRun(runId: string, turn: PendingTurn): Promise<void> {
    if (turn.replyContext?.deliveryMode === "group_post") {
      if (this.groupTurns.has(runId) || this.groupWrites.has(turn.turnId)) return;
      const processing = (async () => {
        const delivery = (await this.ingress.listDeliveries("feishu", undefined, turn.sourceMessageId))
          .find(item => item.turnId === turn.turnId && item.runId === runId);
        if (delivery && delivery.status !== "completed" && !delivery.surfaceMessageId && !this.abortController.signal.aborted) {
          await this.host.setGroupProcessing?.(turn, true);
        }
      })().catch(error => this.host.log(`飞书处理中表情设置失败：${String(error)}`));
      this.groupTurns.set(runId, { turn, processing });
      return;
    }
    if (this.cards.has(runId)) return;
    const card = new FeishuRunCard(
      this.host,
      turn.chatId,
      turn.sourceMessageId,
      runId,
      turn.showThinking,
      turn.replyContext,
      turn.preferences,
    );
    this.cards.set(runId, card);
    const owner = `feishu:${this.instanceId}:${runId}`;
    try {
      const claimed = await this.ingress.claimDelivery(turn.turnId, owner);
      if (!claimed) {
        this.cards.delete(runId);
        return;
      }
      await card.open();
      const cardId = card.cardMessageId;
      const cardInstanceId = card.cardInstanceId;
      if (!cardId || !cardInstanceId) {
        throw new Error(`card did not produce a message id for run ${runId}`);
      }
      const acked = await this.ingress.ackDelivery(
        turn.turnId,
        owner,
        cardId,
        cardInstanceId,
      );
      if (!acked) {
        throw new Error(`ack delivery failed for run ${runId}`);
      }
      this.deliveries.set(runId, { turnId: turn.turnId, owner });
    } catch (err) {
      this.cards.delete(runId);
      card.abort();
      throw err;
    }
  }

  private async run(): Promise<void> {
    while (!this.abortController.signal.aborted) {
      try {
        const pending = [...this.resumedCards.entries()].filter(([, card]) => !card.projectionReady);
        if (pending.length && this.ingress.replayEvents) {
          const history = await this.ingress.replayEvents(this.sessionId, { afterSequence: this.afterSequence });
          for (const [runId, card] of pending) {
            this.finishProjectionReplay(runId, card, history);
          }
        }
        await this.setCoreEventStreamState("connected").catch(() => {});
        for await (const event of this.ingress.events(this.sessionId, {
          afterSequence: this.afterSequence,
          signal: this.abortController.signal,
        })) {
          await this.handle(event);
          // 状态转换成功后才推进 cursor；失败会抛错并由外层按旧 cursor 重连重放。
          this.afterSequence = event.sequence;
        }
      } catch (err) {
        if (this.abortController.signal.aborted) return;
        await this.setCoreEventStreamState("reconnecting").catch(() => {});
        this.host.log(
          `session watcher 断线，按 sequence ${this.afterSequence} 重连：${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  }

  private async handle(event: ChannelSessionEvent): Promise<void> {
    if (event.type === "TURN_DISPATCHED" && event.runId && event.target) {
      const turn = this.pendingTurns.get(event.target);
      if (turn) {
        await this.openCardForRun(event.runId, turn);
        this.pendingTurns.delete(event.target);
      }
      return;
    }
    if (event.type === "AGENT_EVENT" && event.runId) {
      const card = this.cards.get(event.runId);
      const resumed = this.resumedCards.get(event.runId);
      const agentEvent = event.payload.event as AgentEvent | undefined;
      const group = this.groupTurns.get(event.runId)?.turn;
      if (group?.replyContext?.deliveryMode==="group_post" && group.replyContext.temporary && agentEvent?.type==="permission_request") {
        if (agentEvent.requestId) void this.host.trustedPermission?.(event.runId,agentEvent.requestId,agentEvent.title)
          .catch(()=>this.host.log("工具权限请求未确认送达，未批准。"));
      } else if (group && agentEvent?.type === "permission_request") {
        void this.host.sendMarkdown(group.chatId, `🔐 Agent 请求权限：**${escapeGroupPostMentions(agentEvent.title)}**`,
          group.sourceMessageId).catch(() => {});
      }
      if (agentEvent?.type === "error" && agentEvent.fatal && event.runId) {
        this.fatalAgentErrorRuns.add(event.runId);
      }
      if (resumed && agentEvent) {
        this.applyRecoveredEvent(event.runId, resumed, event);
      }
      if (card && agentEvent && agentEvent.type !== "done") {
        await card.onAgentEvent(agentEvent);
      }
      return;
    }
    if (event.type === "STEP_FAILED" && event.runId) {
      const message = String(
        (event.payload as Record<string, unknown>)?.error ?? "Step failed",
      );
      if (!this.fatalAgentErrorRuns.has(event.runId)) {
        const card = this.cards.get(event.runId);
        if (card) await card.onAgentEvent({ type: "error", message });
      }
      return;
    }
    const terminalState = terminalStateForEvent(event.type);
    if (terminalState && event.runId) {
      const group = this.groupTurns.get(event.runId)?.turn;
      if (group) {
        const delivery = (await this.ingress.listDeliveries("feishu", undefined, group.sourceMessageId))
          .find(item => item.turnId === group.turnId && item.runId === event.runId);
        if (!delivery) throw new Error("群回复交付记录尚未就绪");
        if (delivery.surfaceCardId) {
          this.groupTurns.delete(event.runId);
          // The normal recovery pass updates the existing CardKit reply.
          return;
        }
        await this.finishGroupDelivery(delivery, group);
        return;
      }
      const card = this.cards.get(event.runId);
      if (card) {
        try {
          await card.finalize(terminalState);
          this.cards.delete(event.runId);
        } catch (error) {
          const messageId = card.cardMessageId;
          if (messageId && this.recordPermanentCardFailure(
            event.runId,
            messageId,
            error,
          )) {
            card.abort();
            this.cards.delete(event.runId);
            return;
          }
          throw error;
        }
      }
      const resumed = this.resumedCards.get(event.runId);
      if (resumed) {
        if (!resumed.projectionReady) {
          resumed.pendingReplayEvents.push(event);
          if (this.ingress.replayEvents) return;
          // Legacy ingress replays its ordered event stream through the terminal event.
          this.finishProjectionReplay(event.runId, resumed, []);
        }
        resumed.resultRecovery = "confirmed";
        finishFeishuRunStatus(resumed.runStatus, terminalState);
        const written = await this.writeResumedCard(event.runId, resumed);
        if (!written) return;
      }
      await this.completeDeliveryForRun(event.runId);
    }
  }

  private async finishGroupDelivery(delivery: ChannelDeliveryRow, turn: PendingTurn): Promise<void> {
    const existing = this.groupWrites.get(turn.turnId);
    if (existing) return existing;
    const job = (async () => {
      const runId = delivery.runId!;
      if (delivery.status === "completed") {
        this.groupTurns.delete(runId);
        return;
      }
      await this.groupTurns.get(runId)?.processing;
      let owner = this.deliveries.get(runId)?.owner ?? delivery.claimOwner;
      if (!delivery.surfaceMessageId) {
        if (!this.ingress.replayEvents || !this.host.sendGroupResult) throw new Error("群回复交付入口不可用");
        const events = (await this.ingress.replayEvents(delivery.sessionId, { afterSequence: delivery.acceptedSequence }))
          .filter(event => event.runId === runId);
        const terminal = events.find(event => terminalStateForEvent(event.type));
        if (!terminal) throw new Error("群回复等待终态事件落盘");
        const state = terminalStateForEvent(terminal.type)!;
        const projector = createChannelStreamProjector({ showThinking: false });
        let fatal = false;
        let hasModelResult = false;
        for (const event of events) {
          if (event.sequence > terminal.sequence) break;
          if (event.type === "AGENT_EVENT" && event.payload.event) {
            const activity = event.payload.event as AgentEvent;
            if (activity.type === "error" && activity.fatal) fatal = true;
            if (activity.type === "text_delta" && activity.phase !== "commentary" && activity.text.trim()) hasModelResult = true;
            projector.apply(activity);
          } else if (event.type === "STEP_FAILED" && !fatal) {
            projector.apply({ type: "error", message: String(event.payload.error ?? "任务步骤失败") });
          }
        }
        if (!this.deliveries.has(runId)) {
          owner = `feishu:${this.instanceId}:${runId}`;
          if (!await this.ingress.claimDelivery(turn.turnId, owner)) return;
          this.deliveries.set(runId, { turnId: turn.turnId, owner });
        }
        const text = projector.snapshot().finalText.trim();
        const status = state === "failed" ? "任务执行失败。" : state === "cancelled" ? "任务已取消。"
          : state === "interrupted" ? "任务已中断。" : "";
        const messageId = await this.host.sendGroupResult(delivery, [status, text].filter(Boolean).join("\n\n") || "任务已完成，本次没有输出。", hasModelResult);
        if (!await this.ingress.ackDelivery(turn.turnId, owner!, messageId)) throw new Error("群回复回执未能落盘");
      }
      if (turn.replyContext?.deliveryMode === "group_post") {
        try {
          await this.host.setGroupProcessing?.(turn, false);
        } catch (error) {
          this.host.log(`飞书处理中表情清理失败：${String(error)}`);
        }
      }
      if (!owner || !await this.ingress.completeDelivery(turn.turnId, owner)) throw new Error("群回复交付未能完成");
      this.deliveries.delete(runId);
      this.groupTurns.delete(runId);
    })();
    this.groupWrites.set(turn.turnId, job);
    try { await job; }
    finally { this.groupWrites.delete(turn.turnId); }
  }

  private async completeDeliveryForRun(runId: string): Promise<void> {
    const delivery = this.deliveries.get(runId);
    if (!delivery) return;
    const completed = await this.ingress.completeDelivery(
      delivery.turnId,
      delivery.owner,
    );
    if (!completed) {
      throw new Error(`complete delivery returned false for run ${runId}`);
    }
    this.deliveries.delete(runId);
    this.resumedCards.delete(runId);
  }

  abort(): void {
    this.abortController.abort();
    for (const card of this.cards.values()) card.abort();
    this.cards.clear();
    this.resumedCards.clear();
    this.pendingTurns.clear();
    this.groupTurns.clear();
  }
}
