import { describe, expect, it } from "vitest";
import { choiceCard, proposalCard, resultCard } from "./decision-card.js";
import { runCardJson } from "./cardkit-writer.js";

const id = "a".repeat(24);
const buttons = { kind: "group_proposal" as const, proposalId: id, token: "example" };
const choices = ["发送并结案", "仅结案", "取消"].map((label, i) => ({
  label, value: { kind: "case_choice", token: "example-" + i },
}));
describe("Feishu decision cards", () => {
  it("keeps the whole operation literal and uses a decision-specific callback for each button", () => {
    const raw = '<at id="all">**示例**\n' + "x".repeat(8000);
    const data = JSON.parse(proposalCard("fallback", {
      ...buttons, canContinue: true, view: {
        kind: "approval", fields: [["环境","测试环境"],["预计影响","1"]],
        sections: [["操作内容",raw],["回查方案","重新查询"],["回退方案","恢复原值"]],
        deadline: Date.now() + 300000,
      },
    }));
    expect(data.header.template).toBe("blue");
    expect(data.elements[0].fields).toHaveLength(2);
    expect(data.elements[3].columns[0].elements[0].text).toEqual({tag:"plain_text",content:raw});
    expect(data.elements.at(-2).elements[0].content).toContain("前有效");
    expect(data.elements.at(-1).actions.map((b: {value:unknown})=>b.value)).toEqual(
      ["confirm", "continue", "cancel"].map(decision => ({ ...buttons, decision })));
  });

  it("removes only the matching fallback code from interactive proposals", () => {
    const prompt = "变更内容\n确认人请在原话题回复 /group-confirm " + id + "（299 秒内有效）。";
    expect(proposalCard(prompt,buttons)).not.toContain("/group-confirm");
    expect(proposalCard(prompt.replace(id,"b".repeat(24)),buttons)).toContain("/group-confirm");
    const privateText = "私聊预览\n请核对以上完整操作。确认后在原群话题发送以下指令，有效期 90 秒。不要转发本条消息。\n/group-confirm " + id + " " + "f".repeat(32);
    expect(proposalCard(privateText,buttons)).not.toContain("/group-confirm");
  });

  it("presents one action row for a reply, preserves tokens and leaves individual case choices on separate rows", () => {
    const reply = JSON.parse(choiceCard("原文",choices,{kind:"reply"}));
    const row = reply.elements.at(-1);
    expect(row.actions.map((a:{type:string})=>a.type)).toEqual(["primary","default","danger"]);
    expect(row.actions.map((a:{value:unknown})=>a.value)).toEqual(choices.map(c=>c.value));
    const list = JSON.parse(choiceCard("请选择",choices));
    expect(list.elements.slice(1).map((item:{actions:unknown[]})=>item.actions.length)).toEqual([1,1,1]);
    expect(list.elements[1].actions[0].type).toBe("default");
  });

  it.each([
    ["已确认，执行中","blue"], ["已更新本群授权。","green"], ["回查通过。状态正常","green"],
    ["已取消，未执行。","grey"], ["该提案已失效。","grey"], ["执行结果不明，勿重复提交。","orange"],
    ["操作未提交。回查通过。","red"], ["写入已提交，回查未完成。","orange"],
  ])("renders %s as a button-free receipt", (text, color) => {
    const receipt = JSON.parse(resultCard(text));
    expect(receipt.header.template).toBe(color);
    expect(receipt.elements).toEqual([{tag:"div",text:{tag:"plain_text",content:text}}]);
  });

  it("dims only the successful reply footer, keeping the summary plain and failure visible", () => {
    const status = "本轮回复已结束 · 用时 4 秒";
    const card = runCardJson({answer:"结果",progress:"",status,terminal:true});
    expect(card.body.elements.at(-1)?.content).toBe("<font color='grey'>" + status + "</font>");
    expect(card.config.summary.content).toBe(status);
    expect(runCardJson({answer:"",progress:"",status:"已失败",terminal:true}).body.elements.at(-1)?.content).toBe("已失败");
  });
});

it("labels business decisions separately without changing callback actions or generic approvals",()=>{
  for(const [mode,labels] of [["owner",["仅批准本次","拒绝"]],["requester",["确认处理","取消"]],[undefined,["确认执行","取消"]]] as const){
    const card=JSON.parse(proposalCard("示例",{
      kind:"group_proposal",proposalId:"a".repeat(24),token:"fixture",view:{kind:"approval",businessDecision:mode},
    }));
    const buttons=card.elements.at(-1).actions;
    expect(buttons.map((b:{text:{content:string}})=>b.text.content)).toEqual(labels);
    expect(buttons.map((b:{value:{decision:string}})=>b.value.decision)).toEqual(["confirm","cancel"]);
  }
});

it("submits a required five-way duration only on approval and leaves no form after resolution",()=>{
  const raw=choiceCard("申请",choices.slice(0,2),{kind:"permission",readAccess:{}});
  const card=JSON.parse(raw);
  expect(card.header.template).toBe("orange");
  const [form,deny]=card.elements.slice(-2);
  expect(form.tag).toBe("form");
  expect(form.elements[0]).toMatchObject({tag:"select_static",name:"duration",initial_option:"10h",required:true});
  expect(form.elements[0].options.map((x:{value:string})=>x.value)).toEqual(["once","1h","10h","7d","permanent"]);
  expect(form.elements[1]).toMatchObject({action_type:"form_submit",value:choices[0]!.value});
  expect(deny.actions[0].value).toEqual(choices[1]!.value);
  expect(resultCard("已批准查询")).not.toMatch(/select_static|form|button|token/);
});
