import { createHash, randomUUID } from "node:crypto";
import { isPairedChannel, type BotChannel, type ChannelDeliveryRow } from "@codebridge/core";
import { privateDatabase } from "./catalog.js";
import type { PostResult, SlackMessage } from "./slack-api.js";

// Pairing revocations survive socket renewal, credential rotation and process restarts.
// Only opaque identity / routing digests are included in dedup keys. No credential is stored.
export const slackKey = (...parts:string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export interface SlackBinding {
  id:string;
  scope:string;
  user:string;
  name:string;
  dm:string;
  since:number;
}
export interface SlackReceipt {
  source:string;
  binding:string;
  conversation:string;
  ts:string;
  thread:string|null;
  prompt:string|null;
  state:"received"|"submitted"|"sending"|"unknown"|"rejected"|"revoked"|"complete"|"cancelled";
  turn:string|null;
  session:string|null;
  owner:string|null;
  due:number;
}
interface Part { seq:number; text:string; ts:string|null; state:"ready"|"sending"|"sent"|"unknown" }

export class SlackJournal {
  private readonly db;
  constructor(root:string,private readonly channel:"slack"|BotChannel="slack") {
    if (!isPairedChannel(channel)) throw Error("invalid_bot_channel");
    this.db=privateDatabase(root,channel+".sqlite");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pairing (
        slot INTEGER PRIMARY KEY CHECK(slot=1), id TEXT NOT NULL, scope TEXT NOT NULL,
        user TEXT NOT NULL, name TEXT NOT NULL, dm TEXT NOT NULL, since INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS inbox (
        source TEXT PRIMARY KEY, event TEXT NOT NULL UNIQUE, binding TEXT NOT NULL,
        conversation TEXT NOT NULL, ts TEXT NOT NULL, thread TEXT, prompt TEXT,
        state TEXT NOT NULL, turn TEXT UNIQUE, session TEXT, owner TEXT, due INTEGER NOT NULL DEFAULT 0,
        UNIQUE (conversation, ts)
      );
      CREATE INDEX IF NOT EXISTS inbox_queue ON inbox(binding, state, due);
      CREATE TABLE IF NOT EXISTS parts (
        turn TEXT NOT NULL, seq INTEGER NOT NULL, text TEXT NOT NULL, state TEXT NOT NULL,
        attempt TEXT, ts TEXT, PRIMARY KEY(turn,seq)
      );
    `);
    if (channel.startsWith("bot-weixin-")) this.db.exec(`
      CREATE TABLE IF NOT EXISTS private_reply (source TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS clear_private_reply AFTER UPDATE OF state ON inbox
        WHEN NEW.state NOT IN ('received','submitted','sending')
        BEGIN DELETE FROM private_reply WHERE source=NEW.source; END;
    `);
  }
  replyTarget(r:SlackReceipt) {
    if (!this.channel.startsWith("bot-weixin-")) return r.thread??undefined;
    const target=this.db.prepare("SELECT value FROM private_reply WHERE source=?").get(r.source)?.value;
    return typeof target==="string"?target:undefined;
  }
  // Only cursor-based accounts create this table. This does not migrate slack.sqlite.
  cursor(installation:string,value?:string) {
    if (!this.channel.startsWith("bot-weixin-")) throw Error("unexpected_bot_cursor");
    this.db.exec("CREATE TABLE IF NOT EXISTS sync_position(slot INTEGER PRIMARY KEY CHECK(slot=1), installation TEXT NOT NULL, position TEXT NOT NULL)");
    if (value!==undefined) this.db.prepare("INSERT OR REPLACE INTO sync_position VALUES(1,?,?)").run(installation,value);
    const row=this.db.prepare("SELECT position FROM sync_position WHERE slot=1 AND installation=?").get(installation);
    return String(row?.position??"");
  }
  close() { this.db.close(); }
  private transaction<T>(job:()=>T) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result=job();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  binding() {
    return this.db.prepare("SELECT id,scope,user,name,dm,since FROM pairing WHERE slot=1").get() as SlackBinding|undefined;
  }
  bind(scope:string,user:string,name:string,dm:string) {
    this.db.prepare("INSERT INTO pairing VALUES(1,?,?,?,?,?,?)").run(randomUUID(),scope,user,name,dm,Date.now());
  }
  revoke() {
    return this.transaction(()=>{
      const id=this.binding()?.id;
      if (!id) return;
      this.db.prepare("DELETE FROM pairing WHERE slot=1").run();
      this.db.prepare(`UPDATE inbox SET state=CASE WHEN state='sending' THEN 'unknown' ELSE 'revoked' END,
        prompt=NULL WHERE binding=? AND state IN ('received','submitted','sending')`).run(id);
      this.db.prepare("UPDATE parts SET text='' WHERE turn IN (SELECT turn FROM inbox WHERE binding=?)").run(id);
      return id;
    });
  }
  // A transport disconnect never proves that an in-flight write didn't reach Slack.
  interrupt() {
    this.transaction(()=>{
      this.db.exec("UPDATE inbox SET state='unknown' WHERE state='sending'; UPDATE parts SET state='unknown' WHERE state='sending'");
    });
  }
  counts() {
    const count=(where:string)=>Number(this.db.prepare("SELECT COUNT(*) AS n FROM inbox WHERE "+where).get()?.n);
    return {pending:count("state IN ('received','submitted','sending')"), unknown:count("state='unknown'"), rejected:count("state='rejected'")};
  }
  record(installation:string,binding:SlackBinding,msg:SlackMessage) {
    // The source keys deliberately omit binding, workspace, profile and socket generation.
    const source=slackKey(installation,msg.dm,msg.ts);
    const event=slackKey(installation,msg.event);
    const conversation=this.channel+":v1:"+slackKey(binding.id,binding.scope,msg.user,msg.dm,msg.thread??"");
    const insert=()=>this.db.prepare(`INSERT OR IGNORE INTO inbox (source,event,binding,conversation,ts,thread,prompt,state)
      SELECT ?,?,?,?,?,?,?,'received' FROM pairing WHERE slot=1 AND id=?`)
      .run(source,event,binding.id,conversation,msg.ts,msg.thread??null,msg.text,binding.id);
    // Only an accepted, original Weixin event may pin a reply token. A duplicate
    // may neither replace it nor recreate one deleted by the terminal trigger.
    const recorded=this.channel.startsWith("bot-weixin-")?this.transaction(()=>{
      if (!msg.replyToken) throw Error("weixin_missing_context");
      const result=insert();
      if (result.changes) this.db.prepare("INSERT INTO private_reply VALUES(?,?)").run(source,msg.replyToken);
      return result;
    }):insert();
    if (!recorded.changes && !this.db.prepare("SELECT 1 FROM inbox WHERE source=? OR event=?").get(source,event)) {
      throw Error("Slack 来源记录未能持久化。");
    }
  }
  next(binding:string) {
    return this.db.prepare(`SELECT * FROM inbox WHERE binding=? AND state IN ('received','submitted')
      AND due<=? ORDER BY rowid LIMIT 32`).all(binding,Date.now()) as unknown as SlackReceipt[];
  }
  find(conversation:string,ts:string) {
    return this.db.prepare("SELECT * FROM inbox WHERE conversation=? AND ts=?").get(conversation,ts) as SlackReceipt|undefined;
  }
  submitted(r:SlackReceipt,turnId:string,sessionId:string) {
    this.db.prepare(`UPDATE inbox SET state='submitted', prompt=NULL, turn=?,session=?
      WHERE source=? AND state='received'`).run(turnId,sessionId,r.source);
  }
  stop(r:SlackReceipt,state:"rejected"|"unknown"|"complete"|"cancelled") {
    this.db.prepare(`UPDATE inbox SET state=?,prompt=NULL WHERE source=? AND state IN ('received','submitted')`).run(state,r.source);
  }
  owner(r:SlackReceipt,owner:string) {
    return this.db.prepare("UPDATE inbox SET owner=? WHERE source=? AND state='submitted' AND owner IS ?")
      .run(owner,r.source,r.owner).changes===1;
  }
  prepareParts(turn:string,parts:string[]) {
    this.transaction(()=>{
      const insert=this.db.prepare("INSERT INTO parts(turn,seq,text,state) VALUES(?,?,?,'ready')");
      parts.forEach((part,i)=>insert.run(turn,i,part));
    });
  }
  parts(turn:string) {
    return this.db.prepare("SELECT seq,text,ts,state FROM parts WHERE turn=? ORDER BY seq").all(turn) as unknown as Part[];
  }
  attempt(turn:string,seq:number,owner:string) {
    return this.transaction(()=>{
      const id=randomUUID();
      const lease=this.db.prepare(`UPDATE inbox SET state='sending' WHERE turn=? AND state='submitted' AND owner=?
        AND binding=(SELECT id FROM pairing WHERE slot=1)`).run(turn,owner);
      if (!lease.changes) return;
      if (!this.db.prepare("UPDATE parts SET state='sending', attempt=? WHERE turn=? AND seq=? AND state='ready'")
        .run(id,turn,seq).changes) throw Error("Slack 分片已被认领。");
      return id;
    });
  }
  received(turn:string,seq:number,owner:string,id:string,result:PostResult) {
    this.transaction(()=>{
      const state=result.state==="sent"||result.state==="throttled"?"submitted":result.state;
      const due=result.state==="throttled"?Date.now()+result.delay:0;
      const ok=this.db.prepare(`UPDATE inbox SET state=?,due=? WHERE turn=? AND owner=? AND state='sending'
        AND binding=(SELECT id FROM pairing WHERE slot=1)
        AND EXISTS(SELECT 1 FROM parts WHERE turn=? AND seq=? AND attempt=? AND state='sending')`)
        .run(state,due,turn,owner,turn,seq,id).changes;
      const ts=result.state==="sent"?result.ts:null;
      if (!ok) {
        // Late success is evidence for review only. Never make a revoked request runnable again.
        if (ts) this.db.prepare("UPDATE parts SET ts=? WHERE turn=? AND seq=? AND attempt=? AND ts IS NULL")
          .run(ts,turn,seq,id);
        return;
      }
      const next=result.state==="throttled"?"ready":result.state;
      this.db.prepare(`UPDATE parts SET state=?, ts=?, text=CASE WHEN ?='ready' THEN text ELSE '' END
        WHERE turn=? AND seq=? AND attempt=?`).run(next,ts,next,turn,seq,id);
    });
  }
  completeAllowed(turn:string,owner:string) {
    return !!this.db.prepare(`SELECT 1 FROM inbox WHERE turn=? AND owner=? AND state='submitted'
      AND binding=(SELECT id FROM pairing WHERE slot=1)
      AND EXISTS(SELECT 1 FROM parts WHERE turn=?)
      AND NOT EXISTS(SELECT 1 FROM parts WHERE turn=? AND (state!='sent' OR ts IS NULL))`)
      .get(turn,owner,turn,turn);
  }
  finish(r:SlackReceipt,d:ChannelDeliveryRow) {
    this.transaction(()=>{
      if (d.runTerminalAt && d.claimOwner && d.turnId===r.turn && this.completeAllowed(d.turnId,d.claimOwner)) {
        this.stop(r,"complete");
      } else this.stop(r,"unknown");
    });
  }
}
