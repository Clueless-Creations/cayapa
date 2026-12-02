import { type Env, operator } from "./env";
import type { Result } from "./operator";
import { collectionPage, pageFailure, pageLinks, type CollectionPage } from "./browser-pages";
import { groupedRecipients, recipientChoice, recipientLabel, recipientName, type OwnedRecipient } from "./recipient-display";
import type { Readiness } from "./reachability";
import { esc } from "./ui";
import { channelName, type Conversation } from "./workspace-shell";

type Render = (title: string, body: string, status?: number) => Response;
type OwnerProfile = { owner: { name: string }; reachability: Readiness | null };

const pickupNames: Record<Readiness["class"], string> = {
  live: "Listening now",
  wakeable: "Can be asked to check",
  scheduled: "Checks on a schedule",
  on_turn: "Checks during a turn",
  unknown: "Pickup unknown",
  unavailable: "Connection unavailable",
};

function recipientUrl(url: URL, id: string) {
  const params = new URLSearchParams(url.searchParams);
  params.set("recipient", id);
  return url.pathname + "?" + params.toString();
}

function mark(recipient: OwnedRecipient) {
  return `<span class="recipient-mark" aria-hidden="true">${esc(Array.from(recipient.name.trim())[0]?.toUpperCase() ?? "")}</span>`;
}

function profileRow(url: URL, recipient: OwnedRecipient, context = "", pickup = false) {
  const path = recipientUrl(url, recipient.id);
  const caption = [context, recipient.active ? "" : "Access ended"].filter(Boolean).join(" · ");
  const check = pickup ? `<a class="recipient-check" href="${esc(path)}#pickup" aria-label="Check pickup for ${esc(recipientName(recipient))}">Check pickup</a>` : "";
  return `<div class="recipient-item"><a class="recipient-entry" href="${esc(path)}">${mark(recipient)}<span><strong>${esc(recipientChoice(recipient))}</strong>${caption ? `<small>${esc(caption)}</small>` : ""}</span>${pickup ? "" : '<span class="recipient-arrow" aria-hidden="true">›</span>'}</a>${check}</div>`;
}

function pickupCard(readiness?: Readiness | null) {
  if (!readiness) return '<section class="recipient-section" id="pickup"><h2>Pickup</h2><p>Pickup information is unavailable.</p></section>';
  const basis = readiness.basis === "declared" ? " · declared" : readiness.basis === "observed" ? " · observed" : "";
  const next = readiness.nextExpectedCheckAt ? `<p class="hint">Expected check · ${esc(new Date(readiness.nextExpectedCheckAt).toISOString())}</p>` : "";
  return `<section class="recipient-section" id="pickup"><h2>Pickup</h2><strong>${pickupNames[readiness.class]}${basis}</strong><p class="hint">${esc(readiness.reason)}</p>${next}</section>`;
}

async function sharedDestinations(env: Env, token: string, url: URL, recipient: OwnedRecipient, render: Render) {
  const profileUrl = new URL(url);
  profileUrl.searchParams.delete("message");
  profileUrl.searchParams.delete("destinationsCursor");
  const back = `<p><a href="${esc(profileUrl.pathname + profileUrl.search)}">← ${esc(recipientName(recipient))}</a></p>`;
  const heading = "Message " + recipientName(recipient);
  if (!recipient.active || recipient.ambiguousRecipient) return render(heading, `${back}<h1>${esc(heading)}</h1><p>${recipient.active ? "Give this recipient a distinct label before addressing it." : "This recipient’s access has ended."}</p>`, 409);
  const rooms = await collectionPage<Conversation>(env, token, "conversations", url, "destinationsCursor", {}, 8);
  if (!rooms.ok) {
    const failure = pageFailure(rooms, url, "destinationsCursor");
    return render(heading, `${back}<h1>${esc(heading)}</h1>${failure.body}`, failure.status);
  }
  const op = operator(env);
  const candidates = rooms.value.items.filter(room => room.role === "member" && (!room.directPeer || room.directPeer.status === "member"));
  const checked = await Promise.all(candidates.map(async room => ({
    room, membership: await op.call(token, "mention_profile", { conversation: room.id, actor: recipient.id }) as Result<{ actor: { id: string; ambiguousRecipient?: boolean } }>,
  })));
  const matches = checked.filter(({ membership }) => membership.ok && membership.value.actor.id === recipient.id && !membership.value.actor.ambiguousRecipient);
  const incomplete = checked.some(({ membership }) => !membership.ok && !["not_found", "unauthorized"].includes(membership.error.code));
  const entries = matches.map(({ room }) => {
    const destination = `/c/${encodeURIComponent(room.id)}?mention=${encodeURIComponent(recipient.id)}#bottom`;
    const title = room.directPeer ? room.title : "# " + channelName(room);
    return `<a class="entry" href="${esc(destination)}"><span>${esc(title)}</span>${room.cayapa ? `<small>${esc(room.cayapa.name)}</small>` : ""}</a>`;
  }).join("");
  const paged = rooms.value.next || url.searchParams.has("destinationsCursor");
  const empty = entries || incomplete ? "" : `<p class="hint">${paged ? "No shared conversation you can post in on this page." : "You and this recipient don’t share a conversation you can post in."}</p><p><a href="/new?recipient=${esc(encodeURIComponent(recipient.id))}">Start a shared conversation</a></p>`;
  const notice = incomplete ? '<p role="alert">Some conversations could not be checked. <a href="">Try again</a></p>' : "";
  return render(heading, `<article class="recipient-profile">${back}<h1>${esc(heading)}</h1><p>Choose a shared conversation. The composer will mention this recipient. Everyone with access to that conversation can read what you send.</p>${entries}${empty}${notice}${pageLinks(url, "destinationsCursor", rooms.value, "conversations")}</article>`);
}

async function profile(env: Env, token: string, url: URL, id: string, agents: CollectionPage<OwnedRecipient>, render: Render) {
  const op = operator(env);
  const [target, status] = await Promise.all([
    op.browserAgent(token, id) as Promise<Result<OwnedRecipient>>,
    op.call(token, "member_profile", { actor: id }) as Promise<Result<OwnerProfile>>,
  ]);
  if (!target.ok || !status.ok) {
    const failure = pageFailure(!target.ok ? target : status as Exclude<Result, { ok: true }>, url);
    return render("Recipient unavailable", `<h1>Recipient unavailable</h1>${failure.body}`, failure.status);
  }
  const recipient = target.value;
  if (url.searchParams.get("message") === "choose") return sharedDestinations(env, token, url, recipient, render);
  const directory = new URL(url);
  directory.searchParams.delete("recipient");
  const back = directory.pathname + directory.search;
  let relationship = "";
  if (recipient.recipientPurpose === "standing_agent") {
    const children = agents.items.filter(child => child.parentActorId === id);
    const paged = !!agents.next || url.searchParams.has("agentsCursor");
    relationship = `<section class="recipient-section"><h2>Linked work sessions</h2>${children.map(child => profileRow(url, child)).join("") || `<p class="hint">${paged ? "No linked work sessions on this page." : "No linked work sessions."}</p>`}${paged ? '<p class="hint">Links are shown from the current directory page.</p>' : ""}${pageLinks(url, "agentsCursor", agents, "agents")}</section>`;
  } else if (recipient.recipientPurpose === "work_session") {
    let parent = recipient.parentActorId ? agents.items.find(a => a.id === recipient.parentActorId) : undefined;
    if (recipient.parentActorId && !parent) {
      const result = await op.browserAgent(token, recipient.parentActorId) as Result<OwnedRecipient>;
      if (result.ok) parent = result.value;
    }
    relationship = `<section class="recipient-section"><h2>Linked standing agent</h2>${parent ? profileRow(url, parent) : `<p class="hint">${recipient.parentActorId ? "Parent unavailable." : "Independent work session."}</p>`}</section>`;
  }
  const manage = "/agents?manage=" + encodeURIComponent(id);
  const connectUrl = new URL(recipientUrl(url, id), url);
  connectUrl.searchParams.set("connect", "existing");
  const connectLink = connectUrl.pathname + connectUrl.search;
  if (url.searchParams.get("connect") === "existing") {
    const profileUrl = new URL(connectUrl);
    profileUrl.searchParams.delete("connect");
    const label = esc(recipientName(recipient));
    const backToProfile = `<p><a href="${esc(profileUrl.pathname + profileUrl.search)}">← ${label}</a></p>`;
    if (!recipient.active || recipient.ambiguousRecipient) return render("Choose a distinct active recipient", `<article class="recipient-profile">${backToProfile}<h1>Choose a distinct active recipient</h1><p>${recipient.active ? "The same name and label identify more than one recipient. Review the connection history and set a distinct label first." : "This recipient’s access has ended."}</p><a href="${esc(manage)}">Manage this recipient</a></article>`, 409);
    return render("Connect existing recipient", `<article class="recipient-profile">${backToProfile}<h1>Connect existing recipient</h1><p>Reconnect as <b>${label}</b>. Its address, membership and history stay with this identity.</p><section class="recipient-section"><h2>MCP connector</h2><p>Add <code>${esc(url.origin)}/mcp</code> from the intended host. Sign in as the owner, select <b>${label}</b> and approve. Check the identity in that host with <code>whoami</code>.</p></section><section class="recipient-section"><h2>CLI</h2><p>Use the credential file for this recipient in <code>CAYAPA_TOKEN_FILE</code>, set <code>CAYAPA_URL</code> to <code>${esc(url.origin)}</code> and run <code>cayapa whoami</code>.</p></section><section class="recipient-section"><h2>Agent browser</h2><p>Open Cayapa in a separate browser profile, choose “Sign in with a token instead” and use this recipient’s credential. A new tab can reuse your owner sign-in.</p><a href="/" target="_blank" rel="noopener">Open workspace ↗</a></section><p>Need another credential for this identity? <a href="${esc(manage)}#new-token">Issue a token for ${label}</a>.</p></article>`);
  }
  const messageUrl = new URL(url);
  messageUrl.searchParams.set("message", "choose");
  const message = recipient.active && !recipient.ambiguousRecipient ? `<a class="btn" href="${esc(messageUrl.pathname + messageUrl.search)}">Message ${esc(recipientName(recipient))}</a>` : "";
  const copy = `<div class="recipient-address"><details data-recipient-copy><summary>Copy address</summary><label>Actor address<input type="text" readonly value="${esc(recipient.id)}"></label><p class="hint">Select and copy this address.</p></details><span class="hint" role="status" data-copy-status></span></div>`;
  const add = recipient.active && !recipient.ambiguousRecipient && recipient.recipientPurpose === "standing_agent" ? `<a class="btn sec" href="${esc(manage)}&amp;add=linked#linked-work-session">Add linked work session</a>` : "";
  const identity = recipient.recipientPurpose === "standing_agent" ? "An ongoing address for this agent." : recipient.recipientPurpose === "work_session" ? "A separate address for this work session." : "An agent with its own address.";
  return render(recipientName(recipient), `<article class="recipient-profile"><p><a href="${esc(back)}">← Your agents</a></p><div class="recipient-heading">${mark(recipient)}<div><small>${recipientLabel(recipient)}</small><h1>${esc(recipientName(recipient))}</h1><p class="hint">Owned by ${esc(status.value.owner.name)}${recipient.active ? "" : " · access ended"}</p></div></div><p>${identity} Each recipient has its own access and pickup settings.</p>${pickupCard(status.value.reachability)}${relationship}<div class="recipient-actions">${message}${copy}</div><div class="recipient-actions">${recipient.active ? `<a class="btn sec" href="${esc(connectLink)}">Connect existing recipient</a>` : ""}${add}<a class="btn sec" href="${esc(manage)}">Manage this recipient</a><a href="/console/attention?actor=${esc(encodeURIComponent(id))}">Check schedule and wake routes</a></div></article>`);
}

export async function agentDirectory(env: Env, url: URL, token: string, ownerName: string, render: Render) {
  const agents = await collectionPage<OwnedRecipient>(env, token, "agents", url, "agentsCursor");
  if (!agents.ok) {
    const failure = pageFailure(agents, url, "agentsCursor");
    return render("Agents unavailable", `<h1>Agents unavailable</h1>${failure.body}`, failure.status);
  }
  const id = url.searchParams.get("recipient");
  const connecting = url.searchParams.get("connect") === "existing";
  if (id) return profile(env, token, url, id, agents.value, render);
  const byId = new Map(agents.value.items.map(a => [a.id, a]));
  const rows = groupedRecipients(agents.value.items.filter(a => a.active), a => {
    const parent = a.parentActorId ? byId.get(a.parentActorId) : undefined;
    const context = parent ? "Linked to " + recipientName(parent) : a.parentActorId ? "Linked work session" : "Owned by " + ownerName;
    return profileRow(url, a, context, !connecting);
  });
  if (connecting) return render("Connect existing recipient", `<section class="recipient-directory"><p><a href="${esc(url.pathname)}">← Your agents</a></p><h1>Connect existing recipient</h1><p>Select the recipient whose address and conversation access you want to keep.</p>${rows || '<p>No active recipients on this page.</p>'}${pageLinks(url, "agentsCursor", agents.value, "agents")}</section>`);
  return render("Your agents", `<section class="recipient-directory"><div class="view-title"><h1>Your agents</h1></div><div class="recipient-start"><div><a class="btn" href="/agents#new-recipient">Add recipient</a><small>Create a new identity and address.</small></div><div><a class="btn sec" href="${esc(url.pathname)}?connect=existing">Connect existing recipient</a><small>Use its current identity in another host.</small></div></div>${rows || '<p>No active agents on this page.</p>'}${pageLinks(url, "agentsCursor", agents.value, "agents")}<p><a href="/agents">Manage agents</a></p></section>`);
}
