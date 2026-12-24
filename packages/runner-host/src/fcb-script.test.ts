import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { writeFcbScript } from "./fcb-script.js";

const tmpDirs: string[] = [];
const executeFile = promisify(execFile);

afterAll(async () => {
  for (const dir of tmpDirs) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("writeFcbScript", () => {
  it("writes an executable fcb into <dataDir>/bin", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "fcb-data-"));
    tmpDirs.push(dataDir);

    const binDir = await writeFcbScript(dataDir);
    expect(binDir).toBe(path.join(dataDir, "bin"));

    const file = path.join(binDir, "fcb");
    const content = await fs.readFile(file, "utf8");
    expect(content.startsWith("#!/usr/bin/env node")).toBe(true);
    expect(content).toContain("FCB_CHAT_ID");
    expect(content).toContain('cmd === "mention"');
    expect(content).toContain('post("/outbound/mention"');
    expect(content).toContain("FCB_RUN_ID");

    const stat = await fs.stat(file);
    expect(stat.mode & 0o111).not.toBe(0);
  });

  it("is idempotent", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "fcb-data-"));
    tmpDirs.push(dataDir);
    await writeFcbScript(dataDir);
    await expect(writeFcbScript(dataDir)).resolves.toBe(
      path.join(dataDir, "bin"),
    );
  });
  it("submits a deployment request using only its trusted run identity", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "fcb-deploy-"));
    tmpDirs.push(dataDir);
    const binDir = await writeFcbScript(dataDir);
    const received: unknown[] = [];
    const server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      request.on("end", () => {
        expect(request.url).toBe("/deploy/command");
        received.push(JSON.parse(Buffer.concat(chunks).toString()));
        response.writeHead(200, {"content-type": "application/json"});
        response.end('{"message":"准备中"}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing address");
    const env = {...process.env, FCB_API: `http://127.0.0.1:${address.port}`, FCB_TOKEN: "token",
      FCB_CHAT_ID: "untrusted-chat", FCB_RUN_ID: "run-original"};
    try {
      await executeFile(path.join(binDir, "fcb"), ["deploy", "prepare", "--publish", "--ref", "HEAD"], {env});
      expect(received).toEqual([{runId: "run-original", action: "prepare", publishAfterPrepare: true, ref: "HEAD"}]);
      await expect(executeFile(path.join(binDir, "fcb"), ["deploy", "prepare", "--owner", "someone"], {env})).rejects.toThrow();
      await expect(executeFile(path.join(binDir, "fcb"), ["deploy", "apply"], {env: {...env, FCB_RUN_ID: ""}})).rejects.toThrow();
      expect(received).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("directs a sandbox-denied deploy call to the bound MCP tool without exposing credentials", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fcb-sandbox-"));
    tmpDirs.push(dir);
    const bin = await writeFcbScript(dir);
    const preload = path.join(dir, "network.cjs");
    await fs.writeFile(preload, 'global.fetch = async () => { throw Object.assign(new Error("fetch failed"), {cause:{code:"EPERM"}}); };');
    try {
      await executeFile(path.join(bin, "fcb"), ["deploy", "status"], {env: {
        ...process.env, NODE_OPTIONS: `--require=${preload}`, FCB_API: "http://127.0.0.1:19790",
        FCB_TOKEN: "must-not-leak", FCB_CHAT_ID: "oc_test", FCB_RUN_ID: "run_test",
      }});
      throw new Error("expected denial");
    } catch (error) {
      const stderr = (error as {stderr?: string}).stderr ?? "";
      expect(stderr).toContain("codebridge_deploy MCP");
      expect(stderr).not.toContain("must-not-leak");
    }
  });

});

it("fcb send sends Run identity and absolute path, never a guessed chat", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "fcb-send-"));
  tmpDirs.push(dataDir);
  const binDir = await writeFcbScript(dataDir);
  let received: unknown;
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      received = JSON.parse(Buffer.concat(chunks).toString());
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, fileName: "report.xlsx" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing address");
  try {
    await executeFile(path.join(binDir, "fcb"), ["send", "report.xlsx"], {
      cwd: dataDir,
      env: { ...process.env, FCB_API: `http://127.0.0.1:${address.port}`, FCB_TOKEN: "token", FCB_RUN_ID: "run_current", FCB_CHAT_ID: "conv_wrong", FCB_TOPIC_ID: "wrong" },
    });
    expect(received).toEqual({ runId: "run_current", path: path.join(await fs.realpath(dataDir), "report.xlsx") });
    await executeFile(path.join(binDir, "fcb"), ["case", "preview", "a".repeat(24), "请重试"], {
      cwd: dataDir,
      env: { ...process.env, FCB_API: `http://127.0.0.1:${address.port}`, FCB_TOKEN: "token", FCB_RUN_ID: "run_current" },
    });
    expect(received).toEqual({ runId: "run_current", caseId: "a".repeat(24), text: "请重试" });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});


it("fcb alert status sends the current Run and a structured state without a caller-selected target", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "fcb-alert-")); tmpDirs.push(dataDir);
  const bin = await writeFcbScript(dataDir);
  let received: { path?: string; body?: unknown } = {};
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      received = { path: request.url, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
      response.writeHead(200, { "content-type": "application/json" }); response.end('{"ok":true}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("missing address");
  try {
    await executeFile(path.join(bin, "fcb"), ["alert", "status", "waiting", "请确认补货计划"], {
      env: { ...process.env, FCB_API: `http://127.0.0.1:${address.port}`, FCB_TOKEN: "test", FCB_RUN_ID: "run_current", FCB_CHAT_ID: "oc_untrusted" },
    });
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
  expect(received).toEqual({ path: "/outbound/alert-status", body: { runId: "run_current", status: "waiting", summary: "请确认补货计划" } });
});

it("fcb tasks uses the shared task client with the injected current Run identity", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "fcb-task-command-")); tmpDirs.push(dataDir);
  const bin = await writeFcbScript(dataDir), received: Array<{ path: string; body: unknown; revision?: string; identity?: string; key?: string }> = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = []; request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      received.push({ path: request.url!, body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null, revision: request.headers["if-match"] as string | undefined,
        identity: request.headers["x-codebridge-run-id"] as string | undefined, key: request.headers["idempotency-key"] as string | undefined });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(request.method === "GET" ? { revision: "fixture-revision", tasks: [] } : { file: { id: "taskfile_fixture" } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("missing port");
  try {
    await executeFile(path.join(bin, "fcb"), ["tasks", "output", "fixture-report.md", "--key", "fixture-output"], { cwd: dataDir, env: { ...process.env,
      FCB_API: `http://127.0.0.1:${address.port}`, FCB_TOKEN: "fixture-token", FCB_RUN_ID: "run-original", FCB_CHAT_ID: "untrusted-destination" } });
    expect(received).toHaveLength(2);
    expect(received[1]).toMatchObject({ path: "/v1/management/agent-task-output", body: { runId: "run-original", path: path.join(await fs.realpath(dataDir), "fixture-report.md") },
      revision: "fixture-revision", identity: "run-original", key: "fixture-output" });
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});

it("fcb carries a matrix-specified recipient name without accepting a destination or actor", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "fcb-targeted-")); tmpDirs.push(dataDir);
  const bin = await writeFcbScript(dataDir);
  let received: unknown;
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    received = { route: req.url, body: JSON.parse(Buffer.concat(chunks).toString()) };
    res.end('{"ok":true}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  try {
    await executeFile(path.join(bin, "fcb"), ["alert", "status", "waiting", "--notify", "示例成员甲", "请核账"], {
      env: { ...process.env, FCB_API: `http://127.0.0.1:${address.port}`, FCB_TOKEN: "fixture", FCB_RUN_ID: "run-bound", FCB_CHAT_ID: "oc_wrong" },
    });
    expect(received).toEqual({ route: "/outbound/alert-status", body: { runId: "run-bound", status: "waiting", summary: "请核账", notify: "示例成员甲" } });
  } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});
