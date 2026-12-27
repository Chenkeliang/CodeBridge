import { type SetStateAction, useState } from "react";
import type { MessageAttachmentInput } from "./types";

interface Buffer {
  text: string;
  files: MessageAttachmentInput[];
  pending?: { key: string; preferences: string };
}

const empty: Buffer = { text: "", files: [] };

// A file read or a submission can finish after navigation. Every setter closes
// over its origin instead of writing to whichever editor happens to be visible.
export function useConversationDrafts(key: string) {
  const [all, setAll] = useState(() => new Map<string, Buffer>());
  const entry = all.get(key) ?? empty;
  function update(id: string, apply: (v: Buffer) => Buffer) {
    setAll((before) => {
      const next = new Map(before);
      const result = apply(before.get(id) ?? empty);
      if (result.text || result.files.length || result.pending) next.set(id, result);
      else next.delete(id);
      return next;
    });
  }
  function setDraft(value: SetStateAction<string>) {
    update(key, (prev) => {
      const text = typeof value === "function" ? value(prev.text) : value;
      return { text, files: prev.files, pending: text.trim() === prev.text.trim() ? prev.pending : undefined };
    });
  }
  function setAttachments(value: SetStateAction<MessageAttachmentInput[]>) {
    update(key, (prev) => {
      const files = typeof value === "function" ? value(prev.files) : value;
      const identical = files.length === prev.files.length && files.every((file, i) => file === prev.files[i]);
      return { text: prev.text, files, pending: identical ? prev.pending : undefined };
    });
  }
  function recover(id: string, text: string, files: MessageAttachmentInput[], pending?: Buffer["pending"]) {
    update(
      id,
      (prev) => ({
        text: prev.text || text,
        files: [...files, ...prev.files],
        pending: prev.text || prev.files.length ? undefined : pending,
      }),
    );
  }
  function forget(id: string) {
    update(id, () => empty);
  }
  return {
    draft: entry.text,
    attachments: entry.files,
    pending: entry.pending,
    setDraft,
    setAttachments,
    recover,
    forget,
  };
}
