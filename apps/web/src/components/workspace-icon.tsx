import type { PanelArea } from "./workbench-shared";

// A shared 24-unit grid. The offset face moves into alignment on activation.
const shapes: Record<PanelArea, [string, string]> = {
  overview: ["M3 4h7v9H3zM3 17h7v3H3zM14 4h7v3h-7z", "M14 11h7v9h-7z"],
  agents: [
    "M11 16H7l-4 4V6a2 2 0 0 1 2-2h11a2 2 0 0 1 2 2v2M7 9h4",
    "M13 11h7a1 1 0 0 1 1 1v9l-3-3h-5a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1Z",
  ],
  tasks: [
    "M10 20H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2M7 3v4m8-4v4M3 10h8",
    "M22 16.5a5.5 5.5 0 1 1-11 0 5.5 5.5 0 1 1 11 0Zm-5.5-3v3l2 1",
  ],
  inbox: ["M3 13h5l2 3h4l2-3h5v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1ZM3 13l3-8h2m8 0h2l3 8", "M12 3v8m-3-3 3 3 3-3"],
  settings: ["M3 10v6l5 3 5-3v-6L8 7Zm0 0 5 3 5-3M8 13v6m6 0 2 1 5-3v-5l-2-1", "M16 3v6m-3-3h6m-5-2 4 4m-4 0 4-4"],
  collaboration: ["M3 12h6m6 0h6M12 6v4m0 4v4M6 6l3 3m6 6 3 3", "M9 3h6v4H9zM3 10h5v4H3zm13 0h5v4h-5zM9 17h6v4H9z"],
  channels: [
    "M8 7h7a3 3 0 0 1 0 6H9a3 3 0 0 0 0 6h7M4 7a2 2 0 1 1 4 0 2 2 0 1 1-4 0Z",
    "M16 19a2 2 0 1 1 4 0 2 2 0 1 1-4 0ZM10 4h2",
  ],
  skills: ["M4 4h6v6H4zM4 14h6v6H4zM14 14h6v6h-6z", "m17 2 5 5-5 5-5-5z"],
  system: [
    "M3 7h9m5 0h4M3 17h4m5 0h9",
    "M12 7a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0ZM7 17a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0Z",
  ],
};
export function WorkspaceIcon({ area }: { area: PanelArea }) {
  return (
    <svg
      className="cb-glyph"
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.65"
      aria-hidden="true"
    >
      <path d={shapes[area][0]} />
      <path d={shapes[area][1]} />
    </svg>
  );
}
