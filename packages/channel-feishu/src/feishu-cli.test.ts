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

const missingReaction={ok:false,identity:"user",error:{
  type:"authorization",subtype:"missing_scope",missing_scopes:["im:message.reactions:read"]}};
function queueOutput(payload:unknown, error=false) {
  vi.mocked(spawn).mockImplementationOnce(()=>{
    const child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stderr:new PassThrough()});
    queueMicrotask(()=>{(error?child.stderr:child.stdout).write(JSON.stringify(payload));child.emit("close",error?3:0)});
    return child as unknown as ReturnType<typeof spawn>;
  });
}
it("reads only the four fixed IM endpoints when the personal shortcut insists on reactions", async()=>{
  const record={message_id:"om_1",chat_id:"oc_room",msg_type:"text",sender:{id:"ou_1",sender_name:"Peer",sender_type:"user"},
    create_time:"1780000000000",mentions:[{id:"ou_me",key:"@_user_1",name:"Me"}],body:{content:JSON.stringify({text:"@_user_1 check 425"})},message_position:9};
  const data=(items:unknown[])=>({ok:true,identity:"user",data:{items,has_more:false}});
  queueOutput(missingReaction,true);
  queueOutput(data([{id:"om_1",meta_data:{message_id:"om_1",chat_id:"oc_room"}}]));
  queueOutput(data([record]));
  queueOutput(data([{chat_id:"oc_room",name:"Room",chat_mode:"group"}]));
  const fresh=new FeishuCli({dataDir:"/tmp/fixture",appId:"cli_demo",appSecret:"demo",domain:"https://open.feishu.cn"});
  const r=await fresh.personalPage({kind:"search",start:"2026-01-01T00:00:00Z",end:"2026-01-02T00:00:00Z",atMe:true});
  expect(r.messages).toMatchObject([{chat_type:"group",chat_name:"Room",content:"@Me check 425",sender:{name:"Peer"}}]);
  queueOutput(data([record]));
  expect((await fresh.personalPage({kind:"message",id:"om_1"})).messages).toMatchObject([{message_id:"om_1"}]);
  queueOutput(data([record]));
  await fresh.personalPage({kind:"chat",chat:"oc_room",start:"2026-01-01T00:00:00Z"});
  queueOutput(data([{...record,thread_id:"omt_thread",parent_id:"om_source"}]));
  expect((await fresh.personalPage({kind:"thread",thread:"omt_thread"})).messages).toMatchObject([{reply_to:"om_source"}]);
  const calls=vi.mocked(spawn).mock.calls.map(x=>x[1] as string[]);
  expect(calls.map(a=>a[4])).toContain("/open-apis/im/v1/messages/search");
  expect(calls.filter(a=>a.includes("api"))).toHaveLength(6);
  expect(calls.every(a=>a.includes("user")&&!a.includes("--yes")&&!a.includes("bot"))).toBe(true);
  expect(JSON.stringify(calls)).not.toMatch(/reactions\/|messages-reply|check 425/);
  queueOutput(data([{...record,message_id:"om_other"}]));
  await expect(fresh.personalPage({kind:"message",id:"om_1"})).rejects.toThrow();
});
it("never substitutes other identities, permissions or writes and accepts an explicitly empty task page",async()=>{
  queueOutput({...missingReaction,error:{...missingReaction.error,missing_scopes:["im:message:readonly"]}},true);
  await expect(cli.personalPage({kind:"message",id:"om_1"})).rejects.toThrow();
  queueOutput(missingReaction,true);
  await expect(cli.personalReply({message:"om_1",thread:false},"ok","once")).rejects.toThrow();
  queueOutput({ok:true,identity:"user",data:{items:null,has_more:false,page_token:""}});
  expect(await cli.personalPage({kind:"tasks"})).toMatchObject({items:[]});
  expect(spawn).toHaveBeenCalledTimes(3);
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

it("checks exact user grants for each reply type without sending",async()=>{
  const user={available:true,openId:"ou_local",scope:"im:message:readonly im:message.send_as_user"};
  mockOutput({appId:"cli_bot",identities:{user}});
  expect(await cli.personalCanReply("ou_local","im")).toBe(true);
  expect(await cli.personalCanReply("ou_other","im")).toBe(false);
  expect(await cli.personalCanReply("ou_local","comment")).toBe(false);
  mockOutput({appId:"cli_bot",identities:{user:{...user,scope:"im:message.send_as_user_extra docs:document.comment:create"}}});
  expect(await cli.personalCanReply("ou_local","im")).toBe(false);
  expect(await cli.personalCanReply("ou_local","comment")).toBe(true);
  expect(vi.mocked(spawn).mock.calls.every(c=>c[1]?.includes("status"))).toBe(true);
});

it("binds the private CLI to a matching codebridge user and never passes draft text as argv", async () => {
  const info={identity:"user",appId:"cli_bot",profile:"codebridge",available:true,onBehalfOf:{openId:"ou_local",userName:"Local"}};
  mockOutput(info);
  await expect(cli.personalAccount("ou_local")).resolves.toBe("Local");
  await expect(cli.personalAccount("ou_other")).rejects.toThrow("本机所有者");
  mockOutput({...info,appId:"cli_other"});
  await expect(cli.personalAccount("ou_local")).rejects.toThrow();
  mockOutput({ok:true,identity:"user",data:{message_id:"om_result"}});
  const text="@private.txt";
  await cli.personalReply({message:"om_native",thread:true},text,"send-key");
  expect(vi.mocked(spawn).mock.calls.at(-1)![1]).toEqual(expect.arrayContaining([
    "--profile","codebridge","im","+messages-reply","--as","user","--reply-in-thread","--idempotency-key","send-key","--text","-",
  ]));
  expect(vi.mocked(spawn).mock.calls.at(-1)![1]).not.toContain(text);
  expect(input).toHaveBeenLastCalledWith(text);
  await cli.personalReply({url:"https://example.feishu.cn/docx/Demo",comment:"12"},"核对完毕","reply-key");
  expect(input).toHaveBeenLastCalledWith(JSON.stringify([{type:"text",text:"核对完毕"}]));
  mockOutput({ok:true,identity:"bot",data:{}});
  await expect(cli.personalPage({kind:"tasks"})).rejects.toThrow();
  await expect(cli.read(["im","+messages-search","--is-at-me"],"oc_demo")).rejects.toThrow();
});

it("refuses untrusted recipient or CLI option substitutions before spawning a user process",async()=>{
  const url="https://example.feishu.cn/docx/Demo";
  await expect(cli.personalReply({url,comment:"--help"},"text","reply-key")).rejects.toThrow();
  await expect(cli.personalReply({url:"https://example.net/docx/name",comment:"123"},"text","reply-key")).rejects.toThrow();
  await expect(cli.personalPage({kind:"chat",chat:"--profile",start:"2026-12-01T00:00:00Z"})).rejects.toThrow();
  await expect(cli.personalPage({kind:"replies",url,comment:"--as"})).rejects.toThrow();
  expect(spawn).not.toHaveBeenCalled();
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
