import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CatalogItem } from "./catalog.js";

export const clarifyRoles="请分别标明每个账号的用途和完整编号，确认编号不同后重发。尚未查询或修改。";

/** Match labels against the native text, independently of the model's choice of direction. */
export function matchesRoles(item:CatalogItem|undefined, input:Record<string,unknown>, text:string) {
  const adapter=item?.manifest.adapter;
  if(adapter?.kind!=="cli" || !adapter.numericRoles)return true;
  const seen=new Set<string>();
  for(const [key,labels] of Object.entries(adapter.numericRoles)){
    const value=input[key];
    if(typeof value!=="string" || !/^[1-9][0-9]{0,18}$/.test(value) || seen.has(value))return false;
    const names=[...labels,key].sort((a,b)=>b.length-a.length).join("|");
    const found=[...text.matchAll(new RegExp("(?:^|[^\\p{L}\\p{N}_])(?:"+names+")\\s*[:：=]?\\s*([0-9]+)(?![A-Za-z0-9_.-])","gu"))];
    if(found.length!==1 || found[0]![1]!==value)return false;
    seen.add(value);
  }
  return (text.match(/[0-9]{4,}/g)??[]).every(id=>seen.has(id));
}

// Only called after the relevant entry point has rechecked the live grant or original approval.
export function invocationInput(item:CatalogItem|undefined,envelope:object,input:Record<string,unknown>){
  const adapter=item?.manifest.adapter;
  if(!item || adapter?.kind!=="cli" || !adapter.invocationProof)return {envelope,input};
  const dir=path.dirname(adapter.command);
  const file=path.join(dir,".invocation-key");
  const st=fs.lstatSync(file);
  const parent=fs.lstatSync(dir);
  if(!parent.isDirectory() || parent.uid!==process.getuid?.() || (parent.mode&0o077) ||
      !st.isFile() || st.nlink!==1 || st.size!==32 || (st.mode&0o077) ||
      st.uid!==process.getuid?.() || fs.realpathSync(file)!==file)throw Error("CLI signing key unavailable");
  const payload=JSON.stringify({envelope,input,expires:Date.now()+30000,nonce:randomBytes(24).toString("hex"),
    digest:item.digest,epoch:item.epoch});
  const mac=createHmac("sha256",fs.readFileSync(file)).update(payload).digest("hex");
  return {payload,mac};
}
