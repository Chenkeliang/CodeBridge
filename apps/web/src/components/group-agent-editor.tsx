import { useState } from "react";
import type { GroupAgentProfile, ManagedChannel } from "@codebridge/core";
import { TaskField, taskInputClass } from "./task-ui";
import { Button } from "./ui/button";

type Group = NonNullable<ManagedChannel["groupAccess"]>[number];
type Catalog = NonNullable<ManagedChannel["catalog"]>;
type Mode = GroupAgentProfile["tools"][number]["mode"];
const modes = { read: "只读", owner: "所有者确认", requester: "发起人确认" };
const replacement = "新配置会覆盖原助手和个人长期追加权限，不继承群默认权限。保留个人拒绝和有效的限时只读权限。";
const removal = "移除受限助手并清除个人追加权限，恢复群默认权限，保留个人拒绝。";

export function AgentScope({ group, agent, id, model, catalog, inspect }: {
  group: Group; agent: GroupAgentProfile; id: string; model?: string; catalog: Catalog; inspect: (id: string) => void;
}) {
  const effective = group.users.find(user => user.id === id)?.effective ?? [];
  return <>
    <small>受限助手 · {agent.name} · {agent.model || "协作模型" + (model ? " " + model : "")}</small>
    {!agent.tools.length && <small>未配置工具，不继承群默认权限</small>}
    {group.readLeases?.[id]?.map(row=>
      <small key={"limited-"+row.capabilityId}>{catalog.find(c=>c.id===row.capabilityId)?.name??row.capabilityId} · 限时只读 ·
        {" 截止 "+new Date(row.expiresAt).toLocaleString()}</small>)}
    {agent.tools.map(tool => {
      const item = catalog.find(c => c.id === tool.id);
      const binding = group.bindings?.[id]?.find(row => row.id === tool.id);
      const active = effective.includes(tool.id);
      const paused = active && tool.mode !== "read" && (!group.writes || group.effectiveRules?.[id]?.[tool.id]?.readOnly);
      return <small key={tool.id}>
        {item ? <button className="text-accent hover:underline" onClick={() => inspect(tool.id)}>{item.name}</button> : tool.id}
        {" · " + (tool.mode==="requester" && item?.groupConfirmation ? "发起人原群确认" : modes[tool.mode])}
        {binding && " · " + binding.version + " / 第 " + binding.epoch + " 次发布"}
        {!active ? <span className="text-warning"> · 已失效{binding?.reason && " · " + binding.reason}</span> :
          paused ? " · 只读已生效，写入暂停" : " · 已生效"}
      </small>;
    })}
  </>;
}

export function GroupAgentEditor({ group, users, name, catalog, model, busy, propose }: {
  group?: Group; users: string[]; name: (id: string) => string; catalog: Catalog; model?: string; busy: boolean;
  propose: (agent: GroupAgentProfile | undefined, summary: string) => void;
}) {
  const initial = group?.agents?.[users[0]];
  const [title, setTitle] = useState(initial?.name ?? "");
  const [customModel, setModel] = useState(initial?.model ?? "");
  const [tools, setTools] = useState(initial?.tools ?? []);
  const [allow,setAllow]=useState(initial?.allowRequestableReads===true);
  const agent = { ...(allow?{allowRequestableReads:true}:{}),name: title.trim(), model: customModel.trim() || undefined, tools };
  const validName = /^[\p{Script=Han}a-zA-Z0-9 ._-]{1,36}$/u.test(agent.name);
  const validModel = !agent.model || (agent.model.length <= 160 && /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.:/-]+$/.test(agent.model));
  const existing = users.filter(id => group?.agents?.[id]);
  const temporary = users.filter(id => group?.temporary?.some(row => row.id === id));
  const timed = users.flatMap(user=>(group?.readLeases?.[user]??[])
    .filter(row=>row.expiresAt>Date.now()).map(row=>({...row,id:row.capabilityId,user})));
  const maxTools = 12;
  const options = catalog.filter(c => c.phases?.includes("inspect")).map(item => {
    const choices: Mode[] = ["read"];
    if (item.risk === "production_write" && (item.privatePreview || item.groupConfirmation)) {
      for (const mode of ["owner", "requester"] as const) if (item.confirmations?.includes(mode)) choices.push(mode);
    }
    const denied = users.filter(id => {
      const deny = group?.denied?.[id];
      return deny?.includes("*") || deny?.includes(item.id);
    });
    const tool = tools.find(t => t.id === item.id);
    const limited = timed.filter(row=>row.id===item.id);
    return { item, choices, denied, tool, limited, unsupported: tool && !choices.includes(tool.mode) };
  });
  const unavailable = tools.filter(t => !options.some(o => o.item.id === t.id));
  const invalidTools = unavailable.length > 0 || tools.length > maxTools || !tools.length || options.some(o => o.unsupported || (o.tool && o.denied.length));
  const paused = !group?.writes && tools.some(t => t.mode !== "read");
  const defaults = model ? "协作模型 " + model : "协作模型";
  const summary = [
    "设置受限助手 · " + agent.name + " · " + (agent.model || defaults),
    replacement,
    allow?"允许申请本群已开放的查询":"不允许申请额外查询",
    ...timed.map(row=>name(row.user)+" · "+(catalog.find(c=>c.id===row.id)?.name??row.id)+
      (tools.some(t=>t.id===row.id)?" 转为所选长期权限":allow?" 保留至 "+new Date(row.expiresAt).toLocaleString():" 收回限时只读")),
    ...tools.map(tool => {
      const item = catalog.find(c => c.id === tool.id);
      return (item ? item.name + " · " + item.id + "@" + item.version : tool.id) + " · " + (tool.mode==="requester" && item?.groupConfirmation ? "发起人原群确认" : modes[tool.mode]);
    }),
    paused && "本群写入暂停，当前仅可查询。",
  ].filter(Boolean).join("\n");
  return <>
    <div>
      {initial && <p>已载入 {name(users[0])} 的助手配置。</p>}
      <p>{replacement}</p>
      {!!temporary.length && <p role="alert">{temporary.map(name).join("、")} 正在临时使用个人 Agent。请先到「临时授权」收回权限。</p>}
    </div>
    <div className="grid gap-3 md:grid-cols-2">
      <TaskField label="助手名称" hint="1–36 个字符，支持中英文、数字、空格、点、下划线和短横线">
        <input className={taskInputClass} aria-label="助手名称" maxLength={36} value={title} placeholder="例如 巡检助手"
          aria-invalid={!!title && !validName} onChange={event => setTitle(event.target.value)}/>
        {!!title && !validName && <span className="text-warning">请按下方格式填写助手名称。</span>}
      </TaskField>
      <TaskField label="Pi 模型（可选）" hint={"留空使用" + defaults + "，指定时填写 provider/model"}>
        <input className={taskInputClass} aria-label="助手模型" maxLength={160} value={customModel} placeholder={model || "provider/model"}
          aria-invalid={!validModel} onChange={event => setModel(event.target.value)}/>
        {!validModel && <span className="text-warning">请核对服务商和模型编号，或留空。</span>}
      </TaskField>
    </div>
    <label className="flex items-center gap-2"><input type="checkbox" aria-label="允许申请额外查询" checked={allow}
      onChange={event=>setAllow(event.target.checked)}/>允许申请本群已开放的查询</label>
    <div>
      <strong>工具与 Skill · 已选 {tools.length} / {maxTools}</strong>
      <small>至少选择一项。每项工具自动使用能力包内的 Skill。默认只读，写入前按工具规则确认。</small>
      {paused && <p>本群写入暂停，当前仅可查询。授权生效后可另行申请开启写入。</p>}
    </div>
    {!options.length && <p>当前环境没有支持核查的已上架群工具。请先在能力目录核对上架范围。</p>}
    {!!unavailable.length && <div className="co-bar">
      <p>以下工具已不可用，请移除后再核对。{unavailable.map(t => t.id).join("、")}</p>
      <Button variant="outline" size="sm" onClick={() => setTools(tools.filter(t => !unavailable.includes(t)))}>移除不可用工具</Button>
    </div>}
    {!!options.length && <div className="resource-panel">{options.map(({item, choices, denied, tool, limited, unsupported}) =>
      <div className="co-row" key={item.id}>
        <label className="flex flex-1 min-w-[min(100%,14rem)] items-start gap-3">
          <input type="checkbox" aria-label={"选择工具 " + item.name} checked={!!tool} disabled={!tool && tools.length >= maxTools}
            onChange={event => setTools(event.target.checked ? [...tools, { id: item.id, mode: "read" }] : tools.filter(t => t.id !== item.id))}/>
          <span className="min-w-0">
            <strong>{item.name}</strong>{item.adapter && " · " + item.adapter.toUpperCase()} · {item.version}
            {catalog.some(other => other.name === item.name && other.id !== item.id) && <small>{item.id}</small>}
            <small>{item.summary}</small>
            {item.messageRequest && <small>明确请求直接出卡 · {item.groupConfirmation ? "发起人在原群确认" : "私聊预览"}{item.confirmations?.includes("owner") && " · 负责人审批走私聊"}</small>}
            {allow && group?.requestableReads?.includes(item.id) && !tool && <small>无权限时可向负责人申请查询</small>}
            {(!tool || choices.length === 1) && <small>{choices.map(mode => modes[mode]).join(" / ")}</small>}
            {!!limited.length && <small>{limited.map(x=>name(x.user)).join("、")} 当前为限时只读。选中并确认后转为所选长期权限。</small>}
            {!!denied.length && <small><span className="text-warning">{denied.map(name).join("、")} 已拒绝此工具。{tool && "请取消勾选工具或成员。"}</span></small>}
            {unsupported && <small><span className="text-warning">原审批方式已失效，请重新选择权限或移除此工具。</span></small>}
          </span>
        </label>
        {tool && (choices.length > 1 || unsupported) && <div className="resource-switcher">
          {choices.map(mode => <button key={mode} aria-pressed={tool.mode === mode} aria-label={item.name + " · " + modes[mode]}
            onClick={() => setTools(tools.map(t => t.id === item.id ? { ...t, mode } : t))}>{modes[mode]}</button>)}
        </div>}
      </div>)}</div>}
    {!!existing.length && <small>{removal}{existing.length !== users.length && "如需移除，请只勾选已设置助手的成员。"}</small>}
    <div className="flex flex-wrap gap-2">
      <Button variant="secondary" aria-label="核对助手配置" disabled={busy || !validName || !validModel || invalidTools || !!temporary.length}
        onClick={() => propose(agent, summary)}>核对助手配置</Button>
      {existing.length === users.length && <Button variant="outline" disabled={busy}
        onClick={() => propose(undefined, removal + "\n群默认权限 · " + (group?.defaults.map(id => catalog.find(c => c.id === id)?.name ?? id).join("、") || "无"))}>
        移除受限助手
      </Button>}
    </div>
  </>;
}
