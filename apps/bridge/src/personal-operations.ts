import { invocationInput } from "./group-invocation.js";
import type { PersonalOperationStatus } from "@codebridge/core";
import { enforceOutputGate, resolveSecretRef } from "@codebridge/core";
import { CapabilityRuntime, CliCapabilityAdapter, HttpCapabilityAdapter, type PolicyEngine } from "@codebridge/policy";
import type { CatalogItem } from "./catalog.js";
import { casePreview } from "./owner-plan.js";
import { hash, unsafe, type Source } from "./personal-sources.js";

export type Intent = {pin:string; targetRef:string; expectedCount:number};
export type ActionRequest = {
  action:CatalogItem; read:CatalogItem; source:Source; actor:string; owner:string; app:string;
  input:Record<string,unknown>; environment:string; intent:Intent; policy:PolicyEngine;
};
export type PersonalPlan = Intent & {
  name:string; environment:string; state:PersonalOperationStatus; expires:number; settings:string;
  context:string; key:string; requestId:string; freeze:string; previewHash:string;
  receipt?:string; approvedAt?:number; cardMessage?:string;
};

// A group or private operation must have its own reviewed owner-only contract.
// The model sees only the read capability, never this package or its credential.
export function eligibleOperation(item:CatalogItem) {
  const m=item.manifest;
  return m.adapter.kind!=="mcp" && !m.caseScope && m.sideEffects && m.risk==="production_write" && m.requirePrivatePreview &&
    m.defaultConfirmation==="owner" && m.allowedConfirmations.length===1 &&
    m.supportedPhases.length===3 && !m.supportedPhases.includes("inspect");
}
export function compatibleOperation(read:CatalogItem,action:CatalogItem) {
  const a=action.tool.endpoint,r=read.tool.endpoint;
  if(read.manifest.visibility!==action.manifest.visibility || !eligibleOperation(action))return false;
  if("command" in a)return true;
  // Never forward the inspection credential to a different service.
  return "url" in r && a.url===r.url && a.authSecretRef!==r.authSecretRef;
}

function reject():never{throw Error("无法核实操作内容或授权。");}

export async function operationCall(req:ActionRequest,phase:"preview"|"execute"|"verify",plan?:PersonalPlan) {
  const {action,source,actor,owner,app,input,environment,policy,intent}=req;
  const {manifest:m,tool}=action, endpoint=tool.endpoint;
  if(source.target.kind!=="im" || !compatibleOperation(req.read,action) ||
      phase!=="preview" && (!plan?.approvedAt || !plan.cardMessage || intent.pin!==plan.pin ||
        (phase==="execute"?plan.state!=="executing":!["unknown","verify_pending"].includes(plan.state))))reject();
  const decision=policy.evaluate(m.id,{phase,catalog:true,environment,confirmation:"owner",approvalGranted:phase==="execute"});
  if(!decision.allowed||decision.requiresApproval||decision.capability.risk!=="production_write"||
      decision.capability.source?.revision!==tool.revision ||
      decision.capability.source.ref!==("command" in endpoint?endpoint.command:endpoint.url))reject();
  const requestId=hash(["personal-action",app,owner,source.id,source.version,intent.pin,environment,input]);
  if(plan && (plan.requestId!==requestId || plan.environment!==environment ||
      plan.expectedCount!==intent.expectedCount||plan.targetRef!==intent.targetRef))reject();
  const envelope={protocolVersion:"1.0",platform:"feishu",appId:app,actorId:actor,requesterId:source.author,
    chatId:source.target.chat,topicId:source.target.thread||source.target.message,sourceMessageId:source.target.message,
    environment,capabilityId:m.id,revision:tool.revision,phase,requestId,targetRef:intent.targetRef,expectedCount:intent.expectedCount,
    ...(phase==="preview"?{}:{confirmedBy:owner,idempotencyKey:plan!.key,freezeHash:plan!.freeze,receiptId:plan!.receipt})};
  const adapter=()=>{
    if("command" in endpoint)return new CliCapabilityAdapter(m.id,{command:endpoint.command,groupSha256:endpoint.sha256,timeoutMs:endpoint.timeoutMs});
    const r=req.read.tool.endpoint;
    if(!("url" in r))reject();
    const read=resolveSecretRef(r.authSecretRef);
    let secret=read;
    if(phase==="execute") {
      secret=resolveSecretRef(endpoint.authSecretRef);
      if(!secret || secret===read)reject();
    }
    if(!read)reject();
    return new HttpCapabilityAdapter(m.id,{groupProtocol:true,url:endpoint.url,timeoutMs:endpoint.timeoutMs,
      headers:{authorization:"Bearer "+secret}});
  };
  const runtime=new CapabilityRuntime([adapter()]);
  const {output}=await runtime.execute(m.id,{input:invocationInput(action,envelope,input),context:{environment}});
  const res=output as Record<string,unknown>;
  if(!res || res.requestId!==requestId || res.phase!==phase ||
     (phase!=="preview" && res.idempotencyKey!==plan!.key)) reject();
  if(phase==="execute" && res.ok===false&&res.status==="failed"&&res.committed===false)return {kind:"failed" as const};
  const gate=enforceOutputGate(m,res.publicSummary);
  if(res.ok!==true||gate.blocked||unsafe(gate.publicSummary))reject();
  if(phase==="preview") {
    if(res.status==="no_op")return {kind:"no_op" as const};
    const preview=casePreview(res,environment,m.displayName,input);
    if(!preview || unsafe(preview.text)||preview.expectedCount!==intent.expectedCount||preview.targetRef!==intent.targetRef||
       preview.freezeHash.length>256)reject();
    // The target must be a stable business operation ID, not a message or request ID.
    const key=hash(["personal-action",app,owner,environment,m.id,preview.targetRef]);
    const previewHash=hash([preview.text,preview.freezeHash,requestId,res.checks,gate.publicSummary]);
    if(plan && (plan.key!==key || previewHash!==plan.previewHash || plan.freeze!==preview.freezeHash))reject();
    return {kind:"preview" as const,key,requestId,previewHash,freeze:preview.freezeHash,preview:preview.text,
      name:m.displayName,environment,ttl:Math.min(preview.expiresInSec,m.proposalTtlSec,300)};
  }
  if(typeof res.receiptId!=="string"||!res.receiptId.trim()||res.receiptId.length>256||
      res.affectedCount!==intent.expectedCount || res.targetRef!==intent.targetRef)reject();
  if(phase==="execute")return {kind:"receipt" as const,receipt:res.receiptId};
  if(res.verified!==true || plan?.receipt && res.receiptId!==plan.receipt)reject();
  return {kind:"verified" as const,receipt:res.receiptId,summary:gate.publicSummary,
    complete:res.businessComplete===true};
}
