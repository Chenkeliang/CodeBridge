import { memo, useEffect, useId, useRef, useState } from "react";
import { PixelMark } from "./pixel-mark";
import { Check, Copy, ChevronDown, LoaderCircle } from "@/components/icons";
import { LiveElapsed, Markdown, WorkMarkdown } from "@/components/conversation";
import { Button } from "@/components/ui/button";
import { RuntimeApprovalCard, type RuntimeApprovalAction, type RuntimeApprovalStatus } from "@/components/runtime-approval-card";
import { formatElapsed } from "@/components/workbench-shared";
import type { AgentProfile, TimelineBlockView, TimelineSegmentView, TimelineTurnView } from "@/lib/types";
import { cn } from "@/lib/utils";

export function SessionTimeline(props: {
  agent?: AgentProfile | null;
  activeRunId: string | null;
  turns: TimelineTurnView[];
  hasEarlier: boolean;
  loadingEarlier: boolean;
  onLoadEarlier: () => void;
  loadingBlockId: string | null;
  onLoadSegments: (blockId: string, after: number) => void;
  resolvingApprovalId?: string | null;
  approvalStatusOverrides?: Record<string, RuntimeApprovalStatus>;
  onResolveApproval?: (action: RuntimeApprovalAction, approve: boolean) => void;
}) {
  const timelineRoot = useRef<HTMLDivElement | null>(null);
  const seenSegmentIds = useRef<Set<string> | null>(null);

  let activeAssistantSegmentId: string | null = null;
  for (const turn of props.turns) {
    if (turn.run_id !== props.activeRunId) continue;
    for (const block of turn.blocks) {
      if (block.kind !== "assistant") continue;
      for (const segment of block.segments) {
        if (!segment.sealed) activeAssistantSegmentId = segment.segment_id;
      }
    }
  }

  useEffect(() => {
    const currentSegmentIds = props.turns.flatMap((turn) =>
      turn.blocks.flatMap((block) => block.segments.map((segment) => segment.segment_id)),
    );
    if (seenSegmentIds.current === null) {
      seenSegmentIds.current = new Set(currentSegmentIds);
      return;
    }
    const newlyLiveAssistantSegments = new Set(
      props.turns.flatMap((turn) =>
        turn.run_id === props.activeRunId
          ? turn.blocks.flatMap((block) =>
            block.kind === "assistant"
              ? block.segments
                .filter((segment) => !segment.sealed && !seenSegmentIds.current?.has(segment.segment_id))
                .map((segment) => segment.segment_id)
              : [],
          )
          : [],
      ),
    );
    timelineRoot.current?.querySelectorAll<HTMLElement>("[data-segment-id]").forEach((node) => {
      if (node.dataset.segmentId && newlyLiveAssistantSegments.has(node.dataset.segmentId)) {
        node.classList.add("assistant-reveal");
      }
    });
    for (const segmentId of currentSegmentIds) seenSegmentIds.current.add(segmentId);
  }, [props.activeRunId, props.turns]);

  return <div className="grid gap-6" ref={timelineRoot}>
    {props.hasEarlier && <Button className="mx-auto" data-load-earlier disabled={props.loadingEarlier} onClick={props.onLoadEarlier} size="sm" variant="ghost">
      {props.loadingEarlier ? "正在加载…" : "加载更早对话"}
    </Button>}
    {props.turns.map((turn) => {
      const liveBlockId = liveProcessBlockId(turn, props.activeRunId);
      return <article className="grid gap-4" data-timeline-turn={turn.turn_id} key={turn.turn_id}>
        {groupProcessBlocks(turn.blocks).map((item) => item.kind === "group"
          ? <ProcessBlock
              blocks={item.blocks}
              key={item.blocks.map((block) => block.block_id).join(":")}
              liveBlockId={liveBlockId}
              loadingBlockId={props.loadingBlockId}
              onLoadSegments={props.onLoadSegments}
            />
          : <TimelineBlock
              agent={props.agent}
              activeAssistantSegmentId={item.block.kind === "assistant" ? activeAssistantSegmentId : null}
              block={item.block}
              isLive={liveBlockId === item.block.block_id}
              key={item.block.block_id}
              loading={props.loadingBlockId === item.block.block_id}
              onLoadSegments={props.onLoadSegments}
              onResolveApproval={props.onResolveApproval}
              resolvingApprovalId={props.resolvingApprovalId ?? null}
              approvalStatusOverrides={props.approvalStatusOverrides ?? {}}
              runId={turn.run_id}
            />)}
        {turn.status === "cancelled" && <p className="text-xs text-muted">本轮已停止</p>}
        {turn.status === "interrupted" && <p className="text-xs text-muted">本轮意外中断，请核实执行结果</p>}
      </article>;
    })}
  </div>;
}

function CopyReply({ block }: { block: TimelineBlockView }) {
  const [feedback, setFeedback] = useState("");
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(""), 1800);
    return () => clearTimeout(timer);
  }, [feedback]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(block.segments.map(s => s.content).join(""));
      setFeedback("已复制");
    } catch { setFeedback("复制失败，请选取文字复制"); }
  }
  const label = block.next_segment_cursor === null ? "复制回复" : "复制已加载部分";
  return <button className="cb-copy" aria-label={label} type="button" title={label} onClick={()=>void copy()}>
    {feedback === "已复制" ? <Check size={14}/> : <Copy size={14}/>}
    <span role="status">{feedback || label}</span>
  </button>;
}

const TimelineBlock = memo(function TimelineBlock(props: {
  agent?: AgentProfile | null;
  activeAssistantSegmentId: string | null;
  block: TimelineBlockView;
  isLive: boolean;
  loading: boolean;
  onLoadSegments: (blockId: string, after: number) => void;
  runId: string;
  resolvingApprovalId: string | null;
  approvalStatusOverrides: Record<string, RuntimeApprovalStatus>;
  onResolveApproval?: (action: RuntimeApprovalAction, approve: boolean) => void;
}) {
  const { block } = props;
  if (isEmptyProcessBlock(block) && !props.isLive) return null;
  const more = block.next_segment_cursor !== null && !props.isLive && <Button disabled={props.loading} onClick={() => props.onLoadSegments(block.block_id, block.next_segment_cursor!)} size="sm" variant="ghost">
    {props.loading ? "正在加载…" : "加载更多输出"}
  </Button>;
  if (block.kind === "user_message") {
    return <div className="cb-user grid justify-items-end gap-2"><span className="font-brand text-xs uppercase tracking-[0.1em] text-muted">你</span><div className="max-w-[72%] rounded-xl bg-accent-soft px-3.5 py-3 text-sm leading-6 text-ink"><Markdown content={block.segments.map((segment) => segment.content).join("")} /></div>{more}</div>;
  }
  if (block.kind === "assistant") {
    return <div className="cb-reply grid gap-2">
      <header className="cb-reply-head">
        <span className="cb-header-avatar"><PixelMark className="size-8"/></span>
        <span>{props.agent?.display_name ?? "Agent"}</span>
        {blockStartedAt(block) && <time dateTime={blockStartedAt(block)!}>{new Date(blockStartedAt(block)!).toLocaleTimeString("zh-CN",{hour:"2-digit", minute:"2-digit"})}</time>}
        {props.activeAssistantSegmentId ? <i aria-label="正在生成" className="cb-typing"/> : <CopyReply block={block}/>}
      </header>
      <div className="cb-answer">
        {block.segments.map((segment) => <TimelineSegment
          key={segment.segment_id}
          segment={segment}
          streamingCaret={segment.segment_id === props.activeAssistantSegmentId}
        />)}
      </div>
      {more}
    </div>;
  }
  if (block.kind === "approval") {
    const approvalId = typeof block.metadata.approval_id === "string"
      ? block.metadata.approval_id
      : null;
    return <RuntimeApprovalCard
      block={block}
      busy={approvalId !== null && approvalId === props.resolvingApprovalId}
      effectiveStatus={approvalId ? props.approvalStatusOverrides[approvalId] : undefined}
      onResolve={props.onResolveApproval}
      runId={props.runId}
    />;
  }
  return <ProcessBlock
    blocks={[block]}
    liveBlockId={props.isLive ? block.block_id : null}
    loadingBlockId={props.loading ? block.block_id : null}
    onLoadSegments={props.onLoadSegments}
  />;
});


/** The waveform only indicates live activity. It never estimates a completion percentage. */
function SignalWave() {
  const id = useId();
  return <svg aria-hidden="true" className="cb-signal-wave" viewBox="0 0 120 44">
    <defs>
      <pattern id={id+"-dots"} width="2.4" height="2.4" patternUnits="userSpaceOnUse">
        <circle cx="1.2" cy="1.2" r=".76" fill="white"/>
      </pattern>
      <mask id={id+"-mask"}><rect width="120" height="44" fill={`url(#${id}-dots)`}/></mask>
      <linearGradient id={id+"-ink"}>
        <stop stopColor="var(--cb-signal)" stopOpacity=".25"/>
        <stop offset=".38" stopColor="var(--cb-signal)"/>
        <stop offset=".75" stopColor="var(--cb-peach)"/>
        <stop offset="1" stopColor="var(--cb-peach)" stopOpacity=".16"/>
      </linearGradient>
    </defs>
    <g mask={`url(#${id}-mask)`} fill={`url(#${id}-ink)`}>
      <path d="M0 18Q12 38 38 12T76 12T120 19V36Q94 17 68 33T31 28T0 34Z"/>
      <path opacity=".62" d="M0 28Q13 13 38 24T84 17T120 15V27Q98 16 75 33T32 35T0 40Z"/>
    </g>
  </svg>;
}

function ProcessBlock(props: {
  blocks: TimelineBlockView[];
  liveBlockId: string | null;
  loadingBlockId: string | null;
  onLoadSegments: (blockId: string, after: number) => void;
}) {
  const [liveFallbackStart] = useState(() => new Date().toISOString());
  const visible = props.blocks.filter((block) =>
    !isEmptyProcessBlock(block) || block.block_id === props.liveBlockId
  );
  if (visible.length === 0) return null;
  const isLive = visible.some((block) => block.block_id === props.liveBlockId);
  const hasThought = visible.some((block) => block.kind === "thought");
  const startedAt = earliestTimestamp(visible.map(blockStartedAt));
  const endedAt = visible.every((block) => blockEndedAt(block))
    ? latestTimestamp(visible.map(blockEndedAt))
    : null;
  const elapsedStart = startedAt ?? (isLive ? liveFallbackStart : null);
  const completedElapsed = !isLive && startedAt && endedAt
    ? formatElapsed(startedAt, endedAt)
    : null;
  const live = visible.find(b=>b.block_id===props.liveBlockId);
  const label = [live?.metadata.title, live?.metadata.tool_name, live?.metadata.name]
    .find(value => typeof value === "string" && value.trim());
  const activity = typeof label === "string" && label.trim() ? label :
    live?.kind === "thought" ? "正在推理" : live?.kind === "tool" ? "正在调用工具" : "正在处理";
  const tools = visible.filter(b=>b.kind==="tool");
  const repeatedError = visible[0]?.kind === "error" && visible.length > 1;
  return <details
    data-live={isLive || undefined}
    open={hasThought || isLive || visible.some((block) => block.kind === "error") || undefined}
    className="cb-process group min-w-0 border-t border-line"
  >
    <summary className="flex cursor-pointer list-none items-center gap-2 py-3 text-xs text-muted">
      {isLive && <SignalWave/>}
      <span className="cb-phase">
        {isLive ? <><strong>{activity}</strong><small><LoaderCircle className="size-3 animate-spin"/>工作中
          {!!tools.length && " · " + tools.length + " 次工具调用"}</small></>
          : repeatedError ? `同一错误出现 ${visible.length} 次`
          : tools.length ? `${tools.length} 次工具调用${completedElapsed ? " · " + completedElapsed : ""}`
          : completedElapsed ? `耗时 ${completedElapsed}` : blockLabel(visible[0]!.kind)}
      </span>
      {isLive && elapsedStart && <LiveElapsed startedAt={elapsedStart} />}
      <ChevronDown className="size-3.5 transition-transform group-open:rotate-180" />
    </summary>
    <div className="grid gap-2 pb-4">
      {(repeatedError ? visible.slice(-1) : visible).map((block) => {
        const more = block.next_segment_cursor !== null && block.block_id !== props.liveBlockId && (
          <Button
            disabled={props.loadingBlockId === block.block_id}
            onClick={() => props.onLoadSegments(block.block_id, block.next_segment_cursor!)}
            size="sm"
            variant="ghost"
          >
            {props.loadingBlockId === block.block_id ? "正在加载…" : "加载更多输出"}
          </Button>
        );
        if (block.segments.length === 0 && block.kind !== "tool") return more || null;
        const toolName = [block.metadata.name, block.metadata.tool_name, block.metadata.title]
          .find(value => typeof value === "string" && value.trim());
        const roundElapsed = blockStartedAt(block) && blockEndedAt(block)
          ? formatElapsed(blockStartedAt(block)!, blockEndedAt(block)!)
          : null;
        return <div className="grid gap-2" key={block.block_id}>
          <div
            className={cn(
              "rounded-md border border-line bg-surface-tint px-3 py-2",
              block.kind === "error" ? "text-danger" : "text-ink-soft",
            )}
          >
            {block.kind === "tool" && <p className="text-xs font-mono">
              {typeof toolName === "string" ? toolName : "工具调用"}
              {block.status === "failed" ? " · 失败" : block.status === "running" ? " · 进行中" : ""}
            </p>}
            {block.kind === "thought" && (
              <p className="mb-1 font-brand text-xs font-normal uppercase tracking-[0.1em] text-warning">
                {roundElapsed ? `推理 ${roundElapsed}` : "推理"}
              </p>
            )}
            {block.segments.map((segment) => (
              <TimelineSegment key={segment.segment_id} segment={segment} tone="work" />
            ))}
          </div>
          {more}
        </div>;
      })}
    </div>
  </details>;
}

function groupProcessBlocks(blocks: TimelineBlockView[]): Array<
  { kind: "group"; blocks: TimelineBlockView[] } | { kind: "single"; block: TimelineBlockView }
> {
  const items: Array<
    { kind: "group"; blocks: TimelineBlockView[] } | { kind: "single"; block: TimelineBlockView }
  > = [];
  for (const block of blocks) {
    const previous = items.at(-1);
    if (block.kind === "error" && block.segments.length && block.next_segment_cursor === null) {
      const last = previous?.kind === "group" ? previous.blocks.at(-1) : null;
      if (previous?.kind === "group" && last?.kind === "error" &&
          last.segments.map(s=>s.content).join("") === block.segments.map(s=>s.content).join("")) {
        previous.blocks.push(block);
      } else items.push({ kind: "group", blocks: [block] });
      continue;
    }
    if (!isProcessKind(block.kind)) {
      items.push({ kind: "single", block });
      continue;
    }
    if (previous?.kind === "group" && previous.blocks[0]?.kind !== "error") previous.blocks.push(block);
    else items.push({ kind: "group", blocks: [block] });
  }
  return items;
}

function earliestTimestamp(values: Array<string | null>): string | null {
  const stamps = values.filter((value): value is string => Boolean(value));
  if (!stamps.length) return null;
  return stamps.reduce((earliest, value) => value < earliest ? value : earliest);
}

function latestTimestamp(values: Array<string | null>): string | null {
  const stamps = values.filter((value): value is string => Boolean(value));
  if (!stamps.length) return null;
  return stamps.reduce((latest, value) => value > latest ? value : latest);
}

function liveProcessBlockId(turn: TimelineTurnView, activeRunId: string | null): string | null {
  if (!activeRunId || turn.run_id !== activeRunId) return null;
  const running = turn.blocks.filter((block) =>
    isProcessKind(block.kind) && block.status === "running"
  );
  const streaming = running.find((block) =>
    block.segments.some((segment) => !segment.sealed && segment.content)
  );
  if (streaming) return streaming.block_id;
  const thought = running.find((block) => block.kind === "thought");
  if (thought) return thought.block_id;
  const work = running.find((block) =>
    block.kind === "work" && block.segments.some((segment) => segment.content)
  );
  if (work) return work.block_id;
  const tool = running.find((block) => block.kind === "tool");
  if (tool) return tool.block_id;
  return running[0]?.block_id ?? null;
}

function isProcessKind(kind: TimelineBlockView["kind"]): boolean {
  return kind === "thought" || kind === "work" || kind === "tool";
}

function isEmptyProcessBlock(block: TimelineBlockView): boolean {
  return block.kind !== "tool" && isProcessKind(block.kind) && block.segments.every((segment) => !segment.content);
}

function blockTimestamp(block: TimelineBlockView, key: "started_at" | "ended_at"): string | null {
  const value = block.metadata[key];
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}

function blockStartedAt(block: TimelineBlockView): string | null {
  return blockTimestamp(block, "started_at");
}

function blockEndedAt(block: TimelineBlockView): string | null {
  return blockTimestamp(block, "ended_at");
}

export const TimelineSegment = memo(
  function TimelineSegment({ segment, streamingCaret = false, tone = "answer" }: {
    segment: TimelineSegmentView;
    streamingCaret?: boolean;
    tone?: "answer" | "work";
  }) {
    return <div
      data-active-segment={segment.sealed ? undefined : true}
      data-segment-id={segment.segment_id}
      data-streaming-caret={streamingCaret ? true : undefined}
    >
      {tone === "work"
        ? <WorkMarkdown content={segment.content} />
        : <Markdown content={segment.content} />}
    </div>;
  },
  (previous, next) =>
    previous.streamingCaret === next.streamingCaret
    && previous.tone === next.tone
    && previous.segment.segment_id === next.segment.segment_id
    && previous.segment.content === next.segment.content
    && previous.segment.sealed === next.segment.sealed,
);

function blockLabel(kind: TimelineBlockView["kind"]): string {
  switch (kind) {
    case "user_message": return "消息";
    case "assistant": return "回复";
    case "thought": return "推理";
    case "work": return "工作过程";
    case "tool": return "工具调用";
    case "approval": return "等待批准";
    case "error": return "错误";
    default: return "历史记录";
  }
}
