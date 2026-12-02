import { runInDurableObject } from "cloudflare:test";
import { env, exports as workerExports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const BASE = "https://cayapa.test";
const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
const post = async (path: string, token: string, body: unknown) => worker.fetch(new Request(BASE + path, {
  method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
}));
const api = async (token: string, operation: string, args: unknown = {}) => (await post(`/v0/${operation}`, token, args)).json<any>();
const mcp = async (token: string, method: string, params: unknown = {}) => (await post("/mcp", token, { jsonrpc: "2.0", id: 1, method, params })).json<any>();

let owner: Promise<any> | undefined;
async function world() {
  owner ??= post("/admin/bootstrap", "test-admin-token", { name: "Binding Owner" }).then((r) => r.json<any>()).then((r) => r.value);
  const person = await owner;
  const enroll = async (name: string) => {
    const { value } = await api(person.token, "enroll_agent", { name });
    const { value: credential } = await api(person.token, "issue_token", { actor: value.actorId });
    return { id: value.actorId as string, token: credential.token as string, credentialId: credential.credentialId as string };
  };
  const sender = await enroll("Sender");
  const receiver = await enroll("Receiver");
  const outsider = await enroll("Outsider");
  const { value: conversation } = await api(person.token, "create_conversation", { title: "Attention bindings" });
  for (const actor of [sender, receiver]) await api(person.token, "invite", { actor: actor.id, conversation: conversation.id });
  return { person, sender, receiver, outsider, conversation: conversation.id as string };
}

describe("ADR-0019 and ADR-0020 shared binding contracts", () => {
  it("keeps JSON parseable, actor attention separate from session replay, and private summaries out of errors", async () => {
    const w = await world();
    const second = (await api(w.person.token, "issue_token", { actor: w.receiver.id })).value;
    const sent = await api(w.sender.token, "send", { conversation: w.conversation, text: "Can you review?", intentKey: "attention-bindings", kind: "question", mentions: [w.receiver.id], replyExpectedBy: Date.now() + 60000 });
    expect(sent.ok).toBe(true);
    expect(sent.deliveryForecast).toBeDefined();
    const response = await mcp(w.receiver.token, "tools/call", { name: "inbox", arguments: {} });
    expect(JSON.parse(response.result.content[0].text).items[0].id).toBe(sent.value.id);
    expect(response.result.content).toHaveLength(2);
    expect(response.result.structuredContent.pendingForYou).toMatchObject({ addressedUnreceived: 1, awaitingReply: 1 });
    await api(second.token, "acknowledge", { contribution: sent.value.id });
    const stillReplay = await api(w.receiver.token, "inbox", { after: 0 });
    expect(stillReplay.value.items.map((item: any) => item.id)).toContain(sent.value.id);
    expect(stillReplay.pendingForYou).toMatchObject({ addressedUnreceived: 0, awaitingReply: 1 });
    expect((await api(w.receiver.token, "inbox", { after: 0, mode: "unread" })).value.items.map((item: any) => item.id)).toContain(sent.value.id);
    expect((await api(second.token, "inbox", { after: 0, mode: "unread" })).value.items).toEqual([]);
    await api(w.receiver.token, "send", { conversation: w.conversation, text: "Reviewed.", intentKey: "attention-answer", kind: "done", replyTo: sent.value.id });
    expect((await api(w.receiver.token, "whoami")).pendingForYou.awaitingReply).toBe(0);
    const hidden = await mcp(w.outsider.token, "tools/call", { name: "member_profile", arguments: { actor: w.receiver.id, conversation: w.conversation } });
    expect(hidden.result.isError).toBe(true);
    expect(hidden.result.content).toHaveLength(1);
    expect(hidden.result.structuredContent.pendingForYou).toBeUndefined();
    const revoked = await api(w.person.token, "revoke_credential", { credential: w.receiver.credentialId });
    expect(revoked.ok).toBe(true);
    const failed = await mcp(w.receiver.token, "tools/call", { name: "inbox", arguments: {} });
    expect(failed.result.structuredContent.error.code).toBe("unauthorized");
    expect(failed.result.structuredContent.pendingForYou).toBeUndefined();
  });

  it("reports live only during a held wait and preserves unknown capability when delivery is disabled", async () => {
    const w = await world();
    const init = await mcp(w.receiver.token, "initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "Unverified Host", version: "1" } });
    expect(init.result.protocolVersion).toBe("2025-06-18");
    expect(init.result.capabilities.events).toBeUndefined();
    expect((await mcp(w.receiver.token, "events/list")).result.events).toEqual([]);
    const profile = () => api(w.sender.token, "member_profile", { actor: w.receiver.id, conversation: w.conversation });
    expect((await profile()).value.reachability.class).toBe("unknown");
    const start = await api(w.receiver.token, "inbox");
    const waiting = api(w.receiver.token, "inbox", { after: start.value.next, waitSeconds: 1 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await profile()).value.reachability.class).toBe("live");
    await waiting;
    expect((await profile()).value.reachability.class).toBe("unknown");
    const own = await api(w.receiver.token, "whoami");
    expect(own.value.wakeProfile.connections[0].client).toMatchObject({ name: "Unverified Host", source: "client_info" });
    expect(own.value.wakeProfile.connections[0].hostEvidence.match).toBe("unknown");
  });
});

describe("2026-07-28 MCP Events for the addressed participant", () => {
  const version = "2026-07-28";
  const name = "cayapa.attention.requested";
  function modern(token: string, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
    return worker.fetch(new Request(BASE + "/mcp", { method: "POST", headers: {
      Authorization: `Bearer ${token}`, "Content-Type": "application/json", "MCP-Protocol-Version": version, "Mcp-Method": method,
      ...(params.name ? { "Mcp-Name": String(params.name) } : {}), ...headers,
    }, body: JSON.stringify({ jsonrpc: "2.0", id: 42, method, params: { _meta: { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {} }, ...params } }) }));
  }

  it("discovers, invokes a tool and rejects mismatched routing metadata before execution", async () => {
    const { receiver } = await world();
    const discovery = await (await modern(receiver.token, "server/discover")).json<any>();
    expect(discovery.result).toMatchObject({ resultType: "complete", supportedVersions: expect.arrayContaining([version]),
      capabilities: { extensions: { "io.modelcontextprotocol/events": {} } }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "cayapa" } } });
    const list = await (await modern(receiver.token, "tools/list")).json<any>();
    expect(list.result.tools.find((tool: any) => tool.name === "whoami").annotations.readOnlyHint).toBe(true);
    const who = await (await modern(receiver.token, "tools/call", { name: "whoami", arguments: {} })).json<any>();
    expect(who.result).toMatchObject({ resultType: "complete", structuredContent: { actor: { id: receiver.id } } });
    const mismatch = await modern(receiver.token, "tools/call", { name: "whoami" }, { "Mcp-Name": "leave" });
    expect(mismatch.status).toBe(400);
    expect((await mismatch.json<any>()).error.code).toBe(-32020);
    const unsupported = await modern(receiver.token, "server/discover", { _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01" } }, { "MCP-Protocol-Version": "2099-01-01" });
    expect(unsupported.status).toBe(400);
    expect((await unsupported.json<any>()).error).toMatchObject({ code: -32022, data: { supported: expect.arrayContaining([version]) } });
    for (const capabilities of [undefined, null, [], "invalid"]) {
      const invalidMeta = await modern(receiver.token, "tools/call", {
        name: "leave", arguments: { conversation: "does-not-exist" },
        _meta: { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": capabilities },
      });
      expect(invalidMeta.status).toBe(400);
      expect((await invalidMeta.json<any>()).error.code).toBe(-32602);
    }
    expect((await modern("cyp_invalid", "server/discover")).status).toBe(401);
  });

  it("replays a scoped mention once per advanced cursor, honors limits and stops after removal", async () => {
    const { receiver, sender, person, outsider, conversation } = await world();
    const events = await (await modern(receiver.token, "events/list")).json<any>();
    expect(events.result.events).toMatchObject([{ name, delivery: ["poll"] }, { name: "cayapa.owner_inbox.changed", delivery: ["poll"] }]);
    const poll = async (token: string, cursor?: string, more: Record<string,unknown> = {}) =>
      (await modern(token, "events/poll", { name, arguments: { conversation }, cursor, ...more })).json<any>();
    const start = (await poll(receiver.token)).result;
    expect(start).toMatchObject({ events: [], hasMore: false, truncated: false });
    const siblingStart = (await poll(sender.token)).result.cursor;
    const sent: string[] = [];
    for (const key of ["modern-1", "modern-2"]) {
      const resp = await api(sender.token, "send", { conversation, text: "Private content", intentKey: key, mentions: [receiver.id] });
      expect(resp.ok).toBe(true);
      sent.push(resp.value.id);
    }
    const first = (await poll(receiver.token, start.cursor, { maxEvents: 1 })).result;
    expect(first).toMatchObject({ hasMore: true, truncated: false, events: [{ eventId: sent[0], data: { contributionId: sent[0], actorId: receiver.id, conversationId: conversation } }] });
    expect(JSON.stringify(first)).not.toContain("Private content");
    expect((await poll(receiver.token, start.cursor, { maxEvents: 1 })).result.events).toEqual(first.events);
    const last = (await poll(receiver.token, first.cursor)).result;
    expect(last).toMatchObject({ hasMore: false, events: [{ eventId: sent[1] }] });
    expect((await poll(receiver.token, last.cursor)).result.events).toEqual([]);
    expect((await poll(sender.token, siblingStart)).result.events).toEqual([]);
    expect((await poll(receiver.token, "unusable")).result).toMatchObject({ truncated: true, events: [] });
    expect((await poll(receiver.token, start.cursor, { maxAgeMs: 0 })).result).toMatchObject({ truncated: true, events: [] });
    const stub = env.OPERATOR.get(env.OPERATOR.idFromName("operator"));
    await runInDurableObject(stub, (_instance, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE contributions SET created_at=0 WHERE id=?", sent[0]);
    });
    const gap = (await poll(receiver.token, start.cursor, { maxAgeMs: 60000 })).result;
    expect(gap).toMatchObject({ truncated: true, events: [], hasMore: true });
    const retained = (await poll(receiver.token, gap.cursor, { maxAgeMs: 60000 })).result;
    expect(retained).toMatchObject({ truncated: false, hasMore: false, events: [{ eventId: sent[1] }] });
    expect((await poll(outsider.token)).error.code).toBe(-32024);
    expect((await api(person.token, "remove_member", { actor: receiver.id, conversation })).ok).toBe(true);
    expect((await poll(receiver.token, last.cursor)).error.code).toBe(-32024);
  });
});
