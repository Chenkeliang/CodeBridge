import { expect, it, vi } from "vitest";
import { registerFeishuExtraEvents } from "./feishu-extra-events.js";

it("revokes departing users by native open ID, not the operator's ID", async () => {
  const register = vi.fn(),
    onDeparture = vi.fn();
  registerFeishuExtraEvents({ dispatcher: { register } } as never, { onDeparture });
  await register.mock.calls[0]![0]["im.chat.member.user.deleted_v1"]({
    event: {
      chat_id: "oc_example",
      operator_id: { open_id: "ou_example_owner" },
      users: [{ user_id: { open_id: "ou_example_a" } }, { user_id: { open_id: "ou_example_b" } }],
    },
  });
  expect(onDeparture).toHaveBeenCalledWith("oc_example", ["ou_example_a", "ou_example_b"]);
});
