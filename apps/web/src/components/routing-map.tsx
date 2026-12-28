import { useEffect, useLayoutEffect, useRef, useState, type Ref, type CSSProperties } from "react";
import { Waypoints, Maximize2, Minimize2, Pause, Play } from "@/components/icons";
import { ChannelIcon } from "./channel-icon";
import { BrandAgentIcon } from "./brand-agent-icon";
import type { Theme } from "./workbench-shared";
import { mountScene, type BridgeSceneState } from "./bridge-scene";
import "./routing-map.css";

export type RouteNode = { id: string; label: string; value: string; online: boolean };
type Side = "channel" | "agent";
type Props = {
  paused: boolean;
  pause: (value:boolean) => void;
  trigger: Ref<HTMLButtonElement>;
  left: RouteNode[];
  right: RouteNode[];
  // Keep channel IDs separate from user-configurable agent IDs.
  onNode: (side: Side | "bridge", id: string) => void;
  theme: Theme;
  activeRun?: { id: string; agent: string };
};

function nodeY(index: number, total: number) {
  return ((index + 0.5) * 100) / total;
}

export function RoutingMap({ left, right, onNode, theme, activeRun, paused, pause, trigger }: Props) {
  const overlay = useRef<HTMLDialogElement>(null);
  const [fullscreen, expand] = useState(false);
  const [focus, highlight] = useState("");
  const [pulse, signal] = useState("");
  const previousRun = useRef(activeRun?.id);
  useEffect(() => {
    // One response to a real, newly observed run. Never infer a source from the channel list.
    const changed = previousRun.current !== activeRun?.id;
    previousRun.current = activeRun?.id;
    const next = changed && activeRun && !paused && !document.hidden ? "agent:" + activeRun.agent : "";
    const frame = requestAnimationFrame(() => signal(next));
    const timer = next ? window.setTimeout(() => signal(""), 850) : undefined;
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [activeRun, paused]);
  const sides = [
    ["channel", left],
    ["agent", right],
  ] as const;
  const canvas = useRef<HTMLCanvasElement>(null);
  const scene = useRef<ReturnType<typeof mountScene>>(undefined);
  const options = useRef<BridgeSceneState>({ paper: theme === "paper", active: "", paused, routes: [] });
  useLayoutEffect(() => {
    options.current = {
      paper: theme === "paper",
      active: focus || pulse,
      paused,
      routes: [left, right].map((nodes, side) =>
        nodes.map((n) => ({ key: (side ? "agent:" : "channel:") + n.id, online: n.online })),
      ),
    };
  }, [theme, focus, pulse, paused, left, right]);
  useLayoutEffect(() => {
    if (!canvas.current || typeof ResizeObserver === "undefined") return;
    const instance = mountScene(canvas.current, () => options.current);
    scene.current = instance;
    return () => {
      instance?.dispose();
      scene.current = undefined;
    };
  }, [fullscreen]);
  // Resize only when a port actually changes. Streaming updates can re-render the parent at high frequency.
  const layout = JSON.stringify(sides.map(([, nodes]) => nodes.map((n) => [n.id, n.online])));
  useEffect(() => {
    scene.current?.resume();
  }, [paused, theme, layout]);
  function exit() {
    expand(false);
    highlight("");
    overlay.current?.close();
  }
  function route(side: Side | "bridge", id: string) {
    if (fullscreen) exit();
    onNode(side, id);
  }
  const content = (
    <div className={"flow" + (fullscreen ? " big" : "") + (paused ? " stopped" : "")}>
      <div className="flowbar">
        <h3 title="流光示意连接方向，实际状态请查看节点">
          <Waypoints size={17} />
          连接拓扑
        </h3>
        <div className="grow" />
        <button
          className="icon"
          type="button"
          onClick={() => pause(!paused)}
          title={paused ? "开启动效" : "暂停动效"}
          aria-label={paused ? "播放动效" : "暂停动效"}
        >
          {paused ? <Play /> : <Pause />}
        </button>
        <button
          className="icon"
          type="button"
          title="切换全屏"
          aria-label={fullscreen ? "退出全屏" : "放大拓扑"}
          onClick={() => {
            if (fullscreen) exit();
            else {
              highlight("");
              expand(true);
              overlay.current?.showModal();
            }
          }}
        >
          {fullscreen ? <Minimize2 /> : <Maximize2 />}
        </button>
      </div>
      <div
        className="streams"
        style={{ "--nodes": Math.max(left.length, right.length, 3) } as CSSProperties}
        data-focus={!!focus}
        onMouseLeave={() => highlight("")}
      >
        <canvas ref={canvas} className="cb-route-scene" aria-hidden="true" />
        {sides.map(([side, nodes], n) => (
          <div className={"rail side" + n} key={side}>
            {nodes.map(({ id, label, value, online }, i) => {
              const key = side + ":" + id;
              const description = label + " · " + value + (side === "agent" && online && id !== "" ? " 个会话" : "");
              return (
                <button
                  type="button"
                  data-agent={n ? id : undefined}
                  className={online ? "" : "offline"}
                  aria-label={description}
                  title={description}
                  key={id}
                  style={{ top: nodeY(i, nodes.length) + "%" }}
                  onClick={() => route(side, id)}
                  onFocus={() => highlight(key)}
                  onBlur={() => highlight("")}
                  onMouseEnter={() => highlight(key)}
                  onMouseLeave={() => highlight("")}
                >
                  {side === "channel" && (id === "feishu" || id === "telegram" || id === "slack" || id === "web" || id === "bots") ? (
                    <ChannelIcon channel={id} size={18} />
                  ) : (
                    <BrandAgentIcon agentId={id} className="size-[17px]" />
                  )}
                  <span>{label}</span>
                  <b>{value}</b>
                  <i />
                </button>
              );
            })}
          </div>
        ))}
        <button
          className="central"
          type="button"
          aria-label="打开系统配置"
          onClick={() => route("bridge", "")}
          onFocus={() => highlight("bridge")}
          onBlur={() => highlight("")}
          onMouseEnter={() => highlight("bridge")}
          onMouseLeave={() => highlight("")}
        >
          <span>BRIDGE</span>
        </button>
      </div>
    </div>
  );
  return (
    <>
      <button type="button" className="icon" title={paused ? "播放动效" : "暂停动效"}
        aria-label={paused ? "播放动效" : "暂停动效"} onClick={()=>pause(!paused)}>
        {paused?<Play size={15}/>:<Pause size={15}/>}
      </button>
      <button className="icon" ref={trigger} type="button" title="查看连接拓扑" aria-label="放大拓扑"
        onClick={()=>{highlight("");expand(true);overlay.current?.showModal();}}>
        <Waypoints size={17}/>
      </button>
      <dialog ref={overlay} aria-label="连接拓扑" onCancel={exit}>
        {fullscreen && content}
      </dialog>
    </>
  );
}
