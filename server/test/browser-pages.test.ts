import { env, exports as workerExports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Result } from "../src/operator";

const BASE = "https://cayapa.test";
const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
const visit = (path: string, init: RequestInit = {}) => worker.fetch(new Request(BASE + path, { redirect: "manual", ...init }));
const post = (path: string, fields: Record<string, string>, cookie = "") => visit(path, { method: "POST", headers: { Origin: BASE, Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
const read = (path: string, cookie: string) => visit(path, { headers: { Cookie: cookie } });
const nextLink = (html: string, label: string) => new RegExp(`href="([^"]+)"[^>]*>${label}</a>`).exec(html)?.[1].replaceAll("&amp;", "&") ?? null;

async function fixture() {
  const op = env.OPERATOR.get(env.OPERATOR.idFromName("operator"));
  const owner = await op.bootstrapOwner("Page owner");
  const stranger = await op.bootstrapOwner("Other page owner");
  const call = async (token: string, operation: string, args = {}) => {
    const result = await op.call(token, operation, args) as Result<any>;
    if (!result.ok) throw new Error(result.error.code);
    return result.value;
  };
  const agent = async (name: string) => {
    const made = await call(owner.token, "enroll_agent", { name });
    const issued = await op.issueToken(owner.token, made.actorId);
    if (!issued.ok) throw new Error(issued.error.code);
    return { id: made.actorId as string, ...issued.value };
  };
  const cookie = (await post("/login", { token: owner.token })).headers.getSetCookie()[0].split(";")[0];
  const strangerCookie = (await post("/login", { token: stranger.token })).headers.getSetCookie()[0].split(";")[0];
  return { op, owner, stranger, call, agent, cookie, strangerCookie };
}

describe("ADR-0029 browser collection adoption", () => {
  it("I3/I5: pages discovery and OAuth selection without losing a selected off-page conversation or widening owner authority", async () => {
    const f = await fixture();
    const agents = [];
    const conversations = [];
    for (let i = 0; i < 53; i++) {
      agents.push(await f.agent("Paged agent " + i));
      conversations.push(await f.call(f.owner.token, "create_conversation", { title: "Paged conversation " + i }));
    }
    const first = await (await read("/agents", f.cookie)).text();
    expect(first).not.toContain("Paged agent 52");
    const next = nextLink(first, "Next agents")!;
    const last = await (await read(next, f.cookie)).text();
    expect(last).toContain("Paged agent 52");
    expect(last).toContain("Connections and token history");
    const replaced = await read(next, f.strangerCookie);
    expect(replaced.status).toBe(400);
    expect(await replaced.text()).not.toContain("Paged agent 52");
    const selected = await read(`/c/${conversations[52].id}`, f.cookie);
    expect(selected.status).toBe(200);
    expect(await selected.text()).toContain("# Paged conversation 52");
    expect((await read(`/c/${conversations[52].id}`, f.strangerCookie)).status).toBe(404);
    const directory = await (await read("/conversations", f.cookie)).text();
    expect(await (await read(nextLink(directory, "Next conversations")!, f.cookie)).text()).toContain("Paged conversation 52");
    const picker = await (await read("/new", f.cookie)).text();
    expect(await (await read(nextLink(picker, "Next agents")!, f.cookie)).text()).toContain(`value="${agents[52].id}"`);
    for (let i = 0; i < 51; i++) {
      const room = await f.call(f.stranger.token, "create_conversation", { title: "Invitation page " + i });
      await f.call(f.stranger.token, "invite", { conversation: room.id, actor: f.owner.actorId });
    }
    const pendingPage = await f.call(f.owner.token, "collection_page", { collection: "invitations" });
    expect(pendingPage.items).toHaveLength(50);
    expect(pendingPage.next).not.toBeNull();
    const pendingResponse = await read("/invitations", f.cookie);
    expect(pendingResponse.status).toBe(200);
    const pending = await pendingResponse.text();
    const pendingNext = nextLink(pending, "Next invitations");
    expect(pendingNext).not.toBeNull();
    expect(await (await read(pendingNext!, f.cookie)).text()).toContain("Invitation page 50");
    const registration = await (await visit("/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://client.test/pages"], client_name: "Paged app", token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] }) })).json<any>();
    const verifier = "a".repeat(64);
    const challenge = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    const query = new URLSearchParams({ response_type: "code", client_id: registration.client_id, redirect_uri: "https://client.test/pages", code_challenge: challenge, code_challenge_method: "S256", resource: BASE + "/mcp" });
    const consent = await read("/authorize?" + query, f.cookie);
    const page = await read(nextLink(await consent.text(), "Next agents")!, f.cookie);
    expect(page.status).toBe(200);
    const consentHtml = await page.text();
    expect(consentHtml).toContain(`value="${agents[52].id}"`);
    const handle = /name="handle" value="([^"]+)"/.exec(consentHtml)![1];
    const cookie = [f.cookie, ...page.headers.getSetCookie().map((value) => value.split(";")[0])].join("; ");
    const approved = await post("/authorize", { handle, decision: "approve", agent: agents[52].id }, cookie);
    expect(approved.status).toBe(302);
    const code = new URL(approved.headers.get("Location")!).searchParams.get("code")!;
    const tokens = await (await post("/oauth/token", { grant_type: "authorization_code", code, redirect_uri: "https://client.test/pages", client_id: registration.client_id, code_verifier: verifier, resource: BASE + "/mcp" })).json<any>();
    const who = await (await visit("/mcp", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + tokens.access_token }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }) })).json<any>();
    expect(who.result.structuredContent.actor.id).toBe(agents[52].id);
    expect((await f.op.browserAgent(f.stranger.token, agents[52].id)).ok).toBe(false);
  });

  it("I5/I8: archived connections and wake routes remain reachable while current controls stay visible", async () => {
    const f = await fixture();
    const actor = await f.agent("Long-lived agent");
    const routeIds: string[] = [];
    for (let i = 0; i < 103; i++) {
      const issued = await f.op.issueToken(f.owner.token, actor.id);
      if (!issued.ok) throw new Error(issued.error.code);
      await f.call(f.owner.token, "revoke_credential", { credential: issued.value.credentialId });
      const route = await f.call(actor.token, "propose_wake_subscription", { mechanism: "signed_webhook", intentKey: "archive-route-" + i });
      routeIds.push(route.id);
      await f.call(f.owner.token, "set_wake_subscription_status", { id: route.id, status: "revoked", expectedRevision: route.revision, intentKey: "archive-revoke-" + i });
    }
    const current = await f.call(actor.token, "propose_wake_subscription", { mechanism: "signed_webhook", intentKey: "current-route" });
    const settings = await (await read(`/console/attention?actor=${actor.id}`, f.cookie)).text();
    expect(settings).toContain(`id="route-${current.id}"`);
    expect(settings).toContain("All connection history");
    expect(settings).toContain("All wake route history");
    expect(settings).toContain("No active connection is shown on this page.");
    expect(settings).not.toContain("Connect an active host before adding a wake route.");
    const connectionHistory = await (await read(`/console/attention/history?actor=${actor.id}&kind=connections`, f.cookie)).text();
    expect(connectionHistory).toContain(`<option value="${actor.credentialId}">`);
    const proposed = await post("/console/attention/propose", { actor: actor.id, connectionId: actor.credentialId, mechanism: "signed_webhook", purpose: "agent", on: "mention", intentKey: "archived-active-connection-proposal" }, f.cookie);
    expect(proposed.status).toBe(303);
    const afterProposal = await f.call(f.owner.token, "list_wake_subscriptions", { actor: actor.id });
    const added = afterProposal.subscriptions.find((route: any) => route.id !== current.id && route.authorization === "proposed");
    expect(added.connectionId).toBe(actor.credentialId);
    let path: string | null = `/console/attention/history?actor=${actor.id}&kind=subscriptions`;
    const seen: string[] = [];
    for (let page = 0; path && page < 5; page++) {
      const response = await read(path, f.cookie);
      expect(response.status).toBe(200);
      const html = await response.text();
      seen.push(...[...html.matchAll(/id="route-([^"]+)"/g)].map((match) => match[1]));
      expect(html).not.toMatch(/target_ciphertext|target_fingerprint|cyp_/);
      path = nextLink(html, "Next routes");
    }
    expect(path).toBeNull();
    expect(seen).toEqual([...routeIds, current.id, added.id]);
    path = `/console/connections?actor=${actor.id}`;
    let count = 0;
    for (let page = 0; path && page < 5; page++) {
      const html = await (await read(path, f.cookie)).text();
      count += [...html.matchAll(/<section class="card">/g)].length;
      expect(html).toContain("Current check schedules and wake routes");
      path = nextLink(html, "Next connections");
    }
    expect(path).toBeNull();
    expect(count).toBe(104);
    expect((await read(`/console/connections?actor=${actor.id}`, f.strangerCookie)).status).toBe(404);
    expect((await read(`/console/attention/history?actor=${actor.id}&kind=subscriptions`, f.strangerCookie)).status).toBe(404);
  });

  it("I3/I6: delivery pages preserve all attributed receipt facts and never turn missing inline receipts into a false claim", async () => {
    const f = await fixture();
    const room = await f.call(f.owner.token, "create_conversation", { title: "Receipt detail" });
    const message = await f.call(f.owner.token, "send", { conversation: room.id, text: "Receipt navigation", intentKey: "receipts-message" });
    for (let i = 0; i < 52; i++) {
      const actor = await f.agent("Receipt actor " + i);
      await f.call(f.owner.token, "invite", { conversation: room.id, actor: actor.id, history: "all" });
      await f.call(actor.token, "acknowledge", { contribution: message.id });
    }
    const visible = await (await read(`/c/${room.id}`, f.cookie)).text();
    expect(visible).toContain("Delivery details");
    expect(visible).not.toContain("Received by");
    const path = `/c/${room.id}/delivery?message=${message.id}`;
    const first = await (await read(path, f.cookie)).text();
    expect(first).toContain("Receipt actor 49");
    expect(first).not.toContain("Receipt actor 51");
    const next = nextLink(first, "Next receipts")!;
    expect(await (await read(next, f.cookie)).text()).toContain("Receipt actor 51");
    expect((await read(next, f.strangerCookie)).status).toBe(404);
    await f.call(f.owner.token, "retract", { contribution: message.id });
    const removed = await (await read(`/c/${room.id}`, f.cookie)).text();
    expect(removed).toContain("Removed by its author");
    expect(removed).not.toContain("Receipt navigation");
  });
});
