import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const TASK_COMMAND_HELP = `CodeBridge任务命令（配置检查版本，执行与补发使用持久幂等标识）
  tasks list
  tasks show <任务ID>
  tasks runs <任务ID> [--offset <数量>]
  tasks preflight --file <任务JSON>
  tasks create --file <任务JSON>       默认保存为暂停状态
  tasks follow --file <跟进JSON>       当前飞书请求登记有期限的跟进；来源由后端绑定
  tasks observe --file <观察JSON>      后台仅上报本轮waiting/progress/completed/blocked
  tasks edit <任务ID> --file <任务JSON>
  tasks pause|resume|run <任务ID> [--acknowledge-unknown <已核对的运行记录ID>] [--key <操作标识>]
  tasks result <任务ID> <运行记录ID>
  tasks retry|resend|acknowledge <任务ID> <运行记录ID> [--acknowledge-unknown <已核对的运行记录ID>] [--key <操作标识>]
  tasks output <文件路径>              仅登记当前正在执行的任务结果，不发送消息
任务JSON必填：name、prompt、agentId、cwd、schedule、timezone；可选skills、dependencies、model、effort、permissionMode、target、notification、catchUp、enabled。
任务和跟进可声明 dependencies，例如 {"cli":["git"],"mcp":["codebridge-internal"]}。预检不执行命令，不验证登录或握手。
间隔任务可加 watch，例如 {"source":"git_head","maxIntervalMinutes":60,"skipInitial":true}。只读项目根目录 Git HEAD。首次默认分析，skipInitial 只留基线；后续无变化跳过 Agent，间隔可翻倍至指定上限，变化后恢复。手动运行直接分析。
原群话题跟进仅支持 watch.source 为 feishu_topic，按原话题变化触发；还需轮询外部状态时请省略 watch。不可指定命令或参数。
跟进JSON必填 name、prompt；可选 skills、condition、intervalMinutes（默认1）、timeoutMinutes（默认30，须大于间隔）。截止时只汇总，不再查询。
观察JSON必填 status、summary，progress 需稳定 key；可附 checkpoint 和实际核验区间 coveredFrom、coveredThrough（成对的带时区 ISO 时间）。
跟进另可声明 sources 名称数组，观察按 evidence 数组分别提供 source、coveredFrom、coveredThrough，不合并填报；只计入全部来源均实查的时段。
例：schedule可填“每天09:00”“每30分钟”“30分钟后”或五段Cron。target默认仅本地，通知默认最终结果。
retry创建新会话重新执行；resend只发送已保存结果。acknowledge只在人核对后标记无需补发，不代表平台已读。结果不明时须先核对，再显式提供--acknowledge-unknown及已核对的运行记录ID。`;

/** Shared by the installed CLI and the actual fcb injected into Agent PATH. */
export async function runTaskCommand(args: string[], context: { api: string; token: string; runId?: string; fetch?: typeof fetch }): Promise<unknown> {
  if (!args.length || ["help", "--help", "-h"].includes(args[0]!)) return { help: TASK_COMMAND_HELP };
  const [action, ...rest] = args;
  const positionals: string[] = [], flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const value = rest[i]!;
    if (["--acknowledge-unknown", "--file", "--key", "--offset", "--run-id"].includes(value) && rest[i + 1] && !rest[i + 1]!.startsWith("--")) flags[value.slice(2)] = rest[++i]!;
    else if (value.startsWith("--")) throw new Error(`未识别的任务参数：${value}`);
    else positionals.push(value);
  }
  if (!["list", "show", "runs", "result", "output", "create", "edit", "preflight", "pause", "resume", "run", "retry", "resend", "acknowledge", "follow", "observe"].includes(action!)) throw new Error("未知任务命令，请运行tasks help查看完整用法");
  const endpoint = new URL(context.api);
  if (!["http:", "https:"].includes(endpoint.protocol) || !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)) throw new Error("任务管理仅连接本机Bridge地址");
  const fetchImpl = context.fetch ?? globalThis.fetch;
  const base = context.api.replace(/\/$/, "");
  const read = async (route: string, method = "GET", body?: unknown, revision?: string): Promise<any> => {
    const response = await fetchImpl(base + route, { method, redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${context.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(revision ? { "if-match": revision } : {}),
        ...(method !== "GET" ? { "idempotency-key": String(flags.key ?? actionId) } : {}), ...(context.runId ? { "x-codebridge-run-id": context.runId } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const value = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (!response.ok) throw new Error(`${response.status} ${value?.message ?? value?.error ?? "任务请求未完成"}`.replaceAll(context.token, "[已隐藏]"));
    return value;
  };
  const actionId = randomUUID(), root = "/v1/management/agent-tasks";
  const taskId = positionals[0], attemptId = positionals[1];
  const requireTask = () => { if (!taskId || !/^task_[A-Za-z0-9_]+$/.test(taskId)) throw new Error("请提供有效的任务ID，可先运行tasks list"); return `${root}/${encodeURIComponent(taskId)}`; };
  const requireAttempt = () => { if (!attemptId || !/^taskrun_[A-Za-z0-9_]+$/.test(attemptId)) throw new Error("请提供该任务下的运行记录ID"); return `${requireTask()}/runs/${encodeURIComponent(attemptId)}`; };
  if (action === "list") return read(root);
  if (action === "show" || action === "runs") return read(requireTask() + (flags.offset !== undefined ? `?offset=${encodeURIComponent(String(flags.offset))}` : ""));
  if (action === "result") return read(requireAttempt());
  const revision = (await read(root)).revision;
  if (action === "follow" || action === "observe") {
    if (!context.runId || typeof flags.file !== "string") throw new Error("跟进命令需要当前FCB_RUN_ID和--file参数");
    const input = JSON.parse(fs.readFileSync(flags.file, "utf8"));
    return action === "follow"
      ? read("/v1/management/followups", "POST", { runId: context.runId, request: input, ...(flags.key ? { key: flags.key } : {}) }, revision)
      : read("/v1/management/followup-observation", "POST", { runId: context.runId, observation: input }, revision);
  }
  if (action === "output") {
    const runId = context.runId ?? (typeof flags["run-id"] === "string" ? flags["run-id"] : undefined);
    if (!runId || !positionals[0]) throw new Error("登记结果需要当前FCB_RUN_ID和项目内文件路径；本机维护者可显式提供--run-id");
    return read("/v1/management/agent-task-output", "POST", { runId, path: path.resolve(positionals[0]) }, revision);
  }
  if (["create", "edit", "preflight"].includes(action!)) {
    if (typeof flags.file !== "string") throw new Error("请使用--file提供任务JSON文件");
    const draft = JSON.parse(fs.readFileSync(flags.file, "utf8"));
    if (action === "preflight") return read(`${root}/preflight`, "POST", draft, revision);
    if (action === "create") return read(root, "POST", draft, revision);
    const current = await read(requireTask());
    return read(requireTask(), "PUT", { version: current.task.version, task: draft }, revision);
  }
  if (["pause", "resume", "run", "retry", "resend", "acknowledge"].includes(action!)) {
    const current = await read(requireTask());
    const body = { version: current.task.version, acknowledgedAttemptId: flags["acknowledge-unknown"] };
    if (action === "retry" || action === "resend" || action === "acknowledge") return read(`${requireAttempt()}/${action}`, "POST", body, revision);
    return read(`${requireTask()}/${action}`, "POST", body, revision);
  }
  throw new Error("未知任务命令，请运行tasks help查看完整用法");
}
