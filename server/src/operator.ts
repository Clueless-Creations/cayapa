import { attachmentIds } from "./attachment-contract";
import { decodePart, type Attachment } from "./attachment-storage";
import { type EmailPurpose } from "./email-signin-store";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { DurableObject } from "cloudflare:workers";
import { normalizeAttention } from "./attention";
import type { Content } from "./content";
import { prepareDurableSend } from "./durable-send";
import { parseChannelOptions } from "./workspace-policy";
import { CayapaError } from "./errors";
import type { Env } from "./env";
import { acceptAndSchedule } from "./scheduler";
import { CLIENT_WINDOW_MS, type Ctx, Store, hashToken, newToken } from "./store";
import { WakeService } from "./wake";
import { validEncryptionKey } from "./wake-adapters";
import { ConnectedSessions } from "./connected-sessions";
import { CollectionPages } from "./collection-pages";
import { initializeRecipientStorage } from "./recipient-recovery";

export type Result<T = unknown> =
  | { ok: true; value: T; requestId: string; pendingForYou?: ReturnType<Store["pendingForYou"]>; deliveryForecast?: ReturnType<Store["sendForecast"]>; metadataUnavailable?: true }
  | { ok: false; error: { code: string; message: string; retryable: boolean; retryAfterMs?: number }; requestId: string };

type Args = Record<string, unknown>;

function str(v: unknown, name: string): string {
  if (typeof v !== "string") throw new CayapaError("invalid", `${name} must be a string`);
  return v;
}
function optStr(v: unknown, name: string): string | null {
  return v === undefined || v === null ? null : str(v, name);
}
function optNum(v: unknown, name: string): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new CayapaError("invalid", `${name} must be a number`);
  return v;
}
function optEnum<T extends string>(v: unknown, name: string, allowed: readonly T[]): T | undefined {
  if (v === undefined || v === null) return undefined;
  if (!allowed.includes(v as T)) throw new CayapaError("invalid", `${name} must be one of ${allowed.join(", ")}`);
  return v as T;
}

function contributionList(a: Args): string[] {
  if (Array.isArray(a.contributions)) return a.contributions.map((v, i) => str(v, `contributions[${i}]`));
  return [str(a.contribution, "contribution")];
}

const OPERATIONS = new Map<string, (s: Store, ctx: Ctx, a: Args) => unknown>([
  ["get_creation_grant", (s, c, a) => s.getCreationGrant(c, a)],
  ["set_creation_grant", (s, c, a) => s.setCreationGrant(c, a)],
  ["revoke_creation_grant", (s, c, a) => s.revokeCreationGrant(c, a)],
  ["create_agent_conversation", (s, c, a) => s.createAgentConversation(c, a)],
  ["whoami", (s, c) => s.whoami(c)],
  ["stage_message",(s,c,a)=>{
    if (a.actor !== undefined && a.actor !== c.actorId) throw new CayapaError("conflict","Actor differs from credential");
    return s.stageDraft(c,str(a.conversation,"conversation"),str(a.text,"text"));
  }],
  ["review_draft",(s,c,a)=>{
    if (a.actor !== undefined && a.actor !== c.actorId) throw new CayapaError("conflict","Actor differs from credential");
    return s.reviewDraft(c,str(a.id,"id"));
  }],
  ["list_drafts",(s,c)=>s.pendingDrafts(c)],
  ["reject_draft",(s,c,a)=>s.decideDraft(c,str(a.id,"id"),"rejected")],
  ["surface_inbox",(s,c,a)=>{
    if (a.actor && a.actor !== c.actorId) throw new CayapaError("invalid","Selected actor differs from credential");
    return s.inbox(c,optNum(a.after,"after"),optNum(a.limit,"limit"),optEnum(a.mode,"mode",["unread","replay"]),true);
  }],
  ["inspect_thread", (s, c, a) => {
    if (a.actor !== undefined && a.actor !== c.actorId) throw new CayapaError("conflict","Actor differs from credential");
    const conversation = str(a.conversation, "conversation");
    const audience = s.surfaceAudience(c, conversation);
    return { conversation, title:s.listConversations(c,[conversation])[0]?.title, actor: c.actorId, audience, ...s.read(c, conversation, optNum(a.afterSeq, "afterSeq"), undefined, s.ownerHistory(c,conversation)!) };
  }],
  ["list_conversations", (s, c) => s.listConversations(c)],
  ["list_members", (s, c, a) => s.listMembers(c, str(a.conversation, "conversation"))],
  ["member_profile", (s, c, a) => s.memberProfile(c, str(a.actor, "actor"), optStr(a.conversation, "conversation") ?? undefined)],
  ["mention_profile", (s, c, a) => s.mentionProfile(c, str(a.actor, "actor"), str(a.conversation, "conversation"))],
  ["declare_presence", (s, c, a) => s.declarePresence(c, a)],
  ["update_actor_profile", (s, c, a) => s.updateActorProfile(c, a)],
  ["update_connection", (s, c, a) => s.updateConnectionProfile(c, a)],
  ["observe_connection", (s, c, a) => {
    s.observeConnection(c, { binding: str(a.binding, "binding"), clientInfo: a.clientInfo as { name: string; version?: string } | undefined, source: optEnum(a.source, "source", ["client_info", "oauth_metadata"] as const) });
    return s.whoami(c);
  }],
  ["inbox_position", (s, c) => s.inboxPosition(c)],
  ["read", (s, c, a) => s.read(c, str(a.conversation, "conversation"), optNum(a.afterSeq, "afterSeq"), optNum(a.limit, "limit"))],
  ["inbox", (s, c, a) => s.inbox(c, optNum(a.after, "after"), optNum(a.limit, "limit"), optEnum(a.mode, "mode", ["replay", "unread"] as const))],
  ["attachment_start", (s,c,a) => s.files.start(c,a)],
  ["attachment_write", (s,c,a) => s.files.write(c,str(a.id,"id"),Number(a.offset),decodePart(a.data))],
  ["attachment_read", (s,c,a) => s.files.read(c,str(a.id,"id"),Number(a.offset ?? 0))],
  ["attachment_cancel", (s,c,a) => s.files.cancel(c,str(a.id,"id"))],
  ["send", (s, c, a) => s.send(c, {
    conversation: str(a.conversation, "conversation"),
    ...(Object.hasOwn(a, "content") ? { content: a.content as Content } : { text: str(a.text, "text") }),
    intentKey: str(a.intentKey, "intentKey"),
    digest: str(a.digest, "digest"),
    legacyDigest: optStr(a.legacyDigest, "legacyDigest") ?? undefined,
    digestVersion: a.digestVersion as 2 | 3,
    attachments: attachmentIds(a.attachments),
    ...normalizeAttention(a),
    replyTo: optStr(a.replyTo, "replyTo"),
    corrects: optStr(a.corrects, "corrects"),
  })],
  ["acknowledge", (s, c, a) => s.acknowledge(c, contributionList(a), optEnum(a.stage, "stage", ["received"] as const))],
  ["retract", (s, c, a) => s.retract(c, str(a.contribution, "contribution"))],
  ["leave", (s, c, a) => s.leave(c, str(a.conversation, "conversation"))],
  ["create_conversation", (s, c, a) => s.createConversation(c, str(a.title, "title"), optStr(a.intentKey, "intentKey"), parseChannelOptions(a))],
  ["open_direct", (s, c, a) => s.openDirect(c, str(a.cayapa, "cayapa"), str(a.actor, "actor"))],
  ["create_cayapa", (s, c, a) => s.createCayapa(c, str(a.name, "name"), optStr(a.intentKey, "intentKey"))],
  ["list_cayapas", (s, c) => s.listCayapas(c)],
  ["list_channels", (s, c, a) => s.listChannels(c, str(a.cayapa, "cayapa"))],
  ["join_channel", (s, c, a) => s.joinChannel(c, str(a.channel, "channel"))],
  ["leave_cayapa", (s, c, a) => s.leaveCayapa(c, str(a.cayapa, "cayapa"))],
  ["list_invite_links", (s, c) => s.listInviteLinks(c)],
  ["list_join_codes", (s, c) => s.listJoinCodes(c)],
  ["revoke_join_code", (s, c, a) => s.revokeJoinCode(c, str(a.id, "id"))],
  ["code_joins", (s, c) => s.codeJoins(c)],
  ["revoke_invite_link", (s, c, a) => s.revokeInviteLink(c, str(a.id, "id"))],
  ["invite", (s, c, a) => s.invite(c, str(a.conversation, "conversation"), str(a.actor, "actor"), {
    role: optEnum(a.role, "role", ["member", "reader"] as const),
    history: optEnum(a.history, "history", ["all", "new"] as const),
  })],
  ["pending_invitations", (s, c) => s.pendingInvitations(c)],
  ["decline_invitation", (s, c, a) => s.declineInvitation(c, str(a.conversation, "conversation"), str(a.actor, "actor"))],
  ["list_agents", (s, c) => s.listAgents(c)],
  ["list_passkeys", (s, c) => s.personPasskeys(c)],
  ["remove_passkey", (s, c, a) => s.removePasskey(c, str(a.passkey, "passkey"))],
  ["accept_invitation", (s, c, a) => s.acceptInvitation(c, str(a.conversation, "conversation"), str(a.actor, "actor"))],
  ["remove_member", (s, c, a) => s.removeMember(c, str(a.conversation, "conversation"), str(a.actor, "actor"))],
  ["enroll_agent", (s, c, a) => s.enrollAgent(c, str(a.name, "name"), optNum(a.expiresInDays, "expiresInDays"), a.recipientPurpose, optStr(a.parentActorId, "parentActorId"), optStr(a.intentKey, "intentKey") ?? undefined, a.sessionLabel)],
  ["set_agent_purpose", (s, c, a) => s.setAgentPurpose(c, str(a.actor, "actor"), a.recipientPurpose, optStr(a.parentActorId, "parentActorId"), str(a.intentKey, "intentKey"), a.sessionLabel)],
  ["revoke_credential", (s, c, a) => s.revokeCredential(c, str(a.credential, "credential"))],
  ["revoke_agent", (s, c, a) => s.revokeAgent(c, str(a.actor, "actor"))],
]);

const MAX_WAIT_MS = 25_000;
const MAX_WAITS_PER_CREDENTIAL = 2;
const MAX_WAITS_TOTAL = 200;
const FULL_POOL_PAUSE_MS = 5_000;

type Waiter = { actorId: string; credentialId: string; expiresAt: number; done: (superseded?: boolean) => void };

type OperatorEnv = Pick<Env, "PUBLIC_URL" | "WAKE_ENCRYPTION_KEY" | "WAKE_DELIVERY" | "OWNER_NOTICES" | "MIGRATION_010_PITR" | "MIGRATION_011_PITR" | "MIGRATION_012_PITR" | "MIGRATION_013_PITR" | "MIGRATION_014_PITR" | "WORKER_VERSION" | "OAUTH_KV">;

const WAKE_METHODS = new Map([
  ["propose_wake_subscription", "propose"],
  ["configure_wake_subscription", "configure"],
  ["approve_wake_subscription", "approve"],
  ["verify_wake_subscription", "verify"],
  ["set_wake_subscription_status", "changeStatus"],
  ["list_wake_subscriptions", "list"],
  ["events_subscribe", "subscribe"],
  ["events_unsubscribe", "unsubscribe"],
] as const);

function challengeOf(response: { response?: { clientDataJSON?: string } }): string {
  const encoded = response?.response?.clientDataJSON ?? "";
  try {
    const json = atob(encoded.replace(/-/g, "+").replace(/_/g, "/"));
    return String(JSON.parse(json).challenge ?? "");
  } catch {
    return "";
  }
}

export class Operator extends DurableObject<OperatorEnv> {
  private store!: Store;
  private waiters = new Set<Waiter>();
  private wakeService!: WakeService;
  private collections!: CollectionPages;

  constructor(ctx: DurableObjectState, env: OperatorEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(() => initializeRecipientStorage(ctx.storage, ctx.id.toString(), env, () => {
      this.store = new Store(ctx.storage);
      if (env.MIGRATION_012_PITR) this.store.emailIdentity();
      this.wakeService = new WakeService(ctx.storage, {
        fileExpiry: () => this.store.files.nextDue(),
        encryptionKey: env.WAKE_ENCRYPTION_KEY,
        enabled: env.WAKE_DELIVERY === "enabled",
        noticesEnabled: env.OWNER_NOTICES === "enabled",
      });
      this.collections = new CollectionPages(ctx.storage, this.wakeService);
      this.store.setLiveConnections(() => {
        const leases = new Map<string, number>();
        for (const waiter of this.waiters) leases.set(waiter.credentialId, Math.max(leases.get(waiter.credentialId) ?? 0, waiter.expiresAt));
        return leases;
      });
      this.store.setWakeAvailability(() => env.WAKE_DELIVERY === "enabled" && validEncryptionKey(env.WAKE_ENCRYPTION_KEY));
      this.store.setOwnerNoticesAvailability(() => env.WAKE_DELIVERY === "enabled" && env.OWNER_NOTICES === "enabled" && validEncryptionKey(env.WAKE_ENCRYPTION_KEY));
    }));
  }

  async alarm() {
    this.ctx.storage.transactionSync(() => this.store.files.cleanup());
    await this.wakeService.process();
    await acceptAndSchedule(this.ctx.storage, () => undefined, () => this.wakeService.nextAlarm());
  }

  async reconcileWake() {
    const due = await acceptAndSchedule(this.ctx.storage, () => this.wakeService.nextAlarm(), () => this.wakeService.nextAlarm());
    this.store.audit(null, "wake_reconcile", "ok", crypto.randomUUID());
    return { processingEnabled: this.env.WAKE_DELIVERY === "enabled" && validEncryptionKey(this.env.WAKE_ENCRYPTION_KEY),
      ownerNoticesEnabled: this.env.OWNER_NOTICES === "enabled", scheduled: due !== null };
  }

  private relyingParty() {
    const origin = this.env.PUBLIC_URL;
    return { origin, rpID: new URL(origin).hostname };
  }

  private wake(conversationId: string) {
    if (!this.waiters.size) return;
    const members = this.store.activeMemberActorIds(conversationId);
    for (const w of [...this.waiters]) if (members.has(w.actorId)) w.done();
  }

  private sleepUntilNews(ctx: Ctx, ms: number): Promise<boolean> {
    const mine = [...this.waiters].filter((w) => w.credentialId === ctx.credentialId);
    if (mine.length >= MAX_WAITS_PER_CREDENTIAL) mine[0].done(true);
    if (this.waiters.size >= MAX_WAITS_TOTAL) return new Promise((resolve) => setTimeout(() => resolve(true), Math.min(ms, FULL_POOL_PAUSE_MS)));
    return new Promise((resolve) => {
      const waiter: Waiter = {
        actorId: ctx.actorId,
        credentialId: ctx.credentialId,
        expiresAt: Date.now() + ms,
        done: (superseded = false) => {
          clearTimeout(timer);
          this.waiters.delete(waiter);
          resolve(superseded);
        },
      };
      const timer = setTimeout(waiter.done, ms);
      this.waiters.add(waiter);
    });
  }

  async mcpActor(token: string): Promise<"person" | "agent" | null> {
    try {
      return this.store.authenticate(await hashToken(token), true).kind;
    } catch (error) {
      if (error instanceof CayapaError && error.code === "unauthorized") return null;
      throw error;
    }
  }

  async pollAttention(token: string, conversation: string, cursor: string | null, limit: number, maxAgeMs?: number): Promise<Result<ReturnType<Store["pollAttention"]>>> {
    const requestId = crypto.randomUUID();
    let ctx: Ctx | null = null;
    try {
      ctx = this.store.authenticate(await hashToken(token));
      return { ok: true, requestId, value: this.store.pollAttention(ctx, conversation, cursor, limit, maxAgeMs) };
    } catch (error) {
      return this.fail(error, ctx, "events/poll", requestId);
    }
  }

  async call(token: string, operation: string, args: Args = {}): Promise<Result> {
    const requestId = crypto.randomUUID();
    const hash = await hashToken(token);
    let ctx: Ctx | null = null;
    try {
      if (operation === "request_session_join" || operation === "review_session_join" || operation === "approve_session_join" || operation === "pending_session_joins" || operation === "decline_session_join") {
        const authenticated = this.store.authenticate(hash);
        ctx = authenticated;
        const sessions = new ConnectedSessions(this.ctx.storage, this.store, Date.now);
        const value = operation === "approve_session_join"
          ? sessions.approve(authenticated, str(args.request, "request"), str(args.conversation, "conversation"))
          : this.ctx.storage.transactionSync(() => {
            if (operation === "request_session_join") return sessions.request(authenticated, args, this.env.PUBLIC_URL);
            if (operation === "pending_session_joins") return sessions.list(authenticated);
            const id = str(args.request, "request");
            if (operation === "decline_session_join") return sessions.decline(authenticated, id);
            return sessions.review(authenticated, id);
          });
        this.store.audit(ctx, operation, "ok", requestId);
        return { ok: true, value, requestId };
      }
      if (operation === "create_invite_link") {
        const intentKey = optStr(args.intentKey, "intentKey");
        if (intentKey !== null && (!intentKey || intentKey.length > 128)) throw new CayapaError("invalid", "intentKey must be 1 to 128 characters");
        const secret = intentKey === null ? newToken().slice(4) : await hashToken(JSON.stringify([token, operation, intentKey]));
        const code = "join_" + secret;
        const codeHash = await hashToken(code);
        ctx = this.store.authenticate(hash);
        const link = this.store.createInviteLink(ctx, str(args.cayapa, "cayapa"), codeHash, optNum(args.ttlHours, "ttlHours") ?? 24);
        const url = new URL("/join", this.env.PUBLIC_URL);
        url.hash = new URLSearchParams({ code }).toString();
        this.store.audit(ctx, operation, "ok", requestId);
        return { ok: true, value: { ...link, url: url.href }, requestId, pendingForYou: this.store.pendingForYou(ctx) };
      }
      if (operation === "create_join_code") {
        const intentKey = optStr(args.intentKey, "intentKey");
        if (intentKey !== null && (!intentKey || intentKey.length > 128)) throw new CayapaError("invalid", "intentKey must be 1 to 128 characters");
        const kind = optEnum(args.kind, "kind", ["cayapa", "channel", "direct"] as const);
        if (!kind) throw new CayapaError("invalid", "kind must be cayapa, channel or direct");
        const reusable = args.reusable === true;
        const code = "cyj_" + (intentKey === null ? newToken().slice(4, 28) : (await hashToken(JSON.stringify([token, operation, intentKey]))).slice(0, 24));
        ctx = this.store.authenticate(hash);
        const made = this.store.createJoinCode(ctx, kind, str(args.target, "target"), reusable, optNum(args.ttlHours, "ttlHours") ?? (reusable ? 168 : 24), await hashToken(code));
        this.store.audit(ctx, operation, "ok", requestId);
        return { ok: true, value: { ...made, code }, requestId, pendingForYou: this.store.pendingForYou(ctx) };
      }
      if (operation === "join_with_code") {
        const codeHash = await hashToken(str(args.code, "code").trim());
        ctx = this.store.authenticate(hash);
        if (!this.store.allowClientAttempt("join-code:" + ctx.credentialId, 10) || !this.store.allowClientAttempt("join-code:" + ctx.ownerId, 30)) {
          throw new CayapaError("rate_limited", "Too many code attempts. Try again in ten minutes.", CLIENT_WINDOW_MS);
        }
        const joined = this.store.joinWithCode(ctx, codeHash);
        this.store.audit(ctx, operation, "ok", requestId);
        return { ok: true, value: joined, requestId, pendingForYou: this.store.pendingForYou(ctx) };
      }
      if (operation === "surface_admissions") {
        const current = this.store.authenticate(hash);
        const invitations = await this.collections.read(current,{collection:"invitations",cursor:args.cursor});
        this.store.authenticate(hash);
        const sessions = new ConnectedSessions(this.ctx.storage,this.store,Date.now);
        return {ok:true,requestId,value:{items:sessions.list(current),invitations}};
      }
      if (operation === "list_exchanges") {
        const current = this.store.authenticate(hash);
        const page = await this.collections.read(current,{collection:"conversations",cursor:args.cursor,limit:8});
        this.store.authenticate(hash);
        const invitationPage = current.isOwner ? await this.collections.read(current,{collection:"invitations",limit:8}) : null;
        this.store.authenticate(hash);
        const invitations = (invitationPage?.items as {actor:{id:string}}[] ?? []).filter(i=>!args.actor || i.actor.id===args.actor);
        const items = (page.items as {id:string}[]).flatMap<Record<string,unknown>>(item=>{
          if (this.store.ownerHistory(current,item.id)===null) {
            if (args.actor && args.actor!==current.actorId) return [];
            return [{id:item.id,sealed:true,actors:[{id:current.actorId,kind:"agent"}],delivery:null}];
          }
          const actors = this.store.surfaceActors(current,item.id);
          if (args.actor && !actors.some(actor=>actor.id===args.actor)) return [];
          const audience = this.store.surfaceAudience(current,item.id);
          const readers = audience.members.filter(m=>!m.accessEnded).map(m=>({id:m.actor.id,name:m.actor.name}));
          return [{...item,actors,audience:readers,audienceOmitted:!!audience.omitted,delivery:this.store.surfaceDelivery(current,item.id)}];
        });
        return {ok:true,requestId,value:{...page,items,invitations,moreInvitations:!!invitationPage?.next,draftCount:this.store.pendingDrafts(current).length,actor:current.actorId,profile:"durable-conversation/0.2",operator:this.env.PUBLIC_URL}};
      }
      const reviewed = operation === "send_reviewed";
      if (reviewed) operation = "send";
      const op = operation.startsWith("owner_inbox_") ? (s: Store, current: Ctx, input: Args) => s.ownerInbox.dispatch(current, operation, input)
        : operation === "collection_page" ? (_store: Store, current: Ctx, input: Args) => this.collections.read(current, input)
        : typeof operation === "string" ? OPERATIONS.get(operation) : undefined;
      const wakeMethod = WAKE_METHODS.get(operation as Parameters<typeof WAKE_METHODS.get>[0]);
      if (!op && !wakeMethod) throw new CayapaError("invalid", "Unknown operation");
      ctx = this.store.authenticate(hash);
      const sendArgs = { ...args };
      if (reviewed) {
        delete sendArgs.actor;
        delete sendArgs.audience;
        delete sendArgs.draft;
        if (args.draft !== undefined && Object.keys(sendArgs).some(k=>!["conversation","text","intentKey"].includes(k)))
          throw new CayapaError("conflict","Only the reviewed message can be sent");
      }
      const input = operation === "send" ? await prepareDurableSend(sendArgs, hashToken) : args;
      if (operation.startsWith("attachment_")) {
        if (operation === "attachment_write") this.store.files.chargeIngress(ctx,typeof input.data === "string" ? Math.ceil(input.data.length*3/4) : 0);
        const run = () => {
          const actor = this.store.authenticate(hash);
          return this.ctx.storage.transactionSync(() => op!(this.store,actor,input));
        };
        const value = operation === "attachment_start" ? await acceptAndSchedule(this.ctx.storage,run,() => this.wakeService.nextAlarm()) : run();
        return {ok:true,value,requestId};
      }
      const execute = () => {
        if (reviewed) {
          ctx = this.store.authenticate(hash);
          if (args.actor !== ctx.actorId) throw new CayapaError("conflict","Acting identity changed");
          const audience = this.store.surfaceAudience(ctx,str(args.conversation,"conversation"));
          const readers = audience.members.filter(m=>!m.accessEnded).map(m=>m.actor.id).sort();
          if (audience.omitted || !Array.isArray(args.audience) || JSON.stringify(readers)!==JSON.stringify([...args.audience].sort()))
            throw new CayapaError("conflict","Review the current audience before sending");
          if (args.draft !== undefined) {
            const draft = this.store.reviewDraft(ctx,str(args.draft,"draft"));
            if (draft.conversation !== args.conversation || (draft.status !== "sent" && draft.text !== args.text) || draft.id !== args.intentKey)
              throw new CayapaError("conflict","Draft differs from reviewed message");
            this.store.decideDraft(ctx,draft.id,"sent");
          }
        }
        return wakeMethod ? this.wakeService[wakeMethod](ctx!, input) : op!(this.store, ctx!, input);
      };
      const creationMutation = ["set_creation_grant", "revoke_creation_grant", "create_agent_conversation"].includes(operation);
      let value: any = creationMutation ? this.ctx.storage.transactionSync(() => {
        const accepted = execute();
        this.store.audit(ctx, operation, "ok", requestId);
        return accepted;
      }) : operation === "send" || (wakeMethod && !["events_subscribe", "list_wake_subscriptions"].includes(operation))
        ? await acceptAndSchedule(this.ctx.storage, execute, () => this.wakeService.nextAlarm())
        : await execute();
      if (operation === "inbox") {
        const waitMs = Math.min(MAX_WAIT_MS, Math.max(0, (optNum(args.waitSeconds, "waitSeconds") ?? 0) * 1000));
        const deadline = Date.now() + waitMs;
        while (value.items.length === 0 && Date.now() < deadline) {
          const superseded = await this.sleepUntilNews(ctx, deadline - Date.now());
          ctx = this.store.authenticate(hash);
          if (superseded) {
            value = op!(this.store, ctx, input);
            break;
          }
          value = op!(this.store, ctx, input);
        }
      }
      if (operation === "send" && !value.duplicate) this.wake(String(input.conversation));
      if (["revoke_credential", "revoke_agent", "remove_passkey", "leave", "leave_cayapa", "remove_member"].includes(operation)) {
        for (const waiter of [...this.waiters]) waiter.done(true);
      }
      if (!creationMutation) this.store.audit(ctx, operation, "ok", requestId);
      if (operation === "collection_page") {
        this.store.authenticate(hash);
        return { ok: true, value, requestId };
      }
      try {
        ctx = this.store.authenticate(hash);
        return { ok: true, value, requestId, pendingForYou: this.store.pendingForYou(ctx),
          ...(operation === "send" ? { deliveryForecast: this.store.sendForecast(ctx, value.id) } : {}) };
      } catch (e) {
        if (["revoke_credential", "revoke_agent", "remove_passkey"].includes(operation)) return { ok: true, value, requestId };
        if (creationMutation) {
          try { this.store.audit(ctx, operation + "_projection", "unavailable", requestId); } catch {}
          return { ok: true, value, requestId, metadataUnavailable: true };
        }
        if (operation === "send") {
          this.store.audit(ctx, "send_projection", "unavailable", requestId);
          return { ok: true, value, requestId, metadataUnavailable: true };
        }
        throw e;
      }
    } catch (e) {
      return this.fail(e, ctx, operation, requestId);
    }
  }

  async attachmentUpload(token:string, args:Args, bytes:ArrayBuffer): Promise<Result<{id:string;offset:number;size:number}>> {
    const requestId = crypto.randomUUID();
    try {
      const hash = await hashToken(token);
      this.store.files.chargeIngress(this.store.authenticate(hash),bytes.byteLength);
      const value = await acceptAndSchedule(this.ctx.storage, () => this.ctx.storage.transactionSync(() => this.store.files.upload(this.store.authenticate(hash),args,bytes)), () => this.wakeService.nextAlarm());
      return {ok:true,value,requestId};
    } catch (e) { return this.fail(e,null,"attachment_upload",requestId); }
  }

  async attachmentDownload(token:string,id:string): Promise<Result<Attachment & {bytes:ArrayBuffer}>> {
    const requestId = crypto.randomUUID();
    try {
      const actor = this.store.authenticate(await hashToken(token));
      const value = this.ctx.storage.transactionSync(() => this.store.files.download(actor,id));
      return {ok:true,value,requestId};
    } catch (e) { return this.fail(e,null,"attachment_download",requestId); }
  }

  async browserCollection(token: string, args: Args): Promise<Result> {
    const requestId = crypto.randomUUID();
    const hash = await hashToken(token);
    let ctx: Ctx | null = null;
    try {
      ctx = this.store.authenticate(hash);
      if (args.collection !== "conversations" && args.collection !== "invitations") throw new CayapaError("invalid", "Unsupported browser collection");
      const value = await this.collections.read(ctx, args, (items) => {
        if (args.collection === "conversations") {
          const ids = items.map((item) => String((item as { id: string }).id));
          const views = new Map(this.store.listConversations(ctx!, ids).map((item) => [item.id, item]));
          return ids.map((id) => {
            const view = views.get(id);
            if (!view) throw new CayapaError("not_found", "Not found");
            return view;
          });
        }
        const selected = items.map((item) => {
          const invitation = item as { conversation: string; actor: { id: string } };
          return { conversation: invitation.conversation, actor: invitation.actor.id };
        });
        const views = new Map(this.store.pendingInvitations(ctx!, selected).map((item) => [JSON.stringify([item.conversation_id, item.actor_id]), item]));
        return selected.map((item) => {
          const view = views.get(JSON.stringify([item.conversation, item.actor]));
          if (!view) throw new CayapaError("not_found", "Not found");
          return view;
        });
      });
      this.store.authenticate(hash);
      this.store.audit(ctx, "browser_collection", "ok", requestId);
      return { ok: true, value, requestId };
    } catch (error) {
      return this.fail(error, ctx, "browser_collection", requestId);
    }
  }

  async browserConversation(token: string, conversation: string): Promise<Result> {
    const requestId = crypto.randomUUID();
    let ctx: Ctx | null = null;
    try {
      ctx = this.store.authenticate(await hashToken(token));
      const value = this.store.listConversations(ctx, [str(conversation, "conversation")])[0];
      if (!value) throw new CayapaError("not_found", "Not found");
      this.store.audit(ctx, "browser_conversation", "ok", requestId);
      return { ok: true, value, requestId };
    } catch (error) {
      return this.fail(error, ctx, "browser_conversation", requestId);
    }
  }

  async browserLatest(token: string, conversation: string, limit = 50): Promise<Result> {
    const requestId = crypto.randomUUID();
    let ctx: Ctx | null = null;
    try {
      ctx = this.store.authenticate(await hashToken(token));
      const value = this.collections.latest(ctx, conversation, limit);
      this.store.audit(ctx, "browser_latest", "ok", requestId);
      return { ok: true, value, requestId };
    } catch (error) {
      return this.fail(error, ctx, "browser_latest", requestId);
    }
  }

  async browserAgent(token: string, actor: string): Promise<Result> {
    const requestId = crypto.randomUUID();
    let ctx: Ctx | null = null;
    try {
      ctx = this.store.authenticate(await hashToken(token));
      const value = this.store.agentSummary(ctx, str(actor, "actor"));
      this.store.audit(ctx, "browser_agent", "ok", requestId);
      return { ok: true, value, requestId };
    } catch (error) {
      return this.fail(error, ctx, "browser_agent", requestId);
    }
  }

  async issueToken(token: string, actorId: string, expiresInDays: number = 90, kind: "token" | "oauth" = "token", intentKey?: string): Promise<Result<{ credentialId: string; token: string }>> {
    const requestId = crypto.randomUUID();
    const hash = await hashToken(token);
    const issued = newToken();
    const issuedHash = await hashToken(issued);
    let ctx: Ctx | null = null;
    try {
      ctx = this.store.authenticate(hash);
      const { credentialId } = this.store.issueCredential(ctx, actorId, kind === "oauth" ? "oauth" : "token", issuedHash, expiresInDays, intentKey);
      this.store.audit(ctx, "issue_token", "ok", requestId);
      return { ok: true, value: { credentialId, token: issued }, requestId };
    } catch (e) {
      return this.fail(e, ctx, "issue_token", requestId);
    }
  }

  async passkeyRegisterOptions(token: string): Promise<Result<unknown>> {
    const requestId = crypto.randomUUID();
    let ctx: Ctx | null = null;
    try {
      ctx = this.store.authenticate(await hashToken(token));
      return { ok: true, value: await this.registrationOptionsFor(ctx), requestId };
    } catch (e) {
      return this.fail(e, ctx, "passkey_options", requestId);
    }
  }

  private async registrationOptionsFor(ctx: Ctx) {
    if (!ctx.isOwner) throw new CayapaError("unauthorized", "Only owners use passkeys");
    const me = this.store.whoami(ctx) as any;
    const { rpID } = this.relyingParty();
    const options = await generateRegistrationOptions({
      rpName: "Cayapa",
      rpID,
      userName: String(me.owner.name),
      userID: new TextEncoder().encode(ctx.actorId),
      attestationType: "none",
      excludeCredentials: this.store.personPasskeys(ctx).map((p) => ({ id: p.id, transports: p.transports })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    this.store.saveChallenge(options.challenge, "register", ctx.actorId);
    return options;
  }

  async passkeyRegisterVerify(token: string, response: RegistrationResponseJSON, label: string): Promise<Result<{ id: string }>> {
    const requestId = crypto.randomUUID();
    let ctx: Ctx | null = null;
    try {
      ctx = this.store.authenticate(await hashToken(token));
      if (!ctx.isOwner) throw new CayapaError("unauthorized", "Only owners use passkeys");
      const challenge = challengeOf(response);
      if (!challenge || !this.store.takeChallenge(challenge, "register", ctx.actorId)) throw new CayapaError("invalid", "This passkey request expired. Try again.");
      const { origin, rpID } = this.relyingParty();
      const verified = await verifyRegistrationResponse({ response, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true });
      if (!verified.verified) throw new CayapaError("invalid", "The passkey could not be verified.");
      const c = verified.registrationInfo.credential;
      const value = this.store.addPasskey(ctx, { id: c.id, publicKey: c.publicKey, counter: c.counter, transports: c.transports ?? [] }, String(label ?? ""));
      this.store.audit(ctx, "passkey_register", "ok", requestId);
      return { ok: true, value, requestId };
    } catch (e) {
      return this.fail(e instanceof CayapaError ? e : new CayapaError("invalid", "The passkey could not be verified."), ctx, "passkey_register", requestId);
    }
  }

  async passkeyLoginOptions() {
    const options = await generateAuthenticationOptions({ rpID: this.relyingParty().rpID, userVerification: "required" });
    this.store.saveChallenge(options.challenge, "login", null);
    return options;
  }

  async passkeyLogin(response: AuthenticationResponseJSON): Promise<Result<{ token: string }>> {
    const requestId = crypto.randomUUID();
    try {
      const challenge = challengeOf(response);
      if (!challenge || !this.store.takeChallenge(challenge, "login", null)) throw new CayapaError("unauthorized", "This sign-in request expired. Try again.");
      const passkey = this.store.passkeyForLogin(String(response?.id ?? ""));
      if (!passkey) throw new CayapaError("unauthorized", "This passkey is not registered here.");
      const { origin, rpID } = this.relyingParty();
      const verified = await verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        credential: { id: passkey.id, publicKey: passkey.publicKey, counter: passkey.counter, transports: passkey.transports },
        requireUserVerification: true,
      });
      if (!verified.verified) throw new CayapaError("unauthorized", "The passkey could not be verified.");
      const token = newToken();
      const session = this.store.completePasskeyLogin(passkey.id, verified.authenticationInfo.newCounter, await hashToken(token));
      this.store.audit({ actorId: session.actorId, ownerId: "", kind: "person", credentialId: session.credentialId, isOwner: true }, "passkey_login", "ok", requestId);
      return { ok: true, value: { token }, requestId };
    } catch (e) {
      return this.fail(e instanceof CayapaError ? e : new CayapaError("unauthorized", "The passkey could not be verified."), null, "passkey_login", requestId);
    }
  }

  async beginAccessLogin(attempt: string, ownerId: string, client: string) {
    if (!this.store.allowClientAttempt(await hashToken("access-start:" + client))) return false;
    this.store.saveChallenge(attempt, "cloudflare", ownerId);
    return true;
  }

  async completeAccessLogin(attempt: string, ownerId: string, expiresAt: number) {
    const token = "cyp_access_" + newToken().slice(4);
    const accepted = this.store.completeAccessLogin(attempt, ownerId, await hashToken(token), expiresAt);
    return accepted ? token : null;
  }

  private async emailOwner(token: string | null) {
    if (!token) return null;
    try {
      const ctx = this.store.authenticate(await hashToken(token));
      return ctx.isOwner ? ctx : null;
    } catch (error) {
      if (error instanceof CayapaError && error.code === "unauthorized") return null;
      throw error;
    }
  }

  async emailRecentlyAuthenticated(token: string) {
    const owner = await this.emailOwner(token);
    return !!owner && this.store.emailIdentity().recent(owner.credentialId);
  }

  async emailLinked(token: string) {
    const owner = await this.emailOwner(token);
    return owner ? this.store.emailIdentity().linked(owner.actorId) : null;
  }

  async removeEmail(token: string) {
    const owner = await this.emailOwner(token);
    if (!owner || !this.store.emailIdentity().recent(owner.credentialId)) return false;
    this.store.emailIdentity().unlink(owner.actorId);
    this.store.audit(owner, "email_unlink", "ok", crypto.randomUUID());
    return true;
  }

  async startEmail(token: string | null, purpose: EmailPurpose, address: string, nonce: string, code: string, next: string, client: string) {
    const [addressHash, browser, destination, proof, clientHash] = await Promise.all([
      hashToken(address), hashToken(nonce), hashToken(next), hashToken(JSON.stringify([purpose, nonce, code, next])), hashToken(client),
    ]);
    const owner = purpose === "link" ? await this.emailOwner(token) : null;
    if (purpose === "link" && (!owner || !this.store.emailIdentity().recent(owner.credentialId))) return null;
    if (!this.store.allowClientAttempt("email:" + clientHash, 8)) return false;
    return this.store.emailIdentity().start(purpose, owner?.actorId ?? null, addressHash, browser, destination, proof);
  }

  async finishEmail(token: string | null, purpose: EmailPurpose, nonce: string, code: string, next: string) {
    const session = "cyp_email_" + newToken().slice(4);
    const [browser, proof, sessionHash] = await Promise.all([hashToken(nonce), hashToken(JSON.stringify([purpose, nonce, code, next])), hashToken(session)]);
    const owner = purpose === "link" ? await this.emailOwner(token) : null;
    if (purpose === "link" && (!owner || !this.store.emailIdentity().recent(owner.credentialId))) return null;
    const accepted = this.store.finishEmail(purpose, owner, browser, proof, sessionHash);
    return accepted ? {session: purpose === "login" ? session : null} : null;
  }

  async endSession(token: string) {
    this.store.endBrowserSession(await hashToken(token), /^cyp_(?:access|email)_[A-Za-z0-9_-]{43}$/.test(token));
  }

  async joinWaitlist(email: string, client: string): Promise<Result<null>> {
    const requestId = crypto.randomUUID();
    try {
      this.store.joinWaitlist(email, await hashToken(client));
      return { ok: true, value: null, requestId };
    } catch (e) {
      return this.fail(e, null, "join_waitlist", requestId);
    }
  }

  async waitlist(token: string, founderOwnerId: string): Promise<Result<ReturnType<Store["waitlist"]>>> {
    const requestId = crypto.randomUUID();
    let ctx: Ctx | null = null;
    try {
      ctx = this.store.authenticate(await hashToken(token));
      return { ok: true, value: this.store.waitlist(ctx, founderOwnerId), requestId };
    } catch (e) {
      return this.fail(e, ctx, "list_waitlist", requestId);
    }
  }

  async inviteFromWaitlist(token: string, founderOwnerId: string, email: string): Promise<Result<{ code: string; expiresAt: number }>> {
    const requestId = crypto.randomUUID();
    let ctx: Ctx | null = null;
    try {
      ctx = this.store.authenticate(await hashToken(token));
      const code = "join_" + newToken().slice(4, 28);
      const { expiresAt } = this.store.inviteFromWaitlist(ctx, founderOwnerId, email, await hashToken(code));
      this.store.audit(ctx, "invite_from_waitlist", "ok", requestId);
      return { ok: true, value: { code, expiresAt }, requestId };
    } catch (e) {
      return this.fail(e, ctx, "invite_from_waitlist", requestId);
    }
  }

  async createJoinCode(ttlHours: number): Promise<{ code: string; expiresAt: number }> {
    const code = "join_" + newToken().slice(4, 28);
    const { expiresAt } = this.store.createOwnerInvite(await hashToken(code), ttlHours);
    return { code, expiresAt };
  }

  private async checkInviteAttempts(client: string) {
    if (!this.store.allowClientAttempt(await hashToken(client))) {
      throw new CayapaError("rate_limited", "Too many invite attempts. Try again later.", CLIENT_WINDOW_MS);
    }
  }

  private async acceptedInviteAudience(codeHash: string, fingerprint?: string) {
    const { snapshot } = this.store.previewInvite(codeHash);
    if (snapshot === null) return undefined;
    if (await hashToken(snapshot) !== fingerprint) throw new CayapaError("conflict", "Review the current channels before joining.");
    return snapshot;
  }

  async previewInvite(code: string, client: string): Promise<Result<{
    cayapa: string | null; inviter: string | null; channels: string[]; history: string[]; audience?: string;
  }>> {
    const requestId = crypto.randomUUID();
    try {
      await this.checkInviteAttempts(client);
      const { snapshot, ...preview } = this.store.previewInvite(await hashToken(code));
      const audience = snapshot !== null ? { audience: await hashToken(snapshot) } : {};
      return { ok: true, value: { ...preview, ...audience }, requestId };
    } catch (e) {
      return this.fail(e, null, "invite_preview", requestId);
    }
  }

  async redeemInvite(token: string, code: string, client: string, fingerprint?: string): Promise<Result<ReturnType<Store["redeemInviteAsOwner"]>>> {
    const requestId = crypto.randomUUID();
    let ctx: Ctx | null = null;
    try {
      await this.checkInviteAttempts(client);
      const [tokenHash, codeHash] = await Promise.all([hashToken(token), hashToken(code)]);
      ctx = this.store.authenticate(tokenHash);
      const audience = await this.acceptedInviteAudience(codeHash, fingerprint);
      const value = this.store.redeemInviteAsOwner(ctx, codeHash, audience);
      this.store.audit(ctx, "redeem_invite", "ok", requestId);
      return { ok: true, value, requestId };
    } catch (e) {
      return this.fail(e, ctx, "redeem_invite", requestId);
    }
  }

  async registerPerson(name: string, client: string, intent: string): Promise<Result<{ token: string; homeId: string }>> {
    const requestId = crypto.randomUUID();
    const token = newToken();
    try {
      const [tokenHash, clientHash] = await Promise.all([hashToken(token), hashToken(client)]);
      const owner = this.store.registerPerson(name, tokenHash, clientHash, intent);
      this.store.audit({ ...owner, kind: "person", isOwner: true }, "register_person", "ok", requestId);
      return { ok: true, value: { token, homeId: owner.homeId }, requestId };
    } catch (e) {
      return this.fail(e, null, "register_person", requestId);
    }
  }

  async redeemJoinCode(code: string, name: string, client = "local", fingerprint?: string): Promise<Result<{ ownerId: string; actorId: string; token: string; homeId: string; cayapa: { id: string; channels: string[] } | null }>> {
    const requestId = crypto.randomUUID();
    const token = newToken();
    const [codeHash, tokenHash] = await Promise.all([hashToken(String(code)), hashToken(token)]);
    try {
      await this.checkInviteAttempts(client);
      const audience = await this.acceptedInviteAudience(codeHash, fingerprint);
      const owner = this.store.redeemOwnerInvite(codeHash, String(name), tokenHash, audience);
      this.store.audit({ actorId: owner.actorId, ownerId: owner.ownerId, kind: "person", credentialId: owner.credentialId, isOwner: true }, "redeem_join_code", "ok", requestId);
      return { ok: true, value: { ownerId: owner.ownerId, actorId: owner.actorId, token, homeId: owner.homeId, cayapa: owner.cayapa }, requestId };
    } catch (e) {
      return this.fail(e, null, "redeem_join_code", requestId);
    }
  }

  async bootstrapFirstOwner(name: string): Promise<{ created: boolean; owner?: Awaited<ReturnType<Operator["bootstrapOwner"]>>; error?: string }> {
    if (this.store.ownerCount() > 0) return { created: false };
    try {
      return { created: true, owner: await this.bootstrapOwner(name) };
    } catch (e) {
      if (e instanceof CayapaError) return { created: false, error: e.message };
      throw e;
    }
  }

  async bootstrapOwner(name: string) {
    const token = newToken();
    return { ...this.store.createOwner(name, await hashToken(token)), token };
  }

  async operatorRemove(contributionId: string): Promise<Result> {
    const requestId = crypto.randomUUID();
    try {
      const value = this.store.operatorRemove(contributionId);
      this.store.audit(null, "operator_remove", "ok", requestId);
      return { ok: true, value, requestId };
    } catch (e) {
      return this.fail(e, null, "operator_remove", requestId);
    }
  }

  private fail(e: unknown, ctx: Ctx | null, operation: string, requestId: string): Result<never> {
    const err = e instanceof CayapaError ? e : new CayapaError("internal", "Internal error");
    if (ctx) this.store.audit(ctx, String(operation).slice(0, 64), err.code, requestId);
    return { ok: false, error: { code: err.code, message: err.message, retryable: err.retryable, retryAfterMs: err.retryAfterMs }, requestId };
  }
}
