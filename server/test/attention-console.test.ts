import { env, exports as workerExports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Operator } from "../src/operator";
import { renderAttentionConsole } from "../src/attention-console";

const BASE = "https://cayapa.test";
const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
const visit = (path: string, init: RequestInit = {}) => worker.fetch(new Request(BASE + path, { redirect: "manual", ...init }));
const api = async (token: string, operation: string, args: unknown = {}) => (await visit(`/v0/${operation}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(args) })).json<any>();
const postForm = (path: string, fields: Record<string, string> | [string, string][], cookie: string, origin = BASE) => visit(path, { method: "POST", headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
const signIn = async (token: string) => (await postForm("/login", { token }, "")).headers.getSetCookie()[0].split(";")[0];

async function fixture() {
  const op = (env.OPERATOR as DurableObjectNamespace<Operator>).get(env.OPERATOR.idFromName("operator"));
  const owner = await op.bootstrapOwner("Attention owner");
  const stranger = await op.bootstrapOwner("Other owner");
  const agent = (await api(owner.token, "enroll_agent", { name: "Home <Manager>" })).value.actorId;
  const issued = (await api(owner.token, "issue_token", { actor: agent })).value;
  return { owner, stranger, agent, connection: issued.credentialId as string, agentToken: issued.token as string, cookie: await signIn(owner.token) };
}

describe("ADR-0019 and ADR-0020 owner attention controls", () => {
  it("I1/I3: edits an owned profile through the browser and refuses another owner, an agent and a cross-site form", async () => {
    const f = await fixture();
    const path = `/console/attention?actor=${f.agent}`;
    const initial = await visit(path, { headers: { Cookie: f.cookie } });
    expect(initial.status).toBe(200);
    const body = await initial.text();
    expect(body).toContain("Home &lt;Manager&gt; checks in");
    expect(body).toContain("Wake delivery needs operator setup");
    expect(body).toContain("No wake route yet");
    expect(body).not.toContain("<Manager>");
    const profile = (await api(f.owner.token, "member_profile", { actor: f.agent })).value;
    const fields = { actor: f.agent, role: '<img src=x onerror="alert(1)">', expectedRevision: String(profile.preference.revision), intentKey: "browser-profile" };
    expect((await postForm("/console/attention/profile", fields, f.cookie, "https://other.test")).status).toBe(403);
    const changed = await postForm("/console/attention/profile", fields, f.cookie);
    expect(changed.status).toBe(303);
    expect(changed.headers.get("Location")).toContain(`actor=${f.agent}`);
    expect((await api(f.owner.token, "member_profile", { actor: f.agent })).value).toMatchObject({ role: fields.role, preference: { showPresence: false } });
    const rendered = await (await visit(path, { headers: { Cookie: f.cookie } })).text();
    expect(rendered).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(rendered).not.toContain('<img src=x');
    const strangerCookie = await signIn(f.stranger.token);
    expect((await visit(path, { headers: { Cookie: strangerCookie } })).status).toBe(404);
    expect((await postForm("/console/attention/profile", { ...fields, intentKey: "foreign-profile" }, strangerCookie)).status).toBe(404);
    expect((await visit(path, { headers: { Cookie: await signIn(f.agentToken) } })).status).toBe(403);
  });

  it("I6: records the selected agent connection's declaration without configuring a host scheduler", async () => {
    const f = await fixture();
    const profile = (await api(f.owner.token, "member_profile", { actor: f.agent })).value;
    const connection = profile.connections.find((item: { id: string }) => item.id === f.connection);
    const expiresAt = new Date(Date.now() + 86400000).toISOString().slice(0, 16);
    const fields: [string, string][] = [["actor", f.agent], ["connection", f.connection], ["expectedRevision", String(connection.revision)], ["intentKey", "browser-presence"], ["mode", "scheduled"], ["intervalMinutes", "60"], ["expiresAt", expiresAt], ["timeZone", "America/Chicago"], ["startLocal", "08:00"], ["endLocal", "21:00"], ["weekdays", "1"], ["weekdays", "2"]];
    expect((await postForm("/console/attention/presence", fields, f.cookie)).status).toBe(303);
    const updated = (await api(f.owner.token, "member_profile", { actor: f.agent })).value.connections.find((item: { id: string }) => item.id === f.connection);
    expect(updated.declaration).toMatchObject({ mode: "scheduled", intervalMs: 3600000, declaredBy: "owner", activeWindow: { timeZone: "America/Chicago", weekdays: [1, 2] } });
    const html = await (await visit(`/console/attention?actor=${f.agent}`, { headers: { Cookie: f.cookie } })).text();
    expect(html).toContain("Declared");
    expect(html).toContain("Saving a schedule here does not create a routine in the host.");
    expect(html).not.toContain("Received by");
  });

  it("I7/I8: proposes an owner route without sending, preserves idempotency and never reflects submitted secrets on failure", async () => {
    const f = await fixture();
    const fields: [string, string][] = [["actor", f.agent], ["connectionId", f.connection], ["intentKey", "browser-proposal"], ["mechanism", "signed_webhook"], ["purpose", "owner_notice"], ["on", "mention"], ["on", "handoff"]];
    expect((await postForm("/console/attention/propose", fields, f.cookie)).status).toBe(303);
    expect((await postForm("/console/attention/propose", fields, f.cookie)).status).toBe(303);
    const routes = (await api(f.owner.token, "list_wake_subscriptions", { actor: f.agent })).value;
    expect(routes.subscriptions).toHaveLength(1);
    expect(routes.subscriptions[0]).toMatchObject({ authorization: "proposed", verification: "unverified", targetLabel: null, lastAttemptAt: null });
    const route = routes.subscriptions[0];
    const secret = "test-only-secret-that-must-not-be-reflected";
    const failed = await postForm("/console/attention/configure", { actor: f.agent, id: route.id, intentKey: "browser-configure", expectedRevision: String(route.revision), url: "https://receiver.example/private-token", secret, expiresAt: new Date(Date.now() + 86400000).toISOString().slice(0, 16) }, f.cookie);
    expect(failed.status).toBe(400);
    const error = await failed.text();
    expect(error).not.toContain(secret);
    expect(error).not.toContain("private-token");
    expect(error).toContain("Secret fields must be entered again");
    const page = await (await visit(`/console/attention?actor=${f.agent}`, { headers: { Cookie: f.cookie } })).text();
    expect(page).toContain("Notice to you");
    expect(page).toContain("Needs a destination");
    expect(page).toContain("generic notice");
    expect(page).toContain("Quiet hours for notices");
  });

  it("I6/I8: labels an expired app subscription and leaves native verification to the connected app", async () => {
    const f = await fixture();
    const profile = (await api(f.owner.token, "member_profile", { actor: f.agent })).value;
    const me = (await api(f.owner.token, "whoami")).value;
    const page = renderAttentionConsole(me, profile, { configured: true, deliveryEnabled: true, ownerNoticesEnabled: false, subscriptions: [{ id: "route_fixture", actorId: f.agent, connectionId: f.connection, mechanism: "mcp_events", on: ["mention"], conversation: null, scope: "restricted_conversation", purpose: "agent", authorization: "approved", verification: "verified", health: "healthy", revision: 7, configurationRevision: 4, expiresAt: Date.now() + 86400000, activeUntil: Date.now() - 60000, targetLabel: "https://receiver.example/…", createdAt: Date.now() - 3600000, lastAttemptAt: null, lastOutcome: null, receiptDelayMs: 600000, responseDeadline: false, quietHours: null }] });
    expect(page).toContain("App subscription expired");
    expect(page).toContain("Limited to one private conversation joined by this agent");
    expect(page).not.toContain("Applies only within conversations");
    expect(page).toContain("Configuration version</dt><dd>4");
    expect(page).toContain("The connected app completes verification");
    expect(page).not.toContain('action="/console/attention/verify"');
    expect(page).not.toContain("Verified route");
    expect(page).toContain('name="url" autocomplete="off" placeholder=');
    expect(page).toContain('name="secret" autocomplete="new-password">');
  });
});
