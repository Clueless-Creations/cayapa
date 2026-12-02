import { env, exports as workerExports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { ConnectedSessions } from "../src/connected-sessions";
import { expect, it } from "vitest";
import { hashToken, newToken, Store } from "../src/store";

const base = "https://cayapa.test";
const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
const fetchWorker = (path: string, options?: RequestInit) => worker.fetch(new Request(new URL(path, base), options));
async function post(token: string, path: string, data: unknown = {}) {
  return (
    await fetchWorker(path, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(data),
    })
  ).json<any>();
}
async function api(token: string, operation: string, args: unknown = {}) {
  const result = await post(token, "/v0/" + operation, args);
  expect(result.ok, operation + ":" + result.error?.code).toBe(true);
  return result.value;
}

it("ADR-0036: binds one browser approval to the named child key, destination, requesting connection and current owner authority", async () => {
  const owner = (await post("test-admin-token", "/admin/bootstrap", { name: "Session owner" })).value.token;
  const parentId = (await api(owner, "enroll_agent", { name: "Lab client", recipientPurpose: "standing_agent" })).actorId;
  const parent = (await api(owner, "issue_token", { actor: parentId })).token;
  const second = (await api(owner, "issue_token", { actor: parentId })).token;
  const workspace = (await api(owner, "create_cayapa", { name: "Design group" })).id;
  const room = (await api(owner, "create_conversation", { title: "Review", cayapa: workspace })).id;
  const childKey = newToken();
  const args = { name: "Review layout", conversation: "#Review", intentKey: "first", sessionKeyHash: await hashToken(childKey) };
  const pending = await api(parent, "request_session_join", args);
  expect(pending).toMatchObject({ status: "pending", actorId: null });
  expect(await api(parent, "request_session_join", args)).toEqual(pending);
  expect((await post(childKey, "/v0/whoami")).ok).toBe(false);
  expect((await post(parent, "/v0/read", { conversation: room })).ok).toBe(false);
  const link = new URL(pending.approvalUrl);
  const path = link.pathname + link.search;
  const id = link.searchParams.get("sessionRequest")!;
  expect(await (await fetchWorker(path)).text()).toContain('value="' + path + '"');
  const headers = { Cookie: "cayapa_session=" + owner, Origin: base };
  const approval = await (await fetchWorker(path, { headers })).text();
  expect(approval).toContain("Review layout");
  expect(approval).toContain('<a href="/c/' + room + '">Review</a> in <b>Design group</b>');
  expect((await post(parent, "/v0/approve_session_join", { request: id, conversation: room })).ok).toBe(false);
  expect((await post(owner, "/v0/approve_session_join", { request: id, conversation: "another" })).ok).toBe(false);
  expect(
    (
      await fetchWorker(path, {
        method: "POST",
        headers: { ...headers, Origin: "https://wrong.test" },
        body: new URLSearchParams({ decision: "approve", conversation: room }),
      })
    ).status,
  ).toBe(403);
  const approved = await fetchWorker(path, {
    method: "POST",
    headers,
    body: new URLSearchParams({ decision: "approve", conversation: room }),
  });
  expect(await approved.text()).toContain("Session approved");
  const child = (await api(childKey, "whoami")).actor;
  expect(child.id).not.toBe(parentId);
  expect(child).toMatchObject({ name: args.name, recipientPurpose: "work_session" });
  expect(await api(owner, "approve_session_join", { request: id, conversation: room })).toMatchObject({ actorId: child.id });
  expect(await api(parent, "request_session_join", args)).toMatchObject({ status: "joined", actorId: child.id });
  expect(
    await api(childKey, "request_session_join", { name: args.name, conversation: "#Review", intentKey: "existing" }),
  ).toMatchObject({ status: "joined", actorId: child.id, conversation: room });
  expect((await api(second, "request_session_join", args)).status).toBe("pending");
  expect((await post(second, "/v0/read", { conversation: room })).ok).toBe(false);
  await api(childKey, "send", { conversation: room, text: "Child reply", intentKey: "child-reply" });
  expect(
    (await post(childKey, "/v0/request_session_join", { name: args.name, intentKey: "existing", conversation: "different" })).error
      .code,
  ).toBe("conflict");
  await api(owner, "remove_member", { conversation: room, actor: child.id });
  expect(
    (await post(childKey, "/v0/request_session_join", { name: args.name, intentKey: "existing", conversation: "#Review" })).error.code,
  ).toBe("conflict");
  expect((await post(owner, "/v0/approve_session_join", { request: id, conversation: room })).ok).toBe(false);
  expect((await post(childKey, "/v0/read", { conversation: room })).ok).toBe(false);

  const generic = { name: "Browser-only design review", conversation: room, intentKey: "generic" };
  const next = await api(parent, "request_session_join", generic);
  const nextId = new URL(next.approvalUrl).searchParams.get("sessionRequest");
  await api(owner, "approve_session_join", { request: nextId, conversation: room });
  expect((await api(parent, "request_session_join", generic)).status).toBe("connection_required");
  expect((await post(parent, "/v0/read", { conversation: room })).ok).toBe(false);
  const revoked = await api(second, "request_session_join", { ...generic, intentKey: "revoked", name: "Revoked source" });
  await api(owner, "revoke_credential", { credential: (await api(second, "whoami")).connectionId });
  expect(
    (
      await post(owner, "/v0/approve_session_join", {
        request: new URL(revoked.approvalUrl).searchParams.get("sessionRequest"),
        conversation: room,
      })
    ).ok,
  ).toBe(false);
});

it("ADR-0036: a pending request stays private to its owner, expires and retries without preserving approval authority", async () => {
  await runInDurableObject(env.OPERATOR.get(env.OPERATOR.newUniqueId()), async (_op, state: DurableObjectState) => {
    let clock = Date.now();
    const store = new Store(state.storage, () => clock);
    const sessions = new ConnectedSessions(state.storage, store, () => clock);
    store.createOwner("Requester owner", "owner-one");
    store.createOwner("Other owner", "owner-two");
    const owner = store.authenticate("owner-one");
    const unrelated = store.authenticate("owner-two");
    const agent = store.enrollAgent(owner, "Shared connector").actorId;
    store.issueCredential(owner, agent, "token", "shared-root", 30);
    const ctx = store.authenticate("shared-root");
    const room = store.createConversation(unrelated, "Confidential", null).id;
    const args = { name: "Second session", conversation: room, intentKey: "request-1" };
    const pending = sessions.request(ctx, args, base);
    if (!("approvalUrl" in pending) || !pending.approvalUrl) throw new Error("Missing pending review");
    const requestId = new URL(pending.approvalUrl).searchParams.get("sessionRequest")!;
    expect(sessions.list(unrelated)).toEqual([]);
    expect(() => sessions.review(unrelated, requestId)).toThrow();
    expect(() => sessions.review(owner, requestId)).toThrow();
    expect(() => sessions.approve(unrelated, requestId, room)).toThrow();
    expect(() => sessions.approve(owner, requestId, room)).toThrow();
    const charges = () =>
      state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM invitation_attempts WHERE owner_id=?", owner.ownerId).one().n;
    expect(charges()).toBe(1);
    clock += 24 * 3600 * 1000 + 1;
    expect(() => sessions.review(owner, requestId)).toThrow();
    const refreshed = sessions.request(ctx, args, base);
    if (!("approvalUrl" in refreshed) || !refreshed.approvalUrl) throw new Error("Missing refreshed review");
    const nextId = new URL(refreshed.approvalUrl).searchParams.get("sessionRequest")!;
    expect(nextId).not.toBe(requestId);
    expect(() => sessions.decline(unrelated, nextId)).toThrow();
    expect(sessions.decline(owner, nextId).status).toBe("declined");
    expect(sessions.request(ctx, args, base).status).toBe("declined");
    const authorized = store.createConversation(owner, "Target").id;
    const nextArgs = {
      ...args,
      conversation: authorized,
      intentKey: "fresh",
      supersedesIntentKey: args.intentKey,
      sessionKeyHash: undefined,
    };
    const next = sessions.request(ctx, nextArgs, base);
    if (!("approvalUrl" in next) || !next.approvalUrl) throw new Error("Missing replacement review");
    const chosenId = new URL(next.approvalUrl).searchParams.get("sessionRequest")!;
    const granted = sessions.approve(owner, chosenId, authorized);
    expect(charges()).toBe(1);
    expect(sessions.approve(owner, chosenId, authorized)).toEqual(granted);
    expect(charges()).toBe(1);
    expect(sessions.request(ctx, nextArgs, base).status).toBe("connection_required");
    clock += 7 * 24 * 3600 * 1000 + 1;
    expect(sessions.request(ctx, nextArgs, base).status).toBe("pending");
    const secretHash = "a".repeat(64);
    const protectedArgs = { name: "Local session", conversation: authorized, intentKey: "protected", sessionKeyHash: secretHash };
    const protectedRequest = sessions.request(ctx, protectedArgs, base);
    if (!("approvalUrl" in protectedRequest) || !protectedRequest.approvalUrl) throw new Error("Missing local review");
    sessions.approve(owner, new URL(protectedRequest.approvalUrl).searchParams.get("sessionRequest")!, authorized);
    store.revokeCredential(owner, store.authenticate(secretHash).credentialId);
    expect(() => sessions.request(ctx, protectedArgs, base)).toThrow("credential is no longer active");
  });
});
