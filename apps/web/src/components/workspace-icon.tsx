import { AtSign, Bot, Blocks, CalendarClock, Inbox, LayoutDashboard, MessagesSquare, Radio, Sliders, Users } from "./icons";
import type { PanelArea } from "./workbench-shared";

const shapes = {
  overview: LayoutDashboard, agents: MessagesSquare, tasks: CalendarClock, inbox: Inbox,
  personal: AtSign,
  settings: Bot, collaboration: Users, channels: Radio, skills: Blocks, system: Sliders,
} satisfies Record<PanelArea, typeof Bot>;

export function WorkspaceIcon({ area }: { area: PanelArea }) {
  const Icon = shapes[area];
  return <Icon size={17} className="cb-glyph" />;
}
