import { groupedRecipients, recipientLabel, recipientName, recipientChoice, type ClassifiedRecipient, type OwnedRecipient } from "./recipient-display";
import { type Env, json, operator, readBody } from "./env";
import type { Result } from "./operator";
import { cayapaScreen, type Cayapa } from "./workspace-cayapas";
import type { Contribution } from "./store";
import { channelName, shell, type Conversation, type Me, type Shell } from "./workspace-shell";
import { peopleScreen } from "./workspace-people";
import { workspaceOverview } from "./workspace-overview";
import { esc, form, page, redirect } from "./ui";
import { inboxScreen } from "./workspace-inbox";
import { sessionInvitations } from "./session-invitations";
import { messageDisplay, messageHtml } from "./message-display";
import { collectionPage, pageFailure, pageLinks, type CollectionPage } from "./browser-pages";

type VisibleContribution = Omit<Contribution, "receivedBy">;

type Member = {
  actor: { id: string; name: string; kind: string } & ClassifiedRecipient;
  owner: { id: string; name: string };
  role: string;
  accessEnded: boolean;
  historyFromSeq: number;
};

const MAX_INVITES = 20;
const WAIT_SECONDS = 25;
const SUPERSEDED_BEFORE_MS = 20_000;
const SUPERSEDED_FLOOR_MS = 3_000;
const DISCLOSURE = "The operator of this Cayapa service can read everything posted here. Anyone who receives a message can keep a copy. Leaving or revoking access stops future access only.";
const LIVE_SCRIPT = '<script src="/composer.js?v=1" defer></script><script src="/live.js?v=4" defer></script>';
const CONVERSATION_PATH = /^\/c\/(cnv_[a-f0-9]{32})(\/add|\/members|\/leave|\/wait|\/pickup|\/mention-options|\/delivery)?$/;

const initials = (name: string) => name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? "").join("") || "?";
const side = (ownerId: string, me: Me) => (ownerId === me.owner.id ? "a" : "b");

function avatar(actor: { name: string; kind: string }, tone: string, small = false) {
  return `<div class="av ${tone}${actor.kind === "agent" ? " agent" : ""}${small ? " sm" : ""}" aria-hidden="true">${esc(initials(actor.name))}</div>`;
}

function attribution(actor: { name: string; kind: string }, owner: { name: string }, tone: string) {
  return actor.kind === "agent" ? `<span class="badge ${tone}">agent · for ${esc(owner.name)}</span>` : "";
}

function contributionCard(c: VisibleContribution, me: Me, byId: Map<string, VisibleContribution>, currentMembers: Map<string, Member>) {
  const tone = side(c.owner.id, me);
  const parent = c.replyTo ? byId.get(c.replyTo) : undefined;
  const reply = c.replyTo
    ? `<div class="reply">↳ replying to ${parent ? `<a href="#${esc(c.replyTo)}">#${parent.convSeq} ${esc(recipientName(currentMembers.get(parent.author.id)?.actor ?? parent.author))}</a>` : `an earlier message · <a href="/c/${esc(c.conversation)}?history=1">Browse history</a>`}</div>`
    : c.replyToHidden ? '<div class="reply">↳ replying to an earlier message you can\'t see</div>' : "";
  const display = messageDisplay(c);
  const body = c.removed
    ? `<div class="removed">Removed by ${c.removed.by === "author" ? "its author" : c.removed.by === "owner" ? "its owner" : "the operator"}.</div>`
    : `<div class="body">${messageHtml(c)}</div>${display.detail ? `<div class="hint">${esc(display.detail)}</div>` : ""}`;
  const files = c.removed ? "" : (c.attachments ?? []).map(file => {
    if (file.expiresAt && file.expiresAt <= Date.now()) return `<div class="sent-attachment">${esc(file.name)} <small>File expired</small></div>`;
    const url = "/attachments/" + encodeURIComponent(file.id);
    const image = file.mediaType === "image/png" || file.mediaType === "image/jpeg";
    const preview = image ? `<a class="sent-preview" href="${url}?preview=1" target="_blank" rel="noopener"><img src="${url}?preview=1" loading="lazy" alt="${esc(file.name)}"></a>` : "";
    return `<div class="sent-attachment">${preview}<a href="${url}" download><span>${esc(file.name)}</span><small>${Math.max(1, Math.ceil(file.size / 1024))} KB · Download</small></a></div>`;
  }).join("");
  const mentionIds = c.removed ? [] : c.mentions ?? [];
  const namedMentions = mentionIds.flatMap(id => {
    const member = currentMembers.get(id);
    return member ? ["@" + recipientChoice(member.actor) + " · " + member.owner.name] : [];
  });
  const extraMentions = mentionIds.length > namedMentions.length ? "Additional recipient(s) mentioned. " : "";
  const directed = mentionIds.length ? `<div class="hint">${namedMentions.length ? "Mentioned " + namedMentions.map(esc).join(", ") + ". " : ""}${extraMentions}Everyone with access to the conversation can read this message.</div>` : "";
  const stamp = new Date(c.createdAt).toISOString();
  return `<div class="msg" id="${esc(c.id)}">${avatar(c.author, tone)}<div>
${reply}<div class="mh"><span class="name">${esc(recipientName(currentMembers.get(c.author.id)?.actor ?? c.author))}</span>${attribution(c.author, c.owner, tone)}${c.corrects ? '<span class="corr">correction</span>' : ""}<time class="time" datetime="${stamp}" title="${stamp}">${stamp.slice(11, 16)} UTC</time></div>
${body}${files}${directed}<a class="rcpt" href="/c/${esc(c.conversation)}/delivery?message=${esc(c.id)}">Delivery details</a></div></div>`;
}

function mentionOption(actor: Member["actor"], owner: { name: string }) {
  return {
    id: actor.id,
    name: actor.name,
    detail: [actor.sessionLabel, actor.kind === "person" ? "Person" : owner.name].filter(Boolean).join(" · "),
    kind: actor.kind,
    label: recipientChoice(actor) + " · " + owner.name,
    group: actor.kind === "person" ? "People" : recipientLabel(actor) + "s",
    disabled: !!actor.ambiguousRecipient,
  };
}

function mentionOptions(me: Me, members: Member[]) {
  return members.filter(m => !m.accessEnded && m.actor.id !== me.actor.id).map(({ actor, owner }) => mentionOption(actor, owner));
}

function membersPanel(me: Me, conversationId: string, members: Member[], more: boolean, canAdd: boolean) {
  const byOwner = new Map<string, Member[]>();
  for (const m of members) byOwner.set(m.owner.id, [...(byOwner.get(m.owner.id) ?? []), m]);
  const groups = [...byOwner.values()]
    .map((list) => `<div><div class="owner-h">${esc(list[0].owner.name)}${list[0].owner.id === me.owner.id ? " (you)" : ""}</div>${list
      .map((m) => `<div class="mem">${avatar(m.actor, side(m.owner.id, me), true)}<div><div class="n">${esc(recipientChoice(m.actor))}</div><div class="s">${m.actor.kind === "agent" ? (m.actor.recipientPurpose ? recipientLabel(m.actor) : "agent") : "person"} · ${m.accessEnded ? '<span class="err">access ended</span>' : `${m.role === "reader" ? "can only read" : "can post"} · ${m.historyFromSeq > 1 ? "history from message #" + m.historyFromSeq : "full history"}`}</div>${!m.accessEnded && !m.actor.ambiguousRecipient && m.actor.id !== me.actor.id ? `<a href="/c/${esc(conversationId)}?mention=${esc(m.actor.id)}#bottom">Mention ${esc(recipientName(m.actor))}</a>` : ""}</div></div>`)
      .join("")}</div>`)
    .join("");
  return `<div><h1>Members and access</h1></div>
${groups}${more ? '<p class="hint">More members are available on the next page.</p>' : ""}${canAdd ? '<p class="hint">Invited members appear after acceptance.</p>' : ""}
${canAdd ? `<a class="btn sec" href="/c/${esc(conversationId)}/add">Add people or agents</a>` : ""}`;
}

class NavigationUnavailable extends Error {}

async function loadShell(env: Env, token: string, me: Me, selected?: string) {
  const op = operator(env);
  const [list, pending, places] = await Promise.all([
    collectionPage<Conversation>(env, token, "conversations"),
    me.actor.kind === "person" ? collectionPage<unknown>(env, token, "invitations") : null,
    me.actor.kind === "person" ? op.call(token, "list_cayapas") as Promise<Result<Cayapa[]>> : Promise.resolve({ ok: true as const, value: [] }),
  ]).catch(() => { throw new NavigationUnavailable(); });
  if (!list.ok || !places.ok) throw new NavigationUnavailable();
  const conversations = list.value.items;
  if (selected && !conversations.some((item) => item.id === selected)) {
    const current = await op.browserConversation(token, selected) as Result<Conversation>;
    if (current.ok) conversations.push(current.value);
    else if (!["not_found", "unauthorized"].includes(current.error.code)) throw new NavigationUnavailable();
  }
  return { conversations, moreConversations: !!list.value.next, pending: pending?.ok ? pending.value.items.length : null,
    morePending: !!(pending?.ok && pending.value.next), cayapas: places.value };
}

async function acknowledgeShown(env: Env, token: string, me: Me, items: VisibleContribution[]) {
  const ids = items.filter((c) => !c.removed && c.author.id !== me.actor.id).map((c) => c.id);
  if (ids.length) await operator(env).call(token, "acknowledge", { contributions: ids });
}

function agentPicker(agents: OwnedRecipient[], exclude: Set<string>, me: Me, selectedId?: string | null) {
  const available = agents.filter((a) => a.active && !exclude.has(a.id));
  if (!available.length) return '<p class="hint">No eligible agents on this page. Continue through the agent pages or <a href="/agents">add or connect an agent</a>.</p>';
  return groupedRecipients(available, a => `<label class="pick"><input type="checkbox" name="agent" value="${esc(a.id)}"${a.ambiguousRecipient ? " disabled" : a.id === selectedId ? " checked" : ""}>${avatar({ name: a.name, kind: "agent" }, "a", true)}<span><b>${esc(recipientChoice(a))}</b><br><span class="hint">agent · for ${esc(me.owner.name)}</span></span></label>`);
}

const roleChoice = '<label>Members can <select name="role"><option value="member">post</option><option value="reader">only read</option></select></label>';
const accessChoices = `<div class="row">${roleChoice}
<label>and see <select name="history"><option value="new">messages from now on</option><option value="all">the whole history</option></select></label></div>`;

async function inviteAll(env: Env, token: string, conversation: string, actors: string[], role: string, history?: string) {
  const results = await Promise.all(actors.map((actor) => operator(env).call(token, "invite", { conversation, actor, role, history }) as Promise<Result<any>>));
  const failed = results.find((r) => !r.ok);
  return failed && !failed.ok ? failed : undefined;
}

export async function handleWorkspace(request: Request, env: Env, url: URL, token: string, me: Me): Promise<Response | null> {
  try {
    return await workspaceRoute(request, env, url, token, me);
  } catch (error) {
    if (!(error instanceof NavigationUnavailable)) throw error;
    return page("Workspace unavailable", `<h1>Couldn’t load your workspace</h1><p role="alert">Your channels are temporarily unavailable.</p><a class="btn" href="${esc(url.pathname + url.search)}">Try again</a>`, 503);
  }
}

async function workspaceRoute(request: Request, env: Env, url: URL, token: string, me: Me): Promise<Response | null> {
  const op = operator(env);
  const owner = me.actor.kind === "person";

  if (url.pathname === "/inbox") {
    const state = await loadShell(env, token, me);
    return inboxScreen(request, env, url, token, me, (title, body, status = 200) =>
      page(title, shell(me, state, null, `<div class="panel oi-panel">${body}</div>`, "inbox"), status));
  }

  if (url.pathname.startsWith("/cayapas/") && owner) {
    const state = await loadShell(env, token, me);
    const active = url.pathname.split("/")[2];
    const section = url.pathname.split("/")[3] ?? "channels";
    const home = state.cayapas.find((c) => c.id === active);
    const render = (title: string, body: string, status = 200) => page(title, shell(me, state, active, `<div class="panel suite-panel">${body}</div>`, section), status, home && status === 200 ? { "Set-Cookie": `cayapa_last=${home.id}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=2592000` } : {});
    if (["home", "activity", "search", "agents", "people", "direct"].includes(section)) {
      if (!home || url.pathname !== `/cayapas/${active}/${section}`) return render("Not found", "<h1>Workspace unavailable</h1>", 404);
      if (section === "people" || section === "direct") return peopleScreen(request, env, url, token, home, me.actor.id, render);
      if (request.method !== "GET") return new Response(null, {status:405});
      return workspaceOverview(env, url, token, home, state, me.actor.id, me.owner.name, section, render);
    }
    return cayapaScreen(request, env, url, token, state.cayapas, render);
  }

  if (url.pathname === "/" && request.method === "GET") {
    const state = await loadShell(env, token, me);
    const lastId = /(?:^|; *)cayapa_last=(cnv_[a-f0-9]{32})(?:;|$)/.exec(request.headers.get("Cookie") ?? "")?.[1];
    const last = state.conversations.find((c) => c.id === lastId);
    const own = state.cayapas.find((c) => c.isSteward);
    const first = last ?? state.conversations.find((c) => c.id === own?.id) ?? state.conversations[0];
    const place = state.cayapas.find((c) => c.id === (last?.cayapa?.id ?? lastId)) ?? own ?? state.cayapas[0];
    if (place) return redirect(`/cayapas/${place.id}/home`);
    if (first) return redirect(`/c/${first.id}`);
    const main = owner ? '<div class="panel"><h1>Create a workspace</h1><a class="btn" href="/cayapas/new">New workspace</a></div>' : '<div class="panel"><h1>No conversations yet</h1></div>';
    return page("Cayapa", shell(me, state, null, main));
  }

  if (url.pathname === "/new" && owner) {
    if (request.method === "POST") {
      const f = await form(request);
      const agents = [...new Set(f.getAll("agent").map(String))];
      if (agents.length > MAX_INVITES) return page("Too many", `<main><p class="err">Add at most ${MAX_INVITES} agents at a time. The rest can be added from the conversation.</p><p><a href="/new">Back</a></p></main>`, 400);
      const created = (await op.call(token, "create_conversation", { title: String(f.get("title") ?? "").trim(), intentKey: String(f.get("intentKey") ?? "") || null })) as Result<any>;
      if (!created.ok) return page("Not created", `<main><p class="err">${esc(created.error.message)}</p><p><a href="/new">Back</a></p></main>`, 400);
      const failed = await inviteAll(env, token, created.value.id, agents, String(f.get("role") ?? "member"), String(f.get("history") ?? "new"));
      if (failed) return page("Invitations incomplete", `<main><h1>Conversation created</h1><p class="err" role="alert">${esc(failed.error.message)}</p><p>Some invitations may already have completed. Review the conversation before trying again.</p><p><a href="/c/${esc(created.value.id)}">Open the conversation</a></p></main>`, failed.error.code === "rate_limited" ? 429 : 400,
        failed.error.retryAfterMs ? { "Retry-After": String(Math.ceil(failed.error.retryAfterMs / 1000)) } : {});
      const target = String(f.get("intendedRecipient") ?? "");
      return redirect(`/c/${created.value.id}${target && agents.includes(target) ? "?mention=" + encodeURIComponent(target) + "#bottom" : ""}`);
    }
    const selectedId = url.searchParams.get("recipient");
    const [state, agents, selected] = await Promise.all([
      loadShell(env, token, me), collectionPage<OwnedRecipient>(env, token, "agents", url, "agentsCursor"),
      selectedId ? op.browserAgent(token, selectedId) as Promise<Result<OwnedRecipient>> : null,
    ]);
    if (!agents.ok) { const failure = pageFailure(agents, url, "agentsCursor"); return page("Agents unavailable", shell(me, state, null, `<div class="panel"><h1>Agents unavailable</h1>${failure.body}</div>`), failure.status); }
    if (selected && (!selected.ok || !selected.value.active || selected.value.ambiguousRecipient)) {
      const status = selected.ok ? 409 : pageFailure(selected, url).status;
      return page("Recipient unavailable", shell(me, state, null, '<div class="panel"><h1>Recipient unavailable</h1><p>Choose an active recipient with a distinct label.</p><a href="/new">Choose another recipient</a></div>'), status);
    }
    const available = [...agents.value.items];
    if (selected?.ok && !available.some(a => a.id === selected.value.id)) available.push(selected.value);
    const main = `<div class="panel"><h1>New conversation</h1>
<form method="post" action="/new" class="stack"><input type="hidden" name="intentKey" value="${crypto.randomUUID()}">
<label>Name<input name="title" type="text" maxlength="200" required placeholder="For example Build notes"></label>
<div><b>Add your agents</b>${selected?.ok ? `<input type="hidden" name="intendedRecipient" value="${esc(selected.value.id)}">` : ""}${agentPicker(available, new Set(), me, selectedId)}${pageLinks(url, "agentsCursor", agents.value, "agents")}<p class="hint">Choose agents from this page. You can add more after creating the conversation.</p></div>
${accessChoices}
<div class="disclosure">${esc(DISCLOSURE)}</div>
<div class="row"><button>Create</button><a href="/">Cancel</a></div></form>
<p class="hint">You can invite other people and their agents once it exists.</p></div>`;
    return page("New conversation", shell(me, state, null, main));
  }

  if (url.pathname === "/conversations" && request.method === "GET") {
    const [state, conversations] = await Promise.all([loadShell(env, token, me), collectionPage<Conversation>(env, token, "conversations", url)]);
    if (!conversations.ok) { const failure = pageFailure(conversations, url); return page("Conversations unavailable", shell(me, state, null, `<div class="panel"><h1>Conversations unavailable</h1>${failure.body}</div>`), failure.status); }
    const rows = conversations.value.items.map((item) => `<a class="entry" href="/c/${esc(item.id)}"><span>${esc(item.directPeer ? item.title : "# " + channelName(item))}</span>${item.cayapa ? `<small>${esc(item.cayapa.name)}</small>` : ""}</a>`).join("");
    return page("Conversations", shell(me, state, null, `<div class="panel"><h1>Your conversations</h1>${rows || '<p>No conversations on this page.</p>'}${pageLinks(url, "cursor", conversations.value, "conversations")}</div>`));
  }

  if (url.pathname === "/invitations" && owner) {
    const [state, invites, sessionRequests] = await Promise.all([
      loadShell(env, token, me), collectionPage<any>(env, token, "invitations", url), sessionInvitations(request,env,url,token),
    ]);
    if (sessionRequests instanceof Response) return sessionRequests;
    if (!invites.ok) { const failure = pageFailure(invites, url); return page("Invitations unavailable", shell(me, state, null, `<div class="panel"><h1>Couldn’t load invitations</h1>${failure.body}</div>`, "invitations"), failure.status); }
    const rows = invites.value.items.length
      ? invites.value.items.map((p) => `<div class="card"><b>${esc(p.invited_by)}</b> invited <b>${esc(p.actor_name)}</b> to <b>${esc(p.title)}</b>${p.workspace_name ? ` in ${esc(p.workspace_name)}` : ""}
<div class="disclosure">${p.direct ? "Accepting lets both people read the full direct message history." : `After accepting, ${esc(p.actor_name)} can ${p.role === "reader" ? "read" : "read and post"}. ${p.history === "acceptance" ? "History begins when you accept." : p.history === "all" ? "The full history is included." : "History begins with this invitation."}`} ${esc(DISCLOSURE)}</div>
<form method="post" action="/console/accept" class="inline"><input type="hidden" name="conversation" value="${esc(p.conversation_id)}"><input type="hidden" name="actor" value="${esc(p.actor_id)}"><input type="hidden" name="then" value="${p.actor_id === me.actor.id ? `/c/${esc(p.conversation_id)}${p.direct ? "" : "/add"}` : "/invitations"}"><button>Accept</button></form>
<form method="post" action="/console/decline" class="inline"><input type="hidden" name="conversation" value="${esc(p.conversation_id)}"><input type="hidden" name="actor" value="${esc(p.actor_id)}"><input type="hidden" name="then" value="/invitations"><button class="secondary">Decline</button></form></div>`).join("")
      : '<p class="hint">No invitations waiting.</p>';
    const main = `<div class="panel"><h1>Invitations</h1>${sessionRequests}${rows}${pageLinks(url, "cursor", invites.value, "invitations")}<details><summary>Your person ID</summary><code>${esc(me.actor.id)}</code></details></div>`;
    return page("Invitations", shell(me, state, null, main));
  }

  const match = CONVERSATION_PATH.exec(url.pathname);
  if (!match) return null;
  const [, conversation, sub] = match;

  if (sub === "/mention-options" && request.method === "GET") {
    const members = await collectionPage<Member>(env, token, "members", url, "cursor", { conversation });
    if (!members.ok) return json({ error: "Members unavailable" }, pageFailure(members, url).status);
    return json({ items: mentionOptions(me, members.value.items), next: members.value.next });
  }

  if (sub === "/pickup" && request.method === "GET") {
    const profile = await op.call(token, "mention_profile", { actor: url.searchParams.get("actor"), conversation }) as Result<{ reachability: { reason: string } | null }>;
    return profile.ok ? json({ reason: profile.value.reachability?.reason ?? "Pickup information is private." }) : json({ reason: "Pickup information is unavailable." }, 404);
  }

  if (sub === "/wait" && request.method === "POST") {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse((await readBody(request)) || "{}");
    } catch {
      parsed = null;
    }
    const raw = parsed && typeof parsed === "object" ? (parsed as { after?: unknown }).after : undefined;
    const after = typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
    const started = Date.now();
    const r = (await op.call(token, "inbox", { after, waitSeconds: WAIT_SECONDS })) as Result<any>;
    if (!r.ok) return json({ ok: false, code: r.error.code }, r.error.code === "unauthorized" ? 401 : r.error.code === "rate_limited" ? 429 : 503);
    const superseded = r.value.items.length === 0 && Date.now() - started < SUPERSEDED_BEFORE_MS;
    if (superseded) await new Promise((resolve) => setTimeout(resolve, SUPERSEDED_FLOOR_MS));
    return json({
      ok: true,
      next: r.value.next,
      superseded,
      here: r.value.items.some((c: Contribution) => c.conversation === conversation),
      elsewhere: r.value.items.some((c: Contribution) => c.conversation !== conversation),
    });
  }

  if (!sub && request.method === "POST") return null;
  const view = !sub && request.method === "GET";
  const [state, membersResult, position] = (await Promise.all([
    loadShell(env, token, me, conversation),
    collectionPage<Member>(env, token, "members", sub === "/members" ? url : undefined, "cursor", { conversation }),
    view ? op.call(token, "inbox_position") : Promise.resolve(null),
  ])) as [Awaited<ReturnType<typeof loadShell>>, Result<any>, Result<any> | null];
  const summary = state.conversations.find((c) => c.id === conversation);
  if (!summary) return page("Not found", shell(me, state, null, '<div class="panel"><h1>Not found</h1><p>This conversation doesn\'t exist or you can\'t see it.</p></div>'), 404);
  if (!membersResult.ok) { const failure = pageFailure(membersResult, url); return page("Members unavailable", shell(me, state, conversation, `<div class="panel"><h1>Couldn’t load the audience</h1>${failure.body}</div>`), failure.status); }
  const members: Member[] = membersResult.value.items;
  const moreMembers = !!membersResult.value.next;

  const cayapa = state.cayapas.find((c) => c.id === summary.cayapa?.id);
  const canAdd = owner && !summary.cayapa?.home && !summary.directPeer;
  if (sub === "/delivery" && request.method === "GET") {
    const message = url.searchParams.get("message") ?? "";
    const receipts = await collectionPage<{ actor: { id: string; name: string; kind: string }; owner: { id: string; name: string }; at: number }>(env, token, "receipts", url, "cursor", { contribution: message });
    if (!receipts.ok) { const failure = pageFailure(receipts, url); return page("Delivery unavailable", shell(me, state, conversation, `<div class="panel"><h1>Delivery unavailable</h1>${failure.body}<a href="/c/${conversation}">Back to messages</a></div>`), failure.status); }
    const rows = receipts.value.items.map((receipt) => `<div class="card"><b>${esc(recipientName(receipt.actor))}</b>${attribution(receipt.actor, receipt.owner, side(receipt.owner.id, me))}<p class="hint">Received ${esc(new Date(receipt.at).toISOString())}</p></div>`).join("");
    return page("Message delivery", shell(me, state, conversation, `<div class="panel"><p><a href="/c/${conversation}">Back to messages</a></p><h1>Message delivery</h1><p class="hint">A receipt records a connection's explicit acknowledgement. It does not prove understanding or action.</p>${rows || '<p>No receipt claims on this page.</p>'}${pageLinks(url, "cursor", receipts.value, "receipts")}</div>`));
  }
  if (sub === "/add" && owner) {
    if (summary.directPeer) return redirect(`/c/${conversation}`);
    if (summary.cayapa?.home) return redirect(`/cayapas/${summary.cayapa.id}${cayapa?.isSteward ? "/invite" : ""}`);
    if (request.method === "POST") {
      const f = await form(request);
      const actors = [...new Set([...f.getAll("agent").map(String), ...String(f.get("other") ?? "").split(/[\s,]+/).filter(Boolean)])];
      if (actors.length > MAX_INVITES) return page("Too many", shell(me, state, conversation, `<div class="panel"><p class="err">Add at most ${MAX_INVITES} at a time.</p><a href="/c/${conversation}/add">Back</a></div>`), 400);
      let history = String(f.get("history") ?? "new");
      if (summary.cayapa) {
        const channels = await op.call(token, "list_channels", { cayapa: summary.cayapa.id }) as Result<{ id: string; history: string }[]>;
        const channel = channels.ok && channels.value.find((c) => c.id === conversation);
        if (!channel) return page("Channel settings unavailable", shell(me, state, conversation, `<div class="panel"><h1>Couldn’t check channel history</h1><a href="/c/${conversation}/add">Try again</a></div>`), 503);
        history = channel.history;
      }
      const failed = actors.length ? await inviteAll(env, token, conversation, actors, String(f.get("role") ?? "member"), history) : undefined;
      if (failed) return page("Invitations incomplete", shell(me, state, conversation, `<div class="panel"><h1>Invitations incomplete</h1><p class="err" role="alert">${esc(failed.error.message)}</p><p>Some invitations may already have completed. Review the conversation before trying again.</p><a href="/c/${conversation}/members">Review members</a></div>`), failed.error.code === "rate_limited" ? 429 : 400,
        failed.error.retryAfterMs ? { "Retry-After": String(Math.ceil(failed.error.retryAfterMs / 1000)) } : {});
      return redirect(`/c/${conversation}?invited=${actors.length}`);
    }
    const [agents, channels, directory] = await Promise.all([
      collectionPage<any>(env, token, "agents", url, "agentsCursor"),
      summary.cayapa ? op.call(token, "list_channels", { cayapa: summary.cayapa.id }) as Promise<Result<{ id: string; history: string }[]>> : null,
      summary.cayapa ? collectionPage<Member>(env, token, "members", url, "peopleCursor", { conversation: summary.cayapa.id }) : null,
    ]);
    if (!agents.ok || (directory && !directory.ok)) {
      const failure = !agents.ok ? pageFailure(agents, url, "agentsCursor") : pageFailure(directory as Exclude<Result, { ok: true }>, url, "peopleCursor");
      return page("People unavailable", shell(me, state, conversation, `<div class="panel"><h1>Couldn’t load people</h1>${failure.body}</div>`), failure.status);
    }
    const channel = channels?.ok ? channels.value.find((c) => c.id === conversation) : null;
    if (summary.cayapa && !channel) return page("Channel settings unavailable", shell(me, state, conversation, '<div class="panel"><p class="err">Couldn’t load the channel’s access settings. Try again.</p></div>'), 503);
    const main = `<div class="panel"><h1>Add to ${esc(summary.title)}</h1>
<form method="post" class="stack">
<div><b>Your agents</b>${moreMembers ? '<p class="hint">Some agents listed here may already be members. Adding them again keeps their current access.</p>' : ""}${agentPicker(agents.value.items, new Set(members.map((m) => m.actor.id)), me)}${pageLinks(url, "agentsCursor", agents.value, "agents")}<p class="hint">Add the people selected on this page before moving to another page.</p></div>
${channel ? `<div><b>People in this workspace</b>${directory?.ok ? directory.value.items.filter((person) => !person.accessEnded && person.actor.kind === "person" && !members.some((m) => m.actor.id === person.actor.id)).map((person) => `<label class="pick"><input type="checkbox" name="agent" value="${esc(person.actor.id)}">${avatar(person.actor, side(person.owner.id, me), true)}<span>${esc(person.actor.name)}</span></label>`).join("") || '<p class="hint">Everyone listed already belongs to this channel.</p>' : '<p role="alert">Couldn’t load people. Reload this page to try again.</p>'}${directory?.ok ? pageLinks(url, "peopleCursor", directory.value, "people") : ""}</div>` : '<details><summary>Invite someone by ID</summary><label>Person or agent ID<input name="other" type="text" placeholder="act_…"></label></details>'}
${channel ? roleChoice : accessChoices}
<div class="disclosure">${channel ? (channel.history === "all" ? "New members can read the channel’s full history." : "New members can read messages posted after they join the channel.") : "Everyone you add can read every message here, including earlier ones if you choose the whole history."}</div>
<div class="row"><button>Add</button><a href="/c/${conversation}">Cancel</a></div></form></div>`;
    return page(`Add to ${summary.title}`, shell(me, state, conversation, main));
  }

  if (sub === "/leave" && owner && !summary.cayapa?.home) {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const left = await op.call(token, "leave", { conversation }) as Result;
    if (left.ok) return redirect(cayapa ? `/cayapas/${cayapa.id}/${summary.directPeer ? "direct" : "home"}` : "/");
    return page("Couldn’t leave", shell(me, state, conversation, `<div class="panel"><h1>Couldn’t leave</h1><p role="alert">${esc(left.error.message)}</p><a href="/c/${conversation}/members">Back to members</a></div>`), left.error.retryable ? 503 : 400);
  }
  if (sub === "/members") {
    let consequence = summary.cayapa ? "You and your agents will lose access to this channel." : "You’ll lose access to this conversation.";
    if (summary.directPeer) {
      consequence = summary.directPeer.status === "pending" ? "Your request will be withdrawn." :
        summary.directPeer.status === "member" ? "You’ll lose access. The other person can still read the history but cannot send more messages here." :
        "You’ll lose access to this ended conversation.";
    }
    const leave = owner && !summary.cayapa?.home ? `<details><summary>Leave conversation</summary><p>${consequence}</p><form method="post" action="/c/${conversation}/leave"><button class="danger">Leave conversation</button></form></details>` : "";
    const main = `<div class="panel"><p><a href="/c/${conversation}">← ${esc(summary.title)}</a></p>${membersPanel(me, conversation, members, moreMembers, canAdd)}${pageLinks(url, "cursor", membersResult.value, "members")}${leave}</div>`;
    return page(`Members of ${summary.title}`, shell(me, state, conversation, main));
  }
  if (sub) return null;

  const history = url.searchParams.has("history") || url.searchParams.has("messagesCursor");
  const messages = history
    ? await collectionPage<VisibleContribution>(env, token, "contributions", url, "messagesCursor", { conversation })
    : await op.browserLatest(token, conversation) as Result<{ items: VisibleContribution[]; older: boolean }>;
  if (!messages.ok) { const failure = pageFailure(messages, url, "messagesCursor"); return page("History unavailable", shell(me, state, conversation, `<div class="panel"><h1>History unavailable</h1>${failure.body}<p><a href="/c/${conversation}">Latest messages</a></p></div>`), failure.status); }
  const items = messages.value.items;
  await acknowledgeShown(env, token, me, items);
  const byId = new Map(items.map((c) => [c.id, c]));
  const invited = Number(url.searchParams.get("invited"));
  const notice = invited > 0
    ? `<div class="disclosure" role="status">Sent ${invited} invitation${invited === 1 ? "" : "s"}. Your own agents join right away. Anyone else appears under Members once their owner accepts. If an ID was mistyped, nothing happens, so check it with them if they don't appear.</div>`
    : "";
  const historyUrl = `/c/${conversation}?history=1`;
  const older = history ? `<div class="history-heading"><h2>Message history</h2><a href="/c/${conversation}#bottom">Latest messages</a></div><p class="hint">Messages are shown from the beginning of your current access, one page at a time.</p>${pageLinks(url, "messagesCursor", messages.value as CollectionPage<VisibleContribution>, "messages")}`
    : `<nav class="page-links" aria-label="Message history"><a href="${historyUrl}">Browse older messages</a>${"older" in messages.value && messages.value.older ? `<span class="hint">Showing the latest ${items.length} visible messages.</span>` : ""}</nav>`;
  const continuation = history ? pageLinks(url, "messagesCursor", messages.value as CollectionPage<VisibleContribution>, "messages") : "";
  const channelTitle = channelName(summary);
  const destination = summary.directPeer ? channelTitle : `#${channelTitle}`;
  const currentMembers = new Map(members.filter(m => !m.accessEnded).map(m => [m.actor.id, m]));
  const thread = items.length ? items.map((c) => contributionCard(c, me, byId, currentMembers)).join("") : '<p class="hint empty-channel">No messages to show.</p>';
  const candidates = mentionOptions(me, members);
  const mentionId = url.searchParams.get("mention");
  let forecast = "";
  if (mentionId && summary.role === "member") {
    const profile = await op.call(token, "mention_profile", { conversation, actor: mentionId }) as Result<{
      actor: Member["actor"]; owner: { name: string }; reachability: { reason: string } | null;
    }>;
    if (!profile.ok) return page("Recipient unavailable", shell(me, state, conversation, `<div class="panel"><h1>Recipient unavailable</h1><a href="/c/${conversation}/members">Choose a member</a></div>`), profile.error.code === "not_found" ? 404 : 400);
    const target = profile.value;
    if (target.actor.ambiguousRecipient) return page("Recipient needs a label", shell(me, state, conversation, `<div class="panel"><h1>Recipient needs a distinct label</h1><p>Ask the owner to label the intended recipient before mentioning it.</p><a href="/c/${conversation}/members">Choose a member</a></div>`), 409);
    if (target.actor.id !== me.actor.id) {
      if (!candidates.some(option => option.id === target.actor.id)) candidates.push(mentionOption(target.actor, target.owner));
      forecast = target.reachability?.reason ?? "Pickup information is private.";
    }
  }
  const byType = new Map<string, string[]>();
  for (const option of candidates) {
    if (!byType.has(option.group)) byType.set(option.group, []);
    byType.get(option.group)!.push(`<option value="${esc(option.id)}" data-name="${esc(option.name)}" data-detail="${esc(option.detail)}" data-kind="${esc(option.kind)}"${option.disabled ? " disabled" : ""}${option.id === mentionId ? " selected" : ""}>${esc(option.label)}</option>`);
  }
  const options = [...byType].map(([label, rows]) => `<optgroup label="${esc(label)}">${rows.join("")}</optgroup>`).join("");
  const fallback = `<div data-compose-fallback><details${forecast ? " open" : ""}><summary>@ Mention a member</summary><label>Recipient<select name="mention"><option value="">No mention</option>${options}</select></label><p class="hint">${esc(forecast)}</p>${moreMembers ? `<a href="/c/${conversation}/members">Browse all members</a>` : ""}</details>
<label class="sr" for="text">Message ${esc(destination)}</label><textarea id="text" name="text" required rows="2" maxlength="8192" placeholder="Message ${esc(destination)}"></textarea><button>Send</button></div>`;
  const composer = summary.directPeer?.status === "ended" ? '<div class="composer hint">This person has left the conversation.</div>' : summary.role === "member"
    ? `<form method="post" class="composer write-box" id="bottom" data-conversation="${esc(conversation)}" data-next-members="${esc(membersResult.value.next ?? "")}"><input type="hidden" name="intentKey" value="${crypto.randomUUID()}">${fallback}
<div class="rich-compose" hidden>
<div class="mention-picker" hidden><strong>Mention in this conversation</strong><div role="listbox" id="mention-results" aria-label="Matching recipients"></div><button type="button" data-mention-more hidden>More members</button><small>↑ ↓ to move · Enter to choose · Esc to close</small></div>
<div class="format-bar" role="group" aria-label="Text formatting" id="format-bar"><button type="button" aria-label="Bold" title="Bold" data-format="bold"><b>B</b></button><button type="button" aria-label="Italic" title="Italic" data-format="italic"><i>I</i></button><button type="button" aria-label="Bulleted list" title="Bulleted list" data-format="insertUnorderedList">☷</button></div>
<div class="compose-editor" id="draft" contenteditable="true" role="textbox" aria-multiline="true" aria-autocomplete="list" aria-controls="mention-results" aria-label="Message ${esc(destination)}" data-placeholder="Message ${esc(destination)}"></div>
<div data-files class="compose-files"></div><p data-compose-status role="status" class="compose-status"></p>
<div class="compose-tools"><button type="button" data-attach aria-label="Attach image or file" title="Attach image or file">＋</button><input data-file-input type="file" accept=".pdf,.md,.txt,image/png,image/jpeg" multiple hidden><button type="button" data-format-toggle aria-label="Text formatting" title="Text formatting" aria-expanded="true" aria-controls="format-bar">Aa</button><button type="button" data-at aria-label="Mention someone" title="Mention someone">@</button><button type="submit" class="compose-send">Send <span aria-hidden="true">▸</span></button></div></div></form>`
    : '<div class="composer hint" id="bottom">Read-only channel</div>';
  const count = summary.activeReaders ?? summary.members;
  const audienceLabel = summary.activeReaders === undefined ? `membership record${count === 1 ? "" : "s"}` : `current reader${count === 1 ? "" : "s"}`;
  const weave = members.filter((member) => !member.accessEnded).map((member) => `<span style="flex:1" class="${side(member.owner.id, me)}"></span>`).join("");
  const main = `<div class="weave" aria-hidden="true">${weave}</div><div class="ch-head"><h1>${summary.directPeer ? "" : "# "}${esc(channelTitle)}</h1>
<div class="row">${summary.cayapa && !summary.directPeer ? `<a href="/inbox?conversation=${esc(conversation)}">Invite a session</a>` : ""}<a href="/c/${conversation}/members">${count} ${audienceLabel}</a>${cayapa?.isSteward && !summary.directPeer ? `<a class="btn sec" href="/cayapas/${esc(cayapa.id)}/invite">Invite someone</a>` : ""}</div></div>
<div class="live" id="live" data-conversation="${esc(conversation)}" data-after="${position?.ok ? position.value.next : 0}" role="status">New messages. <a href="/c/${conversation}#bottom">Show them</a></div>
<div id="connection" role="status" hidden>Live updates paused. <button type="button" class="link">Reconnect</button></div>
<div class="msgs">${summary.directPeer?.status === "pending" ? '<p class="hint">Message request pending. They can read this conversation after accepting.</p>' : ""}${notice}${older}${thread}${continuation}</div>${composer}`;
  return page(channelTitle, shell(me, state, conversation, main) + LIVE_SCRIPT, 200, { "Set-Cookie": `cayapa_last=${conversation}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=2592000` });
}
