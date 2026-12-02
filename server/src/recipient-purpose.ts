import { CayapaError } from "./errors";
import { applyMigration } from "./migrations";

type RecipientPurpose = "standing_agent" | "work_session";

export function recipientPurpose(value: unknown): RecipientPurpose {
  if (value !== "standing_agent" && value !== "work_session") {
    throw new CayapaError("invalid", "Choose standing_agent or work_session");
  }
  return value;
}

export function sessionLabel(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(value) || value.trim().length > 80) {
    throw new CayapaError("invalid", "Session label must be one line of at most 80 characters");
  }
  return value.trim() || null;
}

export function participantPurpose(row: Record<string, SqlStorageValue>): { recipientPurpose?: RecipientPurpose | null; sessionLabel?: string | null; ambiguousRecipient?: boolean } {
  return row.kind === "agent" ? { recipientPurpose: row.recipient_purpose as RecipientPurpose | null, sessionLabel: row.session_label as string | null,
    ...(row.ambiguous_recipient != null ? { ambiguousRecipient: row.ambiguous_recipient === 1 } : {}) } : {};
}

export function recipientAmbiguity(scope: "owner" | "room") {
  const room = scope === "room" ? `AND EXISTS (SELECT 1 FROM memberships visible WHERE visible.conversation_id=? AND visible.actor_id=peer.id
    AND visible.accepted_at IS NOT NULL AND visible.left_at IS NULL)` : "";
  return `a.kind='agent' AND EXISTS (SELECT 1 FROM actors peer
    JOIN delegations pg ON pg.actor_id=peer.id JOIN delegations ag ON ag.actor_id=a.id
    WHERE peer.kind='agent' AND peer.owner_id=a.owner_id AND peer.id!=a.id AND lower(trim(peer.name))=lower(trim(a.name))
      AND peer.recipient_purpose IS a.recipient_purpose AND lower(coalesce(peer.session_label,''))=lower(coalesce(a.session_label,''))
      AND ag.revoked_at IS NULL AND pg.revoked_at IS NULL AND MIN(ag.expires_at,pg.expires_at)>? ${room})`;
}

export function migrateRecipientPurpose(storage: DurableObjectStorage, now: number) {
  applyMigration(storage, "010-agent-recipient-purpose", `
ALTER TABLE actors ADD COLUMN recipient_purpose TEXT CHECK (recipient_purpose IN ('standing_agent','work_session') AND kind='agent' OR recipient_purpose IS NULL);
ALTER TABLE actors ADD COLUMN parent_actor_id TEXT REFERENCES actors(id) CHECK (parent_actor_id IS NULL OR (recipient_purpose IS 'work_session' AND parent_actor_id != id));
ALTER TABLE actors ADD COLUMN session_label TEXT CHECK (session_label IS NULL OR (kind='agent' AND length(session_label) BETWEEN 1 AND 80));
CREATE INDEX actors_by_parent ON actors(parent_actor_id) WHERE parent_actor_id IS NOT NULL;
CREATE INDEX actors_by_recipient_label ON actors(owner_id, lower(trim(name)), recipient_purpose, lower(coalesce(session_label,''))) WHERE kind='agent';
`, now);
}
