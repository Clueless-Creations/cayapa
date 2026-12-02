import { runInDurableObject } from "cloudflare:test";
import { env, exports as workerExports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { CayapaError, Store } from "../src/store";

const WINDOW_MS = 600000;
const LIMIT = 60;
const BASE = "https://cayapa.test";
const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
const go = (path: string, init: RequestInit = {}) => worker.fetch(new Request(BASE + path, { redirect: "manual", ...init }));
const post = (operation: string, token: string, value: unknown) => go("/v0/" + operation, {
  method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify(value),
});
const form = (path: string, value: [string, string][], cookie = "") => go(path, {
  method: "POST", headers: { Origin: BASE, "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie }, body: new URLSearchParams(value),
});

function refused(action: () => unknown): CayapaError {
  try {
    action();
  } catch (error) {
    if (error instanceof CayapaError) return error;
    throw error;
  }
  throw new Error("Expected the invitation attempt to be refused");
}

describe("ADR-0032: durable owner invitation budget", () => {
  it("I3/I5: the 60/61 boundary, exact rolling release and retained charges survive reconstruction and credential changes", async () => {
    const op = env.OPERATOR.get(env.OPERATOR.newUniqueId());
    await runInDurableObject(op, (_instance, state: DurableObjectState) => {
      let clock = Date.parse("2026-11-20T18:00:00Z");
      const beginning = clock;
      const now = () => clock;
      const store = new Store(state.storage, now);
      store.createOwner("Synthetic inviter", "owner");
      store.createOwner("Synthetic independent owner", "other");
      const owner = store.authenticate("owner");
      const other = store.authenticate("other");
      store.issueCredential(owner, owner.actorId, "oauth", "other-credential", 90);
      const another = store.authenticate("other-credential");
      const agent = store.enrollAgent(owner, "No invitation authority");
      store.issueCredential(owner, agent.actorId, "token", "agent", 90);
      const ownConversation = store.createConversation(owner, "Owned").id;
      const hiddenConversation = store.createConversation(other, "Hidden").id;
      const count = () => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM invitation_attempts WHERE owner_id = ?", owner.ownerId).one().n;
      const unknown = refused(() => store.invite(owner, "cnv_missing", "act_missing"));
      const hidden = refused(() => store.invite(another, hiddenConversation, "act_missing"));
      expect([unknown.code, unknown.message, unknown.retryable]).toEqual([hidden.code, hidden.message, hidden.retryable]);
      expect(unknown.code).toBe("not_found");
      expect(count()).toBe(2);
      clock += 1000;
      for (let attempt = 2; attempt < LIMIT; attempt++) {
        expect(store.invite(attempt % 2 ? owner : another, ownConversation, "act_missing")).toEqual({ status: "pending" });
      }
      expect(count()).toBe(LIMIT);
      const firstRefusal = refused(() => store.invite(owner, ownConversation, "act_missing"));
      expect(firstRefusal).toMatchObject({ code: "rate_limited", retryable: true, retryAfterMs: WINDOW_MS - 1000 });
      const restarted = new Store(state.storage, now);
      expect(refused(() => restarted.invite(restarted.authenticate("other-credential"), hiddenConversation, other.actorId)))
        .toMatchObject({ code: "rate_limited", message: firstRefusal.message, retryAfterMs: WINDOW_MS - 1000 });
      expect(restarted.invite(other, hiddenConversation, "act_missing")).toEqual({ status: "pending" });
      expect(refused(() => restarted.invite(restarted.authenticate("agent"), ownConversation, other.actorId)).code).toBe("unauthorized");
      expect(count()).toBe(LIMIT);
      clock = beginning + WINDOW_MS - 1;
      expect(refused(() => restarted.invite(owner, ownConversation, "act_missing")).retryAfterMs).toBe(1);
      expect(refused(() => restarted.invite(another, "cnv_missing", "act_missing")).retryAfterMs).toBe(1);
      expect(count()).toBe(LIMIT);
      clock++;
      expect(restarted.invite(owner, ownConversation, "act_missing")).toEqual({ status: "pending" });
      expect(restarted.invite(another, ownConversation, "act_missing")).toEqual({ status: "pending" });
      expect(refused(() => restarted.invite(owner, ownConversation, "act_missing")).retryAfterMs).toBe(1000);
      expect(count()).toBe(LIMIT);
      clock += WINDOW_MS;
      expect(new Store(state.storage, now).invite(owner, ownConversation, "act_missing")).toEqual({ status: "pending" });
      expect(count()).toBe(1);
      expect(state.storage.sql.exec("SELECT id FROM schema_migrations WHERE id = '009-invitation-attempt-budget'").toArray()).toHaveLength(1);
    });
  });

  it("I3/I4/I10: successful and repeated invitations cost equally without changing membership, history or hidden-target results", async () => {
    const op = env.OPERATOR.get(env.OPERATOR.newUniqueId());
    await runInDurableObject(op, (_instance, state: DurableObjectState) => {
      const now = () => Date.parse("2026-11-20T18:00:00Z");
      const store = new Store(state.storage, now);
      store.createOwner("Synthetic inviter", "owner");
      store.createOwner("Synthetic invitee", "other");
      const owner = store.authenticate("owner");
      const other = store.authenticate("other");
      const agent = store.enrollAgent(owner, "Owned reader");
      const foreign = store.enrollAgent(other, "Unlisted agent");
      const conversation = store.createConversation(owner, "History contract").id;
      store.send(owner, { conversation, text: "Earlier message", intentKey: "earlier", digest: "fixture" });
      expect(store.invite(owner, conversation, agent.actorId, { role: "reader", history: "new" })).toEqual({ status: "member" });
      const membership = () => state.storage.sql.exec("SELECT * FROM memberships WHERE conversation_id = ? AND actor_id = ?", conversation, agent.actorId).one();
      const original = membership();
      expect(original).toMatchObject({ role: "reader", history_from_seq: 2 });
      expect(store.invite(owner, conversation, agent.actorId, { role: "member", history: "all" })).toEqual({ status: "member" });
      expect(membership()).toEqual(original);
      expect(store.invite(owner, conversation, other.actorId)).toEqual(store.invite(owner, conversation, "act_missing"));
      expect(store.pendingInvitations(other)).toHaveLength(1);
      store.acceptInvitation(other, conversation, other.actorId);
      expect(store.invite(owner, conversation, other.actorId)).toEqual({ status: "member" });
      const home = store.createCayapa(owner, "Eligible people only").id;
      const channel = store.createConversation(owner, "Private channel", null, { cayapa: home, visibility: "private", autoJoin: false, history: "new" }).id;
      expect(store.invite(owner, channel, foreign.actorId)).toEqual(store.invite(owner, channel, "act_missing"));
      expect(state.storage.sql.exec("SELECT actor_id FROM memberships WHERE conversation_id = ? AND actor_id = ?", channel, foreign.actorId).toArray()).toEqual([]);
      for (let attempt = 7; attempt < LIMIT; attempt++) expect(store.invite(owner, conversation, agent.actorId)).toEqual({ status: "member" });
      expect(refused(() => store.invite(owner, conversation, agent.actorId)).code).toBe("rate_limited");
      expect(membership()).toEqual(original);
      expect(state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM invitation_attempts WHERE owner_id = ?", owner.ownerId).one().n).toBe(LIMIT);
    });
  });

  it("I3/I5/I6: HTTP, owner forms and renewed credentials share capacity and expose an honest partial batch with content-free diagnostics", async () => {
    const op = env.OPERATOR.get(env.OPERATOR.idFromName("operator"));
    const owner = await op.bootstrapOwner("Synthetic binding inviter");
    const value = async (operation: string, args: unknown) => {
      const response = await post(operation, owner.token, args);
      expect(response.status).toBe(200);
      return (await response.json<any>()).value;
    };
    const conversation = (await value("create_conversation", { title: "Limited batch" })).id;
    const first = (await value("enroll_agent", { name: "First selected agent" })).actorId;
    const second = (await value("enroll_agent", { name: "Second selected agent" })).actorId;
    const login = await form("/login", [["token", owner.token]]);
    const cookie = login.headers.getSetCookie()[0].split(";")[0];
    for (let attempt = 0; attempt < LIMIT - 1; attempt++) {
      expect(await value("invite", { conversation, actor: "act_unlisted" })).toEqual({ status: "pending" });
    }
    const partial = await form(`/c/${conversation}/add`, [["agent", first], ["agent", second], ["history", "new"]], cookie);
    expect(partial.status).toBe(429);
    expect(Number(partial.headers.get("Retry-After"))).toBeGreaterThan(0);
    const page = await partial.text();
    expect(page).toContain("Some invitations may already have completed");
    expect(page).toContain(`/c/${conversation}/members`);
    const members = (await value("list_members", { conversation })).members;
    expect(members.filter((member: any) => [first, second].includes(member.actor.id))).toHaveLength(1);
    const renewed = await value("issue_token", { actor: owner.actorId });
    const blocked = await post("invite", renewed.token, { conversation: "cnv_invisible", actor: "act_unlisted" });
    const failure = await blocked.json<any>();
    expect(blocked.status).toBe(429);
    expect(failure.error).toMatchObject({ code: "rate_limited", retryable: true });
    expect(Number(blocked.headers.get("Retry-After"))).toBe(Math.ceil(failure.error.retryAfterMs / 1000));
    const consoleResponse = await form("/console/invite", [["conversation", conversation], ["actor", first]], cookie);
    expect(consoleResponse.status).toBe(429);
    expect(Number(consoleResponse.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await consoleResponse.text()).toContain("Too many invitations. Try again in");
    const created = await form("/new", [["title", "Created before a throttled invitation"], ["intentKey", "limited-new"], ["agent", first]], cookie);
    expect(created.status).toBe(429);
    expect(await created.text()).toContain("Conversation created");
    for (const invalid of [{ actor: null }, { role: "admin" }, { history: "future" }]) {
      const response = await post("invite", renewed.token, { conversation, actor: first, ...invalid });
      expect(response.status).toBe(400);
      expect((await response.json<any>()).error.code).toBe("invalid");
    }
    const ledger = await runInDurableObject(op, (_instance, state: DurableObjectState) => ({
      attempts: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM invitation_attempts WHERE owner_id = ?", owner.ownerId).one().n,
      audit: state.storage.sql.exec("SELECT * FROM audit WHERE request_id = ?", failure.requestId).toArray(),
    }));
    expect(ledger.attempts).toBe(LIMIT);
    expect(ledger.audit).toEqual([{ at: expect.any(Number), actor_id: owner.actorId, credential_id: renewed.credentialId,
      operation: "invite", outcome: "rate_limited", request_id: failure.requestId }]);
    const diagnostic = JSON.stringify(ledger.audit);
    for (const hidden of [conversation, first, second, "cnv_invisible", "act_unlisted", owner.token, renewed.token]) expect(diagnostic).not.toContain(hidden);
  });
});
