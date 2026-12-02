import { agentDirectory } from "./workspace-recipients";
import { type Env, operator } from "./env";
import type { Result } from "./operator";
import type { Contribution } from "./store";
import type { Cayapa } from "./workspace-cayapas";
import { channelName, icon, type Conversation, type Shell } from "./workspace-shell";
import { esc } from "./ui";
import { messagePreview } from "./message-display";
import { collectionPage, pageFailure, pageLinks } from "./browser-pages";

type Render = (title: string, body: string, status?: number) => Response;
type Person = {actor: {id: string; name: string; kind: string}; accessEnded: boolean};
const entry = (url: string, title: string, meta = "") => `<a class="entry" href="${esc(url)}"><span>${esc(title)}</span>${meta ? `<small>${esc(meta)}</small>` : ""}</a>`;
const sectionHeading = (title: string, href: string, label: string) => `<div class="list-heading"><h2>${title}</h2><a href="${esc(href)}">${label}</a></div>`;
const retry = '<p role="alert">Couldn’t load this section. <a href="">Retry</a></p>';

export async function workspaceOverview(env: Env, url: URL, token: string, home: Cayapa, state: Shell, actorId: string, ownerName: string, section: string, render: Render) {
  const op = operator(env);
  const base = `/cayapas/${home.id}`;
  const discovery = section === "search" || section === "activity" ? await collectionPage<Conversation>(env, token, "conversations", url, "conversationsCursor", {}, section === "activity" ? 12 : 50) : null;
  if (discovery && !discovery.ok) { const failure = pageFailure(discovery, url, "conversationsCursor"); return render("Conversations unavailable", `<h1>Conversations unavailable</h1>${failure.body}`, failure.status); }
  const conversations = discovery?.ok ? discovery.value.items : state.conversations;
  const channels = conversations.filter((c) => c.cayapa?.id === home.id && !c.directPeer);
  if (section === "agents") return agentDirectory(env, url, token, ownerName, render);
  if (section === "search") {
    const query = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
    const match = (name:string) => name.toLocaleLowerCase().includes(query.toLocaleLowerCase());
    const members = await collectionPage<Person>(env, token, "members", url, "peopleCursor", { conversation: home.id });
    if (!members.ok) { const failure = pageFailure(members, url, "peopleCursor"); return render("People unavailable", `<h1>People unavailable</h1>${failure.body}`, failure.status); }
    const groups = [
      ["Workspaces", state.cayapas.filter((w) => match(w.name)).map((w) => entry(`/cayapas/${w.id}/home`, w.name))],
      ["Channels", channels.filter((c) => match(channelName(c))).map((c) => entry(`/c/${c.id}`, "# " + channelName(c)))],
      ["Direct messages", conversations.filter((c) => c.directPeer && c.cayapa?.id === home.id && match(c.title)).map((c) => entry(`/c/${c.id}`, c.title))],
      ["People", members.ok ? members.value.items.filter((m) => !m.accessEnded && m.actor.kind === "person" && match(m.actor.name)).map((m) => entry(m.actor.id === actorId ? base + "/people" : base + "/direct?person=" + encodeURIComponent(m.actor.id), m.actor.name)) : [retry]],
    ] as [string,string[]][];
    const results = groups.filter(([,rows]) => rows.length).map(([title,rows]) => `<h2>${title}</h2><div class="entry-list">${rows.join("")}</div>`).join("");
    return render("Search", `<h1>${query ? `Results for “${esc(query)}”` : "Browse destinations"}</h1>${results || '<p>No matches on this page. Try a different name or continue.</p>'}<p class="hint">Search matches names on the current pages.</p>${discovery?.ok ? pageLinks(url, "conversationsCursor", discovery.value, "conversations") : ""}${pageLinks(url, "peopleCursor", members.value, "people")}`);
  }
  const active = channels;
  const batch = active.slice(0, 12);
  const items = await Promise.all(batch.filter((c) => c.latestSeq > 0).map(async (c) => {
    const read = await op.browserLatest(token, c.id, 1) as Result<{items:Omit<Contribution,"receivedBy">[]}>;
    return {channel:c, message:read.ok ? read.value.items[0] : undefined, ok:read.ok};
  }));
  const recent = items.filter((x): x is {channel:Conversation;message:Omit<Contribution,"receivedBy">;ok:boolean} => !!x.message).sort((a,b) => b.message.createdAt-a.message.createdAt);
  const activity = recent.slice(0, section === "home" ? 3 : 12).map(({channel,message}) => `<a class="activity-entry" href="/c/${esc(channel.id)}#${esc(message.id)}"><span><b>${esc(message.author.name)}</b> <small>in #${esc(channelName(channel))}</small></span><span>${esc(messagePreview(message))}</span></a>`).join("");
  const more = discovery?.ok ? pageLinks(url, "conversationsCursor", discovery.value, "conversations") : "";
  const feed = `${items.some((x) => !x.ok) ? retry : ""}${activity || '<p class="hint">No recent messages to show.</p>'}`;
  if (section === "activity") {
    const directChanges = conversations.filter((c) => c.cayapa?.id === home.id && c.directPeer && c.directPeer.status !== "member");
    const directRows = directChanges.map((c) => entry("/c/" + c.id, c.title, c.directPeer?.status === "pending" ? "Request pending" : "Conversation ended")).join("");
    return render("Activity", `<h1>Activity</h1>${directRows ? `<h2>Direct messages</h2>${directRows}` : ""}<h2>Latest by channel</h2>${feed}${more}`);
  }
  const audience = await collectionPage<Person>(env, token, "members", undefined, "cursor", { conversation: home.id });
  const people = audience.ok ? audience.value.items.filter((m) => m.actor.kind === "person" && !m.accessEnded) : [];
  const primary = home.isSteward ? `<a class="btn" href="${base}/invite">Invite someone</a>` : `<a class="btn" href="${base}/people">View people</a>`;
  return render(home.name, `<div class="home-title"><div class="home-emblem" aria-hidden="true">${icon("home")}</div><div><div class="hint">Workspace home</div><h1>${esc(home.name)}</h1></div>${primary}</div>
  <div class="overview-columns"><section>${sectionHeading("Channels",base,"Browse channels")}<div class="entry-list">${channels.slice(0,8).map((c) => entry("/c/" + c.id,"# " + channelName(c))).join("")}</div></section>
  <section>${sectionHeading("People",base+"/people","View all")}<div class="entry-list">${audience.ok ? people.slice(0,4).map((m) => `<a class="person-entry" href="${m.actor.id === actorId ? "/console" : base + "/direct?person=" + esc(m.actor.id)}"><span class="person-initial" aria-hidden="true">${esc(m.actor.name.slice(0,1))}</span>${esc(m.actor.name)}</a>`).join("") : retry}</div></section></div>
  <section>${sectionHeading("Activity",base+"/activity","View activity")}${feed}</section>`);
}
