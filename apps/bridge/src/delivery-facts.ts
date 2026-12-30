import { createHash, randomUUID } from "node:crypto";
import type { BotProvider, CoordinationV1 } from "@codebridge/core";

export interface Installation extends Omit<CoordinationV1.Account, "capabilities" | "verifiedAt"> {
  label: string;
  botRef?: string;
  pairRef?: string;
}

export const directoryRef = (...fields: (string | number)[]) =>
  createHash("sha256").update(JSON.stringify(fields)).digest("hex");

// Connection lifetimes are intentionally process-local until durable installation epochs exist.
// Restarting requires new evidence. A name, application ID or credential alone cannot restore it.
const epochs = new WeakMap<object, string>();
export function connectionEpoch(connection: object) {
  const epoch = epochs.get(connection) ?? randomUUID();
  epochs.set(connection, epoch);
  return epoch;
}

export function installationFact(
  provider: BotProvider, slot: string, label: string, application: string, enabled: boolean,
  live?: { epoch: string; botRef: string; pairRef?: string },
  domain?: string,
): Installation {
  const installation = provider === "feishu"
    ? directoryRef(provider, new URL(domain ?? "https://open.feishu.cn").origin, application)
    : directoryRef(provider, application);
  const accountRef = directoryRef("account", slot, installation);
  const epoch = live?.epoch ?? "offline";
  const generation = parseInt(directoryRef(accountRef, epoch, live?.botRef ?? "", live?.pairRef ?? "").slice(0, 13), 16) + 1;
  return {
    provider, slot, label, accountRef, installation, generation,
    status: !enabled ? "paused" : live ? "active" : "unavailable",
    ...(live && enabled ? { botRef: live.botRef, pairRef: live.pairRef } : {}),
  };
}
