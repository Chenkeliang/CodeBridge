// Only trusted presentation fields belong in the receipt. Never cache a private
// preview, a confirmation code or the action values alongside it.
type Pair = readonly [label: string, value: string];
export type DecisionView = {
  kind: "approval" | "permission" | "temporary" | "reply" | "choice" | "personal_scope" | "personal_reply" | "personal_action";
  fields?: readonly [Pair, Pair];
  sections?: readonly Pair[];
  deadline?: number;
  hint?: string;
  summary?: string;
  trustedAccess?: { topicId: string };
  readAccess?: { group?: { chat: string; source: string; thread: boolean } };
  businessDecision?: "requester" | "owner";
};
export type DecisionSummary = Pick<DecisionView, "fields" | "summary">;
export type CardButtons = {
  kind: "group_proposal";
  proposalId: string;
  token: string;
  canContinue?: boolean;
  view?: DecisionView;
};
type Button = { label: string; value: object; type?: "primary" | "default" | "danger" };
const plain = (content: string) => ({ tag: "plain_text", content });
const block = (text: string) => ({ tag: "div", text: plain(text) });
const divider = { tag: "hr" };
const titles = {
  approval: ["blue", "待审批 · 确认操作"],
  permission: ["orange", "待确认 · 调整群权限"],
  temporary: ["orange", "待授权 · 临时使用个人 Agent"],
  reply: ["blue", "待确认 · 回复原群"],
  choice: ["blue", "请选择事项"],
  personal_scope: ["orange", "个人工作助手 · 确认机器人答复范围"],
  personal_reply: ["blue", "个人工作助手 · 核对本人回复"],
  personal_action: ["orange", "个人工作助手 · 确认单笔业务操作"],
} as const;

function card(template: string, title: string, elements: object[]) {
  return JSON.stringify({
    config: { wide_screen_mode: true, update_multi: true },
    header: { template, title: plain(title) },
    elements,
  });
}

function fields(pairs: readonly [Pair, Pair]) {
  return { tag: "div", fields: pairs.map(([label, value]) => ({
    is_short: true, text: plain(label + "\n" + value),
  })) };
}

function actions(buttons: Button[]) {
  return { tag: "action", actions: buttons.map(({ label, type, value }) => ({
    tag: "button", type: type ?? "default", text: plain(label), value,
  })) };
}

function decision(text: string, view: DecisionView, buttons: Button[]) {
  const [color, title] = titles[view.kind];
  const elements: object[] = [];
  if (view.fields) elements.push(fields(view.fields), divider);
  if (view.sections?.length) {
    for (const [label, content] of view.sections) {
      // Only application-owned labels are markdown. Treat even an approved
      // tool's payload as literal text, including any <at> or link markup.
      elements.push({ tag: "div", text: { tag: "lark_md", content: "**" + label + "**" } });
      if (["回群正文", "将发送的正文", "将使用你的本机登录态", "操作内容", "完整操作"].includes(label)) {
        elements.push({ tag: "column_set", flex_mode: "stretch", background_style: "grey",
          columns: [{ tag: "column", width: "weighted", weight: 1, elements: [block(content)] }] });
      } else elements.push(block(content));
    }
  } else elements.push(block(text));
  const deadline = view.deadline ? new Date(view.deadline).toLocaleString("zh-CN", {
    hour12: false, timeZoneName: "short",
  }) + " 前有效" : undefined;
  const note = [view.hint, deadline].filter(Boolean).join(" · ");
  if (note) elements.push({ tag: "note", elements: [plain(note)] });
  if (view.trustedAccess) {
    const [approve, reject] = buttons;
    if (!approve || !reject || buttons.length !== 2) throw Error("Invalid grant choices");
    const select = (name:string, initial:string, choices:string[][]) => ({
      tag:"select_static", name, required:true, initial_option:initial, placeholder:plain("请选择"),
      options:choices.map(([value,label])=>({value,text:plain(label!)})),
    });
    elements.push({tag:"form",name:"trusted_access",elements:[
      ...(view.trustedAccess.topicId ? [select("scope","topic",[["topic","当前话题"],["chat","普通群聊（原话题不执行）"]])] : []),
      select("duration","10h",[["1h","1 小时"],["10h","10 小时"],["7d","7 天"],["long","长期"]]),
      {tag:"button",name:"approve",type:"primary",action_type:"form_submit",text:plain(approve.label),value:approve.value},
    ]},actions([reject]));
  } else if (view.readAccess) {
    const [approve, reject] = buttons;
    if (!approve || !reject || buttons.length !== 2) throw Error("Invalid access choices");
    elements.push({ tag: "form", name: "read_access", elements: [
      { tag: "select_static", name: "duration", required: true, initial_option: "10h",
        placeholder: plain("选择只读期限"), options: [
          ["once", "仅查本次"], ["1h", "1 小时"], ["10h", "10 小时"], ["7d", "7 天"], ["permanent", "永久只读"],
        ].map(([value, label]) => ({ value, text: plain(label!) })) },
      { tag: "button", name: "approve", type: "primary", action_type: "form_submit",
        text: plain(approve.label), value: approve.value },
    ] }, actions([reject]));
  } else if (view.kind === "choice") {
    for (const button of buttons) elements.push(actions([button]));
  } else elements.push(actions(buttons));
  return card(color, view.readAccess ? "申请只读权限" : view.kind === "approval" && view.summary ? "待审批 · " + view.summary : title, elements);
}

export function proposalCard(text: string, buttons: CardButtons) {
  const { kind, proposalId, token, canContinue, view } = buttons;
  if (!canContinue) {
    text = text.replace(/\n确认人请在原话题回复 \/group-confirm ([a-f0-9]{24})（(\d+) 秒内有效）。$/u,
      (line, id, seconds) => id === proposalId ? (view?.deadline ? "" : "\n请在 " + seconds + " 秒内核对并选择。") : line);
    text = text.replace(/\n请核对以上完整操作。确认后在原群话题发送以下指令，有效期 (\d+) 秒。不要转发本条消息。\n\/group-confirm ([a-f0-9]{24}) [a-f0-9]{32}$/u,
      (line, seconds, id) => id === proposalId ? (view?.deadline ? "" : "\n请核对操作并在 " + seconds + " 秒内选择。请勿转发。") : line);
  }
  const value = { kind, proposalId, token };
  const choices: Button[] = [
    { label: view?.businessDecision === "owner" ? "仅批准本次" : view?.businessDecision === "requester" ? "确认处理" :
        view?.kind === "permission" ? "确认变更" : "确认执行", type: "primary", value: { ...value, decision: "confirm" } },
  ];
  if (canContinue) choices.push({ label: "继续排查", value: { ...value, decision: "continue" } });
  choices.push({ label: view?.businessDecision === "owner" ? "拒绝" : "取消", type: "danger", value: { ...value, decision: "cancel" } });
  return decision(text, view ?? { kind: "approval" }, choices);
}

export function choiceCard(heading: string, choices: Button[], view: DecisionView = { kind: "choice" }) {
  return decision(heading, view, choices.map((item, i) => ({
    ...item, type: view.kind === "choice" ? "default" : i === 0 ? "primary" : i === choices.length - 1 ? "danger" : "default",
  })));
}

function resultHeading(text: string): [string, string] {
  if (text === "已确认，执行中") return ["blue", "执行中"];
  if (text === "已反馈至原群并结案。") return ["green", "已反馈 · 工单已结案"];
  if (text === "已更新本群授权。") return ["green", "群权限已更新"];
  if (/^已授权 .+ 在原群使用个人 Agent，截止 /.test(text)) return ["green", "临时授权已生效"];
  if (/^(回查通过。|专项操作已完成，回查通过。)/.test(text)) return ["green", "已执行 · 回查通过"];
  if (/^已取消/.test(text)) return ["grey", "已取消"];
  if (/^已结案，未向群内发送/.test(text)) return ["grey", "仅结案 · 未发送"];
  if (/^(执行结果不明|写入已提交|未能核实|工单已失效，发送结果未确认)/.test(text)) return ["orange", "需要核实"];
  if (/^(操作未提交|专项操作未提交|执行或回查工具未通过)/.test(text)) return ["red", "操作未提交"];
  if (/已失效|已过期|已有新版/.test(text)) return ["grey", "已失效"];
  return ["grey", "处理结果"];
}

export function resultCard(text: string, summary?: DecisionSummary) {
  const [color, title] = resultHeading(text);
  const elements: object[] = [];
  if (summary?.fields) elements.push(fields(summary.fields));
  if (summary?.summary) elements.push(block(summary.summary));
  if (elements.length) elements.push(divider);
  elements.push(block(text));
  return card(color, title, elements);
}

export type WorkCardView = {
  day:string; time:string; count:number; page:number; pages:number;
  entries:Array<{title:string; body:string}>;
  summary?:string;
  note:string;
  buttons:Array<{label:string; value:{kind:"work_view_v1"|"work_action_v1";token:string}; row?:number; snooze?:boolean}>;
};

export function workCenterCard(view:WorkCardView) {
  const elements:object[]=[fields([["待跟进",view.count+" 件"],["更新于",view.time]])];
  if (view.summary) elements.push(block(view.summary));
  view.entries.forEach((entry,i)=>{
    const open=view.buttons.find(b=>b.row===i);
    elements.push(divider, { ...block(entry.title+"\n"+entry.body),
      ...(open && {extra:{tag:"button",type:"default",text:plain(open.label),value:open.value}}) });
  });
  if (!view.entries.length) elements.push(divider,block("当前没有需要跟进的事项。"));
  const decisions=view.buttons.filter(b=>b.value.kind==="work_action_v1" && !b.snooze);
  const snoozes=view.buttons.filter(b=>b.value.kind==="work_action_v1" && b.snooze);
  const nav=view.buttons.filter(b=>b.row===undefined && b.value.kind==="work_view_v1");
  if (decisions.length) elements.push(actions(decisions));
  if (snoozes.length) elements.push(actions(snoozes));
  if (nav.length) elements.push(actions(nav));
  elements.push({tag:"note",elements:[plain(view.note)]});
  return card("blue","个人工作助手 · "+view.day+(view.pages>1?"  "+view.page+"/"+view.pages:""),elements);
}
