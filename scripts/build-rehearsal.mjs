// Produce a private, standalone management UI and a bounded dependency graph.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
const root=path.resolve(import.meta.dirname,"..");
const dir=fs.realpathSync(process.argv[2]);
if ((fs.statSync(dir).mode & 0o077) || dir.startsWith(root+"/")) throw Error("Use a private directory outside the repository");
const web=path.join(root,"apps/web"), ui=path.join(dir,"static");
const resolve=createRequire(path.join(web,"package.json"));
const esbuild=createRequire(resolve.resolve("vite"))("esbuild");
const {build}=await import(pathToFileURL(resolve.resolve("vite")));
const react=(await import(pathToFileURL(resolve.resolve("@vitejs/plugin-react")))).default;
const tailwind=(await import(pathToFileURL(resolve.resolve("@tailwindcss/vite")))).default;
const file=path.join(dir,"worker.mjs");
const meta=await esbuild.build({
  absWorkingDir:root,entryPoints:["scripts/rehearsal-worker.mjs"],platform:"node",format:"esm",bundle:true,
  outfile:file,metafile:true,nodePaths:[path.join(root,"apps/bridge/node_modules")],
  alias:{"@codebridge/channel-feishu":path.join(root,"packages/channel-feishu/src/feishu-mention-gate.ts")},
});
const graph=Object.values(meta.metafile.outputs)[0];
const inputs=Object.keys(graph.inputs).filter(x=>!x.startsWith("node_modules/"));
const allowed=["packages/channel-feishu/src/feishu-inbound-media.ts","apps/bridge/src/group-rehearsal-api.ts","apps/bridge/src/group-rehearsal.ts","apps/bridge/src/trusted-access.ts",
  "packages/channel-feishu/src/feishu-mention-gate.ts","packages/channel-feishu/src/feishu-quoted-message.ts",
  "packages/channel-feishu/src/group-post-reply.ts","packages/channel-feishu/src/rehearsal-message.ts","scripts/rehearsal-worker.mjs"];
if (graph.imports.some(x=>!["node:readline","node:sqlite","node:module","node:net","node:http","node:https","node:child_process","node:crypto"].includes(x.path))
    || /downloadMessageResource|downloadInboundAttachments|runAcpSession|RunnerClient|createLarkChannel/.test(fs.readFileSync(file,"utf8")))
  throw Error("Unexpected live capability in worker");
if(inputs.some(x=>!allowed.includes(x)) || Object.keys(graph.inputs).some(x=>x.startsWith("node_modules/")&&!x.includes("/hono/")))
  throw Error("Unexpected worker dependency: "+inputs.join(","));
const source=fs.readFileSync(path.join(root,"apps/bridge/src/group-rehearsal-api.ts"),"utf8");
const auth=source.match(/const program = \x60([^\x60]+)\x60;/)?.[1];
if(!auth)throw Error("No reviewed native identity check");
const swift=path.join(dir,"verify.swift");
fs.writeFileSync(swift,auth,{mode:0o600});
execFileSync("/usr/bin/swiftc",["-module-cache-path",path.join(dir,"tmp/swift-cache"),swift,"-o",path.join(dir,"verify")]);
await build({root:web,configFile:false,publicDir:false,plugins:[react(),tailwind(),{
  name:"rehearsal-ui",resolveId:id=>id==="isolated-entry"?"\0isolated-entry":null,
  load:id=>id==="\0isolated-entry"?`
    import {createRoot} from "react-dom/client";
    import {createElement} from "react";
    import {GroupRehearsal} from "@/components/group-rehearsal";
    import "@/index.css";import "@/components/resource-pages.css";import "@/components/collaboration-page.css";
    fetch("/settings").then(r=>r.json()).then(props=>createRoot(document.getElementById("root")).render(createElement(GroupRehearsal,props)));
  `:null,
}],resolve:{alias:{"@":path.join(web,"src")}},build:{outDir:ui,emptyOutDir:false,rollupOptions:{
  input:"isolated-entry",output:{entryFileNames:"main.js",assetFileNames:"[name][extname]"}}}});
const css=fs.readdirSync(ui).filter(x=>x.endsWith(".css"));
fs.writeFileSync(path.join(ui,"index.html"),`<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>CodeBridge · P0 隔离验收</title>
${css.map(x=>'<link rel="stylesheet" href="/'+x+'">').join("")}</head>
<body><main style="max-width:1080px;margin:3vh auto;padding:20px" class="co-page resource-page">
<h1 style="font-size:22px;margin-bottom:12px">群聊沙盒 · P0 隔离验收</h1>
<p style="margin-bottom:20px">仅限测试群 · 使用系统身份验证 · 不连接正式 Runner。结束前请导出报告，再重置演练。</p>
<div id="root"></div></main><script type="module" src="/main.js"></script></body></html>`);
const files=["worker.mjs","verify",...fs.readdirSync(ui).map(x=>"static/"+x)];
fs.writeFileSync(path.join(dir,"build.json"),JSON.stringify({inputs,imports:graph.imports.map(x=>x.path),
  hashes:Object.fromEntries(files.map(x=>[x,createHash("sha256").update(fs.readFileSync(path.join(dir,x))).digest("hex")]))},null,2));
