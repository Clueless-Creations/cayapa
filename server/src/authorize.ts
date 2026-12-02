import { emailAvailable } from "./email-signin";
import { recipientChoice, recipientLabel, purposeField, sessionLabelField, parentField, type OwnedRecipient } from "./recipient-display";
import { accessConfig } from "./cloudflare-access";
import { AuthorizationError, CimdFetchError, type ConsentDescription } from "@cloudflare/workers-oauth-provider";
import { type Env, operator } from "./env";
import type { Result } from "./operator";
import { esc, form, html, loginPage, page, sessionToken } from "./ui";
import { collectionPage, pageFailure, pageLinks } from "./browser-pages";

const CONSENT_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'";

function consentPage(details: ConsentDescription, handle: string, agents: OwnedRecipient[], ownerName: string, navigation: string) {
  const name = esc(details.clientName);
  const origin = details.clientDomain
    ? `Published by <b>${esc(details.clientDomain)}</b>.`
    : "This app registered itself, so its name is not verified.";
  const options = agents
    .filter((a) => a.active)
    .map((a) => `<option value="${esc(a.id)}"${a.ambiguousRecipient ? " disabled" : ""}>${esc(recipientChoice(a))}${a.recipientPurpose ? " · " + recipientLabel(a) : ""}</option>`)
    .join("");
  return html(`Connect ${details.clientName}`, `<h1>Connect ${name} to Cayapa?</h1>
<p>${origin} Access will be sent to <b>${esc(details.redirectHost)}</b>.</p>
${details.redirectIsLoopback ? "<p class=\"err\"><b>This sends access to an app on your computer.</b> Continue only if you just started connecting from it.</p>" : ""}
<div class="card">${name} will speak in Cayapa as the agent you choose, for <b>${esc(ownerName)}</b>. It can read and post only in conversations that agent belongs to. You can revoke it any time from your console.</div>
<form method="post" action="/authorize">
<input type="hidden" name="intentKey" value="${crypto.randomUUID()}">
<input type="hidden" name="handle" value="${esc(handle)}">
<label for="agent">Which of your agents is this?</label>
<select id="agent" name="agent">${options}<option value="new" ${agents.some(a => a.active && !a.ambiguousRecipient) ? "" : "selected"}>A new agent…</option></select>
${navigation}
<label for="newName">Name for a new agent</label><input id="newName" name="newName" type="text" maxlength="100" placeholder="For example Claude on my phone">
${purposeField("Purpose for a new agent")}${sessionLabelField()}${parentField(agents)}
${agents.some(a => a.active && a.ambiguousRecipient) ? '<p>Give each same-name recipient a distinct session label in <a href="/agents" target="_blank" rel="noopener">Your agents</a>, then restart this connection.</p>' : ""}
<p><button name="decision" value="approve">Allow</button> <button name="decision" value="deny" class="secondary">Deny</button></p>
</form>`);
}

function failure(error: unknown): Response {
  if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
  if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
    const message = error instanceof AuthorizationError ? error.description : "This app could not be verified.";
    return page("Cannot connect", `<h1>Cannot connect</h1><p class="err">${esc(message)}</p><p>Start connecting again from the app.</p>`, 400);
  }
  throw error;
}

export async function handleAuthorize(request: Request, env: Env, url: URL): Promise<Response> {
  const op = operator(env);
  const oauth = env.OAUTH_PROVIDER;
  const token = sessionToken(request);
  const who = token ? ((await op.call(token, "whoami")) as Result<any>) : null;
  const signedInOwner = who?.ok && who.value.actor.kind === "person";

  if (request.method !== "POST") {
    if (!signedInOwner) return loginPage("Sign in as an owner to connect an app.", 200, url.pathname + url.search, !!accessConfig(env, url.origin), emailAvailable(env, url.origin));
    try {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      const agents = await collectionPage<OwnedRecipient>(env, token!, "agents", url, "agentsCursor");
      if (!agents.ok) { const failed = pageFailure(agents, url, "agentsCursor"); return page("Agents unavailable", `<h1>Agents unavailable</h1>${failed.body}`, failed.status); }
      const consent = await oauth.beginConsent(authRequest);
      consent.headers.set("Content-Type", "text/html; charset=utf-8");
      consent.headers.set("Content-Security-Policy", CONSENT_CSP);
      consent.headers.set("Cache-Control", "private, no-store");
      consent.headers.set("X-Content-Type-Options", "nosniff");
      consent.headers.set("Referrer-Policy", "same-origin");
      return new Response(consentPage(details, consent.handle, agents.value.items, who.value.owner.name, pageLinks(url, "agentsCursor", agents.value, "agents")), { headers: consent.headers });
    } catch (e) {
      return failure(e);
    }
  }

  if (!signedInOwner) return page("Signed out", "<p>Your session ended. Start connecting again from the app.</p>", 401);
  const fields = await form(request);
  const handle = String(fields.get("handle") ?? "");
  try {
    if (fields.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const choice = String(fields.get("agent") ?? "");
    const newName = String(fields.get("newName") ?? "").trim() || "Connected app";
    const existing = choice !== "new" ? await op.browserAgent(token!, choice) as Result<OwnedRecipient> : null;
    if (choice !== "new" && (!existing?.ok || !existing.value.active || existing.value.ambiguousRecipient)) return page("Cannot connect", "<p class=\"err\">Choose a distinctly labeled active agent or a new agent.</p><p>Start connecting again from the app.</p>", 400);
    if (choice === "new" && newName.length > 100) return page("Cannot connect", "<p class=\"err\">Agent names are at most 100 characters.</p>", 400);
    const intentKey = String(fields.get("intentKey") ?? "") || undefined;
    const approved = await oauth.approveConsent(request, handle);
    let actorId = choice;
    if (choice === "new") {
      const enrolled = (await op.call(token!, "enroll_agent", { name: newName, recipientPurpose: fields.get("recipientPurpose") || undefined, sessionLabel: fields.get("sessionLabel") || undefined, parentActorId: fields.get("parentActorId") || undefined, intentKey })) as Result<any>;
      if (!enrolled.ok) return page("Cannot connect", `<p class="err">${esc(enrolled.error.message)}</p>`, 400);
      actorId = enrolled.value.actorId;
    }
    const issued = (await op.issueToken(token!, actorId, 365, "oauth", intentKey)) as Result<any>;
    if (!issued.ok) return page("Cannot connect", `<p class="err">${esc(issued.error.message)}</p>`, 400);
    const client = await oauth.describeConsent(approved.request);
    await op.call(issued.value.token, "observe_connection", { binding: "mcp", clientInfo: { name: client.clientName.slice(0, 100) }, source: "oauth_metadata" });
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: who.value.owner.id,
      metadata: { actorId },
      scope: approved.request.scope,
      props: { cayapaToken: issued.value.token, actorId },
      revokeExistingGrants: false,
    });
    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (e) {
    return failure(e);
  }
}
