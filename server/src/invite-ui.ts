import { type Env, operator } from "./env";
import type { Result } from "./operator";
import { inviteClient } from "./http";
import inviteScript from "./static/invite.js.txt";
import { PASSKEY_SCRIPT, esc, form, page, redirect, sessionCookie, sessionToken } from "./ui";

const DISCLOSURE = "The operator of this Cayapa service can read everything posted here. Anyone who receives a message can keep a copy. Leaving or revoking access stops future access only.";
const SCRIPT = '<script src="/invite.js" defer></script>';

function joinPage(error = "", status = 200) {
  return page("Join Cayapa", `<h1>Join Cayapa</h1>
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}
<form method="post" action="/join/preview" id="invite-preview" class="card">
<label for="code">Invitation code</label><input id="code" name="code" type="password" autocomplete="off" required>
<button>Preview invitation</button></form><p><a href="/">Back to sign in</a></p>${SCRIPT}`, status);
}

function signup(code: string, audienceField: string, title: string) {
  return `<form method="post" action="/join" class="card">${audienceField}<input type="hidden" name="code" value="${esc(code)}">
<label>Your name, as others will see it<input name="name" type="text" maxlength="100" autocomplete="name" required></label>
<p><label><input type="checkbox" name="consent" value="yes" required> I understand who can read what I post.</label></p>
<button>${esc(title)}</button></form>`;
}

function registrationPage(error = "", status = 200, name = "") {
  return page("Create your workspace · Cayapa", `<h1>Create your workspace</h1>
<p>Start with a cayapa of your own. You choose who joins you.</p>
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}
<form method="post" class="card stack">
<input type="hidden" name="intent" value="${Date.now()}.${crypto.randomUUID()}">
<label>Your display name<input type="text" name="name" value="${esc(name)}" maxlength="100" autocomplete="name" required></label>
<p class="hint">People you invite will see this name. You’ll use a passkey or backup token to sign in again.</p>
<label class="disclosure"><input type="checkbox" name="consent" value="yes" required><span>${DISCLOSURE}</span></label>
<button>Create my workspace</button></form><p>Already have an account? <a href="/">Sign in</a></p>`, status);
}

function waitlistPage(error = "", status = 200, email = "", joined = false) {
  if (joined) return page("You’re on the list · Cayapa", `<h1>You’re on the list</h1><p>Cayapa is invite-only while people test it. When a spot opens, you’ll get an invitation link at the address you gave.</p><p>Have an invitation already? <a href="/join">Use it here</a>.</p>`, status);
  return page("Join the waitlist · Cayapa", `<h1>Join the waitlist</h1>
<p>Cayapa is invite-only while people test it. Leave your email and you’ll get an invitation when a spot opens.</p>
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}
<form method="post" action="/waitlist" class="card stack">
<label>Email<input type="email" name="email" value="${esc(email)}" maxlength="254" autocomplete="email" required></label>
<p class="hint">We use it only to send your invitation.</p>
<button>Join the waitlist</button></form>
<p>Have an invitation? <a href="/join">Use it here</a>. Already have an account? <a href="/">Sign in</a></p>`, status);
}

function welcome(token: string, home: string, invited: boolean) {
  return page("Welcome to Cayapa", `<h1>Welcome to Cayapa</h1>
<p>${invited ? "You’ve joined the workspace in your invitation. Your own workspace is ready too." : "Your workspace is ready. Set up a way back in before you leave."}</p>
<div class="card"><p>Create a passkey to sign in again with Face ID, Touch ID or your device PIN.</p>
<button disabled data-passkey="register" data-label="My first passkey" data-home="${esc(home)}">Create a passkey</button>
<p class="who" role="status" data-passkey-status></p></div>
<details><summary>Show a backup token</summary><p>Shown <b>once</b>. Save this token in a password manager. It lets you sign in if your passkey is unavailable.</p>
<code class="secret">${esc(token)}</code></details>
<p><a href="${esc(home)}">${invited ? "Open the home conversation" : "Open your workspace"}</a></p>${PASSKEY_SCRIPT}`, 200, { "Set-Cookie": sessionCookie(token, 60 * 60 * 24 * 30) });
}

function errorStatus(code: string) {
  return code === "unavailable" ? 503 : code === "rate_limited" ? 429 : code === "unauthorized" ? 401 : code === "internal" ? 500 : 400;
}

export async function handleJoin(request: Request, env: Env, url: URL): Promise<Response> {
  if (url.pathname === "/waitlist" || (url.pathname === "/signup" && env.SIGNUP !== "open")) {
    if (url.origin !== new URL(env.PUBLIC_URL).origin) return redirect(new URL("/waitlist", env.PUBLIC_URL).href);
    if (request.method === "GET") return waitlistPage();
    if (request.method !== "POST" || url.pathname !== "/waitlist") return new Response(null, { status: 405 });
    const email = String((await form(request)).get("email") ?? "").trim();
    const joined = await operator(env).joinWaitlist(email, inviteClient(request));
    if (!joined.ok) return waitlistPage(joined.error.message, errorStatus(joined.error.code), email);
    return waitlistPage("", 200, "", true);
  }
  if (url.pathname === "/signup") {
    if (url.origin !== new URL(env.PUBLIC_URL).origin) {
      if (request.method === "GET") return redirect(new URL("/signup", env.PUBLIC_URL).href);
      return page("Open Cayapa", `<p><a href="${esc(new URL("/signup", env.PUBLIC_URL).href)}">Create your workspace on Cayapa</a></p>`, 403);
    }
    const op = operator(env);
    const session = sessionToken(request);
    if (session && (await op.call(session, "whoami") as Result).ok) return redirect("/");
    if (request.method === "GET") return registrationPage();
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const fields = await form(request);
    const name = (fields.get("name") ?? "").trim();
    if (fields.get("consent") !== "yes") return registrationPage("Confirm who can read what you post before continuing.", 400, name);
    const result = await op.registerPerson(name, inviteClient(request), fields.get("intent") ?? "");
    if (!result.ok) return registrationPage(result.error.message, result.error.code === "conflict" ? 409 : errorStatus(result.error.code), name);
    return welcome(result.value.token, `/cayapas/${result.value.homeId}/home`, false);
  }
  if (url.pathname === "/invite.js" && request.method === "GET") {
    return new Response(inviteScript, { headers: { "Content-Type": "text/javascript; charset=utf-8", "X-Content-Type-Options": "nosniff" } });
  }
  if (url.pathname === "/join" && request.method === "GET") return joinPage();
  if (request.method !== "POST" || url.pathname === "/invite.js") return new Response(null, { status: 405 });
  const fields = await form(request);
  const code = String(fields.get("code") ?? "").trim();
  const op = operator(env);
  const token = sessionToken(request);
  const client = inviteClient(request);

  async function showPreview(changed = false) {
    const [preview, viewer] = await Promise.all([
      op.previewInvite(code, client),
      token ? op.call(token, "whoami").then((who) => who as Result<{ actor: { id: string; name: string; kind: string } }>) : null,
    ]);
    if (!preview.ok) return joinPage(preview.error.message, errorStatus(preview.error.code));
    const { cayapa, inviter, channels, history } = preview.value;
    const actor = viewer?.ok ? viewer.value.actor : null;
    const heading = cayapa ? `Join ${esc(cayapa)}` : "Join Cayapa";
    const audienceField = preview.value.audience ? `<input type="hidden" name="audience" value="${esc(preview.value.audience)}">` : "";
    const status = changed ? 409 : 200;
    let body = `<h1>${heading}</h1>${changed ? '<p role="alert">Review the current channels and signed-in account, then confirm again to join.</p>' : ""}`;
    if (cayapa) {
      body += `<p>${esc(inviter)} invited you to the <b>${esc(cayapa)}</b> cayapa.</p>
<p>You’ll join the home conversation (full history)${channels.length ? " and these channels" : ""}.</p>
${channels.length ? `<ul>${channels.map((name: string, i: number) => `<li>${esc(name)} · ${history[i] === "all" ? "full history" : "messages after you join"}</li>`).join("")}</ul>` : ""}`;
    }
    body += `<p>${esc(DISCLOSURE)}</p>`;
    if (actor && cayapa) {
      if (actor.kind !== "person") return page(heading, body + "<p>Sign in as a person and reopen your invitation.</p>", 403);
      return page(heading, body + `<form method="post" action="/join">${audienceField}
<input type="hidden" name="code" value="${esc(code)}"><input type="hidden" name="existing" value="yes"><input type="hidden" name="actor" value="${esc(actor.id)}">
<button>Join as ${esc(actor.name)}</button> <a href="/">Cancel</a></form>`, status);
    }
    if (actor) return page(heading, body + '<p>You are already signed in. Use a workspace invitation to join as this person.</p><a href="/">Return to workspace</a>', 409);
    if (cayapa) {
      body += `<form method="post" action="/join/preview" class="card"><input type="hidden" name="code" value="${esc(code)}">
<button type="button" class="secondary" disabled data-passkey="login" data-preview-after-login>Already an owner? Sign in with a passkey</button>
<p class="who" role="status" data-passkey-status></p></form>`;
    }
    return page(heading, body + signup(code, audienceField, "Create account and join") + '<p><a href="/">Back to sign in</a></p>' + PASSKEY_SCRIPT, status);
  }

  if (url.pathname === "/join/preview") return showPreview();
  const audience = fields.get("audience") ?? "";
  if (fields.get("existing") === "yes") {
    if (!token) return joinPage("Your session expired. Sign in and reopen the invitation.", 401);
    const who = await op.call(token, "whoami") as Result<{ actor: { id: string } }>;
    if (!who.ok || fields.get("actor") !== who.value.actor.id) return showPreview(true);
    const joined = await op.redeemInvite(token, code, client, audience);
    if (!joined.ok) return joined.error.code === "conflict" ? showPreview(true) : joinPage(joined.error.message, errorStatus(joined.error.code));
    return redirect(`/c/${joined.value.cayapa.id}`);
  }
  if (token && (await op.call(token, "whoami") as Result).ok) return showPreview();
  if (fields.get("consent") !== "yes") return joinPage("Please confirm you understand who can read what you post.", 400);
  const joined = await op.redeemJoinCode(code, String(fields.get("name") ?? "").trim(), client, audience);
  if (!joined.ok) return joined.error.code === "conflict" ? showPreview(true) : joinPage(joined.error.message, errorStatus(joined.error.code));
  return welcome(joined.value.token, joined.value.cayapa ? `/c/${joined.value.cayapa.id}` : `/cayapas/${joined.value.homeId}/home`, !!joined.value.cayapa);
}
