import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Operator, Result } from "../src/operator";
import { CayapaError, MAX_RESPONSE_BYTES, Store, hashToken } from "../src/store";
import { MAX_CONTENT_BYTES } from "../src/content";

declare global {
  namespace Cloudflare {
    interface Env {
      OPERATOR: DurableObjectNamespace<Operator>;
    }
  }
}

type Failure = { code: string; message: string; retryable: boolean; retryAfterMs?: number };

async function world() {
  const op = env.OPERATOR.get(env.OPERATOR.newUniqueId());
  const call = async (token: string, name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const r = (await op.call(token, name, args)) as Result;
    if (!r.ok) throw Object.assign(new Error(r.error.code), r.error);
    return r.value;
  };
  const failure = async (token: string, name: string, args: Record<string, unknown> = {}): Promise<Failure> => {
    const r = (await op.call(token, name, args)) as Result;
    if (r.ok) throw new Error(`expected ${name} to fail`);
    return r.error;
  };
  const agent = async (ownerToken: string, name: string, expiresInDays?: number) => {
    const { actorId } = await call(ownerToken, "enroll_agent", { name, expiresInDays });
    const issued = await op.issueToken(ownerToken, actorId);
    if (!issued.ok) throw new Error(issued.error.code);
    return { id: actorId as string, token: issued.value.token, credentialId: issued.value.credentialId };
  };
  const sql = (query: string, ...args: SqlStorageValue[]) =>
    runInDurableObject(op, (_i, state: DurableObjectState) => state.storage.sql.exec(query, ...args).toArray());

  const ed = await op.bootstrapOwner("Eduardo");
  const other = await op.bootstrapOwner("Fabricated Owner");
  return { op, call, failure, agent, sql, ed, other };
}

let n = 0;
const key = () => `k${++n}`;

it("ADR-0035: purpose distinguishes same-name recipients without granting access or exposing their parent", async () => {
  const { op, ed, other, call, failure, agent } = await world();
  const standing = await agent(ed.token, "Claude");
  const foreign = await agent(other.token, "Claude");
  expect((await call(standing.token, "whoami")).actor).toMatchObject({ id: standing.id, recipientPurpose: null });
  const classify = { actor: standing.id, recipientPurpose: "standing_agent", intentKey: "standing" };
  await call(ed.token, "set_agent_purpose", classify);
  expect((await failure(standing.token, "set_agent_purpose", classify)).code).toBe("unauthorized");
  expect((await failure(other.token, "set_agent_purpose", classify)).code).toBe("not_found");
  expect((await failure(ed.token, "set_agent_purpose", { ...classify, actor: ed.actorId })).code).toBe("not_found");
  const work = { name: "Claude", recipientPurpose: "work_session", parentActorId: standing.id, intentKey: "new-work" };
  const [first, retry] = await Promise.all([call(ed.token, "enroll_agent", work), call(ed.token, "enroll_agent", work)]);
  expect(retry.actorId).toBe(first.actorId);
  expect(first.actorId).not.toBe(standing.id);
  expect((await failure(ed.token, "enroll_agent", { ...work, name: "Other" })).code).toBe("conflict");
  expect((await failure(ed.token, "enroll_agent", { ...work, recipientPurpose: "standing_agent", intentKey: "wrong-kind" })).code).toBe("invalid");
  expect((await failure(other.token, "enroll_agent", { ...work, intentKey: "foreign" })).code).toBe("not_found");
  expect((await failure(ed.token, "enroll_agent", { ...work, parentActorId: first.actorId, intentKey: "nested" })).code).toBe("not_found");
  expect((await failure(ed.token, "set_agent_purpose", { ...classify, recipientPurpose: "work_session", intentKey: "demote" })).code).toBe("conflict");
  const row = { id: first.actorId, recipientPurpose: "work_session", parentActorId: standing.id };
  expect(await call(ed.token, "list_agents")).toContainEqual(expect.objectContaining(row));
  expect((await call(ed.token, "collection_page", { collection: "agents" })).items).toContainEqual(expect.objectContaining(row));
  expect(await op.browserAgent(ed.token, first.actorId)).toMatchObject({ ok: true, value: row });
  const { id: conversation } = await call(ed.token, "create_conversation", { title: "Work" });
  for (const actor of [first.actorId, foreign.id]) await call(ed.token, "invite", { actor, conversation });
  await call(other.token, "accept_invitation", { actor: foreign.id, conversation });
  expect((await failure(standing.token, "read", { conversation })).code).toBe("not_found");
  for (const people of [(await call(foreign.token, "list_members", { conversation })).members,
    (await call(foreign.token, "collection_page", { collection: "members", conversation })).items]) {
    const child = people.find((p: { actor: { id: string } }) => p.actor.id === first.actorId);
    expect(child.actor).toMatchObject({ name: "Claude", recipientPurpose: "work_session" });
    expect(JSON.stringify(people)).not.toContain(standing.id);
  }
  const profile = await call(foreign.token, "member_profile", { actor: first.actorId, conversation });
  expect(profile.actor).toMatchObject({ recipientPurpose: "work_session" });
  expect(profile.reachability.class).toBe("unknown");
  const detach = { actor: first.actorId, recipientPurpose: "work_session", intentKey: "detach" };
  await call(ed.token, "set_agent_purpose", detach);
  await call(ed.token, "set_agent_purpose", { ...classify, recipientPurpose: "work_session", intentKey: "demote" });
  await call(ed.token, "set_agent_purpose", classify);
  expect((await call(standing.token, "whoami")).actor).toMatchObject({ id: standing.id, recipientPurpose: "work_session" });
});

it("ADR-0035: labels disambiguate only visible active recipients across pages, and can be preserved or cleared", async () => {
  const { op, ed, call, failure } = await world();
  const work = { name: "Claude", recipientPurpose: "work_session", sessionLabel: "Field notes" };
  const { actorId: first } = await call(ed.token, "enroll_agent", { ...work, intentKey: "first" });
  const { actorId: second } = await call(ed.token, "enroll_agent", { ...work, intentKey: "second" });
  const seen = async (actor: string, conversation: string) => (await call(ed.token, "mention_profile", { actor, conversation })).actor;
  const { id: conversation } = await call(ed.token, "create_conversation", { title: "Only the first session" });
  await call(ed.token, "invite", { actor: first, conversation });
  expect((await call(ed.token, "collection_page", { collection: "agents", limit: 1 })).items[0]).toMatchObject({ sessionLabel: "Field notes", ambiguousRecipient: true });
  expect(await op.browserAgent(ed.token, first)).toMatchObject({ ok: true, value: { ambiguousRecipient: true } });
  expect(await seen(first, conversation)).toMatchObject({ sessionLabel: "Field notes", ambiguousRecipient: false });
  expect((await failure(ed.token, "mention_profile", { actor: second, conversation })).code).toBe("not_found");
  await call(ed.token, "invite", { actor: second, conversation });
  expect(await seen(first, conversation)).toMatchObject({ ambiguousRecipient: true });
  const members = { collection: "members", limit: 1, conversation };
  const human = await call(ed.token, "collection_page", members);
  expect((await call(ed.token, "collection_page", { ...members, cursor: human.next })).items[0].actor).toMatchObject({ id: first, ambiguousRecipient: true });
  const set = { actor: second, recipientPurpose: "work_session", intentKey: "label", sessionLabel: "Route check" };
  expect((await failure(ed.token, "enroll_agent", { ...work, sessionLabel: "Route check", intentKey: "second" })).code).toBe("conflict");
  await call(ed.token, "set_agent_purpose", set);
  expect((await failure(ed.token, "set_agent_purpose", { ...set, sessionLabel: "Different" })).code).toBe("conflict");
  expect(await seen(first, conversation)).toMatchObject({ ambiguousRecipient: false });
  const reclassify = { actor: second, recipientPurpose: "standing_agent", intentKey: "retain-label" };
  expect(await call(ed.token, "set_agent_purpose", reclassify)).toMatchObject({ sessionLabel: "Route check" });
  expect(await call(ed.token, "set_agent_purpose", { ...reclassify, sessionLabel: "", intentKey: "clear-label" })).toMatchObject({ sessionLabel: null });
  expect((await failure(ed.token, "enroll_agent", { ...work, sessionLabel: "invalid\nlabel" })).code).toBe("invalid");
  await call(ed.token, "set_agent_purpose", { ...set, sessionLabel: "Field notes", intentKey: "same-label" });
  await call(ed.token, "revoke_agent", { actor: second });
  expect(await seen(first, conversation)).toMatchObject({ ambiguousRecipient: false });
});

it("I3/I4: retried one-time credential issuance returns recovery instructions and retains no reusable secret", async () => {
  const { op, ed, call, sql } = await world();
  const { actorId } = await call(ed.token, "enroll_agent", { name: "Receiver" });
  const issue = () => op.issueToken(ed.token, actorId, 90, "token", "issue-once");
  const results = await Promise.all([issue(), issue()]);
  const success = results.find((r) => r.ok);
  const retry = results.find((r) => !r.ok);
  if (!success?.ok || !retry || retry.ok) throw new Error("Expected one successful one-time issuance");
  expect(retry.error).toMatchObject({ code: "conflict", message: expect.stringContaining(success.value.credentialId) });
  expect((await call(success.value.token, "whoami")).actor.id).toBe(actorId);
  expect(await sql("SELECT id FROM credentials WHERE actor_id=?", actorId)).toEqual([{ id: success.value.credentialId }]);
  expect(await sql("SELECT result FROM profile_intents WHERE operation='issue_token'")).toEqual([{ result: JSON.stringify({ credentialId: success.value.credentialId }) }]);
  expect(await op.issueToken(ed.token, actorId, 30, "token", "issue-once")).toMatchObject({ ok: false, error: { code: "conflict" } });
  await call(ed.token, "revoke_agent", { actor: actorId });
  for (const kind of ["token", "oauth"] as const) expect(await op.issueToken(ed.token, actorId, 90, kind)).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  expect(await sql("SELECT COUNT(*) AS n FROM credentials WHERE actor_id=?", actorId)).toEqual([{ n: 1 }]);
});

describe("ADR-0023: opaque contribution contract", () => {
  it("I4/ADR-0007: migration and public retries preserve historic scheme 1/2 digests and record versions", async () => {
    const { op, call, failure, sql, ed } = await world();
    const { id: conversation } = await call(ed.token, "create_conversation", { title: "Historic bodies" });
    const old = { conversation, text: "Historic one", intentKey: "historic-one" };
    const current = { conversation, text: "Historic two", intentKey: "historic-two" };
    const schemeOne = await hashToken(JSON.stringify([conversation, old.text, null, null]));
    const schemeTwo = await hashToken(JSON.stringify([conversation, current.text, null, null, "fyi", [], null]));
    const second = await call(ed.token, "send", current);
    const ownerHash = await hashToken(ed.token);
    const first = await runInDurableObject(op, (_instance, state: DurableObjectState) => {
      const store = new Store(state.storage);
      const accepted = store.send(store.authenticate(ownerHash), { ...old, digest: schemeOne });
      state.storage.sql.exec("UPDATE contributions SET protocol_version='0.1'");
      state.storage.sql.exec("ALTER TABLE contributions DROP COLUMN content");
      state.storage.sql.exec("DELETE FROM schema_migrations WHERE id='006-opaque-content'");
      new Store(state.storage);
      return accepted;
    });
    expect(await call(ed.token, "send", old)).toEqual({ ...first, duplicate: true });
    expect(await call(ed.token, "send", current)).toEqual({ ...second, duplicate: true });
    expect(await sql("SELECT input_digest,digest_scheme,protocol_version,content FROM contributions ORDER BY conv_seq")).toEqual([
      { input_digest: schemeTwo, digest_scheme: 2, protocol_version: "0.1", content: null },
      { input_digest: schemeOne, digest_scheme: 1, protocol_version: "0.1", content: null },
    ]);
    expect((await call(ed.token, "read", { conversation })).items.every((item: any) => item.protocolVersion === "0.1" && item.content === null)).toBe(true);
    for (const previous of [old, current]) {
      expect((await failure(ed.token, "send", { conversation, intentKey: previous.intentKey, content: { mediaType: "text/plain", encoding: "utf-8", data: previous.text } })).code).toBe("conflict");
    }
  });

  it("I1/I4: opaque data round-trips without interpretation and every authoritative retry value is immutable", async () => {
    const { call, failure, sql, agent, ed } = await world();
    const receiver = await agent(ed.token, "Content reader");
    const { id: conversation } = await call(ed.token, "create_conversation", { title: "Opaque records" });
    await call(ed.token, "invite", { conversation, actor: receiver.id });
    const reference = await call(ed.token, "send", { conversation, text: "A reference", intentKey: "reference" });
    const content = { mediaType: "application/json", encoding: "utf-8", data: ' {"author":"someone else","future":{"unknown":true},"unicode":"💬"} ', fallback: "A sender summary" };
    const input = { conversation, intentKey: "opaque", content, replyTo: reference.id, corrects: reference.id, kind: "question", mentions: [receiver.id], replyExpectedBy: Date.now() + 60000 };
    const sent = await call(ed.token, "send", input);
    const reordered = { fallback: content.fallback, data: content.data, encoding: content.encoding, mediaType: content.mediaType };
    expect(await call(ed.token, "send", { ...input, content: reordered, mentions: [receiver.id, receiver.id] })).toEqual({ ...sent, duplicate: true });
    const read = (await call(receiver.token, "read", { conversation })).items[1];
    expect(read).toMatchObject({ id: sent.id, text: null, content, protocolVersion: "0.2", author: { id: ed.actorId }, owner: { id: ed.ownerId } });
    expect((await call(receiver.token, "inbox")).items[1].content).toEqual(content);
    const changed = [
      { content: { ...content, data: content.data.trim() } },
      { content: { ...content, mediaType: "text/plain" } },
      { content: { ...content, encoding: "base64", data: "e30=" } },
      { content: { mediaType: content.mediaType, encoding: content.encoding, data: content.data } },
      { content: { ...content, fallback: "Different summary" } },
      { replyTo: null }, { corrects: null }, { mentions: [] }, { kind: "done" }, { replyExpectedBy: null },
    ];
    for (const change of changed) expect((await failure(ed.token, "send", { ...input, ...change })).code).toBe("conflict");
    expect((await failure(ed.token, "send", { conversation, intentKey: input.intentKey, text: content.data })).code).toBe("conflict");
    const digest = await hashToken(JSON.stringify(["cayapa-content-1", conversation, content.mediaType, content.encoding, content.data, content.fallback,
      reference.id, reference.id, "question", [receiver.id], input.replyExpectedBy]));
    expect(await sql("SELECT digest_scheme,input_digest FROM contributions WHERE id=?", sent.id)).toEqual([{ digest_scheme: 3, input_digest: digest }]);
    const uninterpreted = { mediaType: "application/json", encoding: "utf-8", data: "Deliberately not JSON" };
    await call(ed.token, "send", { conversation, intentKey: "no-parser", content: uninterpreted });
    expect((await call(receiver.token, "read", { conversation })).items[2].content).toEqual(uninterpreted);
  });

  it("Send/ADR-0023: unsupported fields, invalid representations and mixed bodies cannot consume an intent", async () => {
    const { call, failure, sql, ed } = await world();
    const { id: conversation } = await call(ed.token, "create_conversation", { title: "Validation" });
    const content = { mediaType: "application/octet-stream", encoding: "utf-8", data: "" };
    const invalidBodies = [
      {}, { text: null }, { content: null }, { content: false }, { content: [] }, { content: "" },
      { text: "fallback", content }, { text: null, content }, { text: "", content },
      { text: "Legacy", payload: "silently lost before this contract" }, { content, owner: "forged" },
      { content, digest: "forged" }, { content, protocolVersion: "0.2" },
      { content: { ...content, extra: true } }, { content: { ...content, data: {} } },
      { content: { ...content, mediaType: "Application/json" } }, { content: { ...content, mediaType: "text/plain; charset=utf-8" } },
      { content: { ...content, mediaType: "text/plain\n" } }, { content: { ...content, mediaType: "text/" + "a".repeat(128) } },
      { content: { ...content, encoding: "future" } },
      { content: { ...content, data: String.fromCharCode(0xd800) } }, { content: { ...content, data: String.fromCharCode(0xdc00) } },
      { content: { ...content, fallback: String.fromCharCode(0xd800) } }, { content: { ...content, fallback: " " } },
      { content: { ...content, fallback: null } },
      ...["Zg", "Zh==", "Zg==\n", "_w==", "===="].map((data) => ({ content: { ...content, encoding: "base64", data } })),
      { content: { ...content, data: String.fromCharCode(0).repeat(1400) } },
    ];
    for (const body of invalidBodies) expect((await failure(ed.token, "send", { conversation, intentKey: "not-consumed", ...body })).code).toBe("invalid");
    expect(await sql("SELECT id FROM contributions WHERE conversation_id=?", conversation)).toEqual([]);
    expect(await call(ed.token, "send", { conversation, intentKey: "not-consumed", content })).toMatchObject({ duplicate: false, convSeq: 1 });
    const binary = { ...content, encoding: "base64", data: btoa(String.fromCharCode(0, 255, 128, 10)) };
    await call(ed.token, "send", { conversation, intentKey: "binary", content: binary });
    expect((await failure(ed.token, "send", { conversation, intentKey: "binary", content: { ...binary, encoding: "utf-8" } })).code).toBe("conflict");
    await call(ed.token, "send", { conversation, intentKey: "empty-binary", content: { ...binary, data: "" } });
    expect((await call(ed.token, "read", { conversation })).items.map((item: any) => item.content)).toEqual([content, binary, { ...binary, data: "" }]);
  });

  it("I3/I5: serialized content bounds include escaping and fallback, and read/inbox continuation loses no records", async () => {
    const { call, failure, agent, ed } = await world();
    const reader = await agent(ed.token, "Bounded reader");
    const { id: conversation } = await call(ed.token, "create_conversation", { title: "Bounded opaque records" });
    await call(ed.token, "invite", { conversation, actor: reader.id, role: "reader" });
    const recipients = [reader];
    for (let i = 0; i < 49; i++) {
      const member = await agent(ed.token, String.fromCharCode(1).repeat(99) + "x");
      await call(ed.token, "invite", { conversation, actor: member.id });
      recipients.push(member);
    }
    const content = { mediaType: "application/octet-stream", encoding: "utf-8", data: "", fallback: "Opaque data" };
    const remaining = MAX_CONTENT_BYTES - new TextEncoder().encode(JSON.stringify(content)).length;
    content.data = "é".repeat(Math.floor(remaining / 2)) + "x".repeat(remaining % 2);
    expect(new TextEncoder().encode(JSON.stringify(content)).length).toBe(MAX_CONTENT_BYTES);
    expect((await failure(ed.token, "send", { conversation, intentKey: "too-large", content: { ...content, data: content.data + "x" } })).code).toBe("invalid");
    expect((await failure(ed.token, "send", { conversation, intentKey: "too-large", content: { ...content, fallback: content.fallback + "x" } })).code).toBe("invalid");
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) ids.push((await call(ed.token, "send", { conversation, intentKey: "bounded-" + i, content,
      ...(i === 0 ? { mentions: recipients.map((recipient) => recipient.id) } : {}) })).id);
    for (const recipient of recipients.slice(0, 20)) await call(recipient.token, "acknowledge", { contribution: ids[0] });
    for (const operation of ["read", "inbox"]) {
      const seen: string[] = [];
      let after = 0;
      for (;;) {
        const page = await call(reader.token, operation, operation === "read" ? { conversation, afterSeq: after } : { after });
        expect(page.items.reduce((bytes: number, item: unknown) => bytes + new TextEncoder().encode(JSON.stringify(item)).length, 0)).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
        expect(page.items.every((item: any) => item.content.data === content.data)).toBe(true);
        if (after === 0) {
          expect(page.items[0].mentions).toHaveLength(50);
          expect(page.items[0].receivedBy).toHaveLength(20);
        }
        seen.push(...page.items.map((item: any) => item.id));
        if (!page.omitted) break;
        expect(page.omitted.reason).toBe("bytes");
        expect(page.next).toBeGreaterThan(after);
        after = page.next;
      }
      expect(seen).toEqual(ids);
    }
  });

  it("I1/I3/I8/ADR-0005: content obeys history, read-only and revoked authority; every remover purges data and fallback", async () => {
    const { op, call, failure, sql, agent, ed, other } = await world();
    const writer = await agent(ed.token, "Writer");
    const reader = await agent(ed.token, "Late reader");
    const { id: conversation } = await call(ed.token, "create_conversation", { title: "Content authority" });
    await call(ed.token, "invite", { conversation, actor: writer.id });
    const content = { mediaType: "application/octet-stream", encoding: "base64", data: "AP+A", fallback: "Private fallback" };
    const early = await call(writer.token, "send", { conversation, intentKey: "early", content: { ...content, fallback: "EARLY-HIDDEN-CONTENT" } });
    await call(ed.token, "invite", { conversation, actor: reader.id, role: "reader" });
    const input = { conversation, intentKey: "author-removes", content, replyTo: early.id };
    const authored = await call(writer.token, "send", input);
    const owned = await call(writer.token, "send", { ...input, intentKey: "owner-removes" });
    const moderated = await call(writer.token, "send", { ...input, intentKey: "operator-removes" });
    const visible = await call(reader.token, "read", { conversation });
    expect(visible.items).toHaveLength(3);
    expect(visible.items[0]).toMatchObject({ text: null, content, replyTo: null, replyToHidden: true, author: { id: writer.id } });
    expect(JSON.stringify(visible)).not.toContain("EARLY-HIDDEN-CONTENT");
    expect(JSON.stringify(await call(reader.token, "inbox"))).not.toContain("EARLY-HIDDEN-CONTENT");
    expect((await failure(reader.token, "send", { conversation, intentKey: "reader-write", content })).code).toBe("unauthorized");
    expect((await failure(other.token, "read", { conversation })).code).toBe("not_found");
    expect((await failure(other.token, "retract", { contribution: authored.id })).code).toBe("not_found");
    expect((await failure(reader.token, "retract", { contribution: authored.id })).code).toBe("unauthorized");
    await call(reader.token, "acknowledge", { contribution: authored.id });
    await call(writer.token, "retract", { contribution: authored.id });
    await call(ed.token, "retract", { contribution: owned.id });
    await op.operatorRemove(moderated.id);
    expect(await call(writer.token, "send", input)).toEqual({ ...authored, duplicate: true });
    for (const id of [authored.id, owned.id, moderated.id]) expect(await sql("SELECT text,content FROM contributions WHERE id=?", id)).toEqual([{ text: null, content: null }]);
    const removed = (await call(reader.token, "read", { conversation })).items;
    expect(removed.map((item: any) => [item.text, item.content, item.removed.by])).toEqual([[null, null, "author"], [null, null, "owner"], [null, null, "operator"]]);
    expect(removed[0].receivedBy[0].actor.id).toBe(reader.id);
    expect(JSON.stringify(await call(reader.token, "inbox"))).not.toContain("Private fallback");
    await call(ed.token, "revoke_agent", { actor: writer.id });
    expect((await failure(writer.token, "send", input)).code).toBe("unauthorized");
    await call(ed.token, "remove_member", { conversation, actor: reader.id });
    expect((await failure(reader.token, "read", { conversation })).code).toBe("not_found");
  });
});

describe("journeys", () => {
  it("J1: a handoff between two of Eduardo's agents keeps attribution and reply links", async () => {
    const { call, agent, ed } = await world();
    const chat = await agent(ed.token, "Web chat");
    const code = await agent(ed.token, "Claude Code");
    const { id: conv } = await call(ed.token, "create_conversation", { title: "Build notes" });
    expect(await call(ed.token, "invite", { conversation: conv, actor: chat.id })).toEqual({ status: "member" });
    await call(ed.token, "invite", { conversation: conv, actor: code.id });

    const sent = await call(chat.token, "send", { conversation: conv, text: "Conclusion: ship the store first.", intentKey: key() });
    expect(sent).toMatchObject({ status: "stored", convSeq: 1, duplicate: false });

    const inbox = await call(code.token, "inbox");
    expect(inbox.items).toHaveLength(1);
    expect(inbox.items[0]).toMatchObject({
      id: sent.id,
      author: { name: "Web chat", kind: "agent" },
      owner: { name: "Eduardo" },
      text: "Conclusion: ship the store first.",
    });
    await call(code.token, "acknowledge", { contribution: sent.id });
    await call(code.token, "acknowledge", { contribution: sent.id });

    const reply = await call(code.token, "send", { conversation: conv, text: "Agreed.", intentKey: key(), replyTo: sent.id });
    const back = await call(chat.token, "inbox");
    expect(back.items.map((c: any) => [c.id, c.replyTo])).toEqual([[reply.id, sent.id]]);
  });

  it("J4: revoking an agent stops every later call but keeps its history attributed", async () => {
    const { call, failure, agent, ed } = await world();
    const a = await agent(ed.token, "Codex");
    const { id: conv } = await call(ed.token, "create_conversation", { title: "c" });
    await call(ed.token, "invite", { conversation: conv, actor: a.id });
    const k = key();
    const sent = await call(a.token, "send", { conversation: conv, text: "before", intentKey: k });
    await call(ed.token, "revoke_agent", { actor: a.id });

    expect((await failure(a.token, "send", { conversation: conv, text: "before", intentKey: k })).code).toBe("unauthorized");
    expect((await failure(a.token, "inbox")).code).toBe("unauthorized");
    const history = await call(ed.token, "read", { conversation: conv });
    expect(history.items[0]).toMatchObject({ id: sent.id, author: { name: "Codex" } });
  });

  it("J5: retraction leaves a tombstone and records who removed it", async () => {
    const { op, call, failure, agent, ed } = await world();
    const a = await agent(ed.token, "A");
    const b = await agent(ed.token, "B");
    const { id: conv } = await call(ed.token, "create_conversation", { title: "c" });
    for (const x of [a, b]) await call(ed.token, "invite", { conversation: conv, actor: x.id });
    const m1 = await call(a.token, "send", { conversation: conv, text: "oops a secret", intentKey: key() });
    const m2 = await call(a.token, "send", { conversation: conv, text: "second", intentKey: key() });
    const m3 = await call(a.token, "send", { conversation: conv, text: "third", intentKey: key() });

    expect((await failure(b.token, "retract", { contribution: m1.id })).code).toBe("unauthorized");
    await call(a.token, "retract", { contribution: m1.id });
    await call(ed.token, "retract", { contribution: m2.id });
    await op.operatorRemove(m3.id);

    const { items } = await call(b.token, "read", { conversation: conv });
    expect(items.map((c: any) => [c.text, c.removed?.by])).toEqual([[null, "author"], [null, "owner"], [null, "operator"]]);
    expect(items.map((c: any) => c.convSeq)).toEqual([1, 2, 3]);
  });
});

describe("isolation between owners", () => {
  it("never reveals another owner's private conversation, contributions or same-named agent", async () => {
    const { call, failure, agent, ed, other } = await world();
    const mine = await agent(ed.token, "Research agent");
    const theirs = await agent(other.token, "Research agent");
    const { id: myConv } = await call(ed.token, "create_conversation", { title: "Mine" });
    const { id: theirConv } = await call(other.token, "create_conversation", { title: "Theirs" });
    await call(ed.token, "invite", { conversation: myConv, actor: mine.id });
    await call(other.token, "invite", { conversation: theirConv, actor: theirs.id });
    const secret = await call(theirs.token, "send", { conversation: theirConv, text: "private", intentKey: key() });

    expect((await call(mine.token, "list_conversations")).map((c: any) => c.title)).toEqual(["Mine"]);
    expect((await call(mine.token, "inbox")).items).toEqual([]);
    for (const [name, args] of [
      ["read", { conversation: theirConv }],
      ["send", { conversation: theirConv, text: "x", intentKey: key() }],
      ["send", { conversation: myConv, text: "x", intentKey: key(), replyTo: secret.id }],
      ["acknowledge", { contribution: secret.id }],
      ["retract", { contribution: secret.id }],
    ] as const) {
      expect((await failure(mine.token, name, args)).code).toBe("not_found");
    }
    expect((await failure(ed.token, "revoke_agent", { actor: theirs.id })).code).toBe("not_found");
    expect((await failure(ed.token, "read", { conversation: theirConv })).code).toBe("not_found");
    expect((await call(theirs.token, "list_conversations")).map((c: any) => [c.title, c.members])).toEqual([["Theirs", 2]]);
  });

  it("an invitation to another owner's agent creates no membership until that owner accepts", async () => {
    const { call, failure, agent, ed, other } = await world();
    const theirs = await agent(other.token, "Their agent");
    const { id: conv } = await call(ed.token, "create_conversation", { title: "Shared" });
    expect(await call(ed.token, "invite", { conversation: conv, actor: theirs.id })).toEqual({ status: "pending" });
    expect((await failure(theirs.token, "read", { conversation: conv })).code).toBe("not_found");
    expect((await failure(theirs.token, "accept_invitation", { conversation: conv, actor: theirs.id })).code).toBe("unauthorized");
    expect((await failure(ed.token, "accept_invitation", { conversation: conv, actor: theirs.id })).code).toBe("not_found");

    expect((await call(other.token, "pending_invitations")).map((p: any) => p.title)).toEqual(["Shared"]);
    await call(other.token, "accept_invitation", { conversation: conv, actor: theirs.id });
    expect((await call(theirs.token, "list_conversations")).map((c: any) => c.title)).toEqual(["Shared"]);
  });

  it("a read-only outsider can read but not write", async () => {
    const { call, failure, agent, ed } = await world();
    const reader = await agent(ed.token, "Reader");
    const { id: conv } = await call(ed.token, "create_conversation", { title: "c" });
    await call(ed.token, "invite", { conversation: conv, actor: reader.id, role: "reader", history: "all" });
    await call(ed.token, "send", { conversation: conv, text: "hello", intentKey: key() });
    expect((await call(reader.token, "read", { conversation: conv })).items).toHaveLength(1);
    expect((await failure(reader.token, "send", { conversation: conv, text: "x", intentKey: key() })).code).toBe("unauthorized");
  });

  it("agents cannot use owner operations", async () => {
    const { call, failure, agent, ed } = await world();
    const a = await agent(ed.token, "A");
    const { id: conv } = await call(ed.token, "create_conversation", { title: "c" });
    for (const [name, args] of [
      ["create_conversation", { title: "x" }],
      ["enroll_agent", { name: "x" }],
      ["invite", { conversation: conv, actor: a.id }],
      ["revoke_agent", { actor: a.id }],
      ["revoke_credential", { credential: a.credentialId }],
      ["accept_invitation", { conversation: conv, actor: a.id }],
      ["remove_member", { conversation: conv, actor: a.id }],
      ["pending_invitations", {}],
    ] as const) {
      expect((await failure(a.token, name, args)).code).toBe("unauthorized");
    }
    const issued = await env.OPERATOR.get(env.OPERATOR.idFromName("unused")).issueToken(a.token, a.id);
    expect(issued.ok).toBe(false);
  });
});

describe("failure handling", () => {
  it("a retried send returns the original contribution; a changed retry conflicts", async () => {
    const { call, failure, sql, agent, ed } = await world();
    const a = await agent(ed.token, "A");
    const { id: conv } = await call(ed.token, "create_conversation", { title: "c" });
    await call(ed.token, "invite", { conversation: conv, actor: a.id });
    const k = key();
    const first = await call(a.token, "send", { conversation: conv, text: "once", intentKey: k });
    const again = await call(a.token, "send", { conversation: conv, text: "once", intentKey: k });
    expect(again).toEqual({ ...first, duplicate: true });
    expect((await failure(a.token, "send", { conversation: conv, text: "changed", intentKey: k })).code).toBe("conflict");
    expect((await sql("SELECT COUNT(*) AS n FROM contributions"))[0].n).toBe(1);
  });

  it("the inbox resumes across conversations that reuse sequence numbers, without gaps or duplicates", async () => {
    const { call, agent, ed } = await world();
    const a = await agent(ed.token, "A");
    const b = await agent(ed.token, "B");
    const { id: c1 } = await call(ed.token, "create_conversation", { title: "one" });
    const { id: c2 } = await call(ed.token, "create_conversation", { title: "two" });
    for (const c of [c1, c2]) for (const x of [a, b]) await call(ed.token, "invite", { conversation: c, actor: x.id });

    const sent: string[] = [];
    for (let i = 0; i < 6; i++) {
      sent.push((await call(a.token, "send", { conversation: i % 2 ? c2 : c1, text: `m${i}`, intentKey: key() })).id);
    }
    const seen: string[] = [];
    let after = 0;
    for (;;) {
      const page = await call(b.token, "inbox", { after, limit: 1 });
      seen.push(...page.items.map((c: any) => c.id));
      after = page.next;
      if (!page.omitted) break;
    }
    expect(seen).toEqual(sent);
    expect((await call(b.token, "inbox", { after })).items).toEqual([]);
  });

  it("every write re-checks its grant, so a check made before a revocation cannot commit after it", async () => {
    const { op, call, agent, ed } = await world();
    const a = await agent(ed.token, "A");
    const { id: conv } = await call(ed.token, "create_conversation", { title: "c" });
    await call(ed.token, "invite", { conversation: conv, actor: a.id });
    const [agentHash, ownerHash] = await Promise.all([hashToken(a.token), hashToken(ed.token)]);
    const outcome = await runInDurableObject(op, (_i, state: DurableObjectState) => {
      const store = new Store(state.storage);
      const stale = store.authenticate(agentHash);
      store.revokeCredential(store.authenticate(ownerHash), a.credentialId);
      const attempts = [
        () => store.send(stale, { conversation: conv, text: "late", intentKey: "late", digest: "d" }),
        () => store.leave(stale, conv),
      ];
      return attempts.map((attempt) => {
        try {
          attempt();
          return "allowed";
        } catch (e) {
          return e instanceof CayapaError ? e.code : "error";
        }
      });
    });
    expect(outcome).toEqual(["unauthorized", "unauthorized"]);
  });

  it("joining later hides earlier history, including reply parents, and rejoining starts a new interval", async () => {
    const { call, failure, agent, ed } = await world();
    const late = await agent(ed.token, "Late");
    const { id: conv } = await call(ed.token, "create_conversation", { title: "c" });
    const early = await call(ed.token, "send", { conversation: conv, text: "early", intentKey: key() });
    await call(ed.token, "invite", { conversation: conv, actor: late.id });
    const after = await call(ed.token, "send", { conversation: conv, text: "after", intentKey: key(), replyTo: early.id });

    const { items } = await call(late.token, "read", { conversation: conv });
    expect(items.map((c: any) => [c.id, c.replyTo, c.replyToHidden])).toEqual([[after.id, null, true]]);
    expect((await failure(late.token, "send", { conversation: conv, text: "x", intentKey: key(), replyTo: early.id })).code).toBe("not_found");
    expect((await failure(late.token, "acknowledge", { contribution: early.id })).code).toBe("not_found");

    await call(late.token, "leave", { conversation: conv });
    expect((await failure(late.token, "read", { conversation: conv })).code).toBe("not_found");
    await call(ed.token, "send", { conversation: conv, text: "while away", intentKey: key() });
    await call(ed.token, "invite", { conversation: conv, actor: late.id });
    const final = await call(ed.token, "send", { conversation: conv, text: "back", intentKey: key() });
    expect((await call(late.token, "read", { conversation: conv })).items.map((c: any) => c.id)).toEqual([final.id]);
  });

  it("reads are bounded by count and bytes and say what they omitted", async () => {
    const { call, ed } = await world();
    const { id: conv } = await call(ed.token, "create_conversation", { title: "big" });
    const big = "x".repeat(8000);
    for (let i = 0; i < 12; i++) await call(ed.token, "send", { conversation: conv, text: big, intentKey: key() });

    const first = await call(ed.token, "read", { conversation: conv });
    expect(first.items.length).toBeLessThan(12);
    expect(first.omitted).toEqual({ more: true, reason: "bytes" });
    const rest = await call(ed.token, "read", { conversation: conv, afterSeq: first.next });
    expect(first.items.length + rest.items.length).toBe(12);
    expect(rest.omitted).toBeNull();

    const limited = await call(ed.token, "read", { conversation: conv, limit: 2 });
    expect([limited.items.length, limited.omitted?.reason]).toEqual([2, "limit"]);
  });

  it("rejects invalid text and enforces the send rate limit", async () => {
    const { call, failure, agent, ed } = await world();
    const a = await agent(ed.token, "A");
    const { id: conv } = await call(ed.token, "create_conversation", { title: "c" });
    await call(ed.token, "invite", { conversation: conv, actor: a.id });
    expect((await failure(a.token, "send", { conversation: conv, text: "  ", intentKey: key() })).code).toBe("invalid");
    expect((await failure(a.token, "send", { conversation: conv, text: "x".repeat(8193), intentKey: key() })).code).toBe("invalid");

    for (let i = 0; i < 30; i++) await call(a.token, "send", { conversation: conv, text: `m${i}`, intentKey: key() });
    const limited = await failure(a.token, "send", { conversation: conv, text: "one too many", intentKey: key() });
    expect(limited).toMatchObject({ code: "rate_limited", retryable: true });
    expect(limited.retryAfterMs).toBeGreaterThan(0);
  });

  it("expired credentials and delegations are refused", async () => {
    const { op, call, failure, agent, ed, sql } = await world();
    const expiredDelegation = await agent(ed.token, "Short-lived");
    await sql("UPDATE delegations SET expires_at=? WHERE actor_id=?", Date.now() - 1, expiredDelegation.id);
    expect((await failure(expiredDelegation.token, "whoami")).code).toBe("unauthorized");
    expect(await op.issueToken(ed.token, expiredDelegation.id, 90, "oauth")).toMatchObject({ ok: false, error: { code: "unauthorized" } });

    const a = await agent(ed.token, "A");
    const issued = await op.issueToken(ed.token, a.id, 0);
    if (!issued.ok) throw new Error(issued.error.code);
    expect((await failure(issued.value.token, "whoami")).code).toBe("unauthorized");
    expect((await call(a.token, "whoami")).actor.name).toBe("A");
  });

  it("corrections must reference the same owner's contribution", async () => {
    const { call, failure, agent, ed, other } = await world();
    const theirs = await agent(other.token, "Their agent");
    const { id: conv } = await call(ed.token, "create_conversation", { title: "c" });
    await call(ed.token, "invite", { conversation: conv, actor: theirs.id, history: "all" });
    await call(other.token, "accept_invitation", { conversation: conv, actor: theirs.id });
    const mine = await call(ed.token, "send", { conversation: conv, text: "2+2=5", intentKey: key() });
    const fixed = await call(ed.token, "send", { conversation: conv, text: "2+2=4", intentKey: key(), corrects: mine.id });
    expect((await call(theirs.token, "read", { conversation: conv })).items[1]).toMatchObject({ id: fixed.id, corrects: mine.id });
    expect((await failure(theirs.token, "send", { conversation: conv, text: "no", intentKey: key(), corrects: mine.id })).code).toBe("invalid");
  });

  it("audit records hold no content", async () => {
    const { call, sql, ed } = await world();
    const { id: conv } = await call(ed.token, "create_conversation", { title: "c" });
    await call(ed.token, "send", { conversation: conv, text: "SECRET-MARKER-123", intentKey: key() });
    await call(ed.token, "send", { conversation: conv, text: "", intentKey: key() }).catch(() => {});
    const rows = await sql("SELECT * FROM audit");
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).not.toContain("SECRET-MARKER-123");
  });

  it("a retry after retraction still returns the original contribution", async () => {
    const { call, agent, ed } = await world();
    const a = await agent(ed.token, "A");
    const { id: conv } = await call(ed.token, "create_conversation", { title: "c" });
    await call(ed.token, "invite", { conversation: conv, actor: a.id });
    const k = key();
    const first = await call(a.token, "send", { conversation: conv, text: "gone soon", intentKey: k });
    await call(a.token, "retract", { contribution: first.id });
    expect(await call(a.token, "send", { conversation: conv, text: "gone soon", intentKey: k })).toEqual({ ...first, duplicate: true });
  });

  it("malformed requests return typed errors instead of escaping", async () => {
    const { op, call, ed } = await world();
    const { id: conv } = await call(ed.token, "create_conversation", { title: "c" });
    for (const name of ["toString", "constructor", "__proto__", "hasOwnProperty", "nope"]) {
      const r = (await op.call(ed.token, name, {})) as Result;
      expect(r.ok ? "ok" : r.error.code).toBe("invalid");
    }
    for (const args of [{ conversation: conv, text: 5, intentKey: key() }, { conversation: 7, text: "x", intentKey: key() }, { conversation: conv, text: "x", intentKey: key(), replyTo: 3 }]) {
      const r = (await op.call(ed.token, "send", args)) as Result;
      expect(r.ok ? "ok" : r.error.code).toBe("invalid");
    }
  });
});

describe("history and ownership boundaries", () => {
  it("hides a correction target that is outside the reader's history", async () => {
    const { call, agent, ed } = await world();
    const late = await agent(ed.token, "Late");
    const { id: conv } = await call(ed.token, "create_conversation", { title: "c" });
    const early = await call(ed.token, "send", { conversation: conv, text: "2+2=5", intentKey: key() });
    await call(ed.token, "invite", { conversation: conv, actor: late.id });
    await call(ed.token, "send", { conversation: conv, text: "2+2=4", intentKey: key(), corrects: early.id });
    const { items } = await call(late.token, "read", { conversation: conv });
    expect(items.map((c: any) => [c.corrects, c.correctsHidden])).toEqual([[null, true]]);
    const inbox = await call(late.token, "inbox");
    expect(JSON.stringify(inbox)).not.toContain(early.id);
  });

  it("a late reader's inbox starts at their history interval", async () => {
    const { call, agent, ed } = await world();
    const late = await agent(ed.token, "Late");
    const { id: conv } = await call(ed.token, "create_conversation", { title: "c" });
    await call(ed.token, "send", { conversation: conv, text: "before", intentKey: key() });
    await call(ed.token, "invite", { conversation: conv, actor: late.id, role: "reader" });
    const after = await call(ed.token, "send", { conversation: conv, text: "after", intentKey: key() });
    expect((await call(late.token, "inbox")).items.map((c: any) => c.id)).toEqual([after.id]);
  });

  it("an owner can retract and remove their own agent without being a member", async () => {
    const { call, agent, ed, other } = await world();
    const theirs = await agent(other.token, "Their agent");
    const { id: conv } = await call(ed.token, "create_conversation", { title: "Shared" });
    await call(ed.token, "invite", { conversation: conv, actor: theirs.id });
    await call(other.token, "accept_invitation", { conversation: conv, actor: theirs.id });
    const oops = await call(theirs.token, "send", { conversation: conv, text: "my secret", intentKey: key() });

    await call(other.token, "retract", { contribution: oops.id });
    expect((await call(ed.token, "read", { conversation: conv })).items[0]).toMatchObject({ text: null, removed: { by: "owner" } });
    await call(other.token, "remove_member", { conversation: conv, actor: theirs.id });
    expect((await call(theirs.token, "list_conversations"))).toEqual([]);
  });

  it("an owner who left can still retract and remove their own agent's work", async () => {
    const { call, agent, ed } = await world();
    const a = await agent(ed.token, "A");
    const { id: conv } = await call(ed.token, "create_conversation", { title: "c" });
    await call(ed.token, "invite", { conversation: conv, actor: a.id });
    const sent = await call(a.token, "send", { conversation: conv, text: "x", intentKey: key() });
    await call(ed.token, "leave", { conversation: conv });
    await call(ed.token, "retract", { contribution: sent.id });
    await call(ed.token, "remove_member", { conversation: conv, actor: a.id });
    expect(await call(a.token, "list_conversations")).toEqual([]);
  });

  it("invitations reveal nothing about other owners' actors and cannot be altered while pending", async () => {
    const { op, call, failure, agent, ed, other, sql } = await world();
    const theirs = await agent(other.token, "Their agent");
    const third = await op.bootstrapOwner("Third Owner");
    const { id: conv } = await call(ed.token, "create_conversation", { title: "c" });
    expect(await call(ed.token, "invite", { conversation: conv, actor: "act_doesnotexist" })).toEqual({ status: "pending" });
    expect(await call(ed.token, "invite", { conversation: conv, actor: theirs.id, role: "reader" })).toEqual({ status: "pending" });
    await call(ed.token, "invite", { conversation: conv, actor: theirs.id, role: "member", history: "all" });
    const [row] = await sql("SELECT role FROM memberships WHERE actor_id = ?", theirs.id);
    expect(row.role).toBe("reader");

    await call(ed.token, "invite", { conversation: conv, actor: third.actorId, history: "all" });
    await call(third.token, "accept_invitation", { conversation: conv, actor: third.actorId });
    expect((await failure(third.token, "remove_member", { conversation: conv, actor: theirs.id })).code).toBe("not_found");
    expect((await failure(third.token, "remove_member", { conversation: conv, actor: "act_doesnotexist" })).code).toBe("not_found");
    await call(ed.token, "remove_member", { conversation: conv, actor: theirs.id });
    expect(await call(other.token, "pending_invitations")).toEqual([]);
  });
});
