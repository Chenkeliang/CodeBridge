import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openDingtalk, dingtalkMessage } from "./direct-dingtalk.js";
import { openWecom, wecomMessage } from "./direct-wecom.js";
import { openDiscord, discordMessage } from "./direct-discord.js";
import { openTelegram, telegramMessage } from "./direct-telegram.js";
import { slackReply } from "./slack-api.js";
import type { Fields, PrivateMessage } from "./direct-transport.js";
import type { ChannelSessionEvent } from "@codebridge/core";

const base={enabled:true,agentId:"codex",cwd:"/project",botToken:"fixture-only"};
function fake() {
  const controller=new AbortController();
  const receive=vi.fn<(m:PrivateMessage)=>void>();
  const events={signal:controller.signal,receive,gap:vi.fn(),lost:vi.fn()};
  const frames:Fields[]=[];
  class Socket extends EventTarget {
    close() {this.dispatchEvent(new Event("close"));}
    send(value:string) {frames.push(JSON.parse(value));}
    feed(data:unknown) {this.dispatchEvent(new MessageEvent("message",{data:JSON.stringify(data)}));}
  }
  const socket=new Socket();
  const open=vi.fn((_url:string)=>{queueMicrotask(()=>socket.dispatchEvent(new Event("open")));return socket;});
  return {controller,receive,events,frames,open,socket};
}
const json=(obj:unknown,status=200)=>new Response(JSON.stringify(obj),{status});
const tick=async()=>vi.advanceTimersByTimeAsync(0);
beforeEach(()=>{vi.useFakeTimers();vi.setSystemTime(1770000000000);});
afterEach(()=>vi.useRealTimers());

it("subscribes WeCom privately, ignores unrelated senders and waits for the matching receipt",async()=>{
  const {events,open,frames,socket,receive}=fake();
  const appId="bot-office";
  const started=openWecom({...base,appId},events,open);
  await tick();
  expect(open).toHaveBeenCalledWith("wss://openws.work.weixin.qq.com");
  expect(frames[0].cmd).toBe("aibot_subscribe");
  socket.feed({headers:frames[0].headers,errcode:0});
  const transport=await started;
  const body={msgid:"native",aibotid:appId,chattype:"single",msgtype:"text",text:{content:"hi"},
    from:{userid:"person"},create_time:Date.now()/1000,response_url:"https://untrusted.invalid"};
  for (const patch of [{chattype:"group"},{aibotid:"other"},{msgtype:"image"},{from:{}},{create_time:null}])
    expect(wecomMessage({...body,...patch},appId)).toBeUndefined();
  socket.feed({cmd:"aibot_msg_callback",headers:{req_id:"event"},body});
  expect(receive).toHaveBeenCalledWith({event:"native",dm:"person",user:"person",ts:"native",text:"hi",createdAt:Date.now()});
  const post=transport.post("person",undefined,"reply");
  expect(frames[1]).toMatchObject({cmd:"aibot_send_msg",body:{chatid:"person",markdown:{content:"reply"}}});
  socket.feed({headers:{req_id:"not-a-receipt"},errcode:0});
  socket.feed({headers:frames[1].headers,errcode:0});
  expect(await post).toMatchObject({state:"sent",ts:(frames[1].headers as Fields).req_id});
  const unknown=transport.post("person",undefined,"next");
  socket.close();
  expect(await unknown).toEqual({state:"unknown"});
  expect(events.lost).toHaveBeenCalledOnce();
});

it("never reports an unauthenticated WeCom socket as connected",async()=>{
  const f=fake();
  const ready=openWecom({...base,appId:"office"},f.events,f.open);
  await tick();
  f.socket.feed({headers:f.frames[0].headers,errcode:401});
  await expect(ready).rejects.toThrow();
  expect(f.events.lost).not.toHaveBeenCalled();
});

it("handles DingTalk Stream ping, commits before ACK and never uses a session webhook",async()=>{
  const f=fake(),appId="ding-app";
  const calls:string[]=[];
  const http:typeof fetch=async(url,init)=>{
    expect(init?.redirect).toBe("error");
    calls.push(String(url));
    if (String(url).endsWith("/connections/open")) return json({endpoint:"wss://wss-open-connection.dingtalk.com/connect",ticket:"one"});
    if (String(url).endsWith("/oauth2/accessToken")) return json({accessToken:"outbound",expireIn:7200});
    expect(JSON.parse(String(init?.body))).toMatchObject({robotCode:appId,userIds:["alice"],msgKey:"sampleText"});
    return json({processQueryKey:"receipt"});
  };
  const transport=await openDingtalk({...base,appId},f.events,http,f.open);
  const body={robotCode:appId,conversationType:"1",senderId:"peer",chatbotUserId:"bot",senderStaffId:"alice",
    msgId:"incoming",senderCorpId:"org",chatbotCorpId:"org",msgtype:"text",text:{content:"hi"},
    createAt:Date.now(),sessionWebhook:"https://untrusted.invalid"};
  for (const patch of [{conversationType:"2"},{senderCorpId:"other"},{senderStaffId:null},{robotCode:"wrong"},{isRobot:true}])
    expect(dingtalkMessage({...body,...patch},appId)).toBeUndefined();
  f.socket.feed({type:"SYSTEM",headers:{messageId:"ping",topic:"ping"},data:"{}"});
  expect(f.frames[0]).toMatchObject({code:200,headers:{messageId:"ping"}});
  const frame={type:"CALLBACK",headers:{messageId:"first",topic:"/v1.0/im/bot/messages/get"},data:JSON.stringify(body)};
  f.socket.feed(frame);
  expect(f.receive).toHaveBeenCalledWith(expect.objectContaining({dm:"alice",user:"org:alice",text:"hi"}));
  expect(f.frames[1]).toMatchObject({code:200,headers:{messageId:"first"}});
  expect(await transport.post("alice",undefined,"ok")).toEqual({state:"sent",ts:"receipt"});
  await transport.post("alice",undefined,"part two");
  expect(calls.filter(url=>url.endsWith("accessToken"))).toHaveLength(1);
  expect(calls.every(url=>url.startsWith("https://api.dingtalk.com/"))).toBe(true);
  f.receive.mockImplementationOnce(()=>{throw Error("storage unavailable");});
  f.socket.feed(frame);
  expect(f.frames).toHaveLength(2);
  expect(f.events.lost).toHaveBeenCalledOnce();
  const before=f.open.mock.calls.length;
  await expect(openDingtalk({...base,appId},f.events,async()=>json({ticket:"bad",endpoint:"wss://dingtalk.com.attacker.invalid"}),f.open)).rejects.toThrow();
  expect(f.open).toHaveBeenCalledTimes(before);
});

it("checks Discord READY, two-party channel and author before accepting a DM or its receipt",async()=>{
  const f=fake(),appId="10000000000000001",user="10000000000000002",dm="10000000000000003";
  let grouped=false;
  const http:typeof fetch=async(url,init)=>{
    expect(init?.redirect).toBe("error");
    if (String(url).endsWith("/users/@me")) return json({bot:true,id:appId});
    if (String(url).endsWith("/gateway/bot")) return json({url:"wss://gateway.discord.gg"});
    if (String(url).endsWith("/channels/"+dm)) return json({type:grouped?3:1,id:dm,recipients:[{id:user,username:"Alice"}]});
    expect(JSON.parse(String(init?.body))).toMatchObject({allowed_mentions:{parse:[]},content:"@here"});
    return json({id:"10000000000000004",channel_id:dm,author:{id:appId}});
  };
  const started=openDiscord({...base,appId},f.events,http,f.open);
  await tick();
  f.socket.feed({op:10,d:{heartbeat_interval:45000}});
  expect(f.frames[0]).toMatchObject({op:2,d:{intents:4096}});
  f.socket.feed({op:0,s:1,t:"READY",d:{user:{id:appId,bot:true},application:{id:appId}}});
  const transport=await started;
  const d={id:"10000000000000005",channel_id:dm,author:{id:user},content:"hi",type:0,timestamp:new Date().toISOString()};
  for(const patch of [{guild_id:"group"},{webhook_id:"hook"},{author:{bot:true,id:user}},{message_snapshots:[]},{type:7}])
    expect(discordMessage({...d,...patch},appId)).toBeUndefined();
  f.socket.feed({op:0,s:2,t:"MESSAGE_CREATE",d});
  expect(f.receive).toHaveBeenCalledWith(expect.objectContaining({user,dm,ts:d.id}));
  expect(await transport.peer(user,dm,d.id)).toBe("Alice");
  grouped=true;
  expect(await transport.peer(user,dm,d.id)).toBeUndefined();
  expect(await transport.post(dm,undefined,"@here")).toMatchObject({state:"sent"});
  await vi.advanceTimersByTimeAsync(45_000);
  f.socket.feed({op:1,d:null});
  expect(f.frames.slice(-2)).toEqual([{op:1,d:2},{op:1,d:2}]);
  expect(f.events.lost).not.toHaveBeenCalled();
  f.socket.feed({op:11,d:null});
  await vi.advanceTimersByTimeAsync(90_001);
  expect(f.events.lost).toHaveBeenCalledOnce();
});

it("only polls Telegram after matching getMe and an empty webhook, acknowledges after intake",async()=>{
  const f=fake(),config={...base,appId:"19999",botToken:"19999:sample"};
  const update={update_id:7,message:{message_id:99,from:{id:22,is_bot:false},chat:{id:22,type:"private"},text:"hello",date:Date.now()/1000}};
  for(const change of [{via_bot:{}},{forward_origin:{}},{chat:{id:-1,type:"group"}},{from:{id:22,is_bot:true}},{edit_date:1}])
    expect(telegramMessage({...update,message:{...update.message,...change}})).toBeUndefined();
  let webhook="https://example.invalid",polls=0;
  const http:typeof fetch=async(url,init)=>{
    const method=String(url).split("/").at(-1);
    expect(init?.redirect).toBe("error");
    if (method==="getMe") return json({ok:true,result:{id:19999,is_bot:true}});
    if (method==="getWebhookInfo") return json({ok:true,result:{url:webhook}});
    if (method==="getUpdates") {
      if (++polls===1) return json({ok:true,result:[update]});
      expect(f.receive).toHaveBeenCalledOnce();
      expect(JSON.parse(String(init?.body))).toMatchObject({offset:8,allowed_updates:["message"]});
      return new Promise((_,reject)=>init!.signal!.addEventListener("abort",()=>reject(Error("closed"))));
    }
    if (method==="getChat") return json({ok:true,result:{id:22,type:"private",first_name:"Alice"}});
    if (method==="sendMessage") return json({ok:true,result:{from:{id:19999},chat:{id:22,type:"private"},message_id:100}});
    throw Error("unexpected API call");
  };
  await expect(openTelegram(config,f.events,http)).rejects.toThrow();
  expect(polls).toBe(0);
  webhook="";
  const t=await openTelegram(config,f.events,http);
  await tick();
  expect(polls).toBe(2);
  expect(await t.peer("22","22","99")).toBe("Alice");
  expect(await t.post("22",undefined,"ok")).toEqual({state:"sent",ts:"100"});
  t.close();
  expect(f.events.lost).not.toHaveBeenCalled();
});

it("splits only at code point boundaries, checks platform size units and withholds secrets",()=>{
  function output(text:string,format:"discord"|"wecom"|"text") {
    return slackReply([
      {runId:"run",type:"AGENT_EVENT",payload:{event:{type:"text_delta",phase:"final_answer",text}}},
      {runId:"run",type:"RUN_SUCCEEDED",payload:{}},
    ] as ChannelSessionEvent[],"run",["unit-secret"],format);
  }
  const value="界🙂".repeat(1800);
  for (const format of ["wecom","discord"] as const) {
    const parts=output(value,format);
    expect(parts.join("")).toBe(value);
    expect(parts.every(t=>format==="wecom"?Buffer.byteLength(t)<=3500:t.length<=1900)).toBe(true);
  }
  expect(output("key=unit-secret","text").join("")).not.toContain("unit-secret");
});
