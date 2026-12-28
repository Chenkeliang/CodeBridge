import { useCallback, useEffect, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { request } from "@/lib/api";
import { Button } from "./ui/button";
import { taskInputClass } from "./task-ui";
import { LoaderCircle, ShieldCheck, CircleAlert } from "./icons";

interface Login { loginId:string; qr:string; until:number }
interface Progress { status:"waiting"|"scanned"|"pin"|"verified"|"expired"|"unsupported"; appId?:string }
type Props={
  id:string; revision:string; previous?:string; locked:boolean; saved:{current:string|undefined};
  onReady:(appId:string,loginId?:string)=>void;
};

/** Render QR locally. Only the short-lived handle and public application ID reach this page. */
export function WeixinLogin({id,revision,previous,locked,saved,onReady}:Props) {
  const [login,setLogin]=useState<Login>();
  const [pin,setPin]=useState("");
  const [progress,setProgress]=useState<Progress["status"]>();
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const active=useRef<AbortController|undefined>(undefined);
  const handle=useRef<string|undefined>(undefined);
  const timer=useRef<number|undefined>(undefined);
  const until=useRef<number|undefined>(undefined);
  const notify=useRef(onReady);
  notify.current=onReady;
  const url="/v1/management/bots/"+encodeURIComponent(id)+"/weixin-";
  const headers={"if-match":revision};
  const release=useCallback(()=>{
    active.current?.abort();
    window.clearTimeout(timer.current);
    window.clearTimeout(until.current);
    const loginId=handle.current;
    handle.current=undefined;
    if (loginId && saved.current!==loginId) void request(url+"cancel",{method:"POST",headers:{"if-match":revision},
      body:JSON.stringify({loginId})}).catch(()=>{/* The Bridge also expires abandoned handles. */});
  },[revision,url,saved]);
  useEffect(()=>release,[release]);

  function fail(reason:string) {
    release();
    setBusy(false);setLogin(undefined);setPin("");setError(reason);
    notify.current("");
  }
  async function poll(value:Login,signal:AbortSignal,code?:string) {
    if (signal.aborted) return;
    if (document.hidden && !code) {
      timer.current=window.setTimeout(()=>void poll(value,signal),1500);
      return;
    }
    if (code) { setBusy(true);setPin(""); }
    try {
      const result=await request<Progress>(url+"status",{
        method:"POST",signal,headers,body:JSON.stringify({loginId:value.loginId,pin:code}),
      });
      if (signal.aborted) return;
      setBusy(false);
      setProgress(result.status);
      if (result.status==="waiting" || result.status==="scanned") {
        timer.current=window.setTimeout(()=>void poll(value,signal),1500);
      } else if (result.status==="verified" && result.appId) {
        if (previous && previous!==result.appId) return fail("扫码账号与原机器人不符，请新增账号。");
        setLogin({...value,qr:""});
        notify.current(result.appId,value.loginId);
      } else if (result.status!=="pin") {
        fail(result.status==="expired"?"二维码已过期，请重新获取。":"暂时无法连接该账号或地区，请核对微信授权状态。");
      }
    } catch { if (!signal.aborted) fail("微信授权中断，请检查网络或刷新后重新扫码。"); }
  }
  async function begin() {
    release();
    const controller=active.current=new AbortController();
    setProgress(undefined);setPin("");setLogin(undefined);setError("");setBusy(true);
    notify.current("");
    try {
      const value=await request<Login>(url+"qr",{method:"POST",headers,body:"{}",signal:controller.signal});
      if (controller.signal.aborted) return;
      if (!value.qr || !value.loginId || value.until<=Date.now()) throw Error();
      handle.current=value.loginId;
      setLogin(value);setBusy(false);
      until.current=window.setTimeout(()=>fail("授权已过期，请重新扫码。"),value.until-Date.now());
      void poll(value,controller.signal);
    } catch { if (!controller.signal.aborted) fail("无法获取二维码，请核对本机网络和配置版本。"); }
  }

  return <div className="grid min-w-0 gap-3 rounded-xl bg-surface-soft p-4 text-sm text-ink md:col-span-2">
    <strong>微信机器人 · 扫码授权</strong>
    <p className="leading-6 text-muted">请用本人微信扫描，核对手机上的授权说明。二维码只在本机生成，保存后还需启用并完成本人配对。</p>
    <div className="grid min-h-[204px] min-w-0 place-items-center rounded-xl bg-surface" aria-busy={busy}>
      {progress==="pin" && login ? <div className="grid max-w-60 gap-2 px-3">
        <p className="text-xs leading-5 text-muted">输入微信手机端显示的本次验证码。请勿发到聊天里。</p>
      <input aria-label="微信数字验证码" type="password" inputMode="numeric" autoComplete="off"
        disabled={locked||busy} className={taskInputClass} maxLength={8} value={pin}
        onKeyDown={e=>{
          if (e.key!=="Enter") return;
          e.preventDefault();
          if (!busy && pin.length>=4 && active.current) void poll(login,active.current.signal,pin);
        }}
        onChange={e=>setPin(e.target.value.replace(/\D/g,""))}/>
      <Button type="button" disabled={locked||busy||pin.length<4}
        onClick={()=>active.current && void poll(login,active.current.signal,pin)}>提交验证码</Button>
      </div> : login?.qr ? <QRCodeSVG value={login.qr} title="微信机器人授权二维码" size={204}
        level="M" marginSize={4} className="h-auto max-w-full rounded-lg"/> :
        busy ? <LoaderCircle className="text-muted motion-safe:animate-spin" size={28}/> :
        error ? <CircleAlert size={32} className="text-danger"/> :
        <ShieldCheck size={36} className={login?"text-success":"text-muted"}/>}
    </div>
    <p className={"min-h-10 text-sm leading-5 "+(error?"text-danger":"text-muted")} role={error?"alert":"status"}>
      {error || (busy ? login ? "正在验证…" : "正在获取二维码…" :
        progress==="verified" && login ? "微信已授权，请在有效期内保存。" :
        login && progress==="scanned" ? "已扫码，请在手机上确认。" :
        login && progress==="pin" ? "等待验证" : login ? "等待微信扫码…" : "获取二维码后，用本人微信扫码。")}
    </p>
    <Button type="button" className="w-fit min-w-36" variant="outline" disabled={locked||busy} onClick={()=>void begin()}>
      {busy?"处理中…":login || previous ? "重新扫码" : "获取微信二维码"}
    </Button>
  </div>;
}
