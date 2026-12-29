import { execFileSync } from "node:child_process";
import { readdirSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { readWorkspacePackages } from "./package-release.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));

it("includes every compiled workspace and its direct local dependencies in the build graph", () => {
  const projects = new Map<string, string>();
  for (const { directory, manifest } of readWorkspacePackages(root)) {
    if (manifest.name !== "@codebridge/web") projects.set(manifest.name, directory);
  }
  const refs = (dir: string) => new Set<string>(
    (read(path.join(dir, "tsconfig.json")).references ?? []).map((r: { path: string }) => path.resolve(dir, r.path)),
  );
  expect(refs(root)).toEqual(new Set(projects.values()));
  for (const [name, dir] of projects) {
    const pkg = read(path.join(dir, "package.json"));
    const direct = refs(dir);
    for (const [id, spec] of Object.entries(pkg.dependencies ?? {})) {
      if (String(spec).startsWith("workspace:")) {
        expect(direct.has(projects.get(id)!), name + " requires " + id).toBe(true);
      }
    }
  }
});

it("rebuilds missing outputs even if the build info is present", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "build-output-"));
  try {
    const write = (file: string, value: string | object) =>
      writeFileSync(path.join(dir, file), typeof value === "string" ? value : JSON.stringify(value));
    for (const name of ["packages/core/src", "apps/web", "scripts"]) mkdirSync(path.join(dir, name), { recursive: true });
    for (const name of ["node_modules", "apps/web/node_modules"])
      symlinkSync(path.join(root, name), path.join(dir, name), "dir");
    copyFileSync(path.join(root, "scripts/build-workspace.mjs"), path.join(dir, "scripts/build-workspace.mjs"));
    write("tsconfig.json", { files: [], references: [{ path: "packages/core" }] });
    write("packages/core/tsconfig.json", { compilerOptions: { composite: true, outDir: "dist", rootDir: "src",
      types: [], skipLibCheck: true }, include: ["src/**/*.ts"] });
    write("packages/core/src/entry.ts", "export const entry = 42;");
    write("apps/web/package.json", { dependencies: { "@codebridge/core": "workspace:*" } });
    write("apps/web/tsconfig.json", { compilerOptions: { noEmit: true, types: [], skipLibCheck: true }, files: ["app.ts"] });
    write("apps/web/app.ts", "console.log(42);");
    write("apps/web/index.html", '<script type="module" src="/app.ts"></script>');
    const build = () => execFileSync(process.execPath, ["scripts/build-workspace.mjs"], { cwd: dir, stdio: "pipe" });
    build();
    renameSync(path.join(dir, "packages/core/dist"), path.join(dir, "held"));
    build();
    for (const file of ["entry.js", "entry.d.ts"]) {
      expect(readFileSync(path.join(dir, "packages/core/dist", file))).toEqual(readFileSync(path.join(dir, "held", file)));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

it("limits reuse to unchanged browser dependencies and reruns opaque readers", async () => {
  const { webTestPlan } = await import("./web-release-checks.mjs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "browser-suite-"));
  try {
    const web = "apps/web/src/";
    const input = (file:string, text = "") => {
      mkdirSync(path.dirname(path.join(dir,file)), {recursive:true});
      writeFileSync(path.join(dir,file),text);
    };
    for (const p of ["package.json","pnpm-lock.yaml","pnpm-workspace.yaml","vitest.config.ts","vitest.setup.ts",
      "apps/web/package.json","apps/web/tsconfig.json","apps/web/vite.config.ts","apps/web/index.html"]) input(p,"{}");
    input(web+"first.test.ts", "import '@/child';");
    input(web+"child.ts", "export const run = () => import('./leaf.js')");
    input(web+"leaf.ts", "export default 1");
    input(web+"second.test.ts", "import './independent';");
    input(web+"independent.ts", "export const ok = true");
    input(web+"reader.test.ts", "import {readFileSync} from 'node:fs'; readFileSync('./leaf.ts');");
    input(web+"dynamic.test.ts", "const fn = name => import(name)");
    input(web+"color.css", "body { color: #111 }");
    const cold = webTestPlan(dir);
    expect(cold.selected).toHaveLength(4);
    expect(webTestPlan(dir,cold).selected).toEqual([web+"dynamic.test.ts",web+"reader.test.ts"]);
    input(web+"leaf.ts", "export default 2");
    const next = webTestPlan(dir, cold);
    expect(next.selected).toEqual([web+"dynamic.test.ts",web+"first.test.ts",web+"reader.test.ts"]);
    input(web+"color.css", "body { color: #eee }");
    expect(webTestPlan(dir, next).selected).toHaveLength(4);
    const css = webTestPlan(dir);
    input("vitest.setup.ts", "import 'vitest'");
    expect(webTestPlan(dir,css).selected).toHaveLength(4);
    const setup = webTestPlan(dir);
    input(web+"unknown.ts", "export default 2");
    expect(webTestPlan(dir,setup).selected).toHaveLength(4);
    const unknown = webTestPlan(dir);
    input(web+"first.test.ts","import './leaf';");
    expect(webTestPlan(dir, unknown).selected).toHaveLength(4);
    expect(webTestPlan(dir,{suite:"corrupt",fingerprints:{}}).selected).toHaveLength(4);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

it("uses the local Bridge graph only for explicitly safe projections", async () => {
  const { bridgeTests } = await import("./bridge-release-checks.mjs");
  const files = ["apps/bridge/package.json","apps/bridge/src/task-coverage.ts",
    "apps/bridge/src/agent-task-store.ts","apps/bridge/src/agent-task-store.test.ts",
    "apps/bridge/src/task-coverage.test.ts","scripts/spec-rules.test.ts"];
  for (const file of ["packages/core/src/index.ts","pnpm-lock.yaml","apps/bridge/src/cli.ts",
      "packages/runner-host/src/server.ts","apps/bridge/src/group-grants.ts"]) {
    expect(bridgeTests(root,[file],files)).toBeNull();
  }
  const inventory = ["apps/bridge/src","packages/channel-feishu/src"].flatMap(dir =>
    readdirSync(path.join(root,dir)).map(name=>dir+"/"+name));
  const result = bridgeTests(root,["apps/bridge/src/task-attention.ts"],
    ["apps/bridge/package.json","scripts/spec-rules.test.ts", ...inventory]);
  expect(result).toContain("apps/bridge/src/task-attention.test.ts");
  expect(result).toContain("scripts/spec-rules.test.ts");
});

it("tracks stylesheet consumers and navigation while retaining the two source readers", async () => {
  const { webTestPlan } = await import("./web-release-checks.mjs");
  const old = webTestPlan(root);
  const keys = Object.keys(old.fingerprints);
  expect(keys.length).toBeGreaterThan(10);
  expect(old.fingerprints["apps/web/src/design-tokens.test.ts"]).toBeNull();
  expect(old.fingerprints["apps/web/src/components/workbench-component-policy.test.ts"]).toBeNull();
  const dir = mkdtempSync(path.join(os.tmpdir(),"css-case-"));
  try {
    for(const p of ["package.json","pnpm-lock.yaml","pnpm-workspace.yaml","vitest.config.ts","vitest.setup.ts",
      "apps/web/package.json","apps/web/tsconfig.json","apps/web/vite.config.ts","apps/web/index.html",
      "apps/web/src/index.css","apps/web/src/design-tokens.test.ts","apps/web/src/components/workbench-component-policy.test.ts",
      "apps/web/src/components/workbench-navigation.test.tsx","apps/web/src/components/a.test.ts","apps/web/src/components/b.test.ts"]) {
      const file=path.join(dir,p);
      mkdirSync(path.dirname(file),{recursive:true});
      writeFileSync(file,p.endsWith("json")?"{}":p.endsWith("a.test.ts")?"import '../index.css';":
        /design-tokens|component-policy/.test(p)?"import 'node:fs';":"");
    }
    const first=webTestPlan(dir);
    writeFileSync(path.join(dir,"apps/web/src/index.css"),"body{color:black}");
    const chosen=webTestPlan(dir,first).selected;
    expect(chosen).toHaveLength(4);
    expect(chosen).not.toContain("apps/web/src/components/b.test.ts");
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
