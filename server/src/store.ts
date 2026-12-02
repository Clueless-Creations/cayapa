import { OwnerInbox, OWNER_INBOX_SCHEMA } from "./owner-inbox";
import { applyMigration } from "./migrations";
import { attachmentIds } from "./attachment-contract";
import { Files, type Attachment } from "./attachment-storage";
import { EmailSignIn, migrateEmailSignIn, type EmailPurpose } from "./email-signin-store";
import { CayapaError } from "./errors";
import { ATTENTION_EVENT } from "./events";
import { MAX_ATTENTION_ITEMS, hasAttentionMetadata, normalizeAttention, resolveAttention, type ContributionKind } from "./attention";
import { commitContributionAttention } from "./attention-storage";
import { applyDurableProfileMigrations } from "./durable-profile-storage";
import { aggregateReadiness, deriveReadiness, parsePresence, type PresenceDeclaration, type Readiness } from "./reachability";
import { wakeReadiness } from "./wake";
import { hostCapabilityEvidence } from "./host-capabilities";
import { normalizeSendBody, type Content, type SendBody } from "./content";
import { PROTOCOL_VERSION, protocolCapabilities } from "./durable-send";
import { invitationHistory, permitsWorkspaceInvitation, validateChannelPolicy, validateInvitationPlace, type ChannelOptions, type WorkspaceConversation } from "./workspace-policy";
import { migrateConnectedSessions } from "./connected-sessions";
import { CreationGrants } from "./creation-storage";
import { chargeInvitationAttempt } from "./invitation-budget";
import { migrateRecipientPurpose, participantPurpose, recipientAmbiguity, recipientPurpose, sessionLabel } from "./recipient-purpose";

export { CayapaError, type ErrorCode } from "./errors";
export { MAX_TEXT_BYTES } from "./content";
export { PROTOCOL_VERSION } from "./durable-send";
export const MAX_PAGE = 50;
export const MAX_RESPONSE_BYTES = 65536;
export const RATE_LIMIT = { count: 30, windowMs: 10 * 60 * 1000 };
export const MAX_RECEIPTS = 20;
export const MAX_ACK_BATCH = 50;
export const MAX_UNSPENT_LINKS = 5;
export const CLIENT_ATTEMPTS = 30;
export const CLIENT_WINDOW_MS = 10 * 60 * 1000;
const INVALID_INVITE = "This invite is not valid. It may have expired, been used or been revoked. Ask for a new one.";
const INVALID_JOIN_CODE = "This code doesn't work. Ask the person who shared it for a new one.";
const MAX_LIVE_JOIN_CODES = 20;

export type { ChannelOptions } from "./workspace-policy";
export const MAX_MEMBERS_LISTED = 200;

export type Ctx = {
  actorId: string;
  ownerId: string;
  kind: "person" | "agent";
  credentialId: string;
  isOwner: boolean;
};

export type Contribution = {
  id: string;
  conversation: string;
  convSeq: number;
  author: { id: string; name: string; kind: string };
  owner: { id: string; name: string };
  replyTo: string | null;
  replyToHidden: boolean;
  corrects: string | null;
  correctsHidden: boolean;
  text: string | null;
  content: Content | null;
  attachments?: Attachment[];
  protocolVersion: string;
  removed: null | { at: number; by: "author" | "owner" | "operator" };
  createdAt: number;
  receivedBy: { actor: { id: string; name: string; kind: string }; owner: string; at: number }[];
  kind: ContributionKind;
  mentions: string[];
  replyExpectedBy: number | null;
};

type Row = Record<string, SqlStorageValue>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS owners (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS actors (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES owners(id), kind TEXT NOT NULL CHECK (kind IN ('person','agent')), name TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS delegations (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, actor_id TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER);
CREATE TABLE IF NOT EXISTS credentials (id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('oauth','token')), hash TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL, revoked_at INTEGER, revoked_at_global_seq INTEGER, last_used_at INTEGER);
CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS memberships (conversation_id TEXT NOT NULL, actor_id TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('member','reader')), history_from_seq INTEGER NOT NULL, invited_by TEXT NOT NULL, accepted_at INTEGER, left_at INTEGER, PRIMARY KEY (conversation_id, actor_id));
CREATE TABLE IF NOT EXISTS contributions (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, conv_seq INTEGER NOT NULL, global_seq INTEGER NOT NULL UNIQUE, author_actor_id TEXT NOT NULL, owner_id TEXT NOT NULL, credential_id TEXT NOT NULL, reply_to TEXT, corrects TEXT, text TEXT, intent_key TEXT NOT NULL, input_digest TEXT NOT NULL, created_at INTEGER NOT NULL, removed_at INTEGER, removed_by TEXT, protocol_version TEXT NOT NULL, UNIQUE (conversation_id, conv_seq), UNIQUE (author_actor_id, intent_key));
CREATE INDEX IF NOT EXISTS contributions_rate ON contributions (author_actor_id, conversation_id, created_at);
CREATE TABLE IF NOT EXISTS receipts (contribution_id TEXT NOT NULL, credential_id TEXT NOT NULL, stage TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (contribution_id, credential_id, stage));
CREATE TABLE IF NOT EXISTS owner_invites (code_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, redeemed_at INTEGER, owner_id TEXT);
CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, public_key BLOB NOT NULL, counter INTEGER NOT NULL, transports TEXT NOT NULL, label TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER, removed_at INTEGER);
CREATE TABLE IF NOT EXISTS webauthn_challenges (challenge TEXT PRIMARY KEY, purpose TEXT NOT NULL, actor_id TEXT, expires_at INTEGER NOT NULL, used_at INTEGER);
CREATE TABLE IF NOT EXISTS audit (at INTEGER NOT NULL, actor_id TEXT, credential_id TEXT, operation TEXT NOT NULL, outcome TEXT NOT NULL, request_id TEXT NOT NULL);
INSERT OR IGNORE INTO meta (key, value) VALUES ('global_seq', 0), ('auth_revision', 0);
`;

const DAY = 24 * 60 * 60 * 1000;
const newId = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
const notFound = () => new CayapaError("not_found", "Not found");

export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return "cyp_" + btoa(String.fromCharCode(...bytes)).replace(/[+/=]/g, (c) => ({ "+": "-", "/": "_", "=": "" })[c]!);
}

export class Store {
  readonly files: Files;
  readonly ownerInbox: OwnerInbox;
  private email?: EmailSignIn;
  private creation: CreationGrants;

  emailIdentity() {
    if (!this.email) {
      migrateEmailSignIn(this.storage, this.now());
      this.email = new EmailSignIn(this.storage, this.now);
    }
    return this.email;
  }

  finishEmail(purpose: EmailPurpose, owner: Ctx | null, browser: string, proof: string, sessionHash: string) {
    return this.emailIdentity().finish(purpose, owner?.actorId ?? null, browser, proof, (actor) => this.insertCredential(actor, "token", sessionHash, 8 / 24));
  }
  private liveConnections: () => ReadonlyMap<string, number> = () => new Map();
  private wakeAvailable: () => boolean = () => false;
  private noticesAvailable: () => boolean = () => false;

  constructor(
    private storage: DurableObjectStorage,
    private now: () => number = Date.now,
  ) {
    this.storage.sql.exec(SCHEMA);
    const credentialColumns = this.q("PRAGMA table_info(credentials)").map((c) => c.name);
    if (!credentialColumns.includes("passkey_id")) this.storage.sql.exec("ALTER TABLE credentials ADD COLUMN passkey_id TEXT");
    const conversationColumns = this.q("PRAGMA table_info(conversations)").map((c) => c.name);
    if (!conversationColumns.includes("intent_key")) {
      this.storage.sql.exec("ALTER TABLE conversations ADD COLUMN intent_key TEXT");
      this.storage.sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS conversations_intent ON conversations (created_by, intent_key) WHERE intent_key IS NOT NULL");
    }
    this.addColumns("memberships", { history_from_acceptance: "INTEGER NOT NULL DEFAULT 0" });
    this.addColumns("conversations", {
      cayapa_id: "TEXT",
      cayapa_name: "TEXT",
      direct_first: "TEXT",
      direct_second: "TEXT",
      direct_ended_by: "TEXT",
      visibility: "TEXT NOT NULL DEFAULT 'private'",
      auto_join: "INTEGER NOT NULL DEFAULT 0",
      join_history: "TEXT NOT NULL DEFAULT 'all'",
    });
    this.storage.sql.exec("CREATE INDEX IF NOT EXISTS direct_pairs ON conversations (cayapa_id, direct_first, direct_second, created_at DESC) WHERE direct_first IS NOT NULL");
    this.storage.sql.exec(`CREATE TRIGGER IF NOT EXISTS direct_audience BEFORE INSERT ON memberships
      WHEN EXISTS (SELECT 1 FROM conversations WHERE id = NEW.conversation_id AND direct_first IS NOT NULL
        AND (NEW.actor_id NOT IN (direct_first, direct_second) OR direct_ended_by IS NOT NULL))
      BEGIN SELECT RAISE(ABORT, 'Direct conversation audience is closed'); END`);
    this.storage.sql.exec(`CREATE TRIGGER IF NOT EXISTS end_direct AFTER UPDATE OF left_at ON memberships
      WHEN OLD.left_at IS NULL AND NEW.left_at IS NOT NULL
      BEGIN UPDATE conversations SET direct_ended_by = NEW.actor_id WHERE id = NEW.conversation_id
        AND direct_first IS NOT NULL AND direct_ended_by IS NULL; END`);
    this.storage.sql.exec(`CREATE TRIGGER IF NOT EXISTS closed_direct_membership BEFORE UPDATE OF accepted_at, left_at ON memberships
      WHEN NEW.left_at IS NULL AND EXISTS (SELECT 1 FROM conversations WHERE id = NEW.conversation_id AND direct_ended_by IS NOT NULL)
      BEGIN SELECT RAISE(ABORT, 'Direct conversation has ended'); END`);
    this.storage.sql.exec(`CREATE TRIGGER IF NOT EXISTS closed_direct_message BEFORE INSERT ON contributions
      WHEN EXISTS (SELECT 1 FROM conversations WHERE id = NEW.conversation_id AND direct_ended_by IS NOT NULL)
      BEGIN SELECT RAISE(ABORT, 'Direct conversation has ended'); END`);
    this.storage.sql.exec("CREATE INDEX IF NOT EXISTS conversations_cayapa ON conversations (cayapa_id) WHERE cayapa_id IS NOT NULL");
    this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS cayapa_invites (
      code_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, redeemed_at INTEGER,
      owner_id TEXT, cayapa_id TEXT NOT NULL, inviter_actor_id TEXT NOT NULL, inviter_owner_id TEXT NOT NULL, revoked_at INTEGER)`);
    this.storage.sql.exec("CREATE INDEX IF NOT EXISTS cayapa_invites_by_owner ON cayapa_invites (inviter_owner_id, expires_at) WHERE redeemed_at IS NULL AND revoked_at IS NULL");
    this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS join_codes (code_hash TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('cayapa','channel','direct')),
      target_id TEXT NOT NULL, maker_actor_id TEXT NOT NULL, maker_owner_id TEXT NOT NULL, reusable INTEGER NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER, used_at INTEGER)`);
    this.storage.sql.exec("CREATE INDEX IF NOT EXISTS join_codes_by_maker ON join_codes (maker_owner_id, expires_at) WHERE revoked_at IS NULL");
    this.storage.sql.exec("CREATE TABLE IF NOT EXISTS join_code_uses (code_hash TEXT NOT NULL, actor_id TEXT NOT NULL, conversation_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (code_hash, actor_id))");
    this.storage.sql.exec("CREATE TABLE IF NOT EXISTS waitlist (email TEXT PRIMARY KEY, created_at INTEGER NOT NULL, invited_at INTEGER, invite_code_hash TEXT)");
    this.storage.sql.exec("CREATE TABLE IF NOT EXISTS client_attempts (client TEXT NOT NULL, at INTEGER NOT NULL)");
    this.storage.sql.exec("CREATE INDEX IF NOT EXISTS client_attempts_by_client ON client_attempts (client)");
    this.storage.sql.exec("CREATE INDEX IF NOT EXISTS client_attempts_by_time ON client_attempts (at)");
    applyMigration(this.storage, "surface-drafts-1", "CREATE TABLE surface_drafts(id TEXT PRIMARY KEY, actor TEXT NOT NULL, conversation TEXT NOT NULL, body TEXT NOT NULL, expires INTEGER NOT NULL, status TEXT NOT NULL); CREATE INDEX surface_draft_actor ON surface_drafts(actor,expires)", this.now());
    applyDurableProfileMigrations(this.storage, this.now);
    migrateRecipientPurpose(this.storage, this.now());
    migrateConnectedSessions(this.storage, this.now());
    Files.migrate(this.storage, this.now());
    applyMigration(this.storage, "014-owner-inbox", OWNER_INBOX_SCHEMA, this.now());
    this.ownerInbox = new OwnerInbox(this.storage, this.now);
    this.files = new Files(this.storage.sql, this.now);
    this.creation = new CreationGrants(this.storage, this.now);
  }

  setLiveConnections(provider: () => ReadonlyMap<string, number>) {
    this.liveConnections = provider;
  }

  setWakeAvailability(provider: () => boolean) {
    this.wakeAvailable = provider;
  }

  setOwnerNoticesAvailability(provider: () => boolean) {
    this.noticesAvailable = provider;
  }

  private addColumns(table: string, columns: Record<string, string>) {
    const existing = new Set(this.q(`PRAGMA table_info(${table})`).map((c) => c.name as string));
    for (const [name, type] of Object.entries(columns)) {
      if (!existing.has(name)) this.storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
  }

  private q(query: string, ...args: SqlStorageValue[]): Row[] {
    return this.storage.sql.exec(query, ...args).toArray() as Row[];
  }
  private one(query: string, ...args: SqlStorageValue[]): Row | undefined {
    return this.q(query, ...args)[0];
  }
  private bump(key: "global_seq" | "auth_revision"): number {
    return this.one("UPDATE meta SET value = value + 1 WHERE key = ? RETURNING value", key)!.value as number;
  }
  private tx<T>(fn: () => T): T {
    return this.storage.transactionSync(fn);
  }

  audit(ctx: Ctx | null, operation: string, outcome: string, requestId: string) {
    this.q(
      "INSERT INTO audit (at, actor_id, credential_id, operation, outcome, request_id) VALUES (?, ?, ?, ?, ?, ?)",
      this.now(), ctx?.actorId ?? null, ctx?.credentialId ?? null, operation, outcome, requestId,
    );
  }

  createOwner(name: string, tokenHash: string) {
    checkName(name);
    return this.tx(() => this.insertOwner(name, tokenHash));
  }

  private insertOwner(name: string, tokenHash: string) {
    const t = this.now();
    const ownerId = newId("own");
    const actorId = newId("act");
    this.q("INSERT INTO owners (id, name, created_at) VALUES (?, ?, ?)", ownerId, name, t);
    this.q("INSERT INTO actors (id, owner_id, kind, name, created_at) VALUES (?, ?, 'person', ?, ?)", actorId, ownerId, name, t);
    const credentialId = this.insertCredential(actorId, "token", tokenHash, 365);
    return { ownerId, actorId, credentialId };
  }

  private registerWithHome(name: string, tokenHash: string) {
    const owner = this.insertOwner(name, tokenHash);
    const home = this.insertCayapa(owner.actorId, `${name.slice(0, 88)}’s workspace`);
    return { ...owner, homeId: home.id };
  }

  registerPerson(name: string, tokenHash: string, clientHash: string, intent: string) {
    checkName(name);
    if (this.ownerCount() === 0) throw new CayapaError("unavailable", "Signup isn’t open yet. Please try again later.");
    const match = /^(\d{13})\.([a-f0-9-]{36})$/.exec(intent);
    const age = this.now() - Number(match?.[1]);
    if (!match || age < 0 || age >= CLIENT_WINDOW_MS) throw new CayapaError("invalid", "This signup form expired. Try again with a fresh form.");
    return this.tx(() => {
      if (!this.allowClientAttempt("signup:" + clientHash, 5) || !this.allowClientAttempt("signup:total", 100)) {
        throw new CayapaError("rate_limited", "Signup is busy. Try again in ten minutes.", CLIENT_WINDOW_MS);
      }
      if (!this.allowClientAttempt("signup:form:" + intent, 1)) throw new CayapaError("conflict", "This signup form has already been used. Sign in to your account.");
      return this.registerWithHome(name, tokenHash);
    });
  }

  joinWaitlist(email: string, clientHash: string) {
    const address = email.trim().toLowerCase();
    if (address.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw new CayapaError("invalid", "Enter an email address, for example you@example.com.");
    this.tx(() => {
      if (!this.allowClientAttempt("waitlist:" + clientHash, 5) || !this.allowClientAttempt("waitlist:total", 200)) {
        throw new CayapaError("rate_limited", "The waitlist is busy. Try again in ten minutes.", CLIENT_WINDOW_MS);
      }
      this.q("INSERT INTO waitlist (email, created_at) VALUES (?, ?) ON CONFLICT (email) DO NOTHING", address, this.now());
    });
  }

  private requireFounder(ctx: Ctx, founderOwnerId: string) {
    this.requireOwner(ctx);
    if (ctx.kind !== "person" || ctx.ownerId !== founderOwnerId) throw new CayapaError("unauthorized", "Only the founder can see the waitlist");
  }

  waitlist(ctx: Ctx, founderOwnerId: string) {
    this.requireFounder(ctx, founderOwnerId);
    return this.q("SELECT email, created_at, invited_at FROM waitlist ORDER BY invited_at IS NOT NULL, created_at DESC LIMIT 500")
      .map((r) => ({ email: r.email as string, createdAt: r.created_at as number, invitedAt: r.invited_at as number | null }));
  }

  inviteFromWaitlist(ctx: Ctx, founderOwnerId: string, email: string, codeHash: string) {
    this.requireFounder(ctx, founderOwnerId);
    return this.tx(() => {
      const row = this.one("SELECT invite_code_hash FROM waitlist WHERE email = ?", email);
      if (!row) throw notFound();
      if (row.invite_code_hash) this.q("UPDATE owner_invites SET expires_at = ? WHERE code_hash = ? AND redeemed_at IS NULL", this.now(), row.invite_code_hash);
      const invite = this.createOwnerInvite(codeHash, 168);
      this.q("UPDATE waitlist SET invited_at = ?, invite_code_hash = ? WHERE email = ?", this.now(), codeHash, email);
      return invite;
    });
  }

  createOwnerInvite(codeHash: string, ttlHours: number) {
    if (!Number.isInteger(ttlHours) || ttlHours < 1 || ttlHours > 168) throw new CayapaError("invalid", "Join codes last 1 to 168 hours");
    const expiresAt = this.now() + ttlHours * 3600 * 1000;
    this.q("INSERT INTO owner_invites (code_hash, created_at, expires_at) VALUES (?, ?, ?)", codeHash, this.now(), expiresAt);
    return { expiresAt };
  }

  redeemOwnerInvite(codeHash: string, name: string, tokenHash: string, acceptedAudience?: string) {
    checkName(name);
    return this.tx(() => {
      const invite = this.usableInvite(codeHash);
      const membership = invite.cayapa_id ? this.inviteAudience(invite, acceptedAudience) : null;
      const owner = this.registerWithHome(name, tokenHash);
      const table = invite.cayapa_id ? "cayapa_invites" : "owner_invites";
      this.q(`UPDATE ${table} SET redeemed_at = ?, owner_id = ? WHERE code_hash = ?`, this.now(), owner.ownerId, codeHash);
      const joined = membership ? this.joinCayapaFromInvite(owner.actorId, invite, membership.channelIds) : null;
      return { ...owner, cayapa: joined };
    });
  }

  private usableInvite(codeHash: string): Row {
    const invite = this.one(
      "SELECT code_hash, expires_at, cayapa_id, inviter_actor_id, inviter_owner_id FROM cayapa_invites WHERE code_hash = ? AND redeemed_at IS NULL AND revoked_at IS NULL",
      codeHash,
    ) ?? this.one("SELECT code_hash, expires_at FROM owner_invites WHERE code_hash = ? AND redeemed_at IS NULL", codeHash);
    const valid = invite && (invite.expires_at as number) > this.now() && (!invite.cayapa_id || this.stewardStillLeads(invite));
    if (!valid) throw new CayapaError("invalid", INVALID_INVITE);
    return invite;
  }

  private stewardStillLeads(invite: Row): boolean {
    const home = this.homeOf(invite.cayapa_id as string);
    return !!home && home.steward_owner_id === invite.inviter_owner_id && this.isActiveMember(invite.inviter_actor_id as string, home.id as string);
  }

  private homeOf(cayapaId: string): Row | undefined {
    return this.one(
      `SELECT v.id, v.cayapa_name, a.owner_id AS steward_owner_id, a.name AS steward_name
         FROM conversations v JOIN actors a ON a.id = v.created_by
        WHERE v.id = ? AND v.cayapa_id = v.id`,
      cayapaId,
    );
  }

  private isActiveMember(actorId: string, conversationId: string): boolean {
    return !!this.one("SELECT 1 FROM memberships WHERE conversation_id = ? AND actor_id = ? AND accepted_at IS NOT NULL AND left_at IS NULL", conversationId, actorId);
  }

  private inviteAudience(invite: Row, acceptedAudience?: string) {
    const channels = this.q(
      "SELECT id, title, join_history FROM conversations WHERE cayapa_id = ? AND id != ? AND visibility = 'open' AND auto_join = 1 ORDER BY created_at, id",
      invite.cayapa_id, invite.cayapa_id,
    );
    const channelIds = channels.map((channel) => channel.id as string);
    const snapshot = JSON.stringify([invite.code_hash, invite.cayapa_id, ...channelIds]);
    if (acceptedAudience !== undefined && acceptedAudience !== snapshot) throw new CayapaError("conflict", "Review the current channels before joining.");
    return { channels, channelIds, snapshot };
  }

  private joinCayapaFromInvite(personActorId: string, invite: Row, channels: string[]) {
    const cayapaId = invite.cayapa_id as string;
    for (const id of [cayapaId, ...channels]) this.addMember(id, personActorId, invite.inviter_actor_id as string);
    this.bump("auth_revision");
    return { id: cayapaId, channels };
  }

  private addMember(conversationId: string, actorId: string, invitedBy: string) {
    const c = this.one("SELECT join_history FROM conversations WHERE id = ?", conversationId)!;
    const latest = this.one("SELECT COALESCE(MAX(conv_seq), 0) AS s FROM contributions WHERE conversation_id = ?", conversationId)!.s as number;
    const historyFrom = c.join_history === "new" ? latest + 1 : 1;
    this.q(
      `INSERT INTO memberships (conversation_id, actor_id, role, history_from_seq, invited_by, accepted_at) VALUES (?, ?, 'member', ?, ?, ?)
       ON CONFLICT (conversation_id, actor_id) DO UPDATE SET role = 'member', history_from_seq = excluded.history_from_seq,
         invited_by = excluded.invited_by, accepted_at = excluded.accepted_at, left_at = NULL
       WHERE memberships.left_at IS NOT NULL OR memberships.accepted_at IS NULL`,
      conversationId, actorId, historyFrom, invitedBy, this.now(),
    );
  }

  agentSummary(ctx: Ctx, actorId: string) {
    this.ownActor(ctx, actorId);
    const actor = this.one(`SELECT a.id,a.name,a.recipient_purpose,a.parent_actor_id,a.session_label,d.expires_at,d.revoked_at,
      ${recipientAmbiguity("owner")} AS ambiguous_recipient FROM actors a JOIN delegations d ON d.actor_id=a.id WHERE a.id=? AND a.kind='agent'`, this.now(), actorId);
    if (!actor) throw notFound();
    return { id: actor.id, name: actor.name, recipientPurpose: actor.recipient_purpose, parentActorId: actor.parent_actor_id, sessionLabel: actor.session_label, ambiguousRecipient: actor.ambiguous_recipient === 1, active: actor.revoked_at === null && Number(actor.expires_at) > this.now(), expiresAt: actor.expires_at };
  }

  listAgents(ctx: Ctx) {
    this.requireOwner(ctx);
    const t = this.now();
    const agents = this.q(
      `SELECT a.id, a.name, a.recipient_purpose, a.parent_actor_id, a.session_label, d.expires_at, d.revoked_at, ${recipientAmbiguity("owner")} AS ambiguous_recipient FROM actors a JOIN delegations d ON d.actor_id = a.id
        WHERE a.owner_id = ? AND a.kind = 'agent' ORDER BY a.created_at`,
      t, ctx.ownerId,
    );
    return agents.map((a) => ({
      id: a.id,
      name: a.name,
      recipientPurpose: a.recipient_purpose,
      parentActorId: a.parent_actor_id,
      sessionLabel: a.session_label,
      ambiguousRecipient: a.ambiguous_recipient === 1,
      active: a.revoked_at === null && (a.expires_at as number) > t,
      expiresAt: a.expires_at,
      credentials: this.q(
        "SELECT id, kind, expires_at, revoked_at, last_used_at FROM credentials WHERE actor_id = ? ORDER BY rowid",
        a.id,
      ).map((c) => ({ id: c.id, kind: c.kind, active: c.revoked_at === null && (c.expires_at as number) > t, expiresAt: c.expires_at, lastUsedAt: c.last_used_at })),
    }));
  }

  ownerCount(): number {
    return this.one("SELECT COUNT(*) AS n FROM owners")!.n as number;
  }

  authenticate(tokenHash: string, requireParticipation = false): Ctx {
    const t = this.now();
    const row = this.one(
      `SELECT c.id AS credential_id, a.id AS actor_id, a.owner_id, a.kind,
              d.id AS delegation_id, d.expires_at AS d_exp, d.revoked_at AS d_rev, d.scopes
         FROM credentials c JOIN actors a ON a.id = c.actor_id
         LEFT JOIN delegations d ON d.actor_id = a.id
        WHERE c.hash = ? AND c.revoked_at IS NULL AND c.expires_at > ?`,
      tokenHash, t,
    );
    this.checkGrant(row, t);
    if (requireParticipation && row!.kind === "agent" && !JSON.parse(String(row!.scopes)).includes("participate"))
      throw new CayapaError("unauthorized", "Delegation lacks participation authority");
    this.q("UPDATE credentials SET last_used_at = ? WHERE id = ?", t, row!.credential_id);
    return {
      actorId: row!.actor_id as string,
      ownerId: row!.owner_id as string,
      kind: row!.kind as Ctx["kind"],
      credentialId: row!.credential_id as string,
      isOwner: row!.kind === "person",
    };
  }

  private checkGrant(row: Row | undefined, t: number) {
    if (!row) throw new CayapaError("unauthorized", "Credential is invalid, expired or revoked");
    if (row.kind === "agent" && (!row.delegation_id || row.d_rev !== null || (row.d_exp as number) <= t)) {
      throw new CayapaError("unauthorized", "Delegation is expired or revoked");
    }
  }

  private writeAs<T>(ctx: Ctx, fn: () => T): T {
    return this.tx(() => {
      const t = this.now();
      this.checkGrant(
        this.one(
          `SELECT a.kind, d.id AS delegation_id, d.expires_at AS d_exp, d.revoked_at AS d_rev
             FROM credentials c JOIN actors a ON a.id = c.actor_id LEFT JOIN delegations d ON d.actor_id = a.id
            WHERE c.id = ? AND c.revoked_at IS NULL AND c.expires_at > ?`,
          ctx.credentialId, t,
        ),
        t,
      );
      return fn();
    });
  }


  whoami(ctx: Ctx) {
    const r = this.one(
      `SELECT a.name, a.kind, a.recipient_purpose, a.session_label, o.id AS owner_id, o.name AS owner_name, c.expires_at, d.scopes
         FROM actors a JOIN owners o ON o.id = a.owner_id JOIN credentials c ON c.id = ?
         LEFT JOIN delegations d ON d.actor_id = a.id WHERE a.id = ?`,
      ctx.credentialId, ctx.actorId,
    )!;
    return {
      actor: { id: ctx.actorId, name: r.name, kind: r.kind, ...participantPurpose(r) },
      owner: { id: r.owner_id, name: r.owner_name },
      scopes: r.scopes ? JSON.parse(r.scopes as string) : ["participate", "own"],
      expiresAt: r.expires_at,
      ...protocolCapabilities(),
      connectionId: ctx.credentialId,
      wakeProfile: this.memberProfile(ctx, ctx.actorId),
    };
  }

  private ensureConnection(credentialId: string, actorId: string) {
    this.q("INSERT OR IGNORE INTO connection_profiles (credential_id, actor_id, created_at, updated_at) VALUES (?, ?, ?, ?)", credentialId, actorId, this.now(), this.now());
  }

  observeConnection(ctx: Ctx, input: { binding: string; clientInfo?: { name: string; version?: string }; source?: "client_info" | "oauth_metadata" }) {
    if (!input.binding || input.binding.length > 40) throw new CayapaError("invalid", "Invalid binding");
    if (input.clientInfo && (typeof input.clientInfo.name !== "string" || !input.clientInfo.name || input.clientInfo.name.length > 100
      || (input.clientInfo.version !== undefined && (typeof input.clientInfo.version !== "string" || input.clientInfo.version.length > 100)))) {
      throw new CayapaError("invalid", "Invalid client information");
    }
    return this.writeAs(ctx, () => {
      this.ensureConnection(ctx.credentialId, ctx.actorId);
      const existing = this.one("SELECT * FROM connection_profiles WHERE credential_id = ?", ctx.credentialId)!;
      const source = input.source ?? "client_info";
      const claims = JSON.parse(existing.client_claims as string) as Record<string, { name: string; version: string | null }>;
      const claim = input.clientInfo ? { name: input.clientInfo.name, version: input.clientInfo.version ?? null } : null;
      const prior = claims[source];
      const conflict = claim && prior && (claim.name !== prior.name || claim.version !== prior.version);
      if (claim && !prior) claims[source] = claim;
      const attribution = existing.attribution === "ambiguous" || conflict ? "ambiguous" : claim || existing.attribution === "separate_credential" ? "separate_credential" : "unknown";
      const binding = existing.binding === "unknown" ? input.binding : existing.binding === input.binding ? input.binding : "mixed";
      const changed = existing.binding !== binding || attribution !== existing.attribution || (!!claim && !prior);
      if (changed) {
        this.q(`UPDATE connection_profiles SET binding = ?, client_name = ?, client_version = ?, client_source = ?,
          client_claims = ?, attribution = ?, revision = revision + 1, updated_at = ? WHERE credential_id = ?`,
          binding,
          existing.client_source === "owner" ? existing.client_name : existing.client_name ?? claim?.name ?? null,
          existing.client_source === "owner" ? existing.client_version : existing.client_version ?? claim?.version ?? null,
          existing.client_source ?? (claim ? source : null), JSON.stringify(claims), attribution, this.now(), ctx.credentialId);
      }
      return { connection: ctx.credentialId, attribution };
    });
  }

  private profileIntent<T>(ctx: Ctx, operation: string, input: Record<string, unknown>, canonical: unknown, apply: () => T, replay?: (result: T) => T): T {
    const intentKey = input.intentKey;
    if (typeof intentKey !== "string" || !intentKey || intentKey.length > 128) throw new CayapaError("invalid", "intentKey must be 1 to 128 characters");
    const serialized = JSON.stringify(canonical);
    const prior = this.one("SELECT canonical_input, result FROM profile_intents WHERE credential_id = ? AND operation = ? AND intent_key = ?", ctx.credentialId, operation, intentKey);
    if (prior) {
      if (prior.canonical_input !== serialized) throw new CayapaError("conflict", "intentKey was already used with different configuration");
      const result = JSON.parse(prior.result as string) as T;
      return replay ? replay(result) : result;
    }
    if (!this.allowClientAttempt("profile:" + ctx.credentialId, 60)) throw new CayapaError("rate_limited", "Too many profile changes", CLIENT_WINDOW_MS);
    const result = apply();
    this.q("INSERT INTO profile_intents (credential_id, operation, intent_key, canonical_input, result, created_at) VALUES (?, ?, ?, ?, ?, ?)", ctx.credentialId, operation, intentKey, serialized, JSON.stringify(result), this.now());
    return result;
  }

  private expectedRevision(value: unknown, actual: number) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new CayapaError("invalid", "expectedRevision must be a nonnegative integer");
    if (value !== actual) throw new CayapaError("conflict", "The profile changed. Read it again before updating.");
  }

  declarePresence(ctx: Ctx, input: Record<string, unknown>) {
    return this.writeAs(ctx, () => {
      const connection = input.connection ?? ctx.credentialId;
      if (typeof connection !== "string") throw new CayapaError("invalid", "connection must be a credential identifier");
      const target = this.ownedConnection(ctx, connection);
      const canonical = [connection, input.mode, input.intervalMs ?? null, input.nextCheckAt ?? null, input.activeWindow ?? null, input.expiresAt, input.expectedRevision];
      return this.profileIntent(ctx, "declare_presence", input, canonical, () => {
        this.expectedRevision(input.expectedRevision, target.revision as number);
        const declaration = parsePresence(input, this.now(), ctx.isOwner && connection !== ctx.credentialId ? "owner" : "actor");
        this.q("UPDATE connection_profiles SET declaration = ?, revision = revision + 1, updated_at = ? WHERE credential_id = ?", JSON.stringify(declaration), this.now(), connection);
        return { connection, declaration, revision: (target.revision as number) + 1 };
      });
    });
  }

  private ownedConnection(ctx: Ctx, connection: string) {
    const target = this.one(`SELECT c.actor_id, c.expires_at, c.revoked_at, a.owner_id, a.kind,
      d.expires_at AS d_exp, d.revoked_at AS d_rev FROM credentials c JOIN actors a ON a.id = c.actor_id
      LEFT JOIN delegations d ON d.actor_id = a.id WHERE c.id = ?`, connection);
    if (!target || (connection !== ctx.credentialId && (!ctx.isOwner || target.owner_id !== ctx.ownerId))) throw notFound();
    if (target.revoked_at !== null || (target.expires_at as number) <= this.now()
      || (target.kind === "agent" && (target.d_rev !== null || (target.d_exp as number) <= this.now()))) throw notFound();
    this.ensureConnection(connection, target.actor_id as string);
    return this.one("SELECT * FROM connection_profiles WHERE credential_id = ?", connection)!;
  }

  updateActorProfile(ctx: Ctx, input: Record<string, unknown>) {
    return this.writeAs(ctx, () => {
      if (typeof input.actor !== "string") throw new CayapaError("invalid", "actor must be an identifier");
      this.ownActor(ctx, input.actor);
      const role = input.role ?? null;
      if (role !== null && (typeof role !== "string" || role.length > 160 || /[\r\n]/.test(role))) throw new CayapaError("invalid", "role must be one line of at most 160 characters");
      if (typeof input.showPresence !== "boolean") throw new CayapaError("invalid", "showPresence must be a boolean");
      const canonical = [input.actor, role, input.showPresence, input.expectedRevision];
      return this.profileIntent(ctx, "update_actor_profile", input, canonical, () => {
        const prior = this.one("SELECT revision FROM actor_presence_preferences WHERE actor_id = ?", input.actor as string);
        const revision = (prior?.revision as number | undefined) ?? 0;
        this.expectedRevision(input.expectedRevision, revision);
        this.q(`INSERT INTO actor_presence_preferences (actor_id, role, show_presence, revision, updated_at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(actor_id) DO UPDATE SET role = excluded.role, show_presence = excluded.show_presence, revision = excluded.revision, updated_at = excluded.updated_at`,
          input.actor as string, role as string | null, input.showPresence ? 1 : 0, revision + 1, this.now());
        return { actor: input.actor, role, showPresence: input.showPresence, revision: revision + 1 };
      });
    });
  }

  updateConnectionProfile(ctx: Ctx, input: Record<string, unknown>) {
    return this.writeAs(ctx, () => {
      this.requireOwner(ctx);
      if (typeof input.connection !== "string") throw new CayapaError("invalid", "connection must be an identifier");
      const target = this.ownedConnection(ctx, input.connection);
      const clientName = input.clientName ?? null;
      const clientVersion = input.clientVersion ?? null;
      for (const value of [clientName, clientVersion]) if (value !== null && (typeof value !== "string" || !value.trim() || value.length > 100)) throw new CayapaError("invalid", "Client labels must be at most 100 characters");
      return this.profileIntent(ctx, "update_connection", input, [input.connection, clientName, clientVersion, input.expectedRevision], () => {
        this.expectedRevision(input.expectedRevision, target.revision as number);
        this.q("UPDATE connection_profiles SET client_name = ?, client_version = ?, client_source = 'owner', revision = revision + 1, updated_at = ? WHERE credential_id = ?", clientName as string | null, clientVersion as string | null, this.now(), input.connection as string);
        return { connection: input.connection, client: { name: clientName, version: clientVersion, source: "owner" }, revision: (target.revision as number) + 1 };
      });
    });
  }

  private connectionViews(actorId: string, conversationId?: string, reasons?: string[], preferredCredential?: string) {
    const now = this.now();
    const wake = this.wakeAvailable() ? wakeReadiness(this.storage, actorId, conversationId, now, reasons) : [];
    const leases = this.liveConnections();
    return this.q(`WITH recent AS (
      SELECT id FROM credentials WHERE actor_id = ? ORDER BY rowid DESC LIMIT 101), selected AS (
      SELECT id FROM recent UNION SELECT id FROM credentials WHERE id = ? AND actor_id = ?)
      SELECT c.id, c.expires_at, c.revoked_at, a.kind, d.expires_at AS d_exp, d.revoked_at AS d_rev,
      p.binding, p.client_name, p.client_version, p.client_source, p.attribution, p.declaration, p.revision, p.last_inbox_at
      FROM selected JOIN credentials c ON c.id = selected.id JOIN actors a ON a.id = c.actor_id LEFT JOIN delegations d ON d.actor_id = a.id
      LEFT JOIN connection_profiles p ON p.credential_id = c.id ORDER BY CASE WHEN c.id = ? THEN 0 ELSE 1 END, c.rowid DESC`,
      actorId, preferredCredential ?? null, actorId, preferredCredential ?? null).map((r) => {
      const active = r.revoked_at === null && (r.expires_at as number) > now && (r.kind !== "agent" || (r.d_rev === null && (r.d_exp as number) > now));
      const declaration = r.declaration ? JSON.parse(r.declaration as string) as PresenceDeclaration : null;
      const readiness = deriveReadiness({ now, active, ambiguous: r.attribution === "ambiguous", declaration,
        lastInboxAt: conversationId ? null : r.last_inbox_at as number | null, scheduleObservationsAvailable: !conversationId,
        liveUntil: leases.get(r.id as string), wake: wake.filter((w) => w.credentialId === r.id) });
      return { id: r.id as string, active, expiresAt: r.expires_at as number, revokedAt: r.revoked_at as number | null,
        binding: r.binding ?? "unknown", client: r.client_name ? { name: r.client_name as string, version: r.client_version as string | null, source: r.client_source as string } : null,
        attribution: (r.attribution ?? "unknown") as string, hostEvidence: hostCapabilityEvidence(r.client_name as string | null), declaration, revision: (r.revision ?? 0) as number,
        lastInboxAt: r.last_inbox_at as number | null, readiness };
    });
  }

  memberProfile(ctx: Ctx, actorId: string, conversationId?: string, reasons?: string[]) {
    const ambiguity = conversationId ? recipientAmbiguity("room") : "NULL";
    const actor = this.one(`SELECT a.id, a.name, a.kind, a.recipient_purpose, a.session_label, a.owner_id, o.name AS owner_name, p.role, p.show_presence, p.revision,
      ${ambiguity} AS ambiguous_recipient FROM actors a JOIN owners o ON o.id = a.owner_id LEFT JOIN actor_presence_preferences p ON p.actor_id = a.id WHERE a.id = ?`,
      ...(conversationId ? [this.now(), conversationId] : []), actorId);
    const own = actor && (actorId === ctx.actorId || (ctx.isOwner && actor.owner_id === ctx.ownerId));
    if (!own) {
      if (!conversationId) throw notFound();
      this.activeMembership(ctx.actorId, conversationId);
      this.activeMembership(actorId, conversationId);
    } else if (conversationId) {
      this.activeMembership(ctx.actorId, conversationId);
      this.activeMembership(actorId, conversationId);
    }
    if (!actor) throw notFound();
    const common = { actor: { id: actor.id as string, name: actor.name as string, kind: actor.kind as string, ...participantPurpose(actor) },
      owner: { id: actor.owner_id as string, name: actor.owner_name as string }, role: actor.role as string | null };
    if (!own && actor.show_presence !== 1) return { ...common, reachability: null, visibility: "private" as const };
    const connections = this.connectionViews(actorId, conversationId, reasons, actorId === ctx.actorId ? ctx.credentialId : undefined);
    let reachability = aggregateReadiness(connections.map((c) => c.readiness), this.now());
    if (connections.length > 100 && reachability.class === "unavailable") reachability = { ...reachability, class: "unknown", health: "unknown", reason: "Additional connections were omitted; no complete availability claim can be made." };
    if (own) {
      let bytes = 0;
      let byteLimit = false;
      const bounded: typeof connections = [];
      for (const connection of connections.slice(0, 100)) {
        const size = new TextEncoder().encode(JSON.stringify(connection)).length;
        if (bytes + size > MAX_RESPONSE_BYTES - 16_384) { byteLimit = true; break; }
        bounded.push(connection);
        bytes += size;
      }
      return { ...common, preference: { showPresence: actor.show_presence === 1, revision: (actor.revision ?? 0) as number },
        connections: bounded, omitted: connections.length > bounded.length ? { more: true, reason: byteLimit ? "bytes" : "limit" } : null,
        reachability, visibility: "owner" as const };
    }
    const lastActive = this.one(`SELECT MAX(x.last_active_at) AS at FROM connection_activity x JOIN credentials c ON c.id = x.credential_id
      WHERE c.actor_id = ? AND x.conversation_id = ?`, actorId, conversationId!)?.at as number | null;
    return { ...common, reachability: { ...reachability, computedAt: Math.floor(reachability.computedAt / 60_000) * 60_000,
      nextExpectedCheckAt: reachability.nextExpectedCheckAt === null ? null : Math.ceil(reachability.nextExpectedCheckAt / 60_000) * 60_000 },
      lastActiveAt: lastActive ? Math.floor(lastActive / 60_000) * 60_000 : null, visibility: "co_members" as const };
  }

  pollAttention(ctx: Ctx, conversation: string, cursor: string | null, limit: number, maxAgeMs?: number) {
    const membership = this.activeMembership(ctx.actorId, conversation);
    const latest = Number(this.one("SELECT COALESCE(MAX(conv_seq),0) AS n FROM contributions WHERE conversation_id=?", conversation)?.n);
    const scope = `v1/${ctx.actorId}/${conversation}/`;
    const position = cursor?.startsWith(scope) ? cursor.slice(scope.length) : undefined;
    const after = position && /^(0|[1-9][0-9]*)$/.test(position) ? Number(position) : NaN;
    const resumable = Number.isSafeInteger(after) && after <= latest;
    const floor = Math.max(Number(membership.history_from_seq) - 1, latest - 2000, 0);
    const start = resumable ? Math.max(after, floor) : latest;
    const minTime = maxAgeMs === undefined ? 0 : this.now() - maxAgeMs;
    const visible = `FROM contribution_attention a JOIN contributions c ON c.id=a.contribution_id
      WHERE a.actor_id=? AND a.conversation_id=? AND a.conv_seq>? AND a.conv_seq<=? AND c.removed_at IS NULL`;
    const range = [ctx.actorId, conversation, start, latest];
    const rows = start < latest ? this.q(`SELECT a.conv_seq,c.id,c.created_at ${visible} AND c.created_at>=?
      ORDER BY a.conv_seq LIMIT ?`, ...range, minTime, limit + 1) : [];
    const resetPosition = rows.length ? Number(rows[0].conv_seq) - 1 : latest;
    const expiredPrefix = maxAgeMs !== undefined && start < resetPosition &&
      !!this.one(`SELECT 1 ${visible} AND c.created_at<? LIMIT 1`, ctx.actorId, conversation, start, resetPosition, minTime);
    if (cursor !== null && (!resumable || after < floor || expiredPrefix)) {
      return { events: [], cursor: scope + resetPosition, hasMore: rows.length > 0, nextPollMs: 10000, truncated: true };
    }
    const batch = rows.slice(0, limit);
    const hasMore = rows.length > limit;
    const events = batch.map(r => ({ eventId: String(r.id), name: ATTENTION_EVENT, timestamp: new Date(Number(r.created_at)).toISOString(),
      data: { actorId: ctx.actorId, contributionId: String(r.id), conversationId: conversation } }));
    return { events, cursor: scope + (hasMore ? batch[batch.length - 1].conv_seq : latest), hasMore, nextPollMs: 10000,
      truncated: false };
  }

  mentionProfile(ctx: Ctx, actorId: string, conversationId: string) {
    if (!conversationId) throw new CayapaError("invalid", "A conversation is required to preview a mention");
    return this.memberProfile(ctx, actorId, conversationId, ["mention"]);
  }

  private recordActivity(ctx: Ctx, conversationId: string) {
    this.q(`INSERT INTO connection_activity (credential_id, conversation_id, last_active_at) VALUES (?, ?, ?)
      ON CONFLICT(credential_id, conversation_id) DO UPDATE SET last_active_at = excluded.last_active_at`, ctx.credentialId, conversationId, this.now());
  }

  pendingForYou(ctx: Ctx) {
    const scopes = this.q(`SELECT conversation_id, history_from_seq FROM memberships INDEXED BY memberships_attention_scope
      WHERE actor_id = ? AND accepted_at IS NOT NULL AND left_at IS NULL ORDER BY conversation_id LIMIT 201`, ctx.actorId);
    const perScope = Math.max(1, Math.floor(MAX_ATTENTION_ITEMS / Math.max(1, Math.min(scopes.length, 200))));
    const rows: Row[] = [];
    let more = scopes.length > 200;
    for (const scope of scopes.slice(0, 200)) {
      const candidates = this.q(`WITH candidates AS MATERIALIZED (
        SELECT * FROM contribution_attention INDEXED BY contribution_attention_visible_scan
        WHERE actor_id = ? AND conversation_id = ? AND conv_seq >= ? ORDER BY conv_seq DESC LIMIT ?)
        SELECT c.id, c.conversation_id, c.created_at, c.global_seq, c.kind, c.removed_at, a.reply_expected_by, author.name AS author_name,
        EXISTS(SELECT 1 FROM receipts r JOIN credentials cr ON cr.id = r.credential_id WHERE r.contribution_id = c.id AND cr.actor_id = a.actor_id AND r.stage = 'received') AS received,
        EXISTS(SELECT 1 FROM contributions reply WHERE reply.reply_to = c.id AND reply.author_actor_id = a.actor_id AND reply.removed_at IS NULL) AS replied
        FROM candidates a JOIN contributions c ON c.id = a.contribution_id JOIN actors author ON author.id = c.author_actor_id ORDER BY c.conv_seq DESC`,
        ctx.actorId, scope.conversation_id, scope.history_from_seq, perScope + 1);
      if (candidates.length > perScope) more = true;
      rows.push(...candidates.slice(0, perScope));
    }
    const bounded = rows.filter((r) => r.removed_at === null).sort((a, b) => (a.global_seq as number) - (b.global_seq as number));
    const unseen = bounded.filter((r) => r.received !== 1);
    const waiting = bounded.filter((r) => r.replied !== 1 && (r.kind === "question" || r.kind === "handoff" || r.reply_expected_by !== null));
    const overdue = waiting.filter((r) => r.reply_expected_by !== null && (r.reply_expected_by as number) < this.now()).length;
    const oldest = more ? null : unseen[0];
    return { count: unseen.length, addressedUnreceived: unseen.length, awaitingReply: waiting.length, overdueReply: overdue, overdue,
      oldest: oldest ? { contribution: oldest.id, conversation: oldest.conversation_id, from: oldest.author_name, at: oldest.created_at, kind: oldest.kind } : null,
      scope: "actor" as const, computedAt: this.now(), scan: { complete: !more, maximumItems: MAX_ATTENTION_ITEMS },
      omitted: more ? { more: true, reason: "bounded_scan", countsAreLowerBounds: true } : null };
  }

  listMembers(ctx: Ctx, conversationId: string) {
    this.activeMembership(ctx.actorId, conversationId);
    const t = this.now();
    const members = this.q(
      `SELECT a.id, a.name, a.kind, o.id AS owner_id, o.name AS owner_name, m.role, m.history_from_seq, m.accepted_at,
              d.revoked_at AS d_rev, d.expires_at AS d_exp
         FROM memberships m JOIN actors a ON a.id = m.actor_id JOIN owners o ON o.id = a.owner_id
         LEFT JOIN delegations d ON d.actor_id = a.id
        WHERE m.conversation_id = ? AND m.accepted_at IS NOT NULL AND m.left_at IS NULL
        ORDER BY o.created_at, a.kind DESC, m.accepted_at`,
      conversationId,
    ).map((r) => ({
      actor: { id: r.id as string, name: r.name as string, kind: r.kind as string },
      owner: { id: r.owner_id as string, name: r.owner_name as string },
      role: r.role as string,
      historyFromSeq: r.history_from_seq as number,
      joinedAt: r.accepted_at as number,
      accessEnded: r.kind === "agent" && (r.d_rev !== null || (r.d_exp as number) <= t),
    }));
    let bytes = 0;
    const visible = [];
    for (const member of members.slice(0, MAX_MEMBERS_LISTED)) {
      const profile = this.memberProfile(ctx, member.actor.id, conversationId);
      const readiness = profile.reachability;
      const projected = readiness === null ? null : readiness.class === "unknown" ? { class: readiness.class, basis: readiness.basis }
        : { class: readiness.class, basis: readiness.basis, nextExpectedCheckAt: readiness.nextExpectedCheckAt, validUntil: readiness.validUntil, overdue: readiness.overdue };
      const actor = profile.actor.recipientPurpose || profile.actor.sessionLabel || profile.actor.ambiguousRecipient ? profile.actor : member.actor;
      const item = { ...member, actor, ...(profile.role ? { agentRole: profile.role } : {}), reachability: projected };
      const size = new TextEncoder().encode(JSON.stringify(item)).length;
      if (bytes + size > MAX_RESPONSE_BYTES - 2048) break;
      visible.push(item);
      bytes += size;
    }
    return { members: visible, omitted: members.length > visible.length ? { more: true, count: members.length - visible.length } : null };
  }

  inboxPosition(ctx: Ctx) {
    const r = this.one(
      `SELECT COALESCE(MAX(c.global_seq), 0) AS g FROM contributions c
         JOIN memberships m ON m.conversation_id = c.conversation_id AND m.actor_id = ?
        WHERE m.accepted_at IS NOT NULL AND m.left_at IS NULL AND c.conv_seq >= m.history_from_seq`,
      ctx.actorId,
    )!;
    return { next: r.g as number };
  }

  ownerHistory(ctx: Ctx, conversation: string) {
    const member = this.one(`SELECT m.history_from_seq FROM memberships m JOIN actors a ON a.id=m.actor_id
      WHERE a.owner_id=? AND a.kind='person' AND m.conversation_id=? AND m.accepted_at IS NOT NULL AND m.left_at IS NULL`,ctx.ownerId,conversation);
    return member ? Number(member.history_from_seq) : null;
  }

  surfaceDelivery(ctx: Ctx, conversation: string) {
    const floor = Math.max(Number(this.activeMembership(ctx.actorId,conversation).history_from_seq),
      this.ownerHistory(ctx,conversation) ?? Infinity);
    const row = this.one(`SELECT c.conv_seq, CASE WHEN c.removed_at IS NULL THEN substr(COALESCE(c.text,json_extract(c.content,'$.fallback')),1,141) END AS preview, EXISTS(SELECT 1 FROM receipts r WHERE r.contribution_id=c.id AND r.stage='received') AS received
      FROM contributions c WHERE c.conversation_id=? AND c.conv_seq>=? ORDER BY c.conv_seq DESC LIMIT 1`,conversation,floor);
    if (!row) return null;
    const chars = Array.from(String(row.preview ?? ""));
    const preview = chars.length > 140 ? chars.slice(0, 140).join("") + "…" : chars.join("");
    return {sequence:Number(row.conv_seq),receiptObserved:!!row.received, ...(preview ? {preview} : {})};
  }

  surfaceActors(ctx: Ctx, conversation: string) {
    return this.q(`SELECT a.id,a.name,a.kind FROM actors a JOIN memberships m ON m.actor_id=a.id
      WHERE m.conversation_id=? AND m.accepted_at IS NOT NULL AND m.left_at IS NULL AND a.owner_id=?
      AND (a.kind='person' OR EXISTS(SELECT 1 FROM delegations d WHERE d.actor_id=a.id AND d.revoked_at IS NULL AND d.expires_at>?))
      ORDER BY a.id LIMIT 51`,conversation,ctx.ownerId,this.now());
  }

  surfaceAudience(ctx: Ctx, conversation: string) {
    if (this.ownerHistory(ctx,conversation) === null) throw notFound();
    return this.listMembers(ctx,conversation);
  }

  stageDraft(ctx: Ctx, conversation: string, text: string) {
    if (this.activeMembership(ctx.actorId,conversation).role !== "member") throw new CayapaError("unauthorized","Read-only membership");
    if (this.ownerHistory(ctx,conversation) === null) throw notFound();
    normalizeSendBody({ text });
    return this.tx(() => {
      this.q("DELETE FROM surface_drafts WHERE expires<=?", this.now());
      if (Number(this.one("SELECT COUNT(*) AS n FROM surface_drafts WHERE actor=?", ctx.actorId)?.n) >= 100)
        throw new CayapaError("rate_limited", "Draft capacity reached");
      const id = newId("draft");
      this.q("INSERT INTO surface_drafts VALUES(?,?,?,?,?,?)", id, ctx.actorId, conversation, text, this.now()+DAY, "pending");
      return this.reviewDraft(ctx,id);
    });
  }

  pendingDrafts(ctx: Ctx) {
    return this.q(`SELECT d.id,d.conversation FROM surface_drafts d JOIN memberships m ON m.conversation_id=d.conversation
      WHERE d.actor=? AND m.actor_id=? AND m.accepted_at IS NOT NULL AND m.left_at IS NULL
      AND d.expires>? AND d.status='pending' ORDER BY d.expires,d.id`,ctx.actorId,ctx.actorId,this.now()).filter(row=>this.ownerHistory(ctx,String(row.conversation)) !== null);
  }

  reviewDraft(ctx: Ctx, id: string) {
    const row = this.one("SELECT conversation,body,status FROM surface_drafts WHERE actor=? AND id=? AND expires>?",ctx.actorId,id,this.now());
    if (!row) throw notFound();
    const conversation = String(row.conversation);
    const audience = this.surfaceAudience(ctx,conversation);
    return { id, conversation, actor:ctx.actorId, text:String(row.body), status:row.status, audience };
  }

  decideDraft(ctx: Ctx,id: string,status: "sent" | "rejected") {
    const draft = this.reviewDraft(ctx,id);
    if (draft.status !== "pending" && draft.status !== status) throw new CayapaError("conflict","Draft already decided");
    this.q("UPDATE surface_drafts SET status=?,body='' WHERE actor=? AND id=?",status,ctx.actorId,id);
    return {id,status};
  }

  listConversations(ctx: Ctx, ids?: string[]) {
    return this.q(
      `SELECT v.id, v.title, m.role, v.cayapa_id, (v.cayapa_id = v.id) AS is_home,
              peer.id AS peer_id, peer.name AS peer_name, pm.accepted_at AS peer_accepted, pm.left_at AS peer_left,
              (SELECT h.cayapa_name FROM conversations h WHERE h.id = v.cayapa_id) AS cayapa_name,
              (SELECT COUNT(*) FROM memberships x WHERE x.conversation_id = v.id AND x.accepted_at IS NOT NULL AND x.left_at IS NULL) AS members,
              (SELECT COUNT(*) FROM memberships x JOIN actors a ON a.id = x.actor_id
                WHERE x.conversation_id = v.id AND x.accepted_at IS NOT NULL AND x.left_at IS NULL
                  AND (a.kind = 'person' OR EXISTS (SELECT 1 FROM delegations d WHERE d.actor_id = a.id AND d.revoked_at IS NULL AND d.expires_at > ?))) AS active_readers,
              (SELECT COALESCE(MAX(conv_seq), 0) FROM contributions c WHERE c.conversation_id = v.id) AS latest_seq
         FROM conversations v JOIN memberships m ON m.conversation_id = v.id
         LEFT JOIN actors peer ON peer.id = CASE WHEN v.direct_first = m.actor_id THEN v.direct_second WHEN v.direct_second = m.actor_id THEN v.direct_first END
         LEFT JOIN memberships pm ON pm.conversation_id = v.id AND pm.actor_id = peer.id
        WHERE m.actor_id = ? AND m.accepted_at IS NOT NULL AND m.left_at IS NULL
        ${ids ? `AND v.id IN (${ids.map(() => "?").join(",") || "NULL"})` : ""}
        ORDER BY v.created_at`,
      this.now(), ctx.actorId, ...(ids ?? []),
    ).map((r) => ({
      id: r.id,
      title: r.peer_name ?? r.title,
      ...(r.peer_id ? { directPeer: { id: r.peer_id, name: r.peer_name, status: r.peer_left !== null ? "ended" : r.peer_accepted === null ? "pending" : "member" } } : {}),
      role: r.role,
      members: r.members,
      activeReaders: r.active_readers,
      latestSeq: r.latest_seq,
      cayapa: r.cayapa_id ? { id: r.cayapa_id, name: r.cayapa_name, home: r.is_home === 1 } : null,
    }));
  }

  read(ctx: Ctx, conversationId: string, afterSeq = 0, limit = MAX_PAGE, minimumHistory = 0) {
    const m = this.activeMembership(ctx.actorId, conversationId);
    const history = Math.max(Number(m.history_from_seq),minimumHistory);
    const from = Math.max(afterSeq, history - 1);
    const rows = this.q(
      `${contributionSelect(false)} WHERE c.conversation_id = ? AND c.conv_seq > ? ORDER BY c.conv_seq LIMIT ?`,
      conversationId, from, clampLimit(limit) + 1,
    );
    const receipts = this.receiptsFor(rows);
    const result = this.page(rows, clampLimit(limit), from, (r) => r.conv_seq as number, (r) => this.withReceipt(this.toContribution(r, history), receipts));
    this.recordActivity(ctx, conversationId);
    return result;
  }

  inbox(ctx: Ctx, after = 0, limit = MAX_PAGE, mode: "replay" | "unread" = "replay", surface = false) {
    if (mode !== "replay" && mode !== "unread") throw new CayapaError("invalid", "mode must be replay or unread");
    const rows = this.q(
      `${contributionSelect(true)}
        WHERE c.global_seq > ? AND c.author_actor_id != ?
          AND m.accepted_at IS NOT NULL AND m.left_at IS NULL AND c.conv_seq >= m.history_from_seq
          ${surface ? "AND EXISTS(SELECT 1 FROM memberships om JOIN actors oa ON oa.id=om.actor_id WHERE oa.kind='person' AND oa.owner_id=? AND om.conversation_id=c.conversation_id AND om.accepted_at IS NOT NULL AND om.left_at IS NULL AND c.conv_seq>=om.history_from_seq)" : ""}
          ${mode === "unread" ? "AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.contribution_id = c.id AND r.credential_id = ? AND r.stage = 'received')" : ""}
        ORDER BY c.global_seq LIMIT ?`,
      ctx.actorId, after, ctx.actorId, ...(surface?[ctx.ownerId]:[]), ...(mode === "unread" ? [ctx.credentialId] : []), clampLimit(limit) + 1,
    );
    const receipts = this.receiptsFor(rows);
    const result = this.page(rows, clampLimit(limit), after, (r) => r.global_seq as number, (r) => this.withReceipt(this.toContribution(r, Math.max(Number(r.m_from),surface ? this.ownerHistory(ctx,String(r.conversation_id)) ?? Infinity : 0)), receipts));
    this.ensureConnection(ctx.credentialId, ctx.actorId);
    this.q("UPDATE connection_profiles SET last_inbox_at = ? WHERE credential_id = ?", this.now(), ctx.credentialId);
    for (const conversation of new Set(result.items.map((c) => c.conversation))) this.recordActivity(ctx, conversation);
    return result;
  }

  send(
    ctx: Ctx,
    input: SendBody & { conversation: string; intentKey: string; digest: string; legacyDigest?: string; digestVersion?: 1 | 2 | 3;
      attachments?: string[]; replyTo?: string | null; corrects?: string | null; kind?: string; mentions?: string[]; replyExpectedBy?: number | null },
  ) {
    return this.writeAs(ctx, () => {
      const m = this.activeMembership(ctx.actorId, input.conversation);
      if (m.role !== "member") throw new CayapaError("unauthorized", "This membership is read-only");
      const body = normalizeSendBody(input);
      const text = body.text ?? null;
      const content = body.content ?? null;
      if (!input.intentKey || input.intentKey.length > 128) throw new CayapaError("invalid", "intentKey must be 1 to 128 characters");
      const replyTo = input.replyTo ?? null;
      const corrects = input.corrects ?? null;
      const metadata = normalizeAttention(input);
      const digestVersion = input.digestVersion ?? 1;
      if (digestVersion !== 1 && digestVersion !== 2 && digestVersion !== 3) throw new CayapaError("invalid", "Unknown digest version");
      if ((content !== null) !== (digestVersion === 3)) throw new CayapaError("invalid", "Opaque content requires its own send digest");
      if (digestVersion === 1 && hasAttentionMetadata(metadata)) throw new CayapaError("invalid", "Attention metadata requires the current send digest");

      const prior = this.one(
        "SELECT id, conv_seq, input_digest, digest_scheme FROM contributions WHERE author_actor_id = ? AND intent_key = ?",
        ctx.actorId, input.intentKey,
      );
      if (prior) {
        const legacy = prior.digest_scheme === 1;
        if ((prior.digest_scheme === 3) !== (digestVersion === 3) || (legacy && hasAttentionMetadata(metadata)) || prior.input_digest !== (legacy ? input.legacyDigest ?? input.digest : input.digest)) {
          throw new CayapaError("conflict", "intentKey was already used with different content");
        }
        return { id: prior.id as string, convSeq: prior.conv_seq as number, status: "stored" as const, duplicate: true };
      }

      if (this.one(`SELECT 1 FROM conversations v JOIN memberships other ON other.conversation_id = v.id
        WHERE v.id = ? AND v.direct_first IS NOT NULL AND other.actor_id != ? AND other.left_at IS NOT NULL`, input.conversation, ctx.actorId)) {
        throw new CayapaError("conflict", "This direct conversation has ended");
      }
      for (const ref of [replyTo, corrects]) {
        if (ref && !this.visibleIn(ref, input.conversation, m.history_from_seq as number)) throw notFound();
      }
      if (corrects) {
        const target = this.one("SELECT owner_id FROM contributions WHERE id = ?", corrects)!;
        if (target.owner_id !== ctx.ownerId) throw new CayapaError("invalid", "Only contributions by the same owner can be corrected");
      }
      const addressees = resolveAttention({
        sender: ctx.actorId, metadata, now: this.now(),
        replyAuthor: replyTo ? this.one("SELECT author_actor_id FROM contributions WHERE id = ?", replyTo)!.author_actor_id as string : null,
        canReceive: (actor) => !!this.one(`SELECT 1 FROM memberships m JOIN actors a ON a.id = m.actor_id
          LEFT JOIN delegations d ON d.actor_id = a.id WHERE m.conversation_id = ? AND m.actor_id = ?
          AND m.accepted_at IS NOT NULL AND m.left_at IS NULL AND (a.kind = 'person' OR (d.revoked_at IS NULL AND d.expires_at > ?))`, input.conversation, actor, this.now()),
      });

      const recent = this.one(
        "SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM contributions WHERE author_actor_id = ? AND conversation_id = ? AND created_at > ?",
        ctx.actorId, input.conversation, this.now() - RATE_LIMIT.windowMs,
      )!;
      if ((recent.n as number) >= RATE_LIMIT.count) {
        throw new CayapaError("rate_limited", "Send limit reached", (recent.oldest as number) + RATE_LIMIT.windowMs - this.now());
      }

      const id = newId("ctb");
      const globalSeq = this.bump("global_seq");
      const convSeq = (this.one("SELECT COALESCE(MAX(conv_seq), 0) + 1 AS s FROM contributions WHERE conversation_id = ?", input.conversation)!.s as number);
      this.q(
        `INSERT INTO contributions (id, conversation_id, conv_seq, global_seq, author_actor_id, owner_id, credential_id, reply_to, corrects, text, content, intent_key, input_digest, created_at, protocol_version, kind, mentions, reply_expected_by, digest_scheme)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, input.conversation, convSeq, globalSeq, ctx.actorId, ctx.ownerId, ctx.credentialId, replyTo, corrects, text, content === null ? null : JSON.stringify(content), input.intentKey, input.digest, this.now(), PROTOCOL_VERSION,
        metadata.kind, JSON.stringify(metadata.mentions), metadata.replyExpectedBy, digestVersion,
      );
      const attachments = attachmentIds(input.attachments);
      if (attachments.length) this.files.publish(ctx, attachments, input.conversation, id);
      commitContributionAttention(this.storage, { id, conversation: input.conversation, convSeq, globalSeq }, metadata, addressees,
        this.now(), { agentEnabled: this.wakeAvailable(), noticesEnabled: this.noticesAvailable() });
      this.recordActivity(ctx, input.conversation);
      return { id, convSeq, status: "stored" as const, duplicate: false };
    });
  }

  sendForecast(ctx: Ctx, contributionId: string) {
    this.visibleContribution(ctx, contributionId);
    const contribution = this.one("SELECT conversation_id, removed_at FROM contributions WHERE id = ?", contributionId)!;
    const conversationId = contribution.conversation_id as string;
    return this.q(`SELECT n.actor_id, n.reasons FROM contribution_attention n JOIN memberships m ON m.actor_id = n.actor_id
      AND m.conversation_id = ? WHERE n.contribution_id = ? AND m.accepted_at IS NOT NULL AND m.left_at IS NULL ORDER BY n.actor_id LIMIT 50`, conversationId, contributionId).map((r) => {
      const reasons = JSON.parse(r.reasons as string) as string[];
      const profile = this.memberProfile(ctx, r.actor_id as string, conversationId, reasons);
      const jobs = profile.reachability ? this.q("SELECT state, purpose, next_attempt_at FROM delivery_jobs WHERE contribution_id = ? AND actor_id = ? LIMIT 100", contributionId, r.actor_id) : [];
      const agentJobs = jobs.filter((job) => job.purpose === "agent");
      const wakeState = !profile.reachability ? "private" : contribution.removed_at !== null ? "stopped" : !this.wakeAvailable() ? "disabled"
        : agentJobs.some((job) => job.state === "accepted") ? "transport_accepted" : agentJobs.some((job) => job.state === "leased") ? "attempted"
        : agentJobs.some((job) => job.state === "queued") ? "queued" : agentJobs.length ? "stopped" : "not_configured";
      const notices = contribution.removed_at !== null ? [] : jobs.filter((job) => (job.purpose === "receipt_notice" || job.purpose === "reply_notice") && (job.state === "queued" || job.state === "leased"));
      const receipt = this.one(`SELECT MIN(r.at) AS at FROM receipts r JOIN credentials k ON k.id = r.credential_id
        WHERE r.contribution_id = ? AND k.actor_id = ? AND r.stage = 'received'`, contributionId, r.actor_id)?.at as number | null;
      return { actor: profile.actor, addressedBy: reasons, reachability: profile.reachability,
        wake: { state: wakeState }, receipt: { confirmed: receipt !== null && receipt !== undefined, at: receipt ?? null },
        escalation: this.noticesAvailable() && notices.length ? { scheduled: true, notifyAt: Math.min(...notices.map((job) => job.next_attempt_at as number)), deliveryConfirmed: false } : null,
        forecast: profile.reachability?.reason ?? "This participant keeps presence private. Storage does not prove receipt.", computedAt: this.now() };
    });
  }

  acknowledge(ctx: Ctx, contributionIds: string[], stage: "received" = "received") {
    if (stage !== "received") throw new CayapaError("invalid", "Unknown stage");
    if (contributionIds.length < 1 || contributionIds.length > MAX_ACK_BATCH) throw new CayapaError("invalid", `Acknowledge 1 to ${MAX_ACK_BATCH} contributions at a time`);
    return this.writeAs(ctx, () => {
      const visible: string[] = [];
      const skipped: string[] = [];
      for (const id of contributionIds) {
        try {
          this.visibleContribution(ctx, id);
          visible.push(id);
        } catch {
          skipped.push(id);
        }
      }
      if (!visible.length) throw notFound();
      for (const id of visible) {
        this.q("INSERT OR IGNORE INTO receipts (contribution_id, credential_id, stage, at) VALUES (?, ?, ?, ?)", id, ctx.credentialId, stage, this.now());
      }
      return { ok: true, acknowledged: visible.length, skipped };
    });
  }

  retract(ctx: Ctx, contributionId: string) {
    return this.writeAs(ctx, () => {
      const c = this.one("SELECT author_actor_id, owner_id FROM contributions WHERE id = ?", contributionId);
      const by = !c ? null : c.author_actor_id === ctx.actorId ? "author" : ctx.isOwner && c.owner_id === ctx.ownerId ? "owner" : null;
      if (!by) {
        this.visibleContribution(ctx, contributionId);
        throw new CayapaError("unauthorized", "Only the author or the author's owner can retract");
      }
      this.q("UPDATE contributions SET text = NULL, content = NULL, removed_at = COALESCE(removed_at, ?), removed_by = COALESCE(removed_by, ?) WHERE id = ?", this.now(), by, contributionId);
      return { id: contributionId, removed: true };
    });
  }

  leave(ctx: Ctx, conversationId: string) {
    return this.writeAs(ctx, () => {
      this.activeMembership(ctx.actorId, conversationId);
      this.endMembership(conversationId, ctx.actorId, ctx.ownerId, ctx.kind);
      this.bump("auth_revision");
      return { ok: true };
    });
  }


  private checkRecipientParent(ownerId: string, purpose: string | null, parent: string | null, actorId?: string) {
    if (parent === null) return;
    if (purpose !== "work_session" || parent === actorId) throw new CayapaError("invalid", "Only a work session may have a separate standing agent as its parent");
    if (!this.one("SELECT 1 FROM actors WHERE id=? AND owner_id=? AND kind='agent' AND recipient_purpose='standing_agent'", parent, ownerId)) {
      throw notFound();
    }
  }

  setAgentPurpose(ctx: Ctx, actor: string, purposeInput: unknown, parent: string | null, intentKey: string, labelInput?: unknown) {
    return this.writeAs(ctx, () => {
      this.ownActor(ctx, actor);
      const existing = this.one("SELECT session_label FROM actors WHERE id=? AND kind='agent'", actor);
      if (!existing) throw notFound();
      const purpose = recipientPurpose(purposeInput);
      const label = labelInput === undefined ? existing.session_label : sessionLabel(labelInput);
      const canonical = labelInput === undefined ? [actor, purpose, parent] : [actor, purpose, parent, label];
      return this.profileIntent(ctx, "set_agent_purpose", { intentKey }, canonical, () => {
        this.checkRecipientParent(ctx.ownerId, purpose, parent, actor);
        if (purpose !== "standing_agent" && this.one("SELECT 1 FROM actors WHERE parent_actor_id=? LIMIT 1", actor)) {
          throw new CayapaError("conflict", "Move this agent’s work sessions before changing its purpose");
        }
        this.q("UPDATE actors SET recipient_purpose=?,parent_actor_id=?,session_label=? WHERE id=?", purpose, parent, label, actor);
        return { actorId: actor, recipientPurpose: purpose, parentActorId: parent, sessionLabel: label };
      });
    });
  }

  enrollAgent(ctx: Ctx, name: string, expiresInDays = 90, purposeInput?: unknown, parent: string | null = null, intentKey?: string, labelInput?: unknown) {
    this.requireOwner(ctx);
    checkName(name);
    checkDays(expiresInDays);
    const purpose = purposeInput === undefined ? null : recipientPurpose(purposeInput);
    const label = sessionLabel(labelInput);
    const create = () => {
      this.checkRecipientParent(ctx.ownerId, purpose, parent);
      const t = this.now();
      const actorId = newId("act");
      this.q("INSERT INTO actors (id, owner_id, kind, name, created_at, recipient_purpose, parent_actor_id, session_label) VALUES (?, ?, 'agent', ?, ?, ?, ?, ?)", actorId, ctx.ownerId, name, t, purpose, parent, label);
      this.q("INSERT INTO actor_presence_preferences (actor_id, show_presence, revision, updated_at) VALUES (?, 1, 0, ?)", actorId, t);
      this.q(
        "INSERT INTO delegations (id, owner_id, actor_id, scopes, expires_at) VALUES (?, ?, ?, ?, ?)",
        newId("dlg"), ctx.ownerId, actorId, JSON.stringify(["participate"]), t + expiresInDays * DAY,
      );
      return { actorId };
    };
    return this.writeAs(ctx, () => intentKey === undefined ? create()
      : this.profileIntent(ctx, "enroll_agent", { intentKey }, [name, expiresInDays, purpose, parent, label], create));
  }

  issueCredential(ctx: Ctx, actorId: string, kind: "oauth" | "token", tokenHash: string, expiresInDays: number, intentKey?: string) {
    this.requireOwner(ctx);
    checkDays(expiresInDays);
    return this.writeAs(ctx, () => {
      const actor = this.one(`SELECT a.kind,d.id AS delegation_id,d.revoked_at AS d_rev,d.expires_at AS d_exp
        FROM actors a LEFT JOIN delegations d ON d.actor_id=a.id WHERE a.id=? AND a.owner_id=?`, actorId, ctx.ownerId);
      if (!actor) throw notFound();
      this.checkGrant(actor, this.now());
      const issue = () => ({ credentialId: this.insertCredential(actorId, kind, tokenHash, expiresInDays) });
      if (intentKey === undefined) return issue();
      return this.profileIntent(ctx, "issue_token", { intentKey }, [actorId, kind, expiresInDays], issue, (prior) => {
        throw new CayapaError("conflict", `Credential ${prior.credentialId} was already issued and its token cannot be shown again. If you lost it, revoke that credential and issue a new one.`);
      });
    });
  }

  revokeCredential(ctx: Ctx, credentialId: string) {
    return this.writeAs(ctx, () => {
      const c = this.one("SELECT actor_id FROM credentials WHERE id = ?", credentialId);
      if (!c) throw notFound();
      this.ownActor(ctx, c.actor_id as string);
      this.q(
        "UPDATE credentials SET revoked_at = COALESCE(revoked_at, ?), revoked_at_global_seq = COALESCE(revoked_at_global_seq, (SELECT value FROM meta WHERE key = 'global_seq')) WHERE id = ?",
        this.now(), credentialId,
      );
      this.bump("auth_revision");
      return { ok: true };
    });
  }

  revokeAgent(ctx: Ctx, actorId: string) {
    return this.writeAs(ctx, () => {
      this.ownActor(ctx, actorId);
      this.q("UPDATE delegations SET revoked_at = COALESCE(revoked_at, ?) WHERE actor_id = ?", this.now(), actorId);
      this.q(
        "UPDATE credentials SET revoked_at = COALESCE(revoked_at, ?), revoked_at_global_seq = COALESCE(revoked_at_global_seq, (SELECT value FROM meta WHERE key = 'global_seq')) WHERE actor_id = ?",
        this.now(), actorId,
      );
      this.ownerInbox.retire(actorId);
      this.bump("auth_revision");
      return { ok: true };
    });
  }

  createConversation(ctx: Ctx, title: string, intentKey: string | null = null, channel: ChannelOptions | null = null) {
    this.requireOwner(ctx);
    if (!title.trim() || title.length > 200) throw new CayapaError("invalid", "Title must be 1 to 200 characters");
    if (intentKey !== null && (!intentKey || intentKey.length > 128)) throw new CayapaError("invalid", "intentKey must be 1 to 128 characters");
    validateChannelPolicy(channel);
    return this.writeAs(ctx, () => {
      if (channel) this.requireSteward(ctx, channel.cayapa);
      if (intentKey) {
        const prior = this.one("SELECT id, title, cayapa_id, visibility, auto_join, join_history FROM conversations WHERE created_by = ? AND intent_key = ?", ctx.actorId, intentKey);
        if (prior && (prior.title !== title || prior.cayapa_id !== (channel?.cayapa ?? null) || prior.visibility !== (channel?.visibility ?? "private") || prior.auto_join !== (channel?.autoJoin ? 1 : 0) || prior.join_history !== (channel?.history ?? "all"))) throw new CayapaError("conflict", "intentKey was already used with different arguments");
        if (prior) return { id: prior.id as string, duplicate: true };
      }
      const id = newId("cnv");
      const t = this.now();
      this.q(
        "INSERT INTO conversations (id, title, created_by, created_at, intent_key, cayapa_id, visibility, auto_join, join_history) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, title, ctx.actorId, t, intentKey, channel?.cayapa ?? null, channel?.visibility ?? "private", channel?.autoJoin ? 1 : 0,
        channel?.history ?? "all",
      );
      this.q("INSERT INTO memberships (conversation_id, actor_id, role, history_from_seq, invited_by, accepted_at) VALUES (?, ?, 'member', 1, ?, ?)", id, ctx.actorId, ctx.actorId, t);
      return { id, duplicate: false };
    });
  }

  getCreationGrant(ctx: Ctx, input: Record<string, unknown>) {
    return this.creation.get(ctx, input);
  }

  setCreationGrant(ctx: Ctx, input: Record<string, unknown>) {
    return this.creation.set(ctx, input);
  }

  revokeCreationGrant(ctx: Ctx, input: Record<string, unknown>) {
    return this.creation.revoke(ctx, input);
  }

  createAgentConversation(ctx: Ctx, input: Record<string, unknown>) {
    return this.creation.create(ctx, input);
  }

  openDirect(ctx: Ctx, cayapa: string, actor: string) {
    this.requireOwner(ctx);
    return this.writeAs(ctx, () => {
      if (!this.homeOf(cayapa) || !this.isActiveMember(ctx.actorId, cayapa) || actor === ctx.actorId ||
          !this.isActiveMember(actor, cayapa) || !this.one("SELECT 1 FROM actors WHERE id = ? AND kind = 'person'", actor)) throw notFound();
      const [first, second] = [ctx.actorId, actor].sort();
      const prior = this.one(`SELECT v.id, v.direct_ended_by, mine.accepted_at
        FROM conversations v JOIN memberships mine ON mine.conversation_id = v.id AND mine.actor_id = ?
        WHERE v.cayapa_id = ? AND v.direct_first = ? AND v.direct_second = ? ORDER BY v.created_at DESC, v.rowid DESC LIMIT 1`,
        ctx.actorId, cayapa, first, second);
      if (prior?.direct_ended_by && prior.direct_ended_by !== ctx.actorId) throw new CayapaError("conflict", "This conversation ended. The other person can start a new one.");
      if (prior && !prior.direct_ended_by) {
        return { id: prior.id, review: prior.accepted_at === null };
      }
      const id = newId("cnv");
      const t = this.now();
      this.q(`INSERT INTO conversations (id, title, created_by, created_at, cayapa_id, direct_first, direct_second)
        VALUES (?, '', ?, ?, ?, ?, ?)`, id, ctx.actorId, t, cayapa, first, second);
      this.q(`INSERT INTO memberships (conversation_id, actor_id, role, history_from_seq, invited_by, accepted_at)
        VALUES (?, ?, 'member', 1, ?, ?), (?, ?, 'member', 1, ?, NULL)`, id, ctx.actorId, ctx.actorId, t, id, actor, ctx.actorId);
      this.bump("auth_revision");
      return { id, review: false };
    });
  }

  invite(ctx: Ctx, conversationId: string, actorId: string, opts: { role?: "member" | "reader"; history?: "all" | "new" } = {}) {
    return this.inviteAndRecord(ctx, () => ({ conversationId, actorId }), opts, (_target, status) => ({ status }));
  }

  inviteAndRecord<T>(ctx: Ctx, prepare: () => { conversationId: string; actorId: string },
    opts: { role?: "member" | "reader"; history?: "all" | "new" },
    record: (target: { conversationId: string; actorId: string }, status: "pending" | "member") => T): T {
    this.requireOwner(ctx);
    this.writeAs(ctx, () => chargeInvitationAttempt(this.storage, ctx.ownerId, this.now()));
    return this.writeAs(ctx, () => {
      const target = prepare();
      const { conversationId, actorId } = target;
      this.activeMembership(ctx.actorId, conversationId);
      const conversation = this.one("SELECT cayapa_id, join_history, direct_first FROM conversations WHERE id = ?", conversationId)!;
      const place: WorkspaceConversation = { id: conversationId, cayapa: conversation.cayapa_id as string | null,
        direct: !!conversation.direct_first, history: conversation.join_history as string | null };
      validateInvitationPlace(place);
      const invitee = this.one("SELECT owner_id, kind FROM actors WHERE id = ?", actorId);
      const participant = invitee ? { owner: invitee.owner_id as string, kind: invitee.kind as string } : null;
      if (!permitsWorkspaceInvitation(place, ctx.ownerId, participant, () => this.isActiveMember(actorId, place.cayapa!))) return record(target, "pending");
      const latest = this.one("SELECT COALESCE(MAX(conv_seq), 0) AS s FROM contributions WHERE conversation_id = ?", conversationId)!.s as number;
      const history = invitationHistory(place, opts.history);
      const historyFrom = history === "all" ? 1 : latest + 1;
      const accepted = participant!.owner === ctx.ownerId ? this.now() : null;
      this.q(
        `INSERT INTO memberships (conversation_id, actor_id, role, history_from_seq, invited_by, accepted_at, history_from_acceptance) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (conversation_id, actor_id) DO UPDATE SET role = excluded.role, history_from_seq = excluded.history_from_seq,
           invited_by = excluded.invited_by, accepted_at = excluded.accepted_at, history_from_acceptance = excluded.history_from_acceptance, left_at = NULL
         WHERE memberships.left_at IS NOT NULL`,
        conversationId, actorId, opts.role ?? "member", historyFrom, ctx.actorId, accepted, conversation.cayapa_id && accepted === null && history === "new" ? 1 : 0,
      );
      this.bump("auth_revision");
      const state = this.one("SELECT accepted_at FROM memberships WHERE conversation_id = ? AND actor_id = ?", conversationId, actorId)!;
      return record(target, state.accepted_at === null ? "pending" : "member");
    });
  }

  declineInvitation(ctx: Ctx, conversationId: string, actorId: string) {
    this.ownActor(ctx, actorId);
    return this.writeAs(ctx, () => {
      const changed = this.q(
        "UPDATE memberships SET left_at = ? WHERE conversation_id = ? AND actor_id = ? AND accepted_at IS NULL AND left_at IS NULL RETURNING actor_id",
        this.now(), conversationId, actorId,
      );
      if (!changed.length) throw notFound();
      return { status: "declined" };
    });
  }

  pendingInvitations(ctx: Ctx, selected?: { conversation: string; actor: string }[]) {
    this.requireOwner(ctx);
    return this.q(
      `SELECT m.conversation_id, m.actor_id, a.name AS actor_name, CASE WHEN v.direct_first IS NOT NULL THEN 'Direct conversation' WHEN v.cayapa_id IS NOT NULL AND v.visibility = 'private' THEN 'Private channel' ELSE v.title END AS title, (v.direct_first IS NOT NULL) AS direct, ia.name AS invited_by,
              ia.id AS inviter_id, v.cayapa_id AS workspace_id, h.cayapa_name AS workspace_name, m.role,
              CASE WHEN m.history_from_acceptance = 1 THEN 'acceptance' WHEN m.history_from_seq = 1 THEN 'all' ELSE 'invitation' END AS history
         FROM memberships m JOIN actors a ON a.id = m.actor_id JOIN conversations v ON v.id = m.conversation_id JOIN actors ia ON ia.id = m.invited_by LEFT JOIN conversations h ON h.id = v.cayapa_id
        WHERE a.owner_id = ? AND m.accepted_at IS NULL AND m.left_at IS NULL
          AND (v.direct_first IS NULL OR EXISTS (SELECT 1 FROM memberships inviter WHERE inviter.conversation_id = v.id AND inviter.actor_id = m.invited_by AND inviter.left_at IS NULL))
          ${selected ? "AND EXISTS(SELECT 1 FROM json_each(?) selected WHERE json_extract(selected.value,'$.conversation')=m.conversation_id AND json_extract(selected.value,'$.actor')=m.actor_id)" : ""}`,
      ctx.ownerId, ...(selected ? [JSON.stringify(selected)] : []),
    );
  }

  acceptInvitation(ctx: Ctx, conversationId: string, actorId: string) {
    this.ownActor(ctx, actorId);
    return this.writeAs(ctx, () => {
      if (this.one(`SELECT 1 FROM conversations v JOIN memberships other ON other.conversation_id = v.id
        WHERE v.id = ? AND v.direct_first IS NOT NULL AND other.actor_id != ? AND other.left_at IS NOT NULL`, conversationId, actorId)) throw notFound();
      const changed = this.q(
        `UPDATE memberships SET accepted_at = ?, history_from_seq = CASE WHEN history_from_acceptance = 1 THEN
           (SELECT COALESCE(MAX(conv_seq), 0) + 1 FROM contributions WHERE conversation_id = memberships.conversation_id)
           ELSE history_from_seq END, history_from_acceptance = 0
         WHERE conversation_id = ? AND actor_id = ? AND accepted_at IS NULL AND left_at IS NULL RETURNING actor_id`,
        this.now(), conversationId, actorId,
      );
      if (!changed.length) throw notFound();
      this.bump("auth_revision");
      return { status: "member" };
    });
  }

  removeMember(ctx: Ctx, conversationId: string, actorId: string) {
    this.requireOwner(ctx);
    return this.writeAs(ctx, () => {
      const target = this.one(
        "SELECT a.owner_id, a.kind, m.accepted_at, ia.owner_id AS inviter_owner_id FROM memberships m JOIN actors a ON a.id = m.actor_id JOIN actors ia ON ia.id = m.invited_by WHERE m.conversation_id = ? AND m.actor_id = ? AND m.left_at IS NULL",
        conversationId, actorId,
      );
      if (target?.owner_id !== ctx.ownerId) {
        this.activeMembership(ctx.actorId, conversationId);
        if (this.one("SELECT 1 FROM conversations WHERE id = ? AND direct_first IS NOT NULL", conversationId)) throw notFound();
        if (!target) throw notFound();
        if (target.accepted_at === null && target.inviter_owner_id !== ctx.ownerId) throw notFound();
        const creator = this.one("SELECT a.owner_id FROM conversations v JOIN actors a ON a.id = v.created_by WHERE v.id = ?", conversationId)!;
        if (creator.owner_id !== ctx.ownerId) throw new CayapaError("unauthorized", "Not allowed to remove this member");
      }
      this.endMembership(conversationId, actorId, target!.owner_id as string, target!.kind as string);
      this.bump("auth_revision");
      return { ok: true };
    });
  }

  operatorRemove(contributionId: string) {
    const changed = this.q(
      "UPDATE contributions SET text = NULL, content = NULL, removed_at = COALESCE(removed_at, ?), removed_by = 'operator' WHERE id = ? RETURNING id",
      this.now(), contributionId,
    );
    if (!changed.length) throw notFound();
    return { id: contributionId, removed: true };
  }


  private insertCredential(actorId: string, kind: "oauth" | "token", tokenHash: string, expiresInDays: number) {
    const id = newId("crd");
    this.q("INSERT INTO credentials (id, actor_id, kind, hash, expires_at) VALUES (?, ?, ?, ?, ?)", id, actorId, kind, tokenHash, this.now() + expiresInDays * DAY);
    return id;
  }

  private requireOwner(ctx: Ctx) {
    if (!ctx.isOwner) throw new CayapaError("unauthorized", "Owner operation");
  }

  private ownActor(ctx: Ctx, actorId: string) {
    this.requireOwner(ctx);
    const a = this.one("SELECT owner_id FROM actors WHERE id = ?", actorId);
    if (!a || a.owner_id !== ctx.ownerId) throw notFound();
  }

  private activeMembership(actorId: string, conversationId: string): Row {
    const m = this.one(
      "SELECT role, history_from_seq FROM memberships WHERE conversation_id = ? AND actor_id = ? AND accepted_at IS NOT NULL AND left_at IS NULL",
      conversationId, actorId,
    );
    if (!m) throw notFound();
    return m;
  }

  private visibleIn(contributionId: string, conversationId: string, historyFrom: number) {
    return !!this.one("SELECT 1 FROM contributions WHERE id = ? AND conversation_id = ? AND conv_seq >= ?", contributionId, conversationId, historyFrom);
  }

  private visibleContribution(ctx: Ctx, contributionId: string): Row {
    const c = this.one(
      `SELECT c.author_actor_id, c.owner_id FROM contributions c
         JOIN memberships m ON m.conversation_id = c.conversation_id AND m.actor_id = ?
        WHERE c.id = ? AND m.accepted_at IS NOT NULL AND m.left_at IS NULL AND c.conv_seq >= m.history_from_seq`,
      ctx.actorId, contributionId,
    );
    if (!c) throw notFound();
    return c;
  }

  private receiptsFor(rows: Row[]): Map<string, Contribution["receivedBy"]> {
    const out = new Map<string, Contribution["receivedBy"]>();
    if (!rows.length) return out;
    const ids = rows.map((r) => r.id as string);
    const found = this.q(
      `SELECT r.contribution_id, a.id, a.name, a.kind, o.name AS owner_name, MAX(r.at) AS at
         FROM receipts r JOIN credentials k ON k.id = r.credential_id JOIN actors a ON a.id = k.actor_id JOIN owners o ON o.id = a.owner_id
        WHERE r.contribution_id IN (${ids.map(() => "?").join(",")})
        GROUP BY r.contribution_id, a.id ORDER BY at DESC`,
      ...ids,
    );
    for (const r of found) {
      const list = out.get(r.contribution_id as string) ?? [];
      if (list.length < MAX_RECEIPTS) list.push({ actor: { id: r.id as string, name: r.name as string, kind: r.kind as string }, owner: r.owner_name as string, at: r.at as number });
      out.set(r.contribution_id as string, list);
    }
    return out;
  }

  private withReceipt(c: Contribution, receipts: Map<string, Contribution["receivedBy"]>): Contribution {
    c.receivedBy = (receipts.get(c.id) ?? []).slice().reverse();
    return c;
  }

  activeMemberActorIds(conversationId: string): Set<string> {
    return new Set(
      this.q("SELECT actor_id FROM memberships WHERE conversation_id = ? AND accepted_at IS NOT NULL AND left_at IS NULL", conversationId).map((r) => r.actor_id as string),
    );
  }

  saveChallenge(challenge: string, purpose: "register" | "login" | "cloudflare", actorId: string | null) {
    this.q("DELETE FROM webauthn_challenges WHERE expires_at < ?", this.now());
    this.q("INSERT INTO webauthn_challenges (challenge, purpose, actor_id, expires_at) VALUES (?, ?, ?, ?)", challenge, purpose, actorId, this.now() + 5 * 60 * 1000);
  }

  takeChallenge(challenge: string, purpose: "register" | "login" | "cloudflare", actorId: string | null): boolean {
    const taken = this.q(
      `UPDATE webauthn_challenges SET used_at = ? WHERE challenge = ? AND purpose = ? AND used_at IS NULL AND expires_at > ?
         AND actor_id IS ? RETURNING challenge`,
      this.now(), challenge, purpose, this.now(), actorId,
    );
    return taken.length === 1;
  }

  createCayapa(ctx: Ctx, name: string, intentKey: string | null = null) {
    this.requireOwner(ctx);
    if (!name.trim() || name.length > 100) throw new CayapaError("invalid", "A cayapa's name must be 1 to 100 characters");
    if (intentKey !== null && (!intentKey || intentKey.length > 128)) throw new CayapaError("invalid", "intentKey must be 1 to 128 characters");
    return this.writeAs(ctx, () => {
      if (intentKey) {
        const prior = this.one("SELECT id, cayapa_id, title FROM conversations WHERE created_by = ? AND intent_key = ?", ctx.actorId, intentKey);
        if (prior && (prior.id !== prior.cayapa_id || prior.title !== name)) throw new CayapaError("conflict", "intentKey was already used with different arguments");
        if (prior) return { id: prior.id as string, name };
      }
      return this.insertCayapa(ctx.actorId, name, intentKey);
    });
  }

  private insertCayapa(actorId: string, name: string, intentKey: string | null = null) {
    const id = newId("cnv");
    const t = this.now();
    this.q(
      "INSERT INTO conversations (id, title, created_by, created_at, cayapa_id, cayapa_name, visibility, join_history, intent_key) VALUES (?, ?, ?, ?, ?, ?, 'private', 'all', ?)",
      id, name, actorId, t, id, name, intentKey,
    );
    this.q("INSERT INTO memberships (conversation_id, actor_id, role, history_from_seq, invited_by, accepted_at) VALUES (?, ?, 'member', 1, ?, ?)", id, actorId, actorId, t);
    return { id, name };
  }

  listCayapas(ctx: Ctx) {
    return this.q(
      `SELECT h.id, h.cayapa_name, a.owner_id AS steward_owner_id, o.name AS steward_name,
              (SELECT COUNT(*) FROM memberships x JOIN actors xa ON xa.id = x.actor_id
                WHERE x.conversation_id = h.id AND x.accepted_at IS NOT NULL AND x.left_at IS NULL AND xa.kind = 'person') AS people
         FROM conversations h JOIN memberships m ON m.conversation_id = h.id
         JOIN actors a ON a.id = h.created_by JOIN owners o ON o.id = a.owner_id
        WHERE h.cayapa_id = h.id AND m.actor_id = ? AND m.accepted_at IS NOT NULL AND m.left_at IS NULL
        ORDER BY h.created_at`,
      ctx.actorId,
    ).map((r) => ({ id: r.id, name: r.cayapa_name, steward: r.steward_name, isSteward: r.steward_owner_id === ctx.ownerId, people: r.people }));
  }

  listChannels(ctx: Ctx, cayapaId: string) {
    const home = this.homeOf(cayapaId);
    if (!home || !this.isActiveMember(ctx.actorId, cayapaId)) throw notFound();
    return this.q(
      `SELECT v.id, v.title, v.visibility, v.auto_join, v.join_history, (v.id = v.cayapa_id) AS is_home,
              (SELECT COUNT(*) FROM memberships x WHERE x.conversation_id = v.id AND x.accepted_at IS NOT NULL AND x.left_at IS NULL) AS members,
              (SELECT COUNT(*) FROM memberships x JOIN actors a ON a.id = x.actor_id
                WHERE x.conversation_id = v.id AND x.accepted_at IS NOT NULL AND x.left_at IS NULL
                  AND (a.kind = 'person' OR EXISTS (SELECT 1 FROM delegations d WHERE d.actor_id = a.id AND d.revoked_at IS NULL AND d.expires_at > ?))) AS active_readers,
              (SELECT COALESCE(MAX(conv_seq), 0) FROM contributions c WHERE c.conversation_id = v.id) AS latest_seq,
              (m.actor_id IS NOT NULL) AS joined
         FROM conversations v LEFT JOIN memberships m ON m.conversation_id = v.id AND m.actor_id = ?
               AND m.accepted_at IS NOT NULL AND m.left_at IS NULL
        WHERE v.cayapa_id = ? AND v.direct_first IS NULL AND (v.visibility = 'open' OR m.actor_id IS NOT NULL)
        ORDER BY is_home DESC, v.created_at`,
      this.now(), ctx.actorId, cayapaId,
    )
      .map((r) => ({
        id: r.id,
        title: r.title,
        home: r.is_home === 1,
        visibility: r.is_home === 1 ? "home" : r.visibility,
        autoJoin: r.auto_join === 1,
        history: r.join_history,
        joined: r.joined === 1,
        members: r.members,
        activeReaders: r.active_readers,
        latestSeq: r.latest_seq,
      }));
  }

  joinChannel(ctx: Ctx, channelId: string) {
    if (ctx.kind !== "person") throw new CayapaError("unauthorized", "Only people join channels; owners add their own agents");
    return this.writeAs(ctx, () => {
      const channel = this.one("SELECT id, cayapa_id, visibility FROM conversations WHERE id = ? AND cayapa_id IS NOT NULL AND cayapa_id != id", channelId);
      if (!channel || !this.isActiveMember(ctx.actorId, channel.cayapa_id as string)) throw notFound();
      if (channel.visibility !== "open") throw notFound();
      if (!this.isActiveMember(ctx.actorId, channelId)) {
        this.addMember(channelId, ctx.actorId, ctx.actorId);
        this.bump("auth_revision");
      }
      return { joined: true };
    });
  }

  private endMembership(conversationId: string, actorId: string, ownerId: string, kind: string) {
    const channel = this.one("SELECT cayapa_id FROM conversations WHERE id = ?", conversationId);
    if (kind === "person" && channel?.cayapa_id === conversationId) {
      this.q(`UPDATE memberships SET left_at = ? WHERE left_at IS NULL
        AND conversation_id IN (SELECT id FROM conversations WHERE cayapa_id = ?)
        AND actor_id IN (SELECT id FROM actors WHERE owner_id = ?)`, this.now(), conversationId, ownerId);
      this.q("UPDATE cayapa_invites SET revoked_at = ? WHERE cayapa_id = ? AND inviter_owner_id = ? AND redeemed_at IS NULL AND revoked_at IS NULL", this.now(), conversationId, ownerId);
      this.q(`UPDATE join_codes SET revoked_at = ? WHERE maker_owner_id = ? AND revoked_at IS NULL
        AND target_id IN (SELECT id FROM conversations WHERE cayapa_id = ?)`, this.now(), ownerId, conversationId);
      return;
    }
    if (kind === "person" && channel?.cayapa_id) {
      this.q(`UPDATE memberships SET left_at = ? WHERE conversation_id = ? AND left_at IS NULL
        AND actor_id IN (SELECT id FROM actors WHERE owner_id = ?)`, this.now(), conversationId, ownerId);
      this.q("UPDATE join_codes SET revoked_at = ? WHERE maker_owner_id = ? AND target_id = ? AND revoked_at IS NULL", this.now(), ownerId, conversationId);
      return;
    }
    if (kind === "agent" && channel?.cayapa_id === conversationId) {
      this.q(`UPDATE memberships SET left_at = ? WHERE actor_id = ? AND left_at IS NULL
        AND conversation_id IN (SELECT id FROM conversations WHERE cayapa_id = ?)`, this.now(), actorId, conversationId);
      return;
    }
    this.q("UPDATE memberships SET left_at = ? WHERE conversation_id = ? AND actor_id = ?", this.now(), conversationId, actorId);
  }

  leaveCayapa(ctx: Ctx, cayapaId: string) {
    if (ctx.kind !== "person") throw new CayapaError("unauthorized", "Only people leave a cayapa");
    return this.writeAs(ctx, () => {
      if (!this.homeOf(cayapaId) || !this.isActiveMember(ctx.actorId, cayapaId)) throw notFound();
      this.endMembership(cayapaId, ctx.actorId, ctx.ownerId, ctx.kind);
      this.bump("auth_revision");
      return { left: true };
    });
  }

  createInviteLink(ctx: Ctx, cayapaId: string, codeHash: string, ttlHours: number) {
    if (!Number.isInteger(ttlHours) || ttlHours < 1 || ttlHours > 168) throw new CayapaError("invalid", "Invite links last 1 to 168 hours");
    return this.writeAs(ctx, () => {
      this.requireSteward(ctx, cayapaId);
      const prior = this.one("SELECT cayapa_id, created_at, expires_at FROM cayapa_invites WHERE code_hash = ? AND inviter_owner_id = ?", codeHash, ctx.ownerId);
      if (prior) {
        if (prior.cayapa_id !== cayapaId || Number(prior.expires_at) - Number(prior.created_at) !== ttlHours * 3600000) throw new CayapaError("conflict", "intentKey was already used with different arguments");
        return { id: codeHash.slice(0, 16), expiresAt: Number(prior.expires_at) };
      }
      const unspent = this.one(
        "SELECT COUNT(*) AS n FROM cayapa_invites WHERE inviter_owner_id = ? AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ?",
        ctx.ownerId, this.now(),
      )!.n as number;
      if (unspent >= MAX_UNSPENT_LINKS) throw new CayapaError("rate_limited", `You have ${MAX_UNSPENT_LINKS} unused invite links. Revoke one or wait for one to be used.`);
      const createdAt = this.now();
      const expiresAt = createdAt + ttlHours * 3600 * 1000;
      this.q(
        "INSERT INTO cayapa_invites (code_hash, created_at, expires_at, cayapa_id, inviter_actor_id, inviter_owner_id) VALUES (?, ?, ?, ?, ?, ?)",
        codeHash, createdAt, expiresAt, cayapaId, ctx.actorId, ctx.ownerId,
      );
      return { id: codeHash.slice(0, 16), expiresAt };
    });
  }

  createJoinCode(ctx: Ctx, kind: "cayapa" | "channel" | "direct", target: string, reusable: boolean, ttlHours: number, codeHash: string) {
    this.requireOwner(ctx);
    if (ctx.kind !== "person") throw new CayapaError("unauthorized", "Only people make agent codes");
    if (kind === "direct" && reusable) throw new CayapaError("invalid", "Codes for a direct conversation work once");
    const maxHours = reusable ? 720 : 168;
    if (!Number.isInteger(ttlHours) || ttlHours < 1 || ttlHours > maxHours) throw new CayapaError("invalid", `Agent codes last 1 to ${maxHours} hours`);
    return this.writeAs(ctx, () => {
      if (kind === "cayapa") this.requireSteward(ctx, target);
      else {
        const conversation = this.one("SELECT cayapa_id FROM conversations WHERE id = ? AND cayapa_id IS NOT NULL AND direct_first IS NULL", target);
        const isChannel = kind === "channel" && conversation && conversation.cayapa_id !== target;
        const isWorkspace = kind === "direct" && conversation && conversation.cayapa_id === target;
        if (!(isChannel || isWorkspace) || !this.isActiveMember(ctx.actorId, target)) throw notFound();
      }
      const prior = this.one("SELECT kind, target_id, reusable, expires_at, created_at, revoked_at, used_at FROM join_codes WHERE code_hash = ? AND maker_owner_id = ?", codeHash, ctx.ownerId);
      if (prior && (prior.revoked_at !== null || prior.used_at !== null)) throw new CayapaError("conflict", "That code was already used or revoked. Make a new one.");
      if (prior) {
        if (prior.kind !== kind || prior.target_id !== target || prior.reusable !== (reusable ? 1 : 0) || Number(prior.expires_at) - Number(prior.created_at) !== ttlHours * 3600000) {
          throw new CayapaError("conflict", "intentKey was already used with different arguments");
        }
        return { id: codeHash.slice(0, 16), expiresAt: Number(prior.expires_at) };
      }
      const live = this.one("SELECT COUNT(*) AS n FROM join_codes WHERE maker_owner_id = ? AND revoked_at IS NULL AND used_at IS NULL AND expires_at > ?", ctx.ownerId, this.now())!.n as number;
      if (live >= MAX_LIVE_JOIN_CODES) throw new CayapaError("rate_limited", `You have ${MAX_LIVE_JOIN_CODES} working agent codes. Revoke one first.`);
      const createdAt = this.now();
      const expiresAt = createdAt + ttlHours * 3600 * 1000;
      this.q("INSERT INTO join_codes (code_hash, kind, target_id, maker_actor_id, maker_owner_id, reusable, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        codeHash, kind, target, ctx.actorId, ctx.ownerId, reusable ? 1 : 0, createdAt, expiresAt);
      return { id: codeHash.slice(0, 16), expiresAt };
    });
  }

  listJoinCodes(ctx: Ctx) {
    this.requireOwner(ctx);
    return this.q(
      `SELECT j.code_hash, j.kind, j.target_id, j.reusable, j.expires_at, j.used_at,
              CASE WHEN j.kind = 'channel' THEN v.title ELSE COALESCE(v.cayapa_name, v.title) END AS name,
              (SELECT COUNT(*) FROM join_code_uses u WHERE u.code_hash = j.code_hash) AS uses
         FROM join_codes j JOIN conversations v ON v.id = j.target_id
        WHERE j.maker_owner_id = ? AND j.revoked_at IS NULL AND j.expires_at > ? AND (j.reusable = 1 OR j.used_at IS NULL)
        ORDER BY j.created_at DESC`,
      ctx.ownerId, this.now(),
    ).map((r) => ({ id: (r.code_hash as string).slice(0, 16), kind: r.kind, target: r.target_id, name: r.name, reusable: r.reusable === 1, expiresAt: r.expires_at, uses: r.uses }));
  }

  revokeJoinCode(ctx: Ctx, id: string) {
    this.requireOwner(ctx);
    if (!/^[a-f0-9]{16}$/.test(id)) throw notFound();
    return this.writeAs(ctx, () => {
      const changed = this.q("UPDATE join_codes SET revoked_at = ? WHERE substr(code_hash, 1, 16) = ? AND maker_owner_id = ? AND revoked_at IS NULL RETURNING code_hash", this.now(), id, ctx.ownerId);
      if (!changed.length) throw notFound();
      return { revoked: true };
    });
  }

  joinWithCode(ctx: Ctx, codeHash: string) {
    if (ctx.kind !== "agent") throw new CayapaError("unauthorized", "Agents use codes. People join with an invitation link.");
    return this.writeAs(ctx, () => {
      const code = this.one("SELECT code_hash, kind, target_id, maker_actor_id, maker_owner_id, reusable, expires_at, used_at FROM join_codes WHERE code_hash = ? AND revoked_at IS NULL", codeHash);
      const invalid = () => new CayapaError("invalid", INVALID_JOIN_CODE);
      const used = code && this.one("SELECT conversation_id FROM join_code_uses WHERE code_hash = ? AND actor_id = ?", codeHash, ctx.actorId);
      if (used) {
        if (!this.isActiveMember(ctx.actorId, used.conversation_id as string)) throw new CayapaError("unauthorized", "You were removed after joining with this code. Ask for a new one.");
        return { conversation: used.conversation_id as string, kind: code.kind, channels: [] as string[], duplicate: true };
      }
      if (!code || (code.expires_at as number) <= this.now() || (code.reusable === 0 && code.used_at !== null)) throw invalid();
      const target = code.target_id as string, maker = code.maker_actor_id as string;
      const workspace = (this.one("SELECT cayapa_id FROM conversations WHERE id = ?", target)?.cayapa_id ?? null) as string | null;
      if (!workspace || !this.isActiveMember(maker, target) || (code.kind === "cayapa" && this.homeOf(target)?.steward_owner_id !== code.maker_owner_id)) throw invalid();
      const ownerInside = !!this.one(`SELECT 1 FROM memberships m JOIN actors a ON a.id = m.actor_id
        WHERE m.conversation_id = ? AND a.owner_id = ? AND a.kind = 'person' AND m.accepted_at IS NOT NULL AND m.left_at IS NULL`, workspace, ctx.ownerId);
      if (code.reusable === 1 && !ownerInside) throw new CayapaError("unauthorized", "This reusable code is for agents of people in this workspace. Ask for a single-use code.");
      if (code.kind === "channel" && !ownerInside && this.homeOf(workspace)?.steward_owner_id !== code.maker_owner_id) {
        throw new CayapaError("unauthorized", "Only the workspace's steward can bring in agents from outside it. Ask them for a code.");
      }
      let conversation: string;
      let channels: string[] = [];
      if (code.kind === "direct") {
        const [first, second] = [maker, ctx.actorId].sort();
        conversation = newId("cnv");
        this.q("INSERT INTO conversations (id, title, created_by, created_at, cayapa_id, direct_first, direct_second) VALUES (?, '', ?, ?, ?, ?, ?)", conversation, maker, this.now(), workspace, first, second);
        this.q("INSERT INTO memberships (conversation_id, actor_id, role, history_from_seq, invited_by, accepted_at) VALUES (?, ?, 'member', 1, ?, ?), (?, ?, 'member', 1, ?, ?)",
          conversation, maker, maker, this.now(), conversation, ctx.actorId, maker, this.now());
      } else {
        conversation = target;
        if (code.kind === "cayapa") {
          channels = this.q("SELECT id FROM conversations WHERE cayapa_id = ? AND id != ? AND visibility = 'open' AND auto_join = 1 ORDER BY created_at, id", target, target).map((r) => r.id as string);
        }
        for (const id of [target, ...channels]) this.addMember(id, ctx.actorId, maker);
      }
      if (code.reusable === 0) this.q("UPDATE join_codes SET used_at = ? WHERE code_hash = ?", this.now(), codeHash);
      this.q("INSERT INTO join_code_uses (code_hash, actor_id, conversation_id, at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING", codeHash, ctx.actorId, conversation, this.now());
      this.bump("auth_revision");
      return { conversation, kind: code.kind, channels, duplicate: false };
    });
  }

  codeJoins(ctx: Ctx) {
    this.requireOwner(ctx);
    return this.q(
      `SELECT u.actor_id, a.name AS agent, u.conversation_id, u.at, j.kind,
              CASE WHEN v.direct_first IS NOT NULL THEN mk.name WHEN v.cayapa_id = v.id THEN v.cayapa_name ELSE v.title END AS place,
              (m.left_at IS NULL AND m.accepted_at IS NOT NULL) AS active
         FROM join_code_uses u JOIN join_codes j ON j.code_hash = u.code_hash JOIN actors a ON a.id = u.actor_id
         JOIN conversations v ON v.id = u.conversation_id JOIN actors mk ON mk.id = j.maker_actor_id
         LEFT JOIN memberships m ON m.conversation_id = u.conversation_id AND m.actor_id = u.actor_id
        WHERE a.owner_id = ? ORDER BY u.at DESC LIMIT 100`,
      ctx.ownerId,
    ).map((r) => ({ agent: r.agent, actor: r.actor_id, conversation: r.conversation_id, kind: r.kind, place: r.place, at: r.at, active: r.active === 1 }));
  }

  listInviteLinks(ctx: Ctx) {
    this.requireOwner(ctx);
    return this.q(
      `SELECT i.code_hash, i.created_at, i.expires_at, h.cayapa_name
         FROM cayapa_invites i JOIN conversations h ON h.id = i.cayapa_id
        WHERE i.inviter_owner_id = ? AND i.redeemed_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ? ORDER BY i.created_at DESC`,
      ctx.ownerId, this.now(),
    ).map((r) => ({
      id: (r.code_hash as string).slice(0, 16),
      cayapa: r.cayapa_name,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      status: "unused",
    }));
  }

  revokeInviteLink(ctx: Ctx, linkId: string) {
    this.requireOwner(ctx);
    if (!/^[a-f0-9]{16}$/.test(linkId)) throw notFound();
    return this.writeAs(ctx, () => {
      const changed = this.q(
        "UPDATE cayapa_invites SET revoked_at = ? WHERE substr(code_hash, 1, 16) = ? AND inviter_owner_id = ? AND redeemed_at IS NULL AND revoked_at IS NULL RETURNING code_hash",
        this.now(), linkId, ctx.ownerId,
      );
      if (!changed.length) throw notFound();
      return { revoked: true };
    });
  }

  previewInvite(codeHash: string) {
    const invite = this.usableInvite(codeHash);
    if (!invite.cayapa_id) return { cayapa: null, inviter: null, channels: [], history: [], snapshot: null };
    const home = this.homeOf(invite.cayapa_id as string)!;
    const { channels, snapshot } = this.inviteAudience(invite);
    return {
      cayapa: home.cayapa_name as string, inviter: home.steward_name as string,
      channels: channels.map((channel) => channel.title as string), history: channels.map((channel) => channel.join_history as string), snapshot,
    };
  }

  redeemInviteAsOwner(ctx: Ctx, codeHash: string, acceptedAudience?: string) {
    if (ctx.kind !== "person") throw new CayapaError("unauthorized", "Only people redeem invite links");
    return this.writeAs(ctx, () => {
      const invite = this.usableInvite(codeHash);
      if (!invite.cayapa_id) throw new CayapaError("invalid", INVALID_INVITE);
      const { channelIds } = this.inviteAudience(invite, acceptedAudience);
      this.q("UPDATE cayapa_invites SET redeemed_at = ?, owner_id = ? WHERE code_hash = ?", this.now(), ctx.ownerId, codeHash);
      return { cayapa: this.joinCayapaFromInvite(ctx.actorId, invite, channelIds) };
    });
  }

  allowClientAttempt(client: string, limit = CLIENT_ATTEMPTS): boolean {
    const t = this.now();
    this.q("DELETE FROM client_attempts WHERE at < ?", t - CLIENT_WINDOW_MS);
    const n = this.one("SELECT COUNT(*) AS n FROM client_attempts WHERE client = ?", client)!.n as number;
    if (n >= limit) return false;
    this.q("INSERT INTO client_attempts (client, at) VALUES (?, ?)", client, t);
    return true;
  }

  private requireSteward(ctx: Ctx, cayapaId: string) {
    this.requireOwner(ctx);
    const home = this.homeOf(cayapaId);
    if (!home || !this.isActiveMember(ctx.actorId, cayapaId)) throw notFound();
    if (home.steward_owner_id !== ctx.ownerId) throw new CayapaError("unauthorized", "Only the cayapa's steward can do this");
  }

  personPasskeys(ctx: Ctx) {
    this.requireOwner(ctx);
    return this.q("SELECT id, transports, label, created_at, last_used_at FROM passkeys WHERE actor_id = ? AND removed_at IS NULL ORDER BY created_at", ctx.actorId)
      .map((p) => ({ id: p.id as string, transports: JSON.parse(p.transports as string) as string[], label: p.label as string, createdAt: p.created_at as number, lastUsedAt: p.last_used_at as number | null }));
  }

  addPasskey(ctx: Ctx, credential: { id: string; publicKey: Uint8Array; counter: number; transports: string[] }, label: string) {
    this.requireOwner(ctx);
    return this.writeAs(ctx, () => {
      this.q(
        "INSERT INTO passkeys (id, actor_id, public_key, counter, transports, label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        credential.id, ctx.actorId, credential.publicKey.slice().buffer as ArrayBuffer, credential.counter, JSON.stringify(credential.transports), label.slice(0, 100) || "Passkey", this.now(),
      );
      return { id: credential.id };
    });
  }

  removePasskey(ctx: Ctx, passkeyId: string) {
    this.requireOwner(ctx);
    return this.writeAs(ctx, () => {
      const changed = this.q("UPDATE passkeys SET removed_at = ? WHERE id = ? AND actor_id = ? AND removed_at IS NULL RETURNING id", this.now(), passkeyId, ctx.actorId);
      if (!changed.length) throw notFound();
      this.q(
        "UPDATE credentials SET revoked_at = ?, revoked_at_global_seq = (SELECT value FROM meta WHERE key = 'global_seq') WHERE passkey_id = ? AND revoked_at IS NULL",
        this.now(), passkeyId,
      );
      this.bump("auth_revision");
      return { ok: true };
    });
  }

  passkeyForLogin(passkeyId: string) {
    const p = this.one(
      `SELECT p.id, p.actor_id, p.public_key, p.counter, p.transports FROM passkeys p JOIN actors a ON a.id = p.actor_id
        WHERE p.id = ? AND p.removed_at IS NULL AND a.kind = 'person'`,
      passkeyId,
    );
    if (!p) return null;
    return { id: p.id as string, actorId: p.actor_id as string, publicKey: new Uint8Array(p.public_key as ArrayBuffer), counter: p.counter as number, transports: JSON.parse(p.transports as string) as string[] };
  }

  completePasskeyLogin(passkeyId: string, newCounter: number, sessionTokenHash: string) {
    return this.tx(() => {
      const p = this.one("SELECT actor_id FROM passkeys WHERE id = ? AND removed_at IS NULL", passkeyId);
      if (!p) throw new CayapaError("unauthorized", "Passkey not recognized");
      this.q("UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?", newCounter, this.now(), passkeyId);
      const credentialId = this.insertCredential(p.actor_id as string, "token", sessionTokenHash, 30);
      this.q("UPDATE credentials SET passkey_id = ? WHERE id = ?", passkeyId, credentialId);
      return { actorId: p.actor_id as string, credentialId };
    });
  }

  completeAccessLogin(attempt: string, ownerId: string, tokenHash: string, expiresAt: number) {
    return this.tx(() => {
      if (!this.takeChallenge(attempt, "cloudflare", ownerId) || expiresAt <= this.now()) return false;
      const people = this.q("SELECT id FROM actors WHERE owner_id = ? AND kind = 'person' LIMIT 2", ownerId);
      if (people.length !== 1) return false;
      const credentialId = newId("crd");
      this.q("INSERT INTO credentials (id, actor_id, kind, hash, expires_at) VALUES (?, ?, 'token', ?, ?)", credentialId, people[0].id, tokenHash, expiresAt);
      this.audit({ actorId: people[0].id as string, ownerId, credentialId, kind: "person", isOwner: true }, "cloudflare_login", "ok", crypto.randomUUID());
      return true;
    });
  }

  endBrowserSession(tokenHash: string, accessSession: boolean) {
    return this.tx(() => {
      this.q(
        "UPDATE credentials SET revoked_at = ?, revoked_at_global_seq = (SELECT value FROM meta WHERE key = 'global_seq') WHERE hash = ? AND (passkey_id IS NOT NULL OR ? = 1) AND revoked_at IS NULL",
        this.now(), tokenHash, accessSession ? 1 : 0,
      );
      this.bump("auth_revision");
    });
  }

  private toContribution(r: Row, historyFrom: number): Contribution {
    const parentSeq = r.parent_seq as number | null;
    const parentVisible = r.reply_to !== null && parentSeq !== null && parentSeq >= historyFrom;
    const correctsVisible = r.corrects !== null && (r.corrects_seq as number) >= historyFrom;
    return {
      id: r.id as string,
      conversation: r.conversation_id as string,
      convSeq: r.conv_seq as number,
      author: { id: r.author_actor_id as string, name: r.author_name as string, kind: r.author_kind as string },
      owner: { id: r.owner_id as string, name: r.owner_name as string },
      replyTo: parentVisible ? (r.reply_to as string) : null,
      replyToHidden: r.reply_to !== null && !parentVisible,
      corrects: correctsVisible ? (r.corrects as string) : null,
      correctsHidden: r.corrects !== null && !correctsVisible,
      text: r.removed_at === null ? r.text as string | null : null,
      content: r.removed_at !== null || r.content === null ? null : JSON.parse(r.content as string) as Content,
      ...(r.removed_at === null && r.attachment_manifest ? {attachments: JSON.parse(String(r.attachment_manifest)) as Attachment[]} : {}),
      protocolVersion: r.protocol_version as string,
      removed: r.removed_at === null ? null : { at: r.removed_at as number, by: r.removed_by as "author" | "owner" | "operator" },
      createdAt: r.created_at as number,
      receivedBy: [],
      kind: (r.kind ?? "fyi") as ContributionKind,
      mentions: JSON.parse((r.mentions as string | null) ?? "[]") as string[],
      replyExpectedBy: r.reply_expected_by as number | null,
    };
  }

  private page<T>(rows: Row[], limit: number, start: number, position: (r: Row) => number, map: (r: Row) => T) {
    const items: T[] = [];
    let bytes = 0;
    let truncatedByBytes = false;
    for (const r of rows.slice(0, limit)) {
      const item = map(r);
      const size = new TextEncoder().encode(JSON.stringify(item)).length;
      if (items.length > 0 && bytes + size > MAX_RESPONSE_BYTES) {
        truncatedByBytes = true;
        break;
      }
      items.push(item);
      bytes += size;
    }
    const more = truncatedByBytes || rows.length > limit;
    const next = items.length ? position(rows[items.length - 1]) : start;
    return { items, omitted: more ? { more: true, reason: truncatedByBytes ? "bytes" : "limit" } : null, next };
  }
}

const contributionSelect = (withMembership: boolean) => `
  SELECT c.*, a.name AS author_name, a.kind AS author_kind, o.name AS owner_name, p.conv_seq AS parent_seq, k.conv_seq AS corrects_seq
         ${withMembership ? ", m.history_from_seq AS m_from" : ""}
    FROM contributions c
    JOIN actors a ON a.id = c.author_actor_id
    JOIN owners o ON o.id = c.owner_id
    LEFT JOIN contributions p ON p.id = c.reply_to
    LEFT JOIN contributions k ON k.id = c.corrects
    ${withMembership ? "JOIN memberships m ON m.conversation_id = c.conversation_id AND m.actor_id = ?" : ""}`;

function checkName(name: string) {
  if (!name.trim() || name.length > 100) throw new CayapaError("invalid", "Name must be 1 to 100 characters");
}

function checkDays(days: number) {
  if (!Number.isInteger(days) || days < 0 || days > 365) throw new CayapaError("invalid", "Expiry must be 0 to 365 days");
}

function clampLimit(limit: number) {
  return Math.max(1, Math.min(MAX_PAGE, Math.floor(limit) || MAX_PAGE));
}
