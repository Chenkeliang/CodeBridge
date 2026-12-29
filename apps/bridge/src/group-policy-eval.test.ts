import { afterEach, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CapabilityPackageSchema, defaultConfig } from "@codebridge/core";
import { computePackageDigest, privateDatabase } from "./catalog.js";
import { agentProfiles, planAgent } from "./group-agent.js";
import { GroupDirectory, grantEntry, type GroupGrantRecord, type ReadLease } from "./group-grants.js";
import {
  readDurationMs, canEnableWrite, checkReviewConflict, proposalScopeHash, resolveMemberPolicy,
  type ReviewKey, type ReviewRecord,
} from "./group-policy-eval.js";

const app = "cli_fixture", chat = "oc_fixture", owner = "ou_owner";
const a = "ou_first", b = "ou_second", c = "ou_third", id = "example.sync";
const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "group-policy-eval-")));
  const dir = new GroupDirectory(root, app);
  cleanup.push(() => { dir.close(); fs.rmSync(root, { recursive: true, force: true }); });
  function publish(name: string, write: boolean) {
    const folder = path.join(root, name);
    fs.mkdirSync(folder, { mode: 0o700 });
    const manifest = {
      id: name, displayName: name, version: "v1", visibility: "group", summary: "演练操作",
      risk: write ? "production_write" : "read_only", sideEffects: write,
      supportedPhases: write ? ["inspect", "preview", "execute", "verify"] : ["inspect"],
      defaultConfirmation: write ? "requester" : "none",
      allowedConfirmations: write ? ["requester", "owner"] : ["none"],
      ...(write ? { processingRequest: { expectedCount: 1, start: "message", requesterDelivery: "group" } } : {}),
      inputSchema: { type: "object", additionalProperties: false },
      adapter: { kind: "http", url: "https://example.invalid/operation", authSecretRef: "env:CODEBRIDGE_GROUP_DEMO" },
      outputGate: { maxPublicSummaryChars: 200 },
    };
    fs.writeFileSync(path.join(folder, "capability.yaml"), JSON.stringify(manifest), { mode: 0o600 });
    fs.writeFileSync(path.join(folder, "SKILL.md"), "只在测试数据上核查。", { mode: 0o600 });
    dir.catalog.publish(folder, computePackageDigest(folder).digest);
    return dir.catalog.get(name)!;
  }
  const item = publish(id, true), lookup = publish("example.lookup", false);
  const catalog = new Map([[id, item], [lookup.manifest.id, lookup]]);
  const read = grantEntry(item, true), write = grantEntry(item), ask = grantEntry(item, false, undefined, "owner");
  const g = dir.blank(chat);
  const now = Date.now();
  const lease: ReadLease = {
    capabilityId: id, approvedVersion: item.manifest.version, approvedDigest: item.digest,
    approvedEpoch: item.epoch, grantedBy: owner, grantedAt: now, expiresAt: now + 36_000_000,
  };
  const get = (record: GroupGrantRecord, user: string, clock = now) =>
    resolveMemberPolicy(record, catalog, user, clock, { ownerId: owner }).get(id)!;
  return { root, dir, g, catalog, item, lookup, read, write, ask, now, lease, get };
}

it("one reviewed tool routes its public summary to the group and its private preview to the owner", () => {
  const { g, item, write, ask, get, catalog } = fixture();
  const m = item.manifest;
  expect(m).not.toHaveProperty("requestAccess");
  expect(m.processingRequest?.requesterDelivery).toBe("group");
  g.writeEnabled = true;
  g.defaultCapabilities = [write];
  g.userAllows[b] = [ask];
  const requester = get(g, a), reviewer = get(g, b);
  expect(requester.item).toBe(reviewer.item);
  expect(requester.write).toBe("ask_requester_group");
  expect(reviewer.write).toBe("ask_owner_dm");
  expect(CapabilityPackageSchema.safeParse({ ...m, requirePrivatePreview: true }).success).toBe(false);
  expect(CapabilityPackageSchema.safeParse({ ...m, allowedConfirmations: ["owner"], defaultConfirmation: "owner" }).success).toBe(false);
  expect(CapabilityPackageSchema.safeParse({ ...m, processingRequest: { expectedCount: 1, requesterDelivery: "group" } }).success).toBe(false);
  const legacy = CapabilityPackageSchema.parse({ ...m, requirePrivatePreview: true, processingRequest: { expectedCount: 1 } });
  expect(legacy.processingRequest).toEqual({ expectedCount: 1 });
  catalog.set(id, { ...item, manifest: legacy });
  expect(get(g, a).write).toBe("ask_requester_dm");
  g.userAllows[a] = [{ ...write, approvedEpoch: 0 }];
  expect(get(g, a).write).toBe("deny");
  g.defaultCapabilities = [grantEntry(item, true)];
  expect(get(g, a)).toMatchObject({ read: "allow", readSource: "default", write: "deny" });
});

it("only explicit pinned read requests are visible, with opt-in for restricted assistants", () => {
  const { g, catalog, item, lookup, get, read, write, now } = fixture();
  catalog.set(id, { ...item, manifest: { ...item.manifest, requestAccess: true } });
  g.userAllows[a] = [write];
  expect(get(g, b).read).toBe("deny");
  g.requestableReads = [read, grantEntry(lookup)];
  delete g.userAllows[a];
  expect(get(g, b)).toMatchObject({ read: "ask_owner", write: "deny" });
  expect(resolveMemberPolicy(g, catalog, b, now).get(lookup.manifest.id)?.read).toBe("ask_owner");
  expect(get(g, owner).read).toBe("deny");
  expect(resolveMemberPolicy(g, catalog, b, now, {temporaryAgent:true}).get(id)?.read).toBe("deny");
  g.defaultCapabilities = [write];
  g.agents = { [b]: { name: "示例助手" } };
  expect(get(g, b).read).toBe("deny");
  g.agents[b]!.allowRequestableReads = true;
  expect(get(g, b).read).toBe("ask_owner");
  g.requestableReads = [{ ...read, approvedDigest: "stale" }];
  expect(get(g, b).read).toBe("deny");
  g.requestableReads = [read];
  g.userAllows[b] = [{ ...read, approvedEpoch: read.approvedEpoch - 1 }];
  expect(get(g, b).read).toBe("deny");
  delete g.userAllows[b];
  g.userDenies[b] = [id];
  expect(get(g, b)).toMatchObject({read:"deny",write:"deny"});
  g.userDenies[a] = ["*"];
  expect(get(g, a)).toMatchObject({read:"deny",write:"deny"});
});

it("lets a read-only group enable owner review without exposing that write path to a lease", () => {
  const { dir, g, catalog, item, read, ask, write, get, lease } = fixture();
  g.userAllows[a] = [read];
  g.readLeases = { [b]: [lease] };
  catalog.set(id, { ...item, manifest: { ...item.manifest, requestAccess: true } });
  expect(canEnableWrite(g, catalog)).toBe(false);
  g.ownerWriteRequests = [ask];
  expect(canEnableWrite(g, catalog)).toBe(true);
  expect(dir.canEnableWrite(g)).toBe(true);
  expect(get(g, a).write).toBe("deny");
  g.writeEnabled = true;
  expect(get(g, a)).toMatchObject({readSource:"member",write:"ask_owner_dm",writeBinding:ask,isOwnerException:true});
  expect(get(g, b)).toMatchObject({read:"allow",readSource:"lease",write:"deny"});
  expect(get(g, b, lease.expiresAt).read).toBe("deny");
  g.ownerWriteRequests = [{ ...ask, approvedEpoch: ask.approvedEpoch + 1 }];
  expect(canEnableWrite(g, catalog)).toBe(false);
  expect(get(g, a).write).toBe("deny");
  g.defaultCapabilities = [write];
  expect(get(g, a).write).toBe("deny");
  expect(get(g, c).write).toBe("ask_requester_group");
  g.userDenies[b] = [id];
  expect(get(g, b).read).toBe("deny");
  g.environment = "other";
  expect(canEnableWrite(g,catalog)).toBe(false);
});

it("isolates lease events, stale management drafts and other members from in-flight proposal hashes", () => {
  const { dir, g, catalog, write, read, ask, lease, now } = fixture();
  g.writeEnabled = true;
  g.userAllows[a] = [write];
  g.userAllows[c] = [ask];
  g.requestableReads = [read];
  const initial = dir.grants.save(g, owner);
  const hashes = (row: GroupGrantRecord, clock = now, currentOwner = owner) =>
    [a,c,"ou_guest"].map(actor => proposalScopeHash(row,catalog,{
      kind:actor === "ou_guest" ? "access" : "operation", actor, capabilityId:id, now:clock, ownerId:currentOwner,
    }));
  const original = hashes(initial);
  const previous = { ...lease, grantedAt: now - 1000, grantedBy: "ou_prior", expiresAt: now - 1000 + 604_800_000 };
  dir.grants.grantReadLease(chat, b, previous, initial.grantVersion);
  const leaseOnly = dir.grants.grantReadLease(chat, b, lease, initial.grantVersion);
  expect(leaseOnly.readLeases?.[b]).toEqual([lease]);
  expect(() => dir.grants.grantReadLease(chat,b,previous,initial.grantVersion)).toThrow();
  expect(() => dir.grants.revokeReadLease(chat,b,id,owner,previous.grantedAt)).toThrow();
  expect(leaseOnly.grantVersion).toBe(initial.grantVersion);
  expect(dir.version(leaseOnly)).toBe(dir.version(initial));
  expect(hashes(leaseOnly)).toEqual(original);
  expect(hashes(leaseOnly,lease.expiresAt)).toEqual(original);
  const management = dir.grants.save({ ...initial, userDenies: { ou_other: ["*"] } }, owner);
  expect(management.readLeases?.[b]).toEqual([lease]);
  const after = dir.grants.revokeReadLease(chat,b,id,owner,lease.grantedAt);
  expect(after.grantVersion).toBe(management.grantVersion);
  expect(after.userDenies[b]).toBeUndefined();
  const stale = dir.grants.save(management,owner);
  expect(stale.readLeases?.[b]).toBeUndefined();
  expect(hashes(stale)).toEqual(original);
  const renewed = dir.grants.save({ ...stale, userAllows: {...stale.userAllows, [b]:[read]} },owner);
  expect(hashes(renewed)).toEqual(original);
  const denied = hashes({...renewed,userDenies:{[owner]:[id]}});
  expect(denied[0]).toBe(original[0]);
  expect(denied[1]).not.toBe(original[1]);
  const paused = hashes({...renewed,writeEnabled:false});
  expect(paused[0]).not.toBe(original[0]);
  expect(paused[2]).toBe(original[2]);
  expect(hashes(renewed,now,"ou_replacement")[2]).not.toBe(original[2]);
  expect(hashes({...renewed,userDenies:{[a]:["*"]}})[0]).not.toBe(original[0]);
  catalog.set(id,{...catalog.get(id)!,epoch:2});
  expect(hashes(renewed)[0]).not.toBe(original[0]);
});

it("defaults delivery to auto, persists dm and rejects invalid delivery and duration values", () => {
  const { dir, g, root, item } = fixture();
  const { grants } = dir;
  expect(CapabilityPackageSchema.safeParse({...item.manifest,requestAccess:false}).success).toBe(false);
  delete g.accessRequestDelivery;
  const saved = grants.save(g,owner);
  expect(grants.read(chat)?.accessRequestDelivery).toBe("auto");
  const dm = grants.save({...saved,accessRequestDelivery:"dm"},owner);
  expect(grants.list()[0]?.accessRequestDelivery).toBe("dm");
  for (const value of [null,"","group","DM",false,1]) {
    expect(() => grants.save({...dm,accessRequestDelivery:value as "dm"},owner)).toThrow(/delivery/);
  }
  const db = privateDatabase(root,"group-grants.sqlite");
  try {
    const update = db.prepare("UPDATE grants SET body=? WHERE chat=?");
    update.run(JSON.stringify({...dm,accessRequestDelivery:null}),chat);
    expect(() => grants.read(chat)).toThrow(/delivery/);
    update.run(JSON.stringify({...dm,accessRequestDelivery:undefined}),chat);
    expect(grants.read(chat)?.accessRequestDelivery).toBe("auto");
  } finally { db.close(); }
  expect(["once","1h","10h","7d","permanent"].map(readDurationMs))
    .toEqual(["once",3_600_000,36_000_000,604_800_000,"permanent"]);
  for (const value of [undefined,null,"","10H",10,["1h"],"temporary"]) {
    expect(() => readDurationMs(value)).toThrow(/duration/);
  }
});

it("revokes without a deny, promotes a lease during an explicit profile edit and clears member state atomically", () => {
  const { dir, root, g, lookup, read, lease, get, now } = fixture();
  g.agents = { [a]: {name:"演练",allowRequestableReads:true} };
  g.userAllows[a] = [grantEntry(lookup)];
  g.requestableReads = [read];
  const first = dir.grants.save(g,owner);
  const {grants} = dir;
  for (const patch of [{expiresAt:now}, {grantedAt:now+60000}, {grantedBy:a}, {approvedDigest:"old"}]) {
    expect(() => grants.grantReadLease(chat,a,{...lease,...patch},first.grantVersion)).toThrow();
  }
  grants.activateTemporary(chat, b, { appId:app, grantId:"temporary", grantedBy:owner,
    expiresAt:lease.expiresAt, senderName:"示例" });
  expect(() => grants.grantReadLease(chat,b,lease,first.grantVersion)).toThrow();
  grants.revokeTemporary(chat,b);
  const active = grants.grantReadLease(chat,a,lease,first.grantVersion);
  const closed = structuredClone(active);
  planAgent(dir,closed,[a],{name:"封闭助手",tools:[{id:lookup.manifest.id,mode:"read"}]},false);
  expect.soft(get({...active, agents:closed.agents},a).read).toBe("deny");
  const restricted = grants.save(closed,owner);
  expect.soft(restricted.readLeases?.[a]).toBeUndefined();
  expect(() => grants.grantReadLease(chat,a,lease,restricted.grantVersion)).toThrow();
  const enabled = grants.save({...restricted,agents:g.agents},owner);
  grants.grantReadLease(chat,a,lease,enabled.grantVersion);
  expect(agentProfiles(active)?.[a]?.tools.map(t=>t.id)).toEqual([lookup.manifest.id]);
  const revoked = grants.revokeReadLease(chat,a,id,owner);
  expect(revoked.userDenies[a]).toBeUndefined();
  const draft = grants.grantReadLease(chat,a,lease,enabled.grantVersion);
  planAgent(dir,draft,[a],{name:"演练",tools:[{id,mode:"read"}],allowRequestableReads:true},false);
  const saved = grants.save(draft,owner);
  expect(saved.readLeases?.[a]).toBeUndefined();
  expect(saved.userAllows[a]?.[0]).toEqual(read);
  expect(saved.userAllows[a]?.[0]).not.toHaveProperty("expiresAt");
  const journal = grants.proposals<{actor:string;chat:string;state:string}>(()=>({}));
  journal.write({one:{chat,actor:b,state:"pending"},two:{chat,actor:c,state:"pending"}});
  grants.grantReadLease(chat,b,lease,saved.grantVersion);
  grants.grantReadLease(chat,c,lease,saved.grantVersion);
  grants.depart(chat,[b]);
  expect(grants.read(chat)?.readLeases?.[b]).toBeUndefined();
  expect(journal.read().one?.state).toBe("failed");
  expect(journal.read().two?.state).toBe("pending");
  grants.revoke(chat,c);
  expect(grants.read(chat)?.readLeases?.[c]).toBeUndefined();
  expect(journal.read().two?.state).toBe("failed");
  const current = grants.read(chat)!;
  grants.grantReadLease(chat,b,lease,current.grantVersion);
  const denied = grants.save({...current,userDenies:{[b]:[id]}},owner);
  expect(denied.readLeases?.[b]).toBeUndefined();
  expect(() => grants.grantReadLease(chat,b,lease,denied.grantVersion)).toThrow();
  const config = defaultConfig();
  config.feishu.appId = app;
  grants.grantReadLease(chat,"ou_other",lease,denied.grantVersion);
  const cleared = grants.save(dir.plan(chat,"撤销全群权限",[],config),owner);
  expect.soft(cleared.readLeases).toBeUndefined();
  expect.soft(get(cleared,"ou_other").read).toBe("deny");
  const db=privateDatabase(root,"group-grants.sqlite");
  try {
    const old=JSON.parse(JSON.stringify(grants.read(chat)));
    const legacy = "ou_legacy";
    old.userAllows[b]=[{...read,expiresAt:lease.expiresAt}];
    old.userAllows[legacy]=[{...read,expiresAt:lease.expiresAt}];
    old.userAllows[a]=[{...read,expiresAt:now}];
    old.userAllows[c]=[{...grantEntry(dir.catalog.get(id)!),expiresAt:lease.expiresAt}];
    db.prepare("UPDATE grants SET body=? WHERE chat=?").run(JSON.stringify(old),chat);
    const reopened=grants.read(chat)!;
    expect(reopened.userAllows[b]).toEqual([]);
    expect(get(reopened,b).read).toBe("deny");
    expect(get(reopened,legacy)).toMatchObject({read:"allow",readSource:"lease",write:"deny"});
    expect(get(reopened,legacy,lease.expiresAt).read).toBe("deny");
    expect(reopened.readLeases?.[a]).toBeUndefined();
    expect(reopened.readLeases?.[c]).toBeUndefined();
    grants.save(reopened,owner);
    const stored = JSON.parse(String(db.prepare("SELECT body FROM grants WHERE chat=?").get(chat)?.body));
    expect(JSON.stringify(stored.userAllows)).not.toContain("expiresAt");
    expect(stored.readLeases[legacy]).toEqual([{...lease,grantedBy:"legacy",grantedAt:0}]);
    expect(grants.save(dir.plan(chat,"撤销全群权限",[],config),owner).readLeases).toBeUndefined();
  } finally { db.close(); }
});

it("deduplicates messages, scopes read cooldown to the tool and write cooldown to the exact object", () => {
  const now=1_800_000_000_000;
  const key: ReviewKey={chat,actor:a,source:"new",capabilityId:id,kind:"operation",objectHash:"A"};
  const refusal: ReviewRecord={...key,source:"prior",state:"failed",expires:now-1,declinedAt:now-1};
  const access: ReviewKey={chat,actor:a,source:"new",capabilityId:id,kind:"access"};
  const rejected: ReviewRecord={...access,source:"prior",state:"failed",expires:now-1,declinedAt:now-1};
  expect(checkReviewConflict([refusal], key, now)).toBe("cooldown");
  expect(checkReviewConflict([refusal], {...key,objectHash:"B"}, now)).toBeUndefined();
  expect(checkReviewConflict([rejected], access, now)).toBe("cooldown");
  expect(checkReviewConflict([rejected], {...access,capabilityId:"other"}, now)).toBeUndefined();
  expect(checkReviewConflict([rejected], key, now)).toBeUndefined();
  expect(checkReviewConflict([refusal], key, now+600_000)).toBeUndefined();
  expect(checkReviewConflict([refusal], {...key,source:"prior"}, now)).toBe("replay");
  const open={...refusal,state:"pending",declinedAt:undefined,expires:now+1};
  expect(checkReviewConflict([open], key, now)).toBe("pending");
  expect(checkReviewConflict([open], {...key,objectHash:"B"}, now)).toBeUndefined();
  expect(checkReviewConflict([{...rejected,state:"pending",expires:now+1}],access,now)).toBe("pending");
  expect(checkReviewConflict([open],key,now+1)).toBeUndefined();
  expect(checkReviewConflict([open],{...key,chat:"oc_other"},now)).toBeUndefined();
  expect(checkReviewConflict([open],{...key,actor:b},now)).toBeUndefined();
  const queue=Array.from({length:5},(_,i)=>({...open,objectHash:String(i)}));
  expect(checkReviewConflict(queue,key,now)).toBe("limit");
});
