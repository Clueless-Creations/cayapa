import { CayapaError } from "./errors";
import type { Ctx } from "./store";
import { acceptAndSchedule } from "./scheduler";
import {
  decryptDestination, deliverWake, encryptDestination, maskWakeTarget, validEncryptionKey,
  validateWakeSecret, validateWakeUrl, wakeFingerprint,
  type WakeDestination, type WakeMechanism, type WakeTransport,
} from "./wake-adapters";

export const WAKE_SCHEMA = `
CREATE TABLE IF NOT EXISTS wake_subscriptions (
  id TEXT PRIMARY KEY, actor_id TEXT NOT NULL REFERENCES actors(id), owner_id TEXT NOT NULL REFERENCES owners(id),
  connection_id TEXT NOT NULL REFERENCES credentials(id), mechanism TEXT NOT NULL CHECK(mechanism IN ('signed_webhook','grok_webhook','mcp_events')),
  purpose TEXT NOT NULL CHECK(purpose IN ('agent','owner_notice')), conversation_id TEXT REFERENCES conversations(id), on_events TEXT NOT NULL,
  authorization TEXT NOT NULL CHECK(authorization IN ('proposed','approved','paused','revoked')),
  verification TEXT NOT NULL CHECK(verification IN ('unverified','pending','verified','failed')),
  health TEXT NOT NULL CHECK(health IN ('unknown','healthy','degraded','failed')), revision INTEGER NOT NULL, control_revision INTEGER NOT NULL DEFAULT 0,
  target_ciphertext TEXT, target_label TEXT, target_fingerprint TEXT, mcp_subscription_id TEXT, approved_revision INTEGER, verified_revision INTEGER,
  approved_by TEXT, approved_at INTEGER, verified_at INTEGER, expires_at INTEGER, active_until INTEGER,
  receipt_delay_ms INTEGER NOT NULL DEFAULT 600000, response_deadline INTEGER NOT NULL DEFAULT 0, quiet_hours TEXT,
  failure_count INTEGER NOT NULL DEFAULT 0, last_attempt_at INTEGER, last_outcome TEXT, created_at INTEGER NOT NULL,
  CHECK(authorization != 'approved' OR target_ciphertext IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS wake_subscriptions_actor ON wake_subscriptions(actor_id, authorization);
CREATE TABLE IF NOT EXISTS delivery_jobs (
  id TEXT PRIMARY KEY, subscription_id TEXT NOT NULL REFERENCES wake_subscriptions(id), subscription_revision INTEGER NOT NULL,
  contribution_id TEXT REFERENCES contributions(id), actor_id TEXT NOT NULL REFERENCES actors(id), owner_id TEXT NOT NULL REFERENCES owners(id),
  purpose TEXT NOT NULL CHECK(purpose IN ('agent','receipt_notice','reply_notice','verification')),
  event_id TEXT NOT NULL UNIQUE, state TEXT NOT NULL CHECK(state IN ('queued','leased','accepted','cancelled','failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL, lease_until INTEGER, lease_token TEXT,
  terminal_reason TEXT, created_at INTEGER NOT NULL, retry_until INTEGER NOT NULL, finished_at INTEGER,
  coalesced_into TEXT REFERENCES delivery_jobs(id), coalesce_through_rowid INTEGER, coalesce_at INTEGER,
  UNIQUE(subscription_id, subscription_revision, contribution_id, purpose)
);
CREATE INDEX IF NOT EXISTS delivery_jobs_due ON delivery_jobs(state, next_attempt_at, lease_until);
CREATE TABLE IF NOT EXISTS delivery_attempts (
  id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES delivery_jobs(id), subscription_id TEXT NOT NULL REFERENCES wake_subscriptions(id),
  owner_id TEXT NOT NULL REFERENCES owners(id), attempt INTEGER NOT NULL, at INTEGER NOT NULL, finished_at INTEGER,
  outcome TEXT NOT NULL, UNIQUE(job_id, attempt)
);
CREATE INDEX IF NOT EXISTS delivery_attempts_budget ON delivery_attempts(owner_id, at);
CREATE TABLE IF NOT EXISTS wake_mutations (
  actor_id TEXT NOT NULL, intent_key TEXT NOT NULL, operation TEXT NOT NULL, digest TEXT NOT NULL,
  subscription_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(actor_id, intent_key)
);
CREATE TABLE IF NOT EXISTS wake_callback_attempts (connection_id TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS wake_callback_attempts_connection ON wake_callback_attempts(connection_id, at);
`;

export const WAKE_BUDGET_INDEX_SCHEMA = `
CREATE INDEX delivery_attempts_subscription_time ON delivery_attempts(subscription_id, at DESC);
CREATE INDEX delivery_attempts_time ON delivery_attempts(at);
CREATE INDEX wake_subscriptions_owner ON wake_subscriptions(owner_id, authorization);
CREATE INDEX wake_callback_attempts_time ON wake_callback_attempts(at);
`;

type Row = Record<string, SqlStorageValue>;
type Args = Record<string, unknown>;
type QuietHours = { timeZone: string; startLocal: string; endLocal: string };
type WakeOptions = { fileExpiry?: () => number | null; encryptionKey?: string; enabled?: boolean; noticesEnabled?: boolean };
const TRIGGERS = ["mention", "reply_to_me", "handoff", "question_to_me"] as const;
const HOUR = 3600000;
const MAX_AGE = 24 * HOUR;
const MAX_ATTEMPTS = 6;
const LEASE_MS = 30000;
const id = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
const query = (storage: DurableObjectStorage, sql: string, ...args: SqlStorageValue[]) => storage.sql.exec(sql, ...args).toArray() as Row[];
const first = (storage: DurableObjectStorage, sql: string, ...args: SqlStorageValue[]) => query(storage, sql, ...args)[0];
const missing = () => new CayapaError("not_found", "Not found");

function text(value: unknown, name: string, max = 256): string {
  if (typeof value !== "string" || value.length < 1 || value.length > max) throw new CayapaError("invalid", `${name} is required`);
  return value;
}

function integer(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new CayapaError("invalid", `${name} is outside its allowed range`);
  return value;
}

function quietHours(value: unknown): QuietHours | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new CayapaError("invalid", "Quiet hours are invalid");
  const input = value as Args;
  const zone = text(input.timeZone, "timeZone", 100);
  const start = text(input.startLocal, "startLocal", 5);
  const end = text(input.endLocal, "endLocal", 5);
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(start) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(end) || start === end) throw new CayapaError("invalid", "Quiet hours need different valid start and end times");
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }).format(0); } catch { throw new CayapaError("invalid", "Choose a valid time zone"); }
  return { timeZone: zone, startLocal: start, endLocal: end };
}

function inQuietHours(value: string | null, now: number): boolean {
  if (!value) return false;
  const quiet = JSON.parse(value) as QuietHours;
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: quiet.timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const time = parts.find((p) => p.type === "hour")!.value + ":" + parts.find((p) => p.type === "minute")!.value;
  return quiet.startLocal < quiet.endLocal ? time >= quiet.startLocal && time < quiet.endLocal : time >= quiet.startLocal || time < quiet.endLocal;
}

function connectionValid(storage: DurableObjectStorage, connectionId: string, actorId: string, now: number): boolean {
  const row = first(storage, `SELECT k.id, a.kind, d.scopes, d.expires_at AS delegation_expires, d.revoked_at AS delegation_revoked
    FROM credentials k JOIN actors a ON a.id=k.actor_id LEFT JOIN delegations d ON d.actor_id=a.id
    WHERE k.id=? AND k.actor_id=? AND k.revoked_at IS NULL AND k.expires_at>?`, connectionId, actorId, now);
  if (!row) return false;
  if (row.kind === "agent" && (row.delegation_revoked !== null || Number(row.delegation_expires) <= now || !JSON.parse(String(row.scopes ?? "[]")).includes("participate"))) return false;
  const profile = first(storage, "SELECT attribution FROM connection_profiles WHERE credential_id=?", connectionId);
  return profile?.attribution !== "ambiguous";
}

function conversationScopeValid(storage: DurableObjectStorage, actorId: string, conversationId: SqlStorageValue): boolean {
  return conversationId === null || !!first(storage, "SELECT 1 FROM memberships WHERE conversation_id=? AND actor_id=? AND accepted_at IS NOT NULL AND left_at IS NULL", conversationId, actorId);
}

export function wakeReadiness(storage: DurableObjectStorage, actorId: string, conversationId?: string, now = Date.now(), reasons?: readonly string[]): { credentialId: string; available: boolean; unavailable: boolean; expiresAt: number }[] {
  return query(storage, `SELECT * FROM wake_subscriptions WHERE actor_id=? AND purpose='agent' AND authorization='approved'
    AND (? IS NULL OR conversation_id IS NULL OR conversation_id=?)`, actorId, conversationId ?? null, conversationId ?? null)
    .filter((s) => connectionValid(storage, String(s.connection_id), actorId, now))
    .filter((s) => conversationScopeValid(storage, actorId, s.conversation_id))
    .filter((s) => !reasons || (JSON.parse(String(s.on_events)) as string[]).some((event) => reasons.includes(event)))
    .map((s) => {
      const expiresAt = Math.min(Number(s.expires_at), Number(s.active_until ?? s.expires_at));
      return { credentialId: String(s.connection_id), expiresAt,
        available: expiresAt > now && s.verification === "verified" && s.verified_revision === s.revision && s.approved_revision === s.revision && s.health !== "failed" && !inQuietHours(s.quiet_hours as string | null, now),
        unavailable: s.health === "failed" && expiresAt > now,
      };
    });
}

export function enqueueWake(storage: DurableObjectStorage, contributionId: string, now: number, options: { agentEnabled?: boolean; noticesEnabled?: boolean } = {}): void {
  const contribution = first(storage, "SELECT conversation_id, created_at FROM contributions WHERE id=?", contributionId);
  if (!contribution) return;
  const rows = query(storage, `SELECT s.*, a.reply_expected_by FROM contribution_attention a JOIN wake_subscriptions s ON s.actor_id=a.actor_id
    WHERE a.contribution_id=? AND s.authorization='approved' AND s.verification='verified' AND s.approved_revision=s.revision
      AND s.verified_revision=s.revision AND s.health!='failed' AND s.expires_at>? AND COALESCE(s.active_until,s.expires_at)>?
      AND (s.conversation_id IS NULL OR s.conversation_id=?)
      AND EXISTS(SELECT 1 FROM json_each(s.on_events) se JOIN json_each(a.reasons) ar ON se.value=ar.value)`,
    contributionId, now, now, contribution.conversation_id);
  for (const s of rows) {
    if (s.purpose === "agent" && options.agentEnabled === false || s.purpose === "owner_notice" && options.noticesEnabled === false) continue;
    if (!connectionValid(storage, String(s.connection_id), String(s.actor_id), now)) continue;
    const jobs = s.purpose === "agent" ? [{ purpose: "agent", at: now }] : [
      { purpose: "receipt_notice", at: now + Number(s.receipt_delay_ms) },
      ...(s.response_deadline === 1 && s.reply_expected_by !== null ? [{ purpose: "reply_notice", at: Math.max(now, Number(s.reply_expected_by)) }] : []),
    ];
    for (const job of jobs) query(storage, `INSERT OR IGNORE INTO delivery_jobs
      (id,subscription_id,subscription_revision,contribution_id,actor_id,owner_id,purpose,event_id,state,next_attempt_at,created_at,retry_until)
      VALUES (?,?,?,?,?,?,?,?, 'queued',?,?,?)`, id("job"), s.id, s.revision, contributionId, s.actor_id, s.owner_id, job.purpose, id("evt"), job.at, now, Math.min(Number(s.expires_at), job.at + MAX_AGE));
  }
}

export class WakeService {
  constructor(private storage: DurableObjectStorage, private options: WakeOptions = {}, private now: () => number = Date.now, private transport: WakeTransport = fetch) {}

  private one(sql: string, ...args: SqlStorageValue[]) { return first(this.storage, sql, ...args); }
  private q(sql: string, ...args: SqlStorageValue[]) { return query(this.storage, sql, ...args); }

  private ownerBudget(ownerId: SqlStorageValue) {
    return this.one(`SELECT COUNT(*) AS n, MIN(at) AS oldest FROM (
      SELECT at FROM delivery_attempts WHERE owner_id=?
      UNION ALL
      SELECT v.at FROM wake_callback_attempts v JOIN credentials k ON k.id=v.connection_id
        JOIN actors a ON a.id=k.actor_id WHERE a.owner_id=?
      ) WHERE at>?`, ownerId, ownerId, this.now() - HOUR)!;
  }

  private current(ctx: Ctx) {
    const row = this.one("SELECT actor_id FROM credentials WHERE id=? AND revoked_at IS NULL AND expires_at>?", ctx.credentialId, this.now());
    if (!row || row.actor_id !== ctx.actorId) throw new CayapaError("unauthorized", "This session has ended");
    if (ctx.kind === "agent" && !connectionValid(this.storage, ctx.credentialId, ctx.actorId, this.now())) throw new CayapaError("unauthorized", "This connection cannot manage wake delivery");
  }

  private owned(ctx: Ctx, subscriptionId: string, ownerOnly = true): Row {
    this.current(ctx);
    const row = this.one("SELECT * FROM wake_subscriptions WHERE id=?", subscriptionId);
    if (!row || row.owner_id !== ctx.ownerId || (ownerOnly ? !ctx.isOwner : !ctx.isOwner && row.connection_id !== ctx.credentialId)) throw missing();
    return row;
  }

  private configured() {
    if (!validEncryptionKey(this.options.encryptionKey)) throw new CayapaError("unavailable", "Wake delivery encryption is not configured");
  }

  private expected(row: Row, value: unknown) {
    if (integer(value, "expectedRevision", 0, Number.MAX_SAFE_INTEGER) !== row.control_revision) throw new CayapaError("conflict", "This subscription changed. Reload it before editing");
    if (row.authorization === "revoked") throw new CayapaError("conflict", "A revoked subscription cannot be reused");
  }

  private mutation(ctx: Ctx, key: string, operation: string, digest: string): Row | null {
    const prior = this.one("SELECT * FROM wake_mutations WHERE actor_id=? AND intent_key=?", ctx.actorId, key);
    if (!prior) return null;
    if (prior.operation !== operation || prior.digest !== digest) throw new CayapaError("conflict", "intentKey was already used with different input");
    return this.owned(ctx, String(prior.subscription_id), operation !== "propose");
  }

  private record(ctx: Ctx, key: string, operation: string, digest: string, subscriptionId: string) {
    this.q("INSERT INTO wake_mutations(actor_id,intent_key,operation,digest,subscription_id,at) VALUES(?,?,?,?,?,?)", ctx.actorId, key, operation, digest, subscriptionId, this.now());
  }

  private view(s: Row, ctx: Ctx) {
    const canSeeConversation = s.conversation_id === null || !!this.one("SELECT 1 FROM memberships WHERE conversation_id=? AND actor_id=? AND accepted_at IS NOT NULL AND left_at IS NULL", s.conversation_id, ctx.actorId);
    return {
      id: s.id, actorId: s.actor_id, connectionId: s.connection_id, mechanism: s.mechanism, purpose: s.purpose,
      on: JSON.parse(String(s.on_events)), conversation: canSeeConversation ? s.conversation_id : null,
      scope: s.conversation_id === null ? "all_visible" : canSeeConversation ? "conversation" : "restricted_conversation", authorization: s.authorization,
      verification: s.verification, health: s.health, revision: s.control_revision, configurationRevision: s.revision, expiresAt: s.expires_at,
      activeUntil: s.active_until, targetLabel: s.target_label, createdAt: s.created_at,
      lastAttemptAt: s.last_attempt_at, lastOutcome: s.last_outcome,
      receiptDelayMs: s.receipt_delay_ms, responseDeadline: s.response_deadline === 1,
      quietHours: s.quiet_hours ? JSON.parse(String(s.quiet_hours)) : null,
    };
  }

  collectionView(ctx: Ctx, row: Row) {
    this.current(ctx);
    if (row.owner_id !== ctx.ownerId || (!ctx.isOwner && row.connection_id !== ctx.credentialId)) throw missing();
    return this.view(row, ctx);
  }

  list(ctx: Ctx, args: Args = {}) {
    this.current(ctx);
    const actor = args.actor === undefined ? null : text(args.actor, "actor");
    if (actor && !this.one("SELECT id FROM actors WHERE id=? AND owner_id=?", actor, ctx.ownerId)) throw missing();
    const rows = this.q(`SELECT * FROM wake_subscriptions WHERE owner_id=? AND (? IS NULL OR actor_id=?)
      AND (?=1 OR connection_id=?) ORDER BY (authorization='revoked') ASC,created_at DESC,id DESC LIMIT 100`, ctx.ownerId, actor, actor, ctx.isOwner ? 1 : 0, ctx.credentialId);
    const total = Number(this.one(`SELECT COUNT(*) AS n FROM wake_subscriptions WHERE owner_id=? AND (? IS NULL OR actor_id=?)
      AND (?=1 OR connection_id=?)`, ctx.ownerId, actor, actor, ctx.isOwner ? 1 : 0, ctx.credentialId)!.n);
    return { subscriptions: rows.map((s) => this.view(s, ctx)), omitted: Math.max(0, total - rows.length),
      configured: validEncryptionKey(this.options.encryptionKey), deliveryEnabled: this.options.enabled === true,
      ownerNoticesEnabled: this.options.noticesEnabled === true };
  }

  async propose(ctx: Ctx, args: Args) {
    if (Object.keys(args).some((field) => !["intentKey", "connectionId", "mechanism", "on", "conversation", "purpose"].includes(field))) throw new CayapaError("invalid", "Proposals accept mechanism and event scope only; the owner supplies destination secrets");
    const key = text(args.intentKey, "intentKey", 128);
    const mechanism = text(args.mechanism, "mechanism") as WakeMechanism;
    if (!["signed_webhook", "grok_webhook", "mcp_events"].includes(mechanism)) throw new CayapaError("invalid", "Unsupported wake mechanism");
    const connection = args.connectionId === undefined ? ctx.credentialId : text(args.connectionId, "connectionId");
    const conversation = args.conversation === undefined || args.conversation === null || args.conversation === "" ? null : text(args.conversation, "conversation");
    const events = args.on === undefined ? [...TRIGGERS] : args.on;
    if (!Array.isArray(events) || !events.length || events.length > TRIGGERS.length || events.some((v) => !TRIGGERS.includes(v as typeof TRIGGERS[number]))) throw new CayapaError("invalid", "Choose supported attention events");
    const normalized = [...new Set(events as string[])].sort();
    const purpose = args.purpose ?? "agent";
    if (purpose !== "agent" && purpose !== "owner_notice") throw new CayapaError("invalid", "Unsupported notification purpose");
    if (purpose === "owner_notice" && mechanism === "mcp_events") throw new CayapaError("invalid", "Owner notices use an owner-configured destination");
    const digest = await wakeFingerprint([connection, mechanism, normalized, conversation, purpose]);
    return this.storage.transactionSync(() => {
      this.current(ctx);
      const prior = this.mutation(ctx, key, "propose", digest);
      if (prior) return this.view(prior, ctx);
      const target = this.one("SELECT a.id,a.owner_id FROM credentials k JOIN actors a ON a.id=k.actor_id WHERE k.id=?", connection);
      if (!target || target.owner_id !== ctx.ownerId || !ctx.isOwner && connection !== ctx.credentialId || !connectionValid(this.storage, connection, String(target.id), this.now())) throw missing();
      if (conversation && !this.one("SELECT 1 FROM memberships WHERE conversation_id=? AND actor_id=? AND accepted_at IS NOT NULL AND left_at IS NULL", conversation, target.id)) throw missing();
      if (Number(this.one("SELECT COUNT(*) AS n FROM wake_subscriptions WHERE owner_id=? AND authorization!='revoked'", ctx.ownerId)!.n) >= 100) throw new CayapaError("rate_limited", "Revoke unused subscriptions before adding another", HOUR);
      const subscriptionId = id("wak");
      this.q(`INSERT INTO wake_subscriptions(id,actor_id,owner_id,connection_id,mechanism,purpose,conversation_id,on_events,authorization,verification,health,revision,created_at)
        VALUES(?,?,?,?,?,?,?,?,'proposed','unverified','unknown',0,?)`, subscriptionId, target.id, ctx.ownerId, connection, mechanism, purpose, conversation, JSON.stringify(normalized), this.now());
      this.record(ctx, key, "propose", digest, subscriptionId);
      return this.view(this.one("SELECT * FROM wake_subscriptions WHERE id=?", subscriptionId)!, ctx);
    });
  }

  async configure(ctx: Ctx, args: Args) {
    this.configured();
    const subscriptionId = text(args.id, "id");
    const key = text(args.intentKey, "intentKey", 128);
    const initial = this.owned(ctx, subscriptionId);
    const url = validateWakeUrl(args.url);
    const secret = validateWakeSecret(initial.mechanism as WakeMechanism, args.secret, initial.mechanism === "mcp_events");
    const expiresAt = integer(args.expiresAt, "expiresAt", 0, Number.MAX_SAFE_INTEGER);
    const delay = args.receiptDelayMs === undefined ? 600000 : integer(args.receiptDelayMs, "receiptDelayMs", 60000, 24 * HOUR);
    if (args.responseDeadline !== undefined && typeof args.responseDeadline !== "boolean") throw new CayapaError("invalid", "responseDeadline must be a boolean");
    const responseDeadline = args.responseDeadline === true;
    const quiet = quietHours(args.quietHours);
    integer(args.expectedRevision, "expectedRevision", 0, Number.MAX_SAFE_INTEGER);
    const revision = Number(initial.revision) + 1;
    const digest = await wakeFingerprint([subscriptionId, args.expectedRevision, url, secret, expiresAt, delay, responseDeadline, quiet]);
    const sealed = await encryptDestination({ url, secret }, this.options.encryptionKey, `${subscriptionId}:${revision}`);
    const fingerprint = await wakeFingerprint(url);
    return this.storage.transactionSync(() => {
      const s = this.owned(ctx, subscriptionId);
      const prior = this.mutation(ctx, key, "configure", digest);
      if (prior) return this.view(prior, ctx);
      this.expected(s, args.expectedRevision);
      if (expiresAt < this.now() + 60000 || expiresAt > this.now() + 90 * 24 * HOUR) throw new CayapaError("invalid", "Expiry must be between one minute and 90 days from now");
      this.q(`UPDATE wake_subscriptions SET target_ciphertext=?,target_label=?,target_fingerprint=?,revision=?,control_revision=control_revision+1,expires_at=?,active_until=NULL,
        receipt_delay_ms=?,response_deadline=?,quiet_hours=?,authorization='proposed',verification='unverified',health='unknown',
        approved_revision=NULL,verified_revision=NULL,verified_at=NULL,approved_by=NULL,approved_at=NULL,failure_count=0 WHERE id=?`,
      sealed, maskWakeTarget(url), fingerprint, revision, expiresAt, delay, responseDeadline ? 1 : 0, quiet ? JSON.stringify(quiet) : null, subscriptionId);
      this.cancelJobs(subscriptionId, "configuration_changed");
      this.record(ctx, key, "configure", digest, subscriptionId);
      return this.view(this.owned(ctx, subscriptionId), ctx);
    });
  }

  async approve(ctx: Ctx, args: Args) {
    this.configured();
    return this.control(ctx, args, "approve", (s) => {
      if (!s.target_ciphertext || Number(s.expires_at) <= this.now()) throw new CayapaError("invalid", "Configure a destination and future expiry first");
      if (s.purpose === "owner_notice" && !this.options.noticesEnabled) throw new CayapaError("unavailable", "Owner notices are disabled");
      this.q("UPDATE wake_subscriptions SET authorization='approved',approved_revision=revision,approved_by=?,approved_at=? WHERE id=?", ctx.credentialId, this.now(), s.id);
    });
  }

  async verify(ctx: Ctx, args: Args) {
    this.configured();
    if (!this.options.enabled) throw new CayapaError("unavailable", "Wake delivery is disabled");
    return this.control(ctx, args, "verify", (s) => {
      if (s.authorization !== "approved" || s.approved_revision !== s.revision || Number(s.expires_at) <= this.now()) throw new CayapaError("conflict", "Approve this destination before verifying it");
      if (s.mechanism === "mcp_events") throw new CayapaError("invalid", "The approved host completes verification through events/subscribe");
      this.q("UPDATE wake_subscriptions SET verification='pending',health='unknown' WHERE id=?", s.id);
      const pending = this.one("SELECT id FROM delivery_jobs WHERE subscription_id=? AND subscription_revision=? AND purpose='verification' AND state IN ('queued','leased')", s.id, s.revision);
      if (!pending) this.q(`INSERT INTO delivery_jobs(id,subscription_id,subscription_revision,actor_id,owner_id,purpose,event_id,state,next_attempt_at,created_at,retry_until)
        VALUES(?,?,?,?,?,'verification',?,'queued',?,?,?)`, id("job"), s.id, s.revision, s.actor_id, s.owner_id, id("evt"), this.now(), this.now(), Math.min(Number(s.expires_at), this.now() + MAX_AGE));
    });
  }

  async changeStatus(ctx: Ctx, args: Args) {
    if (args.status !== "paused" && args.status !== "revoked") throw new CayapaError("invalid", "Choose paused or revoked");
    return this.control(ctx, args, "status", (s) => {
      this.q("UPDATE wake_subscriptions SET authorization=? WHERE id=?", args.status as string, s.id);
      this.cancelJobs(String(s.id), String(args.status));
    }, args.status);
  }

  private async control(ctx: Ctx, args: Args, operation: string, change: (s: Row) => void, extra: unknown = null) {
    const subscriptionId = text(args.id, "id");
    const key = text(args.intentKey, "intentKey", 128);
    const digest = await wakeFingerprint([subscriptionId, args.expectedRevision, extra]);
    return this.storage.transactionSync(() => {
      const s = this.owned(ctx, subscriptionId);
      const prior = this.mutation(ctx, key, operation, digest);
      if (prior) return this.view(prior, ctx);
      this.expected(s, args.expectedRevision);
      change(s);
      this.q("UPDATE wake_subscriptions SET control_revision=control_revision+1 WHERE id=?", subscriptionId);
      this.record(ctx, key, operation, digest, subscriptionId);
      return this.view(this.owned(ctx, subscriptionId), ctx);
    });
  }

  private cancelJobs(subscriptionId: string, reason: string) {
    this.q("UPDATE delivery_jobs SET state='cancelled',terminal_reason=?,finished_at=?,lease_until=NULL,lease_token=NULL WHERE subscription_id=? AND state IN ('queued','leased')", reason, this.now(), subscriptionId);
  }

  private eventParams(args: Args, requireSecret: boolean) {
    if (args.name !== "cayapa.attention.requested") throw new CayapaError("invalid", "Unknown event");
    if (args.cursor !== undefined && args.cursor !== null) throw new CayapaError("invalid", "This event does not support replay cursors");
    const filter = args.arguments ?? {};
    if (typeof filter !== "object" || filter === null || Array.isArray(filter) || Object.keys(filter).some((k) => k !== "conversation")) throw new CayapaError("invalid", "Event arguments are invalid");
    const conversation = (filter as Args).conversation === undefined ? null : text((filter as Args).conversation, "conversation");
    const delivery = args.delivery;
    if (typeof delivery !== "object" || delivery === null || Array.isArray(delivery) || (delivery as Args).mode !== "webhook") throw new CayapaError("invalid", "This event requires webhook delivery");
    const url = validateWakeUrl((delivery as Args).url);
    const secret = requireSecret ? validateWakeSecret("mcp_events", (delivery as Args).secret) : null;
    const ttlMs = args.ttlMs === undefined ? 24 * HOUR : args.ttlMs === null ? null : integer(args.ttlMs, "ttlMs", 60000, 90 * 24 * HOUR);
    return { conversation, url, secret, ttlMs };
  }

  async subscribe(ctx: Ctx, args: Args) {
    this.configured();
    if (!this.options.enabled) throw new CayapaError("unavailable", "Wake delivery is disabled");
    this.current(ctx);
    const params = this.eventParams(args, true);
    if (!conversationScopeValid(this.storage, ctx.actorId, params.conversation)) throw missing();
    const fingerprint = await wakeFingerprint(params.url);
    const subscriptionId = "sub_" + await wakeFingerprint([ctx.credentialId, params.url, args.name, params.conversation]);
    const s = this.one(`SELECT * FROM wake_subscriptions WHERE connection_id=? AND mechanism='mcp_events' AND purpose='agent'
      AND authorization='approved' AND approved_revision=revision AND target_fingerprint=? AND conversation_id IS ? AND expires_at>?
      ORDER BY approved_at DESC LIMIT 1`, ctx.credentialId, fingerprint, params.conversation, this.now());
    if (!s || s.actor_id !== ctx.actorId || s.owner_id !== ctx.ownerId) throw new CayapaError("unauthorized", "The owner must approve this callback and event scope first");
    const previous = await decryptDestination(String(s.target_ciphertext), this.options.encryptionKey, `${s.id}:${s.revision}`);
    if (previous.url !== params.url) throw new CayapaError("unauthorized", "The owner must approve this callback first");
    const fresh = this.owned(ctx, String(s.id), false);
    if (fresh.authorization !== "approved" || fresh.revision !== s.revision || fresh.control_revision !== s.control_revision || Number(fresh.expires_at) <= this.now()) throw new CayapaError("conflict", "The callback grant changed");
    const rotating = previous.secret !== params.secret;
    const revision = Number(s.revision) + (rotating ? 1 : 0);
    const destination: WakeDestination = { url: params.url, secret: params.secret,
      ...(rotating && previous.secret ? { previousSecret: previous.secret, previousSecretUntil: this.now() + 300000 } :
        previous.previousSecret ? { previousSecret: previous.previousSecret, previousSecretUntil: previous.previousSecretUntil } : {}) };
    const sealed = await encryptDestination(destination, this.options.encryptionKey, `${s.id}:${revision}`);
    const activeUntil = Math.min(Number(s.expires_at), params.ttlMs === null ? Number(s.expires_at) : this.now() + params.ttlMs);
    const cachedVerification = !rotating && s.verification === "verified" && s.verified_revision === s.revision && Number(s.active_until) > this.now() && s.verified_at !== null && this.now() - Number(s.verified_at) < 600000;
    if (!cachedVerification) this.storage.transactionSync(() => {
      this.current(ctx);
      this.q("DELETE FROM wake_callback_attempts WHERE at<=?", this.now() - HOUR);
      if (Number(this.one("SELECT COUNT(*) AS n FROM wake_callback_attempts WHERE connection_id=? AND at>?", ctx.credentialId, this.now() - 600000)!.n) >= 10) throw new CayapaError("rate_limited", "Too many callback verification attempts", 600000);
      const budget = this.ownerBudget(ctx.ownerId);
      if (Number(budget.n) >= 200) throw new CayapaError("rate_limited", "Owner wake attempt budget is exhausted", Number(budget.oldest) + HOUR + 1 - this.now());
      this.q("INSERT INTO wake_callback_attempts(connection_id,at) VALUES(?,?)", ctx.credentialId, this.now());
    });
    const verification = cachedVerification ? { accepted: true, permanent: false, outcome: "verified" } : await deliverWake({ mechanism: "mcp_events", destination, subscriptionId, eventId: id("verification"),
      occurredAt: this.now(), now: this.now(), payload: {}, verification: true, transport: this.transport,
      beforeSend: () => {
        const grant = this.one("SELECT * FROM wake_subscriptions WHERE id=?", s.id);
        return !!grant && grant.authorization === "approved" && grant.revision === s.revision && grant.control_revision === s.control_revision && Number(grant.expires_at) > this.now()
          && connectionValid(this.storage, ctx.credentialId, ctx.actorId, this.now()) && conversationScopeValid(this.storage, ctx.actorId, params.conversation);
      } });
    if (!verification.accepted) throw new CayapaError("callback_endpoint", verification.outcome === "network_or_timeout" ? "timeout" : "challenge_failed");
    return acceptAndSchedule(this.storage, () => {
      const latest = this.owned(ctx, String(s.id), false);
      if (!conversationScopeValid(this.storage, ctx.actorId, params.conversation)) throw missing();
      if (latest.authorization !== "approved" || latest.revision !== s.revision || latest.control_revision !== s.control_revision || Number(latest.expires_at) <= this.now()) throw new CayapaError("conflict", "The callback grant changed");
      this.q(`UPDATE wake_subscriptions SET target_ciphertext=?,mcp_subscription_id=?,revision=?,approved_revision=?,verified_revision=?,
        verification='verified',health='healthy',failure_count=0,control_revision=control_revision+1,verified_at=?,active_until=?,last_attempt_at=?,last_outcome='verified' WHERE id=?`,
        sealed, subscriptionId, revision, revision, revision, cachedVerification ? s.verified_at : this.now(), activeUntil, cachedVerification ? s.last_attempt_at : this.now(), s.id);
      if (rotating) this.q("UPDATE delivery_jobs SET subscription_revision=? WHERE subscription_id=? AND subscription_revision=? AND state='queued'", revision, s.id, s.revision);
      return { id: subscriptionId, refreshBefore: new Date(activeUntil).toISOString(), cursor: null, truncated: false };
    }, () => this.nextAlarm());
  }

  async unsubscribe(ctx: Ctx, args: Args) {
    this.current(ctx);
    const params = this.eventParams(args, false);
    const fingerprint = await wakeFingerprint(params.url);
    return this.storage.transactionSync(() => {
      this.current(ctx);
      const rows = this.q("SELECT id FROM wake_subscriptions WHERE connection_id=? AND mechanism='mcp_events' AND target_fingerprint=? AND conversation_id IS ? AND authorization!='revoked'", ctx.credentialId, fingerprint, params.conversation);
      for (const row of rows) {
        this.q("UPDATE wake_subscriptions SET active_until=?,verification='unverified',verified_revision=NULL,control_revision=control_revision+1 WHERE id=?", this.now(), row.id);
        this.cancelJobs(String(row.id), "unsubscribed");
      }
      return {};
    });
  }

  nextAlarm(): number | null {
    const wake = this.nextDue();
    const file = this.options.fileExpiry?.() ?? null;
    return wake === null ? file : file === null ? wake : Math.min(wake,file);
  }

  nextDue(): number | null {
    if (!this.options.enabled || !validEncryptionKey(this.options.encryptionKey)) return null;
    const row = this.one(`SELECT MIN(CASE WHEN j.state='leased' THEN j.lease_until ELSE MAX(j.next_attempt_at,
      COALESCE((SELECT MAX(locked.lease_until) FROM delivery_jobs locked WHERE locked.subscription_id=j.subscription_id AND locked.state='leased'),0)) END) AS due
      FROM delivery_jobs j WHERE j.state IN ('queued','leased') AND (?=1 OR j.purpose IN ('agent','verification'))`, this.options.noticesEnabled ? 1 : 0);
    return row?.due === null || row?.due === undefined ? null : Number(row.due);
  }

  private cancellation(job: Row, s: Row | undefined): string | null {
    if (!s || s.authorization !== "approved" || s.approved_revision !== job.subscription_revision || s.revision !== job.subscription_revision) return "authorization_changed";
    if (Number(s.expires_at) <= this.now() || job.purpose !== "verification" && Number(s.active_until ?? s.expires_at) <= this.now()) return "expired";
    if (!connectionValid(this.storage, String(s.connection_id), String(s.actor_id), this.now())) return "connection_ended";
    if (job.purpose === "verification") return null;
    if (s.verification !== "verified" || s.verified_revision !== s.revision) return "not_verified";
    const c = this.one(`SELECT c.*, m.history_from_seq FROM contributions c JOIN memberships m ON m.conversation_id=c.conversation_id
      WHERE c.id=? AND m.actor_id=? AND m.accepted_at IS NOT NULL AND m.left_at IS NULL AND c.conv_seq>=m.history_from_seq`, job.contribution_id, job.actor_id);
    if (!c || c.removed_at !== null || s.conversation_id !== null && s.conversation_id !== c.conversation_id) return "not_visible";
    if (job.purpose === "reply_notice") {
      if (this.one("SELECT 1 FROM contributions WHERE reply_to=? AND author_actor_id=? AND removed_at IS NULL", job.contribution_id, job.actor_id)) return "replied";
    } else if (this.one("SELECT 1 FROM receipts r JOIN credentials k ON k.id=r.credential_id WHERE r.contribution_id=? AND r.stage='received' AND k.actor_id=?", job.contribution_id, job.actor_id)) return "received";
    return null;
  }

  async process(limit = 8): Promise<{ processed: number; nextDue: number | null }> {
    if (!this.options.enabled || !validEncryptionKey(this.options.encryptionKey)) return { processed: 0, nextDue: null };
    let processed = 0;
    for (let n = 0; n < Math.min(Math.max(limit, 1), 16); n++) {
      const work = await acceptAndSchedule(this.storage, () => this.claim(), () => this.nextAlarm());
      if (!work) break;
      if (work.skip) continue;
      const { job, subscription, leaseToken } = work;
      let outcome;
      try {
        const destination = await decryptDestination(String(subscription.target_ciphertext), this.options.encryptionKey, `${subscription.id}:${subscription.revision}`);
        const current = this.one("SELECT * FROM wake_subscriptions WHERE id=?", subscription.id);
        const cancelled = this.cancellation(job, current);
        if (cancelled) outcome = { accepted: false, permanent: true, outcome: cancelled };
        else {
          const contribution = job.contribution_id ? this.one("SELECT conversation_id,created_at FROM contributions WHERE id=?", job.contribution_id) : null;
          const payload = job.purpose === "receipt_notice" || job.purpose === "reply_notice" ? { pending: true } : contribution ? {
            contributionId: String(job.contribution_id), conversationId: String(contribution.conversation_id), actorId: String(job.actor_id),
          } : {};
          outcome = await deliverWake({ mechanism: subscription.mechanism as WakeMechanism, destination,
            subscriptionId: String(subscription.mcp_subscription_id ?? subscription.id), eventId: String(job.event_id), occurredAt: Number(contribution?.created_at ?? job.created_at),
            now: this.now(), payload, verification: job.purpose === "verification", transport: this.transport,
            beforeSend: () => !!this.one("SELECT 1 FROM delivery_jobs WHERE id=? AND state='leased' AND lease_token=?", job.id, leaseToken)
              && !this.cancellation(job, this.one("SELECT * FROM wake_subscriptions WHERE id=?", subscription.id)) });
        }
      } catch { outcome = { accepted: false, permanent: true, outcome: "configuration_unavailable" }; }
      await acceptAndSchedule(this.storage, () => this.complete(job, subscription, leaseToken, outcome), () => this.nextAlarm());
      processed++;
    }
    return { processed, nextDue: this.nextDue() };
  }

  private claim(): { skip: true; job: Row; subscription: Row; leaseToken: string } | { skip: false; job: Row; subscription: Row; leaseToken: string } | null {
    const job = this.one(`SELECT j.* FROM delivery_jobs j WHERE (j.state='queued' AND j.next_attempt_at<=? OR j.state='leased' AND j.lease_until<=?)
      AND (?=1 OR j.purpose IN ('agent','verification'))
      AND NOT EXISTS(SELECT 1 FROM delivery_jobs active WHERE active.subscription_id=j.subscription_id AND active.id!=j.id AND active.state='leased' AND active.lease_until>?)
      ORDER BY j.next_attempt_at,j.id LIMIT 1`, this.now(), this.now(), this.options.noticesEnabled ? 1 : 0, this.now());
    if (!job) return null;
    const subscription = this.one("SELECT * FROM wake_subscriptions WHERE id=?", job.subscription_id);
    const cancellation = this.cancellation(job, subscription);
    const expired = Number(job.retry_until) <= this.now() || Number(job.attempt_count) >= MAX_ATTEMPTS;
    if (cancellation || expired) {
      this.q("UPDATE delivery_jobs SET state=?,terminal_reason=?,finished_at=?,lease_until=NULL,lease_token=NULL WHERE id=?", cancellation ? "cancelled" : "failed", cancellation ?? "retry_budget_exhausted", this.now(), job.id);
      return { skip: true, job, subscription: subscription ?? {}, leaseToken: "" };
    }
    if (job.purpose !== "verification" && inQuietHours(subscription!.quiet_hours as string | null, this.now())) {
      this.q("UPDATE delivery_jobs SET state='queued',next_attempt_at=?,lease_until=NULL,lease_token=NULL WHERE id=?", this.now() + 60000, job.id);
      return { skip: true, job, subscription: subscription!, leaseToken: "" };
    }
    const subscriptionBudget = this.one("SELECT COUNT(*) AS n,MIN(at) AS oldest FROM delivery_attempts WHERE subscription_id=? AND at>?", job.subscription_id, this.now() - HOUR)!;
    const senderBudget = job.contribution_id ? this.one(`SELECT COUNT(*) AS n,MIN(a.at) AS oldest FROM delivery_attempts a JOIN delivery_jobs j ON j.id=a.job_id
      JOIN contributions c ON c.id=j.contribution_id WHERE c.author_actor_id=(SELECT author_actor_id FROM contributions WHERE id=?) AND a.at>?`, job.contribution_id, this.now() - HOUR) : null;
    const lastDelivery = this.one(`SELECT MAX(a.at) AS at FROM delivery_attempts a JOIN delivery_jobs j ON j.id=a.job_id
      WHERE a.subscription_id=? AND j.purpose!='verification'`, job.subscription_id);
    const spacing = job.purpose === "agent" ? 10000 : 60000;
    const deferredUntil = Math.max(
      Number(subscriptionBudget.n) >= 60 ? Number(subscriptionBudget.oldest) + HOUR + 1 : 0,
      senderBudget && Number(senderBudget.n) >= 60 ? Number(senderBudget.oldest) + HOUR + 1 : 0,
      job.purpose !== "verification" && lastDelivery?.at !== null && lastDelivery?.at !== undefined ? Number(lastDelivery.at) + spacing : 0,
    );
    if (deferredUntil > this.now()) {
      this.q("UPDATE delivery_jobs SET state='queued',next_attempt_at=?,lease_until=NULL,lease_token=NULL,terminal_reason='budget_deferred' WHERE id=?", deferredUntil, job.id);
      return { skip: true, job, subscription: subscription!, leaseToken: "" };
    }
    const budget = this.ownerBudget(job.owner_id);
    if (Number(budget.n) >= 200) {
      this.q("UPDATE delivery_jobs SET state='queued',next_attempt_at=?,lease_until=NULL,lease_token=NULL,terminal_reason='budget_deferred' WHERE id=?", Number(budget.oldest) + HOUR + 1, job.id);
      return { skip: true, job, subscription: subscription!, leaseToken: "" };
    }
    if (job.state === "leased") this.q("UPDATE delivery_attempts SET outcome='lease_expired',finished_at=? WHERE job_id=? AND finished_at IS NULL", this.now(), job.id);
    const leaseToken = id("lease");
    const attempt = Number(job.attempt_count) + 1;
    const coalesceThrough = job.coalesce_through_rowid ?? this.one("SELECT COALESCE(MAX(rowid),0) AS n FROM delivery_jobs")!.n;
    const coalesceAt = job.coalesce_at ?? this.now();
    this.q("UPDATE delivery_jobs SET state='leased',lease_token=?,lease_until=?,attempt_count=?,coalesce_through_rowid=?,coalesce_at=?,terminal_reason=NULL WHERE id=?", leaseToken, this.now() + LEASE_MS, attempt, coalesceThrough, coalesceAt, job.id);
    this.q("INSERT INTO delivery_attempts(id,job_id,subscription_id,owner_id,attempt,at,outcome) VALUES(?,?,?,?,?,?,'started')", id("wat"), job.id, job.subscription_id, job.owner_id, attempt, this.now());
    return { skip: false, job: { ...job, attempt_count: attempt, coalesce_through_rowid: coalesceThrough, coalesce_at: coalesceAt }, subscription: subscription!, leaseToken };
  }

  private complete(job: Row, subscription: Row, leaseToken: string, result: { accepted: boolean; permanent: boolean; outcome: string; retryAfterMs?: number }) {
    this.q("UPDATE delivery_attempts SET outcome=?,finished_at=? WHERE job_id=? AND attempt=?", result.outcome, this.now(), job.id, job.attempt_count);
    const current = this.one("SELECT * FROM delivery_jobs WHERE id=? AND state='leased' AND lease_token=?", job.id, leaseToken);
    if (!current) return;
    const changed = this.cancellation(job, this.one("SELECT * FROM wake_subscriptions WHERE id=?", subscription.id));
    const exhausted = Number(job.attempt_count) >= MAX_ATTEMPTS || Number(job.retry_until) <= this.now();
    const state = changed ? "cancelled" : result.accepted ? "accepted" : result.permanent || exhausted ? "failed" : "queued";
    const jitter = crypto.getRandomValues(new Uint32Array(1))[0] / 4294967296;
    const delay = Math.max(result.retryAfterMs ?? 0, Math.min(1000 * 2 ** Number(job.attempt_count), 300000) * (0.75 + jitter * 0.5));
    this.q("UPDATE delivery_jobs SET state=?,next_attempt_at=?,lease_until=NULL,lease_token=NULL,terminal_reason=?,finished_at=? WHERE id=?", state, this.now() + Math.ceil(delay), state === "queued" ? null : changed ?? result.outcome, state === "queued" ? null : this.now(), job.id);
    if (changed) return;
    if (result.accepted && (job.purpose === "receipt_notice" || job.purpose === "reply_notice")) {
      const siblings = this.q(`SELECT * FROM delivery_jobs WHERE subscription_id=? AND subscription_revision=? AND purpose=? AND state='queued'
        AND rowid<=? AND next_attempt_at<=? ORDER BY rowid LIMIT 100`, subscription.id, subscription.revision, job.purpose, job.coalesce_through_rowid, job.coalesce_at);
      for (const sibling of siblings) {
        const cancelled = this.cancellation(sibling, subscription);
        this.q("UPDATE delivery_jobs SET state=?,terminal_reason=?,coalesced_into=?,finished_at=? WHERE id=?", cancelled ? "cancelled" : "accepted", cancelled ?? "coalesced", cancelled ? null : job.id, this.now(), sibling.id);
      }
    }
    this.q(`UPDATE wake_subscriptions SET last_attempt_at=?,last_outcome=?,failure_count=CASE WHEN ?=1 THEN 0 ELSE failure_count+1 END,
      health=CASE WHEN ?=1 THEN 'healthy' WHEN ?=1 OR failure_count+1>=3 THEN 'failed' ELSE 'degraded' END WHERE id=? AND revision=?`,
      this.now(), result.outcome, result.accepted ? 1 : 0, result.accepted ? 1 : 0, result.permanent ? 1 : 0, subscription.id, subscription.revision);
    if (job.purpose === "verification") this.q("UPDATE wake_subscriptions SET verification=?,verified_revision=?,verified_at=?,control_revision=control_revision+1,active_until=CASE WHEN ?=1 THEN expires_at ELSE active_until END WHERE id=? AND revision=?", result.accepted ? "verified" : state === "queued" ? "pending" : "failed", result.accepted ? subscription.revision : null, result.accepted ? this.now() : null, result.accepted ? 1 : 0, subscription.id, subscription.revision);
  }
}
