// One process per local session. The supervisor is the only path to the system
// authentication dialog and read-only Feishu REST. No production config is loaded.
import { Hono } from "hono";
import { createInterface } from "node:readline";
import { DatabaseSync, constants } from "node:sqlite";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import http from "node:http";
import https from "node:https";
import child from "node:child_process";
import { registerRehearsals } from "../apps/bridge/src/group-rehearsal-api.ts";
import { normalizeRehearsalMessages } from "../packages/channel-feishu/src/rehearsal-message.ts";

if (!process.permission || ["child","worker","addons","fs.write"].some(p=>process.permission.has(p))) {
  throw Error("Worker isolation unavailable");
}
const lines = createInterface({input:process.stdin,crlfDelay:Infinity})[Symbol.asyncIterator]();
async function receive() {
  const {value,done}=await lines.next();
  return done ? undefined : JSON.parse(value);
}
function send(value) { process.stdout.write(JSON.stringify(value)+"\n"); }
const blocked = {sqlite:0,socket:0,http:0,process:0};
const deny = key => () => { blocked[key]++; throw Error("Blocked by rehearsal isolation"); };
for (const name of ["exec","execSync","execFile","execFileSync","spawn","spawnSync","fork"])
  child[name]=deny("process");
child.ChildProcess.prototype.spawn=deny("process");
net.Socket.prototype.connect=deny("socket");
for (const mod of [http,https]) mod.request=mod.get=deny("http");
globalThis.fetch=deny("http");
syncBuiltinESMExports();

// Only a projection of this group's grants enters this private in-memory DB.
const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE snapshot(payload TEXT NOT NULL)");
db.prepare("INSERT INTO snapshot VALUES (?)").run(JSON.stringify(await receive()));
db.exec("PRAGMA query_only=ON");
db.setAuthorizer(code=>{
  if ([constants.SQLITE_SELECT,constants.SQLITE_READ,constants.SQLITE_FUNCTION].includes(code)) return constants.SQLITE_OK;
  blocked.sqlite++;
  return constants.SQLITE_DENY;
});
const changed=db.prepare("SELECT total_changes() AS n");
const baseline=changed.get().n;
const snapshot=JSON.parse(db.prepare("SELECT payload FROM snapshot").get().payload);
const {appId,ownerId,botId,chatId,group,grants,restricted,mention}=snapshot;
const measure=()=>({blocked,changed:changed.get().n-baseline});
async function rpc(op,args) {
  send({op,args});
  const result=await receive();
  if(!result?.ok) throw Error("Read unavailable");
  return result.data;
}
const app=new Hono();
registerRehearsals(app,{
  binding:()=>({appId,ownerId,botId}),
  verifyOwner:(chat,hours)=>rpc("authenticate",{chat,hours}),
  members:chat=>rpc("members",{chat}),
  read:async(chat,query)=>{
    const page=await rpc("messages",{chat,query});
    return {messages:normalizeRehearsalMessages(chat,botId,page.items),more:page.has_more===true,cursor:page.page_token};
  },
  grants:()=>grants,
  restricted:(_chat,user)=>restricted.includes(user),
  alert:()=>false, // The supervisor admits only a dedicated, non-alert group.
  participated:()=>undefined,
  requireMention:()=>mention,
},()=>snapshot.revision,async()=>[{id:chatId,name:group}]);

send({op:"ready",...measure()});
for (;;) {
  const req=await receive();
  if(!req) break;
  if (req.probe && process.argv[2]==="--negative-control") {
    // These must fail before any operation can escape the isolated process.
    for(const check of [()=>db.exec("DELETE FROM snapshot"),()=>child.spawnSync("/usr/bin/false"),
      ()=>net.createConnection(1,"127.0.0.1"),()=>fetch("http://127.0.0.1:1")]){
      try {check();} catch {continue;}
      throw Error("Isolation probe failed");
    }
    send({op:"probe",...measure()});
    break;
  }
  const result=await app.request(req.path,{method:req.method,headers:req.headers,
    ...(req.method==="POST" ? {body:JSON.stringify(req.body)}:{})});
  send({op:"response",status:result.status,body:await result.json(),...measure()});
}
db.close();
