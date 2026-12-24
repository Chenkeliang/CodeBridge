import { resolveSecretRef } from "@codebridge/core";
import type { CatalogItem } from "./catalog.js";

// The read credential may preview and verify. The executor identity is never sent to either phase.
export function caseCredential(item: CatalogItem, execute: boolean) {
  const { adapter, caseScope, sideEffects } = item.manifest;
  if (!caseScope || adapter.kind !== "http") throw Error("Case tool not authorized");
  if (!sideEffects) {
    if (execute) throw Error("Read-only capability");
    return resolveSecretRef(adapter.authSecretRef);
  }
  if (!caseScope.readSecretRef) throw Error("No independent read credential");
  const read = resolveSecretRef(caseScope.readSecretRef);
  if (!execute) return read;
  const write = resolveSecretRef(adapter.authSecretRef);
  if (read === write) throw Error("Independent execution identity required");
  return write;
}

export function casePreview(
  result: Record<string, unknown>,
  environment: string,
  tool: string,
  input: Record<string, unknown>,
) {
  const { targetRef, freezeHash, expiresInSec, expectedCount, checks, privatePreview, verifyPlan, rollbackPlan } =
    result;
  if (
    result.status !== "ready" ||
    typeof targetRef !== "string" ||
    !targetRef.trim() ||
    typeof freezeHash !== "string" ||
    !freezeHash.trim() ||
    typeof expiresInSec !== "number" ||
    !Number.isSafeInteger(expiresInSec) ||
    expiresInSec < 1 ||
    typeof expectedCount !== "number" ||
    !Number.isSafeInteger(expectedCount) ||
    expectedCount < 1 ||
    !Array.isArray(checks) ||
    !checks.length ||
    !checks.every((c) => c?.passed === true) ||
    ![privatePreview, verifyPlan, rollbackPlan].every((field) => typeof field === "string" && field.trim())
  )
    return;
  const text = [
    "专项审批",
    "环境 " + environment + " · " + tool,
    "目标 " + targetRef,
    "预计影响 " + expectedCount,
    "完整参数 " + JSON.stringify(input),
    "操作内容",
    privatePreview,
    "回查方案",
    verifyPlan,
    "回退方案",
    rollbackPlan,
    "仅本单有效，继续排查将作废此方案。",
  ].join("\n");
  if (
    Buffer.byteLength(text) > 10000 ||
    /\b(?:password|secret|token|authorization|cookie)["']?\s*[:=]|Bearer\s+|[\u202a-\u202e\u2066-\u2069]/i.test(
      text,
    )
  )
    return;
  return { text, expectedCount, freezeHash, targetRef, expiresInSec };
}
