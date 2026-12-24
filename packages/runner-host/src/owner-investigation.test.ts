import { expect, it, vi } from "vitest";
import type { RunRequest } from "@codebridge/core";
import { RunnerHost } from "./server.js";
vi.mock("@codebridge/backends", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@codebridge/backends")>()),
  answerCollaborationQuestion: vi.fn(async () => '{"answer":"ok"}'),
}));
it("routes investigations to direct inference only, rejecting side effects and host settings", async () => {
  const api = await import("@codebridge/backends");
  const run = {
    runId: "owner_demo",
    sessionKey: { backendId: "owner-investigation", chatId: "case", cwd: "" },
    prompt: JSON.stringify({ caseProtocol: 1, tools: [{ phase: "inspect" }] }),
  };
  async function reply(r: RunRequest) {
    const events = [];
    for await (const event of RunnerHost.prototype.executeRun.call(
      { acpPermissionPolicy: "auto_allow" } as unknown as RunnerHost,
      r,
    ))
      events.push(event);
    return events[0]?.type;
  }
  expect(await reply(run)).toBe("text_delta");
  for (const phase of ["execute", "preview", "verify"])
    expect(await reply({ ...run, prompt: JSON.stringify({ caseProtocol: 1, tools: [{ phase }] }) })).toBe("error");
  expect(await reply({ ...run, sessionKey: { ...run.sessionKey, cwd: "/example" } })).toBe("error");
  expect(api.answerCollaborationQuestion).toHaveBeenCalledTimes(1);
});
