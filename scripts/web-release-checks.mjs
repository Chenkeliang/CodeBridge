import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import path from "node:path";
import ts from "typescript";

const hash = input => createHash("sha256").update(input).digest("hex");
const digest = object => hash(JSON.stringify(object));
const source = "apps/web/src/";
const isTest = name => /\.test\.tsx?$/.test(name);
const code = name => name.startsWith(source) && /\.tsx?$/.test(name);

// The supervisor has already bounded the diff to browser files. Treat reads
// outside the static import graph as opaque: those suites never get a hit.
function references(name, text, files, packages) {
  const edges = new Set();
  let opaque = false;
  function add(spec) {
    if (!spec || isBuiltin(spec) || spec.startsWith("node:")) {
      opaque = true;
      return;
    }
    if (!spec.startsWith(".") && !spec.startsWith("@/")) {
      if (!packages.has(spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/"))) opaque = true;
      return;
    }
    const local = (spec.startsWith("@/") ? path.join(source, spec.slice(2)) :
      path.join(path.dirname(name), spec)).replace(/\?no-inline$/, "");
    const stem = local.replace(/\.js$/, "");
    const candidates = new Set([local, stem + ".ts", stem + ".tsx", stem + "/index.ts", stem + "/index.tsx"]);
    const matches = [...candidates].filter(x => files.has(x));
    if (!local.startsWith(source) || matches.length !== 1) opaque = true;
    else edges.add(matches[0]);
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) add(node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node) || ts.isMetaProperty(node)) {
      opaque = true;
    } else if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (expr.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isPropertyAccessExpression(expr) && ["mock","doMock","importActual","importMock"].includes(expr.name.text))) {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteralLike(arg)) add(arg.text);
        else opaque = true;
      }
    } else if (ts.isIdentifier(node) && ["require","eval","process","Function","__dirname","__filename"].includes(node.text)) {
      opaque = true;
    }
    ts.forEachChild(node, visit);
  }
  const tree = ts.createSourceFile(name, text, ts.ScriptTarget.Latest);
  if (tree.parseDiagnostics.length) opaque = true;
  visit(tree);
  return { edges, opaque };
}

export function webTestPlan(root, previous) {
  const files = new Map();
  function include(file) {
    const filename = path.join(root, file);
    if (!fs.lstatSync(filename).isFile()) throw new Error("Invalid Web test input");
    const bytes = fs.readFileSync(filename);
    files.set(file, { hash: hash(bytes), text: code(file) ? bytes.toString("utf8") : "" });
  }
  for (const file of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "vitest.config.ts", "vitest.setup.ts",
    "apps/web/package.json", "apps/web/tsconfig.json", "apps/web/vite.config.ts", "apps/web/index.html"]) include(file);
  for (const dir of [source, "apps/web/public/"]) {
    if (!fs.existsSync(path.join(root, dir))) continue;
    for (const item of fs.readdirSync(path.join(root, dir), { recursive: true, withFileTypes: true })) {
      if (!item.isDirectory()) include(path.relative(root, path.join(item.parentPath, item.name)));
    }
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "apps/web/package.json"), "utf8"));
  const packages = new Set(["vitest", ...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
  const names = [...files.keys()].sort();
  const tests = names.filter(n => code(n) && isTest(n));
  if (!tests.length) throw new Error("No Web test suites found");
  const graph = new Map(names.filter(code).map(n => [n, references(n, files.get(n).text, files, packages)]));
  const styles = names.filter(n => n.endsWith(".css"));
  const smoke = source + "components/workbench-navigation.test.tsx";
  const trackStyles = files.has(smoke) && tests.some(n => n.endsWith("design-tokens.test.ts")) &&
    tests.some(n => n.endsWith("workbench-component-policy.test.ts"));
  const fingerprints = {};
  const covered = new Set();
  for (const test of tests) {
    const seen = new Set([test]);
    let opaque = false;
    for (const name of seen) {
      const module = graph.get(name);
      if (module?.opaque) opaque = true;
      for (const edge of module?.edges ?? []) seen.add(edge);
    }
    // A stylesheet may import other sheets or change global styles. Bind
    // every CSS consumer and the navigation smoke test to the whole style set.
    if (trackStyles && (test === smoke || [...seen].some(n => n.endsWith(".css")))) {
      for (const style of styles) seen.add(style);
    }
    fingerprints[test] = opaque ? null : digest([...seen].sort().map(f => [f,files.get(f).hash]));
    if (!opaque) for (const name of seen) covered.add(name);
  }
  // Source additions/removals, tests, assets, CSS, config and files without
  // a known consumer invalidate the complete suite, including archived receipts.
  const environment = ["TZ","LANG","LC_ALL","CI","NODE_ENV","NODE_OPTIONS"].map(k => process.env[k] ?? "");
  const suite = digest([1, process.version, process.arch, process.platform, ts.version, environment,
    names.map(name => [name, !isTest(name) && (code(name) || (trackStyles && name.endsWith(".css"))) && covered.has(name) ? null : files.get(name).hash])]);
  const selected = tests.filter(name => !fingerprints[name] || previous?.suite !== suite ||
    previous?.fingerprints?.[name] !== fingerprints[name]);
  return { suite, fingerprints, selected: selected.length ? selected : tests };
}

export async function verifyWebTests(root, dir) {
  const start = performance.now();
  const previous = JSON.parse(fs.readFileSync(path.join(dir, "web-input.json"), "utf8"));
  const plan = webTestPlan(root, previous);
  const all = Object.keys(plan.fingerprints).length;
  const require = createRequire(path.join(root, "package.json"));
  const bin = path.join(path.dirname(require.resolve("vitest/package.json")), "vitest.mjs");
  const output = path.join(dir, "web-results.json");
  const targets = plan.selected.length === all ? ["apps/web/src"] : plan.selected;
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin,"run",...targets,"--pool=threads","--minWorkers=1","--maxWorkers=5",
      "--reporter=default","--reporter=json","--outputFile.json="+output], { cwd:root,stdio:"inherit" });
    child.once("error", reject);
    child.once("exit", (status, signal) => status === 0 ? resolve() : reject(new Error("Web tests failed: " + (signal ?? status))));
  });
  const report = JSON.parse(fs.readFileSync(output, "utf8"));
  const passed = new Set(report.testResults.filter(r => r.status === "passed" && r.assertionResults.length &&
    r.assertionResults.every(a => a.status === "passed")).map(r => path.relative(root, r.name)));
  if (!report.success || report.numFailedTests || report.numPendingTests || report.numTodoTests ||
      passed.size !== plan.selected.length || plan.selected.some(f => !passed.has(f))) {
    throw new Error("Incomplete Web test coverage");
  }
  const receipt = { ...plan, assertions: report.numPassedTests, elapsedMs: Math.round(performance.now()-start) };
  fs.writeFileSync(path.join(dir,"web-verified.json"), JSON.stringify(receipt), {mode:0o600, flag:"wx"});
  console.log("Web suites:", passed.size, "executed,", all - passed.size, "verified unchanged");
}
