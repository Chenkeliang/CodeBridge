import { expect, it, vi } from "vitest";
import { openPrivateFeishu } from "./private-bot.js";
const create=vi.hoisted(()=>vi.fn());
vi.mock("@larksuiteoapi/node-sdk",()=>({createLarkChannel:create,LoggerLevel:{error:0}}));

it("uses the exact private application, original human event, readback and native delivery receipt",async()=>{
  let feed!:(msg:unknown)=>void;
  const original={chat_id:"oc_first",message_id:"om_1",sender:{sender_type:"user",id:"ou_foxtrot"},
    msg_type:"text",body:{content:JSON.stringify({text:"hello"})},updated:true,deleted:false};
  const get=vi.fn(async()=>({code:0,data:{items:[original]}}));
  const post=vi.fn(async()=>({code:0,data:{message_id:"om_reply",chat_id:"oc_first"}}));
  const close=vi.fn();
  create.mockReturnValue({
    on:(topic:string,cb:typeof feed)=>{expect(topic).toBe("message");feed=cb;},
    connect:async()=>{},disconnect:async()=>{},botIdentity:{openId:"ou_bot"},
    getConnectionStatus:()=>({state:"connected"}),rawWsClient:{close},rawClient:{im:{v1:{message:{get,create:post}}}},
  });
  const receiver={signal:new AbortController().signal,receive:vi.fn(),gap:vi.fn(),lost:vi.fn()};
  const service=await openPrivateFeishu("cli_test","test-credential",receiver);
  const raw={app_id:"cli_test",event_id:"event",sender:{sender_type:"user",sender_id:{open_id:"ou_foxtrot"}},
    message:{chat_type:"p2p",message_id:"om_1",chat_id:"oc_first",message_type:"text",content:original.body.content,
      create_time:String(Date.now())}};
  const input={messageId:"om_1",chatType:"p2p",chatId:"oc_first",senderId:"ou_foxtrot",resources:[],rawContentType:"text",raw};
  feed({...input,chatType:"group"});
  feed({...input,raw:{...raw,app_id:"cli_other"}});
  feed({...input,raw:{...raw,sender:{...raw.sender,sender_type:"app"}}});
  feed({...input,senderId:"ou_other"});
  feed({...input,rawContentType:"merge_forward"});
  feed({...input,chatId:"oc_other"});
  expect(receiver.receive).not.toHaveBeenCalled();
  feed(input);
  expect(receiver.receive).toHaveBeenCalledWith(expect.objectContaining({user:"ou_foxtrot",ts:"om_1",text:"hello",dm:"oc_first"}));
  const check=()=>service.peer("ou_foxtrot","oc_first","om_1",s=>s==="hello");
  expect(await check()).toBe("ou_foxtrot");
  original.body.content=JSON.stringify({text:"changed"});
  expect(await check()).toBeUndefined();
  original.deleted=true;
  expect(await service.peer("ou_foxtrot","oc_first","om_1")).toBeUndefined();
  expect(await service.post("oc_first",undefined,"hello")).toEqual({state:"sent",ts:"om_reply"});
  expect(await service.post("oc_other",undefined,"hello")).toEqual({state:"unknown"});
  service.close();
  expect(close).toHaveBeenCalledWith({force:true});
  feed(input);
  expect(receiver.receive).toHaveBeenCalledOnce();
});
