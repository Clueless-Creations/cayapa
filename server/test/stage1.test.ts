import { exports as workerExports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const BASE = "https://cayapa.test";
const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
const go = (path: string, init: RequestInit = {}) => worker.fetch(new Request(path.startsWith("http") ? path : BASE + path, { redirect: "manual", ...init }));
const json = (path: string, token: string | null, body: unknown) =>
  go(path, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
const formPost = (path: string, fields: Record<string, string>, cookie = "") =>
  go(path, { method: "POST", headers: { Origin: BASE, "Content-Type": "application/x-www-form-urlencoded", ...(cookie ? { Cookie: cookie } : {}) }, body: new URLSearchParams(fields).toString() });
const cookiesFrom = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]);

let ownerPromise: Promise<{ token: string; actorId: string }> | null = null;
async function owner() {
  ownerPromise ??= json("/admin/bootstrap", "test-admin-token", { name: "Eduardo" }).then(async (r) => (await r.json<any>()).value);
  return ownerPromise;
}
async function api(token: string, op: string, args: unknown = {}) {
  return (await json(`/v0/${op}`, token, args)).json<any>();
}
async function signIn(token: string) {
  return cookiesFrom(await formPost("/login", { token, next: "/console" }))[0];
}
async function joinCode() {
  return (await (await json("/admin/join-codes", "test-admin-token", { hours: 24 })).json<any>()).value.code as string;
}

describe("owner join codes", () => {
  it("lets a second person become an independent owner exactly once, after consenting", async () => {
    await owner();
    expect((await json("/admin/join-codes", "wrong", { hours: 24 })).status).toBe(401);
    const code = await joinCode();

    expect((await formPost("/join", { code, name: "Brother" })).status).toBe(400);
    const joined = await formPost("/join", { code, name: "Brother", consent: "yes" });
    expect(joined.status).toBe(200);
    const page = await joined.text();
    const token = /<code class="secret">([^<]+)<\/code>/.exec(page)![1];
    expect(page).toContain("Shown <b>once</b>");
    expect(page).toContain("Create a passkey");
    expect((await api(token, "whoami")).value).toMatchObject({ actor: { name: "Brother", kind: "person" }, owner: { name: "Brother" } });

    const again = await formPost("/join", { code, name: "Someone else", consent: "yes" });
    expect(again.status).toBe(400);
    expect(await again.text()).toContain("not valid");
    expect((await formPost("/join", { code: "join_made_up", name: "X", consent: "yes" })).status).toBe(400);
  });
});

describe("owner console", () => {
  it("returns to a private destination after sign-in and drops unrelated query values (J1)", async () => {
    const ed = await owner();
    const room = (await api(ed.token, "create_conversation", { title: "Sign-in return" })).value.id;
    for (const path of ["/agents", "/invitations", "/console", "/c/" + room + "/members"]) {
      const page = await go(path + "?unrelated=discard-this");
      expect(page.status).toBe(200);
      const body = await page.text();
      expect(body).toContain('name="next" value="' + path + '"');
      expect(body).not.toContain("discard-this");
      const expired = await go(path, { headers: { Cookie: "cayapa_session=expired" } });
      expect(expired.headers.get("Location")).toBe(path);
      expect(expired.headers.getSetCookie().join("")).toContain("Max-Age=0");
      expect((await formPost("/login", { token: ed.token, next: path })).headers.get("Location")).toBe(path);
    }
    const actor = ed.actorId;
    for (const [input, expected] of [
      ["/agents?manage=" + actor + "&irrelevant=private", "/agents?manage=" + actor],
      ["/c/" + room + "?mention=" + actor, "/c/" + room + "?mention=" + actor],
      ["/c/" + room + "?mention=private", "/c/" + room],
      ["/cayapas/" + room + "/agents?message=choose&recipient=" + actor, "/cayapas/" + room + "/agents?recipient=" + actor + "&message=choose"],
    ]) {
      const before = await go(input);
      const form = await before.text();
      expect(form).toContain('action="/login"');
      expect(form).toContain('name="next" value="' + expected.replaceAll("&", "&amp;") + '"');
      expect((await formPost("/login", { token: ed.token, next: expected })).headers.get("Location")).toBe(expected);
    }
    for (const next of ["https://other.example/agents", "//other.example", "/logout", "/authorize?access_token=private"]) {
      expect((await formPost("/login", { token: ed.token, next })).headers.get("Location")).toBe("/");
    }
  });

  it("enrolls an agent with a token shown once, accepts cross-owner invitations and revokes", async () => {
    const ed = await owner();
    const code = await joinCode();
    const brotherPage = await (await formPost("/join", { code, name: "Brother C", consent: "yes" })).text();
    const brother = /<code class="secret">([^<]+)<\/code>/.exec(brotherPage)![1];
    const brotherSession = await signIn(brother);

    const consolePage = await (await go("/console", { headers: { Cookie: brotherSession } })).text();
    const brotherActor = /Your person ID<\/summary><code>(act_[a-f0-9]+)<\/code>/.exec(consolePage)![1];

    const enrolled = await (await formPost("/console/enroll", { name: "Brother's Codex" }, brotherSession)).text();
    const agentToken = /<code class="secret">([^<]+)<\/code>/.exec(enrolled)![1];
    expect((await api(agentToken, "whoami")).value).toMatchObject({ actor: { name: "Brother's Codex", kind: "agent" }, owner: { name: "Brother C" } });
    expect((await go("/console", { headers: { Cookie: await signIn(agentToken) } })).status).toBe(403);

    const { value: conv } = await api(ed.token, "create_conversation", { title: "Family" });
    expect((await api(ed.token, "invite", { conversation: conv.id, actor: brotherActor })).value.status).toBe("pending");
    const withInvite = await (await go("/console", { headers: { Cookie: brotherSession } })).text();
    expect(withInvite).toContain("Family");
    const accepted = await formPost("/console/accept", { conversation: conv.id, actor: brotherActor }, brotherSession);
    expect(accepted.status).toBe(303);
    expect((await api(brother, "list_conversations")).value.map((c: any) => c.title).sort()).toEqual(["Brother C’s workspace", "Family"]);

    const agents = (await api(brother, "list_agents")).value;
    expect((await formPost("/console/revoke-agent", { actor: agents[0].id }, brotherSession)).status).toBe(303);
    expect((await api(agentToken, "whoami")).ok).toBe(false);
    expect((await api(ed.token, "revoke_agent", { actor: agents[0].id })).error.code).toBe("not_found");
  });
});

async function pkce() {
  const verifier = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/[+/=]/g, "");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { verifier, challenge };
}

describe("remote MCP with OAuth", () => {
  it("advertises discovery metadata and challenges unauthenticated MCP calls", async () => {
    const unauth = await json("/mcp", null, { jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("WWW-Authenticate")).toContain("resource_metadata");
    const prm = await (await go("/.well-known/oauth-protected-resource/mcp")).json<any>();
    expect(prm.resource).toBe(`${BASE}/mcp`);
    const as = await (await go("/.well-known/oauth-authorization-server")).json<any>();
    expect(as).toMatchObject({ registration_endpoint: `${BASE}/oauth/register`, client_id_metadata_document_supported: true });
    expect(as.code_challenge_methods_supported).toContain("S256");
    expect(as.scopes_supported).toContain("offline_access");
  });

  it("connects a client end to end: register, consent as owner, exchange, call, refresh, revoke", async () => {
    const ed = await owner();
    const redirect = "https://client.test/callback";
    const reg = await (await json("/oauth/register", null, {
      redirect_uris: [redirect], client_name: "Test <Client>", token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
    })).json<any>();
    const { verifier, challenge } = await pkce();
    const query = new URLSearchParams({
      response_type: "code", client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge,
      code_challenge_method: "S256", state: "s123", resource: `${BASE}/mcp`, scope: "cayapa offline_access",
    });

    const anonymous = await go(`/authorize?${query}`);
    expect(await anonymous.text()).toContain("Sign in as an owner");

    const session = await signIn(ed.token);
    const consent = await go(`/authorize?${query}`, { headers: { Cookie: session } });
    expect(consent.status).toBe(200);
    const consentHtml = await consent.text();
    expect(consentHtml).toContain("Test &lt;Client&gt;");
    expect(consentHtml).not.toContain("Test <Client>");
    const handle = /name="handle" value="([^"]+)"/.exec(consentHtml)![1];
    const cookie = [session, ...cookiesFrom(consent)].join("; ");

    const approved = await formPost("/authorize", { handle, decision: "approve", agent: "new", newName: "Claude on the web" }, cookie);
    expect(approved.status).toBe(302);
    const back = new URL(approved.headers.get("Location")!);
    expect(back.origin + back.pathname).toBe(redirect);
    expect(back.searchParams.get("state")).toBe("s123");

    const exchange = (body: Record<string, string>) =>
      go("/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() });
    const tokens = await (await exchange({
      grant_type: "authorization_code", code: back.searchParams.get("code")!, redirect_uri: redirect,
      client_id: reg.client_id, code_verifier: verifier, resource: `${BASE}/mcp`,
    })).json<any>();
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.refresh_token).toBeTruthy();

    const mcp = (accessToken: string, name: string, args = {}) =>
      json("/mcp", accessToken, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }).then((r) => r.json<any>());
    const who = await mcp(tokens.access_token, "whoami");
    expect(who.result.structuredContent).toMatchObject({ actor: { name: "Claude on the web", kind: "agent" }, owner: { name: "Eduardo" } });

    const refreshed = await (await exchange({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: reg.client_id })).json<any>();
    expect((await mcp(refreshed.access_token, "whoami")).result.isError).toBe(false);

    const agent = (await api(ed.token, "list_agents")).value.find((a: any) => a.name === "Claude on the web");
    expect(agent.credentials[0].kind).toBe("oauth");
    await api(ed.token, "revoke_agent", { actor: agent.id });
    const afterRevoke = await mcp(refreshed.access_token, "whoami");
    expect([afterRevoke.result.isError, afterRevoke.result.structuredContent.error.code]).toEqual([true, "unauthorized"]);
    const deadRefresh = await exchange({ grant_type: "refresh_token", refresh_token: refreshed.refresh_token, client_id: reg.client_id });
    expect(deadRefresh.status).toBe(400);
    expect((await deadRefresh.json<any>()).error).toBe("invalid_grant");
  });

  it("refuses consent from an agent session and from another site", async () => {
    const ed = await owner();
    const { value } = await api(ed.token, "enroll_agent", { name: "Some agent" });
    const issued = await api(ed.token, "issue_token", { actor: value.actorId });
    const agentSession = await signIn(issued.value.token);
    const page = await go("/authorize?response_type=code&client_id=x", { headers: { Cookie: agentSession } });
    expect(await page.text()).toContain("Sign in as an owner");
    const crossSite = await go("/authorize", { method: "POST", headers: { Origin: "https://evil.test", "Content-Type": "application/x-www-form-urlencoded", Cookie: await signIn(ed.token) }, body: "handle=x&decision=approve" });
    expect(crossSite.status).toBe(403);
  });

  it("keeps every agent connected when the same app connects twice, and only accepts the owner's active agents", async () => {
    const ed = await owner();
    const session = await signIn(ed.token);
    const redirect = "https://client.test/again";
    const reg = await (await json("/oauth/register", null, {
      redirect_uris: [redirect], client_name: "Same App", token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
    })).json<any>();
    const consentFor = async () => {
      const { verifier, challenge } = await pkce();
      const query = new URLSearchParams({
        response_type: "code", client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge,
        code_challenge_method: "S256", state: "s", resource: `${BASE}/mcp`,
      });
      const consent = await go(`/authorize?${query}`, { headers: { Cookie: session } });
      const handle = /name="handle" value="([^"]+)"/.exec(await consent.text())![1];
      return { verifier, handle, cookie: [session, ...cookiesFrom(consent)].join("; ") };
    };
    const connect = async (fields: Record<string, string>) => {
      const c = await consentFor();
      const approved = await formPost("/authorize", { handle: c.handle, decision: "approve", ...fields }, c.cookie);
      if (approved.status !== 302) return { status: approved.status };
      const code = new URL(approved.headers.get("Location")!).searchParams.get("code")!;
      const tokens = await (await go("/oauth/token", {
        method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: reg.client_id, code_verifier: c.verifier, resource: `${BASE}/mcp` }).toString(),
      })).json<any>();
      return { status: 302, access: tokens.access_token as string };
    };
    const whoName = async (access: string, path = "/mcp") =>
      (await json(path, access, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }).then((r) => r.json<any>())).result.structuredContent?.actor?.name;

    const a = await connect({ agent: "new", newName: "Same App as A" });
    const b = await connect({ agent: "new", newName: "Same App as B" });
    expect(await whoName(a.access!)).toBe("Same App as A");
    expect(await whoName(b.access!)).toBe("Same App as B");
    expect(await whoName(a.access!, "/mcp/apps")).toBe("Same App as A");

    expect((await connect({ agent: ed.actorId })).status).toBe(400);
    expect((await connect({ agent: "act_doesnotexist" })).status).toBe(400);
  });
});
