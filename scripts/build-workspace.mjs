import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const web = path.join(root, "apps/web");
const fromWeb = createRequire(path.join(web, "package.json"));
const report = d => console.error(ts.formatDiagnostics([d], {
  getCurrentDirectory: () => root, getCanonicalFileName: f => f, getNewLine: () => "\n",
}));

// A build-info file alone can make TypeScript report success for a missing dist.
function projects(only) {
  const refs = ts.readConfigFile(path.join(root, "tsconfig.json"), ts.sys.readFile).config.references;
  return refs.map(ref => path.resolve(root, ref.path, "tsconfig.json"))
    .filter(file => !only || only.includes(file))
    .map(file => {
    const directory = path.dirname(file);
    const parsed = ts.getParsedCommandLineOfConfigFile(file, {}, {
      ...ts.sys, onUnRecoverableConfigFileDiagnostic: report,
    });
    if (!parsed || parsed.errors.length) throw new Error("Invalid project " + directory);
    const outputs = parsed.fileNames.flatMap(f => ts.getOutputFileNames(parsed, f, !ts.sys.useCaseSensitiveFileNames));
    const info = parsed.options.tsBuildInfoFile || path.resolve(root, directory, "tsconfig.tsbuildinfo");
    return { file, info, outputs };
  });
}

function webCommand(executable, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [executable, ...args], { cwd: web, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => code === 0 ? resolve() :
      reject(new Error(path.basename(executable) + " failed (" + (signal ?? code) + ")")));
  });
}

async function build() {
  const webOnly = process.argv.includes("--web");
  const deps = JSON.parse(fs.readFileSync(path.join(web, "package.json"), "utf8")).dependencies;
  const webDeps = Object.keys(deps).filter(n => deps[n].startsWith("workspace:"))
    .map(n => path.join(root, "packages", n.split("/")[1], "tsconfig.json"));
  const graph = projects(webOnly ? webDeps : undefined);
  if (webDeps.some(file => !graph.some(p => p.file === file))) throw new Error("Unknown Web workspace dependency");
  const force = graph.some(p => fs.existsSync(p.info) && p.outputs.some(f => !fs.existsSync(f)));
  const builder = ts.createSolutionBuilder(ts.createSolutionBuilderHost(ts.sys, undefined, report),
    webOnly ? webDeps : [path.join(root, "tsconfig.json")], { force });
  // Vite and the browser type checker both resolve workspace packages from dist.
  if (force && builder.build() !== ts.ExitStatus.Success) throw new Error("Cold workspace build failed");
  for (const cfg of webDeps) {
    if (!force && builder.build(cfg) !== ts.ExitStatus.Success) throw new Error("Cannot build Web dependency " + cfg);
  }
  const verification = process.argv.indexOf("--verify-web");
  if (verification !== -1 && (!webOnly || !process.argv[verification + 1])) throw new Error("Missing Web validation directory");
  const reuseWeb = !webOnly && process.argv.includes("--verified-web");
  const checks = Promise.allSettled(reuseWeb ? [] : [
    webCommand(fromWeb.resolve("typescript/bin/tsc"), ["--noEmit", "--incremental", "--tsBuildInfoFile", "tsconfig.tsbuildinfo"]),
    webCommand(path.join(path.dirname(fromWeb.resolve("vite/package.json")), "bin/vite.js"), ["build"]),
    ...(verification < 0 ? [] : [import("./web-release-checks.mjs")
      .then(({ verifyWebTests }) => verifyWebTests(root, path.resolve(process.argv[verification + 1])))]),
  ]);
  const status = force || webOnly ? ts.ExitStatus.Success : builder.build();
  for (const result of await checks) if (result.status === "rejected") throw result.reason;
  if (status !== ts.ExitStatus.Success) throw new Error("Workspace TypeScript build failed");
  for (const p of graph) {
    for (const file of [p.info, ...p.outputs]) {
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error("Missing build output " + file);
    }
  }
  if (!fs.existsSync(path.join(web, "dist/index.html"))) throw new Error("Missing Web entry");
}

await build();
