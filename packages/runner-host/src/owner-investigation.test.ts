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

it("keeps the personal model independent and rejects non-private or malformed sessions", async () => {
  const api = await import("@codebridge/backends");
  vi.mocked(api.answerCollaborationQuestion).mockClear();
  const run: RunRequest = {
    runId:"personal_fixture",sessionKey:{backendId:"personal-assistant",chatId:"personal-assistant",cwd:""},
    model:"fixture/independent",prompt:JSON.stringify({personalProtocol:1,stage:"check",question:"Reply?",context:[]}),
  };
  const start=async (request:RunRequest)=>{
    const host={acpPermissionPolicy:"auto_allow"} as unknown as RunnerHost;
    const result=await RunnerHost.prototype.executeRun.call(host,request).next();
    return result.value?.type;
  };
  expect(await start(run)).toBe("text_delta");
  expect(await start({...run,prompt:JSON.stringify({personalProtocol:1,stage:"context",question:"Reply?",context:[]})})).toBe("text_delta");
  expect(api.answerCollaborationQuestion).toHaveBeenCalledWith(run.prompt,"fixture/independent",true);
  for (const patch of [
    {model:undefined},{delegated:true as const},{prompt:"not a request"},{runId:"group"},
    {sessionKey:{...run.sessionKey,cwd:"/example"}},{resumeSessionId:"previous"},
    {prompt:JSON.stringify({personalProtocol:1,stage:"send",question:"x",context:[]})},
  ]) expect(await start({...run,...patch})).toBe("error");
  expect(api.answerCollaborationQuestion).toHaveBeenCalledTimes(2);
});
