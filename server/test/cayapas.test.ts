import { runInDurableObject } from "cloudflare:test";
import { env, exports as workerExports } from "cloudflare:workers";
import { CLIENT_ATTEMPTS, hashToken } from "../src/store";
import { handleJoin } from "../src/invite-ui";
import type { Env } from "../src/env";
import { beforeEach, expect, it } from "vitest";

const base = "https://cayapa.test";
const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;

let clientNumber = 0;
beforeEach(() => { clientNumber++; });
const clientAddress = () => "198.51.100." + clientNumber;

async function post(path: string, body: unknown, token?: string, client?: string) {
  const headers = new Headers({ "Content-Type": "application/json" });
  headers.set("CF-Connecting-IP", client ?? clientAddress());
  if (token) headers.set("Authorization", "Bearer " + token);
  const response = await worker.fetch(new Request(base + path, {
    method: "POST", headers, body: JSON.stringify(body),
  }));
  return response.json<any>();
}

async function api(token: string, operation: string, args: unknown = {}) {
  const result = await post("/v0/" + operation, args, token);
  if (!result.ok) throw new Error(operation + ": " + result.error.code);
  return result.value;
}

async function form(path: string, fields: Record<string, string>, cookie = "") {
  return worker.fetch(new Request(base + path, {
    method: "POST", redirect: "manual", headers: { Origin: base, "CF-Connecting-IP": clientAddress(), "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie },
    body: new URLSearchParams(fields),
  }));
}

function audienceOf(preview: string) {
  const audience = /name="audience" value="([^"]+)"/.exec(preview)?.[1];
  if (!audience) throw new Error("Missing audience in workspace invitation preview");
  return audience;
}

async function register(code: string, name: string, audience = "") {
  const response = await form("/join", { code, name, consent: "yes", audience });
  expect(response.status).toBe(200);
  const html = await response.text();
  const token = /<code class="secret">([^<]+)<\/code>/.exec(html)?.[1];
  if (!token) throw new Error("Missing owner's one-time sign-in token");
  return token;
}

async function owner(name: string) {
  const issue = await post("/admin/join-codes", { hours: 24 }, "test-admin-token");
  return register(issue.value.code, name);
}

async function invite(token: string, cayapa: string) {
  const link = await api(token, "create_invite_link", { cayapa, ttlHours: 24 });
  const url = new URL(link.url);
  expect(url.origin + url.pathname + url.search).toBe(base + "/join");
  const code = new URLSearchParams(url.hash.slice(1)).get("code");
  if (!code) throw new Error("Missing invitation fragment");
  return { code, id: link.id };
}

it("brings a fresh owner into the home and auto-join channels and keeps private channels hidden", async () => {
  const steward = await owner("Synthetic steward");
  const { id: cayapa } = await api(steward, "create_cayapa", { name: "Study group" });
  const channel = (title: string, visibility: string, autoJoin = false, history = "all") =>
    api(steward, "create_conversation", { cayapa, title, visibility, autoJoin, history });
  const welcome = await channel("Welcome", "open", true, "new");
  const reading = await channel("Reading", "open");
  const privateRoom = await channel("Private notebooks", "private");
  await api(steward, "send", { conversation: welcome.id, text: "Earlier", intentKey: "before-join" });
  const { code } = await invite(steward, cayapa);
  const preview = await post("/v0/invite_preview", { code });
  expect(preview.value).toEqual({ cayapa: "Study group", inviter: "Synthetic steward", channels: ["Welcome"], history: ["new"], audience: expect.any(String) });

  const audience = audienceOf(await (await form("/join/preview", { code })).text());
  const member = await register(code, "Synthetic participant", audience);
  const listed = await api(member, "list_conversations");
  const personal = (await api(member, "list_cayapas")).find((home: any) => home.isSteward);
  expect(personal.name).toBe("Synthetic participant’s workspace");
  expect(listed.map((c: any) => c.id).sort()).toEqual([personal.id, cayapa, welcome.id].sort());
  expect(listed.find((c: any) => c.id === welcome.id)).toMatchObject({
    title: "Welcome", role: "member", members: 2, latestSeq: 1, cayapa: { id: cayapa, name: "Study group", home: false },
  });
  expect((await api(member, "read", { conversation: welcome.id })).items).toHaveLength(0);
  const channels = await api(member, "list_channels", { cayapa });
  expect(channels.map((c: any) => c.id).sort()).toEqual([cayapa, welcome.id, reading.id].sort());
  expect((await post("/v0/join_channel", { channel: privateRoom.id }, member)).ok).toBe(false);
  expect(await api(member, "join_channel", { channel: reading.id })).toEqual({ joined: true });
  expect((await post("/v0/create_invite_link", { cayapa }, member)).ok).toBe(false);
  const actor = (await api(member, "whoami")).actor;
  await api(steward, "invite", { conversation: privateRoom.id, actor: actor.id });
  const invitations = await api(member, "pending_invitations");
  expect(invitations.map((i: { title: string }) => i.title)).toEqual(["Private channel"]);
  await api(steward, "send", { conversation: privateRoom.id, text: "Before acceptance", intentKey: "private-before" });
  await api(member, "accept_invitation", { conversation: privateRoom.id, actor: actor.id });
  expect((await api(member, "read", { conversation: privateRoom.id })).items).toHaveLength(0);
  expect((await api(member, "list_channels", { cayapa })).map((c: { title: string }) => c.title)).toContain("Private notebooks");
  const spent = await post("/v0/invite_preview", { code });
  const unknown = await post("/v0/invite_preview", { code: "unknown" });
  expect(spent.ok).toBe(false);
  expect(spent.error).toEqual(unknown.error);
});

it("honors the existing owner's identity and ends the owner's and agents' access through either home departure path", async () => {
  const steward = await owner("Organizer");
  const member = await owner("Returning owner");
  const personalWorkspace = (await api(member, "list_cayapas")).find((home: any) => home.isSteward);
  const { actor } = await api(member, "whoami");
  const { actorId } = await api(member, "enroll_agent", { name: "Member agent" });
  const { token: agentToken } = await api(member, "issue_token", { actor: actorId });
  const { id: cayapa } = await api(steward, "create_cayapa", { name: "Workshop" });
  const { id: channel } = await api(steward, "create_conversation", { cayapa, title: "Lobby", visibility: "open", autoJoin: true });
  const { id: unrelated } = await api(member, "create_conversation", { title: "Independent" });
  await api(member, "invite", { conversation: unrelated, actor: actorId });

  for (const departure of ["leave", "remove_member"]) {
    const { code } = await invite(steward, cayapa);
    const { audience } = (await post("/v0/invite_preview", { code })).value;
    expect((await post("/v0/redeem_invite", { code, audience }, agentToken)).ok).toBe(false);
    if (departure === "leave") {
      expect((await post("/v0/redeem_invite", { code }, member)).error.code).toBe("conflict");
      await api(steward, "create_conversation", { cayapa, title: "Announcements", visibility: "open", autoJoin: true });
      expect((await post("/v0/redeem_invite", { code, audience }, member)).error.code).toBe("conflict");
      const updated = (await post("/v0/invite_preview", { code })).value;
      expect(updated.channels).toContain("Announcements");
      const result = await api(member, "redeem_invite", { code, audience: updated.audience });
      expect(result.cayapa.id).toBe(cayapa);
    } else {
      const login = await form("/login", { token: member, next: "/console" });
      expect(login.status).toBe(303);
      const cookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
      const preview = await form("/join/preview", { code }, cookie);
      expect(preview.status).toBe(200);
      const html = await preview.text();
      expect(html).toContain("Join as Returning owner");
      const accepted = await form("/join", { code, existing: "yes", actor: actor.id, audience: audienceOf(html) }, cookie);
      expect(accepted.status).toBe(303);
      expect(new URL(accepted.headers.get("Location")!, base).pathname).toBe("/c/" + cayapa);
    }
    expect((await api(member, "whoami")).actor.id).toBe(actor.id);
    expect((await post("/v0/redeem_invite", { code, audience }, member)).ok).toBe(false);
    await post("/v0/invite", { conversation: channel, actor: actorId }, steward);
    expect(await api(member, "pending_invitations")).toHaveLength(0);
    await api(member, "invite", { conversation: channel, actor: actorId });
    expect((await api(agentToken, "read", { conversation: channel })).items).toEqual([]);
    await api(departure === "leave" ? member : steward, departure, { conversation: cayapa, actor: actor.id });
    for (const token of [member, agentToken]) {
      const remaining = await api(token, "list_conversations");
      expect(remaining.map((c: any) => c.id).sort()).toEqual((token === member ? [personalWorkspace.id, unrelated] : [unrelated]).sort());
      expect(remaining.find((c: any) => c.id === unrelated).cayapa).toBeNull();
      expect((await post("/v0/read", { conversation: channel }, token)).ok).toBe(false);
    }
  }
});

it("bounds unused links across a steward's cayapas and invalidates links when revoked or the steward departs", async () => {
  const steward = await owner("Link manager");
  const first = (await api(steward, "create_cayapa", { name: "First" })).id;
  const second = (await api(steward, "create_cayapa", { name: "Second" })).id;
  for (const ttlHours of [0, 169]) {
    expect((await post("/v0/create_invite_link", { cayapa: first, ttlHours }, steward)).error.code).toBe("invalid");
  }
  const links = await Promise.all(Array.from({ length: 5 }, () => invite(steward, first)));
  expect((await post("/v0/create_invite_link", { cayapa: second }, steward)).error.code).toBe("rate_limited");
  await api(steward, "revoke_invite_link", { id: links[0].id });
  const replacement = await invite(steward, second);
  const expiring = links[2];
  const codeHash = await hashToken(expiring.code);
  const operator = env.OPERATOR.get(env.OPERATOR.idFromName("operator"));
  await runInDurableObject(operator, (_instance, state) => {
    state.storage.sql.exec("UPDATE cayapa_invites SET expires_at = ? WHERE code_hash = ?", Date.now() - 1, codeHash);
  });
  const expired = await post("/v0/invite_preview", { code: expiring.code });
  const revoked = await post("/v0/invite_preview", { code: links[0].code });
  expect(revoked.ok).toBe(false);
  expect(expired.error).toEqual(revoked.error);
  expect((await post("/v0/invite_preview", { code: replacement.code })).ok).toBe(true);
  await api(steward, "leave_cayapa", { cayapa: first });
  const inactive = await post("/v0/invite_preview", { code: links[1].code });
  expect(inactive.error).toEqual(revoked.error);
});

it("shares each client's attempt limit between previews and redemption without consuming a blocked invitation", async () => {
  const steward = await owner("Preview steward");
  const member = await owner("Preview member");
  const { id: cayapa } = await api(steward, "create_cayapa", { name: "Preview group" });
  const { code } = await invite(steward, cayapa);
  const client = "192.0.2.8";
  let audience = "";
  for (let attempt = 0; attempt < CLIENT_ATTEMPTS; attempt++) {
    const preview = await post("/v0/invite_preview", { code }, undefined, client);
    expect(preview.ok).toBe(true);
    audience = preview.value.audience;
  }
  const blocked = await post("/v0/redeem_invite", { code, audience }, member, client);
  expect(blocked.error.code).toBe("rate_limited");
  const joined = await post("/v0/redeem_invite", { code, audience }, member, "192.0.2.9");
  expect(joined.value.cayapa.id).toBe(cayapa);
});

it.each(["new", "returning"])("requires the %s owner to review changed auto-join channels before redeeming", async (kind) => {
  const steward = await owner("Consent steward");
  const { id: cayapa } = await api(steward, "create_cayapa", { name: "Consent group" });
  const { code } = await invite(steward, cayapa);
  let cookie = "";
  const fields: Record<string, string> = { code };
  if (kind === "returning") {
    const token = await owner("Returning participant");
    const login = await form("/login", { token, next: "/console" });
    cookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    fields.existing = "yes";
    fields.actor = (await api(token, "whoami")).actor.id;
  } else {
    Object.assign(fields, { name: "New participant", consent: "yes" });
  }
  const preview = await form("/join/preview", { code }, cookie);
  const oldAudience = audienceOf(await preview.text());
  await api(steward, "create_conversation", { cayapa, title: "New audience", visibility: "open", autoJoin: true });
  const missing = await form("/join", fields, cookie);
  expect(missing.status).toBe(409);
  expect(await missing.text()).toContain("New audience");
  const stale = await form("/join", { ...fields, audience: oldAudience }, cookie);
  expect(stale.status).toBe(409);
  const updated = await stale.text();
  expect(updated).toContain("New audience");
  expect((await api(steward, "list_members", { conversation: cayapa })).members).toHaveLength(1);
  const accepted = await form("/join", { ...fields, audience: audienceOf(updated) }, cookie);
  expect(accepted.status).toBe(kind === "returning" ? 303 : 200);
  expect((await api(steward, "list_members", { conversation: cayapa })).members).toHaveLength(2);
});

it("registers independent owners on the app origin, bounds registration and never repeats a submitted form", async () => {
  await post("/admin/bootstrap", { name: "Operator fixture" }, "test-admin-token");
  const signup = async () => {
    const html = await (await worker.fetch(new Request(base + "/signup"))).text();
    return /name="intent" value="([^"]+)"/.exec(html)![1];
  };
  const intent = await signup();
  const fields = { name: "Same name", consent: "yes", intent };
  expect((await form("/signup", { ...fields, consent: "" })).status).toBe(400);
  const first = await form("/signup", fields);
  expect(first.status).toBe(200);
  expect((await form("/signup", fields)).status).toBe(409);
  const second = await form("/signup", { ...fields, intent: await signup() });
  const homes = [];
  for (const response of [first, second]) {
    const welcome = await response.text();
    expect(welcome).toContain('<button disabled data-passkey="register"');
    expect(welcome).toContain('/passkey.js?v=2');
    const token = /<code class="secret">([^<]+)/.exec(welcome)![1];
    const workspaces = await api(token, "list_cayapas");
    expect(workspaces).toHaveLength(1);
    expect(workspaces[0]).toMatchObject({ isSteward: true, people: 1 });
    homes.push(workspaces[0].id);
  }
  expect(homes[0]).not.toBe(homes[1]);
  for (let i = 0; i < 3; i++) expect((await form("/signup", { ...fields, intent: await signup() })).status).toBe(200);
  expect((await form("/signup", { ...fields, intent: await signup() })).status).toBe(429);
  const alternate = "https://alternate.test";
  expect((await worker.fetch(new Request(alternate + "/signup", { redirect: "manual" }))).headers.get("Location")).toBe(base + "/signup");
  expect((await worker.fetch(new Request(alternate + "/signup", { method: "POST", headers: { Origin: alternate }, body: new URLSearchParams(fields) }))).status).toBe(403);
});

it("reconfirms the current person if an account changes after invitation preview", async () => {
  const creator = await owner("Host");
  const alice = await owner("One");
  const bo = await owner("Two");
  const id = (await api(creator, "list_cayapas"))[0].id;
  const { code } = await invite(creator, id);
  const first = await api(alice, "whoami");
  const preview = await (await form("/join/preview", { code }, "cayapa_session=" + alice)).text();
  const changed = await form("/join", { code, existing: "yes", actor: first.actor.id, audience: audienceOf(preview) }, "cayapa_session=" + bo);
  expect(changed.status).toBe(409);
  expect(await changed.text()).toContain("Join as Two");
  expect((await api(bo, "list_cayapas")).some((c: any) => c.id === id)).toBe(false);
  expect((await post("/v0/invite_preview", { code })).ok).toBe(true);
});

it("requires consent, reuses the pair in its workspace and respects ending a direct conversation", async () => {
  const organizer = await owner("Ari");
  const guest = await owner("Sol");
  const stranger = await owner("Lee");
  const [{ actor: ari }, { actor: sol }, { actor: lee }] = await Promise.all([organizer, guest, stranger].map(t => api(t, "whoami")));
  const [{ id: cayapa }] = await api(organizer, "list_cayapas");
  const open = (token: string, actor: string) => post("/v0/open_direct", { cayapa, actor }, token);
  expect((await open(organizer, sol.id)).error.code).toBe("not_found");
  const { code } = await invite(organizer, cayapa);
  const { audience } = (await post("/v0/invite_preview", { code })).value;
  await api(guest, "redeem_invite", { code, audience });
  const full = await api(organizer, "create_conversation", { cayapa, title: "Archive", visibility: "private", history: "all" });
  await api(organizer, "send", { conversation: full.id, text: "Earlier history", intentKey: "early-archive" });
  const add = await form(`/c/${full.id}/add`, { agent: sol.id, role: "member" }, "cayapa_session=" + organizer);
  expect(add.status).toBe(303);
  await api(guest, "accept_invitation", { conversation: full.id, actor: sol.id });
  expect((await api(guest, "read", { conversation: full.id })).items[0].text).toBe("Earlier history");
  const created = await open(organizer, sol.id);
  expect(created.ok).toBe(true);
  const id = created.value.id;
  expect((await open(organizer, sol.id)).value.id).toBe(id);
  expect((await open(guest, ari.id)).value).toMatchObject({ id, review: true });
  expect((await open(stranger, ari.id)).error.code).toBe("not_found");
  expect((await open(organizer, lee.id)).error.code).toBe("not_found");
  expect((await api(organizer, "list_channels", { cayapa })).map((c: any) => c.id)).not.toContain(id);
  expect((await api(guest, "pending_invitations"))[0]).toMatchObject({ title: "Direct conversation", invited_by: "Ari" });
  await api(organizer, "send", { conversation: id, text: "First message", intentKey: "dm-first" });
  expect((await post("/v0/read", { conversation: id }, guest)).error.code).toBe("not_found");
  expect((await post("/v0/invite", { conversation: id, actor: lee.id }, organizer)).ok).toBe(false);
  const operator = env.OPERATOR.get(env.OPERATOR.idFromName("operator"));
  const attemptedThirdMember = await runInDurableObject(operator, (_instance, state) => {
    try {
      state.storage.sql.exec("INSERT INTO memberships (conversation_id, actor_id, role, history_from_seq, invited_by, accepted_at) VALUES (?, ?, 'member', 1, ?, ?)", id, lee.id, ari.id, Date.now());
      return true;
    } catch { return false; }
  });
  expect(attemptedThirdMember).toBe(false);
  await api(guest, "accept_invitation", { conversation: id, actor: sol.id });
  expect((await api(guest, "read", { conversation: id })).items[0].text).toBe("First message");
  expect((await api(guest, "list_conversations")).find((c: any) => c.id === id)).toMatchObject({ title: "Ari", directPeer: { id: ari.id, status: "member" } });
  await api(guest, "send", { conversation: id, text: "Reply", intentKey: "dm-reply" });
  expect((await post("/v0/read", { conversation: id }, stranger)).error.code).toBe("not_found");
  const leave = await form(`/c/${id}/leave`, {}, "cayapa_session=" + guest);
  expect(leave.headers.get("location")).toBe(`/cayapas/${cayapa}/direct`);
  expect((await open(organizer, sol.id)).error.code).toBe("conflict");
  const attemptedReadmission = await runInDurableObject(operator, (_instance, state) => {
    try {
      state.storage.sql.exec("UPDATE memberships SET left_at = NULL, accepted_at = ? WHERE conversation_id = ? AND actor_id = ?", Date.now(), id, sol.id);
      return true;
    } catch { return false; }
  });
  expect(attemptedReadmission).toBe(false);
  expect((await post("/v0/send", { conversation: id, text: "After leave", intentKey: "dm-end" }, organizer)).error.code).toBe("conflict");
  const fresh = (await open(guest, ari.id)).value.id;
  expect(fresh).not.toBe(id);
  await api(organizer, "decline_invitation", { conversation: fresh, actor: ari.id });
  expect((await open(guest, ari.id)).error.code).toBe("conflict");
  await api(guest, "leave", { conversation: fresh });
  expect((await open(guest, ari.id)).error.code).toBe("conflict");
  const final = (await open(organizer, sol.id)).value.id;
  await api(organizer, "leave", { conversation: final });
  expect(await api(guest, "pending_invitations")).toEqual([]);
  expect((await post("/v0/accept_invitation", { conversation: final, actor: sol.id }, guest)).ok).toBe(false);
  await api(guest, "leave_cayapa", { cayapa });
  expect((await open(organizer, sol.id)).error.code).toBe("not_found");
});

it("keeps a waitlist without revealing who is on it, and only the founder sees it and issues single-use invitations from it", async () => {
  expect((await form("/waitlist", { email: "not-an-address" })).status).toBe(400);
  const joined = await form("/waitlist", { email: "Tester@Example.com" });
  expect(joined.status).toBe(200);
  const again = await form("/waitlist", { email: "tester@example.com" });
  expect(await again.text()).toBe(await (await form("/waitlist", { email: "someone-new@example.com" })).text());
  const client = "203.0.113.77";
  const burst = (email: string) => worker.fetch(new Request(base + "/waitlist", {
    method: "POST", headers: { Origin: base, "CF-Connecting-IP": client, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ email }),
  }));
  for (let i = 0; i < 5; i++) expect((await burst(`burst${i}@example.com`)).status).toBe(200);
  expect((await burst("burst5@example.com")).status).toBe(429);

  const founder = await owner("Founder");
  const stranger = await owner("Stranger");
  const founderId = (await api(founder, "whoami")).owner.id;
  const operator = env.OPERATOR.get(env.OPERATOR.idFromName("operator"));
  expect((await operator.waitlist(stranger, founderId)).ok).toBe(false);
  expect((await operator.inviteFromWaitlist(stranger, founderId, "tester@example.com")).ok).toBe(false);
  const list = await operator.waitlist(founder, founderId);
  expect(list.ok && list.value.filter((w) => w.email === "tester@example.com")).toHaveLength(1);
  const issued = await operator.inviteFromWaitlist(founder, founderId, "tester@example.com");
  if (!issued.ok) throw new Error(issued.error.code);
  const newcomer = await register(issued.value.code, "Tester");
  expect(await api(newcomer, "list_cayapas")).toHaveLength(1);
  expect((await form("/join", { code: issued.value.code, name: "Second use", consent: "yes", audience: "" })).status).not.toBe(200);
  const after = await operator.waitlist(founder, founderId);
  expect(after.ok && after.value.find((w) => w.email === "tester@example.com")?.invitedAt).toBeTruthy();
});

it("closes public registration unless signup is explicitly open, while invitations still register people", async () => {
  for (const SIGNUP of [undefined, "waitlist"]) {
    const closed = { ...(env as unknown as Env), SIGNUP };
    const page = await handleJoin(new Request(base + "/signup"), closed, new URL(base + "/signup"));
    expect(await page.text()).toContain("Join the waitlist");
    const attempt = new Request(base + "/signup", { method: "POST", headers: { Origin: base, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ name: "Walk-in", consent: "yes", intent: "x" }) });
    expect((await handleJoin(attempt, closed, new URL(attempt.url))).status).toBe(405);
  }
  const founder = await owner("Founder two");
  const founderId = (await api(founder, "whoami")).owner.id;
  await form("/waitlist", { email: "twice@example.com" });
  const operator = env.OPERATOR.get(env.OPERATOR.idFromName("operator"));
  const first = await operator.inviteFromWaitlist(founder, founderId, "twice@example.com");
  const second = await operator.inviteFromWaitlist(founder, founderId, "twice@example.com");
  if (!first.ok || !second.ok) throw new Error("invite failed");
  expect((await form("/join", { code: first.value.code, name: "Old link", consent: "yes", audience: "" })).status).not.toBe(200);
  expect(await register(second.value.code, "New link")).toMatch(/^cyp_/);
});
