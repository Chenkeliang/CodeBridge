import { isAbsolute } from "node:path";
import { checkInstallation, parseSlackMessage, postSlackText, record, slackUser, socketAddress, verifySlackBot } from "./slack-api.js";
import {
  PairedSession, type DirectSocket, type PairedConfig, type PairedOptions, type PairedStatus,
  type PrivateTransport, type TransportEvents,
} from "./paired-session.js";

export { verifySlackBot } from "./slack-api.js";
export type SlackConfig = PairedConfig;
export type SlackStatus = PairedStatus;
type SlackOptions = Omit<PairedOptions,"open"|"configured"|"channel"> & {
  fetch?: typeof fetch;
  socket?: (url: string) => DirectSocket;
};

type Configured = SlackConfig & Required<Pick<SlackConfig,"teamId"|"botId"|"appId"|"botToken"|"appToken">>;

function configured(c?: SlackConfig): c is Configured {
  return !!c && !!c.appId && /^A[A-Z0-9]+$/.test(c.appId) && !!c.teamId && /^T[A-Z0-9]+$/.test(c.teamId)
    && !!c.botId && /^B[A-Z0-9]+$/.test(c.botId) && !!c.botToken && !!c.appToken && !!c.agentId
    && !!c.cwd && isAbsolute(c.cwd);
}


export async function openSlack(config:PairedConfig, events:TransportEvents, http=fetch,
  createSocket:(url:string)=>DirectSocket=url=>new WebSocket(url)):Promise<PrivateTransport> {
  const {botToken,appToken,teamId,appId,botId}=config;
  if (!botToken || !appToken || !teamId || !appId) throw Error("incomplete_slack_config");
  const identity=await verifySlackBot(botToken,http);
  if (identity.team!==teamId || botId && identity.bot!==botId) throw Error("installation_mismatch");
  events.signal.throwIfAborted();
  const verified=await checkInstallation(http,botToken,identity,appId);
  events.signal.throwIfAborted();
  const url=await socketAddress(http,appToken,appId);
  events.signal.throwIfAborted();
  const socket=createSocket(url);
  return new Promise<PrivateTransport>((resolve,reject)=>{
    let ready=false, closed=false;
    const close=()=>{
      if (closed) return;
      closed=true;
      clearTimeout(deadline);
      events.signal.removeEventListener("abort",lost);
      socket.close();
    };
    const lost=()=>{
      if (closed) return;
      close();
      if (ready) events.lost();
      else reject(Error("slack_connection_failed"));
    };
    const deadline=setTimeout(lost,10_000);
    events.signal.addEventListener("abort",lost,{once:true});
    socket.addEventListener("error",lost);
    socket.addEventListener("close",lost);
    socket.addEventListener("message",event=>{
      if (closed) return;
      try {
        if (typeof event.data!=="string" || event.data.length>1_000_000) return lost();
        const frame:unknown=JSON.parse(event.data);
        if (!record(frame) || frame.type==="disconnect") return lost();
        if (!ready) {
          if (frame.type!=="hello" || !record(frame.connection_info) || frame.connection_info.app_id!==appId)
            return lost();
          ready=true;
          clearTimeout(deadline);
          resolve({
            identity,verified,format:"slack",close,
            peer:id=>slackUser(http,botToken,identity.team,id),
            post:(dm,thread,text)=>postSlackText(http,botToken,dm,thread,text),
          });
          return;
        }
        if (typeof frame.envelope_id!=="string" || !frame.envelope_id.trim()) {
          if (frame.type==="events_api") events.gap();
          return;
        }
        if (frame.type==="events_api") {
          const message=parseSlackMessage(frame.payload,identity,appId);
          if (message) events.receive(message);
        }
        // Receipt first. If local persistence failed, do not ACK a message we lost.
        socket.send(JSON.stringify({envelope_id:frame.envelope_id}));
      } catch { lost(); }
    });
  });
}

export class SlackService extends PairedSession {
  constructor(options:SlackOptions) {
    super({...options,channel:"slack",configured,
      open:(config,events)=>openSlack(config,events,options.fetch,options.socket)});
  }
}
