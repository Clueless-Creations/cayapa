import { type Env, operator } from "./env";
import type { Result } from "./operator";

export const OWNER_INBOX_EVENT = "cayapa.owner_inbox.changed";
export const ownerInboxEvent = {
  name: OWNER_INBOX_EVENT,
  description: "The authorized handoff list changed since your last poll. Read owner_inbox_list. Multiple changes may produce one notice. A truncated cursor requires a fresh list.",
  delivery: ["poll"],
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  payloadSchema: { type: "object", properties: { reload: { type: "boolean" } }, required: ["reload"], additionalProperties: false },
};

async function fingerprint(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, "0")).join("");
}

export async function pollOwnerInbox(env: Env, token: string, args: Record<string, unknown>): Promise<Result<Record<string, unknown>>> {
  const { cursor = null, maxEvents = 1, maxAgeMs } = args;
  if (Object.keys(args).some(key => !["cursor", "maxEvents", "maxAgeMs"].includes(key))
    || (cursor !== null && (typeof cursor !== "string" || cursor.length > 512))
    || typeof maxEvents !== "number" || !Number.isSafeInteger(maxEvents) || maxEvents < 1
    || (maxAgeMs !== undefined && (typeof maxAgeMs !== "number" || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0))) {
    return { ok: false, error: { code: "invalid", message: "Invalid owner inbox polling arguments", retryable: false }, requestId: crypto.randomUUID() };
  }
  const result = await operator(env).call(token, "owner_inbox_list", {}) as Result<{ items: { id: string; status: string; revision: number }[] }>;
  if (!result.ok) return result;
  const state = result.value.items.map(item => [item.id, item.status, item.revision]);
  const [scope, digest] = await Promise.all([
    fingerprint("owner-inbox-scope/" + token), fingerprint("owner-inbox-state/" + token + "/" + JSON.stringify(state)),
  ]);
  const prefix = "oi1/" + scope + "/";
  const next = prefix + digest;
  const sameScope = typeof cursor === "string" && cursor.startsWith(prefix) && /^[0-9a-f]{64}$/.test(cursor.slice(prefix.length));
  const changed = sameScope && cursor !== next;
  const truncated = cursor !== null && (!sameScope || (changed && maxAgeMs !== undefined));
  const events = changed && !truncated ? [{ name: OWNER_INBOX_EVENT, eventId: digest, timestamp: new Date().toISOString(), data: { reload: true } }] : [];
  return { ok: true, requestId: result.requestId, value: { cursor: next, events, hasMore: false, truncated, nextPollMs: 10000 } };
}
