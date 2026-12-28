import { Globe, Boxes, MessageSquare, Zap, Radio, MessagesSquare } from "@/components/icons";

export function ChannelIcon({ channel: id, size = 20 }: { channel: "feishu" | "telegram" | "web" | "slack" | "bots" | "wecom" | "dingtalk" | "discord" | "weixin"; size?: number }) {
  if (id === "bots") return <Boxes size={size}/>;
  if (id === "weixin") return <MessagesSquare size={size}/>;
  if (id === "wecom") return <MessageSquare size={size}/>;
  if (id === "dingtalk") return <Zap size={size}/>;
  if (id === "discord") return <Radio size={size}/>;
  if (id === "web") return <Globe size={size} color="var(--agnet-muted)" />;
  if (id === "slack") return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width={size} height={size} fill="currentColor">
      {[0,90,180,270].map(angle => (
        <g key={angle} transform={`rotate(${angle} 12 12)`}>
          <rect x="1" y="6.5" width="10.5" height="5" rx="2.5" />
          <path d="M9 1a2.5 2.5 0 0 1 2.5 2.5V6H9a2.5 2.5 0 0 1 0-5Z" />
        </g>
      ))}
    </svg>
  );
  if (id === "feishu")
    return (
      <svg aria-hidden="true" viewBox="0 0 40 40" width={size} height={size}>
        <path fill="#21ccad" d="M3 9q5 0 8 3l10 8-5 10z" />
        <path fill="#47b9ff" d="M38 6L18 23l-5 7 14-2z" />
        <path fill="#3579fb" d="M4 33q8 0 15-9l6-7 13-2-8 12q-3 6-12 6z" />
      </svg>
    );
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width={size} height={size}>
      <circle cx="12" cy="12" r="12" fill="#2aaaf0" />
      <path
        d="M5 11.7L18.5 6.6q.9-.3.65.8L17 17.7q-.17.91-1.13.47l-4.42-3.27q-.64-.42-.04-.96l4.9-4.63q.47-.56-.27-.17l-6.73 4.22a2 2 0 0 1-1.54.15L5 12.6q-1-.33 0-.9"
        fill="white"
      />
    </svg>
  );
}
