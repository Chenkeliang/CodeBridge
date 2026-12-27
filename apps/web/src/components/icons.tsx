import type { SVGProps } from "react";
import sprite from "./bridge-icons.svg?no-inline";

type Props = SVGProps<SVGSVGElement> & { size?: string | number };

// External symbols keep the artwork and its mask ids out of repeated list rows.
function glyph(name: string) {
  return function Icon({ size = 18, className = "", ...props }: Props) {
    return (
      <svg
        aria-hidden="true"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={("cb-icon " + className).trim()}
        {...props}
      >
        <use href={sprite + "#cb-" + name} />
      </svg>
    );
  };
}

export const Activity = glyph("activity");
export const AlertTriangle = glyph("triangle-alert");
export const Archive = glyph("archive");
export const ArchiveFolder = glyph("folder-archived");
export const ArrowDown = glyph("arrow-down");
export const ArrowLeft = glyph("arrow-left");
export const ArrowRight = glyph("arrow-right");
export const ArrowUp = glyph("arrow-up");
export const ArrowUpRight = glyph("arrow-up-right");
export const AtSign = glyph("at-sign");
export const AudioLines = glyph("audio-lines");
export const Bell = glyph("bell");
export const BellRing = glyph("bell-ring");
export const Blocks = glyph("blocks");
export const BookOpen = glyph("book-open");
export const Bot = glyph("bot");
export const Boxes = glyph("boxes");
export const CalendarClock = glyph("calendar-clock");
export const Check = glyph("check");
export const CheckCircle2 = glyph("circle-check");
export const ChevronDown = glyph("chevron-down");
export const ChevronRight = glyph("chevron-right");
export const ChevronUp = glyph("chevron-up");
export const ChevronsDownUp = glyph("chevrons-down-up");
export const ChevronsUpDown = glyph("chevrons-up-down");
export const Circle = glyph("circle");
export const CircleAlert = glyph("circle-alert");
export const CircleCheck = glyph("circle-check");
export const CirclePause = glyph("circle-pause");
export const ClipboardList = glyph("clipboard-list");
export const Clock = glyph("clock");
export const Clock3 = glyph("clock");
export const Code2 = glyph("code");
export const Copy = glyph("copy");
export const CornerDownLeft = glyph("corner-down-left");
export const Cpu = glyph("cpu");
export const Download = glyph("download");
export const FileCheck2 = glyph("file-check");
export const FileDiff = glyph("file-diff");
export const FileText = glyph("file-text");
export const Filter = glyph("list-filter");
export const Folder = glyph("folder");
export const FolderActive = glyph("folder-active");
export const FolderEmpty = glyph("folder-empty");
export const FolderMove = glyph("folder-move");
export const FolderOpen = glyph("folder-open");
export const FolderPlus = glyph("folder-plus");
export const FolderSearch = glyph("folder-search");
export const Gauge = glyph("gauge");
export const Globe = glyph("globe");
export const HardDrive = glyph("hard-drive");
export const History = glyph("history");
export const Inbox = glyph("inbox");
export const KeyRound = glyph("key-round");
export const Laptop = glyph("laptop");
export const LayerStack = glyph("layers");
export const Layers3 = glyph("layers");
export const LayoutDashboard = glyph("layout-dashboard");
export const Link2 = glyph("link");
export const ListChecks = glyph("list-checks");
export const ListOrdered = glyph("list-ordered");
export const LoaderCircle = glyph("loader-circle");
export const LockKeyhole = glyph("lock-keyhole");
export const Maximize2 = glyph("maximize");
export const MessageCircleQuestion = glyph("message-circle-question");
export const MessageSquare = glyph("message-square");
export const MessagesSquare = glyph("messages-square");
export const Mic = glyph("mic");
export const Minimize2 = glyph("minimize");
export const Minus = glyph("minus");
export const Moon = glyph("moon");
export const MoreHorizontal = glyph("ellipsis");
export const MousePointer2 = glyph("mouse-pointer");
export const Network = glyph("network");
export const Orbit = glyph("orbit");
export const PanelLeft = glyph("panel-left");
export const PanelLeftClose = glyph("panel-left-close");
export const PanelLeftOpen = glyph("panel-left-open");
export const Paperclip = glyph("paperclip");
export const Pause = glyph("pause");
export const PauseCircle = glyph("circle-pause");
export const Pencil = glyph("pencil");
export const Pin = glyph("pin");
export const Play = glyph("play");
export const Plug = glyph("plug");
export const PlugZap = glyph("plug-zap");
export const Plus = glyph("plus");
export const Radio = glyph("radio");
export const RadioTower = glyph("radio-tower");
export const RefreshCw = glyph("refresh-cw");
export const ReturnTrash = glyph("trash-back");
export const RotateCcw = glyph("rotate-ccw");
export const Save = glyph("save");
export const Search = glyph("search");
export const Send = glyph("send");
export const Settings = glyph("settings");
export const Settings2 = glyph("settings-2");
export const Shapes = glyph("shapes");
export const ShieldAlert = glyph("shield-alert");
export const ShieldCheck = glyph("shield-check");
export const Sliders = glyph("sliders-horizontal");
export const Sparkles = glyph("sparkles");
export const Square = glyph("square");
export const SquarePen = glyph("square-pen");
export const Stamp = glyph("stamp");
export const Star = glyph("star");
export const StarFilled = glyph("star-filled");
export const StepForward = glyph("step-forward");
export const Stethoscope = glyph("stethoscope");
export const Sun = glyph("sun");
export const Terminal = glyph("terminal");
export const Trash2 = glyph("trash");
export const TriangleAlert = glyph("triangle-alert");
export const Users = glyph("users");
export const Waypoints = glyph("waypoints");
export const Wrench = glyph("wrench");
export const X = glyph("x");
export const Zap = glyph("zap");
