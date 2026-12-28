import { record } from "./slack-api.js";
import type { DirectSocket, PrivateTransport, TransportEvents } from "./paired-session.js";
export { record };
export type { PairedConfig, PrivateMessage, PrivateTransport, PostResult, TransportEvents } from "./paired-session.js";
export type SocketFactory = (url:string)=>DirectSocket;
export type Fields = Record<string,unknown>;

export function identifier(value:unknown): value is string {
  return typeof value==="string" && /^[^\x00-\x20\x7f]{1,160}$/.test(value) && value!=="unknown";
}
export function asTime(value:unknown) {
  if (typeof value!=="number" || !Number.isSafeInteger(value) || value<=0) return NaN;
  return value < 10_000_000_000 ? value * 1000 : value;
}

// Each call site constructs a fixed provider URL. Never use a webhook supplied in an event.
export async function jsonApi(http:typeof fetch,url:string,init:RequestInit,signal:AbortSignal,ms=10_000) {
  const response=await http(url,{...init,redirect:"error",
    signal:AbortSignal.any([signal,AbortSignal.timeout(ms)])});
  const body:unknown=await response.json();
  if (!record(body)) throw Error("invalid_platform_response");
  return {ok:response.ok,status:response.status,body};
}
export function post(data:unknown) {
  return {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(data)};
}

export interface SocketControl {
  readonly signal:AbortSignal;
  send(frame:Fields):void;
  ready(transport:Omit<PrivateTransport,"close">):void;
  onStop(fn:()=>void):void;
  stop():void;
}
interface SocketHandlers {
  opened?():void;
  incoming(frame:Fields):void;
}

// Reject before authentication. After authentication, report a single disconnect
// to the paired session, which owns backoff, intake and delivery recovery.
export function connectSocket(url:string,events:TransportEvents,
  protocol:(link:SocketControl)=>SocketHandlers,
  create:SocketFactory=url=>new WebSocket(url)):Promise<PrivateTransport> {
  events.signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const controller = new AbortController();
    const socket=create(url);
    let ready=false;
    const cleanup:Array<()=>void>=[];
    const deadline=setTimeout(()=>stop(),15_000);
    function close() {
      if (controller.signal.aborted) return;
      controller.abort();
      clearTimeout(deadline);
      events.signal.removeEventListener("abort",stop);
      for(const fn of cleanup) fn();
      socket.close();
    }
    function stop() {
      if (controller.signal.aborted) return;
      close();
      if (!ready) reject(Error("socket_handshake_failed"));
      else events.lost();
    }
    const link:SocketControl={
      signal:controller.signal,
      ready(transport) {
        if (ready || controller.signal.aborted) return stop();
        ready=true;
        clearTimeout(deadline);
        resolve({...transport,close});
      },
      send(frame) {
        if (controller.signal.aborted) return;
        try { socket.send(JSON.stringify(frame)); } catch { stop(); }
      },
      onStop(fn) { cleanup.push(fn); }, stop,
    };
    const handlers=protocol(link);
    events.signal.addEventListener("abort",stop,{once:true});
    socket.addEventListener("error",stop);
    socket.addEventListener("close",stop);
    socket.addEventListener("open",()=>{
      if (!controller.signal.aborted) try { handlers.opened?.(); } catch { stop(); }
    });
    socket.addEventListener("message",event=>{
      if (controller.signal.aborted) return;
      try {
        if (typeof event.data!=="string" || event.data.length>1_000_000) return stop();
        const frame:unknown=JSON.parse(event.data);
        if (!record(frame)) return stop();
        handlers.incoming(frame);
      } catch { stop(); }
    });
  });
}
