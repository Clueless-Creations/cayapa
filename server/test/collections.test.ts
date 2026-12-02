import { runInDurableObject } from "cloudflare:test";
import { env, exports as workerExports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Result } from "../src/operator";
import { CollectionPages } from "../src/collection-pages";
import { COLLECTION_MAX_BYTES, COLLECTION_CURSOR_AGE } from "../src/collection-contract";
import { Store, hashToken } from "../src/store";
import { WakeService } from "../src/wake";

const size = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

async function world(ownerName = "Collection owner") {
  const op = env.OPERATOR.get(env.OPERATOR.newUniqueId());
  const owner = await op.bootstrapOwner(ownerName);
  const outsider = await op.bootstrapOwner("Unrelated owner");
  const call = async (token: string, operation: string, args: Record<string, unknown> = {}): Promise<any> => {
    const result = await op.call(token, operation, args) as Result;
    if (!result.ok) throw new Error(result.error.code + ": " + result.error.message);
    return result.value;
  };
  const failure = async (token: string, args: Record<string, unknown>) => {
    const result = await op.call(token, "collection_page", args) as Result;
    expect(result.ok).toBe(false);
    return result.ok ? "unexpected-success" : result.error.code;
  };
  const agent = async (name: string) => {
    const { actorId } = await call(owner.token, "enroll_agent", { name });
    const issued = await op.issueToken(owner.token, actorId);
    if (!issued.ok) throw new Error(issued.error.code);
    return { id: actorId as string, token: issued.value.token, credential: issued.value.credentialId };
  };
  const walk = async (token: string, args: Record<string, unknown>) => {
    const items: any[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 300; page++) {
      const value = await call(token, "collection_page", { ...args, cursor });
      expect(size(value)).toBeLessThanOrEqual(COLLECTION_MAX_BYTES);
      expect(value.items.length).toBeLessThanOrEqual(Number(args.limit ?? 50));
      items.push(...value.items);
      if (value.next === null) {
        expect(value.omitted).toBeNull();
        return items;
      }
      expect(value.omitted.more).toBe(true);
      expect(value.next).not.toBe(cursor);
      cursor = value.next;
    }
    throw new Error("A bounded collection walk did not finish");
  };
  return { op, owner, outsider, call, failure, agent, walk };
}

describe("ADR-0029: authorized collection continuation", () => {
  it("I4/I5: complete escaped historic text and every receipt remain reachable within the full value budget", async () => {
    const w = await world(String.fromCharCode(1).repeat(100));
    const { id: conversation } = await w.call(w.owner.token, "create_conversation", { title: "Complete records" });
    const readers = [];
    for (let i = 0; i < 21; i++) {
      const reader = await w.agent(String.fromCharCode(2).repeat(100));
      readers.push(reader);
      await w.call(w.owner.token, "invite", { conversation, actor: reader.id });
    }
    const text = String.fromCharCode(3).repeat(8192);
    const input = { conversation, text, intentKey: "retained-large-one" };
    const first = await w.call(w.owner.token, "send", input);
    const second = await w.call(w.owner.token, "send", { ...input, intentKey: "retained-large-two" });
    for (const reader of readers) await w.call(reader.token, "acknowledge", { contribution: first.id });
    const legacy = await w.call(readers[0].token, "read", { conversation, limit: 1 });
    expect(size(legacy)).toBeGreaterThan(COLLECTION_MAX_BYTES);
    const page = await w.call(readers[0].token, "collection_page", { collection: "contributions", conversation });
    expect(size(page)).toBeLessThanOrEqual(COLLECTION_MAX_BYTES);
    expect(page.receiptProjection).toBe("separate");
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).not.toHaveProperty("receivedBy");
    expect(page.items[0].text).toBe(text);
    const { receivedBy: legacyReceipts, ...legacyContribution } = legacy.items[0];
    expect(legacyReceipts).toHaveLength(20);
    expect(page.items[0]).toEqual(legacyContribution);
    expect(page.omitted).toEqual({ more: true, reason: "bytes" });
    const next = await w.call(readers[0].token, "collection_page", { collection: "contributions", conversation, cursor: page.next });
    expect(next.items[0]).toMatchObject({ id: second.id, text });
    expect(next.next).toBeNull();
    const receipts = await w.walk(readers[0].token, { collection: "receipts", contribution: first.id, limit: 3 });
    expect(new Set(receipts.map((item) => item.actor.id))).toEqual(new Set(readers.map((reader) => reader.id)));
    expect(receipts.every((item) => item.owner.id === w.owner.ownerId)).toBe(true);
    expect(await w.call(w.owner.token, "send", input)).toEqual({ ...first, duplicate: true });
  });

  it("I3/I5: all owner discovery pages remain scoped and finite across concurrent additions", async () => {
    const w = await world();
    const agents = [];
    const conversations = [];
    for (let i = 0; i < 54; i++) {
      agents.push(await w.agent("Agent " + i));
      conversations.push(await w.call(w.owner.token, "create_conversation", { title: "Room " + i }));
    }
    const first = await w.call(w.owner.token, "collection_page", { collection: "agents", limit: 2 });
    const added = await w.agent("Created during walk");
    const fresh = await w.walk(w.owner.token, { collection: "agents", limit: 2 });
    expect(fresh.some((item) => item.id === added.id)).toBe(true);
    let cursor = first.next;
    const stable = [...first.items];
    while (cursor) {
      const page = await w.call(w.owner.token, "collection_page", { collection: "agents", cursor, limit: 2 });
      stable.push(...page.items);
      cursor = page.next;
    }
    expect(stable.map((item) => item.id)).toEqual(agents.map((item) => item.id));
    expect((await w.walk(w.owner.token, { collection: "conversations", limit: 7 })).map((item) => item.id)).toEqual(conversations.map((item) => item.id));
    expect(await w.walk(w.outsider.token, { collection: "conversations" })).toEqual([]);
    expect(await w.failure(agents[0].token, { collection: "agents" })).toBe("unauthorized");
    expect(await w.failure(w.outsider.token, { collection: "agents", cursor: first.next })).toBe("invalid");
    const conversation = conversations[0].id;
    for (const actor of agents) await w.call(w.owner.token, "invite", { conversation, actor: actor.id });
    expect((await w.walk(agents[0].token, { collection: "members", conversation, limit: 9 })).length).toBe(55);
    expect(await w.failure(w.outsider.token, { collection: "members", conversation })).toBe("not_found");
    await w.call(w.owner.token, "invite", { conversation, actor: w.outsider.actorId });
    const invitations = await w.walk(w.outsider.token, { collection: "invitations", limit: 1 });
    expect(invitations).toMatchObject([{ conversation, actor: { id: w.outsider.actorId }, inviter: { id: w.owner.actorId } }]);
    expect(await w.walk(w.owner.token, { collection: "invitations" })).toEqual([]);
    expect(await w.failure(agents[0].token, { collection: "invitations" })).toBe("unauthorized");
  });

  it("I3/I8: cursors cannot transfer connection, collection or selector authority and revoke immediately", async () => {
    const w = await world();
    const reader = await w.agent("Reader");
    const alternate = await w.op.issueToken(w.owner.token, reader.id);
    if (!alternate.ok) throw new Error("Fixture credential failed");
    const conversations = [];
    for (let i = 0; i < 2; i++) {
      const made = await w.call(w.owner.token, "create_conversation", { title: "Private " + i });
      conversations.push(made.id);
      await w.call(w.owner.token, "invite", { conversation: made.id, actor: reader.id });
      for (let item = 0; item < 3; item++) await w.call(w.owner.token, "send", { conversation: made.id, text: "Body", intentKey: `room-${i}-${item}` });
    }
    const args = { collection: "contributions", conversation: conversations[0], limit: 1 };
    const page = await w.call(reader.token, "collection_page", args);
    const cursor = page.next;
    for (const changed of [cursor.slice(0, -2) + "AA", "cp1.invalid", "a".repeat(2049), 1, ""]) {
      expect(await w.failure(reader.token, { ...args, cursor: changed })).toBe("invalid");
    }
    expect(await w.failure(alternate.value.token, { ...args, cursor })).toBe("invalid");
    expect(await w.failure(reader.token, { ...args, conversation: conversations[1], cursor })).toBe("invalid");
    expect(await w.failure(reader.token, { collection: "members", conversation: conversations[0], cursor })).toBe("invalid");
    for (const changed of [{ limit: 0 }, { limit: 51 }, { limit: 1.5 }, { surprise: true }]) {
      expect(await w.failure(reader.token, { ...args, ...changed })).toBe("invalid");
    }
    await w.call(w.owner.token, "revoke_credential", { credential: reader.credential });
    expect(await w.failure(reader.token, { ...args, cursor })).toBe("unauthorized");
    expect((await w.call(alternate.value.token, "collection_page", args)).items).toHaveLength(1);
  });

  it("I3/I8: a changed history grant and leave never inherit older cursor authority", async () => {
    const w = await world();
    const reader = await w.agent("History reader");
    const { id: conversation } = await w.call(w.owner.token, "create_conversation", { title: "History boundary" });
    await w.call(w.owner.token, "invite", { conversation, actor: reader.id });
    const sent = [];
    for (let i = 0; i < 3; i++) sent.push(await w.call(w.owner.token, "send", { conversation, text: "Earlier", intentKey: "earlier-" + i }));
    const args = { collection: "contributions", conversation, limit: 1 };
    const first = await w.call(reader.token, "collection_page", args);
    await w.call(w.owner.token, "remove_member", { conversation, actor: reader.id });
    expect(await w.failure(reader.token, { ...args, cursor: first.next })).toBe("not_found");
    await w.call(w.owner.token, "invite", { conversation, actor: reader.id, history: "new" });
    const reply = await w.call(w.owner.token, "send", { conversation, text: "Newly visible", intentKey: "new", replyTo: sent[0].id });
    expect((await w.call(reader.token, "collection_page", { ...args, cursor: first.next })).items).toEqual([]);
    const current = await w.call(reader.token, "collection_page", args);
    expect(current.items).toMatchObject([{ id: reply.id, replyTo: null, replyToHidden: true }]);
    expect(await w.failure(reader.token, { collection: "receipts", contribution: sent[0].id })).toBe("not_found");
    await w.call(w.owner.token, "retract", { contribution: reply.id });
    expect((await w.call(reader.token, "collection_page", args)).items[0]).toMatchObject({ text: null, content: null, removed: { by: "author" } });
  });

  it("I5/I8: archived connection and subscription history remains reachable without tokens or wake secrets", async () => {
    const w = await world();
    const reader = await w.agent("Many connections");
    const another = await w.agent("Other same-owner actor");
    for (let i = 0; i < 103; i++) {
      const credential = await w.op.issueToken(w.owner.token, reader.id);
      if (!credential.ok) throw new Error("Fixture issuance failed");
      if (i < 102) await w.call(w.owner.token, "revoke_credential", { credential: credential.value.credentialId });
      const proposed = await w.call(reader.token, "propose_wake_subscription", { mechanism: "signed_webhook", intentKey: "page-proposal-" + i });
      await w.call(w.owner.token, "set_wake_subscription_status", { id: proposed.id, status: "revoked", expectedRevision: proposed.revision, intentKey: "page-revoke-" + i });
    }
    const connections = await w.walk(reader.token, { collection: "connections", actor: reader.id, limit: 25 });
    expect(connections).toHaveLength(104);
    expect(connections.filter((item) => item.active)).toHaveLength(2);
    expect(connections[0].id).toBe(reader.credential);
    const subscriptions = await w.walk(reader.token, { collection: "subscriptions", actor: reader.id, limit: 17 });
    expect(subscriptions).toHaveLength(103);
    expect(subscriptions.every((item) => item.authorization === "revoked")).toBe(true);
    expect(JSON.stringify([connections, subscriptions])).not.toMatch(/target_ciphertext|target_fingerprint|secret|"hash"|cyp_/);
    expect(await w.failure(another.token, { collection: "connections", actor: reader.id })).toBe("not_found");
    expect(await w.failure(w.outsider.token, { collection: "subscriptions", actor: reader.id })).toBe("not_found");
    expect(await w.walk(another.token, { collection: "subscriptions" })).toEqual([]);
  });

  it("I5/I8: a persisted cursor survives service restart, then expires without silently skipping history", async () => {
    const w = await world();
    await w.agent("First");
    await w.agent("Second");
    const hash = await hashToken(w.owner.token);
    await runInDurableObject(w.op, async (_instance, state: DurableObjectState) => {
      let time = Date.now();
      const now = () => time;
      const store = new Store(state.storage, now);
      const wake = new WakeService(state.storage, {}, now);
      const ctx = store.authenticate(hash);
      const first = await new CollectionPages(state.storage, wake, now).read(ctx, { collection: "agents", limit: 1 });
      const restarted = new CollectionPages(state.storage, wake, now);
      const next = await restarted.read(ctx, { collection: "agents", limit: 1, cursor: first.next });
      expect(next.items).toHaveLength(1);
      expect(next.items[0]).not.toEqual(first.items[0]);
      time += COLLECTION_CURSOR_AGE;
      await expect(restarted.read(ctx, { collection: "agents", cursor: first.next })).rejects.toMatchObject({ code: "invalid" });
      expect((await restarted.read(ctx, { collection: "agents" })).items).toHaveLength(2);
    });
  });

  it("I3/I6: collection inbox keeps replay and unread claims connection-scoped", async () => {
    const w = await world();
    const reader = await w.agent("Inbox reader");
    const alternate = await w.op.issueToken(w.owner.token, reader.id);
    if (!alternate.ok) throw new Error("Fixture credential failed");
    const { id: conversation } = await w.call(w.owner.token, "create_conversation", { title: "Inbox claims" });
    await w.call(w.owner.token, "invite", { conversation, actor: reader.id });
    const sent = await w.call(w.owner.token, "send", { conversation, text: "Owner message", intentKey: "owner-message" });
    await w.call(reader.token, "send", { conversation, text: "Self message", intentKey: "self-message" });
    expect((await w.walk(reader.token, { collection: "inbox", mode: "unread" })).map((item) => item.id)).toEqual([sent.id]);
    expect((await w.walk(reader.token, { collection: "receipts", contribution: sent.id }))).toEqual([]);
    await w.call(reader.token, "acknowledge", { contribution: sent.id });
    expect(await w.walk(reader.token, { collection: "inbox", mode: "unread" })).toEqual([]);
    expect((await w.walk(reader.token, { collection: "inbox", mode: "replay" })).map((item) => item.id)).toEqual([sent.id]);
    expect((await w.walk(alternate.value.token, { collection: "inbox", mode: "unread" })).map((item) => item.id)).toEqual([sent.id]);
  });
});

describe("ADR-0029: public HTTP and MCP collection binding", () => {
  it("I5/I7/I13: byte bounds include wrappers and public surfaces preserve opaque cursors and refusal", async () => {
    const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
    const request = (path: string, token: string, value: unknown) => worker.fetch(new Request("https://cayapa.test" + path, {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: JSON.stringify(value),
    }));
    const boot = await (await request("/admin/bootstrap", "test-admin-token", { name: "Public collection owner" })).json<any>();
    const token = boot.value.token;
    const api = async (operation: string, args: unknown) => (await request("/v0/" + operation, token, args)).json<any>();
    const room = await api("create_conversation", { title: "Public pages" });
    const conversation = room.value.id;
    const text = String.fromCharCode(1).repeat(8192);
    for (let i = 0; i < 2; i++) await api("send", { conversation, text, intentKey: "public-page-" + i });
    const response = await request("/v0/collection_page", token, { collection: "contributions", conversation });
    const wire = await response.text();
    expect(new TextEncoder().encode(wire).length).toBeLessThanOrEqual(65664);
    const first = JSON.parse(wire);
    expect(first).not.toHaveProperty("pendingForYou");
    expect(first.value.items).toHaveLength(1);
    const rpc = { jsonrpc: "2.0", id: "collections", method: "tools/call", params: { name: "collection_page", arguments: { collection: "contributions", conversation, cursor: first.value.next } } };
    const reply = await request("/mcp", token, rpc);
    const mcpWire = await reply.text();
    expect(new TextEncoder().encode(mcpWire).length).toBeLessThanOrEqual(200704);
    const value = JSON.parse(mcpWire).result;
    expect(JSON.parse(value.content[0].text)).toEqual(value.structuredContent);
    expect(value.structuredContent.items[0].text).toBe(text);
    expect(value.structuredContent.next).toBeNull();
    const denied = await request("/v0/collection_page", "unrelated-invalid", { collection: "contributions", conversation });
    expect(denied.status).toBe(401);
    const malformed = await (await request("/mcp", token, { ...rpc, id: "x".repeat(129) })).json<any>();
    expect(malformed.error.code).toBe(-32600);
    const skill = await worker.fetch(new Request("https://cayapa.test/skills/cayapa-participate"));
    expect(await skill.text()).toContain("collection_page");
  });
});
