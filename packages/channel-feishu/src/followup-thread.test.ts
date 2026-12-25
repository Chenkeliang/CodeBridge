import { expect, it, vi } from "vitest";
import { FeishuBridge } from "./bridge.js";

it("limits followup reads to the live original thread and checks membership", async () => {
  const scope = {chatId:"oc_demo",topicId:"om_root",sourceMessageId:"om_source",creatorId:"ou_demo"};
  const source = {message_id:"om_source",chat_id:"oc_demo",root_id:"om_root",thread_id:"omt_demo",msg_type:"text",body:{content:'{"text":"demo"}'}};
  const get = vi.fn(async () => ({code:0,data:{items:[source]}}));
  const list = vi.fn(async () => ({code:0,data:{items:[
    source,{...source,deleted:true},{...source,chat_id:"oc_other"},{...source,thread_id:"omt_other"},
  ]}}));
  const bridge = Object.assign(Object.create(FeishuBridge.prototype), {
    channel:{rawClient:{im:{v1:{message:{get,list}}}}},
    listManagedChatMembers: vi.fn(async () => [{id:"ou_demo"}]),
  }) as FeishuBridge;
  const args = ["im","+chat-messages-list"];
  const read = (flags:string[] = []) => bridge.readFollowupThread([...args,...flags],scope,()=>true);
  await expect(read(["--chat-id","oc_other"])).rejects.toThrow();
  await expect(read(["--unbound","yes"])).rejects.toThrow();
  expect(get).not.toHaveBeenCalled();
  expect((await read()).data.messages.map(item=>item.content)).toEqual(["demo"]);
  expect(list).toHaveBeenCalledWith({params:expect.objectContaining({container_id_type:"thread",container_id:"omt_demo"})});
  vi.mocked(bridge.listManagedChatMembers).mockResolvedValue([]);
  await expect(read()).rejects.toThrow("不在群内");
  expect(list).toHaveBeenCalledTimes(1);
});
