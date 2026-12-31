import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { SqliteEventStore } from "@codebridge/work-items";
import type { OutboundPublisher, OutboundRoute } from "./outbound-publishers.js";
import { resolveOutboundTarget, createBridgeApp, createOutboundApp, type OutboundBridge } from "./outbound-api.js";
import { createWebFrontendApp } from "./web-frontend.js";

const TOKEN = "test-token-12345";

function makeApp(overrides: Partial<OutboundBridge> = {}) {
  const calls: { file: unknown[]; markdown: unknown[]; mention: unknown[] } = {
    file: [],
    markdown: [],
    mention: [],
  };
  const bridge: OutboundBridge = {
    sendOutboundFile: async (chatId, rawPath, topicId) => {
      calls.file.push([chatId, rawPath, topicId]);
      return "report.csv";
    },
    sendOutboundMarkdown: async (chatId, markdown, topicId) => {
      calls.markdown.push([chatId, markdown, topicId]);
    },
    sendOutboundMention: async (chatId, ref, text, topicId) => {
      calls.mention.push([chatId, ref, text, topicId]);
    },
    ...overrides,
  };
  return { app: createOutboundApp(bridge, TOKEN), bridge, calls };
}

function post(path: string, body: unknown, token = TOKEN) {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
}

describe("createOutboundApp", () => {
  it("rejects missing/wrong token", async () => {
    const { app } = makeApp();
    const res = await app.request(
      post("/outbound/file", { chatId: "oc_1", path: "/tmp/x" }, "wrong"),
    );
    expect(res.status).toBe(401);
  });

  it("sends file and returns fileName", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(
      post("/outbound/file", { chatId: "oc_1", path: "/home/u/a.csv" }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, fileName: "report.csv" });
    expect(calls.file).toEqual([["oc_1", "/home/u/a.csv", undefined]]);
  });

  it("passes topicId through for topic-group replies", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(
      post("/outbound/file", {
        chatId: "oc_1",
        path: "/home/u/a.csv",
        topicId: "omt_1",
      }),
    );
    expect(res.status).toBe(200);
    expect(calls.file).toEqual([["oc_1", "/home/u/a.csv", "omt_1"]]);
  });

  it("400 on missing fields", async () => {
    const { app } = makeApp();
    const res = await app.request(post("/outbound/file", { chatId: "oc_1" }));
    expect(res.status).toBe(400);
  });

  it("maps bridge errors to 400 with message", async () => {
    const { app } = makeApp({
      sendOutboundFile: async () => {
        throw new Error("仅允许发送主目录内的文件");
      },
    });
    const res = await app.request(
      post("/outbound/file", { chatId: "oc_1", path: "/etc/hosts" }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "仅允许发送主目录内的文件" });
  });

  it("sends markdown", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(
      post("/outbound/markdown", { chatId: "oc_1", markdown: "进度 50%" }),
    );
    expect(res.status).toBe(200);
    expect(calls.markdown).toEqual([["oc_1", "进度 50%", undefined]]);
  });

  it("sends a scoped mention request", async () => {
    const { app, calls } = makeApp();
    const res = await app.request(
      post("/outbound/mention", {
        chatId: "oc_1",
        ref: "u1",
        text: "发布已经完成",
        topicId: "omt_1",
      }),
    );

    expect(res.status).toBe(200);
    expect(calls.mention).toEqual([
      ["oc_1", "u1", "发布已经完成", "omt_1"],
    ]);
  });

  it("mounts WorkItem routes on the Bridge app", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codebridge-mount-"));
    const store = new SqliteEventStore(path.join(directory, "events.sqlite"));
    const { bridge } = makeApp();
    const app = createBridgeApp(bridge, TOKEN, store);

    const response = await app.request(
      post("/v1/work-items", {
        conversation_id: "conv_01JMOUNT",
        title: "验证路由装配",
        agent_id: "pi-investigator",
        mode: "investigation",
        message: "读取项目状态",
      }),
    );

    expect(response.status).toBe(201);
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("mounts the Skill control plane on the Bridge app", async () => {
    const store = new SqliteEventStore(":memory:");
    const { bridge } = makeApp();
    const skillApp = new Hono().get("/v1/skills", (c) => c.json({ skills: [] }));
    const app = createBridgeApp(
bridge,
TOKEN,
store,
undefined,
undefined,
undefined,
undefined,
undefined,
undefined,
skillApp
);

    const response = await app.request("/v1/skills", {
      headers: { authorization: `Bearer ${TOKEN}` },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ skills: [] });
    store.close();
  });

  it("serves the Workbench shell without a bearer token", async () => {
    const store = new SqliteEventStore(":memory:");
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codebridge-web-mount-"));
    fs.writeFileSync(path.join(directory, "index.html"), "<title>CodeBridge Workbench</title>");
    const webFrontendApp = createWebFrontendApp({ staticDirectory: directory, token: TOKEN });
    const { bridge } = makeApp();
    const app = createBridgeApp(
      bridge,
      TOKEN,
      store,
      undefined,
      undefined,
      undefined,
      webFrontendApp,
    );

    const response = await app.request("/workbench/");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(await response.text()).toContain("CodeBridge Workbench");
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("keeps API and outbound routes protected when the Workbench is public", async () => {
    const store = new SqliteEventStore(":memory:");
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codebridge-web-auth-"));
    fs.writeFileSync(path.join(directory, "index.html"), "<title>CodeBridge Workbench</title>");
    const webFrontendApp = createWebFrontendApp({ staticDirectory: directory, token: TOKEN });
    const { bridge } = makeApp();
    const app = createBridgeApp(
      bridge,
      TOKEN,
      store,
      undefined,
      undefined,
      undefined,
      webFrontendApp,
    );

    const workItemsResponse = await app.request("/v1/work-items");
    expect(workItemsResponse.status).toBe(401);

    const outboundResponse = await app.request(
      new Request("http://localhost/outbound/file", { method: "POST" }),
    );
    expect(outboundResponse.status).toBe(401);
    store.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
});

describe("Run-bound outbound routing", () => {
  it("accepts case previews only in the private Feishu session bound to the notice", async () => {
    let conversationId = "oc_example_private|";
    let sessionId = "s";
    const store = {
      getRun: () => ({ id: "run", status: "running", turnId: "t", sessionId: "s" }),
      getTurn: () => ({ message: { actorRef: { channel: "feishu", id: "ou_owner" } } }),
      listDeliveries: (channel: string, _surface?: string, source?: string) => channel !== "feishu" ? [] : [
        { runId: "run", turnId: "t", conversationId, sessionId, replyToMessageId: source ?? "om_reply" },
      ],
    } as unknown as SqliteEventStore;
    const { bridge } = makeApp({ previewCaseReply: async (_, text, actor, chat, bound) => {
      expect([text, actor, chat]).toEqual(["请核实", "ou_owner", "oc_example_private"]);
      if (!bound("om_notice")) throw Error("wrong session");
    } });
    const app = createOutboundApp(bridge, TOKEN, { workItemStore: store });
    const request = (extra = {}) => app.request(post("/outbound/case-preview",
      { runId: "run", caseId: "f".repeat(24), text: "请核实", ...extra }));
    expect((await request()).status).toBe(200);
    expect((await request({chatId:"oc_other"})).status).toBe(403);
    sessionId = "different";
    expect((await request()).status).toBe(403);
    conversationId = "oc_example_group|om_topic";
    expect((await request()).status).toBe(403);
  });

  function storeFor(conversationId = "oc_source|om_topic", channel = "feishu") {
    return {
      getRun: (id: string) => id === "run_current" ? { id, turnId: "turn_current", status: "running" } : undefined,
      listDeliveries: (name: string) => name === channel ? [
        { runId: "run_old", turnId: "turn_old", conversationId: "oc_wrong|" },
        { runId: "run_current", turnId: "turn_current", conversationId },
      ] : [],
    } as unknown as SqliteEventStore;
  }

  it.each(["file", "markdown", "mention"])("routes %s by persisted Run and ignores supplied recipient", async (kind) => {
    const { bridge, calls } = makeApp();
    const app = createBridgeApp(bridge, TOKEN, storeFor());
    const response = await app.request(post(`/outbound/${kind}`, {
      runId: "run_current", chatId: "conv_internal", topicId: "wrong_topic",
      path: "/home/u/report.xlsx", markdown: "hello", ref: "owner", text: "hello",
    }));
    expect(response.status).toBe(200);
    expect(calls[kind as keyof typeof calls][0]).toEqual(kind === "file"
      ? ["oc_source", "/home/u/report.xlsx", "om_topic"]
      : kind === "markdown" ? ["oc_source", "hello", "om_topic"]
      : ["oc_source", "owner", "hello", "om_topic"]);
  });

  it("keeps Telegram delivery on its own channel", () => {
    expect(resolveOutboundTarget(storeFor("telegram:-42|17", "telegram"), "run_current"))
      .toEqual({ chatId: "telegram:-42", topicId: "17" });
  });

  it.each(["conv_internal", "ou_person", "employee123"])("rejects invalid persisted target %s", (id) => {
    expect(() => resolveOutboundTarget(storeFor(id), "run_current")).toThrow("outbound_invalid_destination");
  });

  it("rejects missing, unknown, finished and ambiguous Runs without sending", async () => {
    const { bridge, calls } = makeApp();
    const store = storeFor();
    const app = createBridgeApp(bridge, TOKEN, store);
    for (const runId of [undefined, "unknown"]) {
      expect((await app.request(post("/outbound/file", { runId, chatId: "oc_override", path: "/tmp/a.xlsx" }))).status).toBe(400);
    }
    const finished = { ...store, getRun: () => ({ id: "run_current", status: "completed", turnId: "turn_current" }) } as unknown as SqliteEventStore;
    expect(() => resolveOutboundTarget(finished, "run_current")).toThrow("outbound_active_run_required");
    const ambiguous = { ...store, listDeliveries: () => [{ runId: "run_current", turnId: "turn_current", conversationId: "oc_source|" }] } as unknown as SqliteEventStore;
    expect(() => resolveOutboundTarget(ambiguous, "run_current")).toThrow("outbound_source_required");
    const web = { ...store, listDeliveries: () => [] } as unknown as SqliteEventStore;
    expect(() => resolveOutboundTarget(web, "run_current")).toThrow("outbound_source_required");
    expect(calls.file).toEqual([]);
  });
});

describe("Publisher-token outbound routing", () => {
  const PUBLISHER = {
    label: "daily-report",
    token: "publisher-token-abcdefghijklmnop",
    chatId: "oc_bound",
    topicId: "om_bound",
    routes: ["file", "markdown", "mention"] as OutboundRoute[],
  };

  function publisherApp(publishers: OutboundPublisher[] = [PUBLISHER]) {
    const { bridge, calls } = makeApp();
    const store = {
      getRun: () => undefined,
      listDeliveries: () => [],
    } as unknown as SqliteEventStore;
    const app = createBridgeApp(
bridge,
TOKEN,
store,
undefined,
undefined,
undefined,
undefined,
undefined,
undefined,
undefined,
() => publishers
);
    return { app, calls };
  }

  it("sends without a runId and ignores the recipient in the body", async () => {
    const { app, calls } = publisherApp();
    const response = await app.request(post("/outbound/markdown", {
      chatId: "oc_elsewhere", topicId: "om_elsewhere", markdown: "收盘复盘",
    }, PUBLISHER.token));
    expect(response.status).toBe(200);
    expect(calls.markdown).toEqual([["oc_bound", "收盘复盘", "om_bound"]]);
  });

  it("still requires a runId from the runner token", async () => {
    const { app, calls } = publisherApp();
    const response = await app.request(post("/outbound/markdown", { chatId: "oc_1", markdown: "hi" }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: expect.stringContaining("outbound_run_required") });
    expect(calls.markdown).toEqual([]);
  });

  it("does not let a publisher token reach non-outbound routes", async () => {
    const { app } = publisherApp();
    const response = await app.request("/v1/work-items", {
      headers: { authorization: `Bearer ${PUBLISHER.token}` },
    });
    expect(response.status).toBe(401);
  });

  it("refuses a route the publisher was not granted", async () => {
    const { app, calls } = publisherApp([{ ...PUBLISHER, routes: ["markdown"] }]);
    const response = await app.request(post("/outbound/file", { path: "/home/u/a.csv" }, PUBLISHER.token));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: expect.stringContaining("outbound_route_forbidden") });
    expect(calls.file).toEqual([]);
  });

  it("reads the publisher list per request so rotation needs no restart", async () => {
    let live: OutboundPublisher[] = [];
    const { bridge, calls } = makeApp();
    const store = { getRun: () => undefined, listDeliveries: () => [] } as unknown as SqliteEventStore;
    const app = createBridgeApp(
bridge,
TOKEN,
store,
undefined,
undefined,
undefined,
undefined,
undefined,
undefined,
undefined,
() => live
);
    expect((await app.request(post("/outbound/markdown", { markdown: "hi" }, PUBLISHER.token))).status).toBe(401);
    live = [PUBLISHER];
    expect((await app.request(post("/outbound/markdown", { markdown: "hi" }, PUBLISHER.token))).status).toBe(200);
    expect(calls.markdown).toEqual([["oc_bound", "hi", "om_bound"]]);
  });

  it("rejects an unknown token on outbound routes", async () => {
    const { app, calls } = publisherApp();
    const response = await app.request(post("/outbound/markdown", { markdown: "hi" }, "publisher-token-wrong-000000000"));
    expect(response.status).toBe(401);
    expect(calls.markdown).toEqual([]);
  });
});

describe("Feishu CLI gateway caller boundary", () => {
  it("limits a delegated credential to its active run and Feishu delivery",async()=>{
    const {bridge}=makeApp({readFeishuCli:async()=>({ok:true})});
    const store={getRun:()=>({id:"run_example",status:"running",turnId:"turn_example"}),
      listDeliveries:(channel:string)=>channel==="feishu"?[{runId:"run_example",turnId:"turn_example",
        conversationId:"oc_example|omt_a",replyToMessageId:"om_example"}]:[]} as unknown as SqliteEventStore;
    let current=true;
    const app=createOutboundApp(bridge,TOKEN,{workItemStore:store,
      trustedRun:(id,key)=>current && id==="run_example" && key==="scoped"});
    const request=(route:string,id="run_example")=>app.request(post(route,{runId:id,args:["im","+chat-messages-list"]},"scoped"));
    expect((await request("/v1/feishu-cli/exec")).status).toBe(200);
    expect((await request("/v1/feishu-cli/exec","run_other")).status).toBe(401);
    expect((await request("/deploy/command")).status).toBe(401);
    expect((await request("/outbound/alert-status")).status).toBe(401);
    current=false;
    expect((await request("/v1/feishu-cli/exec")).status).toBe(401);
  });
  it("binds L1 to a running Feishu delivery and keeps L0 independent of a channel", async () => {
    let status = "running", channel = "feishu";
    const calls: unknown[] = [];
    const { bridge } = makeApp({ readFeishuCli: async (args, context) => { calls.push({args,context}); return {ok:true}; } });
    const store = {
      getRun: () => ({id:"run_example",status,turnId:"turn_example"}),
      listDeliveries: (kind: string) => kind === channel ? [{runId:"run_example",turnId:"turn_example",conversationId:channel === "feishu" ? "oc_example_group|omt_example" : "telegram:123|topic",replyToMessageId:"om_example"}] : [],
    } as unknown as SqliteEventStore;
    const app = createOutboundApp(bridge,TOKEN,{workItemStore:store});
    const query = (args: string[]) => app.request(post("/v1/feishu-cli/exec",{runId:"run_example",args,chatId:"oc_forged"}));
    expect((await query(["im","+chat-members-list"])).status).toBe(200);
    expect(calls[0]).toMatchObject({context:{chatId:"oc_example_group",topicId:"omt_example"}});
    channel="telegram";
    expect((await query(["im","+chat-messages-list"])).status).toBe(403);
    expect((await query(["skills","list"])).status).toBe(200);
    status="succeeded";
    expect((await query(["skills","list"])).status).toBe(403);
    expect(calls).toHaveLength(2);
    expect((await app.request(post("/v1/feishu-cli/exec",{runId:"run_example",args:["skills","list"]},"wrong"))).status).toBe(401);
  });
});

it("logs only a verified Run, safe command label, status and elapsed time", async () => {
  const log = vi.spyOn(console, "info").mockImplementation(() => {});
  const { bridge } = makeApp({ readFeishuCli: async (args) => {
    if (args[0] !== "im") throw new Error("fixture-sensitive-error");
    return { output: "fixture-message" };
  } });
  const store = {
    getRun: (id: string) => id === "run_fixture" ? { id, status: "running", turnId: "turn_fixture" } : undefined,
    listDeliveries: (channel: string) => channel === "feishu" ? [{ runId: "run_fixture", turnId: "turn_fixture", conversationId: "oc_fixture|omt_fixture", replyToMessageId: "om_fixture" }] : [],
  } as unknown as SqliteEventStore;
  const app = createOutboundApp(bridge, TOKEN, { workItemStore: store });
  try {
    const call = (runId: string, args: string[]) => app.request(post("/v1/feishu-cli/exec", { runId, args, text: "fixture-user-text" }));
    expect((await call("run_fixture", ["im", "+chat-members-list", "--member-types", "bot"])).status).toBe(200);
    expect((await call("run_fixture", ["schema", "fixture-sensitive-param"])).status).toBe(400);
    expect((await call("fixture-secret-id", ["skills", "list"])).status).toBe(403);
    expect(log.mock.calls.map(([line]) => JSON.parse(line as string))).toEqual([
      { event: "feishu_cli_exec", runId: "run_fixture", command: "im +chat-members-list", status: "ok", ms: expect.any(Number) },
      { event: "feishu_cli_exec", runId: "run_fixture", command: "schema", status: "error", ms: expect.any(Number) },
      { event: "feishu_cli_exec", command: "unknown", status: "error", ms: expect.any(Number) },
    ]);
  } finally { log.mockRestore(); }
});

it("uses only the bound followup source and drops results after revocation", async () => {
  let current = true, revoke = false;
  const scope = {chatId:"oc_example",topicId:"om_root",sourceMessageId:"om_source",creatorId:"ou_user"};
  const readFeishuCli = vi.fn(), readFollowupThread = vi.fn(async () => {
    if (revoke) current = false;
    return {ok:true};
  });
  const {bridge} = makeApp({readFeishuCli, readFollowupThread});
  const app = createOutboundApp(bridge, TOKEN, {
    workItemStore: {getRun: () => ({id:"run_example",status:"running"})} as unknown as SqliteEventStore,
    followupSource: () => current ? scope : undefined,
  });
  const query = () => app.request(post("/v1/feishu-cli/exec", {runId:"run_example",args:["im","+chat-messages-list"]}));
  expect((await query()).status).toBe(200);
  revoke = true;
  expect((await query()).status).toBe(403);
  expect(readFeishuCli).not.toHaveBeenCalled();
});
