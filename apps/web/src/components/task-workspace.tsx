import { useState } from "react";
import { BellRing, CalendarClock, Laptop, Send } from "@/components/icons";
import { AgentTasksPage, type TaskLocation } from "@/components/agent-tasks-page";
import { ManagementPage, moveResourceFocus } from "@/components/management-page";

const tabs = [
  { id: "agent", label: "定时任务", icon: CalendarClock },
  { id: "local", label: "本地计划", icon: Laptop },
  { id: "publisher", label: "推送", icon: Send },
  { id: "alert", label: "告警", icon: BellRing },
] as const;
export type TaskTab = (typeof tabs)[number]["id"];

export function TaskWorkspace({ initial, initialTab, onNotify, onOpenSession, onScheduleSettings, onDirtyChange }: {
  onScheduleSettings?: () => void; onDirtyChange?: (dirty: boolean) => void;
  initialTab?: TaskTab; initial?: TaskLocation | null;
  onNotify: (message: string, kind?: "info" | "error") => void; onOpenSession: (id: string) => Promise<void>;
}) {
  const [tab, setTab] = useState<TaskTab>(initial ? "agent" : initialTab ?? "agent");
  const [agentCount, setAgentCount] = useState<number>();
  const [counts, setCounts] = useState<Record<Exclude<TaskTab, "agent">, number>>();
  const navigation = <nav aria-label="任务类型">
      <div className="resource-task-tabs" onKeyDown={moveResourceFocus}>
        {tabs.map(({ id, label, icon: Icon }) => {
          const count = id === "agent" ? agentCount : counts?.[id];
          return <button type="button" key={id} aria-pressed={tab === id} onClick={() => setTab(id)}>
            <Icon size={16}/>{label}{count !== undefined && <span aria-label={`最近读取 ${count} 项`}>{count}</span>}
          </button>;
        })}
      </div>
    </nav>;
  return <section aria-label="任务工作区" className="resource-tasks flex min-h-0 flex-1 flex-col">
    {tab === "agent"
      ? <AgentTasksPage navigation={navigation} onScheduleSettings={onScheduleSettings} onDirtyChange={onDirtyChange} initial={initial} onCount={setAgentCount} onNotify={onNotify} onOpenSession={onOpenSession} />
      : <ManagementPage navigation={navigation} area="tasks" taskTab={tab} key={tab} onCounts={setCounts} onNotify={onNotify} onOpenSession={onOpenSession} />}
  </section>;
}
