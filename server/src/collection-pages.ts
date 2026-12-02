import { type Ctx } from "./store";
import { CayapaError } from "./errors";
import { applyMigration } from "./migrations";
import type { WakeService } from "./wake";
import { COLLECTIONS, COLLECTION_MAX_ITEMS, COLLECTION_MAX_BYTES, COLLECTION_CURSOR_AGE } from "./collection-contract";
import { activeCreationGrant } from "./creation-storage";
import { participantPurpose, recipientAmbiguity } from "./recipient-purpose";
import { creationInteger } from "./creation-policy";
const CURSOR_MAX_BYTES = 2048;
const CURSOR_CONTEXT = new TextEncoder().encode("cayapa-collection-page-1");

const SCHEMA = `
CREATE TABLE collection_cursor_keys (id INTEGER PRIMARY KEY CHECK(id=1), secret BLOB NOT NULL);
CREATE INDEX actors_collection_page ON actors(owner_id,kind);
CREATE INDEX credentials_collection_page ON credentials(actor_id);
CREATE INDEX memberships_collection_page ON memberships(actor_id);
CREATE INDEX receipts_collection_page ON receipts(contribution_id,stage);
`;

type Row = Record<string, SqlStorageValue>;
type Args = Record<string, unknown>;
type Collection = typeof COLLECTIONS[number];
type Selection = { collection: Collection; actor?: string; conversation?: string; contribution?: string; mode?: "replay" | "unread"; grantRevision?: number };
type Cursor = { scope: string; after: number; through: number; expires: number };
type Candidate = { position: number; item: unknown };
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
const missing = () => new CayapaError("not_found", "Not found");
const invalidCursor = () => new CayapaError("invalid", "Invalid or expired continuation. Restart this collection.");

function identifier(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 128) throw new CayapaError("invalid", "A nonempty identifier of at most 128 characters is required");
  return value;
}

function selection(args: Args): Selection {
  if (!COLLECTIONS.includes(args.collection as Collection)) throw new CayapaError("invalid", "Unsupported collection");
  const selected: Selection = { collection: args.collection as Collection };
  const allowed = new Set(["collection", "cursor", "limit"]);
  if (selected.collection === "creation_targets") {
    allowed.add("grantRevision");
    selected.grantRevision = creationInteger(args.grantRevision, "grantRevision", 1);
  }
  if (["members", "contributions"].includes(selected.collection)) {
    allowed.add("conversation");
    selected.conversation = identifier(args.conversation);
  }
  if (selected.collection === "receipts") {
    allowed.add("contribution");
    selected.contribution = identifier(args.contribution);
  }
  if (selected.collection === "connections" || selected.collection === "subscriptions") {
    allowed.add("actor");
    if (selected.collection === "connections" || args.actor !== undefined) selected.actor = identifier(args.actor);
  }
  if (selected.collection === "inbox") {
    allowed.add("mode");
    if (args.mode !== undefined && args.mode !== "replay" && args.mode !== "unread") throw new CayapaError("invalid", "mode must be replay or unread");
    selected.mode = (args.mode ?? "replay") as "replay" | "unread";
  }
  if (Object.keys(args).some((key) => !allowed.has(key))) throw new CayapaError("invalid", "Unsupported collection field");
  return selected;
}

function encode(value: Uint8Array): string {
  return btoa(String.fromCharCode(...value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decode(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw invalidCursor();
  const padded = value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - value.length % 4) % 4);
  const raw = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  if (encode(raw) !== value) throw invalidCursor();
  return raw;
}

export class CollectionPages {
  private key: Promise<CryptoKey>;

  constructor(private storage: DurableObjectStorage, private wake: WakeService, private now: () => number = Date.now) {
    applyMigration(storage, "007-bounded-collections", SCHEMA, now());
    storage.sql.exec("INSERT OR IGNORE INTO collection_cursor_keys(id,secret) VALUES(1,?)", crypto.getRandomValues(new Uint8Array(32)).buffer);
    const secret = this.q("SELECT secret FROM collection_cursor_keys WHERE id=1")[0].secret as ArrayBuffer;
    this.key = crypto.subtle.importKey("raw", secret, "AES-GCM", false, ["encrypt", "decrypt"]);
  }

  private q(sql: string, ...bindings: SqlStorageValue[]): Row[] {
    return this.storage.sql.exec(sql, ...bindings).toArray();
  }

  private current(ctx: Ctx) {
    const t = this.now();
    const record = this.q(`SELECT a.id,a.owner_id,a.kind,d.expires_at,d.revoked_at FROM credentials c
      JOIN actors a ON a.id=c.actor_id LEFT JOIN delegations d ON d.actor_id=a.id
      WHERE c.id=? AND c.revoked_at IS NULL AND c.expires_at>?`, ctx.credentialId, t)[0];
    if (!record || record.id !== ctx.actorId || record.owner_id !== ctx.ownerId || record.kind !== ctx.kind
      || (record.kind === "agent" && (record.revoked_at !== null || Number(record.expires_at ?? 0) <= t))) {
      throw new CayapaError("unauthorized", "Credential or delegation is no longer active");
    }
  }

  private member(ctx: Ctx, conversation: string): number {
    const row = this.q("SELECT history_from_seq FROM memberships WHERE conversation_id=? AND actor_id=? AND accepted_at IS NOT NULL AND left_at IS NULL", conversation, ctx.actorId)[0];
    if (!row) throw missing();
    return Number(row.history_from_seq);
  }

  private authorize(ctx: Ctx, selected: Selection) {
    this.current(ctx);
    if (selected.collection === "creation_targets") activeCreationGrant(this.storage, ctx, selected.grantRevision!, this.now());
    if (["agents", "invitations"].includes(selected.collection) && ctx.kind !== "person") throw new CayapaError("unauthorized", "Only an owner may read this collection");
    if (selected.conversation) this.member(ctx, selected.conversation);
    if (selected.actor) {
      const actor = this.q("SELECT owner_id FROM actors WHERE id=?", selected.actor)[0];
      if (!actor || actor.owner_id !== ctx.ownerId || (ctx.kind !== "person" && selected.actor !== ctx.actorId)) throw missing();
    }
    if (selected.contribution) {
      const row = this.q("SELECT conversation_id,conv_seq FROM contributions WHERE id=?", selected.contribution)[0];
      if (!row || Number(row.conv_seq) < this.member(ctx, String(row.conversation_id))) throw missing();
    }
  }

  private table(collection: Collection): string {
    return ({ agents: "actors", conversations: "conversations", members: "memberships", invitations: "memberships",
      connections: "credentials", subscriptions: "wake_subscriptions", receipts: "receipts", contributions: "contributions", inbox: "contributions", creation_targets: "actors" })[collection];
  }

  private async unpack(value: unknown, scope: string): Promise<Cursor | null> {
    if (value === undefined || value === null) return null;
    try {
      if (typeof value !== "string" || !value.startsWith("cp1.") || value.length > CURSOR_MAX_BYTES) throw invalidCursor();
      const raw = decode(value.slice(4));
      if (raw.length < 29) throw invalidCursor();
      const decoded = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12), additionalData: CURSOR_CONTEXT }, await this.key, raw.slice(12));
      const cursor = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decoded)) as Cursor;
      if (cursor.scope !== scope || !Number.isSafeInteger(cursor.after) || !Number.isSafeInteger(cursor.through)
        || cursor.after < 0 || cursor.through < cursor.after || !Number.isSafeInteger(cursor.expires) || cursor.expires <= this.now()) throw invalidCursor();
      return cursor;
    } catch {
      throw invalidCursor();
    }
  }

  private async pack(cursor: Cursor): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: CURSOR_CONTEXT }, await this.key, new TextEncoder().encode(JSON.stringify(cursor))));
    const encoded = "cp1." + encode(new Uint8Array([...iv, ...ciphertext]));
    if (encoded.length > CURSOR_MAX_BYTES) throw new CayapaError("internal", "Continuation exceeds its declared bound");
    return encoded;
  }

  async read(ctx: Ctx, args: Args, project?: (items: unknown[]) => unknown[]) {
    const selected = selection(args);
    const limit = args.limit ?? COLLECTION_MAX_ITEMS;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > COLLECTION_MAX_ITEMS) throw new CayapaError("invalid", "limit must be an integer from 1 to 50");
    const scope = JSON.stringify([ctx.actorId, ctx.credentialId, selected]);
    const previous = await this.unpack(args.cursor, scope);
    const result = this.storage.transactionSync(() => {
      this.authorize(ctx, selected);
      const cursor = previous ?? { scope, after: 0, through: Number(this.q(`SELECT COALESCE(MAX(rowid),0) AS n FROM ${this.table(selected.collection)}`)[0].n), expires: this.now() + COLLECTION_CURSOR_AGE };
      const candidates = this.candidates(ctx, selected, cursor.after, cursor.through, limit + 1);
      if (project) {
        const projected = project(candidates.map((candidate) => candidate.item));
        if (projected.length !== candidates.length) throw new CayapaError("internal", "Collection projection changed its membership");
        candidates.forEach((candidate, index) => { candidate.item = projected[index]; });
      }
      const items: unknown[] = [];
      let position = cursor.after;
      let reason = "limit";
      const base = { version: "1", collection: selected.collection,
        ...(["contributions", "inbox"].includes(selected.collection) ? { receiptProjection: "separate" } : {}) };
      for (const candidate of candidates.slice(0, limit)) {
        const budget = { ...base, items: [...items, candidate.item], next: "x".repeat(CURSOR_MAX_BYTES), omitted: { more: true, reason: "bytes" } };
        if (bytes(budget) > COLLECTION_MAX_BYTES) {
          if (!items.length) throw new CayapaError("unavailable", "A retained record exceeds the supported complete projection bound");
          reason = "bytes";
          break;
        }
        items.push(candidate.item);
        position = candidate.position;
      }
      const more = candidates.length > items.length;
      return { base, items, cursor: { ...cursor, after: position }, more, reason };
    });
    const next = result.more ? await this.pack(result.cursor) : null;
    this.current(ctx);
    if (selected.collection === "creation_targets") activeCreationGrant(this.storage, ctx, selected.grantRevision!, this.now());
    const value = { ...result.base, items: result.items, next, omitted: result.more ? { more: true, reason: result.reason } : null };
    if (bytes(value) > COLLECTION_MAX_BYTES) throw new CayapaError("internal", "Collection value exceeds its declared bound");
    return value;
  }

  latest(ctx: Ctx, conversation: string, limit = COLLECTION_MAX_ITEMS) {
    const selected = selection({ collection: "contributions", conversation });
    if (!Number.isInteger(limit) || limit < 1 || limit > COLLECTION_MAX_ITEMS) throw new CayapaError("invalid", "limit must be an integer from 1 to 50");
    return this.storage.transactionSync(() => {
      this.authorize(ctx, selected);
      const through = Number(this.q("SELECT COALESCE(MAX(rowid),0) AS n FROM contributions")[0].n);
      const candidates = this.candidates(ctx, selected, 0, through, limit + 1, true);
      const items: unknown[] = [];
      for (const candidate of candidates.slice(0, limit)) {
        if (bytes({ items: [...items, candidate.item], older: true }) > COLLECTION_MAX_BYTES) {
          if (!items.length) throw new CayapaError("unavailable", "A retained record exceeds the supported complete projection bound");
          break;
        }
        items.push(candidate.item);
      }
      return { items: items.reverse(), older: candidates.length > items.length };
    });
  }

  private candidates(ctx: Ctx, s: Selection, after: number, through: number, limit: number, reverse = false): Candidate[] {
    const t = this.now();
    const position = (r: Row, item: unknown) => ({ position: Number(r.position), item });
    if (s.collection === "creation_targets") return this.q(`SELECT a.rowid AS position,a.id,a.name,d.expires_at FROM actors a
      JOIN delegations d ON d.actor_id=a.id WHERE a.owner_id=? AND a.kind='agent' AND a.id!=? AND d.revoked_at IS NULL AND d.expires_at>?
      AND a.rowid>? AND a.rowid<=? ORDER BY a.rowid LIMIT ?`, ctx.ownerId, ctx.actorId, t, after, through, limit)
      .map((r) => position(r, { id: r.id, name: r.name, owner: ctx.ownerId, expiresAt: r.expires_at }));
    if (s.collection === "agents") return this.q(`SELECT a.rowid AS position,a.id,a.name,a.recipient_purpose,a.parent_actor_id,a.session_label,${recipientAmbiguity("owner")} AS ambiguous_recipient,d.expires_at,d.revoked_at FROM actors a
      JOIN delegations d ON d.actor_id=a.id WHERE a.owner_id=? AND a.kind='agent' AND a.rowid>? AND a.rowid<=? ORDER BY a.rowid LIMIT ?`,
      t, ctx.ownerId, after, through, limit).map((r) => position(r, { id: r.id, name: r.name, recipientPurpose: r.recipient_purpose, parentActorId: r.parent_actor_id, sessionLabel: r.session_label, ambiguousRecipient: r.ambiguous_recipient === 1, active: r.revoked_at === null && Number(r.expires_at) > t, expiresAt: r.expires_at }));
    if (s.collection === "conversations") return this.q(`SELECT v.rowid AS position,v.id,v.title,m.role,
      (SELECT COUNT(*) FROM memberships x WHERE x.conversation_id=v.id AND x.accepted_at IS NOT NULL AND x.left_at IS NULL) AS members,
      (SELECT COUNT(*) FROM memberships x JOIN actors a ON a.id=x.actor_id
        WHERE x.conversation_id=v.id AND x.accepted_at IS NOT NULL AND x.left_at IS NULL
          AND (a.kind='person' OR EXISTS(SELECT 1 FROM delegations d WHERE d.actor_id=a.id AND d.revoked_at IS NULL AND d.expires_at>?))) AS active_readers
      FROM conversations v
      JOIN memberships m ON m.conversation_id=v.id WHERE m.actor_id=? AND m.accepted_at IS NOT NULL AND m.left_at IS NULL
      AND v.rowid>? AND v.rowid<=? ORDER BY v.rowid LIMIT ?`, t, ctx.actorId, after, through, limit)
      .map((r) => position(r, { id: r.id, title: r.title, role: r.role, members: r.members, activeReaders: r.active_readers }));
    if (s.collection === "members") return this.q(`SELECT m.rowid AS position,a.id,a.name,a.kind,a.recipient_purpose,a.session_label,${recipientAmbiguity("room")} AS ambiguous_recipient,o.id AS owner_id,o.name AS owner_name,
      m.role,m.history_from_seq,m.accepted_at,d.expires_at,d.revoked_at FROM memberships m JOIN actors a ON a.id=m.actor_id
      JOIN owners o ON o.id=a.owner_id LEFT JOIN delegations d ON d.actor_id=a.id WHERE m.conversation_id=? AND m.accepted_at IS NOT NULL
      AND m.left_at IS NULL AND m.rowid>? AND m.rowid<=? ORDER BY m.rowid LIMIT ?`, t, s.conversation!, s.conversation!, after, through, limit).map((r) => position(r, {
        actor: { id: r.id, name: r.name, kind: r.kind, ...participantPurpose(r) }, owner: { id: r.owner_id, name: r.owner_name }, role: r.role,
        historyFromSeq: r.history_from_seq, joinedAt: r.accepted_at, accessEnded: r.kind === "agent" && (r.revoked_at !== null || Number(r.expires_at) <= t),
      }));
    if (s.collection === "invitations") return this.q(`SELECT m.rowid AS position,m.conversation_id,a.id,a.name,ia.id AS inviter_id,ia.name AS inviter_name,
      CASE WHEN v.direct_first IS NOT NULL THEN 'Direct conversation' WHEN v.cayapa_id IS NOT NULL AND v.visibility='private' THEN 'Private channel' ELSE v.title END AS title,
      m.role,CASE WHEN m.history_from_acceptance=1 THEN 'acceptance' WHEN m.history_from_seq=1 THEN 'all' ELSE 'invitation' END AS history
      FROM memberships m JOIN actors a ON a.id=m.actor_id JOIN conversations v ON v.id=m.conversation_id JOIN actors ia ON ia.id=m.invited_by
      WHERE a.owner_id=? AND m.accepted_at IS NULL AND m.left_at IS NULL AND m.rowid>? AND m.rowid<=?
      AND (v.direct_first IS NULL OR EXISTS(SELECT 1 FROM memberships inviter WHERE inviter.conversation_id=v.id AND inviter.actor_id=m.invited_by AND inviter.left_at IS NULL))
      ORDER BY m.rowid LIMIT ?`, ctx.ownerId, after, through, limit).map((r) => position(r, {
        conversation: r.conversation_id, actor: { id: r.id, name: r.name }, inviter: { id: r.inviter_id, name: r.inviter_name }, title: r.title, role: r.role, history: r.history,
      }));
    if (s.collection === "connections") return this.q(`SELECT c.rowid AS position,c.id,c.kind,c.expires_at,c.revoked_at,c.last_used_at,a.kind AS actor_kind,
      d.expires_at AS delegation_expires,d.revoked_at AS delegation_revoked,p.binding,p.client_name,p.client_version,p.client_source,p.attribution,p.declaration,p.revision,p.last_inbox_at
      FROM credentials c JOIN actors a ON a.id=c.actor_id LEFT JOIN delegations d ON d.actor_id=a.id LEFT JOIN connection_profiles p ON p.credential_id=c.id
      WHERE c.actor_id=? AND c.rowid>? AND c.rowid<=? ORDER BY c.rowid LIMIT ?`, s.actor!, after, through, limit).map((r) => position(r, {
        id: r.id, kind: r.kind, active: r.revoked_at === null && Number(r.expires_at) > t && (r.actor_kind !== "agent" || (r.delegation_revoked === null && Number(r.delegation_expires) > t)),
        expiresAt: r.expires_at, revokedAt: r.revoked_at, lastUsedAt: r.last_used_at, binding: r.binding ?? "unknown",
        client: r.client_name ? { name: r.client_name, version: r.client_version, source: r.client_source } : null,
        attribution: r.attribution ?? "unknown", declaration: r.declaration ? JSON.parse(String(r.declaration)) : null, revision: r.revision ?? 0, lastInboxAt: r.last_inbox_at,
      }));
    if (s.collection === "subscriptions") return this.q(`SELECT rowid AS position,* FROM wake_subscriptions WHERE owner_id=?
      AND (? IS NULL OR actor_id=?) AND (?=1 OR connection_id=?) AND rowid>? AND rowid<=? ORDER BY rowid LIMIT ?`,
      ctx.ownerId, s.actor ?? null, s.actor ?? null, ctx.kind === "person" ? 1 : 0, ctx.credentialId, after, through, limit)
      .map((r) => position(r, this.wake.collectionView(ctx, r)));
    if (s.collection === "receipts") return this.q(`WITH claims AS (
      SELECT cr.actor_id,MIN(r.rowid) AS position,MAX(r.at) AS at FROM receipts r JOIN credentials cr ON cr.id=r.credential_id
      WHERE r.contribution_id=? AND r.stage='received' AND r.rowid<=? GROUP BY cr.actor_id)
      SELECT claims.position,claims.at,a.id,a.name,a.kind,o.id AS owner_id,o.name AS owner_name FROM claims JOIN actors a ON a.id=claims.actor_id
      JOIN owners o ON o.id=a.owner_id WHERE claims.position>? ORDER BY claims.position LIMIT ?`, s.contribution!, through, after, limit).map((r) => position(r, {
        actor: { id: r.id, name: r.name, kind: r.kind }, owner: { id: r.owner_id, name: r.owner_name }, at: r.at,
      }));
    const isInbox = s.collection === "inbox";
    return this.q(`SELECT c.rowid AS position,c.*,a.name AS author_name,a.kind AS author_kind,o.name AS owner_name,
      parent.conv_seq AS parent_seq,corrected.conv_seq AS corrects_seq,m.history_from_seq FROM contributions c
      JOIN memberships m ON m.conversation_id=c.conversation_id AND m.actor_id=? JOIN actors a ON a.id=c.author_actor_id
      JOIN owners o ON o.id=c.owner_id LEFT JOIN contributions parent ON parent.id=c.reply_to LEFT JOIN contributions corrected ON corrected.id=c.corrects
      WHERE m.accepted_at IS NOT NULL AND m.left_at IS NULL AND c.conv_seq>=m.history_from_seq AND c.rowid>? AND c.rowid<=?
      ${isInbox ? "AND c.author_actor_id!=?" : "AND c.conversation_id=?"}
      ${s.mode === "unread" ? "AND NOT EXISTS(SELECT 1 FROM receipts received WHERE received.contribution_id=c.id AND received.credential_id=? AND received.stage='received')" : ""}
      ORDER BY c.rowid ${reverse ? "DESC" : "ASC"} LIMIT ?`, ctx.actorId, after, through, isInbox ? ctx.actorId : s.conversation!, ...(s.mode === "unread" ? [ctx.credentialId] : []), limit)
      .map((r) => position(r, {
        id: r.id, conversation: r.conversation_id, convSeq: r.conv_seq,
        author: { id: r.author_actor_id, name: r.author_name, kind: r.author_kind }, owner: { id: r.owner_id, name: r.owner_name },
        replyTo: r.reply_to !== null && r.parent_seq !== null && Number(r.parent_seq) >= Number(r.history_from_seq) ? r.reply_to : null,
        replyToHidden: r.reply_to !== null && (r.parent_seq === null || Number(r.parent_seq) < Number(r.history_from_seq)),
        corrects: r.corrects !== null && r.corrects_seq !== null && Number(r.corrects_seq) >= Number(r.history_from_seq) ? r.corrects : null,
        correctsHidden: r.corrects !== null && (r.corrects_seq === null || Number(r.corrects_seq) < Number(r.history_from_seq)),
        text: r.removed_at === null ? r.text : null, content: r.removed_at === null && r.content ? JSON.parse(String(r.content)) : null,
        ...(r.removed_at === null && r.attachment_manifest ? {attachments: JSON.parse(String(r.attachment_manifest))} : {}),
        protocolVersion: r.protocol_version, removed: r.removed_at === null ? null : { at: r.removed_at, by: r.removed_by }, createdAt: r.created_at,
        kind: r.kind ?? "fyi", mentions: JSON.parse(String(r.mentions ?? "[]")), replyExpectedBy: r.reply_expected_by,
      }));
  }
}
