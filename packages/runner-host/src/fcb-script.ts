import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

/**
 * fcb — 注入到 Agent 子进程 PATH 的小命令，通过 Bridge 出站 API
 * 把文件/消息发回当前飞书聊天。纯 node 实现，无外部依赖。
 */
const FCB_SCRIPT = `#!/usr/bin/env node
// fcb — 在 CodeBridge Agent 任务里把文件/消息发回当前聊天
// 任务: fcb tasks help；创建或修改计划必须由用户明确要求。
// 用法: fcb send <文件路径> | fcb say <消息> | fcb mention <对象引用> <消息> | fcb mention --bot <名称> <消息> | fcb alert status <状态> <证据或待办> | fcb deploy prepare [--publish] [--ref <commit>] | fcb deploy apply/status/cancel/rollback [release]
const path = require("node:path");
const fs = require("node:fs");

const api = process.env.FCB_API;
const token = process.env.FCB_TOKEN;
// Destination is resolved by Bridge from FCB_RUN_ID; never use FCB_CHAT_ID to send.
const runId = process.env.FCB_RUN_ID;

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

async function post(route, body) {
  const res = await fetch(api + route, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + token,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) fail("fcb: " + res.status + " " + text);
  console.log(text);
}

async function main() {
  if (!api || !token || !runId) {
    fail("fcb: 缺少 FCB_API/FCB_TOKEN/FCB_RUN_ID（仅在 CodeBridge 任务中可用）");
  }
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "ask") {
    if (rest.length < 3 || rest.length > 5) fail("用法：fcb ask 问题 选项一 选项二 [选项三] [选项四]");
    await post("/v1/agent-question", { runId, question: rest[0], choices: rest.slice(1) });
  } else if (cmd === "tasks") {
    const { runTaskCommand } = await import(${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve("@codebridge/core/task-cli")).href)});
    console.log(JSON.stringify(await runTaskCommand(rest, {api, token, runId}), null, 2));
  } else if (cmd === "deploy") {
    if (!runId) fail("fcb: 发布操作缺少当前任务身份，不能执行");
    const actions = {prepare: "prepare", apply: "publish", status: "status", cancel: "cancel", rollback: "rollback"};
    const action = actions[rest[0]];
    if (!action) fail("fcb: 发布操作支持 prepare/apply/status/cancel/rollback");
    const body = {runId, action};
    const args = rest.slice(1);
    if (action === "prepare") {
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--publish") body.publishAfterPrepare = true;
        else if (args[i] === "--ref" && args[i + 1] && !args[i + 1].startsWith("-")) body.ref = args[++i];
        else fail("fcb: 未识别的发布参数 " + args[i]);
      }
    } else {
      if (args.length > 1 || (args[0] && args[0].startsWith("-"))) fail("fcb: 请只提供一个发布编号或省略");
      if (args[0]) body.releaseId = args[0];
    }
    await post("/deploy/command", body);
  } else if (cmd === "send" && rest[0]) {
    await post("/outbound/file", {
      runId,
      path: path.resolve(rest[0]),
    });
  } else if (cmd === "say" && rest.length) {
    await post("/outbound/markdown", {
      runId,
      markdown: rest.join(" "),
    });
  } else if (cmd === "case" && rest[0] === "preview" && rest.length === 3) {
    await post("/outbound/case-preview", {runId, caseId: rest[1], text: rest[2]});
  } else if (cmd === "feishu") {
    await post("/v1/feishu-cli/exec", { runId, args: rest });
  } else if (cmd === "mention" && rest[0] === "--bot") {
    if (!rest[1] || rest.length < 3) fail("用法: fcb mention --bot <群内机器人名称> <消息>");
    await post("/outbound/mention", { runId, botName: rest[1], text: rest.slice(2).join(" ") });
  } else if (cmd === "mention" && rest[0] && rest.length > 1) {
    const refs = rest[0].split(",");
    if (refs.some(ref => !/^[ub][1-9][0-9]*$/.test(ref)) || refs.length > 20) fail("fcb: mention需要当前对话已登记的对象引用；多人用逗号分隔");
    await post("/outbound/mention", {
      runId,
      ref: refs.length === 1 ? refs[0] : refs,
      text: rest.slice(1).join(" "),
    });
  } else if (cmd === "alert" && rest[0] === "status" && rest[1] && rest.length > 2) {
    const parts = rest.slice(2);
    const names = [];
    let closureMode, subject, sourceRef, proposalId, ruleId;
    const incidentIds = [];
    while (["--notify", "--closure-mode", "--subject", "--source-ref", "--incident", "--proposal-id", "--rule-id"].includes(parts[0])) {
      const flag = parts[0], value = parts[1];
      if (!value || !value.trim() || value.startsWith("--")) fail("fcb: " + flag + " 需要参数");
      if (flag === "--notify") {
        if (value.length > 100 || Array.from(value).some((c) => c.charCodeAt(0) < 32)) fail("fcb: --notify 需要本群矩阵指定的姓名");
        names.push(value.trim());
        if (names.length > 20) fail("fcb: 一次最多指定20个提醒姓名");
      } else if (flag === "--closure-mode") {
        if (closureMode || !["direct", "propose", "confirm", "cancel"].includes(value)) fail("fcb: --closure-mode 需要 direct/propose/confirm 且只能指定一次");
        closureMode = value;
      } else if (flag === "--rule-id") {
        if (ruleId || !/^[A-Za-z0-9_-]{1,100}$/.test(value)) fail("fcb: ruleId无效");
        ruleId = value;
      } else if (flag === "--source-ref") {
        if (sourceRef || value.length > 100) fail("fcb: sourceRef无效");
        sourceRef = value;
      } else if (flag === "--proposal-id") {
        if (proposalId || value.length > 100) fail("fcb: proposalId无效");
        proposalId = value;
      } else if (flag === "--incident") {
        if (!/^om_[A-Za-z0-9_-]+$/.test(value) || incidentIds.length >= 50) fail("fcb: incidentId无效");
        incidentIds.push(value);
      } else {
        if (subject || value.length > 200) fail("fcb: --subject 需要显示标签且只能指定一次");
        subject = value;
      }
      parts.splice(0, 2);
    }
    if ((subject || sourceRef || proposalId || incidentIds.length) && !closureMode) fail("fcb: --subject 需要 --closure-mode");
    if (ruleId && (rest[1] !== "dismissed" || closureMode || names.length)) fail("fcb: ruleId仅用于持续规则dismissed");
    if (!parts.length) fail("fcb: 告警状态必须包含证据或具体待办");
    const notify = names.length === 1 ? names[0] : names.length ? names : undefined;
    await post("/outbound/alert-status", {runId, status: rest[1], summary: parts.join(" "), ...(ruleId ? {ruleId} : {}), ...(notify ? {notify} : {}), ...(closureMode ? {closure: {mode: closureMode, sourceRef, ...(proposalId ? {proposalId} : {}), ...(incidentIds.length ? {incidentIds} : {}), ...(subject ? {subject} : {})}} : {})});
  } else {
    fail("用法: fcb send <文件路径> | fcb say <消息> | fcb mention <对象引用> <消息> | fcb mention --bot <名称> <消息> | fcb alert status <状态> <证据或待办> | fcb deploy prepare [--publish] [--ref <commit>] | fcb deploy apply/status/cancel/rollback [release]");
  }
}

main().catch((err) => {
  if (process.argv[2] === "deploy" && ["EPERM", "EACCES"].includes(err.cause?.code)) {
    fail("fcb: 当前执行沙箱禁止本机网络，请使用 codebridge_deploy MCP 工具；不要关闭沙箱或重启服务。");
  }
  fail("fcb: " + (err instanceof Error ? err.message : String(err)));
});
`;

/** 把 fcb 写入 <dataDir>/bin/fcb 并加执行位，返回 bin 目录 */
export async function writeFcbScript(dataDir: string): Promise<string> {
  const binDir = path.join(dataDir, "bin");
  await fs.mkdir(binDir, { recursive: true });
  const file = path.join(binDir, "fcb");
  await fs.writeFile(file, FCB_SCRIPT, { mode: 0o755 });
  await fs.chmod(file, 0o755);
  return binDir;
}
