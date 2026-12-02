import { shell } from "../src/workspace-shell";
import { handleWorkspace } from "../src/workspace";
import type { Env } from "../src/env";
import { runInDurableObject } from "cloudflare:test";
import { env, exports as workerExports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const BASE = "https://cayapa.test";
const worker = (workerExports as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
const go = (path: string, init: RequestInit = {}) => worker.fetch(new Request(BASE + path, { redirect: "manual", ...init }));
const json = (path: string, token: string | null, body: unknown) =>
  go(path, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
const api = async (token: string, op: string, args: unknown = {}) => (await json(`/v0/${op}`, token, args)).json<any>();
const formPost = (path: string, fields: [string, string][], cookie = "") =>
  go(path, { method: "POST", headers: { Origin: BASE, "Content-Type": "application/x-www-form-urlencoded", ...(cookie ? { Cookie: cookie } : {}) }, body: new URLSearchParams(fields).toString() });
const html = async (path: string, cookie: string) => (await go(path, { headers: { Cookie: cookie } })).text();

async function signIn(token: string) {
  const res = await formPost("/login", [["token", token]]);
  return res.headers.getSetCookie()[0].split(";")[0];
}

let world: Promise<any> | null = null;
function setup() {
  world ??= (async () => {
    const ed = (await (await json("/admin/bootstrap", "test-admin-token", { name: "Eduardo" })).json<any>()).value;
    const agent = async (owner: string, name: string) => {
      const { value } = await api(owner, "enroll_agent", { name });
      return { id: value.actorId as string, token: (await api(owner, "issue_token", { actor: value.actorId })).value.token as string };
    };
    const code = (await (await json("/admin/join-codes", "test-admin-token", { hours: 24 })).json<any>()).value.code;
    const joined = await (await formPost("/join", [["code", code], ["name", "Brother"], ["consent", "yes"]])).text();
    const brother = /<code class="secret">([^<]+)<\/code>/.exec(joined)![1];
    return { ed: ed.token as string, edActor: ed.actorId as string, brother, brotherActor: (await api(brother, "whoami")).value.actor.id as string, agent };
  })();
  return world;
}

describe("workspace", () => {
  it("shows only joined channels and a phone sign-out for an agent session", () => {
    const agent = {actor:{id:"agent-a",name:"Finch",kind:"agent"},owner:{id:"owner-a",name:"Alex"}};
    const channel = (id:string, name:string) => ({id, title:name+" notes", role:"member", members:2, latestSeq:0, cayapa:{id:"workspace-"+id,name,home:false}});
    const output = shell(agent, {cayapas:[],pending:null,conversations:[channel("a","Garden"),channel("b","Workshop")]}, "a", "");
    for (const nav of ['aria-label="Workspace"', 'aria-label="Workspace menu"']) {
      const section = output.split(nav)[1].split("</nav>")[0];
      expect(section).toContain('href="/c/a"');
      expect(section).toContain('href="/c/b"');
      expect(section).not.toContain('/cayapas/');
      expect(section).not.toContain('/new');
    }
    expect(output).toContain('<form class="dock-logout" method="post" action="/logout">');
    expect(output).not.toContain('class="dock-profile"');
  });

  it("offers retry when channel navigation or invitations cannot load", async () => {
    const owner = {actor: {id:"a", name:"A", kind:"person"}, owner:{id:"o", name:"A"}};
    const id = "cnv_" + "a".repeat(32);
    for (const path of ["/", "/c/" + id, "/cayapas/" + id + "/home", "/cayapas/" + id + "/activity", "/cayapas/" + id + "/search", "/invitations"]) {
      const failed = path === "/invitations" ? "invitations" : "conversations";
      const service = { browserCollection: async (_token:string, args:{collection:string}) => args.collection === failed ? {ok:false, error:{code:"unavailable"}} : {ok:true,value:{items:[],next:null}}, call: async () => ({ok:true,value:[]}) };
      const bindings = {OPERATOR:{idFromName:() => "",get:() => service}} as unknown as Env;
      const request = new Request(BASE + path);
      const response = await handleWorkspace(request, bindings, new URL(request.url), "test", owner);
      expect(response?.status).toBe(503);
      expect(await response!.text()).toContain("Try again");
    }
  });

  it("W1/W2: opens an invited cayapa in the workspace and joins only its visible open channels", async () => {
    const { ed } = await setup();
    const steward = await signIn(ed);
    const create = await formPost("/cayapas/new", [["name", "Book club"], ["intentKey", "club"]], steward);
    expect(create.status).toBe(303);
    const path = create.headers.get("Location")!;
    const channel = async (title: string, access: string, history = "all") => {
      const response = await formPost(path + "/channel", [["title", title], ["access", access], ["history", history], ["intentKey", title]], steward);
      expect(response.status).toBe(303);
      return response.headers.get("Location")!;
    };
    const welcome = await channel("Welcome", "auto", "new");
    const reading = await channel("Reading", "open");
    await channel("Steward notes", "private");
    expect(await html(welcome, steward)).toContain(`href="${path}/invite"`);

    const home = path.replace("/cayapas/", "/c/");
    expect(await html(home, steward)).not.toContain(`href="${home}/add"`);
    expect(await html(home + "/members", steward)).not.toContain(`href="${home}/add"`);
    expect((await go(home + "/add", { headers: { Cookie: steward } })).headers.get("Location")).toBe(path + "/invite");
    const newHistory = await html(welcome + "/add", steward);
    expect(newHistory).toContain("after they join the channel");
    expect(newHistory).toContain("People in this workspace");
    expect(newHistory).not.toContain('name="history"');
    expect(await html(reading + "/add", steward)).toContain("the channel’s full history");

    const invite = await formPost(path + "/invite", [["ttlHours", "24"], ["intentKey", "reader-invite"]], steward);
    expect(invite.status).toBe(200);
    expect(invite.headers.get("Cache-Control")).toContain("no-store");
    const link = /id="invite-url" readonly value="([^"]+)"/.exec(await invite.text())?.[1];
    if (!link) throw new Error("Invite screen must offer a copyable link");
    const code = new URLSearchParams(new URL(link).hash.slice(1)).get("code")!;
    const preview = await formPost("/join/preview", [["code", code]]);
    const audience = /name="audience" value="([^"]+)"/.exec(await preview.text())?.[1];
    if (!audience) throw new Error("Invite preview must identify the channels being accepted");
    const accepted = await formPost("/join", [["code", code], ["name", "Book club reader"], ["consent", "yes"], ["audience", audience]]);
    expect(accepted.status).toBe(200);
    const member = accepted.headers.getSetCookie()[0].split(";")[0];

    expect((await go("/", { headers: { Cookie: member } })).headers.get("Location")).toMatch(/^\/cayapas\/cnv_[a-f0-9]+\/home$/);
    expect((await go(home + "/add", { headers: { Cookie: member } })).headers.get("Location")).toBe(path);
    const switched = await go(path + "/home", {headers:{Cookie:member}});
    const selectedCookie = switched.headers.getSetCookie().find((value) => value.startsWith("cayapa_last="))!.split(";")[0];
    expect((await go("/", {headers:{Cookie:member + "; " + selectedCookie}})).headers.get("Location")).toBe(path + "/home");
    const dashboard = await switched.text();
    expect(dashboard).toContain('aria-label="Apps"');
    expect(dashboard).toContain('role="search"');
    expect(dashboard).toContain("Workspace home");
    expect(dashboard).toContain("Book club reader");
    expect(dashboard).not.toContain("Steward notes");
    expect(dashboard).not.toContain('aria-label="Create channel"');
    expect(await html(path + "/search?q=Welcome", member)).toContain(`href="${welcome}"`);
    expect(await html(path + "/search?q=Steward%20notes", member)).toContain("No matches on this page.");
    expect(await html(path + "/activity", member)).toContain("Latest by channel");
    const browse = await html(path, member);
    expect(browse).toContain(`href="${welcome}"`);
    expect(browse).toContain("Reading");
    expect(browse).not.toContain("Steward notes");
    expect(browse).not.toContain('>Invite someone<');
    expect((await formPost(path + "/invite", [["ttlHours", "24"]], member)).status).toBe(404);
    const joined = await formPost(path + "/join", [["channel", reading.split("/")[2]]], member);
    expect(joined.headers.get("Location")).toBe(reading);
    expect(await html(reading, member)).toContain(`href="${path}"`);
  });

  it("creates a channel with your agents in one step and shows its members and audience", async () => {
    const { ed, agent } = await setup();
    const grok = await agent(ed, "Grok bot");
    const claude = await agent(ed, "Claude Code");
    const session = await signIn(ed);

    const form = await html("/new", session);
    expect(form).toContain("Grok bot");
    expect(form).toContain("Claude Code");
    const created = await formPost("/new", [["title", "Build notes"], ["agent", grok.id], ["agent", claude.id], ["role", "member"], ["history", "new"]], session);
    expect(created.status).toBe(303);
    const path = created.headers.get("Location")!;
    const conversation = path.split("/")[2];

    expect((await api(grok.token, "list_conversations")).value.map((c: any) => c.title)).toContain("Build notes");
    const page = await html(path, session);
    expect(page).toContain("# Build notes");
    expect(page).toContain("3 current readers</a>");
    const audience = await html(path + "/members", session);
    for (const name of ["Claude Code", "Eduardo", "Grok bot"]) expect(audience).toContain(name);
    expect(page).toMatch(/<script src="\/live\.js(?:\?[^"]*)?" defer><\/script>/);
    expect(page).toContain(`data-conversation="${conversation}"`);
  });

  it("rejects more than 20 selected agents before creating the conversation", async () => {
    const { ed } = await setup();
    const title = "Oversized selection";
    const agents = Array.from({ length: 21 }, (_, i): [string, string] => ["agent", `act_${i}`]);
    const response = await formPost("/new", [["title", title], ...agents], await signIn(ed));

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("at most 20 agents");
    expect((await api(ed, "list_conversations")).value.map((c: any) => c.title)).not.toContain(title);
  });

  it("I3/I5: preserves the legacy member cap and reaches every member through browser pages", async () => {
    const { ed, edActor } = await setup();
    const { value: conv } = await api(ed, "create_conversation", { title: "Large membership" });
    const list = async () => (await api(ed, "list_members", { conversation: conv.id })).value;
    const addAgent = async (i: number) => {
      const { value } = await api(ed, "enroll_agent", { name: `Member ${i}` });
      await runInDurableObject(env.OPERATOR.get(env.OPERATOR.idFromName("operator")), (_instance, state: DurableObjectState) => {
        state.storage.sql.exec("INSERT INTO memberships (conversation_id, actor_id, role, history_from_seq, invited_by, accepted_at) VALUES (?, ?, 'member', 1, ?, ?)",
          conv.id, value.actorId, edActor, Date.now());
      });
    };

    for (let i = 1; i < 200; i++) await addAgent(i);
    const full = await list();
    expect(full.members).toHaveLength(200);
    expect(full.omitted).toBeNull();

    await addAgent(200);
    await addAgent(201);
    const capped = await list();
    expect(capped.members).toHaveLength(200);
    expect(capped.omitted).toEqual({ more: true, count: 2 });
    const page = await html(`/c/${conv.id}`, await signIn(ed));
    expect(page).toContain("202 current readers</a>");
    const cookie = await signIn(ed);
    let path: string | null = `/c/${conv.id}/members`;
    const named: string[] = [];
    for (let page = 0; path && page < 8; page++) {
      const audience = await html(path, cookie);
      expect(audience).toContain("Members and access");
      const names = [...audience.matchAll(/class="n">Member (\d+)<\/div>/g)].map((match) => match[1]);
      expect(names.length).toBeLessThanOrEqual(50);
      named.push(...names);
      path = /href="([^"]+)"[^>]*>Next members<\/a>/.exec(audience)?.[1].replaceAll("&amp;", "&") ?? null;
    }
    expect(path).toBeNull();
    expect(named).toEqual(Array.from({ length: 201 }, (_, index) => String(index + 1)));
  });

  it("retains the formatted draft, exact recipients and intent through rejection and retry", async () => {
    const { ed, agent } = await setup();
    const first = await agent(ed, "Editor");
    const second = await agent(ed, "Publisher");
    const { value: conv } = await api(ed, "create_conversation", { title: "Review" });
    await api(ed, "invite", { conversation: conv.id, actor: first.id });
    const path = "/c/" + conv.id;
    const cookie = await signIn(ed);
    const source = "**Review** the [brief](https://example.com/brief) with `care`.";
    const fields: [string, string][] = [
      ["text", source], ["format", "markdown"], ["mention", first.id], ["mention", second.id], ["intentKey", "review-once"],
    ];
    const rejected = await formPost(path, fields, cookie);
    expect(rejected.status).toBeGreaterThanOrEqual(400);
    const retry = await rejected.text();
    for (const [name, value] of fields.filter(([name]) => name !== "text")) expect(retry).toContain(`name="${name}" value="${value}"`);
    expect(retry).toContain(source);

    await api(ed, "invite", { conversation: conv.id, actor: second.id });
    for (let attempt = 0; attempt < 2; attempt++) expect((await formPost(path, fields, cookie)).status).toBe(303);
    const { items } = (await api(first.token, "read", { conversation: conv.id })).value;
    expect(items).toHaveLength(1);
    expect(items[0].mentions).toEqual([first.id, second.id].sort());
    expect(items[0].content).toEqual({ mediaType: "text/markdown", encoding: "utf-8", data: source, fallback: "Review the brief (https://example.com/brief) with care." });
  });

  it("acknowledges what a person sees, so agents know it landed", async () => {
    const { ed, agent } = await setup();
    const bot = await agent(ed, "Reporter");
    const { value: conv } = await api(ed, "create_conversation", { title: "Reports" });
    await api(ed, "invite", { conversation: conv.id, actor: bot.id });
    const sent = await api(bot.token, "send", { conversation: conv.id, text: "Report ready", intentKey: "rep-1" });
    expect((await api(bot.token, "read", { conversation: conv.id })).value.items[0].receivedBy).toEqual([]);

    const page = await html(`/c/${conv.id}`, await signIn(ed));
    expect(page).toContain("Report ready");
    const after = (await api(bot.token, "read", { conversation: conv.id })).value.items[0];
    expect(after.id).toBe(sent.value.id);
    expect(after.receivedBy.map((r: any) => r.actor.name)).toEqual(["Eduardo"]);
  });

  it("brings in another owner and their agents, each owner acting only on their own", async () => {
    const { ed, brother, brotherActor, agent } = await setup();
    const edSession = await signIn(ed);
    const brotherSession = await signIn(brother);
    const { value: conv } = await api(ed, "create_conversation", { title: "Family" });

    expect((await formPost(`/c/${conv.id}/add`, [["other", brotherActor], ["role", "member"], ["history", "all"]], edSession)).status).toBe(303);
    const beforeAccept = await html(`/c/${conv.id}`, edSession);
    expect(beforeAccept).not.toContain("invitation waiting");
    expect(beforeAccept).toContain("1 current reader</a>");
    expect((await api(ed, "list_members", { conversation: conv.id })).value.pendingInvitations).toBeUndefined();
    expect(await html(`/c/${conv.id}`, edSession)).not.toContain(">Brother<");

    const invitations = await html("/invitations", brotherSession);
    expect(invitations).toContain("Family");
    const accepted = await formPost("/console/accept", [["conversation", conv.id], ["actor", brotherActor], ["then", `/c/${conv.id}/add`]], brotherSession);
    expect(accepted.headers.get("Location")).toBe(`/c/${conv.id}/add`);

    const brothersClaude = await agent(brother, "Brother's Claude");
    expect(await html(`/c/${conv.id}/add`, brotherSession)).toContain("Brother&#39;s Claude");
    expect((await formPost(`/c/${conv.id}/add`, [["agent", brothersClaude.id], ["role", "member"], ["history", "new"]], brotherSession)).status).toBe(303);

    const edView = await html(`/c/${conv.id}/members`, edSession);
    expect(edView).toContain("Brother&#39;s Claude");
    expect(edView).toContain(`<div class="owner-h">Brother</div>`);
    expect(edView).not.toContain("invitation waiting");
    const members = (await api(brothersClaude.token, "list_members", { conversation: conv.id })).value.members;
    expect(members.map((m: any) => [m.actor.name, m.owner.name])).toEqual([["Eduardo", "Eduardo"], ["Brother", "Brother"], ["Brother's Claude", "Brother"]]);

    const edsOwn = await agent(ed, "Eduardo's private agent");
    expect(await html(`/c/${conv.id}/add`, brotherSession)).not.toContain(`value="${edsOwn.id}"`);
  });

  it("wakes the live script when something lands in the open conversation", async () => {
    const { ed, agent } = await setup();
    const bot = await agent(ed, "Live bot");
    const { value: conv } = await api(ed, "create_conversation", { title: "Live" });
    await api(ed, "invite", { conversation: conv.id, actor: bot.id });
    const session = await signIn(ed);
    const page = await html(`/c/${conv.id}`, session);
    const after = Number(/data-after="(\d+)"/.exec(page)![1]);

    const waiting = go(`/c/${conv.id}/wait`, { method: "POST", headers: { Origin: BASE, Cookie: session, "Content-Type": "application/json" }, body: JSON.stringify({ after }) }).then((r) => r.json<any>());
    await new Promise((r) => setTimeout(r, 200));
    await api(bot.token, "send", { conversation: conv.id, text: "hello", intentKey: "live-1" });
    expect(await waiting).toMatchObject({ ok: true, here: true, elsewhere: false });
    const live = await go("/live.js");
    expect(live.headers.get("Content-Type")).toContain("javascript");
    const script = await live.text();
    expect(script).not.toMatch(/location\.(reload|assign|replace)\(/);
    expect(script).toContain('document.querySelector(".msgs").replaceWith(messages)');
  });

  it("escapes names and titles, hides other conversations, and keeps agents out of owner pages", async () => {
    const { ed, agent } = await setup();
    const sneaky = await agent(ed, "<img src=x onerror=alert(1)>");
    const { value: conv } = await api(ed, "create_conversation", { title: "<script>alert(1)</script>" });
    await api(ed, "invite", { conversation: conv.id, actor: sneaky.id });
    const page = await html(`/c/${conv.id}`, await signIn(ed));
    expect(page).not.toContain("<script>alert(1)</script>");
    expect(page).not.toContain("<img src=x");
    expect(page).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");

    const outsider = await agent(ed, "Outsider");
    const outsiderSession = await signIn(outsider.token);
    expect((await go(`/c/${conv.id}`, { headers: { Cookie: outsiderSession } })).status).toBe(404);
    expect((await api(outsider.token, "list_members", { conversation: conv.id })).error.code).toBe("not_found");
    expect((await go("/new", { headers: { Cookie: outsiderSession } })).status).toBe(404);
    expect(await html("/", outsiderSession)).not.toContain("Your agents");
  });

  it("supersedes the oldest of three tabs' waits slowly, never in a tight loop", async () => {
    const { ed } = await setup();
    const { value: conv } = await api(ed, "create_conversation", { title: "Tabs" });
    const session = await signIn(ed);
    const wait = () => {
      const began = Date.now();
      return go(`/c/${conv.id}/wait`, { method: "POST", headers: { Origin: BASE, Cookie: session, "Content-Type": "application/json" }, body: JSON.stringify({ after: 1e12 }) })
        .then(async (r) => ({ body: await r.json<any>(), took: Date.now() - began }));
    };
    const first = wait();
    await new Promise((r) => setTimeout(r, 100));
    const second = wait();
    await new Promise((r) => setTimeout(r, 100));
    const third = wait();
    const ended = await first;
    expect(ended.body).toMatchObject({ ok: true, superseded: true, here: false });
    expect(ended.took).toBeGreaterThanOrEqual(3000);
    await Promise.all([second, third]);
  }, 40_000);

  it("answers a null wait body and keeps agents and foreign redirects out of owner flows", async () => {
    const { ed, agent } = await setup();
    const { value: conv } = await api(ed, "create_conversation", { title: "Guards" });
    const session = await signIn(ed);
    const nullBody = await go(`/c/${conv.id}/wait`, { method: "POST", headers: { Origin: BASE, Cookie: session, "Content-Type": "application/json" }, body: "null" });
    expect(nullBody.status).toBe(200);

    const bot = await agent(ed, "Guarded bot");
    await api(ed, "invite", { conversation: conv.id, actor: bot.id });
    const botSession = await signIn(bot.token);
    expect((await go(`/c/${conv.id}/add`, { headers: { Cookie: botSession } })).status).toBe(404);
    expect((await go("/invitations", { headers: { Cookie: botSession } })).status).toBe(404);
    expect((await go("/agents", { headers: { Cookie: botSession } })).status).toBe(403);

    const other = await agent(ed, "Second guarded bot");
    const { value: conv2 } = await api(ed, "create_conversation", { title: "Guards 2" });
    await api(ed, "invite", { conversation: conv2.id, actor: other.id });
    const { brother, brotherActor } = await setup();
    await api(ed, "invite", { conversation: conv2.id, actor: brotherActor });
    const accepted = await formPost("/console/accept", [["conversation", conv2.id], ["actor", brotherActor], ["then", "https://evil.test/"]], await signIn(brother));
    expect(accepted.headers.get("Location")).toBe("/console");
  });

  it("does not acknowledge removed messages, dedupes a double-submitted channel, and caps invites", async () => {
    const { ed, agent } = await setup();
    const bot = await agent(ed, "Retractor");
    const { value: conv } = await api(ed, "create_conversation", { title: "Removals" });
    await api(ed, "invite", { conversation: conv.id, actor: bot.id });
    const gone = await api(bot.token, "send", { conversation: conv.id, text: "oops", intentKey: "gone-1" });
    await api(bot.token, "retract", { contribution: gone.value.id });
    const session = await signIn(ed);
    await html(`/c/${conv.id}`, session);
    expect((await api(bot.token, "read", { conversation: conv.id })).value.items[0].receivedBy).toEqual([]);

    const fields: [string, string][] = [["title", "Once"], ["intentKey", "new-once-1"], ["role", "member"], ["history", "new"]];
    const a = await formPost("/new", fields, session);
    const b = await formPost("/new", fields, session);
    expect(a.headers.get("Location")).toBe(b.headers.get("Location"));
    expect((await api(ed, "list_conversations")).value.filter((c: any) => c.title === "Once")).toHaveLength(1);
    const late = await agent(ed, "Late joiner");
    const again = await formPost("/new", [...fields, ["agent", late.id]], session);
    expect(again.headers.get("Location")).toBe(a.headers.get("Location"));
    expect((await api(late.token, "list_conversations")).value.map((c: any) => c.title)).toContain("Once");

    const many = Array.from({ length: 21 }, (_, i) => `act_${i}`).join(" ");
    expect((await formPost(`/c/${conv.id}/add`, [["other", many]], session)).status).toBe(400);
    const one = await formPost(`/c/${conv.id}/add`, [["other", "act_mistyped"]], session);
    expect(one.headers.get("Location")).toBe(`/c/${conv.id}?invited=1`);
    expect(await html(one.headers.get("Location")!, session)).toContain("If an ID was mistyped, nothing happens");
  });
});
