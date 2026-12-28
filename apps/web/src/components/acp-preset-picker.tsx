import { useState } from "react";
import type { AcpPreset } from "@codebridge/core";
import { request } from "@/lib/api";
import { TaskSelect } from "./task-ui";
import { Button } from "./ui/button";

export function AcpPresetPicker({ busy, refresh }: { busy: boolean; refresh: () => void }) {
  const [list, setList] = useState<AcpPreset[]>([]);
  const [selected, select] = useState("");
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState(false);
  async function load() {
    if (loading) return;
    setNotice("");
    setLoading(true);
    setError(false);
    try {
      const { presets } = await request<{ presets: AcpPreset[] }>("/v1/acp/presets");
      if (!Array.isArray(presets) || !presets.length || new Set(presets.map(p=>p.id)).size !== presets.length ||
          presets.some(p=>typeof p.id !== "string" || !/^[a-z0-9-]{1,32}$/.test(p.id) ||
            typeof p.name !== "string" || typeof p.command !== "string" || typeof p.found !== "boolean" ||
            !Array.isArray(p.args) || p.args.some((arg:unknown)=>typeof arg !== "string"))) throw Error();
      setList(presets);
      select(list.length && (!selected || presets.some(p=>p.id===selected)) ? selected
        : presets.find(item => item.found)?.id ?? presets[0]!.id);
    } catch {
      select("");
      setList([]);
      setError(true);
    } finally { setLoading(false); }
  }
  const preset = list.find(item => item.id === selected);
  const command = preset
    ? 'codebridge-runner acp register acp-' + preset.id + ' --preset ' + preset.id + ' --cwd "$PWD"'
    : 'codebridge-runner acp register acp-local --name "Local ACP" --cwd "$PWD" -- /absolute/path/to/agent acp';
  return <details className="resource-disclosure" onToggle={e => {
    if (e.currentTarget.open && !list.length) void load();
  }}>
    <summary>添加本机 ACP Agent</summary>
    <div className="grid gap-3 text-sm leading-6 text-muted">
      <p>选择本机已安装的程序，在目标项目的终端预览启动项。查找程序不会安装、启动或登录。</p>
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1 basis-52 sm:max-w-sm">
          <TaskSelect label="ACP 启动预设" value={selected} disabled={loading}
            onChange={id => { select(id); setNotice(""); }}
            options={[...list.map(p => ({value:p.id, label:p.name + (p.found ? " · 已找到程序" : " · 未找到程序")})),
              {value:"", label:"自定义启动程序"}]}/>
        </div>
        <Button variant="outline" disabled={loading} onClick={() => void load()}>{loading ? "查找中…" : "重新查找"}</Button>
      </div>
      {error && <p role="alert">暂时取不到预设，请检查 Runner 版本和连接。仍可自定义登记。</p>}
      {preset ? <p>启动方式 <code className="text-ink">{[preset.command, ...preset.args].join(" ")}</code>
        {preset.found ? "。登记后需要另行检测连接。" : "。Runner 未在搜索路径中找到程序。已安装时可在命令末尾加 --program 和程序绝对路径。"}</p>
        : <p>替换示例中的程序路径和参数，使用支持 ACP 标准输入输出的本机程序。</p>}
      <code className="whitespace-pre-wrap break-all rounded-lg bg-surface-soft p-3 font-mono text-xs text-ink">{command}</code>
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="outline" disabled={loading} onClick={async () => {
          try { await navigator.clipboard.writeText(command); setNotice("已复制，请在项目目录核对后执行。"); }
          catch { setNotice("请手动选择并复制上方命令。"); }
        }}>复制预览命令</Button>
        <span role="status">{notice}</span>
      </div>
      <p>程序使用本机账号，可访问文件和网络。核对来源、路径和预览中的修订值后，{preset ? "在命令末尾" : "在分隔符 -- 前"}加上 <code>--approve</code> 和完整修订值，再次运行。</p>
      <p>在实例的专用环境中完成登录，刷新列表，再点「检测连接」验证协议。</p>
      <details><summary className="cursor-pointer text-sm">源码启动和多项目登记</summary>
        <p>源码版可将命令开头换为本机编译的 Runner 入口。同一程序要登记到不同项目，请给每个实例取不同的 <code>acp-</code> 开头的名称。</p>
      </details>
      <Button variant="outline" className="w-fit" disabled={busy} onClick={refresh}>刷新已登记实例</Button>
    </div>
  </details>;
}
