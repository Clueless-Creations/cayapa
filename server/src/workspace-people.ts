import { type Env, operator } from "./env";
import type { Result } from "./operator";
import { esc, form, redirect } from "./ui";
import type { Cayapa } from "./workspace-cayapas";
import { collectionPage, pageFailure, pageLinks } from "./browser-pages";

type Render = (title: string, body: string, status?: number) => Response;
type Person = { actor: { id: string; name: string; kind: string } };
type Direct = { id: string; cayapa: { id: string } | null; directPeer?: { id: string; name: string; status: string } };

export async function peopleScreen(request: Request, env: Env, url: URL, token: string, home: Cayapa, actorId: string, render: Render) {
  const base = `/cayapas/${home.id}`;
  const op = operator(env);
  const direct = url.pathname === base + "/direct";
  if (request.method === "POST" && direct) {
    const fields = await form(request);
    const opened = await op.call(token, "open_direct", { cayapa: home.id, actor: fields.get("person") }) as Result<{ id: string; review: boolean }>;
    if (opened.ok) return redirect(opened.value.review ? "/invitations" : "/c/" + opened.value.id);
    const status = opened.error.code === "not_found" ? 404 : opened.error.code === "conflict" ? 409 : 503;
    return render("Conversation unavailable", `<h1>Conversation unavailable</h1><p role="alert">${esc(opened.error.message)}</p><a href="${base}/people">Back to people</a>`, status);
  }
  if (request.method !== "GET") return new Response(null, { status: 405 });
  const [members, conversations, requests] = await Promise.all([
    collectionPage<Person>(env, token, "members", url, "peopleCursor", { conversation: home.id }),
    collectionPage<Direct>(env, token, "conversations", url, "conversationsCursor"),
    collectionPage<{direct: number; workspace_id: string; inviter_id: string; invited_by: string}>(env, token, "invitations"),
  ]);
  if (!members.ok || !conversations.ok || !requests.ok) {
    const failure = !members.ok ? pageFailure(members, url, "peopleCursor") : !conversations.ok ? pageFailure(conversations, url, "conversationsCursor") : pageFailure(requests as Exclude<Result, { ok: true }>, url);
    return render("People unavailable", `<h1>Couldn’t load people</h1>${failure.body}`, failure.status);
  }
  const people = members.value.items.filter(m => m.actor.kind === "person");
  const threads = conversations.value.items.filter(c => c.cayapa?.id === home.id && c.directPeer);
  const incoming = requests.value.items.filter(r => r.direct && r.workspace_id === home.id);
  const selected = url.searchParams.get("person");
  if (direct && selected) {
    let recipient = people.find(p => p.actor.id === selected && selected !== actorId);
    if (!recipient && selected !== actorId) {
      const profile = await op.call(token, "member_profile", { actor: selected, conversation: home.id }) as Result<Person>;
      if (profile.ok && profile.value.actor.kind === "person") recipient = profile.value;
    }
    if (!recipient) return render("Person unavailable", `<h1>Person unavailable</h1><a href="${base}/people">Back to people</a>`, 404);
    if (incoming.some(r => r.inviter_id === selected)) return redirect("/invitations");
    const thread = threads.find(c => c.directPeer?.id === selected && c.directPeer.status !== "ended");
    if (thread) return redirect("/c/" + thread.id);
    return render("Direct message", `<h1>Message ${esc(recipient.actor.name)}</h1><p>They can read this conversation’s history when they accept your request.</p>
<form method="post" action="${base}/direct" class="row"><input type="hidden" name="person" value="${esc(selected)}"><button>Start conversation</button><a href="${base}/people">Cancel</a></form>`);
  }
  if (direct && !url.searchParams.has("new")) {
    const inbox = threads.slice().reverse().map(({ id, directPeer }) => {
      const peer = directPeer!;
      const note = peer.status === "ended" ? "Ended" : peer.status === "pending" ? "Request pending" : "";
      return `<a class="entry" href="/c/${esc(id)}"><span>${esc(peer.name)}</span><small>${note}</small></a>`;
    }).join("");
    return render("Direct messages", `<div class="view-title"><h1>Direct messages</h1><a class="btn" href="${base}/direct?new=1">New message</a></div>
<div class="entry-list">${inbox || "<p>No direct messages on this page.</p>"}</div>${pageLinks(url, "conversationsCursor", conversations.value, "conversations")}${incoming.length ? `<h2>Requests</h2>${incoming.map(r => `<a class="entry" href="/invitations">Review request from ${esc(r.invited_by)}</a>`).join("")}` : ""}${requests.value.next ? '<p><a href="/invitations">All invitations and requests</a></p>' : ""}`);
  }
  const rows = people.filter(p => !direct || p.actor.id !== actorId).map(({ actor }) => {
    const thread = threads.find(c => c.directPeer?.id === actor.id && c.directPeer.status !== "ended");
    const href = thread ? "/c/" + thread.id : base + "/direct?person=" + encodeURIComponent(actor.id);
    return `<div class="person-directory-row"><span class="person-initial" aria-hidden="true">${esc(Array.from(actor.name)[0] ?? "")}</span><b>${esc(actor.name)}</b>
${actor.id === actorId ? '<span class="hint">You</span>' : `<a href="${esc(href)}" aria-label="Message ${esc(actor.name)}">Message</a>`}</div>`;
  });
  const title = direct ? "New message" : "People";
  const invites = home.isSteward ? `<a class="btn sec" href="${base}/invite">Invite someone</a>` : "";
  const more = pageLinks(url, "peopleCursor", members.value, "people");
  return render(title, `<div class="view-title"><h1>${title}</h1>${invites}</div>${rows.join("") || "<p>No other people on this page.</p>"}${more}`);
}
