import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { ConfigStore, type RunRequest } from "../../packages/core/src/index.js";
import { RunnerClient } from "../../packages/runner-client/src/index.js";
import { createRunnerApp, RunnerHost } from "../../packages/runner-host/src/server.js";
import { SessionCatalogStore } from "../../packages/session-catalog/src/index.js";
import { SessionCoordinator, SessionLeaseService } from "../../packages/session-coordinator/src/index.js";
import { SqliteEventStore } from "../../packages/work-items/src/index.js";
import { RunExecutor } from "../../packages/run-executor/src/index.js";
import { AcpInstances, resolveAcpRequest } from "../bridge/src/acp-instances.js";
import { createSessionApp } from "../bridge/src/session-api.js";
import { createChannelSessionIngress } from "../bridge/src/channel-ingress.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.unstubAllGlobals();
  while (cleanup.length) cleanup.pop()!();
});

// Each new provider session returns a unique id. Never spawn an installed backend or contact a real user.
const peer = String.raw`
const fs = require("node:fs");
const send = params => process.stdout.write(JSON.stringify({jsonrpc:"2.0", ...params})+"\n");
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
  const {id, method, params}=JSON.parse(line);
  if(id===undefined) return;
  fs.appendFileSync("calls",method+"\n");
  if(method==="initialize") return send({id,result:{protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{}}}}});
  if(method==="session/new") return send({id,result:{sessionId:require("node:crypto").randomUUID()}});
  if(method==="session/resume") return send({id,result:{}});
  if(method==="session/prompt"){
    send({method:"session/update",params:{sessionId:params.sessionId, update:{sessionUpdate:"agent_message_chunk",
      content:{type:"text",text:"observed: "+params.prompt[0].text}}}});
    return send({id,result:{stopReason:"end_turn"}});
  }
  send({id,error:{code:-32601,message:"unsupported"}});
});`;

async function setup() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "acp-integration-")));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const token = randomUUID();
  const agentId = "acp-example";
  const owner = "ou_example_owner";
  const config = new ConfigStore({ dataDir: dir, resolve: [] });
  const legacyDefault = config.get().defaultBackend;
  const command = path.join(dir, "peer.cjs");
  fs.writeFileSync(command, "#!" + process.execPath + "\n" + peer, { mode: 0o700 });
  const host = new RunnerHost({ token, dataDir: dir, config: config.get() });
  cleanup.push(() => host.shutdown());
  const { revision } = await host.acpInstances.register(agentId, "Example", dir, [command]);
  await host.acpInstances.register(agentId, "Example", dir, [command], revision);
  const api = createRunnerApp(host, token);
  const runner = new RunnerClient({ baseUrl:"http://runner.invalid", token });
  const requests: RunRequest[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const endpoint = new URL(url);
    if (endpoint.hostname !== "runner.invalid" || endpoint.pathname === "/runs") throw Error("unexpected request");
    if (endpoint.pathname === "/runs/scoped-v1") requests.push(JSON.parse(String(init.body)));
    return api.request(url,init);
  });
  const instances = new AcpInstances(runner, () => config.get());
  await instances.refresh();
  const catalog = new SessionCatalogStore(":memory:");
  const workItems = new SqliteEventStore(":memory:");
  cleanup.push(() => { catalog.close(); workItems.close(); });
  const coordinator = new SessionCoordinator(workItems,{ maxQueuedTurns: 4 });
  const executor = new RunExecutor(workItems, runner, {
    sessionCoordinator:coordinator, sessionLeaseService:new SessionLeaseService(workItems), executorOwner:"integration",
    resolveRequest: (work, run) => {
      const turn = workItems.getTurn(run.turnId!)!.message;
      const session = catalog.getSession(run.sessionId!)!;
      return {
        runId:run.id,
        acpInstance:resolveAcpRequest({
          instances, config:config.get(), backendId:session.agentId,
          cwd:session.cwd!, sessionId:run.sessionId, turn, isHostOwner:id=>id===owner,
        }),
        sessionKey:{ chatId:work.conversationId, backendId:session.agentId, cwd:session.cwd! },
        resumeSessionId:run.providerSessionId ?? undefined, prompt:turn.text,
      };
    },
    onEvent: (run,event) => {
      if (event.type==="session") catalog.updateSession(run.sessionId!,{providerSessionId:event.sessionId});
    },
  });
  const app = createSessionApp({
    catalog, workItems, coordinator, executor, agents:[], instances, configStore:config, runner, defaultCwd:dir,
  },token);
  const chat = createChannelSessionIngress(app, token);
  const web = (uri:string, method="GET", body?:unknown, headers:Record<string,string>={}) => app.request(uri,{
    method,headers:{authorization:"Bearer "+token, "content-type":"application/json", "idempotency-key":randomUUID(), ...headers},
    body:body===undefined ? undefined : JSON.stringify(body),
  });
  const probe = () => web("/v1/agents/"+agentId+"/detect","POST");
  const calls = () => fs.existsSync(path.join(dir,"calls")) ? fs.readFileSync(path.join(dir,"calls"),"utf8").trim().split("\n") : [];
  const finished = async (id:string|null) => {
    expect(id).toBeTruthy();
    await vi.waitFor(()=>expect(workItems.getRun(id!)?.status).toBe("succeeded"),{ timeout:8000 });
  };
  return {dir,host,web,chat,agentId,owner,revision,instances,calls,probe,requests,finished,legacyDefault,config,workItems};
}

it("registers and probes through the local Workbench, preserving legacy launch settings, then runs from Web and native chat", async () => {
  const {dir,web,chat,agentId,owner,revision,calls,probe,requests,finished,legacyDefault,config,workItems}=await setup();
  const defaultAgent = () => web("/v1/settings/default-agent","PATCH",{agent_id:agentId});
  expect(await (await web("/v1/agents")).json()).toMatchObject({agents:[
    {agent_id:agentId,setup:{can_create_session:false},instance:{status:"unverified"}}
  ]});
  expect((await defaultAgent()).status).toBe(409);
  expect((await web("/v1/agents/"+agentId+"/detect","POST",{},{"x-codebridge-run-id":"untrusted"})).status).toBe(403);
  expect(calls()).toEqual([]);
  expect(await (await probe()).json()).toMatchObject({instance:{agentId,revision,status:"ready"}});
  expect(calls()).toEqual(["initialize"]);
  expect((await defaultAgent()).status).toBe(200);
  const stored=new ConfigStore({dataDir:dir,resolve:[]}).get();
  expect(stored.defaultAgent).toBe(agentId);
  expect(stored.defaultBackend).toBe(legacyDefault);
  expect(stored.backends).toEqual(config.get().backends);
  expect(Object.hasOwn(stored.backends,agentId)).toBe(false);
  expect((await web("/v1/sessions","POST",{agent_id:agentId,cwd:path.dirname(dir)})).status).toBe(409);
  const session=await (await web("/v1/sessions","POST",{agent_id:agentId,cwd:dir})).json() as {session_id:string};
  const sent=await (await web("/v1/sessions/"+session.session_id+"/messages","POST",{message:"hello"})).json() as {run_id:string};
  await finished(sent.run_id);
  expect(requests[0]?.acpInstance).toEqual({revision,sessionId:session.session_id,actor:"web:local"});
  const message={
    channel:"feishu",conversationId:"oc_example|",actorRef:{channel:"feishu" as const,id:owner},
    message:"native",agentId,cwd:dir,replyToMessageId:"om_example",showThinking:false,idempotencyKey:"event-1",
  };
  const first=await chat.submit(message);
  await finished(first.runId);
  expect(workItems.getTurn(first.turnId)?.message.acpRevision).toBe(revision);
  expect(requests[1]?.acpInstance).toEqual({revision,sessionId:first.sessionId,actor:"feishu:"+owner});
  const second=await chat.submit({...message,message:"again",replyToMessageId:"om_again",idempotencyKey:"event-2"});
  await finished(second.runId);
  expect(second.sessionId).toBe(first.sessionId);
  expect(first.sessionId).not.toBe(session.session_id);
  expect(requests[2]?.resumeSessionId).toBeTruthy();
  expect(calls().filter(method=>method==="session/new")).toHaveLength(2);
  expect(calls().filter(method=>method==="session/prompt")).toHaveLength(3);
},30_000);

it("rejects forged actors and revoked revisions before the next prompt, including a stale Bridge snapshot", async () => {
  const {dir,agentId,web,chat,probe,host,owner,revision,instances,calls,workItems}=await setup();
  await probe();
  expect((await web("/v1/channels/feishu/conversations/oc_example/messages","POST",{
    message:"forged",agent_id:agentId,cwd:dir,actor_ref:{channel:"feishu",id:owner},
  },{"x-codebridge-channel-origin":"untrusted"})).status).toBe(403);
  const message={
    channel:"feishu",conversationId:"oc_example|",actorRef:{channel:"feishu" as const,id:owner},
    message:"expired",agentId,cwd:dir,replyToMessageId:"om_expired",showThinking:false,
  };
  await expect(chat.submit({...message,cwd:path.dirname(dir),idempotencyKey:"wrong"})).rejects.toThrow();
  host.acpInstances.disable(agentId,revision);
  const stale=await chat.submit({...message,idempotencyKey:"stale"});
  expect(stale.runId).toBeTruthy();
  // The Bridge can still have the old projection. The Runner must check its own approval.
  await vi.waitFor(()=>expect(workItems.getRun(stale.runId!)?.status).toBe("failed"),{timeout:6000});
  await instances.refresh();
  await expect(chat.submit({...message,idempotencyKey:"disabled"})).rejects.toThrow();
  expect(calls()).toEqual(["initialize"]);
},20_000);
