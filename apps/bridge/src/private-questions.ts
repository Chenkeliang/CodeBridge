import { randomUUID } from "node:crypto";
import type { FeishuBridge } from "@codebridge/channel-feishu";
import type { SqliteEventStore } from "@codebridge/work-items";
import type { Hono } from "hono";

type Channel = Pick<FeishuBridge, "canAsk" | "sendCaseChoices" | "updateProposalCards">;
type Click = { actor: string; chatId: string; messageId: string; value: unknown };
const label = (value: unknown, max: number): value is string =>
  typeof value === "string" && !!value.trim() && value.length <= max &&
  !/[\x00-\x1f]|密码|密钥|验证码|口令|password|secret|token|审批|授权|批准|确认执行/i.test(value);

/** Ephemeral selections are information only. They never enter approval or grant handlers. */
export class PrivateQuestions {
  private readonly pending = new Map<string, (event?: Click) => void>();
  private readonly busy = new Set<string>();
  constructor(
    private readonly store: Pick<SqliteEventStore, "getTurn" | "getRun" | "getTurnDelivery">,
    private readonly channel: () => Channel | undefined,
  ) {}

  handle(event: Click) {
    const value = event.value as { kind?: unknown; token?: unknown } | null;
    if (value?.kind !== "question") return false;
    if (typeof value.token === "string") this.pending.get(value.token)?.(event);
    return true;
  }

  cancelAll() {
    for (const finish of new Set(this.pending.values())) finish();
  }

  mount(app: Hono) {
    // The Bridge bearer middleware also applies to this route.
    app.post("/v1/agent-question", async c => {
      const input = await c.req.json().catch(() => null);
      const { runId, question, choices } = input ?? {};
      if (typeof runId !== "string" || !label(question, 240) || !Array.isArray(choices) ||
          choices.length < 2 || choices.length > 4 || !choices.every(x => label(x, 36)) ||
          new Set(choices.map(x => x.trim())).size !== choices.length) return c.json({ error: "仅限偏好选择，请提供问题及 2–4 个不同选项" }, 400);
      const run = this.store.getRun(runId);
      const turn = run?.turnId ? this.store.getTurn(run.turnId) : undefined;
      const source = turn && this.store.getTurnDelivery(turn.turnId);
      const actor = turn?.message.actorRef;
      const channel = this.channel();
      if (!channel || !source || !turn || !run || run.sessionId !== source.sessionId ||
          turn.sessionId !== run.sessionId || source.runId !== runId || turn.dispatchedRunId !== runId ||
          source.channel !== "feishu" || actor?.channel !== "feishu" || turn.message.replyContext)
        return c.json({ error: "仅支持当前所有者私聊" }, 403);
      const chat = source.conversationId.split("|")[0]!;
      const active = () => this.channel() === channel && this.store.getRun(runId)?.status === "running" &&
        channel.canAsk(source.replyToMessageId, actor.id, chat);
      if (!active()) return c.json({ error: "问答不可用" }, 403);
      if (this.busy.has(runId)) return c.json({ error: "已有待回答的问题" }, 409);
      this.busy.add(runId);
      const deadline = Date.now() + 120_000;
      const buttons = [...choices, "暂不选择"].map(text => ({label: text, value: {kind:"question" as const, token:randomUUID()}}));
      try {
        const sent = await channel.sendCaseChoices(actor.id, question, buttons,
          {kind:"choice", deadline, hint:"仅补充信息，不批准任何操作"});
        if (sent.chatId !== chat || !active()) {
          await channel.updateProposalCards([sent.messageId], "已取消或已过期");
          return c.json({error:"问答已失效"}, 409);
        }
        const selected = await new Promise<number>(resolve => {
          const finish = (event?: Click) => {
            if (event && (event.messageId !== sent.messageId || event.chatId !== chat || event.actor !== actor.id)) return;
            const token = (event?.value as {token?:string})?.token;
            const index = event && Date.now() < deadline && active() ? buttons.findIndex(b => b.value.token === token) : -1;
            clearInterval(timer);
            for (const b of buttons) this.pending.delete(b.value.token);
            resolve(index);
          };
          const timer = setInterval(() => {
            if (Date.now() >= deadline || c.req.raw.signal.aborted || !active()) finish();
          }, 1000);
          timer.unref();
          for (const b of buttons) this.pending.set(b.value.token, finish);
        });
        const answer = choices[selected] ?? null;
        void channel.updateProposalCards([sent.messageId], answer ? "已选择：" + answer + "（仅供参考）" : "已取消或已过期")
          .catch(() => console.warn("私聊问答结果未能刷新"));
        return c.json({ answer, approved: false, purpose: "clarification_only" });
      } catch {
        return c.json({ error: "问答未确认送达，请用文字追问，不能视为已授权" }, 502);
      } finally { this.busy.delete(runId); }
    });
  }
}
