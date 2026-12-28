import { afterEach, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, existsSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { acpPresets, listAcpPresets, presetRegistration } from "./acp-presets.js";
import { AcpInstances } from "./acp-instances.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root,{recursive:true,force:true}); });
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(),"acp-presets-")));
  roots.push(root);
  const program = join(root,"peer.cjs");
  writeFileSync(program, '#!/usr/bin/env node\n'+String.raw`
const fs = require("node:fs");
const readline = require("node:readline");
readline.createInterface({input:process.stdin}).on("line", text => {
  const m = JSON.parse(text);
  fs.appendFileSync("trace", JSON.stringify({args:process.argv.slice(2),method:m.method, home:process.env.HOME})+"\n");
  if (m.id != null) console.log(JSON.stringify({jsonrpc:"2.0",id:m.id,result:m.method==="initialize"
    ? {protocolVersion:1,agentCapabilities:{}} : {sessionId:"same"}}));
});
`,{mode:0o700});
  for (const item of acpPresets) symlinkSync(program,join(root,item.command));
  return {root,program};
}

it("maps each reviewed recipe to one local binary and fixed argv without starting it", () => {
  const {root, program} = fixture();
  expect(new Set(acpPresets.map(x=>x.id)).size).toBe(acpPresets.length);
  expect(listAcpPresets("/"+"a".repeat(5000)+":"+root).every(p=>p.found)).toBe(true);
  expect(listAcpPresets(":.:bad").every(p=>!p.found)).toBe(true);
  for (const item of listAcpPresets(root)) {
    expect(item.found).toBe(true);
    const input = presetRegistration(["--preset",item.id,"--cwd",root],root);
    expect(input.argv).toEqual([program,...item.args]);
    expect(input.name).toEqual(item.name);
  }
  expect(existsSync(join(root,"trace"))).toBe(false);
});

it("uses Antigravity's native ACP entry without pre-authorizing its tools", async () => {
  const {root,program}=fixture();
  expect(listAcpPresets(root)).toContainEqual({
    id:"agy", name:"Google Antigravity (AGY)", command:"agy", args:["acp","--disable-telemetry"], found:true,
  });
  const preset=presetRegistration(["--preset","agy","--cwd",root],root);
  expect(preset.argv).toEqual([program,"acp","--disable-telemetry"]);
  const registry=new AcpInstances(root,{});
  const { revision }=await registry.register("acp-agy",preset.name,root,preset.argv,undefined,preset.presetId);
  await registry.register("acp-agy",preset.name,root,preset.argv,revision,preset.presetId);
  expect(existsSync(join(root,"trace"))).toBe(false);
  expect((await registry.probe("acp-agy",revision)).status).toBe("ready");
  expect(registry.disable("acp-agy",revision)).toMatchObject({enabled:false});
});

it("rejects argument overrides, unknown agents, absent binaries and relative paths", () => {
  const flags = ["--cwd","/project","--preset","kimi"];
  for (const extra of [["--preset","gemini"],["--program","./x"],["--","x"],["--approve"],["--env","x"]])
    expect(()=>presetRegistration([...flags,...extra],"")).toThrow();
  expect(()=>presetRegistration(flags,"")).toThrow("acp_program_unavailable");
  expect(()=>presetRegistration(["--preset","unknown","--cwd","/"],"")).toThrow();
  expect(presetRegistration([...flags,"--program","/bin/local","--name","Local"],"").argv).toEqual(["/bin/local","acp"]);
});

it("runs a compiled CLI preview, pins the revision then probes a local Node peer only on demand", async () => {
  const {root,program} = fixture();
  const cli = fileURLToPath(new URL("../dist/cli.js",import.meta.url));
  const run = (...args:string[]) => JSON.parse(execFileSync(process.execPath, [cli,"-c",join(root,"config.yaml"),"acp",...args],{
    cwd:root,encoding:"utf8",env:{HOME:root,PATH:root},stdio:["ignore","pipe","pipe"],
  }));
  expect(run("presets")).toContainEqual(expect.objectContaining({id:"gemini",found:true}));
  writeFileSync(join(root,"acp"),"unrelated project file");
  expect(run("register","acp-kimi","--preset","kimi","--cwd",root).preview.args).toEqual(["acp"]);
  expect(()=>run("register","acp-custom","--name","Custom","--cwd",root,"--",program,"acp")).toThrow();
  const args=["register","acp-gemini","--preset","gemini","--cwd",root];
  const {revision,preview} = run(...args);
  expect(preview).toMatchObject({args:["--acp"],command:program});
  expect(run("list")).toEqual([]);
  expect(()=>run(...args,"--approve","0".repeat(64))).toThrow();
  expect(run(...args,"--approve",revision)).toMatchObject({registered:"acp-gemini",revision});
  expect(existsSync(join(root,"trace"))).toBe(false);
  const registry = new AcpInstances(root,{});
  expect((await registry.probe("acp-gemini",revision)).status).toBe("ready");
  expect(existsSync(join(root,"trace"))).toBe(true);
},15000);
