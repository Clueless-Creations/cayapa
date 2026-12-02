import type { Ctx } from "./store";
import { CayapaError } from "./errors";
import { CREATION_MUTATION_RETENTION_MS, MAX_CREATION_MUTATION_EVIDENCE,
  parseAgentCreation, parseCreationGrant, parseCreationLookup, parseCreationRevocation, validateCreationExpiry, type OwnerReadership } from "./creation-policy";

export const CREATION_SCHEMA = `
CREATE TABLE creation_grants (actor_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, revision INTEGER NOT NULL, owner_readership TEXT NOT NULL,
  expires_at INTEGER NOT NULL, max_conversations INTEGER NOT NULL, created_conversations INTEGER NOT NULL, revoked_at INTEGER, updated_at INTEGER NOT NULL);
CREATE INDEX creation_grants_owner ON creation_grants(owner_id,revoked_at);
CREATE TABLE creation_mutation_intents (actor_id TEXT NOT NULL, owner_id TEXT NOT NULL, operation TEXT NOT NULL, intent_key TEXT NOT NULL,
  canonical_input TEXT NOT NULL, result TEXT NOT NULL, retain_until INTEGER NOT NULL, PRIMARY KEY(actor_id,operation,intent_key));
CREATE INDEX creation_mutation_retention ON creation_mutation_intents(owner_id,retain_until);
CREATE TABLE agent_creation_intents (actor_id TEXT NOT NULL, intent_key TEXT NOT NULL, canonical_input TEXT NOT NULL,
  conversation_id TEXT NOT NULL UNIQUE, result TEXT NOT NULL, PRIMARY KEY(actor_id,intent_key));
`;

type Row = Record<string, SqlStorageValue>;
type MutationReceipt = { actor: string; revision: number; retainUntil: number; duplicate: boolean };
type InitialMember = { actor: string; owner: string; role: "member" | "reader"; historyFromSeq: number };

export type CreationGrantView = {
  actor: { id: string; name: string; sessionLabel?: string | null; active: boolean; expiresAt: number };
  owner: { id: string; actor: string; name: string };
  revision: number;
  grant: null | { ownerReadership: OwnerReadership; expiresAt: number; maxConversations: number; createdConversations: number; revokedAt: number | null; active: boolean };
};

const missing = () => new CayapaError("not_found", "Not found");
const denied = () => new CayapaError("unauthorized", "A current creation grant at this revision is required. Ask your owner to review it.");

export function activeCreationGrant(storage: DurableObjectStorage, ctx: Ctx, revision: number, now: number): Row {
  if (ctx.kind !== "agent") throw denied();
  const grant = storage.sql.exec<Row>(`SELECT g.* FROM creation_grants g JOIN delegations d ON d.actor_id=g.actor_id
    WHERE g.actor_id=? AND g.owner_id=? AND g.revision=? AND g.revoked_at IS NULL AND g.expires_at>?
    AND d.revoked_at IS NULL AND d.expires_at>?`, ctx.actorId, ctx.ownerId, revision, now, now).toArray()[0];
  if (!grant) throw denied();
  return grant;
}

export class CreationGrants {
  constructor(private storage: DurableObjectStorage, private now: () => number = Date.now) {}

  private q(sql: string, ...values: SqlStorageValue[]): Row[] {
    return this.storage.sql.exec(sql, ...values).toArray();
  }

  private current(ctx: Ctx) {
    const now = this.now();
    const row = this.q(`SELECT a.id,a.owner_id,a.kind,d.expires_at,d.revoked_at FROM credentials c JOIN actors a ON a.id=c.actor_id
      LEFT JOIN delegations d ON d.actor_id=a.id WHERE c.id=? AND c.revoked_at IS NULL AND c.expires_at>?`, ctx.credentialId, now)[0];
    if (!row || row.id !== ctx.actorId || row.owner_id !== ctx.ownerId || row.kind !== ctx.kind
      || (row.kind === "agent" && (row.revoked_at !== null || Number(row.expires_at ?? 0) <= now))) throw new CayapaError("unauthorized", "Credential or delegation is no longer active");
  }

  private ownAgent(ctx: Ctx, actor: string): Row {
    const row = this.q(`SELECT a.id,a.name,a.session_label,d.expires_at,d.revoked_at FROM actors a JOIN delegations d ON d.actor_id=a.id
      WHERE a.id=? AND a.owner_id=? AND a.kind='agent'`, actor, ctx.ownerId)[0];
    if (!row || (ctx.kind !== "person" && actor !== ctx.actorId)) throw missing();
    return row;
  }

  private owner(ctx: Ctx) {
    if (ctx.kind !== "person") throw new CayapaError("unauthorized", "Only an owner may change a creation grant");
  }

  get(ctx: Ctx, input: Record<string, unknown>): CreationGrantView {
    const actor = parseCreationLookup(input, ctx.actorId, ctx.kind === "agent");
    return this.storage.transactionSync(() => {
      this.current(ctx);
      const target = this.ownAgent(ctx, actor);
      const owner = this.q("SELECT a.id,o.name FROM actors a JOIN owners o ON o.id=a.owner_id WHERE a.owner_id=? AND a.kind='person'", ctx.ownerId)[0];
      const grant = this.q("SELECT * FROM creation_grants WHERE actor_id=?", actor)[0];
      const active = target.revoked_at === null && Number(target.expires_at) > this.now();
      return { actor: { id: actor, name: String(target.name), sessionLabel: target.session_label as string | null, active, expiresAt: Number(target.expires_at) },
        owner: { id: ctx.ownerId, actor: String(owner.id), name: String(owner.name) }, revision: Number(grant?.revision ?? 0),
        grant: grant ? { ownerReadership: grant.owner_readership as OwnerReadership, expiresAt: Number(grant.expires_at),
          maxConversations: Number(grant.max_conversations), createdConversations: Number(grant.created_conversations),
          revokedAt: grant.revoked_at === null ? null : Number(grant.revoked_at),
          active: active && grant.revoked_at === null && Number(grant.expires_at) > this.now() } : null };
    });
  }

  private prior(ctx: Ctx, operation: string, intentKey: string, canonical: string): MutationReceipt | null {
    this.q("DELETE FROM creation_mutation_intents WHERE owner_id=? AND retain_until<=?", ctx.ownerId, this.now());
    const prior = this.q("SELECT canonical_input,result FROM creation_mutation_intents WHERE actor_id=? AND operation=? AND intent_key=?", ctx.actorId, operation, intentKey)[0];
    if (!prior) return null;
    if (prior.canonical_input !== canonical) throw new CayapaError("conflict", "intentKey was already used with different arguments");
    return { ...JSON.parse(String(prior.result)), duplicate: true };
  }

  private record(ctx: Ctx, operation: string, intentKey: string, canonical: string, actor: string, revision: number): MutationReceipt {
    const receipt = { actor, revision, retainUntil: this.now() + CREATION_MUTATION_RETENTION_MS, duplicate: false };
    this.q("INSERT INTO creation_mutation_intents(actor_id,owner_id,operation,intent_key,canonical_input,result,retain_until) VALUES(?,?,?,?,?,?,?)",
      ctx.actorId, ctx.ownerId, operation, intentKey, canonical, JSON.stringify(receipt), receipt.retainUntil);
    return receipt;
  }

  private revision(grant: Row | undefined, expected: number) {
    const current = Number(grant?.revision ?? 0);
    if (current !== expected) throw new CayapaError("conflict", "Creation policy changed. Read it again before making a new decision.");
    if (!Number.isSafeInteger(current + 1)) throw new CayapaError("unavailable", "Creation policy revision capacity is exhausted");
    return current + 1;
  }

  set(ctx: Ctx, input: Record<string, unknown>): MutationReceipt {
    const parsed = parseCreationGrant(input);
    const canonical = JSON.stringify(parsed);
    return this.storage.transactionSync(() => {
      this.current(ctx);
      this.owner(ctx);
      const target = this.ownAgent(ctx, parsed.actor);
      const prior = this.prior(ctx, "set_creation_grant", parsed.intentKey, canonical);
      if (prior) return prior;
      const grant = this.q("SELECT * FROM creation_grants WHERE actor_id=?", parsed.actor)[0];
      const revision = this.revision(grant, parsed.expectedRevision);
      const now = this.now();
      if (target.revoked_at !== null || Number(target.expires_at) <= now) throw missing();
      validateCreationExpiry(parsed.expiresAt, Number(target.expires_at), now);
      const evidence = Number(this.q("SELECT COUNT(*) AS n FROM creation_mutation_intents WHERE owner_id=?", ctx.ownerId)[0].n);
      const reserved = Number(this.q("SELECT COUNT(*) AS n FROM creation_grants WHERE owner_id=? AND revoked_at IS NULL", ctx.ownerId)[0].n);
      if (evidence + reserved + 1 + (grant && grant.revoked_at === null ? 0 : 1) > MAX_CREATION_MUTATION_EVIDENCE) throw new CayapaError("unavailable", "Creation policy receipt capacity is full. Existing grants can still be revoked.");
      this.q(`INSERT INTO creation_grants(actor_id,owner_id,revision,owner_readership,expires_at,max_conversations,created_conversations,revoked_at,updated_at)
        VALUES(?,?,?,?,?,?,0,NULL,?) ON CONFLICT(actor_id) DO UPDATE SET revision=excluded.revision,owner_readership=excluded.owner_readership,
        expires_at=excluded.expires_at,max_conversations=excluded.max_conversations,created_conversations=0,revoked_at=NULL,updated_at=excluded.updated_at`,
        parsed.actor, ctx.ownerId, revision, parsed.ownerReadership, parsed.expiresAt, parsed.maxConversations, now);
      return this.record(ctx, "set_creation_grant", parsed.intentKey, canonical, parsed.actor, revision);
    });
  }

  revoke(ctx: Ctx, input: Record<string, unknown>): MutationReceipt {
    const parsed = parseCreationRevocation(input);
    const canonical = JSON.stringify(parsed);
    return this.storage.transactionSync(() => {
      this.current(ctx);
      this.owner(ctx);
      this.ownAgent(ctx, parsed.actor);
      const prior = this.prior(ctx, "revoke_creation_grant", parsed.intentKey, canonical);
      if (prior) return prior;
      const grant = this.q("SELECT * FROM creation_grants WHERE actor_id=?", parsed.actor)[0];
      if (!grant) throw missing();
      const revision = this.revision(grant, parsed.expectedRevision);
      if (grant.revoked_at !== null) throw new CayapaError("conflict", "Creation permission is already revoked. Read its current policy.");
      this.q("UPDATE creation_grants SET revision=?,revoked_at=?,updated_at=? WHERE actor_id=?", revision, this.now(), this.now(), parsed.actor);
      return this.record(ctx, "revoke_creation_grant", parsed.intentKey, canonical, parsed.actor, revision);
    });
  }

  create(ctx: Ctx, input: Record<string, unknown>) {
    const parsed = parseAgentCreation(input);
    const canonical = JSON.stringify(parsed);
    return this.storage.transactionSync(() => {
      this.current(ctx);
      const grant = activeCreationGrant(this.storage, ctx, parsed.grantRevision, this.now());
      const targets = this.q(`SELECT a.id FROM actors a JOIN delegations d ON d.actor_id=a.id WHERE a.owner_id=? AND a.kind='agent'
        AND a.id!=? AND d.revoked_at IS NULL AND d.expires_at>? AND a.id IN (${parsed.targets.map(() => "?").join(",")})`,
        ctx.ownerId, ctx.actorId, this.now(), ...parsed.targets);
      if (targets.length !== parsed.targets.length) throw missing();
      const prior = this.q("SELECT canonical_input,conversation_id,result FROM agent_creation_intents WHERE actor_id=? AND intent_key=?", ctx.actorId, parsed.intentKey)[0];
      if (prior) {
        if (prior.canonical_input !== canonical) throw new CayapaError("conflict", "intentKey was already used with different arguments");
        if (!this.q("SELECT 1 FROM memberships WHERE conversation_id=? AND actor_id=? AND accepted_at IS NOT NULL AND left_at IS NULL", prior.conversation_id, ctx.actorId).length) throw missing();
        return { ...JSON.parse(String(prior.result)), duplicate: true };
      }
      if (Number(grant.created_conversations) >= Number(grant.max_conversations)) throw new CayapaError("unauthorized", "Creation budget is exhausted. Ask your owner to review the grant.");
      const id = "cnv_" + crypto.randomUUID().replaceAll("-", "");
      const now = this.now();
      const initialMembers: InitialMember[] = [ctx.actorId, ...parsed.targets].map((actor) => ({ actor, owner: ctx.ownerId, role: "member", historyFromSeq: 1 }));
      if (grant.owner_readership === "reader_from_creation") {
        const person = this.q("SELECT id FROM actors WHERE owner_id=? AND kind='person'", ctx.ownerId)[0];
        initialMembers.push({ actor: String(person.id), owner: ctx.ownerId, role: "reader", historyFromSeq: 1 });
      }
      this.q("INSERT INTO conversations(id,title,created_by,created_at,intent_key) VALUES(?,?,?,?,?)", id, parsed.title, ctx.actorId, now, parsed.intentKey);
      for (const member of initialMembers) this.q("INSERT INTO memberships(conversation_id,actor_id,role,history_from_seq,invited_by,accepted_at) VALUES(?,?,?,1,?,?)", id, member.actor, member.role, ctx.actorId, now);
      const receipt = { id, duplicate: false, createdBy: { actor: ctx.actorId, owner: ctx.ownerId }, grantRevision: parsed.grantRevision,
        ownerReadership: grant.owner_readership as OwnerReadership, initialMembers, createdAt: now };
      this.q("UPDATE creation_grants SET created_conversations=created_conversations+1 WHERE actor_id=?", ctx.actorId);
      this.q("INSERT INTO agent_creation_intents(actor_id,intent_key,canonical_input,conversation_id,result) VALUES(?,?,?,?,?)", ctx.actorId, parsed.intentKey, canonical, id, JSON.stringify(receipt));
      this.q("UPDATE meta SET value=value+1 WHERE key='auth_revision'");
      return receipt;
    });
  }
}
