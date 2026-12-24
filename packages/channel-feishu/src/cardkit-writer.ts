import { createHash, randomUUID } from "node:crypto";
import type { LarkChannel } from "@larksuiteoapi/node-sdk";
import { fromMarkdown } from "mdast-util-from-markdown";

export interface RunCardParts {
  answer: string;
  progress: string;
  status: string;
  terminal: boolean;
  recipientId?: string;
}

type Element = { tag: "markdown"; element_id: string; content: string };
type CardNotice = { recipients: string[]; text: string };
export interface RunCardJson {
  /** Local delivery metadata; never part of the CardKit DSL. */
  overflowText?: string;
  schema: "2.0";
  config: { streaming_mode: boolean; summary: { content: string }; update_multi: true };
  body: { elements: Element[] };
}

function preview(text: string, budget: number): string {
  if (Buffer.byteLength(JSON.stringify(text)) <= budget) return text;
  let result = "";
  let bytes = 2;
  for (const character of text) {
    bytes += Buffer.byteLength(JSON.stringify(character)) - 2;
    if (bytes > budget) break;
    result += character;
  }
  return result;
}

function cardMarkdown(text: string): string {
  if (!text.includes("![")) return text;
  const nodes = [...fromMarkdown(text).children];
  for (const node of nodes) {
    if ("children" in node) nodes.push(...node.children);
  }
  const definitions = new Map<string, string>();
  for (const node of nodes) {
    if (node.type === "definition" && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    }
  }
  const replacements = nodes.flatMap((node) => {
    if (node.type !== "image" && node.type !== "imageReference") return [];
    const url = node.type === "image" ? node.url : definitions.get(node.identifier);
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (!url || /^img_[\w-]+$/.test(url) || start === undefined || end === undefined) return [];
    // CardKit image destinations must be uploaded image keys, not filesystem paths or URLs.
    // Keep the reference readable without uploading arbitrary Agent-produced destinations.
    const content = `${node.alt || "图片"}（图片地址：${url}）`.replace(/[\\`*_[\]<>!]/g, "\\$&");
    return [{ start, end, content }];
  });
  for (const { start, end, content } of replacements.sort((a, b) => b.start - a.start)) {
    text = text.slice(0, start) + content + text.slice(end);
  }
  return text;
}

export function runCardJson(parts: RunCardParts): RunCardJson {
  const fullAnswer = cardMarkdown(parts.answer);
  const fullProgress = cardMarkdown(parts.progress);
  const answer = preview(fullAnswer, 18_000);
  const progress = preview(fullProgress, 6_000);
  const overflow = answer !== fullAnswer || progress !== fullProgress;
  const status = preview(parts.status, 2_000).replace(/^本轮回复已结束 · 用时 [^\n<>]+/u,
    line => "<font color='grey'>" + line + "</font>");
  return {
    ...(overflow ? { overflowText: [parts.answer, parts.progress].filter(Boolean).join("\n\n---\n\n") } : {}),
    schema: "2.0",
    config: {
      streaming_mode: !parts.terminal,
      update_multi: true,
      summary: { content: parts.status.split("\n")[0] || "任务进度" },
    },
    body: { elements: [
      ...(parts.recipientId ? [{ tag: "markdown" as const, element_id: "recipient", content: `<at id="${parts.recipientId}"></at>` }] : []),
      { tag: "markdown", element_id: "answer", content: answer || " " },
      { tag: "markdown", element_id: "progress", content: (progress + (overflow ? "\n\n正文较长，完成后以 Markdown 文件交付完整结果。" : "")) || " " },
      { tag: "markdown", element_id: "status", content: status || " " },
    ] },
  };
}

/** One owner and FIFO per entity, shared by live updates and recovery. */
export class CardKitWriter {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly confirmed = new Map<string, RunCardJson>();
  private readonly writtenAt = new Map<string, number>();

  constructor(
    private readonly channel: LarkChannel,
    private readonly nextSequence: (cardId: string) => number,
    private readonly receipts?: {
      read(): Record<string, string>;
      update(mutator: (values: Record<string, string>) => Record<string, string>): unknown;
    },
  ) {}

  write(cardId: string, card: object, replyTo?: string): Promise<void> {
    // Freeze a queued snapshot: callers may continue projecting Agent events.
    const snapshot = JSON.parse(JSON.stringify(card)) as RunCardJson;
    return this.enqueue(cardId, async () => {
      const notice = this.receipts?.read()[`notice:${cardId}`];
      const { overflowText, ...dsl } = this.withContext(cardId, this.withNotice(snapshot, notice ? JSON.parse(notice) as CardNotice : undefined));
      if (overflowText && !dsl.config.streaming_mode) await this.deliverOverflow(cardId, replyTo, overflowText);
      await this.writeSnapshot(cardId, dsl);
    });
  }

  private enqueue(cardId: string, write: () => Promise<void>): Promise<void> {
    const task = (this.queues.get(cardId) ?? Promise.resolve()).catch(() => {}).then(write);
    this.queues.set(cardId, task);
    void task.finally(() => {
      if (this.queues.get(cardId) === task) this.queues.delete(cardId);
    }).catch(() => {});
    return task;
  }

  private withNotice(card: RunCardJson, notice?: CardNotice): RunCardJson {
    if (!notice) return card;
    return { ...card, body: { ...card.body, elements: [
      { tag: "markdown", element_id: "recipient", content: notice.recipients.map((id) => `<at id="${id}"></at>`).join(" ") || " " },
      ...(notice.recipients.length ? [] : [{ tag: "markdown" as const, element_id: "notice", content: notice.text || " " }]),
      ...card.body.elements.filter((element) => element.element_id !== "recipient" && element.element_id !== "notice"),
    ] } };
  }

  private withContext(cardId: string, card: RunCardJson): RunCardJson {
    const text = this.receipts?.read()[`context:${cardId}`];
    if (!text) return card;
    return { ...card, body: { ...card.body, elements: [
      ...card.body.elements.filter(element => element.element_id !== "closure_scope"),
      ...(text ? [{ tag: "markdown" as const, element_id: "closure_scope", content: text }] : []),
    ] } };
  }

  /** A complete backend-owned scope block, independent from mentions and the Agent answer. */
  async setContext(cardId: string, messageId: string, text: string, isCurrent: () => boolean): Promise<void> {
    if (!this.receipts) throw new Error("Card context needs durable receipts");
    await this.enqueue(cardId, async () => {
      if (!isCurrent()) throw new Error("Card context superseded");
      let card = this.confirmed.get(cardId);
      if (!card) {
        const response = await this.channel.rawClient.im.v1.message.get({ path: { message_id: messageId }, params: { card_msg_content_type: "user_card_content" } });
        if (response.code !== 0) throw new Error("Card context read failed");
        card = JSON.parse(response.data?.items?.find(item => item.message_id === messageId)?.body?.content ?? "null") as RunCardJson;
      }
      if (card?.schema !== "2.0" || !card.body?.elements?.some(element => element.element_id === "answer")) throw new Error("Run reply card not ready");
      const snapshot = { ...card, body: { ...card.body, elements: [
        ...card.body.elements.filter(element => element.element_id !== "closure_scope"),
        { tag: "markdown" as const, element_id: "closure_scope", content: text },
      ] } };
      await this.writeSnapshot(cardId, snapshot, isCurrent);
      // A scope receipt is separate from the Run's terminal delivery ACK.
      if (!isCurrent()) throw new Error("Card context superseded after write");
      this.receipts!.update(all => ({ ...all, [`context:${cardId}`]: text }));
    });
  }

  /** Update the Run's existing reply, sharing the same FIFO as streaming and recovery. */
  async notify(cardId: string, messageId: string, recipientIds: string[], text: string, isCurrent = () => true): Promise<void> {
    if (!this.receipts) throw new Error("Card notification needs durable receipts");
    const recipients = [...new Set(recipientIds)];
    if (recipients.some((id) => !/^ou_[A-Za-z0-9_]+$/.test(id))) throw new Error("Invalid card notification recipient");
    const content = cardMarkdown(text).replace(/<\/?at\b[^>]*>/giu, "");
    const notice = { recipients, text: content };
    await this.enqueue(cardId, async () => {
      if (!isCurrent()) return;
      try {
        let card = this.confirmed.get(cardId);
        if (!card) {
          const response = await this.channel.rawClient.im.v1.message.get({
            path: { message_id: messageId }, params: { card_msg_content_type: "user_card_content" },
          });
          if (!isCurrent()) return;
          if (response.code !== 0) throw new Error(`Card notification read failed (${response.code})`);
          const message = response.data?.items?.find((item) => item.message_id === messageId);
          card = JSON.parse(message?.body?.content ?? "null") as RunCardJson | undefined;
          if (card?.schema !== "2.0" || !card.body?.elements?.some((element) => element.element_id === "answer")) {
            throw new Error("Run reply card content unavailable; notification remains pending");
          }
        }
        await this.writeSnapshot(cardId, this.withContext(cardId, this.withNotice(card, notice)), isCurrent);
        // Persist only acknowledged delivery: ordinary stream writes must never send a pending notice.
        if (isCurrent()) this.receipts!.update((all) => ({ ...all, [`notice:${cardId}`]: JSON.stringify(notice) }));
      } catch (error) {
        if (isCurrent()) throw error;
      }
    });
  }

  clearNotice(cardId: string): void {
    if (!this.receipts?.read()[`notice:${cardId}`]) return;
    this.receipts.update((all) => { const next = { ...all }; delete next[`notice:${cardId}`]; return next; });
  }

  async deliverOverflow(cardId: string, replyTo: string | undefined, text: string, groupPost?: { replyInThread: boolean }): Promise<void> {
    if (!replyTo || !this.receipts) throw new Error("Long result delivery needs its original message and durable receipts");
    const file = Buffer.from(text);
    if (file.length > 30 * 1024 * 1024) throw new Error("Full result exceeds the Feishu 30MB file limit; delivery remains pending");
    const key = createHash("sha256").update(`${cardId}:${text}`).digest("hex");
    if (this.receipts.read()[`${key}:sent`]) return;
    let fileKey: string | undefined = this.receipts.read()[`${key}:file`];
    if (!fileKey) {
      const uploaded = await this.channel.rawClient.im.v1.file.create({ data: {
        file_type: "stream", file_name: `codebridge-${cardId}.md`, file,
      } });
      fileKey = uploaded?.file_key;
      if (!fileKey) throw new Error("Full result upload returned no file_key");
      this.receipts.update((all) => ({ ...all, [`${key}:file`]: fileKey! }));
    }
    if (groupPost) {
      const previous = this.receipts.read()[`${key}:attempt`];
      if (previous && Date.now() - Number(previous) >= 3_600_000) throw new Error("完整结果附件的投递结果不明，待核实后再发");
      if (!previous) this.receipts.update(all => ({ ...all, [`${key}:attempt`]: String(Date.now()) }));
    }
    const response = await this.channel.rawClient.im.v1.message.reply({
      path: { message_id: replyTo },
      data: { msg_type: "file", content: JSON.stringify({ file_key: fileKey }), uuid: key.slice(0, 32),
        ...(groupPost?.replyInThread ? { reply_in_thread: true } : {}) },
    });
    if (response.code !== 0 || !response.data?.message_id) throw new Error(`Full result reply failed (${response.code})`);
    this.receipts.update((all) => {
      if (groupPost) delete all[`${key}:attempt`];
      return { ...all, [`${key}:sent`]: response.data!.message_id! };
    });
  }

  private async request(cardId: string, body: object, send: (sequence: number, uuid: string) => Promise<{ code?: number; msg?: string }>, isCurrent?: () => boolean): Promise<void> {
    const delay = Math.max(0, 150 - (Date.now() - (this.writtenAt.get(cardId) ?? 0)));
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    if (isCurrent && !isCurrent()) throw new Error("Card notice superseded before write");
    this.writtenAt.set(cardId, Date.now());
    const response = await send(this.nextSequence(cardId), randomUUID());
    if (response?.code !== 0) {
      const json = JSON.stringify(body);
      throw new Error(`CardKit write failed (${response?.code}): ${response?.msg ?? "missing acknowledgement"}; card=${cardId}; bytes=${Buffer.byteLength(json)}; sha256=${createHash("sha256").update(json).digest("hex").slice(0, 16)}`);
    }
  }

  private async settings(cardId: string, card: RunCardJson, isCurrent?: () => boolean): Promise<void> {
    const settings = JSON.stringify({ config: card.config });
    await this.request(cardId, { settings }, (sequence, uuid) =>
      this.channel.rawClient.cardkit.v1.card.settings({ path: { card_id: cardId }, data: { settings, sequence, uuid } }), isCurrent);
  }

  private async writeSnapshot(cardId: string, card: RunCardJson, isCurrent?: () => boolean): Promise<void> {
    const json = JSON.stringify(card);
    if (Buffer.byteLength(json) > 30_000) {
      throw new Error("CardKit card exceeds 30000 UTF-8 bytes; delivery remains pending");
    }
    const previous = this.confirmed.get(cardId);
    // A terminal acknowledgement fences delayed live snapshots.
    if (previous && previous.config?.streaming_mode === false && card.config?.streaming_mode) return;
    const structured = card.body?.elements?.every((e) => ["recipient", "notice", "answer", "progress", "status"].includes(e.element_id));
    const recipientChanged = previous?.body?.elements?.find((e) => e.element_id === "recipient")?.content
      !== card.body?.elements?.find((e) => e.element_id === "recipient")?.content;
    if (!previous || !structured || recipientChanged || JSON.stringify(previous.body.elements.map((e) => e.element_id)) !== JSON.stringify(card.body.elements.map((e) => e.element_id))) {
      // Also migrates legacy single-element cards once after a restart.
      await this.request(cardId, card, (sequence, uuid) =>
        this.channel.rawClient.cardkit.v1.card.update({ path: { card_id: cardId }, data: { card: { type: "card_json", data: json }, sequence, uuid } }), isCurrent);
    } else {
      for (const element of card.body.elements) {
        const old = previous.body.elements.find((e) => e.element_id === element.element_id);
        if (old?.content === element.content) continue;
        const path = { card_id: cardId, element_id: element.element_id };
        const stream = element.element_id === "answer" && card.config.streaming_mode;
        const send = () => this.request(cardId, element, (sequence, uuid) => stream
          ? this.channel.rawClient.cardkit.v1.cardElement.content({ path, data: { content: element.content, sequence, uuid } })
          : this.channel.rawClient.cardkit.v1.cardElement.update({ path, data: { element: JSON.stringify(element), sequence, uuid } }), isCurrent);
        try {
          await send();
        } catch (error) {
          if (!stream || !/\((200850|300309)\)/.test(String(error))) throw error;
          // Never replace or clear the element when the ten-minute window closes.
          await this.settings(cardId, card, isCurrent);
          await send();
        }
        // Preserve partial acknowledgements so retry cannot replay older content.
        if (old) old.content = element.content;
      }
      if (JSON.stringify(previous.config) !== JSON.stringify(card.config)) {
        await this.settings(cardId, card, isCurrent);
      }
    }
    this.confirmed.set(cardId, card);
  }
}
