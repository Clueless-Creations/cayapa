import { CayapaError } from "./errors";

export const INVITATION_BUDGET = { count: 60, windowMs: 10 * 60 * 1000 };

export const INVITATION_BUDGET_SCHEMA = `
CREATE TABLE invitation_attempts (id INTEGER PRIMARY KEY, owner_id TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX invitation_attempts_by_owner_time ON invitation_attempts (owner_id, at);
`;

export function chargeInvitationAttempt(storage: DurableObjectStorage, ownerId: string, now: number): void {
  storage.sql.exec("DELETE FROM invitation_attempts WHERE owner_id = ? AND at <= ?", ownerId, now - INVITATION_BUDGET.windowMs);
  const used = storage.sql.exec<{ n: number; oldest: number | null }>(
    "SELECT COUNT(*) AS n, MIN(at) AS oldest FROM invitation_attempts WHERE owner_id = ?", ownerId,
  ).one();
  if (used.n >= INVITATION_BUDGET.count) {
    const retryAfterMs = Math.max(1, used.oldest! + INVITATION_BUDGET.windowMs - now);
    throw new CayapaError("rate_limited", `Too many invitations. Try again in ${Math.ceil(retryAfterMs / 1000)} seconds.`, retryAfterMs);
  }
  storage.sql.exec("INSERT INTO invitation_attempts (owner_id, at) VALUES (?, ?)", ownerId, now);
}
