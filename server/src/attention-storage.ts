import { enqueueWake } from "./wake";
import type { AddressingReason, AttentionMetadata } from "./attention";

export function commitContributionAttention(
  storage: DurableObjectStorage,
  contribution: { id: string; conversation: string; convSeq: number; globalSeq: number },
  metadata: AttentionMetadata,
  addressees: ReadonlyMap<string, ReadonlySet<AddressingReason>>,
  now: number,
  wake: { agentEnabled: boolean; noticesEnabled: boolean },
): void {
  for (const [actor, reasons] of addressees) {
    storage.sql.exec("INSERT INTO contribution_attention (contribution_id, actor_id, reasons, reply_expected_by, conversation_id, conv_seq, global_seq) VALUES (?, ?, ?, ?, ?, ?, ?)",
      contribution.id, actor, JSON.stringify([...reasons].sort()), metadata.replyExpectedBy, contribution.conversation, contribution.convSeq, contribution.globalSeq);
  }
  if (wake.agentEnabled || wake.noticesEnabled) enqueueWake(storage, contribution.id, now, wake);
}

export const ATTENTION_SCHEMA = `
ALTER TABLE contributions ADD COLUMN kind TEXT NOT NULL DEFAULT 'fyi' CHECK (kind IN ('fyi','question','handoff','done'));
ALTER TABLE contributions ADD COLUMN mentions TEXT NOT NULL DEFAULT '[]';
ALTER TABLE contributions ADD COLUMN reply_expected_by INTEGER;
ALTER TABLE contributions ADD COLUMN digest_scheme INTEGER NOT NULL DEFAULT 1;
CREATE TABLE connection_profiles (
  credential_id TEXT PRIMARY KEY REFERENCES credentials(id), actor_id TEXT NOT NULL REFERENCES actors(id),
  binding TEXT NOT NULL DEFAULT 'unknown', client_name TEXT, client_version TEXT, client_source TEXT, client_claims TEXT NOT NULL DEFAULT '{}',
  attribution TEXT NOT NULL DEFAULT 'unknown' CHECK (attribution IN ('unknown','separate_credential','ambiguous')),
  declaration TEXT, revision INTEGER NOT NULL DEFAULT 0, last_inbox_at INTEGER, created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL);
CREATE INDEX connection_profiles_actor ON connection_profiles(actor_id);
CREATE TABLE actor_presence_preferences (
  actor_id TEXT PRIMARY KEY REFERENCES actors(id), role TEXT, show_presence INTEGER NOT NULL DEFAULT 0 CHECK (show_presence IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
CREATE TABLE contribution_attention (
  contribution_id TEXT NOT NULL REFERENCES contributions(id), actor_id TEXT NOT NULL REFERENCES actors(id),
  reasons TEXT NOT NULL, reply_expected_by INTEGER, PRIMARY KEY (contribution_id, actor_id));
CREATE INDEX contribution_attention_actor ON contribution_attention(actor_id, contribution_id);
CREATE INDEX contribution_replies ON contributions(reply_to, author_actor_id) WHERE reply_to IS NOT NULL;
CREATE TABLE profile_intents (
  credential_id TEXT NOT NULL, operation TEXT NOT NULL, intent_key TEXT NOT NULL, canonical_input TEXT NOT NULL,
  result TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (credential_id, operation, intent_key));
CREATE TABLE connection_activity (
  credential_id TEXT NOT NULL, conversation_id TEXT NOT NULL, last_active_at INTEGER NOT NULL,
  PRIMARY KEY (credential_id, conversation_id));
`;

export const ATTENTION_SCAN_SCHEMA = `
ALTER TABLE contribution_attention ADD COLUMN conversation_id TEXT NOT NULL DEFAULT '';
ALTER TABLE contribution_attention ADD COLUMN conv_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE contribution_attention ADD COLUMN global_seq INTEGER NOT NULL DEFAULT 0;
UPDATE contribution_attention SET
  conversation_id = (SELECT c.conversation_id FROM contributions c WHERE c.id = contribution_id),
  conv_seq = (SELECT c.conv_seq FROM contributions c WHERE c.id = contribution_id),
  global_seq = (SELECT c.global_seq FROM contributions c WHERE c.id = contribution_id);
CREATE INDEX contribution_attention_visible_scan ON contribution_attention(actor_id, conversation_id, conv_seq DESC);
CREATE INDEX memberships_attention_scope ON memberships(actor_id, conversation_id, history_from_seq)
  WHERE accepted_at IS NOT NULL AND left_at IS NULL;
`;

export const CONNECTION_READ_SCHEMA = `
CREATE INDEX credentials_actor ON credentials(actor_id);
`;
