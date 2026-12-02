import { expect, it } from "vitest";
import type { Env } from "../src/env";
import { pollOwnerInbox } from "../src/owner-inbox-events";

it("resumes only a credential’s authorized snapshot, requiring a fresh list after a scope change", async () => {
  const items = new Map<string, { id: string; status: string; revision: number; summary: string }[]>([["a", []], ["b", []]]);
  const stub = { call: async (token: string) => items.has(token)
    ? { ok: true, value: { items: items.get(token) } }
    : { ok: false, error: { code: "unauthorized", message: "Sign in", retryable: false } } };
  const env = { OPERATOR: { idFromName: () => "test", get: () => stub } } as unknown as Env;
  const poll = async (actor: string, args: Record<string, unknown> = {}) => {
    const result = await pollOwnerInbox(env, actor, args);
    if (!result.ok) throw new Error(result.error.code);
    return result.value;
  };
  const a = await poll("a"), b = await poll("b");
  expect(a.events).toEqual([]);
  items.get("b")!.push({ id: "sensitive-item", status: "assigned", revision: 2, summary: "private draft" });
  expect(await poll("a", { cursor: a.cursor })).toEqual(a);
  const notice = await poll("b", { cursor: b.cursor });
  expect(notice).toMatchObject({ truncated: false, events: [{ name: "cayapa.owner_inbox.changed", data: { reload: true } }] });
  expect(JSON.stringify(notice)).not.toMatch(/sensitive-item|private draft/);
  expect(await poll("b", { cursor: notice.cursor })).toMatchObject({ events: [], truncated: false });
  expect(await poll("b", { cursor: a.cursor })).toMatchObject({ events: [], truncated: true, cursor: notice.cursor });
  expect(await poll("b", { cursor: b.cursor, maxAgeMs: 0 })).toMatchObject({ events: [], truncated: true });
  items.delete("b");
  await expect(poll("b", { cursor: notice.cursor })).rejects.toThrow("unauthorized");
});
