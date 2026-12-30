import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { FeishuBridge, DecisionView, FeishuMessage } from "@codebridge/channel-feishu";
import type { PersonalAssistantSettings } from "@codebridge/core";
import { hash } from "./personal-sources.js";

export type AssistantChannel = Pick<FeishuBridge,
  "sendCaseChoices" | "updateProposalCards" | "sendCaseNotice" | "replyAsPersonalAssistant"> &
  Partial<Pick<FeishuBridge, "workCard">>;
export type AssistantClick = {actor:string;chatId:string;messageId:string;value:unknown};
type Choice = "approve" | "edit" | "continue" | "take" | "dismiss" | "allow" | "deny" | "execute" | "cancel_action";
export type ChoiceSpec = { action:Choice; label:string; token?:string };
export type ReviewRef = { id:string; revision:number; settings:string; expires:number };
type Card = ReviewRef & {
  chat:string; message:string; actions: Record<string,Choice>; used?:Choice; at?:number;
};

export function quiet(settings:PersonalAssistantSettings,date:Date) {
  const w=settings.work;
  if (!w || w.quietStart===w.quietEnd)return false;
  const h=date.getHours();
  return w.quietStart<w.quietEnd ? h>=w.quietStart && h<w.quietEnd : h>=w.quietStart || h<w.quietEnd;
}

/** Each receipt is scoped to an application, owner, settings generation and (for drafts) an item revision.
 * The native callback carries a high-entropy nonce. Only its hash is stored. */
export class PersonalNotices {
  constructor(private db:DatabaseSync,private scope:string) {}
  private get(key:string) {
    const row=this.db.prepare("SELECT data FROM personal_notices WHERE scope=? AND key=?").get(this.scope,key);
    return row && JSON.parse(String(row.data)) as Card;
  }
  private reserve(key:string,pendingCard=false) {
    return this.db.prepare("INSERT OR IGNORE INTO personal_notices(scope,key,at,data) VALUES(?,?,?,?)")
      .run(this.scope,key,Date.now(),pendingCard?'{"pendingCard":true}':"{}").changes===1;
  }
  private write(key:string,card:Card) {
    this.db.prepare("UPDATE personal_notices SET data=? WHERE scope=? AND key=?").run(JSON.stringify(card),this.scope,key);
  }
  static key(ref:ReviewRef) { return hash([ref.settings,ref.id,ref.revision]); }

  async notify(channel:AssistantChannel,owner:string,key:string,text:string,covered:string[]=[]) {
    const delivery=hash([this.scope,"note",key]);
    // Persist what this summary covered, not just the list as a whole. Resolving one
    // of two overdue items cannot trigger a second reminder for its unchanged sibling.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (covered.some(k=>this.hasNote(k)) || !this.reserve(delivery)) {
        this.db.exec("ROLLBACK");
        return;
      }
      for(const k of covered)this.reserve(hash([this.scope,"note",k]));
      this.db.exec("COMMIT");
    } catch(error) {this.db.exec("ROLLBACK");throw error;}
    const sent=await channel.sendCaseNotice(owner,text,delivery);
    this.db.prepare("UPDATE personal_notices SET data=? WHERE scope=? AND key=?")
      .run(JSON.stringify({message:sent.messageId}),this.scope,delivery);
  }

  async issue(channel:AssistantChannel,owner:string,ref:ReviewRef,view:DecisionView,options:ChoiceSpec[]) {
    const key=PersonalNotices.key(ref);
    if(ref.revision===0) {
      // Only an explicit new Web request can replace a known expired/declined authority card.
      // Preserve uncertain transport outcomes and approvals already consumed.
      const prior=this.get(key);
      if(prior?.message && prior.used!=="allow" && (prior.used==="deny" || prior.expires<=Date.now())) {
        this.db.prepare("DELETE FROM personal_notices WHERE scope=? AND key=? AND data=?")
          .run(this.scope,key,JSON.stringify(prior));
      }
    }
    const actions:Card["actions"]={};
    const choices=options.map(opt=>{
      const nonce=opt.token??randomUUID();
      actions[hash(nonce)]=opt.action;
      return {label:opt.label,value:{kind:"personal_review" as const,token:key+"."+nonce}};
    });
    if (!this.reserve(key,true)) throw Error("Notice already attempted");
    const sent=await channel.sendCaseChoices(owner,"个人工作助手",choices,{...view,deadline:ref.expires});
    if(!/^om_\w+$/.test(sent.messageId) || !/^oc_\w+$/.test(sent.chatId))throw Error("No verified card receipt");
    this.write(key,{...ref,actions,chat:sent.chatId,message:sent.messageId});
    return sent.messageId;
  }

  status(ref:ReviewRef) {
    const card=this.get(PersonalNotices.key(ref));
    if(!card)return;
    if(!card.message)return "uncertain" as const;
    if(card.used || Date.now()>=card.expires)return "expired" as const;
    return "sent" as const;
  }

  allowed(pin:string,settings:string) {
    const card=this.get(PersonalNotices.key({settings,id:pin,revision:0,expires:0}));
    return card?.used==="allow" && card.settings===settings ? card.at : undefined;
  }
  hasNote(key:string) {
    return !!this.get(hash([this.scope,"note",key]));
  }
  consume(event:AssistantClick,owner:string,settings:string) {
    const payload=event.value as {kind?:string;token?:string}|null;
    if(event.actor!==owner || payload?.kind!=="personal_review" || typeof payload.token!=="string" ||
       !/^[a-f0-9]{64}\.[a-f0-9-]{36}$/.test(payload.token))return;
    const [key,nonce]=payload.token.split(".") as [string,string];
    const card=this.get(key);
    if(!card || card.message!==event.messageId || card.chat!==event.chatId || card.used || card.settings!==settings ||
       Date.now()>=card.expires || !card.actions?.[hash(nonce)]) return;
    const choice=card.actions[hash(nonce)]!;
    const next={...card,used:choice,at:Date.now()};
    const locked=this.db.prepare("UPDATE personal_notices SET data=? WHERE scope=? AND key=? AND data=?")
      .run(JSON.stringify(next),this.scope,key,JSON.stringify(card));
    if(locked.changes!==1)return;
    return {card,choice,nonce};
  }

  quoted(message:FeishuMessage) {
    if(message.chatType!=="p2p" || !message.replyToMessageId)return;
    const record=this.db.prepare("SELECT data FROM personal_notices WHERE scope=? AND json_extract(data,'$.message')=? AND json_extract(data,'$.chat')=?")
      .get(this.scope,message.replyToMessageId,message.chatId);
    if(!record) {
      // A card may have arrived before its receipt, including a lost receipt.
      // Only the channel can disambiguate an unknown parent in this case.
      if(this.db.prepare("SELECT 1 FROM personal_notices WHERE scope=? AND json_extract(data,'$.pendingCard')=1 LIMIT 1")
        .get(this.scope))throw Error("Review card receipt missing");
      return;
    }
    const card=JSON.parse(String(record.data)) as Card;
    return card;
  }
}
