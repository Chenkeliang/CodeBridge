/** Channel transport values; alert policy and persistence live in the Bridge app. */
export interface FeishuAlertMessage {
  messageId: string;
  chatId: string;
  createdAt: number;
  senderId: string;
  senderType: string;
  content: string;
  rootId?: string;
}

export interface FeishuAlertPage {
  messages: FeishuAlertMessage[];
  hasMore: boolean;
  pageToken?: string;
}

export interface FeishuAlertReply {
  sourceRef?: string;
  permission?: {runId:string; requestId:string};
  allowed: boolean;
  handled?: boolean;
  topicId: string;
  instructions: string;
  /** Sent back into the thread when the message is refused, so nobody is ignored silently. */
  notice?: string;
}

// Only explicit acknowledgement shortcuts bypass the normal conversation.
export const isAlertDismissal = (text:string) =>
  /^(?:无需处理|不用处理|不需要处理|不用再处理|不用处理了|这条无需处理|这个无需处理|这条不用处理|这几条无需处理)[。！!]*$/u.test(text.trim());

export const FEISHU_ALERT_STATUSES = ["investigating", "waiting", "resolved", "no_action", "blocked", "dismissed"] as const;
export type FeishuAlertStatus = typeof FEISHU_ALERT_STATUSES[number];

export interface FeishuAlertReaction {
  messageId: string;
  operatorOpenId: string;
  /** Set when the source can tell humans from apps; anything but a user is ignored. */
  operatorType?: string;
  emojiType: string;
  action: "added" | "removed";
  actionTime?: number;
}
