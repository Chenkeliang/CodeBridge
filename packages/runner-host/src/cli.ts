#!/usr/bin/env node
import { listAcpPresets, presetRegistration } from "./acp-presets.js";
import { ConfigStore, VERSION } from "@codebridge/core";
import path from "node:path";
import { fileURLToPath } from "node:url";

async function main() {
  const args = process.argv.slice(2);
  const flags = args.slice(0, args.includes("--") ? args.indexOf("--") : args.length);
  if (flags.includes("--version") || flags.includes("-V")) {
    console.log(VERSION);
    return;
  }
  if (flags.includes("--help") || flags.includes("-h")) {
    console.log("Usage: codebridge-runner [-c <config.yaml>] [--version] [--help]");
    console.log("  acp presets");
    console.log("  acp register acp-ID --preset PRESET --cwd ABS_DIR [--program ABS_PROGRAM] [--name NAME] [--approve DIGEST]");
    console.log("  acp register acp-ID --name NAME --cwd ABS_DIR [--approve DIGEST] -- ABS_PROGRAM [ARG ...]");
    console.log("  acp list | acp disable acp-ID --revision REVISION");
    return;
  }
  if (flags[0]==="acp" && flags[1]==="presets" && args.length===2) {
    console.log(JSON.stringify(listAcpPresets(),null,2));
    return;
  }
  const configFlag = flags.indexOf("-c");
  const configFile =
    configFlag >= 0 ? args[configFlag + 1] : undefined;

  if (configFile) {
    process.env.DATA_DIR = path.dirname(path.resolve(configFile));
  }

  // The Runner only needs its own token; never fail on Feishu/Telegram secrets it does not use.
  const store = new ConfigStore({ resolve: ["runner.token"] });
  const config = store.reload();

  const local = args.slice(configFlag === 0 ? 2 : 0);
  if (local[0] === "acp") {
    const { AcpInstances } = await import("./acp-instances.js");
    const instances = new AcpInstances(path.dirname(store.path), config.backends);
    const [, command, id] = local;
    if (command==="presets" && local.length===2) {
      console.log(JSON.stringify(listAcpPresets(),null,2));
    } else if (command === "list" && local.length === 2) {
      console.log(JSON.stringify(instances.list(), null, 2));
    } else if (command === "disable" && id && local[3] === "--revision" && local.length === 5) {
      console.log(JSON.stringify(instances.disable(id, local[4]!), null, 2));
    } else if (command === "register" && id) {
      const custom = local[3] === "--name" && local[5] === "--cwd" &&
        (local.indexOf("--")===7 || local[7]==="--approve" && !!local[8] && local.indexOf("--")===9);
      const {name,cwd,argv,approve,presetId} = custom
        ? {presetId:undefined,name:local[4]!,cwd:local[6]!,argv:local.slice(local.indexOf("--")+1),approve:local[7]==="--approve" ? local[8] : undefined}
        : presetRegistration(local.slice(3));
      const result = await instances.register(id,name,cwd,argv,approve,presetId);
      if ("preview" in result) {
        console.error("仅预览。该程序将以本机用户身份运行，可访问本机文件和网络。核对来源和参数后，加入 --approve 与完整 revision（自定义命令请加在 -- 前）。");
      } else {
        console.error("已批准，尚未启动。请使用下方独立 HOME 完成必要的本机登录，然后在工作台检测。");
      }
      console.log(JSON.stringify(result, null, 2));
    } else throw Error("Invalid acp command. See codebridge-runner --help.");
    return;
  }

  const listen =
    config.runnerHost?.listen ??
    process.env.RUNNER_LISTEN ??
    "127.0.0.1:19789";
  const [hostname, portStr] = listen.split(":");
  const port = Number(portStr);

  const { serve } = await import("@hono/node-server");
  const { createRunnerApp, RunnerHost } = await import("./server.js");

  const runnerHost = new RunnerHost({
    token: config.runner.token,
    config,
    maxConcurrentRuns: config.runnerHost?.maxConcurrentRuns,
    dataDir: path.dirname(store.path),
    deploymentMcpServerPath: fileURLToPath(
      new URL("./deployment-mcp-server.js", import.meta.url),
    ),
  });

  const app = createRunnerApp(runnerHost, config.runner.token);
  console.log(`codebridge-runner listening on http://${hostname}:${port}`);
  serve({ fetch: app.fetch, hostname, port });

  // 适配器子进程是 detached（自成进程组），不会随 runner 死——退出前必须同步清场
  //（池内空闲进程 + 在飞 run），否则每次 stop/重启都会留孤儿。start.sh 的
  // SIGTERM→0.5s→SIGKILL 窗口内同步 kill 来得及。
  const shutdown = () => {
    try {
      runnerHost.shutdown();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
