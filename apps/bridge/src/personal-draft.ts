import type { PersonalReview } from "@codebridge/core";
import { unsafe } from "./personal-sources.js";

export type PersonalInfer = (model: string, prompt: string) => Promise<string>;

type Input = {
  question: string;
  context: PersonalReview["context"];
  verifiedFacts: string;
  edited?: string;
};

// A quote is evidence of what was said, not proof that a business operation succeeded.
function checkable(reply: string, facts: string, quotes: string[]) {
  if (!reply || reply.length > 240 || unsafe(reply) || /\b(?:ou|oc|om|cli)_\w+|https?:\/\/|<at\b|@(?:all|所有人)|\/Users\/|(?:SELECT|UPDATE|INSERT|DELETE)\s+/i.test(reply)) return false;
  if (/(?:已经?|确认|操作|处理|修复|完成|发送|到账|转账|上线|安排|解决|退款|承诺|保证|批准|同意)/.test(reply) && !facts) return false;
  const numbers = (s:string)=>s.match(/\d+(?:[.:/-]\d+)*/g) ?? [];
  const evidence = new Set(numbers(quotes.join(" ")));
  return numbers(reply).every(n => evidence.has(n));
}

/** A positive match is a review hint only. It cannot close a task or authorize a send. */
export async function matchReply(infer:PersonalInfer,model:string,question:string,replies:string[]) {
  if (!model || unsafe(question) || replies.some(unsafe)) return false;
  const answer=await infer(model,JSON.stringify({personalProtocol:1,stage:"match",question,
    context:replies.map(text=>({mine:true,text}))}));
  const result=JSON.parse(answer);
  if (result?.answeredBy===null) return false;
  if (!Number.isInteger(result?.answeredBy) || typeof result?.quote!=="string" ||
      result.quote.trim().length<2 || !replies[result.answeredBy]?.includes(result.quote)) throw Error("invalid_match");
  return true;
}

export async function verifiedDraft(infer: PersonalInfer, model: string, input: Input) {
  const { question, context, verifiedFacts, edited } = input;
  if (!model) return { reason: "先在助手设置里选择独立模型。未向模型提供内容。" };
  if (unsafe(verifiedFacts) || unsafe(question) || context.some(l=>unsafe(l.text) || l.text.includes("〔含敏感信息")) ||
      (edited && unsafe(edited))) return { reason: "内容含敏感信息，请在飞书手动处理。" };
  const evidence = { question, context, verifiedFacts };
  const request = async (stage: "draft" | "check", candidate?: string) => {
    const answer = await infer(model, JSON.stringify({ personalProtocol: 1, stage, ...evidence, candidate }));
    const parsed: unknown = JSON.parse(answer.trim());
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid_review");
    return parsed as Record<string,unknown>;
  };
  if (!question || context.length > 30 || JSON.stringify(evidence).length > 18_000) {
    return { reason:"上下文太长或缺少原文，请在飞书核实。" };
  }
  const proposal = edited ? { reply: edited } : await request("draft");
  if (Number.isInteger(proposal.answeredBy)) {
    const line = context[Number(proposal.answeredBy)];
    const index = context.findIndex(c=>!c.mine && c.text === question);
    if (index >= 0 && line?.mine && Number(proposal.answeredBy)>index && line.time>=context[index]!.time) {
      return { reason:"你可能已在对话中回应过，请核对后标记已处理。", answered: true };
    }
  }
  const text = typeof proposal.reply === "string" ? proposal.reply.trim() : "";
  if (!text || proposal.missing) return { reason: "依据还不完整。请补充已核实的事实，再拟回复。" };
  if (text.length > 240 || unsafe(text)) return { reason:"回复过长或含敏感内容，请检查后再审核。" };
  const check = await request("check", text);
  const quotes = check.quotes;
  const sources = [question, verifiedFacts, ...context.map(c=>c.text)];
  if (check.complete !== true || check.supported !== true || check.safe !== true || check.alreadyHandled !== false ||
      !Array.isArray(quotes) || !quotes.length || quotes.length>4 ||
      quotes.some(q => typeof q!=="string" || !q.trim() || q.length>320 || !sources.some(s=>s.includes(q))) ||
      (verifiedFacts && !quotes.some(q=>verifiedFacts.includes(q))) || !checkable(text, verifiedFacts, quotes)) {
    return { reason:"未通过完整性、依据或重复回复检查。请核对上下文并补充事实。" };
  }
  const progress:"waiting"|"following"|undefined=check.progress==="waiting"||check.progress==="following"?check.progress:undefined;
  return { text, quotes: quotes as string[], progress, reason:"已比对原文与引用，请核实关键事实和发送对象。" };
}
