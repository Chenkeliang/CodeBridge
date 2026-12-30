import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionCatalogStore } from "@codebridge/session-catalog";
import { SessionCoordinator } from "@codebridge/session-coordinator";
import { SqliteEventStore } from "@codebridge/work-items";
import { ApprovalService } from "@codebridge/policy";
import { AgentTaskStore } from "./agent-task-store.js";
import { TaskAttentionService } from "./task-attention.js";
import { defaultConfig } from "@codebridge/core";
import { WorkSchema } from "@codebridge/core/coordination";
import { installationFact } from "./delivery-facts.js";
import { createManagementApp } from "./management-api.js";
import { LocalTaskManager } from "./managed-local-tasks.js";
import { ManagedRunbooks } from "./managed-runbooks.js";
import { ConfigStore } from "@codebridge/core";
const cleanup: Array<() => void> = [];
afterEach(() => { vi.restoreAllMocks(); for (const close of cleanup.splice(0)) close(); });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cb-task-attention-"));
  const items = new SqliteEventStore(path.join(root, "runs.sqlite")), catalog = new SessionCatalogStore(path.join(root, "sessions.sqlite")), tasks = new AgentTaskStore(path.join(root, "tasks.sqlite"));
  const coordinator = new SessionCoordinator(items, { maxQueuedTurns: 10 }), approvals = new ApprovalService(items, path.join(root, "approvals.sqlite"));
  const pending = vi.fn(async () => [] as Array<{ runId: string; requestId: string; title: string }>);
  const service = new TaskAttentionService({ catalog, workItems: items, tasks, approvals, pendingPermissions: pending });
  const session = catalog.createSession({ agentId: "codex", cwd: root, title: "Fixture session" });
  const submit = (key: string) => coordinator.submitTurn({ sessionId: session.id, idempotencyKey: key,
    message: { text: key, attachmentIds: [], model: null, effort: null, permissionMode: null, executionKind: "agent", plan: null },
    workItem: { title: key, mode: "auto", conversationId: `conv_${session.id.slice(5)}`, agentId: "codex", workspaceScope: [root], riskLevel: "read_only" } });
  cleanup.push(() => { approvals.close(); tasks.close(); items.close(); catalog.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, items, catalog, tasks, coordinator, approvals, pending, service, session, submit };
}
describe("task attention read projection", () => {
  it("lists failures without reading per-session runtime, turn bodies or unrelated approval rows", async () => {
    const f = fixture(), first = f.submit("failed");
    f.coordinator.finishRun({ sessionId: f.session.id, runId: first.run!.id, status: "failed", reason: "fixture" });
    const runtime = vi.spyOn(f.items, "getSessionRuntime");
    const turn = vi.spyOn(f.items, "getTurn");
    const tasks = vi.spyOn(f.tasks, "forRun");
    const sessions = vi.spyOn(f.catalog, "listSessions");
    const response = await f.service.list({offset: 0, limit: 20});
    expect(response.items[0]).toMatchObject({id:"failure:"+first.run!.id, summary:"fixture"});
    for (const spy of [runtime, turn, tasks, sessions]) expect(spy).not.toHaveBeenCalled();
  });
  it("uses the ranked winner even when a tied running row arrives first",async()=>{
    const f=fixture(), submitted=f.submit("tie");
    f.coordinator.finishRun({sessionId:f.session.id,runId:submitted.run!.id,status:"failed"});
    const failure=f.items.attentionRuns()[0];
    const active={...failure,id:"running",status:"running" as const,ordinal:2};
    const winner={...failure,ordinal:1};
    vi.spyOn(f.items,"attentionRuns").mockReturnValue([active,winner]);
    expect((await f.service.list({limit:20,offset:0})).items.map(item=>item.id)).toEqual(["failure:"+failure.id]);
  });
  it("keeps local and Telegram tasks out of Feishu while preserving the original local view",()=>{
    const f=fixture(),config=defaultConfig();
    config.feishu.appId="cli_example";
    const account=installationFact("feishu","feishu","example",config.feishu.appId,true,{epoch:"1",botRef:"bot"});
    const list:ReturnType<typeof f.tasks.list>=[];
    for (const channel of ["local","telegram","feishu"] as const) {
      const task=f.tasks.create({agentId:"codex",name:channel,prompt:"private",enabled:true,
        schedule:"interval",timezone:"UTC",notification:"result",target:{channel,chatId:channel==="telegram"?"100":"oc_work"},
        cwd:f.root,skills:[],model:null,effort:null,permissionMode:null,catchUp:"once"},
        {kind:"interval",minutes:1,label:"test"},new Date());
      list.push({...task,pendingReviewAttemptId:null});
    }
    vi.spyOn(f.tasks,"list").mockReturnValue(list);
    const input={config,records:[],incidents:[],offset:0,issues:[]};
    expect(f.service.followups(input).total).toBe(3);
    expect(f.service.workLinks(input,account).items).toHaveLength(1);
    const people=(["personal","operation"] as const).map(kind=>({id:kind,event:{kind,title:"",at:1,owner:"",
      execution:"",verification:"",delivery:"",outcome:""},facts:{owner:"codex",execution:"ended" as const,
      ownership:"held" as const,factState:"unverified" as const}}));
    const [person,other,agent]=f.service.workLinks({...input,records:people},account).items;
    expect(person.ownerRef).toEqual(other.ownerRef);
    expect(person.ownerRef).not.toEqual(agent.ownerRef);
  });
  it("links an exact source across sessions and displays evidence without reviving a closed alert",async()=>{
    const f=fixture(), config=defaultConfig(), now=new Date();
    const chat="oc_fixture", actor="cli_alarm", source="om_source";
    config.feishu.appId="cli_sample";
    config.feishu.alertMonitor={enabled:true,pollIntervalMs:30000,lookbackMs:600000,dedupWindowMs:1800000,
      maxConcurrent:2,incidentRetentionMs:604800000,groups:[{chatId:chat,senderAppIds:[actor],approverOpenIds:["ou_owner"]}]};
    config.access={allowedChats:[chat]};
    const submit=(sessionId:string,linked:boolean)=>f.coordinator.submitTurn({sessionId,idempotencyKey:"run:"+sessionId,
      message:{text:"private request",attachmentIds:[],model:null,effort:null,permissionMode:null,executionKind:"agent",plan:null,
        actorRef:{channel:"feishu",id:actor},replyContext:{senderId:actor,threadId:"om_root"}},
      workItem:{title:"session",mode:"auto",agentId:"codex",conversationId:chat+"|om_root",workspaceScope:[f.root],riskLevel:"read_only"},
      delivery:linked?{channel:"feishu",conversationId:chat+"|om_root",replyToMessageId:source,showThinking:false}:undefined});
    const origin=submit(f.session.id,true);
    const task=f.tasks.create({agentId:"codex",name:"规则检查",prompt:"private prompt",enabled:true,
      schedule:"interval",timezone:"UTC",notification:"result",target:{channel:"feishu",chatId:chat,topicId:"om_root"},
      cwd:f.root,skills:[],model:null,effort:null,permissionMode:null,catchUp:"once",
      followup:{origin:{runId:origin.run!.id,sourceMessageId:source,creatorId:actor,managerIds:["ou_owner"],isGroup:true},
        deadlineAt:new Date(now.getTime()+600000).toISOString(),status:"waiting",recipients:[],defaultRecipientIds:["ou_owner"]}},
      {kind:"interval",minutes:1,label:"1m"},now);
    const attempt=f.tasks.claim(task.id,{key:"notice",trigger:"scheduled",scheduledAt:task.nextRunAt!,now:new Date(task.nextRunAt!)})!;
    const session=f.catalog.createSession({id:attempt.sessionId,agentId:"codex",cwd:f.root});
    const follow=submit(session.id,false);
    f.tasks.updateAttempt(attempt.id,{runId:follow.run!.id,turnId:follow.turn.turnId,workItemId:follow.workItemId,
      status:"succeeded",finishedAt:task.nextRunAt!,result:"private result",deliveryState:"unknown",
      observation:{status:"completed",summary:"private notes",coveredFrom:task.createdAt,coveredThrough:task.nextRunAt!}});
    const incident={id:"om_parent",chatId:chat,status:"waiting",senderAppId:actor,summary:"private alert",content:"private body",
      responsibleOpenIds:["ou_owner"],approverOpenIds:["ou_owner"],sessionId:null,dismissal:{reason:"private reason",at:now.toISOString()},
      firstSeenAt:now.toISOString(),lastSeenAt:task.nextRunAt!,repeatCount:2,sourceMessageIds:["om_parent",source]};
    const incidents=vi.fn(()=>[incident]);
    fs.writeFileSync(path.join(f.root,"config.yaml"),JSON.stringify(config));
    const store=new ConfigStore({dataDir:f.root});
    const app=createManagementApp({store,dataDir:f.root,token:"fixture",attention:f.service,incidents,
      local:new LocalTaskManager({dataDir:f.root,home:f.root,platform:"darwin",run:vi.fn(()=> "")}),runbooks:new ManagedRunbooks(f.root)});
    const get=(url="",headers?:Record<string,string>)=>app.request("/v1/management/followups"+url,
      {headers:{authorization:"Bearer fixture",...headers}});
    const before=f.items.countAllChanges();
    expect((await get("",{"x-codebridge-run-id":"run_fixture"})).status).toBe(403);
    expect((await get("?offset=-1")).status).toBe(400);
    expect(incidents).not.toHaveBeenCalled();
    const res=await get(), text=await res.text();
    expect(res.status,text).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(text).not.toMatch(/private|ou_owner|om_source|oc_fixture/);
    expect(JSON.parse(text)).toMatchObject({total:1,items:[{events:expect.arrayContaining([
      expect.objectContaining({kind:"alert",manualClosure:true,outcome:"人工结案"}),
      expect.objectContaining({kind:"task",delivery:"回执不明，请勿重跑",sessions:[
        {sessionId:f.session.id,turnId:origin.turn.turnId,runId:origin.run!.id},
        {sessionId:session.id,turnId:follow.turn.turnId,runId:follow.run!.id},
      ]}),
    ])}]});
    expect(f.items.countAllChanges()).toBe(before);
    expect(f.pending).not.toHaveBeenCalled();
    expect(f.tasks.latestAttempt(task.id)?.deliveryState).toBe("unknown");
    const account=installationFact("feishu","feishu","Example",config.feishu.appId,true,{epoch:"1",botRef:"bot_test"});
    const input={config,records:[],incidents:[incident],offset:0,issues:[]};
    const snapshot=f.service.workLinks(input,account);
    expect(snapshot.items).toHaveLength(2);
    expect(new Set(snapshot.items.map(x=>x.workRef)).size).toBe(1);
    expect(snapshot.items.every(x=>WorkSchema.safeParse(x).success && x.relationKind==="native" && x.factState!=="verified")).toBe(true);
    expect(JSON.stringify(snapshot)).not.toMatch(/private|ou_owner|om_source|oc_fixture/);
    expect(f.service.workLinks({...input,issues:["partial"]},account).items.every(x=>x.freshness==="stale")).toBe(true);
    expect(f.service.workLinks(input,{...account,status:"paused"}).items).toHaveLength(0);
    expect(f.service.workLinks(input,{...account,installation:"changed"}).items).toHaveLength(0);
    const ambiguous=f.service.workLinks({...input,incidents:[incident,{...incident,id:"om_another"}]},account);
    expect(ambiguous.items.find(x=>x.sourceKind==="task")?.relationKind).toBe("possible");
    expect(new Set(ambiguous.items.map(x=>x.workRef)).size).toBe(3);
    expect(f.items.countAllChanges()).toBe(before);
    expect(f.service.followups({config,records:[],incidents:[{...incident,sourceMessageIds:["om_other"]}],offset:0,issues:[]}).total).toBe(2);
    config.access.allowedChats=["oc_elsewhere"];
    expect(f.service.workLinks(input,account).items).toHaveLength(0);
    expect(f.service.followups({config,records:[],incidents:[incident],offset:0,issues:[]}).total).toBe(0);
  });
  it("includes reconnect warnings without scheduling an item or changing permission counts", async () => {
    const f = fixture();
    const missedMentionIssues = vi.fn(() => ["断线期间疑似漏收 1 条 @ 消息"]);
    const service = new TaskAttentionService({ catalog: f.catalog, workItems: f.items, tasks: f.tasks, approvals: f.approvals,
      pendingPermissions: f.pending, missedMentionIssues });
    const before = f.items.countAllChanges();
    const page = await service.list({ offset: 0, limit: 30 });
    expect(page).toMatchObject({ items: [], total: 0, issues: ["断线期间疑似漏收 1 条 @ 消息"] });
    expect(page).toMatchObject({ permissionsAvailable: true });
    f.pending.mockRejectedValueOnce(new Error("unavailable"));
    expect(await service.list({offset:0,limit:30})).toMatchObject({ permissionsAvailable: false });
    expect(f.items.countAllChanges()).toBe(before);
  });

  it("shows only the actionable FIFO permission head and never resolves it while listing", async () => {
    const f = fixture(), submitted = f.submit("first"); f.items.updateRunControl(submitted.run!.id, { status: "running" });
    f.pending.mockResolvedValue([{ runId: submitted.run!.id, requestId: "first", title: "Read fixture" }, { runId: submitted.run!.id, requestId: "second", title: "Write fixture" }]);
    const before = f.items.listEvents(submitted.workItemId).length;
    const response = await f.service.list({ offset: 0, limit: 1 });
    expect(response.total).toBe(1); expect(response.items[0]).toMatchObject({ kind: "agent_permission", approvalId: "first", sessionId: f.session.id });
    expect(f.items.listEvents(submitted.workItemId)).toHaveLength(before);
  });
  it("keeps Agent permissions separate from step approvals and surfaces expired waiting runs", async () => {
    const f = fixture(), submitted = f.submit("step approval"), run = submitted.run!;
    f.items.updateRunControl(run.id, { status: "waiting" });
    const approval = f.approvals.request({ workItemId: run.workItemId, runId: run.id, stepId: "step", capabilityId: "fixture.read", inputHash: "fixture-hash", requestedBy: "system", sessionId: f.session.id, environment: "test", targetResource: "fixture" });
    const lookup = vi.spyOn(f.approvals, "listForRun");
    const current = await f.service.list({ offset: 0, limit: 30 });
    expect(current.items).toContainEqual(expect.objectContaining({ kind: "runtime_approval", approvalId: approval.id }));
    expect(lookup).not.toHaveBeenCalled();
    expect(current.items.some((item) => item.kind === "agent_permission")).toBe(false);
    const expired = new TaskAttentionService({ catalog: f.catalog, workItems: f.items, tasks: f.tasks, approvals: f.approvals, pendingPermissions: f.pending, now: () => new Date("2099-01-01T00:00:00Z") });
    const expiredItems = (await expired.list({ offset: 0, limit: 30 })).items;
    expect(expiredItems[0]?.summary).toContain("没有有效审批"); expect(expiredItems[0]?.approvalId).toBeUndefined();
  });
  it("shows paused messages, paginates exact totals and removes an old failure after a later success", async () => {
    const f = fixture(), first = f.submit("first"), queued = f.submit("queued");
    f.coordinator.finishRun({ sessionId: f.session.id, runId: first.run!.id, status: "failed", reason: "fixture error" });
    const paused = await f.service.list({ offset: 0, limit: 1 }); expect(paused.total).toBe(2); expect(paused.nextOffset).toBe(1);
    expect((await f.service.list({ offset: 0, limit: 30, kind: "paused_queue" })).items[0]?.summary).toContain("1条消息或任务");
    const resumed = f.coordinator.resumeQueue({ sessionId: f.session.id, expectedRuntimeVersion: f.items.getSessionRuntime(f.session.id)!.version, idempotencyKey: "resume-fixture" });
    expect(resumed.dispatched?.turn.turnId).toBe(queued.turn.turnId);
    f.coordinator.finishRun({ sessionId: f.session.id, runId: resumed.dispatched!.run.id, status: "succeeded" });
    const original = f.items.listRunsByStatus.bind(f.items);
    vi.spyOn(f.items, "listRunsByStatus").mockImplementation((statuses) => original(statuses).map((run) => ({ ...run, createdAt: "2026-10-15T00:00:00Z", updatedAt: run.id === first.run!.id ? "2026-10-16T00:00:00Z" : "2026-10-15T00:00:00Z" })));
    expect((await f.service.list({ offset: 0, limit: 30 })).items).toEqual([]);
  });
  it("excludes archived conversations and reports an unavailable Runner without inventing an empty healthy permission queue", async () => {
    const f = fixture(), first = f.submit("first");
    f.coordinator.finishRun({ sessionId: f.session.id, runId: first.run!.id, status: "failed", reason: "fixture error" });
    f.catalog.updateSession(f.session.id, { archived: true }); f.pending.mockRejectedValue(new Error("fixture down"));
    const response = await f.service.list({ offset: 0, limit: 30 });
    expect(response.items).toEqual([]); expect(response.issues[0]).toContain("无法读取");
  });
});
