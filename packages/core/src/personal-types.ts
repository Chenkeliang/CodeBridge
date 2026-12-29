import type { PersonalAssistantSettings } from "./config-schema.js";

/** Only local Workbench DTOs. Native recipients and CLI credentials stay in the Bridge. */
export type PersonalKind = "direct" | "mention" | "related" | "document" | "task";
export type PersonalStatus = "open" | "review" | "following" | "waiting" | "watching" | "handled" | "dismissed" | "sending" | "unknown" | "sent";
export interface PersonalOffer {
  pin:string;
  name:string;
  group:string;
  version:string;
  environment:string;
  summary:string;
  botEligible:boolean;
  privateChat?:boolean;
  operations?:Array<{pin:string;name:string;version:string;summary:string}>;
}
export type PersonalContact={pin:string;name:string;time:number};
export type PersonalOperationStatus="pending"|"executing"|"unknown"|"verify_pending"|"verified"|"failed"|"cancelled";
export interface PersonalFinding {
  name:string;
  text:string;
  at:number;
  verified:boolean;
}
export interface PersonalItem {
  id: string;
  revision: number;
  kind: PersonalKind;
  status: PersonalStatus;
  title: string;
  from: string;
  text: string;
  time: number;
  due?: number;
  link?: string;
  reason: string;
  remindAt?: number;
  canReply: boolean;
  possibleReply?: boolean;
  related?: number;
  relatedIds?: string[];
  nextCheck?: number;
  findings?: PersonalFinding[];
  deliveryAs?: "user" | "app";
  cardStatus?: "sent" | "pending" | "expired" | "uncertain";
  botCandidate?: boolean;
  draft?: string;
  evidence?: string[];
  receipt?: string;
  operation?:{name:string;environment:string;state:PersonalOperationStatus;expires:number;expectedCount:number};
  lastReply?:{text:string;at:number;as:"app"|"user"};
  delegated?:boolean;
  monitoring?:boolean;
}
export interface PersonalSnapshot {
  settings: PersonalAssistantSettings;
  revision: string;
  ownerConfigured: boolean;
  account?: string;
  items: PersonalItem[];
  lastSync?: { at: number; messages: number; documents: number; tasks: number; issues: string[]; since?:number; completeThrough?:number };
  digest?:string;
  approvedPins?:string[];
  contacts?:PersonalContact[];
  syncing: boolean;
  warning?: string;
}
export interface PersonalReview {
  item: PersonalItem;
  observation?: string;
  context: Array<{ from: string; text: string; time: number; mine: boolean }>;
  // Single-use approval appears only after both evidence and freshness checks pass.
  approval?: { canSend: boolean; token: string; expiresAt: number; account: string; model: string };
}
export interface PersonalLocalResult {
  title: string;
  time: number;
  excerpt: string;
}
