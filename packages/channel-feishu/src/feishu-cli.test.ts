import { beforeEach, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { FeishuCli } from "./feishu-cli.js";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));
const input = vi.fn();
const cli = new FeishuCli({ dataDir: "/tmp/feishu-cli-test", appId: "cli_bot", appSecret: "secret-fixture", domain: "https://open.feishu.cn" });
beforeEach(() => { vi.clearAllMocks(); vi.mocked(execFile).mockImplementation(((_command: unknown, _args: unknown, _options: unknown, callback: (error: unknown, stdout: string) => void) => {
  queueMicrotask(() => callback(null, JSON.stringify({ ok: true, access_token: "private-token" })));
  return { stdin: { end: input } };
}) as never); });

it("configures the existing app via stdin in an isolated CLI profile and redacts token output", async () => {
  expect(await cli.setup()).toEqual({ ok: true, access_token: "[REDACTED]" });
  const call = vi.mocked(execFile).mock.calls[0]!;
  expect(JSON.stringify(call[1])).not.toContain("secret-fixture");
  expect(call[1]).toEqual(expect.arrayContaining(["config", "init", "--app-id", "cli_bot", "--app-secret-stdin", "--name", "codebridge"]));
  expect(input).toHaveBeenCalledWith("secret-fixture");
  expect(call[2]).toMatchObject({ env: { LARKSUITE_CLI_CONFIG_DIR: "/tmp/feishu-cli-test/feishu-cli" } });
});

it("uses split authorization with explicit scopes and completes only with a supplied device code", async () => {
  await cli.beginAuthorization();
  expect(vi.mocked(execFile).mock.calls[0]![1]).toEqual(expect.arrayContaining(["--profile", "codebridge", "auth", "login", "--scope", "contact:user:search", "--no-wait", "--json"]));
  await cli.completeAuthorization("device-code");
  expect(vi.mocked(execFile).mock.calls[1]![1]).toEqual(expect.arrayContaining(["--device-code", "device-code"]));
  await expect(cli.completeAuthorization("")).rejects.toThrow("授权码无效");
});

it("keeps bot group lookup and authorized user directory search as explicit separate identities", async () => {
  await cli.members("oc_alert");
  expect(vi.mocked(execFile).mock.calls[0]![1]).toEqual(expect.arrayContaining(["--as", "bot", "--chat-id", "oc_alert"]));
  await cli.searchUser("示例成员甲");
  expect(vi.mocked(execFile).mock.calls[1]![1]).toEqual(expect.arrayContaining(["--as", "user", "--query", "示例成员甲"]));
});

it("generates an authorization QR using the original URL and a relative output path", async () => {
  const url = "https://open.feishu.cn/auth?device=a%2Bb";
  const result = await cli.authorizationQr(url);
  expect(result.url).toBe(url);
  expect(result.qrCodePath).toMatch(/^\/tmp\/feishu-cli-test\/feishu-cli\/authorization-\d+\.png$/);
  expect(vi.mocked(execFile).mock.calls[0]![1]).toEqual(expect.arrayContaining(["auth", "qrcode", url, "--output"]));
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
  expect(execFile).not.toHaveBeenCalled();
  await expect(cli.read(["im","+chat-members-list","--chat-id","oc_other"],"oc_example")).rejects.toMatchObject({status:403});
  await cli.read(["im","+chat-members-list"],"oc_example_group");
  expect(vi.mocked(execFile).mock.calls[0]![1]).toEqual(expect.arrayContaining(["--chat-id","oc_example_group","--as","bot","--page-all"]));
});

it("returns local discovery and redacts credentials without destroying page cursors", async () => {
  vi.mocked(execFile).mockImplementation(((_cmd: unknown,_args:unknown,_options:unknown,callback:(error:unknown,stdout:string)=>void)=>{
    queueMicrotask(()=>callback(null,JSON.stringify({ok:true,data:{page_token:"next",access_token:"private",nested:{cookie:"private",authorization:"private"}}})));
    return {stdin:{end:input}};
  }) as never);
  for (const args of [["skills","list"],["schema","im","chat.members","get"],["im","+chat-members-list","--help"]]) {
    const {output} = await cli.read(args);
    expect(output).toEqual({ok:true,data:{page_token:"next",access_token:"[REDACTED]",nested:{cookie:"[REDACTED]",authorization:"[REDACTED]"}}});
  }
});

it("rejects oversized output and native CLI errors", async () => {
  for (const payload of [{ok:true,data:"x".repeat(65536)},{ok:false,error:"permission denied"}]) {
    vi.mocked(execFile).mockImplementation(((_cmd:unknown,_args:unknown,_options:unknown,callback:(error:unknown,stdout:string)=>void)=>{
      queueMicrotask(()=>callback(null,JSON.stringify(payload)));return {stdin:{end:input}};
    }) as never);
    await expect(cli.read(["skills","list"])).rejects.toThrow();
  }
});

it("bounds gateway reads and rejects a terminated CLI even with partial JSON output", async () => {
  vi.mocked(execFile).mockImplementation(((_command: unknown, _args: unknown, _options: unknown, callback: (error: unknown, stdout: string) => void) => {
    queueMicrotask(() => callback({ killed: true, signal: "SIGTERM" }, '{"ok":'));
    return { stdin: { end: input } };
  }) as never);
  await expect(cli.read(["skills", "list"])).rejects.toThrow("超过 30 秒");
  expect(vi.mocked(execFile).mock.calls[0]![2]).toMatchObject({ timeout: 30_000 });
});
