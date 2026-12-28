import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openWeixin, WeixinLogins, weixinJson, weixinMessage } from "./direct-weixin.js";
import { SlackJournal } from "./slack-journal.js";
import type { ChannelDeliveryRow } from "@codebridge/core";

const appId="unit@im.bot",user="unit@im.wechat",credential="unit-only-secret";
const message=(text="hello")=>({
  message_type:1,message_state:2,from_user_id:user,to_user_id:appId,create_time_ms:Date.now(),
  item_list:[{type:1,text_item:{text}}],context_token:"reply-once",message_id:"18446744073709551610",
});
beforeEach(()=>{vi.useFakeTimers();});
afterEach(()=>vi.useRealTimers());

it("retains the exact uint64 origin and accepts only a native text DM between these two endpoints",()=>{
  const a=weixinJson('{"message_id":18446744073709551610}');
  const b=weixinJson('{"message_id":18446744073709551611}');
  expect(a.message_id).toBe("18446744073709551610");
  expect(b.message_id).toBe("18446744073709551611");
  expect(weixinMessage(message(),appId,user)).toMatchObject({text:"hello",user,dm:user,ts:a.message_id});
  for(const change of [{message_type:2},{message_state:1},{group_id:"group"},{from_user_id:"different@im.wechat"},
    {to_user_id:"another@im.bot"},{context_token:""},{delete_time_ms:Date.now()},{item_list:[{type:3}]}])
    expect(weixinMessage({...message(),...change},appId,user)).toBeUndefined();
});

it("keeps QR verification local, scoped, expiring and bound to a specific login generation",async()=>{
  const calls:string[]=[];
  const login=new WeixinLogins(async(url,init)=>{
    calls.push(String(url));
    expect(String(url)).toMatch(/^https:\/\/ilinkai\.weixin\.qq\.com\/ilink\/bot\//);
    expect(init?.redirect).toBe("error");
    if(String(url).includes("get_bot_qrcode")) {
      expect(JSON.parse(String(init?.body))).toEqual({local_token_list:[]});
      return Response.json({qrcode:"internal-handle",qrcode_img_content:"qr-link"});
    }
    if(!String(url).includes("verify_code=")) return Response.json({status:"need_verifycode"});
    return Response.json({status:"confirmed",bot_token:credential,ilink_user_id:user,ilink_bot_id:appId});
  });
  try {
    const {loginId:first}=await login.begin("desk","version");
    const {loginId}=await login.begin("desk","version");
    for(const [account,id,rev] of [["other",loginId,"version"],["desk",first,"version"],["desk",loginId,"other"]] as const)
      await expect(login.poll(account,id,rev)).rejects.toThrow();
    expect(await login.poll("desk",loginId,"version")).toEqual({status:"pin"});
    await expect(login.poll("desk",loginId,"version","invalid")).rejects.toThrow();
    expect(await login.poll("desk",loginId,"version","1000")).toEqual({status:"verified",appId});
    expect(calls).toHaveLength(4);
    expect(login.grant("desk",loginId,"version")).toEqual({credential,user,appId});
    await vi.advanceTimersByTimeAsync(300_010);
    expect(()=>login.grant("desk",loginId,"version")).toThrow();
  } finally {login.close();}
});

it("does not redirect login or credentials to other origins",async()=>{
  const login=new WeixinLogins(async url=>Response.json(String(url).includes("get_bot_qrcode")?
    {qrcode:"opaque",qrcode_img_content:"qr"}:
    {status:"confirmed",bot_token:credential,ilink_user_id:user,ilink_bot_id:appId,baseurl:"https://other.invalid"}));
  const pending=await login.begin("a","rev");
  expect(await login.poll("a",pending.loginId,"rev")).toEqual({status:"unsupported"});
  expect(()=>login.grant("a",pending.loginId,"rev")).toThrow();
});

it("saves each reply context atomically, resumes only the original installation and forgets terminal contexts",()=>{
  const root=mkdtempSync(join(tmpdir(),"bot-cursor-"));
  let journal=new SlackJournal(root,"bot-weixin-desk");
  try {
    journal.bind("scope",user,user,user);
    const binding=journal.binding()!;
    const msg=weixinMessage(message(),appId,user)!;
    journal.record("one",binding,msg);
    journal.cursor("one","position-1");
    journal.close();
    journal=new SlackJournal(root,"bot-weixin-desk");
    expect(journal.cursor("two")).toBe("");
    expect(journal.cursor("one")).toBe("position-1");
    journal.record("one",binding,{...msg,replyToken:"substitution"});
    journal.record("one",binding,{...msg,event:"second",ts:"2",replyToken:"newer"});
    const [first,second]=journal.next(binding.id);
    expect(journal.replyTarget(first!)).toBe("reply-once");
    expect(journal.replyTarget(second!)).toBe("newer");
    expect(first!.conversation).toBe(second!.conversation);
    expect(JSON.stringify(first)).not.toContain("reply-once");
    journal.submitted(first!,"turn","session");
    const replay=journal.next(binding.id)[0]!;
    expect(journal.owner(replay,"owner")).toBe(true);
    journal.prepareParts("turn",["done"]);
    const attempt=journal.attempt("turn",0,"owner")!;
    journal.received("turn",0,"owner",attempt,{state:"sent",ts:"reply"});
    journal.finish(replay,{turnId:"turn",claimOwner:"owner",runTerminalAt:"done"} as ChannelDeliveryRow);
    expect(journal.replyTarget(first!)).toBeUndefined();
    journal.revoke();
    expect(journal.replyTarget(second!)).toBeUndefined();
  } finally {journal.close();rmSync(root,{recursive:true,force:true});}
});

it("acknowledges only after intake and never fabricates a missing Weixin receipt",async()=>{
  const positions:string[]=[],replies:unknown[]=[];
  const events={signal:new AbortController().signal,lost:vi.fn(),gap:vi.fn(),
    receive:()=>positions.push("received"),cursor:{read:()=>"initial",commit:(v:string)=>positions.push(v)}};
  const transport=await openWeixin({appId,weixinUserId:user,botToken:credential,cwd:"/demo",enabled:true,agentId:"codex"},
    events,async(url,init)=>{
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer "+credential);
      const body=JSON.parse(String(init?.body));
      if(String(url).endsWith("getconfig")) return Response.json({typing_ticket:"fixture"});
      if(String(url).endsWith("getupdates")) {
        expect(body.get_updates_buf).toBe("initial");
        return Response.json({msgs:[message()],get_updates_buf:"position-2"});
      }
      replies.push(body.msg);
      return new Response(replies.length===1?'{"message_id":18446744073709551611}':'{"ret":0}');
    });
  try {
    await vi.advanceTimersByTimeAsync(10);
    expect(positions).toEqual(["received","position-2"]);
    expect(await transport.post("other","ctx","hi")).toEqual({state:"rejected"});
    expect(await transport.post(user,undefined,"hi")).toEqual({state:"rejected"});
    expect(await transport.post(user,"ctx","hi")).toEqual({state:"sent",ts:"18446744073709551611"});
    expect(replies[0]).toMatchObject({context_token:"ctx",to_user_id:user,message_type:2,message_state:2});
    expect(await transport.post(user,"ctx","hi")).toEqual({state:"unknown"});
    expect(replies).toHaveLength(2);
  } finally {transport.close();}
});
