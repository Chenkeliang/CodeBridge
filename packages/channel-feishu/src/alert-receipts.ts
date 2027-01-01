import type { Client } from "@larksuiteoapi/node-sdk";

/** Corroborate a host-reviewed result. Never treat a bot reaction as human consent. */
export async function readBotReceipts(client: Client, appId: string, ids: string[], stopped: () => boolean) {
  const result = new Map<string,string>();
  for (let i=0; i<ids.length; i+=20) {
    if (stopped()) throw Error("receipt check interrupted");
    const page = ids.slice(i, i+20);
    const response = await client.im.v1.messageReaction.batchQuery({
      data: {queries: page.map(message_id => ({message_id})), page_size_per_message:10},
    });
    if (response.code !== 0 || !response.data || response.data.fail_msg_reaction_details?.length) throw Error("receipt check unavailable");
    const rows = response.data.success_msg_reaction_details ?? [];
    for (const id of page) {
      const matches = rows.filter(row => row.message_id === id);
      if (matches.length !== 1) throw Error("incomplete receipt page");
      if (matches[0]!.has_more !== false) continue;
      const items = matches[0]!.message_reaction_items ?? [];
      if (items.some(r => r.operator?.operator_type === "user" && r.emoji_type === "DONE")) continue;
      const owned = items.filter(r => r.operator?.operator_type === "app" && r.operator.operator_id === appId);
      if (owned.length === 1 && (owned[0]?.emoji_type === "DONE" || owned[0]?.emoji_type === "CrossMark")) result.set(id,owned[0].emoji_type);
    }
  }
  return result;
}
