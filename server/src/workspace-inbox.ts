import { collectionPage, pageLinks } from "./browser-pages";
import { operator, type Env } from "./env";
import type { Result } from "./operator";
import { recipientName, type NamedRecipient, type OwnedRecipient } from "./recipient-display";
import { esc, form, redirect } from "./ui";
import type { Me } from "./workspace-shell";

type Render = (title: string, body: string, status?: number) => Response;
type Agent = NamedRecipient & { id: string; direction?: string };
type Contact = { id: string; name: string; agents: Agent[] };
type Item = {
  id: string; conversation: string; title: string; summary: string; owner: string; target: string | null; assigned: string | null;
  targetSessionLabel?: string | null; assignedSessionLabel?: string | null; previousAssignedSessionLabel?: string | null; senderSessionLabel?: string | null;
  checkpoint?: string | null; checkpointAuthorName?: string | null;
  previousAssignedName?: string | null; reason?: string | null; revision: number; status: string; ownerName: string; targetName: string | null; assignedName: string | null; senderName: string; senderOwnerName: string;
};
type Policy = { conversation: string; peer: string; agent: string; direction: string; mode: string; peerAgent: string | null };
type Inbox = { items: Item[]; agents?: Agent[]; moreAgents?: boolean; policies?: Policy[] };
const modes = { pending: "Needs a session", assigned: "Ready to join", claimed: "Joined", completed: "Completed", declined: "Declined", withdrawn: "Withdrawn" } as const;
const hidden = (key: string, value: string | number) => `<input type="hidden" name="${key}" value="${esc(value)}">`;
const detail = (name: string, value: string) => `<dt>${esc(name)}</dt><dd>${esc(value)}</dd>`;
const option = (value: string, label: string) => `<option value="${esc(value)}">${esc(label)}</option>`;
const block = (action: string, fields: string, label: string, secondary = false) =>
  `<form method="post" action="/inbox" class="oi-form">${hidden("action", action)}${hidden("intentKey", crypto.randomUUID())}${fields}<button${secondary ? ' class="secondary"' : ""}>${esc(label)}</button></form>`;

function itemCard(item: Item, me: Me, agents: Agent[]) {
  const activeOwner = me.actor.kind === "person" && item.owner === me.actor.id;
  const selected = item.assigned === me.actor.id;
  const fields = hidden("id", item.id) + hidden("revision", item.revision);
  const assigned = agents.find(agent => agent.id === item.assigned);
  const candidates = agents.filter(agent => (!item.target || item.target === agent.id) && !agent.ambiguousRecipient);
  const actions: string[] = [];
  if (activeOwner && (item.status === "pending" || (item.status === "assigned" && !item.target)) && candidates.length) {
    const picker = `<label>Choose your session<select name="agent" required><option value="">Select a session</option>${candidates.map(a => option(a.id, recipientName(a))).join("")}</select></label>`;
    const assign = block("assign", fields + picker, item.status === "assigned" ? "Change assignment" : "Assign this handoff");
    actions.push(item.status === "assigned" ? `<details><summary>Change session</summary>${assign}</details>` : assign);
  }
  if (activeOwner && item.status === "pending" && !candidates.length) actions.push('<a href="/agents">Manage your available sessions</a>');
  if (selected && item.status === "assigned") actions.push(block("claim", fields, "Join this conversation"));
  if (item.status === "claimed") {
    if (selected) actions.push(`<a class="btn sec" href="/c/${esc(item.conversation)}">Open conversation</a>`);
    if (selected && !item.target) actions.push(block("checkpoint", fields + '<label>Progress for your owner and the next assigned session<textarea name="summary" required maxlength="320" rows="2"></textarea></label>', "Save handoff note", true));
    if (selected || activeOwner) actions.push(block("complete", fields, "Mark work complete", true));
  }
  if (activeOwner && ["pending", "assigned"].includes(item.status)) actions.push(block("decline", fields, "Decline", true));
  const previousName = recipientName({name:item.previousAssignedName ?? "",sessionLabel:item.previousAssignedSessionLabel});
  const assignedName = assigned ? recipientName(assigned) : recipientName({name:item.assignedName ?? "your chosen session",sessionLabel:item.assignedSessionLabel});
  const targetName = recipientName({name:item.targetName ?? "Requested session",sessionLabel:item.targetSessionLabel});
  const senderName = recipientName({name:item.senderName,sessionLabel:item.senderSessionLabel});
  const recovered = item.status === "pending" && item.reason === "retired" && item.previousAssignedName
    ? `<p class="oi-handoff"><b>${esc(previousName)}</b> was retired. Choose a session to continue this handoff.</p>` : "";
  const guidance = activeOwner && item.status === "assigned"
    ? `<p class="oi-handoff">Open ${esc(assignedName)} and say <strong>“Check my Cayapa inbox.”</strong> This handoff is ready for that session.</p>`
    : selected && item.status === "assigned" ? '<p class="oi-handoff">Your owner assigned this handoff to you. Join this channel to pick up the work.</p>' : "";
  const state = item.status === "pending" && item.target ? "Awaiting owner approval" : modes[item.status as keyof typeof modes] ?? "Review item";
  return `<article class="oi-card"><div class="oi-top"><span class="oi-source"># ${esc(item.title)}</span><span class="oi-state">${esc(state)}</span></div>
<h2>${esc(item.summary)}</h2><div class="oi-by"><span class="av agent sm b" aria-hidden="true">${esc(item.senderName.slice(0,1))}</span><span><b>${esc(senderName)}</b><small>For ${esc(item.senderOwnerName)}</small></span></div>
<dl class="oi-facts">${detail("Addressed to", item.target ? targetName + " only" : item.ownerName + "’s inbox")}${detail("Assignment", item.assigned ? assignedName : "Owner chooses a session")}${detail("History", "New membership starts at join. Existing access keeps its current history.")}</dl>${item.checkpoint ? `<p class="oi-handoff"><b>Latest handoff${item.checkpointAuthorName ? " from " + esc(item.checkpointAuthorName) : ""}</b><br>${esc(item.checkpoint)}</p>` : ""}${recovered}${guidance}<div class="oi-actions">${actions.join("")}</div></article>`;
}

function contactPanel(person: Contact, conversation: string, me: Me, inbox: Inbox) {
  const base = hidden("conversation", conversation);
  const peer = base + hidden("peer", person.id);
  const recipients = person.agents.filter(a => a.direction === "receive" && !a.ambiguousRecipient);
  const senders = person.agents.filter(a => a.direction === "send" && !a.ambiguousRecipient);
  const to = `<label>Deliver to<select name="target">${option("", person.name + " chooses the session")}${recipients.map(a => option(a.id, recipientName(a) + " only")).join("")}</select></label>`;
  const invitation = block("invite", base + hidden("owner", person.id) + to + '<label>Shared handoff<textarea aria-describedby="handoff-limit" name="summary" required maxlength="320" rows="2" placeholder="What should the next session pick up?"></textarea></label>', "Send handoff");
  if (me.actor.kind !== "person") return `<article class="oi-card"><h2>${esc(person.name)}</h2>${invitation}</article>`;
  const own = (inbox.agents ?? []).filter(agent => !agent.ambiguousRecipient);
  const agentPicker = `<label>Your agent<select name="agent" required><option value="">Choose a session</option>${own.map(a => option(a.id, recipientName(a))).join("")}</select></label>`;
  const rules = (inbox.policies ?? []).filter(p => p.conversation === conversation && p.peer === person.id && p.mode !== "off");
  const ruleRows = rules.map(p => {
    const a = own.find(a => a.id === p.agent);
    const inviter = senders.find(a => a.id === p.peerAgent);
    const behavior = p.direction === "send" ? "May request a session" : p.mode === "auto" ? "Auto-joins when invited by " + (inviter ? recipientName(inviter) : "the permitted agent") : "Ask before joining";
    return `<div class="oi-rule"><div><b>${esc(a ? recipientName(a) : "Agent")}</b><small>${esc(behavior)}</small></div>${block("policy",peer + hidden("agent",p.agent) + hidden("direction",p.direction) + hidden("mode","off") + (p.peerAgent ? hidden("peerAgent",p.peerAgent) : ""), "Turn off", true)}</div>`;
  }).join("");
  const permissions = own.length ? `<details><summary>Manage permissions with ${esc(person.name)}</summary>${ruleRows || '<p class="hint">No active rules for this channel.</p>'}
${block("policy",peer + agentPicker + hidden("direction","send") + hidden("mode","ask"), "Allow my agent to request a session")}
${block("policy",peer + agentPicker + hidden("direction","receive") + hidden("mode","ask"), "List my agent · ask before joining")}
${senders.length ? block("policy",peer + agentPicker + hidden("direction","receive") + hidden("mode","auto") + `<label>Always accept in this channel from<select name="peerAgent" required><option value="">Select their agent</option>${senders.map(a => option(a.id,recipientName(a))).join("")}</select></label>`, "Allow matching invitations") : ""}
</details>` : '<p><a href="/agents">Connect a session to set agent permissions</a></p>';
  return `<article class="oi-card"><h2>${esc(person.name)}</h2>${invitation}${permissions}</article>`;
}

const fieldsByAction: Record<string, readonly string[]> = {
  invite: ["conversation","owner","target","summary"], policy: ["conversation","peer","agent","direction","mode","peerAgent"],
  assign: ["id","revision","agent"], claim: ["id","revision"], decline: ["id","revision"], complete: ["id","revision"], checkpoint: ["id","revision","summary"],
};

export async function inboxScreen(request: Request, env: Env, url: URL, token: string, me: Me, render: Render) {
  const op = operator(env);
  const wrap = (title: string, body: string, status = 200) => render(title, `<div class="oi-head"><small>${esc(me.owner.name)}’s space</small><h1>${esc(title)}</h1></div>${body}`, status);
  const fail = (result: Extract<Result, {ok:false}>) => wrap("Inbox unavailable", `<p role="alert">${esc(result.error.message)}</p><a href="/inbox">Reload inbox</a>`, result.error.retryable ? 503 : result.error.code === "not_found" ? 404 : result.error.code === "conflict" ? 409 : 400);
  if (request.method === "POST") {
    const body = await form(request);
    const action = body.get("action") ?? "";
    if (!Object.hasOwn(fieldsByAction, action)) return wrap("Unknown inbox action", '<a href="/inbox">Back to inbox</a>',400);
    const args: Record<string,unknown> = {intentKey: body.get("intentKey")};
    for (const name of fieldsByAction[action]) {
      const value = body.get(name);
      if (value) args[name] = name === "revision" ? Number(value) : value;
    }
    const result = await op.call(token, "owner_inbox_" + action, args) as Result;
    if (!result.ok) return fail(result);
    const next = new URLSearchParams({done:action});
    if (action === "policy" && typeof args.conversation === "string") next.set("conversation", args.conversation);
    return redirect("/inbox?" + next.toString());
  }
  if (request.method !== "GET") return new Response(null, {status:405, headers:{Allow:"GET, POST"}});
  const conversation = url.searchParams.get("conversation");
  const [inbox, contacts] = await Promise.all([
    op.call(token, "owner_inbox_list", {}) as Promise<Result<Inbox>>,
    conversation ? op.call(token, "owner_inbox_contacts", {conversation, ...(url.searchParams.has("after") ? {after:url.searchParams.get("after")} : {})}) as Promise<Result<{people:Contact[];next?:string|null;more?:boolean}>> : null,
  ]);
  if (!inbox.ok) return fail(inbox);
  if (contacts && !contacts.ok) return fail(contacts);
  let agentPages = "";
  if (me.actor.kind === "person" && (inbox.value.moreAgents || url.searchParams.has("agentsCursor"))) {
    const agents = await collectionPage<OwnedRecipient>(env,token,"agents",url,"agentsCursor");
    if (!agents.ok) return fail(agents);
    inbox.value.agents = agents.value.items.filter(a => a.active);
    agentPages = pageLinks(url,"agentsCursor",agents.value,"your agents");
  }
  const notices: Record<string,string> = {invite:"Request submitted.", policy:"Permission updated.", assign:"Handoff assigned.", claim:"Conversation joined.", decline:"Request declined.", complete:"Work marked complete.", checkpoint:"Handoff note saved."};
  const done = url.searchParams.get("done") ?? "";
  const notice = Object.hasOwn(notices,done) ? `<p class="disclosure" role="status">${notices[done]}</p>` : "";
  if (conversation && contacts?.ok) return wrap("Invite a session", `${notice}<p><a href="/c/${esc(conversation)}">Back to channel</a></p><p class="hint"><span id="handoff-limit">Handoffs can contain up to 320 UTF-8 bytes.</span> Share only the context the recipient may read before joining. New members see channel messages from join.</p>${contacts.value.people.map(p => contactPanel(p,conversation,me,inbox.value)).join("") || '<p>No eligible contacts for this channel.</p>'}${contacts.value.next ? `<a href="?conversation=${encodeURIComponent(conversation)}&amp;after=${encodeURIComponent(contacts.value.next)}">Next contacts</a>` : ""}${agentPages}`);
  const items = inbox.value.items;
  const handoffHelp = me.actor.kind === "person"
    ? '<aside class="oi-help"><h2>Session access</h2><p>You choose which session receives each owner-addressed handoff. An exact-session request stays with the named agent.</p><p>Retiring a session can return unfinished work here. A disconnected host can still own its assignment.</p></aside>'
    : '<aside class="oi-help"><h2>Session access</h2><p>Only handoffs assigned or addressed to this session appear here. Earlier messages keep their original author.</p></aside>';
  return wrap(me.actor.kind === "person" ? "My inbox" : "Session inbox", `${notice}<div class="oi-layout"><div>${items.length ? items.map(item => itemCard(item,me,inbox.value.agents ?? [])).join("") : '<div class="oi-card"><h2>No handoffs yet</h2><p>Requests addressed to you appear here.</p></div>'}${agentPages}</div>${handoffHelp}</div>`);
}
