import fs from "node:fs";
import path from "node:path";
import { digest } from "./alert-source-review.js";

// The private host operator is the trust boundary. Never load from a chat,
// a model-selected path, a Web bearer request or an unreviewed reaction list.
export interface AlertReceipt {
  messageId: string;
  snapshot: string;
  checkedAt: number;
  status: "resolved" | "no_action";
  emoji: "DONE" | "CrossMark";
  summary: string;
}
export interface ReceiptBatch {
  appId: string;
  chatId: string;
  receipts: AlertReceipt[];
}

export function validateBatch(data: ReceiptBatch, now: number) {
  const ids = new Set<string>();
  if (!data || typeof data.appId !== "string" || typeof data.chatId !== "string" ||
      !/^cli_\w+$/.test(data.appId) || !/^oc_\w+$/.test(data.chatId) ||
      !Array.isArray(data.receipts) || !data.receipts.length || data.receipts.length > 5000)
    throw Error("invalid receipt batch");
  for (const row of data.receipts) {
    if (!row || typeof row.messageId !== "string" || !/^om_\w+$/.test(row.messageId) || ids.has(row.messageId) ||
        typeof row.snapshot !== "string" || !/^[a-f0-9]{64}$/.test(row.snapshot) ||
        !Number.isSafeInteger(row.checkedAt) || row.checkedAt > now || now - row.checkedAt > 72 * 3600000 ||
        (row.status !== "resolved" && row.status !== "no_action") ||
        (row.emoji !== "DONE" && !(row.status === "no_action" && row.emoji === "CrossMark")) ||
        typeof row.summary !== "string" || !row.summary.trim() || row.summary.length > 500)
      throw Error("invalid or expired receipt");
    ids.add(row.messageId);
  }
}

export function readBatch(file: string, now: number) {
  if (!fs.existsSync(file)) return;
  const dir = fs.lstatSync(path.dirname(file));
  const info = fs.lstatSync(file);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077) ||
      !info.isFile() || info.uid !== dir.uid || info.nlink !== 1 || (info.mode & 0o077) ||
      info.size > 8_000_000) throw Error("unsafe receipt path");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    if (opened.dev !== info.dev || opened.ino !== info.ino) throw Error("receipt replaced");
    const batch: ReceiptBatch = JSON.parse(fs.readFileSync(fd,"utf8"));
    validateBatch(batch, now);
    return {file, batch, id:digest(batch), dev:opened.dev, ino:opened.ino};
  } finally { fs.closeSync(fd); }
}

// Only the collector writes the processing path. An incoming replacement
// always stays at the inbox path, including while the SDK request is pending.
export function claimBatch(statePath: string, now: number) {
  const inbox = statePath + ".receipts", processing = inbox + ".processing";
  if (!fs.existsSync(processing)) {
    if (!fs.existsSync(inbox)) return;
    readBatch(inbox, now);
    fs.renameSync(inbox, processing);
  }
  try {
    return readBatch(processing, now);
  } catch (error) {
    fs.renameSync(processing, processing + "." + now + ".invalid");
    throw error;
  }
}
