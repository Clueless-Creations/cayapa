import { CayapaError } from "./errors";

export const MAX_CREATION_TARGETS = 9;
export const MAX_CREATION_GRANT_DAYS = 90;
export const MAX_GRANT_CONVERSATIONS = 100;
export const CREATION_MUTATION_RETENTION_MS = 7 * 86400000;
export const MAX_CREATION_MUTATION_EVIDENCE = 4096;
export const OWNER_READERSHIP = ["reader_from_creation", "excluded"] as const;

export type OwnerReadership = typeof OWNER_READERSHIP[number];
export type SetCreationGrant = { actor: string; ownerReadership: OwnerReadership; expiresAt: number; maxConversations: number; expectedRevision: number; intentKey: string };
export type RevokeCreationGrant = { actor: string; expectedRevision: number; intentKey: string };
export type AgentCreation = { grantRevision: number; title: string; targets: string[]; intentKey: string };

export function creationCapabilities() {
  return { version: "1", maxTargets: MAX_CREATION_TARGETS, maxGrantDays: MAX_CREATION_GRANT_DAYS,
    maxConversations: MAX_GRANT_CONVERSATIONS, ownerReadership: [...OWNER_READERSHIP],
    mutationReceiptTtlMs: CREATION_MUTATION_RETENTION_MS, maxMutationEvidence: MAX_CREATION_MUTATION_EVIDENCE };
}

function fields(input: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(input).some((key) => !allowed.includes(key))) throw new CayapaError("invalid", "Unsupported creation field");
}

export function creationIdentifier(value: unknown, name: string): string {
  if (typeof value !== "string" || !value || value.length > 128) throw new CayapaError("invalid", `${name} must be 1 to 128 characters`);
  return value;
}

export function creationInteger(value: unknown, name: string, minimum: number, maximum = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) throw new CayapaError("invalid", `${name} is outside its permitted integer range`);
  return value;
}

export function parseCreationGrant(input: Record<string, unknown>): SetCreationGrant {
  fields(input, ["actor", "ownerReadership", "expiresAt", "maxConversations", "expectedRevision", "intentKey"]);
  if (!OWNER_READERSHIP.includes(input.ownerReadership as OwnerReadership)) throw new CayapaError("invalid", "Choose ownerReadership explicitly: reader_from_creation or excluded");
  return { actor: creationIdentifier(input.actor, "actor"), ownerReadership: input.ownerReadership as OwnerReadership,
    expiresAt: creationInteger(input.expiresAt, "expiresAt", 1), maxConversations: creationInteger(input.maxConversations, "maxConversations", 1, MAX_GRANT_CONVERSATIONS),
    expectedRevision: creationInteger(input.expectedRevision, "expectedRevision", 0), intentKey: creationIdentifier(input.intentKey, "intentKey") };
}

export function validateCreationExpiry(expiresAt: number, delegationExpiresAt: number, now: number): void {
  if (expiresAt <= now || expiresAt > now + MAX_CREATION_GRANT_DAYS * 86400000 || expiresAt > delegationExpiresAt) throw new CayapaError("invalid", "Grant expiry must be within ninety days and the agent's active delegation");
}

export function parseCreationRevocation(input: Record<string, unknown>): RevokeCreationGrant {
  fields(input, ["actor", "expectedRevision", "intentKey"]);
  return { actor: creationIdentifier(input.actor, "actor"), expectedRevision: creationInteger(input.expectedRevision, "expectedRevision", 1), intentKey: creationIdentifier(input.intentKey, "intentKey") };
}

export function parseCreationLookup(input: Record<string, unknown>, caller: string, allowSelf: boolean): string {
  fields(input, ["actor"]);
  return input.actor === undefined && allowSelf ? caller : creationIdentifier(input.actor, "actor");
}

export function parseAgentCreation(input: Record<string, unknown>): AgentCreation {
  fields(input, ["grantRevision", "title", "targets", "intentKey"]);
  if (typeof input.title !== "string" || !input.title.trim() || input.title.length > 200) throw new CayapaError("invalid", "Title must be 1 to 200 characters");
  if (!Array.isArray(input.targets) || input.targets.length < 1 || input.targets.length > MAX_CREATION_TARGETS) throw new CayapaError("invalid", "targets must contain 1 to 9 distinct agent identifiers");
  const targets = input.targets.map((value) => creationIdentifier(value, "target")).sort();
  if (new Set(targets).size !== targets.length) throw new CayapaError("invalid", "targets must contain distinct agent identifiers");
  return { grantRevision: creationInteger(input.grantRevision, "grantRevision", 1), title: input.title, targets, intentKey: creationIdentifier(input.intentKey, "intentKey") };
}
