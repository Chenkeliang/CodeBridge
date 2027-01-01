import { expect, it, vi } from "vitest";
import { readBotReceipts } from "./alert-receipts.js";

it("checks the exact bot across pages without treating a human decision as a receipt", async () => {
  const ids = Array.from({length:21},(_,i)=>"om_"+i);
  const bot = {operator:{operator_type:"app",operator_id:"cli_test"},emoji_type:"DONE"};
  const details = (message_id:string, items:unknown[]) => ({message_id,has_more:false,message_reaction_items:items});
  const batchQuery = vi.fn().mockResolvedValueOnce({code:0,data:{success_msg_reaction_details:[
    details(ids[0]!,[bot]),details(ids[1]!,[{...bot,operator:{operator_type:"app",operator_id:"cli_other"}}]),
    details(ids[2]!,[bot,{...bot,operator:{operator_type:"user"}}]),
    {...details(ids[3]!,[bot]),has_more:true}, details(ids[4]!,[bot,{...bot,emoji_type:"OnIt"}]),
    details(ids[5]!,[bot,{...bot,emoji_type:"Custom"}]), ...ids.slice(6,20).map(id=>details(id,[]))
  ]}}).mockResolvedValueOnce({code:0,data:{success_msg_reaction_details:[details(ids[20]!,[{...bot,emoji_type:"CrossMark"}])]}});
  const client = {im:{v1:{messageReaction:{batchQuery}}}} as never;
  expect(await readBotReceipts(client,"cli_test",ids,()=>false)).toEqual(new Map([["om_0","DONE"],["om_20","CrossMark"]]));
  expect(batchQuery).toHaveBeenCalledTimes(2);
  await expect(readBotReceipts(client,"cli_test",ids,()=>true)).rejects.toThrow();
  for (const data of [{}, {fail_msg_reaction_details:[{message_id:ids[0]}],success_msg_reaction_details:[details(ids[0]!,[bot])]},
    {success_msg_reaction_details:[details(ids[0]!,[bot]),details(ids[0]!,[bot])]}]) {
    batchQuery.mockResolvedValueOnce({code:0,data});
    await expect(readBotReceipts(client,"cli_test",[ids[0]!],()=>false)).rejects.toThrow();
  }
  batchQuery.mockResolvedValueOnce({code:1});
  await expect(readBotReceipts(client,"cli_test",ids,()=>false)).rejects.toThrow();
});
