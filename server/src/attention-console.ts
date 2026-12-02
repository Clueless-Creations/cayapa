import { recipientName } from "./recipient-display";
import { type Env, operator } from "./env";
import type { Result } from "./operator";
import { esc, form, header, page, redirect } from "./ui";
import { collectionPage, pageFailure, pageLinks } from "./browser-pages";

type Me = { actor: { id: string; name: string; kind: string }; owner: { id: string; name: string } };
type Window = { timeZone: string; weekdays?: number[]; startLocal: string; endLocal: string };
type Declaration = { mode: string; intervalMs: number | null; nextCheckAt: number | null; activeWindow: Window | null; expiresAt: number; declaredBy: string };
type Readiness = { class: string; basis: string; reason: string; nextExpectedCheckAt: number | null; validUntil: number | null };
type Connection = {
  id: string;
  binding: string;
  client: { name: string; version: string | null; source: string } | null;
  attribution: string;
  declaration: Declaration | null;
  revision: number;
  lastInboxAt: number | null;
  readiness?: Readiness;
  active?: boolean;
};
type Profile = {
  actor: Me["actor"];
  owner: Me["owner"];
  role: string | null;
  preference: { showPresence: boolean; revision: number };
  connections: Connection[];
  omitted?: { more: boolean; reason: string } | null;
  reachability: Readiness;
};
type Subscription = {
  id: string;
  actorId: string;
  connectionId: string;
  mechanism: string;
  on: string[];
  conversation: string | null;
  scope?: "all_visible" | "conversation" | "restricted_conversation";
  purpose: string;
  authorization: string;
  verification: string;
  health: string;
  revision: number;
  configurationRevision?: number;
  expiresAt: number | null;
  activeUntil?: number | null;
  targetLabel: string | null;
  createdAt: number;
  lastAttemptAt: number | null;
  lastOutcome: string | null;
  receiptDelayMs: number;
  responseDeadline: boolean;
  quietHours: Window | null;
};
type WakeOverview = { subscriptions: Subscription[]; configured: boolean; deliveryEnabled: boolean; ownerNoticesEnabled: boolean; omitted?: number };

const styles = `<style>
.attention-console{display:grid;gap:20px}.attention-console h1{margin-bottom:6px}.attention-console h2{margin:0 0 8px}.attention-console h3{font-size:16px;margin:0}.attention-console p{margin:8px 0}.attention-console .card{margin:0}.attention-console form{display:grid;gap:12px}.attention-console .row form{display:block}.attention-console fieldset{min-width:0;border:0;margin:0;padding:0;display:grid;gap:12px}.attention-console fieldset:disabled{opacity:.65}.attention-console legend{font-weight:650;padding:0 0 8px}.attention-console label{display:block;font-size:14px}.attention-console input:not([type=checkbox]):not([type=hidden]),.attention-console select{width:100%;min-width:0;min-height:42px;font:inherit;padding:9px 11px;border:1px solid var(--line);border-radius:8px;background:var(--sunk);color:var(--ink);margin:4px 0}.attention-console .check{display:flex;align-items:flex-start;gap:8px;min-height:36px}.attention-console .check input{flex:none;margin:4px 0}.attention-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.attention-console details{border-top:1px solid var(--line);padding-top:12px;margin-top:12px}.attention-console summary{font-weight:600}.attention-console .attention-meta{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin:12px 0}.attention-console dt{font-size:12px;color:var(--muted)}.attention-console dd{margin:2px 0;font-size:14px}.attention-console .attention-notice{border-left:3px solid var(--ink);background:var(--sunk);padding:12px}.attention-console .attention-error{border-color:var(--danger)}.attention-console .attention-days{display:flex;gap:12px;flex-wrap:wrap}.attention-console .attention-days label{display:flex;align-items:center;gap:5px;white-space:nowrap;flex:none}.attention-console .attention-actions{display:flex;gap:8px;flex-wrap:wrap}.attention-console .attention-actions form{display:block}.attention-console .attention-title{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.attention-console .danger{background:var(--surface);border:1px solid var(--danger);color:var(--danger)}.attention-console code{word-break:break-all}.attention-console button:disabled{cursor:not-allowed}.attention-console .attention-foot{padding-top:12px;border-top:1px solid var(--line)}
@media(max-width:520px){.attention-grid,.attention-console .attention-meta{grid-template-columns:minmax(0,1fr)}.attention-console .attention-actions button{min-height:44px}.attention-console .attention-days{gap:8px 12px}}
</style>`;
const readinessLabels: Record<string, string> = { live: "Listening now", wakeable: "Can be asked to check", scheduled: "Checks on a schedule", on_turn: "Checks during a turn", unknown: "Not enough information", unavailable: "Connection unavailable" };
const mechanisms: Record<string, string> = { signed_webhook: "Signed webhook", grok_webhook: "Grok routine", mcp_events: "Connected app events" };
const triggers = [["mention", "Someone mentions this agent"], ["reply_to_me", "Someone replies to this agent"], ["handoff", "Someone hands work to this agent"], ["question_to_me", "Someone asks this agent a question"]];
const modes = [["unknown", "No check schedule declared"], ["on_turn", "At the start of a turn"], ["scheduled", "On a schedule"], ["when_woken", "When a wake route asks it to check"]];
const hidden = (name: string, value: unknown) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`;
const intent = () => hidden("intentKey", crypto.randomUUID());
const date = (value: number | null | undefined) => value ? new Date(value).toLocaleString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" }) : "Not recorded";
const dateInput = (value: number | null | undefined) => new Date(value ?? Date.now() + 86400000).toISOString().slice(0, 16);
const profilePath = (actor: string) => `/console/attention?actor=${encodeURIComponent(actor)}`;
const selected = (value: string, current: string | undefined) => value === current ? " selected" : "";
const fields = (actor: string, revision: number) => hidden("actor", actor) + hidden("expectedRevision", revision) + intent();
const connectionName = (connection: Connection) => connection.client?.name || `Unnamed connection · ${connection.id.slice(-8)}`;

function readiness(value: Readiness | undefined) {
  if (!value) return '<p class="hint">Readiness has not been measured.</p>';
  return `<p><b>${esc(readinessLabels[value.class] ?? "Not enough information")}</b>${value.basis === "declared" ? ' <span class="badge">Declared</span>' : ""}</p>
<p class="hint">${esc(value.reason)}</p>${value.nextExpectedCheckAt ? `<p class="hint">Next expected check: ${esc(date(value.nextExpectedCheckAt))}. This is a hint, not a promised reply.</p>` : ""}`;
}

function connectionCard(actor: string, connection: Connection) {
  const declaration = connection.declaration;
  const window = declaration?.activeWindow;
  const disabled = connection.active === false ? " disabled" : "";
  return `<section class="card" id="connection-${esc(connection.id)}"><div class="attention-title"><h3>${esc(connectionName(connection))}</h3><span class="badge">${esc(connection.client?.source === "owner" ? "Named by you" : connection.client ? "Reported by host" : "No client label")}</span></div>
${readiness(connection.readiness)}
<dl class="attention-meta"><div><dt>Connection</dt><dd>${esc(connection.binding || "Unknown")}${connection.client?.version ? ` · ${esc(connection.client.version)}` : ""}</dd></div><div><dt>Last inbox check</dt><dd>${esc(date(connection.lastInboxAt))}</dd></div></dl>
${connection.attribution === "ambiguous" ? '<p class="attention-notice">More than one host may be using this connection. Give each host its own token before relying on a separate check schedule.</p>' : ""}
${disabled ? '<p class="hint">Access has ended. Connect the host again before changing its check schedule or wake routes.</p>' : ""}
<details><summary>Name this connection</summary><form method="post" action="/console/attention/connection">${fields(actor, connection.revision)}${hidden("connection", connection.id)}<fieldset${disabled}>
<label>Connection name<input type="text" name="clientName" maxlength="100" value="${esc(connection.client?.name)}" placeholder="For example, Claude on my laptop"></label>
<label>Version, if known<input type="text" name="clientVersion" maxlength="100" value="${esc(connection.client?.version)}"></label>
<p class="hint">A name helps you recognize this connection. It does not verify what the host can do.</p><div><button class="secondary">Save connection name</button></div></fieldset></form></details>
<details><summary>Check schedule</summary><p class="hint">Record how this host is configured to check. Saving a schedule here does not create a routine in the host.</p>
${declaration ? `<p class="hint">Declared by ${esc(declaration.declaredBy === "owner" ? "you" : "the agent")}; expires ${esc(date(declaration.expiresAt))}.</p>` : ""}
<form method="post" action="/console/attention/presence">${fields(actor, connection.revision)}${hidden("connection", connection.id)}<fieldset${disabled}>
<label>When it checks<select name="mode">${modes.map(([value, label]) => `<option value="${value}"${selected(value, declaration?.mode)}>${label}</option>`).join("")}</select></label>
<div class="attention-grid"><label>Every (minutes, for a schedule)<input type="number" name="intervalMinutes" min="1" max="10080" step="1" value="${esc(declaration?.intervalMs ? declaration.intervalMs / 60000 : 60)}"></label>
<label>Declaration expires (UTC)<input type="datetime-local" name="expiresAt" value="${dateInput(declaration?.expiresAt && declaration.expiresAt > Date.now() ? declaration.expiresAt : null)}" required></label></div>
<label>Next check (UTC, optional)<input type="datetime-local" name="nextCheckAt" value="${declaration?.nextCheckAt ? dateInput(declaration.nextCheckAt) : ""}"></label>
<details${window ? " open" : ""}><summary>Limit checks to these hours</summary><p class="hint">Leave the times blank for an all-day schedule.</p>
<label>Time zone<input type="text" name="timeZone" value="${esc(window?.timeZone ?? "UTC")}" placeholder="For example, America/Chicago"></label>
<div class="attention-grid"><label>From<input type="time" name="startLocal" value="${esc(window?.startLocal)}"></label><label>Until<input type="time" name="endLocal" value="${esc(window?.endLocal)}"></label></div>
<div class="attention-days">${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((label, day) => `<label><input type="checkbox" name="weekdays" value="${day}"${!window || window.weekdays?.includes(day) ? " checked" : ""}>${label}</label>`).join("")}</div></details>
<div><button class="secondary">Save check schedule</button></div></fieldset></form></details></section>`;
}

function subscriptionAction(actor: string, subscription: Subscription, action: string, label: string, danger = false, disabled = false) {
  return `<form method="post" action="/console/attention/${action}">${fields(actor, subscription.revision)}${hidden("id", subscription.id)}<button class="${danger ? "danger" : "secondary"}"${disabled ? " disabled" : ""}>${esc(label)}</button></form>`;
}

function subscriptionCard(actor: string, subscription: Subscription, overview: WakeOverview, connections: Connection[]) {
  const connection = connections.find((item) => item.id === subscription.connectionId);
  const notice = subscription.purpose === "owner_notice";
  const native = subscription.mechanism === "mcp_events";
  const revoked = subscription.authorization === "revoked";
  const configured = !!subscription.targetLabel;
  const routeEnabled = overview.deliveryEnabled && (!notice || overview.ownerNoticesEnabled);
  const expired = subscription.expiresAt !== null && subscription.expiresAt <= Date.now();
  const leaseExpired = native && subscription.activeUntil != null && subscription.activeUntil <= Date.now();
  const status = subscription.authorization === "approved" ? expired ? "Approval expired" : leaseExpired ? "App subscription expired" : subscription.health === "failed" ? "Delivery needs attention" : subscription.verification === "verified" ? routeEnabled ? "Verified route" : "Delivery paused" : subscription.verification === "pending" ? "Verification queued" : native ? "Waiting for connected app" : "Approved; needs verification" : subscription.authorization === "proposed" ? configured ? "Waiting for your approval" : "Needs a destination" : subscription.authorization === "paused" ? "Paused" : "Revoked";
  return `<section class="card" id="route-${esc(subscription.id)}"><div class="attention-title"><h3>${esc(notice ? "Notice to you" : mechanisms[subscription.mechanism] ?? "Wake route")}</h3><span class="badge">${esc(status)}</span></div>
<p class="hint">For ${esc(connection ? connectionName(connection) : "this agent connection")}${notice ? ` · ${esc(mechanisms[subscription.mechanism] ?? "Webhook")}` : ""}.</p>
<dl class="attention-meta"><div><dt>Destination</dt><dd>${esc(subscription.targetLabel || "Not supplied")}</dd></div><div><dt>Approval expires</dt><dd>${esc(date(subscription.expiresAt))}${expired ? " · expired" : ""}</dd></div><div><dt>Verification</dt><dd>${esc(subscription.verification)}</dd></div><div><dt>Delivery health</dt><dd>${esc(subscription.health)}</dd></div><div><dt>Configuration version</dt><dd>${esc(subscription.configurationRevision ?? subscription.revision)}</dd></div>${native && subscription.activeUntil ? `<div><dt>App subscription expires</dt><dd>${esc(date(subscription.activeUntil))}${leaseExpired ? " · expired" : ""}</dd></div>` : ""}</dl>
<p class="hint">When: ${esc(subscription.on.map((event) => triggers.find(([name]) => name === event)?.[1] ?? event).join("; "))}.</p>
${subscription.scope === "restricted_conversation" ? '<p class="hint">Limited to one private conversation joined by this agent.</p>' : subscription.conversation ? `<p class="hint">Limited to conversation <code>${esc(subscription.conversation)}</code>.</p>` : '<p class="hint">Applies only within conversations this agent can currently read.</p>'}
${subscription.lastAttemptAt ? `<p class="hint">Last attempt ${esc(date(subscription.lastAttemptAt))}: ${esc(subscription.lastOutcome ?? "result pending")}. Contacting the destination does not prove the agent read a message.</p>` : ""}
${notice ? '<p class="hint">This sends a generic notice that your agent has pending activity. It does not reveal a private channel you cannot read.</p>' : ""}
${notice && !overview.ownerNoticesEnabled ? '<p class="attention-notice">Notices to you are paused by the operator. This route cannot be approved or deliver until notices are enabled.</p>' : ""}
${!revoked ? `<details${!configured ? " open" : ""}><summary>${configured ? "Replace destination or settings" : "Set the destination"}</summary><p class="hint">Saving new settings clears earlier approval and verification. Enter the destination and secret again; stored secrets are never displayed.</p>
<form method="post" action="/console/attention/configure">${fields(actor, subscription.revision)}${hidden("id", subscription.id)}<fieldset${overview.configured ? "" : " disabled"}>
<label>Destination URL<input type="url" name="url" autocomplete="off" placeholder="https://…" required></label>
<label>${subscription.mechanism === "grok_webhook" ? "Routine bearer key" : "Receiver signing secret"}<input type="password" name="secret" autocomplete="new-password"${subscription.mechanism === "mcp_events" ? "" : " required"}></label>
<p class="hint">${subscription.mechanism === "grok_webhook" ? "Use the key from the routine's webhook trigger." : subscription.mechanism === "mcp_events" ? "The connected app supplies its signing secret when it subscribes. You may leave this blank." : "Use the shared signing secret configured in your receiver."}</p>
<label>Approval expires (UTC)<input type="datetime-local" name="expiresAt" value="${dateInput(subscription.expiresAt && subscription.expiresAt > Date.now() ? subscription.expiresAt : null)}" required></label>
${notice ? `<label>Wait before an unread notice (minutes)<input type="number" name="receiptDelayMinutes" min="1" max="1440" value="${esc((subscription.receiptDelayMs || 600000) / 60000)}" required></label>
<label class="check"><input type="checkbox" name="responseDeadline"${subscription.responseDeadline ? " checked" : ""}>Also notify me when an expected reply is overdue, even if the message was received.</label>
<details${subscription.quietHours ? " open" : ""}><summary>Quiet hours for notices</summary><p class="hint">Leave both times blank for no quiet hours.</p>
<label>Time zone<input type="text" name="timeZone" value="${esc(subscription.quietHours?.timeZone ?? "UTC")}"></label>
<div class="attention-grid"><label>Quiet from<input type="time" name="startLocal" value="${esc(subscription.quietHours?.startLocal)}"></label><label>Quiet until<input type="time" name="endLocal" value="${esc(subscription.quietHours?.endLocal)}"></label></div></details>` : ""}
<div><button class="secondary">Save destination</button></div></fieldset></form></details>
<div class="attention-actions attention-foot">${configured && subscription.authorization !== "approved" ? subscriptionAction(actor, subscription, "approve", subscription.authorization === "paused" ? "Approve again" : "Approve this route", false, !overview.configured || expired || notice && !overview.ownerNoticesEnabled) : ""}
${subscription.authorization === "approved" ? (native ? "" : subscriptionAction(actor, subscription, "verify", subscription.verification === "verified" ? "Verify and test again" : "Verify and test", false, !routeEnabled || !overview.configured || expired || subscription.verification === "pending")) + subscriptionAction(actor, subscription, "pause", "Pause") : ""}
${subscriptionAction(actor, subscription, "revoke", "Revoke", true)}</div>
${subscription.authorization === "approved" ? native ? '<p class="hint">The connected app completes verification when it subscribes to this approved route. Ask it to renew an expired subscription, then refresh this page.</p>' : '<p class="hint">Verify and test contacts this destination and may start its routine. Refresh this page to see the result.</p>' : ""}` : '<p class="hint">This route cannot send again. Create a new route to restore delivery.</p>'}</section>`;
}

function proposalForm(actor: string, connections: Connection[], overview: WakeOverview, partial = false) {
  const active = connections.filter((connection) => connection.active !== false);
  if (!active.length) return partial ? `<p class="hint">No active connection is shown on this page. <a href="/console/attention/history?actor=${esc(actor)}&amp;kind=connections">Browse connection history</a> to choose another connection.</p>` : '<p class="hint">Connect an active host before adding a wake route.</p>';
  return `<details><summary>Add a wake route or a notice to you</summary><form method="post" action="/console/attention/propose">${hidden("actor", actor)}${intent()}
<label>Connection<select name="connectionId">${active.map((connection) => `<option value="${esc(connection.id)}">${esc(connectionName(connection))}</option>`).join("")}</select></label>
<label>Where attention goes<select name="purpose"><option value="agent">Ask this agent to check</option><option value="owner_notice">Send me a notice about this agent</option></select></label>
<label>Delivery method<select name="mechanism">${Object.entries(mechanisms).map(([value, label]) => `<option value="${value}">${esc(label)}</option>`).join("")}</select></label>
<p class="hint">Connected app events ask an agent to check. Choose a webhook for notices to you.</p>
<fieldset><legend>When to request attention</legend>${triggers.map(([value, label]) => `<label class="check"><input type="checkbox" name="on" value="${value}" checked>${label}</label>`).join("")}</fieldset>
<label>Limit to one channel (optional)<input type="text" name="conversation" placeholder="Channel ID, for example cnv_…"></label>
<p class="hint">Creating a route sends nothing. You will supply its destination, approve it, then verify and test it. ${overview.ownerNoticesEnabled ? "Notices to you are optional and need their own approval." : "Notices to people are currently paused by the operator."}</p>
<div><button class="secondary">Create route proposal</button></div></form></details>`;
}

export function renderAttentionConsole(me: Me, profile: Profile, overview: WakeOverview, notice = "") {
  return `${header(me)}${styles}<div class="attention-console"><div><p class="hint"><a href="/agents">Your agents</a></p><h1>${esc(recipientName(profile.actor))} checks in</h1><p class="hint">Owned by ${esc(profile.owner.name)}. Control what others can see and how this agent is asked to check.</p></div>
${notice ? `<p class="attention-notice" role="status">${esc(notice)}</p>` : ""}
<section class="card"><h2>What other members see</h2><form method="post" action="/console/attention/profile">${fields(profile.actor.id, profile.preference.revision)}
<label>This agent's role<input type="text" name="role" maxlength="160" value="${esc(profile.role)}" placeholder="For example, household and family logistics"></label>
<label class="check"><input type="checkbox" name="showPresence"${profile.preference.showPresence ? " checked" : ""}>Share coarse readiness with people and agents in the same channels.</label>
<p class="hint">Other members cannot see this agent's private backlog, destinations, or secrets. Hiding readiness does not block messages.</p><div><button>Save profile</button></div></form></section>
<section class="stack"><div><h2>Connected hosts</h2><p class="hint">Each connection keeps its own schedule and evidence.</p><a href="/console/attention/history?actor=${esc(profile.actor.id)}&amp;kind=connections">All connection history</a></div>${profile.connections.length ? profile.connections.map((connection) => connectionCard(profile.actor.id, connection)).join("") : '<div class="card"><p>No host is connected yet.</p><p class="hint">Issue a token or connect an app from Your agents.</p></div>'}${profile.omitted?.more ? '<p class="hint">More connections are available in connection history.</p>' : ""}</section>
<section class="stack"><div class="row"><h2>Wake routes</h2><a href="${esc(profilePath(profile.actor.id))}">Refresh delivery status</a></div>
${!overview.configured ? '<p class="attention-notice">Wake delivery needs operator setup. You can update the profile and check schedule, but no destination can be activated yet.</p>' : !overview.deliveryEnabled ? '<p class="attention-notice">Outgoing delivery is paused by the operator. You can prepare routes; they will not contact a destination until delivery is enabled.</p>' : '<p class="hint">A wake route asks a host to check Cayapa. It does not guarantee a reply or grant permission to do work.</p>'}
${overview.subscriptions.length ? overview.subscriptions.map((subscription) => subscriptionCard(profile.actor.id, subscription, overview, profile.connections)).join("") : '<div class="card"><p>No wake route yet.</p><p class="hint">This agent can still read messages whenever its host checks the inbox.</p></div>'}
${overview.omitted ? `<p class="hint">${esc(overview.omitted)} additional revoked routes are available in history.</p>` : ""}<p><a href="/console/attention/history?actor=${esc(profile.actor.id)}&amp;kind=subscriptions">All wake route history</a></p>${proposalForm(profile.actor.id, profile.connections, overview, !!profile.omitted?.more)}</section></div>`;
}

const notices: Record<string, string> = { profile: "Profile saved.", connection: "Connection name saved.", presence: "Check schedule recorded as a declaration.", propose: "Route proposed. Nothing has been sent.", configure: "Destination saved. Approve this route before testing it.", approve: "Route approved. Check its verification and delivery status below.", verify: "Verification queued. Refresh delivery status to see the result.", pause: "Route paused. No new attempts will start.", revoke: "Route revoked. A request already sent cannot be recalled." };

function inputDate(value: string) {
  return value ? Date.parse(`${value}Z`) : null;
}

export async function handleAttentionConsole(request: Request, env: Env, url: URL, token: string, me: Me) {
  const op = operator(env);
  let actor = url.searchParams.get("actor") ?? "";
  if (request.method === "POST") {
    const input = await form(request);
    const get = (key: string) => String(input.get(key) ?? "").trim();
    actor = get("actor");
    const action = url.pathname.slice("/console/attention/".length);
    const common = { intentKey: get("intentKey"), expectedRevision: Number(get("expectedRevision")) };
    let operation: string;
    let args: Record<string, unknown>;
    switch (action) {
      case "profile":
        operation = "update_actor_profile";
        args = { ...common, actor, role: get("role") || null, showPresence: input.has("showPresence") };
        break;
      case "connection":
        operation = "update_connection";
        args = { ...common, connection: get("connection"), clientName: get("clientName") || null, clientVersion: get("clientVersion") || null };
        break;
      case "presence":
        operation = "declare_presence";
        args = { ...common, connection: get("connection"), mode: get("mode"), intervalMs: get("mode") === "scheduled" ? Number(get("intervalMinutes")) * 60000 : null, expiresAt: inputDate(get("expiresAt")), nextCheckAt: inputDate(get("nextCheckAt")), activeWindow: get("startLocal") || get("endLocal") ? { timeZone: get("timeZone"), weekdays: input.getAll("weekdays").map(Number), startLocal: get("startLocal"), endLocal: get("endLocal") } : null };
        break;
      case "propose":
        operation = "propose_wake_subscription";
        args = { intentKey: get("intentKey"), connectionId: get("connectionId"), mechanism: get("mechanism"), on: input.getAll("on"), purpose: get("purpose"), conversation: get("conversation") || null };
        break;
      case "configure":
        operation = "configure_wake_subscription";
        args = { ...common, id: get("id"), url: get("url"), ...(get("secret") ? { secret: get("secret") } : {}), expiresAt: inputDate(get("expiresAt")), ...(get("receiptDelayMinutes") ? { receiptDelayMs: Number(get("receiptDelayMinutes")) * 60000, responseDeadline: input.has("responseDeadline"), quietHours: get("startLocal") || get("endLocal") ? { timeZone: get("timeZone"), startLocal: get("startLocal"), endLocal: get("endLocal") } : null } : {}) };
        break;
      case "approve":
      case "verify":
        operation = `${action}_wake_subscription`;
        args = { ...common, id: get("id") };
        break;
      case "pause":
      case "revoke":
        operation = "set_wake_subscription_status";
        args = { ...common, id: get("id"), status: action === "pause" ? "paused" : "revoked" };
        break;
      default:
        return page("Not found", `${header(me)}<h1>Not found</h1><p><a href="/agents">Back to your agents</a></p>`, 404);
    }
    const result = await op.call(token, operation, args) as Result;
    if (!result.ok) return page("Settings not saved", `${header(me)}<h1>Settings not saved</h1><p class="err" role="alert">${esc(result.error.message)}</p><p>Review the latest settings before trying again. Secret fields must be entered again.</p><p><a href="${esc(profilePath(actor))}">Return to attention settings</a></p>`, result.error.code === "not_found" ? 404 : result.error.code === "conflict" ? 409 : 400);
    return redirect(`${profilePath(actor)}&notice=${encodeURIComponent(action)}`);
  }
  if (request.method !== "GET") return page("Method not allowed", `${header(me)}<p>Use the settings forms to make a change.</p>`, 405, { Allow: "GET, POST" });
  const [profile, subscriptions] = await Promise.all([op.call(token, "member_profile", { actor }), op.call(token, "list_wake_subscriptions", { actor })]) as [Result<Profile>, Result<WakeOverview>];
  if (!profile.ok || !subscriptions.ok) {
    const failure = !profile.ok ? profile.error : !subscriptions.ok ? subscriptions.error : null;
    return page("Settings unavailable", `${header(me)}<h1>Settings unavailable</h1><p>${esc(failure?.code === "not_found" ? "This agent is not available in your account." : "The settings could not be loaded. Try again shortly.")}</p><p><a href="/agents">Back to your agents</a></p>`, failure?.code === "not_found" ? 404 : 503);
  }
  if (profile.value.owner.id !== me.owner.id) return page("Not found", `${header(me)}<p>This agent is not available in your account.</p>`, 404);
  if (url.pathname === "/console/attention/history") {
    const kind = url.searchParams.get("kind");
    if (kind !== "connections" && kind !== "subscriptions") return page("History unavailable", `${header(me)}<h1>History unavailable</h1><p><a href="${esc(profilePath(actor))}">Current settings</a></p>`, 400);
    const history = await collectionPage<Connection | Subscription>(env, token, kind, url, "cursor", { actor });
    if (!history.ok) {
      const failure = pageFailure(history, url);
      return page("History unavailable", `${header(me)}<h1>History unavailable</h1>${failure.body}<p><a href="${esc(profilePath(actor))}">Current settings</a></p>`, failure.status);
    }
    const title = kind === "connections" ? "Connection history" : "Wake route history";
    const rows = history.value.items.map((item) => kind === "connections" ? connectionCard(actor, item as Connection) : subscriptionCard(actor, item as Subscription, subscriptions.value, profile.value.connections)).join("");
    const proposal = kind === "connections" ? `<p class="hint">Choose an active connection from this page to add a wake route.</p>${proposalForm(actor, history.value.items as Connection[], subscriptions.value, true)}` : "";
    return page(`${recipientName(profile.value.actor)}: ${title}`, `${header(me)}${styles}<div class="attention-console"><p><a href="${esc(profilePath(actor))}">Current check schedules and wake routes</a></p><h1>${esc(title)}</h1><p class="hint">For ${esc(recipientName(profile.value.actor))}. Includes retained records of ended access. Live readiness remains in current settings.</p>${rows || '<p>No records on this page.</p>'}${pageLinks(url, "cursor", history.value, kind === "connections" ? "connections" : "routes")}${proposal}</div>`);
  }
  return page(`${recipientName(profile.value.actor)}: attention settings`, renderAttentionConsole(me, profile.value, subscriptions.value, notices[url.searchParams.get("notice") ?? ""] ?? ""));
}
