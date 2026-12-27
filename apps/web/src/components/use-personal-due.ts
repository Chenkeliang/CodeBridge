import { useCallback, useEffect, useState } from "react";
import { request } from "@/lib/api";
import type { PanelArea } from "./workbench-shared";

const key = "codebridge:personal-badge";
/** Existing installations do not poll. Store only an opt-in bit, never contacts or messages. */
export function usePersonalDue(area: PanelArea) {
  const [count, setCount] = useState(0);
  const update = useCallback((enabled: boolean, count: number) => {
    if (enabled) localStorage.setItem(key,"1");
    else localStorage.removeItem(key);
    setCount(enabled ? count : 0);
  }, []);
  useEffect(()=>{
    if (area==="personal" || localStorage.getItem(key)!=="1") return;
    let alive=true;
    async function refresh() {
      if (document.hidden || localStorage.getItem(key)!=="1") return;
      try {
        const state=await request<{enabled:boolean;count:number}>("/v1/personal-assistant/badge");
        if (alive) update(state.enabled,state.count);
      } catch {
        // A badge is advisory. Never block the main inbox or replace a known total on a failed poll.
      }
    }
    void refresh();
    const timer=window.setInterval(refresh,60_000);
    document.addEventListener("visibilitychange",refresh);
    return ()=>{alive=false;window.clearInterval(timer);document.removeEventListener("visibilitychange",refresh);};
  },[area,update]);
  return [count, update] as const;
}
