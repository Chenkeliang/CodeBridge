import { expect, it } from "vitest";
import { MentionRegistry } from "@codebridge/core";
import { groupPostReply } from "./group-post-reply.js";

it("removes CardKit tag markup from group posts and keeps the label text, table and native mention", () => {
  const output = groupPostReply(
    "<text_tag color='orange'>需要处理</text_tag>\n\n| 项目 | 状态 |\n| --- | --- |\n| 示例 | 待核对 |\n\n请 <text_tag color=\"blue\">[[mention:u1]]</text_tag> 核对。",
    () => ({ id: "ou_example_member" }),
  );
  const lines = JSON.parse(output.content).zh_cn.content;
  expect(output.content).not.toContain("text_tag");
  expect(lines[0][0].text).toContain("需要处理");
  expect(lines[0][0].text).toContain("| 示例 | 待核对 |");
  expect(lines[1]).toContainEqual({ tag: "at", user_id: "ou_example_member" });
});

it("keeps native mentions inline and confines resolution to the current topic", () => {
  const registry = new MentionRegistry();
  const scope = { chatId: "oc_example", topicId: "omt_example" };
  const present = registry.register(scope, { channel: "feishu", kind: "user", id: "ou_example_member" });
  const outside = registry.register({ ...scope, topicId: "omt_other" }, { channel: "feishu", kind: "user", id: "ou_example_other" });
  const output = groupPostReply(`请 [[mention:${present.ref}]] 核对\n\n**证据**\n[[mention:${outside.ref}]] [[mention:u999]] <AT user_id="ou_forged"></at>`,
    ref => registry.resolve(scope, ref), { requester: "ou_example_requester" });
  const lines = JSON.parse(output.content).zh_cn.content;
  expect(lines[0]).toEqual([{ tag: "text", text: "请 " }, { tag: "at", user_id: "ou_example_member" }, { tag: "text", text: " 核对" }]);
  expect(lines[1][0]).toMatchObject({ tag: "md", text: expect.stringContaining("&lt;at") });
  expect(lines[1][0].text).toContain(`[[mention:${outside.ref}]]`);
  expect(lines[1][0].text).toContain("[[mention:u999]]");
  expect(output.content).not.toContain("ou_example_requester");
});

it("mentions the trusted requester only when no other native target exists", () => {
  const output = groupPostReply('<at id="ou_example_fake"></at> [[mention:u1]]', () => ({ id: "invalid" }), { requester: "ou_example_requester" });
  const content = JSON.parse(output.content).zh_cn.content;
  expect(content[0]).toEqual([{ tag: "at", user_id: "ou_example_requester" }]);
  expect(content[1][0].text).toContain("&lt;at");
});

it("keeps all trusted recipients and the complete closure list when a result overflows", () => {
  const result = groupPostReply("结果".repeat(15_000) + "\n[[mention:u1]] [[mention:u1]] [[mention:u2]] [[mention:u99]]",
    ref => ({ u1: { id: "ou_example_second", name: "示例成员乙" }, u2: { id: "ou_example_first" } })[ref as "u1" | "u2"],
    { recipients: ["ou_example_first", "ou_example_first"], notice: "请核对", appendix: "完整结案清单" });
  expect(JSON.parse(result.content).zh_cn.content[0]).toEqual([
    { tag: "at", user_id: "ou_example_first" }, { tag: "at", user_id: "ou_example_second" },
    { tag: "text", text: " 请核对" },
  ]);
  expect(result.content).toContain("完整结案清单");
  expect(result.overflow).toContain("结果".repeat(15_000));
  expect(result.overflow).toContain("@示例成员乙 @示例成员乙 @该成员 [[mention:u99]]");
});

it("puts a standalone request next to the mention and preserves Markdown details", () => {
  const result = groupPostReply("", () => undefined, {
    recipients: ["ou_example_member"], notice: "**需要你确认**\n请核对仓库状态。\n\n- **待处理**",
  });
  expect(JSON.parse(result.content).zh_cn.content).toEqual([
    [{ tag: "at", user_id: "ou_example_member" }, { tag: "text", text: " 请核对仓库状态。" }],
    [{ tag: "md", text: "- **待处理**" }],
  ]);
});

it("preserves the line following an inline mention and the layout of a leading table", () => {
  const result = groupPostReply("[[mention:u1]] 请核对。\n下一段", () => ({ id: "ou_example_member" }));
  expect(JSON.parse(result.content).zh_cn.content[1]).toEqual([{ tag: "md", text: "下一段" }]);
  const table = "| 项目 | 状态 |\n| --- | --- |\n| 示例 | 待查 |";
  const post = groupPostReply(table, () => undefined, { requester: "ou_example_member" });
  expect(JSON.parse(post.content).zh_cn.content[1]).toEqual([{ tag: "md", text: table }]);
});

it("renders repeated inline references with the member name while notifying once", () => {
  const result = groupPostReply("请 [[mention:u1]] 核对，[[mention:u1]] 补充结论。", () => ({ id: "ou_example_member", name: "示例成员甲" }));
  const [line] = JSON.parse(result.content).zh_cn.content;
  expect(line.filter((node: { tag: string }) => node.tag === "at")).toEqual([{ tag: "at", user_id: "ou_example_member" }]);
  expect(line).toContainEqual({ tag: "text", text: "@示例成员甲" });
});

it("fits a 50-case closure appendix with a byte-bounded summary", () => {
  const appendix = Array.from({ length: 50 }, (_, n) => `${n + 1}. om_example_alert_case_${n} — ${"示".repeat(160)}`).join("\n");
  const result = groupPostReply("结果".repeat(15_000), () => undefined, { appendix, notice: "请核对" });
  expect(JSON.parse(result.content).zh_cn.content.at(-1)[0].text).toBe(appendix);
  expect(Buffer.byteLength(JSON.stringify({ content: result.content }))).toBeLessThanOrEqual(29_000);
  expect(result.overflow).toBeTruthy();
});
