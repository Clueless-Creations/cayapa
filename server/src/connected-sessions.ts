import { CayapaError } from "./errors";
import { applyMigration } from "./migrations";
import { sessionLabel } from "./recipient-purpose";
import type { Ctx, Store } from "./store";

const DAY = 86_400_000;
const missing = () => new CayapaError("not_found", "This session request is unavailable");
const conflict = (message: string) => new CayapaError("conflict", message);

export function migrateConnectedSessions(storage: DurableObjectStorage, now: number) {
  applyMigration(
    storage,
    "011-session-joins",
    `
CREATE TABLE session_join_requests (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, credential_id TEXT NOT NULL, intent_key TEXT NOT NULL,
  name TEXT NOT NULL, destination TEXT NOT NULL, key_hash TEXT, new_identity INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  dismissed INTEGER NOT NULL DEFAULT 0, joined_actor TEXT, joined_conversation TEXT, UNIQUE(credential_id, intent_key));
CREATE INDEX session_join_owner ON session_join_requests(owner_id, expires_at);
CREATE INDEX session_join_expiry ON session_join_requests(expires_at);
`,
    now,
  );
}

function destination(input: unknown, origin: string) {
  if (typeof input !== "string" || input.length > 512)
    throw new CayapaError("invalid", "Use a channel name or a Cayapa conversation link");
  const value = input.trim();
  if (/^https?:\/\//i.test(value) || value.startsWith("/")) {
    let url: URL;
    try {
      url = new URL(value, origin);
    } catch {
      throw new CayapaError("invalid", "Invalid conversation link");
    }
    const match = /^\/c\/(cnv_[a-f0-9]{32})\/?$/.exec(url.pathname);
    if (!match || url.origin !== new URL(origin).origin || url.username || url.password)
      throw new CayapaError("invalid", "Use a conversation link from this operator");
    return match[1];
  }
  const name = value.replace(/^#/, "");
  if (!name.trim() || name.length > 100 || /[\x00-\x1f\x7f-\x9f]/.test(name))
    throw new CayapaError("invalid", "Use a channel name or a Cayapa conversation link");
  return name;
}

type RequestRow = {
  id: string;
  name: string;
  destination: string;
  key_hash: string | null;
  new_identity: number;
  credential_id: string;
  dismissed: number;
  joined_actor: string | null;
  joined_conversation: string | null;
  expires_at: number;
};
const fields = "id,name,destination,key_hash,new_identity,credential_id,dismissed,joined_actor,joined_conversation,expires_at";

export class ConnectedSessions {
  constructor(
    private storage: DurableObjectStorage,
    private store: Store,
    private now: () => number,
  ) {}

  private destinationFor(actorId: string, selector: string) {
    const byId = /^cnv_[a-f0-9]{32}$/.test(selector);
    const rows = this.storage.sql
      .exec<{ id: string; title: string; workspace: string | null }>(
        `SELECT v.id,v.title,h.cayapa_name AS workspace FROM memberships m JOIN conversations v ON v.id=m.conversation_id LEFT JOIN conversations h ON h.id=v.cayapa_id
      WHERE m.actor_id=? AND m.accepted_at IS NOT NULL AND m.left_at IS NULL AND ${byId ? "v.id=?" : "v.title=? COLLATE NOCASE"} LIMIT 2`,
        actorId,
        selector,
      )
      .toArray();
    if (rows.length > 1) throw conflict("More than one conversation has that name. Use its Cayapa conversation link.");
    return rows[0];
  }

  private joined(row: RequestRow) {
    const active = this.storage.sql
      .exec(
        `SELECT 1 FROM memberships m JOIN delegations d ON d.actor_id=m.actor_id
      WHERE m.actor_id=? AND m.conversation_id=? AND m.accepted_at IS NOT NULL AND m.left_at IS NULL
      AND d.revoked_at IS NULL AND d.expires_at>?`,
        row.joined_actor,
        row.joined_conversation,
        this.now(),
      )
      .toArray().length;
    if (!active) throw conflict("This session no longer has access. An earlier approval cannot restore it.");
    if (
      row.key_hash &&
      !this.storage.sql
        .exec(
          "SELECT 1 FROM credentials WHERE actor_id=? AND hash=? AND revoked_at IS NULL AND expires_at>?",
          row.joined_actor,
          row.key_hash,
          this.now(),
        )
        .toArray().length
    ) {
      throw conflict("This session credential is no longer active. Reconnect the existing work session.");
    }
    return { status: "joined", actorId: row.joined_actor!, conversation: row.joined_conversation! };
  }

  request(ctx: Ctx, args: Record<string, unknown>, origin: string) {
    if (ctx.kind !== "agent") throw new CayapaError("unauthorized", "Connect as an agent to request a session");
    const name = sessionLabel(args.name);
    if (!name) throw new CayapaError("invalid", "Give this work session a name");
    const target = destination(args.conversation, origin);
    const intent = args.intentKey;
    const hash = args.sessionKeyHash ?? null;
    if (
      typeof intent !== "string" ||
      !intent.trim() ||
      intent.length > 128 ||
      (hash !== null && (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)))
    )
      throw new CayapaError("invalid", "Use a stable intentKey and a valid host-generated session key digest");
    const source = this.storage.sql
      .exec<{
        name: string;
        session_label: string | null;
        recipient_purpose: string | null;
      }>("SELECT name,session_label,recipient_purpose FROM actors WHERE id=?", ctx.actorId)
      .one();
    const newIdentity = hash !== null || source.recipient_purpose !== "work_session" || (source.session_label ?? source.name) !== name;
    const now = this.now();
    this.storage.sql.exec(
      "DELETE FROM session_join_requests WHERE credential_id=? AND intent_key=? AND expires_at<=?",
      ctx.credentialId,
      intent,
      now,
    );
    const row = this.storage.sql
      .exec<RequestRow>(`SELECT ${fields} FROM session_join_requests WHERE credential_id=? AND intent_key=?`, ctx.credentialId, intent)
      .toArray()[0];
    if (row && (row.name !== name || row.key_hash !== hash || row.destination !== target))
      throw conflict("This intentKey belongs to a different request");
    if (row && !row.new_identity && newIdentity)
      throw conflict("The work-session name changed. Check whoami before starting a new request.");
    if (row?.dismissed) return { status: "declined", actorId: row.new_identity ? null : ctx.actorId, conversation: target };
    if (row?.joined_actor) {
      const result = this.joined(row);
      if (row.new_identity && !row.key_hash)
        return {
          ...result,
          status: "connection_required",
          conversation: target,
          connectionUrl: new URL("/agents?manage=" + encodeURIComponent(result.actorId), origin).href,
          instructions:
            "Use a connection scoped to this chat. Select the approved work session through Cayapa OAuth and check whoami. If the host shares one connector across chats, use a session-local CLI credential instead.",
        };
      return row.new_identity ? { ...result, conversation: target } : result;
    }
    const needsIdentity = row ? !!row.new_identity : newIdentity;
    const visible = needsIdentity ? undefined : this.destinationFor(ctx.actorId, target);
    let id = row?.id;
    if (!id) {
      if (args.supersedesIntentKey !== undefined) {
        const previous = args.supersedesIntentKey;
        if (typeof previous !== "string" || !previous || previous.length > 128 || previous === intent)
          throw new CayapaError("invalid", "Use a different previous request key");
        const old = this.storage.sql
          .exec<{
            joined_actor: string | null;
            key_hash: string | null;
          }>("SELECT joined_actor,key_hash FROM session_join_requests WHERE credential_id=? AND intent_key=? AND expires_at>?", ctx.credentialId, previous, now)
          .toArray()[0];
        if (old?.joined_actor || (old && old.key_hash !== hash)) throw conflict("The earlier request cannot be replaced by this host");
        this.storage.sql.exec(
          "UPDATE session_join_requests SET dismissed=1,expires_at=MAX(expires_at,?) WHERE credential_id=? AND intent_key=? AND joined_actor IS NULL",
          now + 7 * DAY,
          ctx.credentialId,
          previous,
        );
      }
      this.storage.sql.exec(
        "DELETE FROM session_join_requests WHERE id IN (SELECT id FROM session_join_requests WHERE expires_at<=? ORDER BY expires_at LIMIT 100)",
        now,
      );
      if (
        this.storage.sql
          .exec<{
            n: number;
          }>(
            "SELECT COUNT(*) AS n FROM session_join_requests WHERE owner_id=? AND joined_actor IS NULL AND dismissed=0 AND expires_at>?",
            ctx.ownerId,
            now,
          )
          .one().n >= 20 ||
        !this.store.allowClientAttempt("session-join:" + ctx.ownerId, 30)
      )
        throw new CayapaError("rate_limited", "Too many session requests. Try again later.", 600000);
      id = crypto.randomUUID();
      this.storage.sql.exec(
        `INSERT INTO session_join_requests(id,owner_id,credential_id,intent_key,name,destination,key_hash,new_identity,expires_at)
        VALUES(?,?,?,?,?,?,?,?,?)`,
        id,
        ctx.ownerId,
        ctx.credentialId,
        intent,
        name,
        target,
        hash,
        newIdentity ? 1 : 0,
        now + DAY,
      );
    }
    if (visible) {
      this.complete(id, ctx.actorId, visible.id);
      return { status: "joined", actorId: ctx.actorId, conversation: visible.id };
    }
    return {
      status: "pending",
      actorId: (row ? row.new_identity : newIdentity) ? null : ctx.actorId,
      conversation: target,
      approvalUrl: new URL("/invitations?sessionRequest=" + id, origin).href,
    };
  }

  list(ctx: Ctx) {
    if (!ctx.isOwner) throw missing();
    return this.storage.sql
      .exec<{ id: string; name: string; destination: string }>(
        `SELECT id,name,destination FROM session_join_requests
      WHERE owner_id=? AND expires_at>? AND dismissed=0 AND joined_actor IS NULL ORDER BY expires_at,id LIMIT 20`,
        ctx.ownerId,
        this.now(),
      )
      .toArray();
  }

  decline(ctx: Ctx, id: string) {
    if (
      !ctx.isOwner ||
      !this.storage.sql
        .exec(
          `UPDATE session_join_requests SET dismissed=1 WHERE id=? AND owner_id=?
      AND joined_actor IS NULL AND expires_at>? RETURNING id`,
          id,
          ctx.ownerId,
          this.now(),
        )
        .toArray().length
    )
      throw missing();
    return { status: "declined" };
  }

  review(ctx: Ctx, id: string) {
    const { row, source } = this.forOwner(ctx, id);
    if (row.joined_actor) return { ...this.joined(row), name: row.name, newIdentity: !!row.new_identity };
    const target = this.destinationFor(ctx.actorId, row.destination);
    if (!target) throw missing();
    return {
      status: "pending",
      conversation: target.id,
      title: target.title,
      workspace: target.workspace,
      source: source.session_label ? source.name + " · " + source.session_label : source.name,
      name: row.name,
      newIdentity: !!row.new_identity,
    };
  }

  private forOwner(ctx: Ctx, id: string) {
    if (!ctx.isOwner) throw missing();
    const row = this.storage.sql
      .exec<RequestRow>(
        `SELECT ${fields} FROM session_join_requests WHERE id=? AND owner_id=? AND expires_at>?`,
        id,
        ctx.ownerId,
        this.now(),
      )
      .toArray()[0];
    if (!row || row.dismissed) throw missing();
    return { row, source: this.source(ctx, row) };
  }

  private source(ctx: Ctx, row: RequestRow) {
    const source = this.storage.sql
      .exec<{ actor: string; name: string; session_label: string | null; recipient_purpose: string | null }>(
        `SELECT a.id AS actor,a.name,a.session_label,a.recipient_purpose FROM credentials c
      JOIN actors a ON a.id=c.actor_id JOIN delegations d ON d.actor_id=a.id
      WHERE c.id=? AND a.owner_id=? AND c.revoked_at IS NULL AND d.revoked_at IS NULL AND MIN(c.expires_at,d.expires_at)>?`,
        row.credential_id,
        ctx.ownerId,
        this.now(),
      )
      .toArray()[0];
    if (
      !source ||
      (!row.new_identity && (source.recipient_purpose !== "work_session" || (source.session_label ?? source.name) !== row.name))
    )
      throw missing();
    return source;
  }

  approve(ctx: Ctx, id: string, confirmedConversation: string) {
    const { row, source } = this.forOwner(ctx, id);
    if (row.joined_actor) return this.joined(row);
    return this.store.inviteAndRecord(
      ctx,
      () => {
        const target = this.destinationFor(ctx.actorId, row.destination);
        if (!target || target.id !== confirmedConversation) throw conflict("Review this request again to confirm the destination");
        let actor = source.actor;
        if (row.new_identity) {
          if (row.key_hash && this.storage.sql.exec("SELECT 1 FROM credentials WHERE hash=?", row.key_hash).toArray().length)
            throw conflict("The host needs a fresh session credential");
          const duplicate = this.storage.sql
            .exec(
              `SELECT 1 FROM actors a JOIN delegations d ON d.actor_id=a.id WHERE a.owner_id=?
        AND a.recipient_purpose='work_session' AND lower(a.name)=lower(?) AND a.session_label IS NULL AND d.expires_at>? AND d.revoked_at IS NULL LIMIT 1`,
              ctx.ownerId,
              row.name,
              this.now(),
            )
            .toArray();
          if (duplicate.length) throw conflict("Choose a distinct name for the new work session");
          actor = this.store.enrollAgent(ctx, row.name, 30, "work_session").actorId;
          if (row.key_hash) this.store.issueCredential(ctx, actor, "token", row.key_hash, 30);
        }
        return { conversationId: target.id, actorId: actor };
      },
      { history: "new" },
      ({ conversationId, actorId }, status) => {
        if (status !== "member") throw conflict("This session cannot be admitted by this owner");
        this.complete(id, actorId, conversationId);
        return { status: "joined", actorId, conversation: conversationId };
      },
    );
  }

  private complete(id: string, actorId: string, conversationId: string) {
    this.storage.sql.exec(
      "UPDATE session_join_requests SET joined_actor=?,joined_conversation=?,expires_at=? WHERE id=?",
      actorId,
      conversationId,
      this.now() + 7 * DAY,
      id,
    );
  }
}
