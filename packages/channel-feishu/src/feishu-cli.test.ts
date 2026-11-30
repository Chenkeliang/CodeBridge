import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FeishuCli } from "./feishu-cli.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("node:fs", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs")>(),
  existsSync: vi.fn(),
}));

const input = vi.fn();
const cli = new FeishuCli({ dataDir: "/tmp/feishu-cli-test", appId: "cli_bot", appSecret: "secret-fixture", domain: "https://open.feishu.cn" });

function mockOutput(payload: unknown, stderr = "", code = 0, hang = false) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: Object.assign(new EventEmitter(), { end: input }),
    kill: vi.fn((signal: string) => { queueMicrotask(() => child.emit("close", null, signal)); }),
  });
  vi.mocked(spawn).mockImplementation(() => {
    queueMicrotask(() => {
      child.stdout.write(JSON.stringify(payload));
      child.stderr.write(stderr);
      if (!hang) child.emit("close", code, null);
    });
    return child as unknown as ReturnType<typeof spawn>;
  });
  return child;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(existsSync).mockReturnValue(true);
  mockOutput({ ok: true, access_token: "private-token" });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("configures the existing app via stdin in an isolated CLI profile and redacts token output", async () => {
  expect(await cli.setup()).toEqual({ ok: true, access_token: "[REDACTED]" });
  const call = vi.mocked(spawn).mock.calls[0]!;
  expect(JSON.stringify(call[1])).not.toContain("secret-fixture");
  expect(call[1]).toEqual(expect.arrayContaining(["config", "init", "--app-id", "cli_bot", "--app-secret-stdin", "--name", "codebridge"]));
  expect(input).toHaveBeenCalledWith("secret-fixture");
  expect(call[2]).toMatchObject({ stdio: ["pipe", "pipe", "pipe"], env: { LARKSUITE_CLI_CONFIG_DIR: "/tmp/feishu-cli-test/feishu-cli" } });
});

it("uses split authorization with explicit scopes and completes only with a supplied device code", async () => {
  await cli.beginAuthorization();
  expect(vi.mocked(spawn).mock.calls[0]![1]).toEqual(expect.arrayContaining(["--profile", "codebridge", "auth", "login", "--scope", "contact:user:search", "--no-wait", "--json"]));
  await cli.completeAuthorization("device-code");
  expect(vi.mocked(spawn).mock.calls[1]![1]).toEqual(expect.arrayContaining(["--device-code", "device-code"]));
  await expect(cli.completeAuthorization("")).rejects.toThrow("授权码无效");
});

it("keeps bot group lookup and authorized user directory search as explicit separate identities", async () => {
  await cli.members("oc_alert");
  expect(vi.mocked(spawn).mock.calls[0]![1]).toEqual(expect.arrayContaining(["--as", "bot", "--chat-id", "oc_alert"]));
  await cli.searchUser("示例成员甲");
  expect(vi.mocked(spawn).mock.calls[1]![1]).toEqual(expect.arrayContaining(["--as", "user", "--query", "示例成员甲"]));
});

it("generates an authorization QR using the original URL and a relative output path", async () => {
  const url = "https://open.feishu.cn/auth?device=a%2Bb";
  const result = await cli.authorizationQr(url);
  expect(result.url).toBe(url);
  expect(result.qrCodePath).toMatch(/^\/tmp\/feishu-cli-test\/feishu-cli\/authorization-\d+\.png$/);
  expect(vi.mocked(spawn).mock.calls[0]![1]).toEqual(expect.arrayContaining(["auth", "qrcode", url, "--output"]));
  await expect(cli.authorizationQr("https://unrelated.example/auth")).rejects.toThrow("官方授权链接");
});

it("checks every gateway command and flag before spawning the CLI", async () => {
  for (const args of [
    ["auth","login"], ["config","show"], ["api","GET"], ["im","+messages-send"],
    ["im","+chat-members-list","--profile","other"], ["im","+chat-members-list","--as","user"],
    ["im","+chat-members-list","--chat-id","oc_other"], ["im","+chat-members-list","--chat-id","oc_example","--chat-id","oc_example"],
    ["im","+chat-messages-list","--download-resources"], ["im","+chat-messages-list","--user-id","ou_example"],
    ["im","+chat-messages-list","--page-size","51"], ["skills","read","../outside"],
  ]) await expect(cli.read(args,"oc_example")).rejects.toThrow();
  expect(spawn).not.toHaveBeenCalled();
  await expect(cli.read(["im","+chat-members-list","--chat-id","oc_other"],"oc_example")).rejects.toMatchObject({status:403});
  await cli.read(["im","+chat-members-list"],"oc_example_group");
  expect(vi.mocked(spawn).mock.calls[0]![1]).toEqual(expect.arrayContaining(["--chat-id","oc_example_group","--as","bot","--page-all"]));
});

it("returns local discovery and redacts credentials without destroying page cursors", async () => {
  mockOutput({ ok: true, data: { page_token: "next", access_token: "private", nested: { cookie: "private", authorization: "private" } } });
  for (const args of [["skills","list"],["schema","im","chat.members","get"],["im","+chat-members-list","--help"]]) {
    const {output} = await cli.read(args);
    expect(output).toEqual({ok:true,data:{page_token:"next",access_token:"[REDACTED]",nested:{cookie:"[REDACTED]",authorization:"[REDACTED]"}}});
  }
});

it("rejects oversized output and native CLI errors", async () => {
  for (const payload of [{ok:true,data:"x".repeat(65536)},{ok:false,error:"permission denied"}]) {
    mockOutput(payload);
    await expect(cli.read(["skills","list"])).rejects.toThrow();
  }
});

it("uses the native binary with a non-interactive stdin and fills missing launchd environment", async () => {
  for (const key of ["USER", "TMPDIR", "LANG"]) vi.stubEnv(key, undefined);
  await cli.read(["im", "+chat-members-list", "--member-types", "bot"], "oc_example_group");
  const [command, args, options] = vi.mocked(spawn).mock.calls[0]!;
  expect(command).toMatch(/[/\\]bin[/\\]lark-cli(?:\.exe)?$/);
  expect(args).toEqual(expect.arrayContaining(["im", "+chat-members-list", "--member-types", "bot"]));
  expect(options).toMatchObject({
    stdio: ["ignore", "pipe", "pipe"],
    env: { USER: os.userInfo().username, TMPDIR: os.tmpdir(), LANG: "en_US.UTF-8" },
  });
  expect(input).not.toHaveBeenCalled();
});

it("uses the package launcher only when the native binary is missing", async () => {
  vi.mocked(existsSync).mockReturnValue(false);
  await cli.install();
  const [command, args, options] = vi.mocked(spawn).mock.calls[0]!;
  expect(command).toBe(process.execPath);
  expect(args).toEqual([expect.stringMatching(/[/\\]scripts[/\\]run\.js$/), "--version"]);
  expect(options).toMatchObject({ stdio: ["ignore", "pipe", "pipe"] });
});

const privateStderr = [
  "Keychain denied (secret-fixture)",
  "Authorization: Bearer private-bearer",
  "Cookie: SID=private-cookie; SSID=second-cookie",
  '{"access_token":"private-token","refresh_token":"private-refresh"}',
  "Network retry " + "x".repeat(320),
].join("\n");

it.each(["timeout", "exit"] as const)("logs only bounded, redacted stderr on %s", async (mode) => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.useFakeTimers();
  const timeout = mode === "timeout";
  const child = mockOutput(timeout ? { ok: true } : "failed", privateStderr, 1, timeout);
  const pending = expect(cli.read(["skills", "list"])).rejects.toMatchObject({
    message: timeout ? "飞书查询超过 30 秒，请缩小查询范围后再试"
      : "飞书 CLI 执行失败（1），请运行 codebridge feishu-cli install/setup 检查安装与配置",
  });
  if (timeout) {
    await vi.advanceTimersByTimeAsync(29_999);
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  }
  await pending;
  expect(warn).toHaveBeenCalledTimes(1);
  const log = JSON.parse(warn.mock.calls[0]![0] as string);
  expect(log).toMatchObject({ event: "feishu_cli_failure", reason: timeout ? "timeout" : 1, native: true });
  expect(log.stderr).toContain("Keychain denied ([REDACTED])");
  expect(log.stderr).toHaveLength(300);
  expect(log.stderr).not.toMatch(/secret-fixture|private-|second-cookie/);
});
