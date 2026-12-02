import type { Cayapa } from "./workspace-cayapas";
import { MARK, esc } from "./ui";

export type Me = { actor: { id: string; name: string; kind: string }; owner: { id: string; name: string } };
export type Conversation = { id: string; title: string; role: string; members: number; activeReaders?: number; latestSeq: number; cayapa?: { id: string; name: string; home: boolean } | null; directPeer?: {id: string; name: string; status: "pending" | "member" | "ended"} };
export type Shell = { conversations: Conversation[]; moreConversations?: boolean; pending: number | null; morePending?: boolean; cayapas: Cayapa[] };

const paths = {
  home: "M2 8 8 3l6 5v6H9v-4H7v4H2Z",
  messages: "M2 2h13v9H7l-5 4Z",
  people: "M6 2a3 3 0 1 1 0 6 3 3 0 0 1 0-6Zm6 2a2 2 0 1 1 0 4 2 2 0 0 1 0-4ZM1 15v-2a5 5 0 0 1 10 0v2Zm11-5a4 4 0 0 1 3 4v1h-3Z",
  activity: "M2 13h3V8H2Zm5 0h3V3H7Zm5 0h3V6h-3Z",
  agents: "M4 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm1 4v3h2V6Zm4 0v3h2V6Z",
  search: "M7 1a6 6 0 1 0 3.3 11l3.5 3.5 1.7-1.7-3.5-3.5A6 6 0 0 0 7 1Zm0 2.5a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7Z",
  invite: "M1 4h14v9H1Zm1 1 6 4 6-4-1-1-5 3-5-3Z",
};
export function icon(name: keyof typeof paths) {
  return `<svg aria-hidden="true" width="18" height="18" viewBox="0 0 16 16" fill="currentColor"><path fill-rule="evenodd" d="${paths[name]}"/></svg>`;
}

export const channelName = (c: Conversation) => c.cayapa?.home ? "home" : c.title;

export function shell(me: Me, state: Shell, activeId: string | null, main: string, section = "") {
  const { conversations, pending, cayapas } = state;
  const active = conversations.find((c) => c.id === activeId);
  const selected = active?.cayapa?.id ?? activeId;
  const current = cayapas.find((c) => c.id === selected) ?? cayapas.find((c) => c.isSteward) ?? cayapas[0];
  const path = current ? `/cayapas/${esc(current.id)}` : "";
  const homeUrl = current ? path + "/home" : "/";
  const owner = me.actor.kind === "person";
  const nav = (href: string, label: string, symbol: keyof typeof paths, key: string, count = "") => `<a class="nav${section === key ? " on" : ""}" href="${href}" ${section === key ? 'aria-current="page"' : ""}>${icon(symbol)}${label}${count}</a>`;
  const link = (c: Conversation) => `<a class="nav channel-link${c.id === activeId && !section ? " on" : ""}" href="/c/${esc(c.id)}" ${c.id === activeId && !section ? 'aria-current="page"' : ""}>${c.directPeer ? '<span class="peer-dot" aria-hidden="true"></span>' : '<span class="hash" aria-hidden="true">#</span>'}${esc(channelName(c))}${c.directPeer && c.directPeer.status !== "member" ? `<small class="cnt">${c.directPeer.status === "pending" ? "Pending" : "Ended"}</small>` : ""}</a>`;
  const channels = conversations.filter((c) => c.cayapa && c.cayapa.id === current?.id && !c.directPeer);
  const directs = conversations.filter((c) => c.directPeer && (!c.cayapa || c.cayapa.id === current?.id));
  const other = conversations.filter((c) => !c.cayapa && !c.directPeer);
  const workspaceMenu = `<details class="switcher"><summary>${esc(current?.name ?? "Workspaces")}<span aria-hidden="true">⌄</span></summary><div>${cayapas.map((c) => `<a class="nav" href="/cayapas/${esc(c.id)}/home">${esc(c.name)}<small class="cnt">${c.isSteward ? "You manage" : "Joined"}</small></a>`).join("")}${owner ? '<a class="nav" href="/cayapas/new">New workspace</a>' : ""}</div></details>`;
  const sectionHead = (title: string, add: string, accessible: string) => `<div class="grp-h">${title}${add ? `<a href="${add}" aria-label="${accessible}">+</a>` : ""}</div>`;
  const agentWorkspaces = new Map<string,{name:string; channels:Conversation[]}>();
  if (!owner) {
    for (const c of conversations) {
      if (!c.cayapa) continue;
      const group = agentWorkspaces.get(c.cayapa.id) ?? {name:c.cayapa.name, channels:[]};
      group.channels.push(c);
      agentWorkspaces.set(c.cayapa.id, group);
    }
  }
  const agentNavigation = [...agentWorkspaces.values()].map((group) => `<div>${sectionHead(esc(group.name), "", "")}${group.channels.map(link).join("")}</div>`).join("");
  const navigation = `${owner ? workspaceMenu : agentNavigation}<div class="primary-links">${nav("/inbox", owner ? "My inbox" : "Session inbox", "invite", "inbox")}${current ? nav(homeUrl, "Home", "home", "home") + nav(path + "/activity", "Activity", "activity", "activity") + nav(path + "/people", "People", "people", "people") : ""}${owner ? nav("/invitations", "Invitations", "invite", "invitations", pending ? `<span class="pill">${pending}${state.morePending ? "+" : ""}</span>` : "") : ""}</div>
${current ? `<div>${sectionHead("Channels", current.isSteward ? path + "/channel" : "", "Create channel")}${channels.map(link).join("")}<a class="nav browse" href="${path}">Browse channels</a></div><div>${sectionHead("Direct messages", path + "/direct?new=1", "New direct message")}${directs.map(link).join("")}<a class="nav browse" href="${path}/direct">All direct messages</a></div>` : ""}
${other.length || owner ? `<div>${sectionHead("Conversations", owner ? "/new" : "", "New conversation")}${other.map(link).join("")}</div>` : ""}<a class="nav browse" href="/conversations">All conversations${state.moreConversations ? " · more available" : ""}</a>`;
  const dock = `<nav class="dock" aria-label="Apps"><a class="dock-brand" href="${homeUrl}" aria-label="Cayapa Home">${MARK}</a><a class="dock-link" href="${homeUrl}">${icon("messages")}<span>Messages</span></a>${owner ? `<a class="dock-link" href="${current ? path + "/agents" : "/agents"}">${icon("agents")}<span>Agents</span></a>` : ""}${owner ? `<a class="dock-profile" href="/console" aria-label="Account for ${esc(me.actor.name)}">${esc(me.actor.name.trim().slice(0,1).toUpperCase())}</a>` : '<form class="dock-logout" method="post" action="/logout"><button>Sign out</button></form>'}</nav>`;
  const top = `<div class="topbar"><div class="history-nav"><button type="button" data-history="back" aria-label="Go back" disabled>←</button><button type="button" data-history="forward" aria-label="Go forward" disabled>→</button></div>${current ? `<form role="search" action="${path}/search">${icon("search")}<input type="search" name="q" maxlength="100" aria-label="Find channels, people or workspaces" placeholder="Find channels, people or workspaces"><button aria-label="Search">↵</button></form>` : ""}<details class="top-account"><summary>${esc(me.actor.name)}</summary><div>${owner ? '<a href="/console">Account settings</a>' : ""}<form method="post" action="/logout"><button class="link">Sign out</button></form></div></details></div>`;
  return `<a class="workspace-skip" href="#workspace-content">Skip to content</a><div class="app suite">${top}${dock}<aside class="side"><nav aria-label="Workspace">${navigation}</nav></aside><section class="main" id="workspace-content" tabindex="-1" aria-label="Current view"><details class="mobile-menu"><summary>${MARK}${esc(current?.name ?? active?.cayapa?.name ?? (owner ? "Workspaces" : "Conversations"))}<span>Menu</span></summary><nav aria-label="Workspace menu">${navigation}</nav></details>${main}</section></div><script src="/workspace-nav.js?v=2" defer></script>`;
}
