import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CatalogItem } from "./catalog.js";

export const clarifyRoles="请分别标明每个账号的用途和完整编号，确认编号不同后重发。尚未查询或修改。";

// For a signed, explicitly labelled CLI only. Strip recognised non-account references
// from the leftover text, never from the values being bound to roles.
function otherNumber(text:string) {
  const rest=text
    .replace(/(?<![\p{N}A-Za-z_])((?:19|20)\d{2})(?:[-/.年])(\d{1,2})(?:[-/.月])(\d{1,2})日?(?![\p{N}A-Za-z_])/gu,
      (all,y,m,d)=>{
        const date=new Date(Date.UTC(+y,+m-1,+d));
        return date.getUTCFullYear()===+y && date.getUTCMonth()+1===+m && date.getUTCDate()===+d ? " " : all;
      })
    .replace(/(?<![\p{N}A-Za-z_])(?:19|20)\d{2}年(?!\d)/gu," ")
    .replace(/(?:工单|订单)(?:编号|号码|号|id)?[ \t]*[:：#]?[ \t]*(?=[A-Z0-9_-]*\d)[A-Z0-9][A-Z0-9_-]{2,63}(?![A-Z0-9_-])/giu," ")
    .replace(/(?<![\p{N}A-Za-z_])(?:[￥¥]\s*\d+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?\s*元)(?![\p{N}A-Za-z_.])/gu," ");
  return /\p{Nd}{4,}/u.test(rest);
}

export function matchesRoles(item:CatalogItem|undefined, input:Record<string,unknown>, text:string) {
  const adapter=item?.manifest.adapter;
  if(adapter?.kind!=="cli" || !adapter.numericRoles)return true;
  const narrow=(s:string)=>s.replace(/[Ａ-Ｚａ-ｚ]/gu,c=>String.fromCharCode(c.charCodeAt(0)-0xfee0));
  const normalized=narrow(text);
  const bound=new Set<string>();
  const positions=new Set<number>();
  for(const [key,labels] of Object.entries(adapter.numericRoles)){
    const value=input[key];
    if(typeof value!=="string" || !/^[1-9][0-9]{0,18}$/.test(value) || bound.has(value))return false;
    const names=[...labels,key].sort((a,b)=>b.length-a.length).map(label=>narrow(label)
      .replace(/[.]/g,"\\.").replace(/\s*(uid|id)$/i,"\\s*$1")).join("|");
    const found=[...normalized.matchAll(new RegExp("(?:^|[^\\p{L}\\p{N}_])(?:"+names+")\\s*[:：=]?\\s*([0-9]+)(?![\\p{N}A-Za-z_.年元-])","giu"))];
    if(found.length!==1 || found[0]![1]!==value)return false;
    positions.add(found[0]!.index!+found[0]![0].length-value.length);
    bound.add(value);
  }
  // A second occurrence, even if numerically identical, cannot silently change the direction.
  const remaining=normalized.replace(/\p{Nd}+/gu,(number,index)=>positions.has(index)?" ":number);
  return !otherNumber(remaining);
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
