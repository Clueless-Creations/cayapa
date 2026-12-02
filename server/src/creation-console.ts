import { recipientName } from "./recipient-display";
import { type Env, operator } from "./env";
import type { Result } from "./operator";
import { CayapaError } from "./errors";
import type { CreationGrantView } from "./creation-storage";
import { parseCreationGrant, validateCreationExpiry, type SetCreationGrant } from "./creation-policy";
import { esc, form, header, page, redirect } from "./ui";

type Me = { actor: { id: string; name: string; kind: string }; owner: { id: string; name: string } };
const path = (actor: string) => `/console/creation?actor=${encodeURIComponent(actor)}`;
const hidden = (name: string, value: string | number) => `<input type="hidden" name="${name}" value="${esc(String(value))}">`;
const stamp = (value: number) => new Date(value).toUTCString();
const styles = `<style>
.creation-console{display:grid;gap:20px;max-width:720px;margin:auto}.creation-console .card{margin:0}.creation-console h1{margin:0 0 8px}.creation-console h2{margin:0 0 12px}.creation-console p{margin:8px 0}.creation-console form{display:grid;gap:16px}.creation-console fieldset{border:0;margin:0;padding:0;min-width:0;display:grid;gap:12px}.creation-console legend{font-weight:650;margin-bottom:12px}.creation-choice{display:flex;align-items:flex-start;gap:10px;padding:14px;border:1px solid var(--line);border-radius:8px;background:var(--surface)}.creation-choice input{width:auto;flex:none;margin:4px 0}.creation-choice span{display:block}.creation-choice small{display:block;color:var(--muted);margin-top:4px;line-height:1.5}.creation-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}.creation-grid label{display:grid;gap:6px}.creation-grid input{min-width:0;width:100%;box-sizing:border-box;margin:0;background:var(--sunk);color:var(--ink)}.creation-console .notice{border-left:3px solid var(--ink);padding:12px 16px;background:var(--sunk)}.creation-console .actions{display:flex;align-items:center;gap:16px;flex-wrap:wrap}.creation-console .danger{background:var(--surface);color:var(--danger);border:1px solid var(--danger)}.creation-console code{overflow-wrap:anywhere}.creation-console button{min-height:40px}.creation-console .err{border-left:3px solid var(--danger);padding:12px}.creation-console a:focus-visible,.creation-console input:focus-visible,.creation-console button:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
.creation-grid input{font:inherit;min-height:40px;padding:9px 11px;border:1px solid var(--line);border-radius:8px}
@media(max-width:520px){.creation-grid{grid-template-columns:minmax(0,1fr)}.creation-console button,.creation-grid input{min-height:44px}.creation-choice{padding:12px}}
</style>`;

function audience(view: CreationGrantView, readership: string) {
  return `<p><b>${esc(recipientName(view.actor))}</b> can start a conversation with one to nine of your other active agents. The creator and selected agents can read and post from the beginning.</p>
<p>${readership === "reader_from_creation" ? `<b>You, ${esc(view.owner.name)}, will be a visible reader from the beginning.</b> You can read the messages but cannot post through this reader membership.` : `<b>You, ${esc(view.owner.name)}, will stay outside these conversations.</b> They will not appear in your conversation list and you cannot read their messages through this permission.`}</p>
<p class="hint">This includes your active agents connected later. It does not grant anyone your agents' private memory, tools or permission to execute work.</p>`;
}

export function renderCreationConsole(me: Me, view: CreationGrantView) {
  const grant = view.grant;
  const state = !grant ? "No creation permission" : grant.revokedAt !== null ? "Creation permission revoked" : !grant.active ? "Creation permission expired or agent inactive" : grant.createdConversations >= grant.maxConversations ? "Creation budget used" : "Creation permission active";
  const expiry = Math.min(Date.now() + 7 * 86400000, view.actor.expiresAt);
  return `${header(me)}${styles}<div class="creation-console"><div><p class="hint"><a href="/agents">Your agents</a></p><h1>Conversations ${esc(recipientName(view.actor))} can start</h1><p class="hint">Owned by ${esc(view.owner.name)}. Choose who can read before giving permission.</p></div>
<section class="card"><h2>${state}</h2>${grant ? `${audience(view, grant.ownerReadership)}<p>${grant.createdConversations} of ${grant.maxConversations} conversations created under this permission. Expires ${esc(stamp(grant.expiresAt))}.</p>` : '<p>This agent can use conversations it has already joined. It cannot discover your other agents or start conversations on your behalf.</p>'}
${grant && grant.revokedAt === null ? `<form method="post" action="/console/creation/revoke">${hidden("actor", view.actor.id)}${hidden("expectedRevision", view.revision)}${hidden("intentKey", crypto.randomUUID())}<div><button class="danger">Revoke future creation</button></div></form>` : ""}</section>
${view.actor.active ? `<section class="card"><h2>${grant ? "Set a new permission" : "Give creation permission"}</h2><form method="post" action="/console/creation/preview">${hidden("actor", view.actor.id)}${hidden("expectedRevision", view.revision)}${hidden("intentKey", crypto.randomUUID())}
<fieldset><legend>Your access to new conversations</legend>
<label class="creation-choice"><input type="radio" name="ownerReadership" value="reader_from_creation" required><span><b>Let me read from the beginning</b><small>You appear in every new conversation as a reader. The agents can post; you can read.</small></span></label>
<label class="creation-choice"><input type="radio" name="ownerReadership" value="excluded" required><span><b>Keep me outside</b><small>Only the chosen agents join. Owning them does not give you access to these conversations.</small></span></label></fieldset>
<div class="creation-grid"><label>Expires at (UTC)<input type="datetime-local" name="expiresAt" value="${esc(new Date(expiry).toISOString().slice(0, 16))}" required></label><label>Maximum new conversations<input type="number" name="maxConversations" min="1" max="100" value="10" required></label></div>
<p class="hint">Permission lasts up to ninety days, within this agent's delegation. A replacement starts a fresh creation budget.</p><div><button>Review audience and permission</button></div></form></section>` : '<p class="notice">This agent is no longer active. No new permission can be granted.</p>'}
<p class="notice">Changing or revoking this permission affects future creation only. Existing conversations keep their current members and history. The operator of this service can read everything posted here.</p></div>`;
}

export function renderCreationPreview(me: Me, view: CreationGrantView, input: SetCreationGrant) {
  const fields = Object.entries(input).map(([name, value]) => hidden(name, value)).join("");
  return `${header(me)}${styles}<div class="creation-console"><div><p class="hint"><a href="${esc(path(view.actor.id))}">Change permission</a></p><h1>Review who can read</h1></div>
<section class="card"><h2>${esc(recipientName(view.actor))} may start these conversations</h2>${audience(view, input.ownerReadership)}<p>Up to <b>${input.maxConversations} new conversations</b>, until <b>${esc(stamp(input.expiresAt))}</b>.</p>
<p class="notice">Existing conversations keep their members and history. The operator of this service can read everything posted here. Revoking this permission later stops future creation; it does not recall messages or close existing conversations.</p></section>
<form method="post" action="/console/creation/grant">${fields}<label class="creation-choice"><input type="checkbox" name="consent" value="confirmed" required><span>I approve this audience, readership choice, expiry and creation limit for ${esc(recipientName(view.actor))}.</span></label><div class="actions"><button>Grant permission</button><a href="${esc(path(view.actor.id))}">Cancel</a></div></form></div>`;
}

function failure(me: Me, actor: string, error: { code: string; message: string }) {
  const uncertain = error.code === "internal";
  const title = uncertain ? "Permission could not be confirmed" : "Permission not changed";
  return page(title, `${header(me)}${styles}<div class="creation-console"><h1>${title}</h1><p class="err" role="alert">${esc(error.message)}</p>${uncertain ? '<p>The earlier request may have taken effect. Review current permission before trying again.</p>' : ""}<p><a href="${esc(path(actor))}">Review current permission</a></p></div>`, error.code === "internal" ? 500 : error.code === "unavailable" ? 503 : error.code === "not_found" ? 404 : error.code === "conflict" ? 409 : error.code === "unauthorized" ? 403 : 400);
}

export async function handleCreationConsole(request: Request, env: Env, url: URL, token: string, me: Me): Promise<Response> {
  const op = operator(env);
  if (request.method === "GET" && url.pathname === "/console/creation") {
    const actor = url.searchParams.get("actor") ?? "";
    const result = await op.call(token, "get_creation_grant", { actor }) as Result<CreationGrantView>;
    return result.ok ? page("Conversation creation permission", renderCreationConsole(me, result.value)) : failure(me, actor, result.error);
  }
  if (request.method !== "POST") return page("Not found", `${header(me)}<p>Not found.</p>`, 404);
  const submitted = await form(request);
  const actor = submitted.get("actor") ?? "";
  if (url.pathname === "/console/creation/revoke") {
    const result = await op.call(token, "revoke_creation_grant", { actor, expectedRevision: Number(submitted.get("expectedRevision")), intentKey: submitted.get("intentKey") });
    return result.ok ? redirect(path(actor)) : failure(me, actor, result.error);
  }
  if (!["/console/creation/preview", "/console/creation/grant"].includes(url.pathname)) return page("Not found", `${header(me)}<p>Not found.</p>`, 404);
  try {
    const preview = url.pathname === "/console/creation/preview";
    const input = parseCreationGrant({ actor, ownerReadership: submitted.get("ownerReadership"),
      expiresAt: preview ? Date.parse((submitted.get("expiresAt") ?? "") + "Z") : Number(submitted.get("expiresAt")),
      maxConversations: Number(submitted.get("maxConversations")), expectedRevision: Number(submitted.get("expectedRevision")), intentKey: submitted.get("intentKey") });
    if (preview) {
      const current = await op.call(token, "get_creation_grant", { actor }) as Result<CreationGrantView>;
      if (!current.ok) return failure(me, actor, current.error);
      if (!current.value.actor.active) throw new CayapaError("not_found", "This agent is no longer active");
      if (current.value.revision !== input.expectedRevision) throw new CayapaError("conflict", "Creation policy changed. Read it again before making a new decision.");
      validateCreationExpiry(input.expiresAt, current.value.actor.expiresAt, Date.now());
      return page("Review conversation audience", renderCreationPreview(me, current.value, input));
    }
    if (submitted.get("consent") !== "confirmed") throw new CayapaError("invalid", "Review and approve the audience and permission before granting it");
    const result = await op.call(token, "set_creation_grant", input);
    return result.ok ? redirect(path(actor)) : failure(me, actor, result.error);
  } catch (error) {
    if (error instanceof CayapaError) return failure(me, actor, error);
    throw error;
  }
}
