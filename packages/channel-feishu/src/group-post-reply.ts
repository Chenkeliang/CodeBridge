import { createHash } from "node:crypto";

type Node = { tag: "at"; user_id: string } | { tag: "md" | "text"; text: string };
const openId = /^ou_[A-Za-z0-9_]+$/u;
const ref = /\[\[mention:([ub]\d+)\]\]/gu;
export const escapeGroupPostMentions = (text: string): string => text.replace(/<\s*\/?\s*at\b/giu, "&lt;at");
const safe = (text: string): string => escapeGroupPostMentions(text.replace(/<\/?text_tag(?:\s[^<>]*)?\/?>/giu, ""));
export const groupPostUuid = (key: string): string => createHash("sha256").update(key).digest("hex").slice(0, 32);
const MAX_POST_BYTES = 29_000;
const fits = (content: string) => Buffer.byteLength(JSON.stringify({ content })) <= MAX_POST_BYTES;

export function groupPostReply(
  text: string,
  resolve: (ref: string) => { id: string; name?: string } | undefined,
  options: { requester?: string; recipients?: string[]; notice?: string; appendix?: string } = {},
): { content: string; overflow?: string; appendixDeferred?: true } {
  const recipients = [...new Set(options.recipients?.filter(id => openId.test(id)))];
  const seen = new Set(recipients);
  const prefix: Node[][] = [];
  if (recipients.length) prefix.push(recipients.map(user_id => ({ tag: "at", user_id })));
  if (options.notice) {
    const notice = recipients.length ? options.notice.replace(/^\*\*需要你(?:确认|跟进)\*\*\r?\n/u, "") : options.notice;
    prefix.push([{ tag: "md", text: safe(notice) }]);
  }
  const body: Node[][] = [];
  let markdown: string[] = [];
  for (const line of text.split("\n")) {
    const inline: Node[] = [];
    let start = 0;
    for (const match of line.matchAll(ref)) {
      const target = resolve(match[1]!);
      if (!target || !openId.test(target.id)) continue;
      const { id, name } = target;
      const before = line.slice(start, match.index);
      if (before) inline.push({ tag: "text", text: safe(before) });
      if (seen.has(id)) inline.push({ tag: "text", text: safe(`@${name?.trim() || "该成员"}`) });
      else {
        inline.push({ tag: "at", user_id: id });
        seen.add(id);
      }
      start = match.index + match[0].length;
    }
    if (!inline.length) {
      markdown.push(line);
      continue;
    }
    if (markdown.length) body.push([{ tag: "md", text: safe(markdown.join("\n")) }]);
    markdown = [];
    if (line.slice(start)) inline.push({ tag: "text", text: safe(line.slice(start)) });
    body.push(inline);
  }
  if (markdown.some(line => line.trim())) body.push([{ tag: "md", text: safe(markdown.join("\n")) }]);
  if (!seen.size && options.requester && openId.test(options.requester)) {
    prefix.unshift([{ tag: "at", user_id: options.requester }]);
    seen.add(options.requester);
  }
  const encode = (rows: Node[][]) => {
    const content = [...rows];
    const first = content[1]?.[0];
    // Feishu requires md to occupy its own paragraph. Join only a plain opening line.
    if (content[0]?.length && content[0].every(node => node.tag === "at") && first?.tag === "md") {
      const [opening, ...rest] = first.text.split("\n");
      if (opening?.trim() && !/^(?:\s*[-+>#~]|\s*\d+[.)]\s| {4})|[|`*_[\]<>~]|https?:\/\//u.test(opening)) {
        content[0] = [...content[0], { tag: "text", text: " " + opening.trim() }];
        content.splice(1, 1);
        const remaining = rest.join("\n").replace(/^\n+/u, "");
        if (remaining.trim()) content.splice(1, 0, [{ tag: "md", text: remaining }]);
      }
    }
    return JSON.stringify({ zh_cn: { content } });
  };
  const appendix: Node[][] = options.appendix ? [[{ tag: "md", text: safe(options.appendix) }]] : [];
  const content = encode([...prefix, ...body, ...appendix]);
  if (fits(content)) return { content };

  // Preserve every legitimate delivery target for long results, including mentions below the cut.
  const overflowHead = [...(seen.size ? [[...seen].map(user_id => ({ tag: "at" as const, user_id }))] : []),
    ...prefix.filter(line => line[0]?.tag !== "at")];
  const full = safe(text.replace(ref, (placeholder, reference: string) => {
    const target = resolve(reference);
    return target && openId.test(target.id) ? `@${target.name?.trim() || "该成员"}` : placeholder;
  }));
  const summary = Array.from(full.slice(0, 6000)).slice(0, 3000);
  const preview = (size: number) => encode([...overflowHead,
    [{ tag: "md", text: summary.slice(0, size).join("") + "\n\n（完整结果见话题内附件）" }], ...appendix]);
  if (!fits(preview(0))) {
    if (options.appendix) {
      return { ...groupPostReply(text, resolve, { ...options, appendix: undefined }), appendixDeferred: true };
    }
    throw new Error("飞书回复的收件人或通知内容超出限制");
  }
  let left = 0;
  let right = summary.length;
  while (left < right) {
    const middle = Math.ceil((left + right) / 2);
    if (fits(preview(middle))) left = middle;
    else right = middle - 1;
  }
  return { content: preview(left), overflow: full };
}
