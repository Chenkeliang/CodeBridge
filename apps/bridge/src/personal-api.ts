import type { Hono } from "hono";
import { PersonalProblem, type PersonalAssistant } from "./personal-assistant.js";
import { due } from "./personal-followup.js";

/** Under the local management auth middleware. No Agent, channel or webhook surface. */
export function registerPersonalAssistant(app: Hono, personal: PersonalAssistant) {
  const base = "/v1/personal-assistant";
  app.use(base+"/*",async (c,next) => {
    c.header("Cache-Control","private, no-store");
    const request=c.req.raw;
    if (request.headers.has("x-codebridge-run-id") || request.headers.has("x-codebridge-channel-origin") ||
        request.headers.get("sec-fetch-site")!=="same-origin" ||
        (request.method!=="GET" && (request.headers.get("origin")!==new URL(request.url).origin ||
          !/^application\/json\b/i.test(c.req.header("content-type") ?? "")))) {
      return c.json({error:"personal_local_only",message:"请从本机工作台打开个人助手。"},403);
    }
    return next();
  });
  app.get(base+"/badge",c=>{
    try {
      const {settings,items}=personal.snapshot();
      return c.json({enabled:settings.enabled,count:items.filter(item=>due(item,Date.now())).length});
    } catch {return c.json({error:"personal_count_unavailable"},503);}
  });
  app.get(base+"/inbox",c=>{
    try { return c.json(personal.snapshot()); }
    catch { return c.json({error:"private_store_unavailable",message:"暂时读不到本机工作助手记录，请检查数据目录。"},503); }
  });
  app.post(base+"/actions",async c=>{
    const value: unknown=await c.req.json().catch(()=>null);
    const invalid=()=>c.json({error:"personal_invalid",message:"请求不完整，请刷新页面后重试。"},400);
    if (!value || typeof value!=="object" || Array.isArray(value)) return invalid();
    const {action,settings,id,revision,minutes,text,token,facts}=value as Record<string,unknown>;
    try {
      if (action==="configure" && typeof revision==="string") return c.json(await personal.configure(settings,revision));
      if (action==="refresh") { await personal.refresh();return c.json(personal.snapshot()); }
      if (action==="local") return c.json({results:personal.localResults()});
      if (action==="offers") return c.json({offers:await personal.offers()});
      if (action==="authorize" && typeof revision==="string") return c.json(await personal.requestAuthority(revision));
      if (typeof id!=="string" || !/^[a-f0-9]{64}$/.test(id) || typeof revision!=="number" || !Number.isSafeInteger(revision)) return invalid();
      if (action==="inspect") return c.json(await personal.review(id,revision));
      if (action==="investigate") return c.json(await personal.review(id,revision,{facts:"",investigate:true}));
      if (action==="reviewCard") return c.json(await personal.requestCard(id,revision));
      if (action==="operationCard") return c.json(await personal.requestOperation(id,revision));
      if (action==="verifyOperation") return c.json(await personal.verifyOperation(id,revision));
      if (action==="draft" && typeof facts==="string" && (text===undefined || typeof text==="string")) {
        return c.json(await personal.review(id,revision,{facts:facts.trim(),edit:text}));
      }
      if (action==="handled" || action==="dismissed" || action==="reopen" || action==="remind" || action==="following" || action==="waiting") {
        return c.json(personal.decide(id,revision,action,typeof minutes==="number"?minutes:undefined));
      }
      if (action==="send" && typeof token==="string" && typeof text==="string") {
        return c.json(await personal.send(id,revision,token,text));
      }
      return invalid();
    } catch (e) {
      if (e instanceof PersonalProblem) return c.json({error:"personal_action_blocked",message:e.message},e.status);
      return c.json({error:"personal_unavailable",message:action==="send"
        ? "没有取得可验证的结果。请刷新并核对原话题，勿重复发送。"
        : "暂时无法核实完整内容，请检查飞书授权和本机连接后重试。"},503);
    }
  });
}
