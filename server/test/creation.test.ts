import { runInDurableObject } from "cloudflare:test";
import { env, exports as workerExports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Operator, Result } from "../src/operator";
import { CayapaError, Store, hashToken } from "../src/store";
import { CREATION_MUTATION_RETENTION_MS, MAX_CREATION_MUTATION_EVIDENCE } from "../src/creation-policy";

const DAY = 86400000;

async function world() {
  const op = (env.OPERATOR as DurableObjectNamespace<Operator>).get(env.OPERATOR.newUniqueId());
  const call = async (token: string, name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const result = await op.call(token, name, args) as Result;
    if (!result.ok) throw Object.assign(new Error(result.error.message), result.error);
    return result.value;
  };
  const failure = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const result = await op.call(token, name, args) as Result;
    if (result.ok) throw new Error(`Expected ${name} to fail`);
    return result.error;
  };
  const agent = async (token: string, name: string) => {
    const made = await call(token, "enroll_agent", { name });
    const issued = await op.issueToken(token, made.actorId);
    if (!issued.ok) throw new Error(issued.error.code);
    return { id: made.actorId as string, token: issued.value.token, credential: issued.value.credentialId };
  };
  const sql = (query: string, ...args: SqlStorageValue[]) => runInDurableObject(op, (_instance, state: DurableObjectState) => state.storage.sql.exec(query, ...args).toArray());
  const owner = await op.bootstrapOwner("Creation owner");
  const other = await op.bootstrapOwner("Other owner");
  const creator = await agent(owner.token, "Creator");
  const peer = await agent(owner.token, "Peer");
  const grant = (readership = "excluded", expectedRevision = 0, maxConversations = 10) => ({ actor: creator.id, ownerReadership: readership,
    expiresAt: Date.now() + 30 * DAY, maxConversations, expectedRevision, intentKey: crypto.randomUUID() });
  const create = (grantRevision = 1, intentKey: string = crypto.randomUUID()) => ({ grantRevision, title: "Private handoff", targets: [peer.id], intentKey });
  return { op, call, failure, agent, sql, owner, other, creator, peer, grant, create };
}

describe("ADR-0031: standing same-owner creation", () => {
  it("I1/I3/I10: requires an explicit owner choice and never exposes broad owner authority", async () => {
    const f = await world();
    expect(await f.call(f.creator.token, "get_creation_grant")).toMatchObject({ revision: 0, grant: null });
    expect((await f.failure(f.owner.token, "get_creation_grant")).code).toBe("invalid");
    expect((await f.failure(f.creator.token, "collection_page", { collection: "creation_targets", grantRevision: 1 })).code).toBe("unauthorized");
    expect((await f.failure(f.creator.token, "create_agent_conversation", f.create())).code).toBe("unauthorized");
    const input = f.grant();
    for (const choice of [undefined, null, "", "owner", false]) expect((await f.failure(f.owner.token, "set_creation_grant", { ...input, ownerReadership: choice })).code).toBe("invalid");
    expect((await f.failure(f.creator.token, "set_creation_grant", input)).code).toBe("unauthorized");
    expect((await f.failure(f.other.token, "set_creation_grant", input)).code).toBe("not_found");
    expect((await f.failure(f.other.token, "get_creation_grant", { actor: f.creator.id })).code).toBe("not_found");
    expect((await f.failure(f.creator.token, "get_creation_grant", { actor: f.peer.id })).code).toBe("not_found");
    expect((await f.failure(f.creator.token, "create_conversation", { title: "Still owner-only" })).code).toBe("unauthorized");
    expect((await f.failure(f.owner.token, "create_agent_conversation", f.create())).code).toBe("unauthorized");
    expect((await f.failure(f.owner.token, "set_creation_grant", { ...input, owner: f.other.ownerId })).code).toBe("invalid");
    expect(await f.sql("SELECT * FROM creation_grants")).toEqual([]);
  });

  it("I1/I2/I3: both readership choices bind exact initial membership without changing older rooms", async () => {
    const f = await world();
    await f.call(f.owner.token, "set_creation_grant", f.grant("excluded"));
    const hidden = await f.call(f.creator.token, "create_agent_conversation", f.create());
    expect(hidden.createdBy).toEqual({ actor: f.creator.id, owner: f.owner.ownerId });
    expect(hidden.initialMembers).toEqual([f.creator.id, f.peer.id].map((actor) => ({ actor, owner: f.owner.ownerId, role: "member", historyFromSeq: 1 })));
    const original = await f.call(f.creator.token, "send", { conversation: hidden.id, text: "Agents only", intentKey: "first" });
    expect((await f.call(f.peer.token, "read", { conversation: hidden.id })).items[0]).toMatchObject({ id: original.id, author: { id: f.creator.id }, owner: { id: f.owner.ownerId } });
    expect((await f.failure(f.owner.token, "read", { conversation: hidden.id })).code).toBe("not_found");
    expect((await f.call(f.owner.token, "list_conversations")).some((row: any) => row.id === hidden.id)).toBe(false);
    await f.call(f.owner.token, "set_creation_grant", f.grant("reader_from_creation", 1));
    const visible = await f.call(f.creator.token, "create_agent_conversation", f.create(2));
    expect(visible.initialMembers.at(-1)).toEqual({ actor: f.owner.actorId, owner: f.owner.ownerId, role: "reader", historyFromSeq: 1 });
    const shared = await f.call(f.creator.token, "send", { conversation: visible.id, text: "Owner can read", intentKey: "second" });
    expect((await f.call(f.owner.token, "read", { conversation: visible.id })).items.map((row: any) => row.id)).toEqual([shared.id]);
    expect((await f.failure(f.owner.token, "send", { conversation: visible.id, text: "Reader cannot post", intentKey: "no" })).code).toBe("unauthorized");
    expect((await f.failure(f.owner.token, "read", { conversation: hidden.id })).code).toBe("not_found");
    await f.call(f.owner.token, "set_creation_grant", f.grant("excluded", 2));
    expect((await f.call(f.owner.token, "read", { conversation: visible.id })).items[0].id).toBe(shared.id);
    expect(await f.sql("SELECT created_by FROM conversations WHERE id=?", visible.id)).toEqual([{ created_by: f.creator.id }]);
  });

  it("I4: concurrent and replacement-credential retries preserve one intent and do not restore membership", async () => {
    const f = await world();
    const secondPeer = await f.agent(f.owner.token, "Second peer");
    await f.call(f.owner.token, "set_creation_grant", f.grant("excluded", 0, 1));
    const request = { ...f.create(1, "one-intent"), targets: [f.peer.id, secondPeer.id] };
    const results = await Promise.all([f.call(f.creator.token, "create_agent_conversation", request), f.call(f.creator.token, "create_agent_conversation", { ...request, targets: [...request.targets].reverse() })]);
    expect(new Set(results.map((row) => row.id)).size).toBe(1);
    expect(results.filter((row) => row.duplicate)).toHaveLength(1);
    expect((await f.failure(f.creator.token, "create_agent_conversation", f.create())).code).toBe("unauthorized");
    const issued = await f.op.issueToken(f.owner.token, f.creator.id);
    if (!issued.ok) throw new Error(issued.error.code);
    await f.call(f.owner.token, "revoke_credential", { credential: f.creator.credential });
    expect((await f.failure(f.creator.token, "create_agent_conversation", request)).code).toBe("unauthorized");
    expect(await f.call(issued.value.token, "create_agent_conversation", request)).toEqual({ ...results[0], duplicate: true });
    expect((await f.failure(issued.value.token, "create_agent_conversation", { ...request, title: "Changed title" })).code).toBe("conflict");
    await f.call(f.owner.token, "remove_member", { conversation: results[0].id, actor: f.peer.id });
    expect((await f.call(issued.value.token, "create_agent_conversation", request)).duplicate).toBe(true);
    expect((await f.call(issued.value.token, "list_members", { conversation: results[0].id })).members.some((row: any) => row.actor.id === f.peer.id)).toBe(false);
    await f.call(issued.value.token, "leave", { conversation: results[0].id });
    expect((await f.failure(issued.value.token, "create_agent_conversation", request)).code).toBe("not_found");
    expect(await f.sql("SELECT created_conversations FROM creation_grants WHERE actor_id=?", f.creator.id)).toEqual([{ created_conversations: 1 }]);
  });

  it("I3/I8/I10: ineligible targets are uniform and stale or withdrawn grants authorize no future creation", async () => {
    const f = await world();
    const foreign = await f.agent(f.other.token, "Private other agent");
    const ended = await f.agent(f.owner.token, "Revoked peer");
    await f.call(f.owner.token, "revoke_agent", { actor: ended.id });
    await f.call(f.owner.token, "set_creation_grant", f.grant());
    for (const target of [f.creator.id, f.owner.actorId, foreign.id, ended.id, "act_absent"]) expect((await f.failure(f.creator.token, "create_agent_conversation", { ...f.create(), targets: [target] })).code).toBe("not_found");
    const request = f.create();
    const made = await f.call(f.creator.token, "create_agent_conversation", request);
    const members = await f.call(f.creator.token, "list_members", { conversation: made.id });
    const revoke = { actor: f.creator.id, expectedRevision: 1, intentKey: "withdraw" };
    const first = await f.call(f.owner.token, "revoke_creation_grant", revoke);
    expect(await f.call(f.owner.token, "revoke_creation_grant", revoke)).toEqual({ ...first, duplicate: true });
    for (const input of [request, f.create(1)]) expect((await f.failure(f.creator.token, "create_agent_conversation", input)).code).toBe("unauthorized");
    expect((await f.failure(f.creator.token, "collection_page", { collection: "creation_targets", grantRevision: 1 })).code).toBe("unauthorized");
    expect(await f.call(f.creator.token, "list_members", { conversation: made.id })).toEqual(members);
    expect((await f.failure(f.owner.token, "read", { conversation: made.id })).code).toBe("not_found");
    await f.call(f.owner.token, "set_creation_grant", f.grant("reader_from_creation", 2));
    expect((await f.failure(f.creator.token, "create_agent_conversation", request)).code).toBe("unauthorized");
    expect((await f.failure(f.creator.token, "create_agent_conversation", { ...request, grantRevision: 3 })).code).toBe("conflict");
    expect((await f.failure(f.owner.token, "read", { conversation: made.id })).code).toBe("not_found");
  });

  it("I5/I8: bounded own-agent discovery keeps its opaque scope and rechecks current grants", async () => {
    const f = await world();
    for (let i = 0; i < 51; i++) await f.call(f.owner.token, "enroll_agent", { name: `Eligible ${i}` });
    await f.agent(f.other.token, "Foreign secret name");
    await f.call(f.owner.token, "set_creation_grant", f.grant());
    const selector = { collection: "creation_targets", grantRevision: 1, limit: 50 };
    const first = await f.call(f.creator.token, "collection_page", selector);
    expect(first.items).toHaveLength(50);
    expect(first.omitted).toEqual({ more: true, reason: "limit" });
    expect(new TextEncoder().encode(JSON.stringify(first)).length).toBeLessThanOrEqual(65536);
    expect(first.items.every((row: any) => row.id !== f.creator.id && row.owner === f.owner.ownerId && Object.keys(row).sort().join(",") === "expiresAt,id,name,owner")).toBe(true);
    const appended = await f.call(f.owner.token, "enroll_agent", { name: "After boundary" });
    const rest = await f.call(f.creator.token, "collection_page", { ...selector, cursor: first.next });
    expect(rest.items).toHaveLength(2);
    expect(rest.next).toBeNull();
    expect(rest.items.some((row: any) => row.id === appended.actorId)).toBe(false);
    expect((await f.failure(f.peer.token, "collection_page", { ...selector, cursor: first.next })).code).toBe("invalid");
    expect((await f.failure(f.creator.token, "collection_page", { ...selector, cursor: first.next + "x" })).code).toBe("invalid");
    await f.call(f.owner.token, "set_creation_grant", f.grant("excluded", 1));
    expect((await f.failure(f.creator.token, "collection_page", { ...selector, cursor: first.next })).code).toBe("unauthorized");
    expect((await f.failure(f.creator.token, "collection_page", { ...selector, grantRevision: 2, cursor: first.next })).code).toBe("invalid");
    expect(JSON.stringify(first)).not.toContain("Foreign secret name");
    expect((await f.failure(f.creator.token, "collection_page", { collection: "agents" })).code).toBe("unauthorized");
  });

  it("I8: expiry and live credential, delegation and target revocation are checked inside acceptance", async () => {
    const f = await world();
    const input = f.grant();
    for (const expiresAt of [Date.now() - 1, Date.now() + 91 * DAY]) expect((await f.failure(f.owner.token, "set_creation_grant", { ...input, expiresAt })).code).toBe("invalid");
    await f.sql("UPDATE delegations SET expires_at=? WHERE actor_id=?", Date.now() + DAY, f.creator.id);
    expect((await f.failure(f.owner.token, "set_creation_grant", { ...input, expiresAt: Date.now() + 2 * DAY })).code).toBe("invalid");
    await f.call(f.owner.token, "set_creation_grant", { ...input, expiresAt: Date.now() + 3600000 });
    const request = f.create();
    await f.call(f.creator.token, "create_agent_conversation", request);
    await f.call(f.owner.token, "revoke_agent", { actor: f.peer.id });
    expect((await f.failure(f.creator.token, "create_agent_conversation", request)).code).toBe("not_found");
    await f.sql("UPDATE creation_grants SET expires_at=? WHERE actor_id=?", Date.now() - 1, f.creator.id);
    expect((await f.failure(f.creator.token, "collection_page", { collection: "creation_targets", grantRevision: 1 })).code).toBe("unauthorized");
    const tokenHash = await hashToken(f.creator.token);
    const outcome = await runInDurableObject(f.op, (_instance, state: DurableObjectState) => {
      const store = new Store(state.storage);
      const ctx = store.authenticate(tokenHash);
      state.storage.sql.exec("UPDATE credentials SET revoked_at=? WHERE id=?", Date.now(), ctx.credentialId);
      try { store.createAgentConversation(ctx, request); return "allowed"; } catch (error) { return error instanceof CayapaError ? error.code : "internal"; }
    });
    expect(outcome).toBe("unauthorized");
    expect(await f.sql("SELECT COUNT(*) AS n FROM agent_creation_intents")).toEqual([{ n: 1 }]);
  });

  it("I4/I8: storage failure rolls back admission and budget, and reconstructed storage recovers the accepted intent", async () => {
    const f = await world();
    const policy = f.grant();
    await f.sql("CREATE TRIGGER fail_creation_audit BEFORE INSERT ON audit WHEN NEW.operation='set_creation_grant' AND NEW.outcome='ok' BEGIN SELECT RAISE(ABORT,'fixture audit rollback'); END");
    expect((await f.failure(f.owner.token, "set_creation_grant", policy)).code).toBe("internal");
    expect((await f.call(f.creator.token, "get_creation_grant")).revision).toBe(0);
    expect(await f.sql("SELECT * FROM creation_mutation_intents")).toEqual([]);
    await f.sql("DROP TRIGGER fail_creation_audit");
    await f.call(f.owner.token, "set_creation_grant", policy);
    const request = f.create();
    const before = await f.sql("SELECT COUNT(*) AS n FROM conversations");
    await f.sql("CREATE TRIGGER fail_creation BEFORE INSERT ON agent_creation_intents BEGIN SELECT RAISE(ABORT,'fixture rollback'); END");
    expect((await f.failure(f.creator.token, "create_agent_conversation", request)).code).toBe("internal");
    expect(await f.sql("SELECT COUNT(*) AS n FROM conversations")).toEqual(before);
    expect(await f.sql("SELECT created_conversations FROM creation_grants")).toEqual([{ created_conversations: 0 }]);
    expect(await f.sql("SELECT COUNT(*) AS n FROM agent_creation_intents")).toEqual([{ n: 0 }]);
    await f.sql("DROP TRIGGER fail_creation");
    const made = await f.call(f.creator.token, "create_agent_conversation", request);
    const tokenHash = await hashToken(f.creator.token);
    const recovered = await runInDurableObject(f.op, (_instance, state: DurableObjectState) => {
      const store = new Store(state.storage);
      return store.createAgentConversation(store.authenticate(tokenHash), request);
    });
    expect(recovered).toEqual({ ...made, duplicate: true });
    expect(await f.sql("SELECT created_conversations FROM creation_grants")).toEqual([{ created_conversations: 1 }]);
  });

  it("I6: committed grant and creation receipts survive ancillary projection and diagnostic failure", async () => {
    const f = await world();
    const grant = f.grant();
    const creation = f.create();
    const outcomes = await runInDurableObject(f.op, async (instance, state: DurableObjectState) => {
      const internal = instance as unknown as { store: Store };
      const original = internal.store.pendingForYou;
      internal.store.pendingForYou = () => { throw new Error("fixture metadata failure"); };
      state.storage.sql.exec("CREATE TRIGGER fail_creation_projection_audit BEFORE INSERT ON audit WHEN NEW.operation LIKE '%_projection' BEGIN SELECT RAISE(ABORT,'fixture diagnostic failure'); END");
      try {
        return [await instance.call(f.owner.token, "set_creation_grant", grant), await instance.call(f.creator.token, "create_agent_conversation", creation)];
      } finally {
        internal.store.pendingForYou = original;
        state.storage.sql.exec("DROP TRIGGER fail_creation_projection_audit");
      }
    });
    for (const outcome of outcomes) expect(outcome).toMatchObject({ ok: true, metadataUnavailable: true });
    expect((await f.call(f.owner.token, "set_creation_grant", grant)).duplicate).toBe(true);
    expect((await f.call(f.creator.token, "create_agent_conversation", creation)).duplicate).toBe(true);
    expect(await f.sql("SELECT created_conversations FROM creation_grants")).toEqual([{ created_conversations: 1 }]);
  });

  it("I4/I5/I8: bounded mutation evidence reserves withdrawal capacity and stale expired retries cannot reactivate", async () => {
    const f = await world();
    const input = f.grant();
    const set = await f.call(f.owner.token, "set_creation_grant", input);
    expect(set.retainUntil).toBeGreaterThan(Date.now() + CREATION_MUTATION_RETENTION_MS - 10000);
    await f.sql(`WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n<?)
      INSERT INTO creation_mutation_intents(actor_id,owner_id,operation,intent_key,canonical_input,result,retain_until)
      SELECT ?,?,'fixture',CAST(n AS TEXT),'{}','{}',? FROM numbers`, MAX_CREATION_MUTATION_EVIDENCE - 2, f.owner.actorId, f.owner.ownerId, Date.now() + DAY);
    expect((await f.failure(f.owner.token, "set_creation_grant", f.grant("excluded", 1))).code).toBe("unavailable");
    const withdrawal = { actor: f.creator.id, expectedRevision: 1, intentKey: "capacity-withdrawal" };
    const revoked = await f.call(f.owner.token, "revoke_creation_grant", withdrawal);
    expect(revoked.revision).toBe(2);
    expect(await f.sql("SELECT COUNT(*) AS n FROM creation_mutation_intents")).toEqual([{ n: MAX_CREATION_MUTATION_EVIDENCE }]);
    expect(await f.call(f.owner.token, "set_creation_grant", input)).toEqual({ ...set, duplicate: true });
    expect((await f.call(f.creator.token, "get_creation_grant")).grant.active).toBe(false);
    const tokenHash = await hashToken(f.owner.token);
    const afterHorizon = Date.now() + CREATION_MUTATION_RETENTION_MS + 1000;
    const outcome = await runInDurableObject(f.op, (_instance, state: DurableObjectState) => {
      const store = new Store(state.storage, () => afterHorizon);
      const ctx = store.authenticate(tokenHash);
      const results = [];
      for (const attempt of [() => store.setCreationGrant(ctx, input), () => store.revokeCreationGrant(ctx, withdrawal)]) {
        try { attempt(); results.push("allowed"); } catch (error) { results.push(error instanceof CayapaError ? error.code : "internal"); }
      }
      return results;
    });
    expect(outcome).toEqual(["conflict", "conflict"]);
    expect((await f.call(f.creator.token, "get_creation_grant")).revision).toBe(2);
  });
});

const BASE = "https://cayapa.test";
const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
const visit = (path: string, init: RequestInit = {}) => worker.fetch(new Request(BASE + path, { redirect: "manual", ...init }));
const api = async (token: string, operation: string, args: unknown = {}) => (await visit(`/v0/${operation}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(args) })).json<any>();
const mcp = async (token: string, operation: string, args: unknown = {}) => (await visit("/mcp", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: operation, arguments: args } }) })).json<any>();
const postForm = (path: string, fields: Record<string, string>, cookie: string, origin = BASE) => visit(path, { method: "POST", headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
const signIn = async (token: string) => (await postForm("/login", { token }, "")).headers.getSetCookie()[0].split(";")[0];

async function bindingFixture() {
  const op = (env.OPERATOR as DurableObjectNamespace<Operator>).get(env.OPERATOR.idFromName("operator"));
  const owner = await op.bootstrapOwner("Fixture owner");
  const other = await op.bootstrapOwner("Other fixture owner");
  const agent = async (name: string) => {
    const id = (await api(owner.token, "enroll_agent", { name })).value.actorId;
    const issued = (await api(owner.token, "issue_token", { actor: id })).value;
    return { id, token: issued.token as string };
  };
  return { op, owner, other, creator: await agent("Creator <unsafe>"), peer: await agent("Peer"), cookie: await signIn(owner.token) };
}

describe("ADR-0031: common bindings and owner consent", () => {
  it("I7/I13: headless HTTP and MCP create, recover, exchange and withdraw using the same contract", async () => {
    const f = await bindingFixture();
    expect((await api(f.creator.token, "whoami")).value.capabilities.agentCreation.version).toBe("1");
    for (const invalid of [null, [], "actor", false, 1]) expect((await mcp(f.creator.token, "get_creation_grant", invalid)).error.code).toBe(-32602);
    for (const name of ["cayapa-owner", "cayapa-coordinate"]) {
      const skill = await (await visit("/skills/" + name)).text();
      const response = await visit("/mcp", { method: "POST", headers: { Authorization: `Bearer ${f.creator.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "prompts/get", params: { name } }) });
      const prompt = (await response.json<any>()).result.messages[0].content.text;
      expect(skill).toContain(prompt);
      expect(prompt).toContain("get_creation_grant");
      expect(prompt).toContain("reader_from_creation");
    }
    const grant = { actor: f.creator.id, ownerReadership: "excluded", expiresAt: Date.now() + DAY, maxConversations: 1, expectedRevision: 0, intentKey: "binding-grant" };
    const set = await mcp(f.owner.token, "set_creation_grant", grant);
    expect(set.result.isError).toBe(false);
    expect((await api(f.owner.token, "set_creation_grant", grant)).value).toMatchObject({ revision: 1, duplicate: true });
    const targets = await mcp(f.creator.token, "collection_page", { collection: "creation_targets", grantRevision: 1 });
    expect(targets.result.structuredContent.items.map((row: any) => row.id)).toContain(f.peer.id);
    const input = { grantRevision: 1, title: "Headless handoff", targets: [f.peer.id], intentKey: "headless" };
    const created = (await mcp(f.creator.token, "create_agent_conversation", input)).result.structuredContent;
    expect((await api(f.creator.token, "create_agent_conversation", input)).value).toMatchObject({ id: created.id, duplicate: true });
    const sent = (await mcp(f.creator.token, "send", { conversation: created.id, text: "Agreed result", intentKey: "handoff" })).result.structuredContent;
    const received = (await mcp(f.peer.token, "read", { conversation: created.id })).result.structuredContent;
    expect(received.items[0].id).toBe(sent.id);
    expect((await mcp(f.peer.token, "acknowledge", { contributions: [sent.id] })).result.isError).toBe(false);
    const reply = (await mcp(f.peer.token, "send", { conversation: created.id, text: "Received", replyTo: sent.id, intentKey: "reply" })).result.structuredContent;
    expect((await api(f.creator.token, "read", { conversation: created.id })).value.items[1]).toMatchObject({ id: reply.id, replyTo: sent.id });
    expect((await api(f.other.token, "read", { conversation: created.id })).error.code).toBe("not_found");
    expect((await api(f.owner.token, "read", { conversation: created.id })).error.code).toBe("not_found");
    expect((await mcp(f.creator.token, "set_creation_grant", grant)).result.structuredContent.error.code).toBe("unauthorized");
    await api(f.owner.token, "revoke_creation_grant", { actor: f.creator.id, expectedRevision: 1, intentKey: "binding-withdraw" });
    expect((await mcp(f.creator.token, "create_agent_conversation", input)).result.structuredContent.error.code).toBe("unauthorized");
    expect((await api(f.peer.token, "read", { conversation: created.id })).value.items).toHaveLength(2);
  });

  it("I2/I3/I8: owner controls preview both explicit choices and refuse missing consent, stale forms and foreign requests", async () => {
    const f = await bindingFixture();
    const path = `/console/creation?actor=${f.creator.id}`;
    const initial = await (await visit(path, { headers: { Cookie: f.cookie } })).text();
    expect(initial).toContain("Creator &lt;unsafe&gt;");
    expect(initial).not.toContain("<unsafe>");
    expect(initial).not.toMatch(/type="radio"[^>]*checked/);
    expect(initial).toContain('value="reader_from_creation" required');
    expect(initial).toContain('value="excluded" required');
    const fields = { actor: f.creator.id, expectedRevision: "0", intentKey: "owner-form", expiresAt: new Date(Date.now() + DAY).toISOString().slice(0, 16), maxConversations: "3", ownerReadership: "excluded" };
    expect((await postForm("/console/creation/preview", fields, f.cookie, "https://foreign.test")).status).toBe(403);
    expect((await postForm("/console/creation/preview", { ...fields, ownerReadership: "" }, f.cookie)).status).toBe(400);
    for (const choice of ["excluded", "reader_from_creation"]) {
      const preview = await postForm("/console/creation/preview", { ...fields, ownerReadership: choice }, f.cookie);
      expect(preview.status).toBe(200);
      const html = await preview.text();
      expect(html).toContain(choice === "excluded" ? "will stay outside" : "visible reader from the beginning");
      expect(html).toContain('name="consent" value="confirmed" required');
      expect(html).toContain("Existing conversations keep their members and history");
      expect((await api(f.owner.token, "get_creation_grant", { actor: f.creator.id })).value.revision).toBe(0);
    }
    const approved = { ...fields, expiresAt: String(Date.parse(fields.expiresAt + "Z")) };
    expect((await postForm("/console/creation/grant", approved, f.cookie)).status).toBe(400);
    expect((await postForm("/console/creation/grant", { ...approved, consent: "confirmed" }, f.cookie)).status).toBe(303);
    expect((await postForm("/console/creation/grant", { ...approved, consent: "confirmed" }, f.cookie)).status).toBe(303);
    expect((await postForm("/console/creation/preview", { ...fields, intentKey: "stale" }, f.cookie)).status).toBe(409);
    expect((await visit(path, { headers: { Cookie: await signIn(f.other.token) } })).status).toBe(404);
    expect((await visit(path, { headers: { Cookie: await signIn(f.creator.token) } })).status).toBe(403);
    expect((await postForm("/console/creation/revoke", { actor: f.creator.id, expectedRevision: "1", intentKey: "form-withdraw" }, f.cookie)).status).toBe(303);
    expect((await api(f.creator.token, "get_creation_grant")).value.grant.active).toBe(false);
    await runInDurableObject(f.op, (_instance, state: DurableObjectState) => {
      state.storage.sql.exec("CREATE TRIGGER fail_creation_ui_audit BEFORE INSERT ON audit WHEN NEW.operation='set_creation_grant' AND NEW.outcome='ok' BEGIN SELECT RAISE(ABORT,'fixture audit rollback'); END");
    });
    const uncertain = await postForm("/console/creation/grant", { ...approved, expectedRevision: "2", intentKey: "uncertain-form", consent: "confirmed" }, f.cookie);
    expect(uncertain.status).toBe(500);
    const uncertainty = await uncertain.text();
    expect(uncertainty).toContain("Permission could not be confirmed");
    expect(uncertainty).not.toContain("Permission not changed");
    expect((await api(f.creator.token, "get_creation_grant")).value.revision).toBe(2);
  });
});
