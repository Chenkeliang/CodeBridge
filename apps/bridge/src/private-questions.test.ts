import { expect, it, vi } from "vitest";
import { createOutboundApp } from "./outbound-api.js";
import { PrivateQuestions } from "./private-questions.js";

function example() {
  let active = true;
  const source = {channel:"feishu",runId:"run_a",sessionId:"sess_a",conversationId:"oc_demo|",replyToMessageId:"om_original"};
  const store = {
    getRun: () => ({sessionId:"sess_a",turnId:"turn_a",status:active?"running":"succeeded"}),
    getTurn: () => ({turnId:"turn_a",sessionId:"sess_a",dispatchedRunId:"run_a",message:{actorRef:{id:"ou_owner",channel:"feishu"}}}),
    getTurnDelivery: () => source,
  };
  const channel = {
    canAsk: vi.fn(() => true),
    sendCaseChoices: vi.fn(async (_actor:string,_q:string,_choices:{value:object}[]) => ({chatId:"oc_demo",messageId:"om_question"})),
    updateProposalCards: vi.fn(async () => {}),
  };
  const questions = new PrivateQuestions(store as never,()=>channel);
  const app = createOutboundApp({} as never,"example");
  questions.mount(app);
  const ask = (question="请选择展示方式",token="example") => app.request("/v1/agent-question",{method:"POST",
    headers: {authorization:"Bearer "+token,"content-type":"application/json"},
    body:JSON.stringify({runId:"run_a",question,choices:["简短","详细"]})});
  return {channel,ask,source,questions,stop:()=>{active=false;}};
}

it("binds a one-time clarification to the live run, owner, DM and original card",async()=>{
  const f=example();
  expect((await f.ask("问题","other")).status).toBe(401);
  expect((await f.ask("请输入密码")).status).toBe(400);
  const response=f.ask();
  await vi.waitFor(()=>expect(f.channel.sendCaseChoices).toHaveBeenCalledOnce());
  expect((await f.ask()).status).toBe(409);
  const event={actor:"ou_owner",chatId:"oc_demo",messageId:"om_question",value:f.channel.sendCaseChoices.mock.calls[0]![2][1]!.value};
  for(const invalid of [{actor:"ou_other"},{chatId:"oc_other"},{messageId:"om_other"}]) f.questions.handle({...event,...invalid});
  expect((await f.ask()).status).toBe(409);
  f.questions.handle(event); f.questions.handle(event);
  expect(await (await response).json()).toEqual({answer:"详细",purpose:"clarification_only",approved:false});
  expect(f.channel.updateProposalCards).toHaveBeenCalledOnce();
});

it("rejects group, mismatched, revoked and finished sources",async()=>{
  const f=example();
  f.source.runId="run_b";
  expect((await f.ask()).status).toBe(403);
  f.source.runId="run_a";
  f.channel.canAsk.mockReturnValue(false);
  expect((await f.ask()).status).toBe(403);
  f.stop();
  f.channel.canAsk.mockReturnValue(true);
  expect((await f.ask()).status).toBe(403);
  expect(f.channel.sendCaseChoices).not.toHaveBeenCalled();
});

it("expires a stale question without returning an answer",async()=>{
  const f=example();
  const response=f.ask();
  await vi.waitFor(()=>expect(f.channel.sendCaseChoices).toHaveBeenCalledOnce());
  f.stop();
  f.questions.handle({actor:"ou_owner",chatId:"oc_demo",messageId:"om_question",value:f.channel.sendCaseChoices.mock.calls[0]![2][0]!.value});
  expect(await (await response).json()).toEqual({answer:null,purpose:"clarification_only",approved:false});
});

it("leaves the approval callback alone and cancels pending questions on shutdown",async()=>{
  const f=example();
  expect(f.questions.handle({actor:"ou_owner",chatId:"oc_demo",messageId:"om_question",value:{kind:"group_proposal"}})).toBe(false);
  const response=f.ask();
  await vi.waitFor(()=>expect(f.channel.sendCaseChoices).toHaveBeenCalledOnce());
  f.questions.cancelAll();
  expect(await (await response).json()).toMatchObject({answer:null,approved:false});
});

it("retires a card when its source stops during delivery",async()=>{
  const f=example();
  f.channel.sendCaseChoices.mockImplementationOnce(async()=>{
    f.stop();
    return {chatId:"oc_demo",messageId:"om_question"};
  });
  expect((await f.ask()).status).toBe(409);
  expect(f.channel.updateProposalCards).toHaveBeenCalledWith(["om_question"],"已取消或已过期");
});
