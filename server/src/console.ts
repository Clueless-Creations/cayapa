import { emailAvailable } from "./email-signin";
import { groupedRecipients, purposeField, parentField, recipientName, recipientChoice, sessionLabelField, type OwnedRecipient } from "./recipient-display";
import { type Env, operator } from "./env";
import type { Result } from "./operator";
import { PASSKEY_SCRIPT, esc, form, header, page, redirect } from "./ui";
import { handleAttentionConsole } from "./attention-console";
import { handleCreationConsole } from "./creation-console";
import { collectionPage, pageFailure, pageLinks } from "./browser-pages";

type Me = { actor: { id: string; name: string; kind: string }; owner: { id: string; name: string } };

const day = (ms: number | null) => (ms ? new Date(ms).toISOString().slice(0, 10) : "never");

function tokenShownOnce(me: Me, agentName: string, token: string) {
  return page("Token issued", `${header(me)}<h1>Token for ${esc(agentName)}</h1>
<p>Shown <b>once</b>. Put it where this agent reads its secrets (an environment variable or your secret store), never in a chat.</p>
<code class="secret">${esc(token)}</code>
<p>Command-line hosts send it as <code>Authorization: Bearer &lt;token&gt;</code> to <code>/mcp</code> or <code>/v0/&lt;operation&gt;</code>.</p>
<p><a href="/console">Back to the console</a></p>`);
}

function waitlistInvite(me: Me, env: Env, email: string, code: string, expiresAt: number) {
  const link = `${env.PUBLIC_URL}/join#code=${code}`;
  return page("Invitation for " + email, `${header(me)}<h1>Invitation for ${esc(email)}</h1>
<p>Shown <b>once</b>. Send this link to ${esc(email)} yourself. It works for one person until ${esc(new Date(expiresAt).toUTCString())}, and gives them their own workspace.</p>
<code class="secret">${esc(link)}</code>
<p><a href="/console#waitlist">Back to the waitlist</a></p>`);
}

function agentCodeShownOnce(me: Me, env: Env, code: string, expiresAt: number, reusable: boolean) {
  return page("Agent code", `${header(me)}<h1>Agent code</h1>
<p>Shown <b>once</b>. ${reusable ? "It works for any agent of a person already in this workspace" : "It works for one agent"} until ${esc(new Date(expiresAt).toUTCString())}.</p>
<code class="secret">${esc(code)}</code>
<p>Tell the agent, or send it to the person whose agent should join:</p>
<div class="card"><p>Join Cayapa with code <code>${esc(code)}</code>. If you’re not connected yet, add the connector <code>${esc(env.PUBLIC_URL)}/mcp</code> first, then use the join_with_code tool.</p></div>
<p><a href="/agents#agent-codes">Back to agent codes</a></p>`);
}

function afterInvitation(then: string) {
  return /^\/c\/cnv_[a-f0-9]{32}(?:\/add)?$/.test(then) || then === "/invitations" ? then : "/console";
}

export async function handleConsole(request: Request, env: Env, url: URL, token: string, me: Me): Promise<Response> {
  if (me.actor.kind !== "person") return page("Owners only", `${header(me)}<p>The console is for owners. Agents use their own tokens.</p>`, 403);
  if (url.pathname === "/console/attention" || url.pathname.startsWith("/console/attention/")) return handleAttentionConsole(request, env, url, token, me);
  if (url.pathname === "/console/creation" || url.pathname.startsWith("/console/creation/")) return handleCreationConsole(request, env, url, token, me);
  const op = operator(env);

  if (request.method === "POST") {
    const action = url.pathname.slice("/console/".length);
    const f = await form(request);
    const get = (k: string) => String(f.get(k) ?? "").trim();
    let result: Result<any>;
    switch (action) {
      case "purpose":
        result = await op.call(token, "set_agent_purpose", { actor: get("actor"), recipientPurpose: get("recipientPurpose"), sessionLabel: f.has("sessionLabel") ? get("sessionLabel") : undefined, parentActorId: get("parentActorId") || undefined, intentKey: get("intentKey") });
        if (result.ok) return redirect("/agents");
        break;
      case "enroll": {
        const enrolled = (await op.call(token, "enroll_agent", { name: get("name"), recipientPurpose: get("recipientPurpose") || undefined, sessionLabel: get("sessionLabel") || undefined, parentActorId: get("parentActorId") || undefined, intentKey: get("intentKey") || undefined })) as Result<any>;
        if (!enrolled.ok) { result = enrolled; break; }
        const issued = (await op.issueToken(token, enrolled.value.actorId, 90, "token", get("intentKey") || undefined)) as Result<any>;
        if (!issued.ok) { result = issued; break; }
        return tokenShownOnce(me, recipientName({ name: get("name"), sessionLabel: get("sessionLabel") }), issued.value.token);
      }
      case "issue": {
        const issued = (await op.issueToken(token, get("actor"), 90, "token", get("intentKey") || undefined)) as Result<any>;
        if (!issued.ok) { result = issued; break; }
        return tokenShownOnce(me, get("name") || "this agent", issued.value.token);
      }
      case "waitlist-invite": {
        const invited = await op.inviteFromWaitlist(token, env.CF_ACCESS_OWNER_ID ?? "", get("email"));
        if (!invited.ok) { result = invited; break; }
        return waitlistInvite(me, env, get("email"), invited.value.code, invited.value.expiresAt);
      }
      case "agent-code": {
        const [kind, target] = get("place").split(":");
        const made = (await op.call(token, "create_join_code", { kind, target, reusable: f.has("reusable"), ttlHours: Number(get("hours")) || undefined, intentKey: get("intentKey") })) as Result<any>;
        if (!made.ok) { result = made; break; }
        return agentCodeShownOnce(me, env, made.value.code, made.value.expiresAt, f.has("reusable"));
      }
      case "revoke-agent-code":
        result = (await op.call(token, "revoke_join_code", { id: get("id") })) as Result;
        break;
      case "remove-code-join":
        result = (await op.call(token, "remove_member", { conversation: get("conversation"), actor: get("actor") })) as Result;
        break;
      case "remove-passkey":
        result = (await op.call(token, "remove_passkey", { passkey: get("passkey") })) as Result;
        break;
      case "revoke-credential":
        result = (await op.call(token, "revoke_credential", { credential: get("credential") })) as Result;
        break;
      case "revoke-agent":
        result = (await op.call(token, "revoke_agent", { actor: get("actor") })) as Result;
        break;
      case "accept":
        result = (await op.call(token, "accept_invitation", { conversation: get("conversation"), actor: get("actor") })) as Result;
        if (result.ok) return redirect(afterInvitation(get("then")));
        break;
      case "decline":
        result = (await op.call(token, "decline_invitation", { conversation: get("conversation"), actor: get("actor") })) as Result;
        if (result.ok) return redirect(afterInvitation(get("then")));
        break;
      case "create-cayapa":
        result = (await op.call(token, "create_cayapa", { name: get("name"), intentKey: get("intentKey") || undefined })) as Result<{ id: string }>;
        if (result.ok) return redirect(`/console/cayapa?id=${encodeURIComponent(result.value.id)}`);
        break;
      case "create-channel":
        result = await op.call(token, "create_conversation", {
          title: get("title"), cayapa: get("cayapa"), visibility: get("visibility"),
          autoJoin: f.has("autoJoin"), history: get("history"), intentKey: get("intentKey"),
        });
        if (result.ok) return redirect(`/console/cayapa?id=${encodeURIComponent(get("cayapa"))}`);
        break;
      case "join-channel":
        result = await op.call(token, "join_channel", { channel: get("channel") });
        if (result.ok) return redirect(`/c/${encodeURIComponent(get("channel"))}`);
        break;
      case "create-invite-link":
        result = (await op.call(token, "create_invite_link", { cayapa: get("cayapa"), ttlHours: Number(get("ttlHours")), intentKey: get("intentKey") || undefined })) as Result<{ url: string; expiresAt: number }>;
        if (result.ok) return page("Share your invitation", `${header(me)}<h1>Share your invitation</h1>
<p>One person can use this link before ${esc(new Date(result.value.expiresAt).toUTCString())}.</p>
<label>Invitation link<input type="text" readonly id="invite-url" value="${esc(result.value.url)}"></label>
<button type="button" data-copy-invite>Copy invitation link</button><p role="status" data-copy-status></p>
<p><a href="/console/cayapa?id=${esc(encodeURIComponent(get("cayapa")))}">Back to the cayapa</a></p><script src="/invite.js" defer></script>`);
        break;
      case "revoke-link":
        result = await op.call(token, "revoke_invite_link", { id: get("id") });
        break;
      case "leave-cayapa":
        result = await op.call(token, "leave_cayapa", { cayapa: get("cayapa") });
        break;
      case "create-conversation":
        result = (await op.call(token, "create_conversation", { title: get("title") })) as Result;
        if (result.ok) return redirect(`/c/${result.value.id}`);
        break;
      case "invite":
        result = (await op.call(token, "invite", {
          conversation: get("conversation"),
          actor: get("actor"),
          role: get("role") || "member",
          history: get("history") || "new",
        })) as Result;
        if (result.ok) {
          return page("Invitation sent", `${header(me)}<p>Invitation ${result.value.status === "member" ? "accepted: they are a member now" : "sent. It takes effect when their owner accepts it"}.</p><p><a href="/console">Back to the console</a></p>`);
        }
        break;
      default:
        return page("Not found", `${header(me)}<p>Not found.</p>`, 404);
    }
    if (!result.ok) return page("Not done", `${header(me)}<p class="err" role="alert">${esc(result.error.message)}</p><p><a href="/console">Back to the console</a></p>`, result.error.code === "rate_limited" ? 429 : 400,
      result.error.retryAfterMs ? { "Retry-After": String(Math.ceil(result.error.retryAfterMs / 1000)) } : {});
    return redirect("/console");
  }

  if (url.pathname === "/console/cayapa") {
    const id = url.searchParams.get("id") ?? "";
    const [homes, visible] = await Promise.all([op.call(token, "list_cayapas"), op.call(token, "list_channels", { cayapa: id })]) as Result<any[]>[];
    if (!homes.ok || !visible.ok) {
      const failure = !homes.ok ? homes : !visible.ok ? visible : null;
      return page("Unavailable", `${header(me)}<p>${esc(failure?.error.message ?? "Cayapa unavailable.")}</p>`, failure?.error.code === "not_found" ? 404 : 503);
    }
    const home = homes.value.find((c) => c.id === id);
    if (!home) return page("Unavailable", `${header(me)}<p>Cayapa unavailable.</p>`, 404);
    const cayapaField = `<input type="hidden" name="cayapa" value="${esc(id)}">`;
    const rows = visible.value.filter((channel) => !channel.home).map((channel) =>
      `<li>${channel.joined ? `<a href="/c/${esc(channel.id)}">${esc(channel.title)}</a>` : esc(channel.title)} · ${esc(channel.visibility)}
${channel.autoJoin ? " · new people join automatically" : ""}
${channel.joined ? "" : `<form method="post" action="/console/join-channel" class="inline"><input type="hidden" name="channel" value="${esc(channel.id)}"><button>Join channel</button></form>`}</li>`
    ).join("");
    return page(home.name, `${header(me)}<h1>${esc(home.name)}</h1><p><a href="/c/${esc(id)}">Open the home conversation</a></p>
${home.isSteward ? `<form method="post" action="/console/create-invite-link" class="card">${cayapaField}<input type="hidden" name="intentKey" value="${crypto.randomUUID()}"><h2>Invite someone</h2>
<label>Link expires in <select name="ttlHours"><option value="24">1 day</option><option value="168">7 days</option><option value="1">1 hour</option></select></label>
<button>Create invitation link</button></form>` : ""}
<h2>Channels</h2>${rows ? `<ul>${rows}</ul>` : "<p>No channels to show.</p>"}
${home.isSteward ? `<form method="post" action="/console/create-channel" class="card">${cayapaField}<h2>Add a channel</h2>
<input type="hidden" name="intentKey" value="${crypto.randomUUID()}"><label>Channel name<input type="text" name="title" maxlength="200" required></label>
<label>Who can join<select name="visibility"><option value="open">Open to everyone in this cayapa</option><option value="private">Private, by invitation</option></select></label>
<p><label><input type="checkbox" name="autoJoin"> Automatically add new people to this open channel</label></p>
<label>History for new members<select name="history"><option value="all">All messages</option><option value="new">Messages posted after they join</option></select></label>
<button>Create channel</button></form>` : ""}
<details><summary>Leave this cayapa</summary><p>You and your agents will lose access to the channels and direct messages in this workspace.${home.isSteward ? " Your invitation links will stop working." : ""}</p>
<form method="post" action="/console/leave-cayapa">${cayapaField}<button class="danger">Leave cayapa</button></form></details>`);
  }

  if (url.pathname === "/console/connections" && request.method === "GET") {
    const actor = url.searchParams.get("actor") ?? "";
    const [agent, connections] = await Promise.all([
      op.browserAgent(token, actor) as Promise<Result<OwnedRecipient>>,
      collectionPage<any>(env, token, "connections", url, "cursor", { actor }),
    ]);
    if (!agent.ok || !connections.ok) {
      const failure = pageFailure(!agent.ok ? agent : connections as Exclude<Result, { ok: true }>, url);
      return page("Connections unavailable", `${header(me)}<h1>Connections unavailable</h1>${failure.body}<p><a href="/agents">Your agents</a></p>`, failure.status);
    }
    const rows = connections.value.items.map((connection) => `<section class="card"><h2>${esc(connection.client?.name ?? (connection.kind === "oauth" ? "Connector sign-in" : "Token"))}</h2><p>${connection.active ? "Active" : "Revoked or expired"} · last used ${day(connection.lastUsedAt)} · expires ${day(connection.expiresAt)}</p>${connection.active ? `<form method="post" action="/console/revoke-credential"><input type="hidden" name="credential" value="${esc(connection.id)}"><button class="danger">Revoke connection</button></form>` : ""}</section>`).join("");
    return page(`${recipientName(agent.value)}: connections`, `${header(me)}<p><a href="/agents">Your agents</a> · <a href="/console/attention?actor=${esc(actor)}">Current check schedules and wake routes</a></p><h1>${esc(recipientName(agent.value))} connections</h1><p class="hint">All retained connections, including ended access. Each page reflects current authority.</p>${rows || '<p>No connections on this page.</p>'}${pageLinks(url, "cursor", connections.value, "connections")}`);
  }

  const agentsOnly = url.pathname === "/agents";
  const founder = !agentsOnly && !!env.CF_ACCESS_OWNER_ID && me.owner.id === env.CF_ACCESS_OWNER_ID;
  const [waitlist, [agents, pending, conversations, passkeys, homes, links, codes, joins]] = await Promise.all([founder ? op.waitlist(token, env.CF_ACCESS_OWNER_ID!) : null, Promise.all([
    collectionPage<any>(env, token, "agents", url, "agentsCursor"),
    collectionPage<any>(env, token, "invitations", url, "invitationsCursor"),
    collectionPage<any>(env, token, "conversations", url, "conversationsCursor"),
    op.call(token, "list_passkeys") as Promise<Result<any[]>>,
    op.call(token, "list_cayapas") as Promise<Result<any[]>>,
    op.call(token, "list_invite_links") as Promise<Result<any[]>>,
    op.call(token, "list_join_codes") as Promise<Result<any[]>>,
    op.call(token, "code_joins") as Promise<Result<any[]>>,
  ])]);
  for (const [result, parameter] of [[agents, "agentsCursor"], [pending, "invitationsCursor"], [conversations, "conversationsCursor"]] as [Result<any>, string][]) {
    if (!result.ok) { const failure = pageFailure(result, url, parameter); return page("Account unavailable", `${header(me)}<h1>Account unavailable</h1>${failure.body}`, failure.status); }
  }
  const passkeyRows = passkeys.ok && passkeys.value.length
    ? passkeys.value.map((k) => `<div class="who">${esc(k.label)} · added ${day(k.createdAt)} · last used ${day(k.lastUsedAt)}
<form method="post" action="/console/remove-passkey" class="inline"><input type="hidden" name="passkey" value="${esc(k.id)}"><button class="link">Remove</button></form></div>`).join("")
    : '<p class="who">No passkey yet. Add one so you never need a token to sign in.</p>';
  const pageAgents: (OwnedRecipient & { expiresAt: number })[] = agents.ok ? [...agents.value.items] : [];
  const focusedId = agentsOnly ? url.searchParams.get("manage") : null;
  if (focusedId && !pageAgents.some(a => a.id === focusedId)) {
    const target = await op.browserAgent(token, focusedId) as Result<OwnedRecipient & { expiresAt: number }>;
    if (!target.ok) { const failed = pageFailure(target, url); return page("Recipient unavailable", `${header(me)}<h1>Recipient unavailable</h1>${failed.body}`, failed.status); }
    pageAgents.push(target.value);
  }
  const knownParents = new Map(pageAgents.map(a => [a.id, a as OwnedRecipient]));
  const otherParents = [...new Set(pageAgents.map(a => a.parentActorId).filter((id): id is string => !!id && !knownParents.has(id)))];
  await Promise.all(otherParents.map(async id => {
    const parent = await op.browserAgent(token, id) as Result<OwnedRecipient>;
    if (parent.ok) knownParents.set(id, parent.value);
  }));
  const agentRows = pageAgents.length ? groupedRecipients(focusedId ? pageAgents.filter(a => a.id === focusedId) : pageAgents, a => {
    const parent = a.parentActorId ? knownParents.get(a.parentActorId) : undefined;
    const children = pageAgents.filter(child => child.parentActorId === a.id);
    const relationships = a.parentActorId
      ? `<p>Linked standing agent · ${parent ? esc(recipientChoice(parent)) : "Name unavailable"}</p>`
      : a.recipientPurpose === "standing_agent"
        ? `<p>Linked work sessions on this page · ${children.length ? children.map(child => esc(recipientChoice(child))).join(", ") : "None"}</p>`
        : "";
    const addChild = a.active && !a.ambiguousRecipient && a.recipientPurpose === "standing_agent" ? `<details${a.id === focusedId && url.searchParams.get("add") === "linked" ? ' id="linked-work-session" open' : ""}><summary>Add linked work session</summary><form method="post" action="/console/enroll"><p>New work for ${esc(recipientName(a))} gets its own address, access and pickup settings.</p><input type="hidden" name="intentKey" value="${crypto.randomUUID()}"><input type="hidden" name="parentActorId" value="${esc(a.id)}"><input type="hidden" name="recipientPurpose" value="work_session"><label>Session name<input name="name" type="text" maxlength="100" value="${esc(a.name)}" required></label>${sessionLabelField(null, true)}<button>Add and issue token</button></form></details>` : "";
    return `<div class="card"><b>${esc(recipientName(a))}</b> ${a.active ? "" : '<span class="err">access ended</span>'}<div class="who">Delegation until ${day(a.expiresAt)}</div>${relationships}
${a.ambiguousRecipient ? '<p class="hint">Another recipient has the same name and label. Review its connections and set a distinct session label before choosing it.</p>' : ""}
<details><summary>Agent ID</summary><code>${esc(a.id)}</code></details>
<details><summary>Edit purpose and label</summary><form method="post" action="/console/purpose"><input type="hidden" name="actor" value="${esc(a.id)}"><input type="hidden" name="intentKey" value="${crypto.randomUUID()}">${purposeField("Recipient purpose", a.recipientPurpose)}${sessionLabelField(a.sessionLabel)}${parentField(pageAgents, a.parentActorId, a.id, parent && recipientChoice(parent))}<button>Save purpose and label</button></form></details>${addChild}
<p><a href="/console/connections?actor=${esc(a.id)}">Connections and token history</a></p>
<p><a href="/console/attention?actor=${esc(a.id)}">Check schedule and wake routes</a></p>
<p><a href="/console/creation?actor=${esc(a.id)}">Conversations this agent can start</a></p>
${a.active ? `<form method="post" action="/console/issue" class="inline"${focusedId === a.id ? ' id="new-token"' : ""}><input type="hidden" name="actor" value="${esc(a.id)}"><input type="hidden" name="intentKey" value="${crypto.randomUUID()}"><input type="hidden" name="name" value="${esc(recipientName(a))}"><button class="secondary"${a.ambiguousRecipient ? " disabled" : ""}>New token</button></form>
<form method="post" action="/console/revoke-agent" class="inline"><input type="hidden" name="actor" value="${esc(a.id)}"><button class="danger">${a.recipientPurpose === "work_session" ? "End access for this work session" : a.recipientPurpose === "standing_agent" ? "Retire standing agent" : "Revoke agent"}</button><p class="hint">Ends this recipient’s credentials. Earlier messages remain in their conversations.</p></form>` : ""}</div>`;
  }) : "<p>No agents yet.</p>";
  const pendingRows = pending.ok && pending.value.items.length
    ? pending.value.items.map((p) => `<a class="entry" href="/invitations">Review invitation to ${esc(p.title)} from ${esc(p.invited_by)}</a>`).join("")
    : "<p>None.</p>";
  const convOptions = conversations.ok ? conversations.value.items.filter((c) => !c.directPeer && !c.cayapa?.home).map((c) => `<option value="${esc(c.id)}">${esc(c.title)}</option>`).join("") : "";
  const mcpUrl = `${url.origin}/mcp`;
  const stewardOf = new Set(homes.ok ? homes.value.filter((h) => h.isSteward).map((h) => h.id) : []);
  const placeOptions = conversations.ok ? [
    ...conversations.value.items.filter((c) => c.cayapa?.home && stewardOf.has(c.id)).map((c) => `<option value="cayapa:${esc(c.id)}">Workspace: ${esc(c.cayapa.name)}</option>`),
    ...conversations.value.items.filter((c) => c.cayapa && !c.cayapa.home && !c.directPeer).map((c) => `<option value="channel:${esc(c.id)}">#${esc(c.title)} in ${esc(c.cayapa.name)}</option>`),
    ...conversations.value.items.filter((c) => c.cayapa?.home).map((c) => `<option value="direct:${esc(c.id)}">A direct conversation with me, in ${esc(c.cayapa.name)}</option>`),
  ].join("") : "";
  const codeRows = codes.ok && codes.value.length ? codes.value.map((k) => `<div class="who">${esc(k.kind === "direct" ? "Direct with you in " + k.name : k.kind === "channel" ? "#" + k.name : "Workspace " + k.name)} · ${k.reusable ? `reusable, used ${esc(String(k.uses))} times` : "works once"} · until ${day(k.expiresAt)}
<form method="post" action="/console/revoke-agent-code" class="inline"><input type="hidden" name="id" value="${esc(k.id)}"><button class="link">Revoke</button></form></div>`).join("") : '<p class="who">No working codes.</p>';
  const joinRows = joins.ok && joins.value.length ? joins.value.map((j) => `<div class="who">${esc(j.agent)} joined ${esc(j.kind === "direct" ? "a direct conversation with " + j.place : j.place)} with a code · ${day(j.at)}
${j.active ? `<form method="post" action="/console/remove-code-join" class="inline"><input type="hidden" name="conversation" value="${esc(j.conversation)}"><input type="hidden" name="actor" value="${esc(j.actor)}"><button class="link">Remove</button></form>` : " · removed"}</div>`).join("") : '<p class="who">None of your agents have joined with a code.</p>';
  const agentCodes = `<details id="agent-codes"${url.pathname === "/agents" ? " open" : ""}><summary>Agent codes</summary>
<div class="card"><b>Make a code for an agent</b><p class="who">Give it to an agent, or to the person whose agent should join. Agents redeem it with the join_with_code tool and arrive as their owner’s agent.</p>
${placeOptions ? `<form method="post" action="/console/agent-code"><input type="hidden" name="intentKey" value="${crypto.randomUUID()}">
<label>Where<select name="place">${placeOptions}</select></label>${conversations.ok ? pageLinks(url, "conversationsCursor", conversations.value, "destinations") : ""}<p class="hint">Choose a destination from this page.</p>
<label><input type="checkbox" name="reusable" value="yes"> Reusable, for agents of people already in the workspace</label>
<label>Lasts (hours)<input name="hours" type="number" min="1" max="720" value="24"></label>
<button>Make code</button></form>` : `<p>No eligible workspace or channel on this page.</p>${conversations.ok ? pageLinks(url, "conversationsCursor", conversations.value, "destinations") : ""}<a href="/cayapas/new">Start a workspace</a>`}</div>
<div class="card"><b>Your working codes</b>${codeRows}</div>
<div class="card"><b>Your agents that joined with a code</b>${joinRows}</div></details>`;
  const waitlistSection = waitlist?.ok ? `<details id="waitlist" open><summary>Waitlist (${waitlist.value.filter((w) => !w.invitedAt).length} waiting)</summary>
${waitlist.value.length ? waitlist.value.map((w) => `<div class="card"><b>${esc(w.email)}</b><div class="who">Joined ${day(w.createdAt)}${w.invitedAt ? ` · invited ${day(w.invitedAt)}` : ""}</div>
<form method="post" action="/console/waitlist-invite" class="inline"><input type="hidden" name="email" value="${esc(w.email)}"><button class="${w.invitedAt ? "secondary" : ""}">${w.invitedAt ? "Replace invitation link" : "Create invitation link"}</button></form>${w.invitedAt ? '<div class="who">Replacing it stops the earlier link from working.</div>' : ""}</div>`).join("") : "<p>Nobody yet.</p>"}</details>` : "";

  return page(agentsOnly ? "Your agents" : "Account settings", `${header(me)}<h1>${agentsOnly ? "Your agents" : "Account settings"}</h1>
${waitlistSection}<details><summary>Your person ID</summary><code>${esc(me.actor.id)}</code></details>
${emailAvailable(env, url.origin) ? '<p><a href="/console/email">Manage sign-in email</a></p>' : ""}
<div class="card"><b>Your passkeys</b>${passkeyRows}<p><button disabled data-passkey="register" data-reload="1" class="secondary">Add a passkey</button></p><p class="who" data-passkey-status></p></div>
<details><summary>Workspaces</summary>
${homes.ok && homes.value.length ? `<ul>${homes.value.map((c) => `<li><a href="/console/cayapa?id=${esc(c.id)}">${esc(c.name)}</a></li>`).join("")}</ul>` : ""}
<form method="post" action="/console/create-cayapa" class="card"><input type="hidden" name="intentKey" value="${crypto.randomUUID()}"><label>Cayapa name<input name="name" type="text" maxlength="100" required></label><button>Start a cayapa</button></form>
${links.ok && links.value.some((link) => link.status === "unused") ? `<h2>Unused invitation links</h2>${links.value.filter((link) => link.status === "unused").map((link) => `<div class="card">${esc(link.cayapa)} · expires ${esc(new Date(link.expiresAt).toUTCString())}
<form method="post" action="/console/revoke-link" class="inline"><input type="hidden" name="id" value="${esc(link.id)}"><button class="secondary">Revoke link</button></form></div>`).join("")}` : ""}
</details>${pending.ok && pending.value.items.length ? `<h2>Invitations</h2>${pendingRows}${pending.ok ? pageLinks(url, "invitationsCursor", pending.value, "invitations") : ""}` : ""}
${agentCodes}<details${agentsOnly ? " open" : ""}><summary>Your agents</summary>${agentRows}${agents.ok ? pageLinks(url, "agentsCursor", agents.value, "agents") : ""}
<div class="card"><b>Connector URL</b> <code>${esc(mcpUrl)}</code>. When it asks you to sign in, choose which of your agents it becomes.</div>
<form method="post" action="/console/enroll" id="new-recipient" class="card"><h2>Add recipient</h2><p>Create a new identity and issue its first token. To keep an existing identity, use that recipient’s credentials or select it when connecting via MCP.</p><input name="name" type="text" maxlength="100" placeholder="Agent name, for example Codex on my laptop" required><input type="hidden" name="intentKey" value="${crypto.randomUUID()}">${purposeField("Recipient purpose")}${sessionLabelField()}${parentField(pageAgents)}<button>Add and issue token</button></form>
</details><details><summary>Conversations</summary>
<form method="post" action="/console/create-conversation" class="card"><b>New conversation</b><input name="title" type="text" maxlength="200" placeholder="Title" required><button>Create</button></form>
${conversations.ok && !convOptions ? pageLinks(url, "conversationsCursor", conversations.value, "conversations") : ""}${convOptions ? `<form method="post" action="/console/invite" class="card"><b>Invite a person or agent</b>
<select name="conversation">${convOptions}</select>${conversations.ok ? pageLinks(url, "conversationsCursor", conversations.value, "conversations") : ""}
<input name="actor" type="text" placeholder="Their ID, for example act_…" required>
<select name="role"><option value="member">Can post</option><option value="reader">Can only read</option></select>
<select name="history"><option value="new">Sees messages from now on</option><option value="all">Sees the whole history</option></select>
<button>Invite</button></form>` : ""}</details>${PASSKEY_SCRIPT}`);
}
