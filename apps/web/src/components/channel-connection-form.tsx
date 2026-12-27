import { useEffect, useId, useRef, useState } from "react";
import { Check, KeyRound, Plug, RefreshCw, Save, X } from "@/components/icons";
import type { ManagedChannel, ChannelVerification } from "@codebridge/core";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { channelConnectionLabel } from "@/components/workbench-shared";

const inputClass = "w-full rounded-md border border-line-strong bg-surface px-3 py-2 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-muted disabled:opacity-50";
export function ChannelConnectionForm({ value, revision, change, busy, accessDirty, onDirty }: {
  value: ManagedChannel; revision: string; busy: boolean; accessDirty: boolean; onDirty: (dirty: boolean) => void;
  change: (url: string, method: "POST" | "PATCH" | "PUT", body: unknown) => Promise<void>;
}) {
  const [appId, setAppId] = useState(value.connection?.appId ?? "");
  const [secret, setSecret] = useState("");
  const [updating, setUpdating] = useState(false);
  const showForm = !value.configured || updating;
  const fieldId = useId();
  const password = useRef<HTMLInputElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const wasUpdating = useRef(false);
  useEffect(() => {
    if (updating) password.current?.focus();
    else if (wasUpdating.current) toggle.current?.focus();
    wasUpdating.current = updating;
  }, [updating]);
  const source = value.connection?.environmentManaged ? "环境变量" : ({
    keychain: "系统钥匙串", env: "环境变量", plaintext: "本地配置（建议重新安全保存）", missing: "尚未配置", placeholder: "尚未配置",
  }[value.credentialSource] ?? "未检测");
  const [testing, setTesting] = useState(false), [error, setError] = useState<string | null>(null);
  const [verified, setVerified] = useState<ChannelVerification | null>(null);
  const connection = value.connection;
  const dirty = Boolean(secret || appId !== (connection?.appId ?? ""));
  const applying = connection?.state === "applying";
  const fieldsDisabled = busy || testing || applying || connection?.environmentManaged;
  const incomplete = !value.configured && (!secret || value.channel === "feishu" && !appId);
  const body = connection?.environmentManaged ? {} : value.channel === "feishu" ? { appId, appSecret: secret } : { botToken: secret };
  function update(nextId: string, nextSecret: string) {
    setAppId(nextId); setSecret(nextSecret); setVerified(null); setError(null);
    onDirty(Boolean(nextSecret || nextId !== (connection?.appId ?? "")));
  }
  async function test() {
    setTesting(true); setError(null); setVerified(null);
    try { setVerified(await api.testChannelConnection(value.channel, revision, body)); }
    catch (caught) { setError(caught instanceof Error ? caught.message : "凭据验证未完成，请重试"); }
    finally { setTesting(false); }
  }
  async function save() {
    setError(null); setVerified(null);
    try { await change(`/connections/${value.channel}`, "PUT", body); setSecret(""); setUpdating(false); onDirty(false); }
    catch { /* The page retains the fields and displays the action error. */ }
  }
  return <section aria-label="渠道连接设置" className="grid min-w-0 gap-5">
    <div className="resource-section-title">
      <h2>{value.configured ? "连接概览" : "连接凭据"}</h2>
      <span className="inline-flex items-center gap-2"><Plug className="size-4" />{channelConnectionLabel(value)}</span>
    </div>
    {value.configured && <dl className="resource-connection-summary" data-state={connection?.state}>
      <div><dt>当前机器人</dt><dd>{connection?.identity || connection?.appId || "未获取身份"}</dd></div>
      <div><dt>凭据来源</dt><dd>{source}</dd></div>
      <div><dt>管理员</dt><dd>{value.administrators.length} 人</dd></div>
      <div><dt>允许的聊天</dt><dd>{value.allowedChats.length ? value.allowedChats.length + " 个" : "未列出"}</dd></div>
    </dl>}
    {connection?.message && <p className="text-sm leading-6 text-muted" role="status">{connection.message}</p>}
    {connection?.environmentManaged && <p className="text-sm leading-6 text-muted">凭据由启动环境变量管理。请在服务环境中更新并重启；这里可以验证当前配置。</p>}
    <form aria-label="渠道凭据" className="grid min-w-0 gap-4" onSubmit={(event) => { event.preventDefault(); if (showForm && !fieldsDisabled && !accessDirty && !incomplete) void save(); }}>
      <div id={fieldId} className="resource-credentials" hidden={!showForm}>
      <div className={cn("grid min-w-0 items-start gap-4", value.channel === "feishu" && "md:grid-cols-2")}>
      {value.channel === "feishu" && <label className="grid gap-1.5 text-sm font-medium text-ink">App ID<input aria-label="飞书 App ID" autoComplete="off" className={inputClass} disabled={fieldsDisabled} onChange={(event) => update(event.target.value, secret)} placeholder="cli_…" readOnly={value.configured} value={appId} />{value.configured && <span className="text-xs font-normal leading-5 text-muted">当前实例的应用身份保持不变，可轮换此应用的 Secret。</span>}</label>}
      <label className="grid gap-1.5 text-sm font-medium text-ink">{value.channel === "feishu" ? "App Secret" : "Bot Token"}<input ref={password} aria-label={value.channel === "feishu" ? "飞书 App Secret" : "Telegram Bot Token"} autoComplete="off" className={inputClass} disabled={fieldsDisabled} onChange={(event) => update(appId, event.target.value)} placeholder={value.configured ? "已保存；留空保留当前凭据" : "粘贴凭据，输入不会显示"} spellCheck={false} type="password" value={secret} /></label>
      </div>
      <p className="text-xs leading-5 text-muted">新密钥验证通过后存入系统钥匙串。留空沿用当前凭据，保存后需要单独应用连接。</p>
      </div>
      {error && <p className="text-sm text-danger" role="alert">{error}</p>}
      {verified && <p className="flex items-start gap-2 text-sm text-success" role="status"><Check className="mt-0.5 size-4 shrink-0" /><span>{verified.message}：{verified.identity}。本次验证没有保存配置或发送消息。</span></p>}
      <div className="flex flex-wrap gap-2">
        {showForm
          ? <Button key="save" disabled={Boolean(fieldsDisabled || accessDirty || incomplete)} type="submit" variant="secondary"><Save className="mr-1.5 size-4" />{busy ? "处理中…" : "验证并保存凭据"}</Button>
          : !connection?.environmentManaged && <Button key="update" type="button" ref={toggle} aria-expanded={false} aria-controls={fieldId} disabled={busy || testing || applying} variant="outline" onClick={() => setUpdating(true)}><KeyRound size={15}/>更新凭据</Button>}
        <Button disabled={Boolean(busy || testing || applying || incomplete)} onClick={() => void test()} type="button" variant="outline"><Check className="mr-1.5 size-4" />{testing ? "验证中…" : "仅验证凭据"}</Button>
        {(dirty || updating) && <Button aria-controls={fieldId} aria-expanded={updating} disabled={busy || testing || applying} onClick={() => { update(connection?.appId ?? "", ""); setUpdating(false); }} type="button" variant="ghost"><X className="mr-1 size-4" />{dirty ? "取消输入" : "收起"}</Button>}
      </div>
    </form>
    {accessDirty && <p className="text-xs leading-5 text-muted">访问设置有未保存的修改，请先保存访问设置，再更改或应用凭据。</p>}
    {value.configured && connection?.canApply && <div className="resource-actions"><Button disabled={Boolean(busy || testing || applying || accessDirty || dirty || connection.blockedReason)} onClick={() => void change(`/connections/${value.channel}/apply`, "POST", {}).catch(() => {})} type="button" variant="outline"><RefreshCw className="mr-1.5 size-4" />{applying ? "正在应用连接…" : connection.state === "connected" ? "重新连接" : "应用连接"}</Button><p className="min-w-[min(100%,12rem)] flex-1 text-xs leading-5 text-muted">{connection.blockedReason ?? (dirty ? "请先保存或取消凭据输入。" : "应用连接只更新当前渠道；有执行或等待审批的任务时不会切换。")}</p></div>}
    <p className="text-xs leading-5 text-muted">{!value.configured && `凭据来源：${source}。`}<a className="underline underline-offset-4" href={value.channel === "feishu" ? "https://open.feishu.cn/app" : "https://core.telegram.org/bots/tutorial#obtain-your-bot-token"} rel="noreferrer" target="_blank">获取凭据与配置说明</a></p>
  </section>;
}
