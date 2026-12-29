import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

// Only read-only Bridge projections are eligible. A changed policy, command,
// entrypoint, shared input, dependency or unknown source always uses all tests.
const eligible = /^apps\/bridge\/src\/(?:event-loop-lag|task-attention(?:-followups)?|task-coverage|runtime-diagnostics)\.ts$/;
export function bridgeTests(root, changes, inventory) {
  if (!changes.length || !changes.every(f => eligible.test(f))) return null;
  const files = new Set(inventory);
  const affected = new Set(changes);
  const projects = new Map();
  for (const file of files) {
    if (!/^(packages|apps)\/[^/]+\/package.json$/.test(file)) continue;
    const pkg = JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
    projects.set(pkg.name, { dir: path.dirname(file), deps: Object.keys({...pkg.dependencies, ...pkg.devDependencies}) });
  }
  const impacted = new Set(["@codebridge/bridge"]);
  for (const name of impacted) {
    if (!projects.has(name)) return null;
    for (const [id, pkg] of projects) if (pkg.deps.includes(name)) impacted.add(id);
  }
  const readers = new Map();
  const selected = new Set();
  for (const file of files) {
    if (!file.startsWith("apps/bridge/src/") || !file.endsWith(".ts")) continue;
    const text = fs.readFileSync(path.join(root, file), "utf8");
    if (affected.has(file) && /\b(?:import\s*\(|require\s*\(|eval\s*\(|readFile|node:fs|import\.meta)/.test(text)) return null;
    if (file.endsWith(".test.ts") && /readFile|import\.meta|require\s*\(|import\s*\(|child_process/.test(text)) selected.add(file);
    for (const dep of ts.preProcessFile(text, true, true).importedFiles) {
      if (!dep.fileName.startsWith(".")) continue;
      const id = path.join(path.dirname(file), dep.fileName.replace(/\.js$/, ".ts"));
      if (!files.has(id)) return null;
      if (!readers.has(id)) readers.set(id, []);
      readers.get(id).push(file);
    }
  }
  for (const file of affected) for (const parent of readers.get(file) ?? []) affected.add(parent);
  if (![...affected].some(f => f.endsWith(".test.ts"))) return null;
  for (const file of inventory) {
    if (!/\.test\.tsx?$/.test(file)) continue;
    if (affected.has(file) || file.startsWith("scripts/") ||
        [...impacted].some(name => name !== "@codebridge/bridge" && file.startsWith(projects.get(name).dir + "/"))) selected.add(file);
  }
  return [...selected].sort();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const input = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  process.stdout.write(JSON.stringify(bridgeTests(process.cwd(), input.changes, input.files)));
}
