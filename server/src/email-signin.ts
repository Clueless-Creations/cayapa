import { accessConfig } from "./cloudflare-access";
import { waitUntil } from "cloudflare:workers";
import { type Env, operator } from "./env";
import { type EmailPurpose } from "./email-signin-store";
import { hashToken, newToken } from "./store";
import { PASSKEY_SCRIPT, emailCodeForm, esc, form, page, redirect, safeNext, sessionCookie, sessionToken } from "./ui";

const ATTEMPT = "__Host-cayapa_email";
const addressPattern = /^[^\s<>@,;:()\x00-\x1f\x7f]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i;
const cookieValue = (value: string, seconds: number) => `${ATTEMPT}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${seconds}`;

export function emailAvailable(env: Env, origin: string) {
  return env.PUBLIC_URL === origin && env.MIGRATION_012_PITR === "required" && !!env.EMAIL && !!env.EMAIL_FROM && addressPattern.test(env.EMAIL_FROM);
}

let retryAfter = 0;

async function sendCode(env: Env, address: string, code: string) {
  if (Date.now() < retryAfter) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([env.EMAIL!.send({ from: env.EMAIL_FROM!, to: address, subject: "Your Cayapa verification code", text: `Your Cayapa verification code is ${code}. It expires in 10 minutes. If you didn’t request it, you can ignore this email.` }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), 5000); })]);
  } catch {
    retryAfter = Date.now() + 15_000;
    console.warn("Cayapa email verification delivery unavailable");
  } finally {
    clearTimeout(timer);
  }
}

function challengePage(purpose: EmailPurpose, next: string, invalid: boolean, headers: Record<string,string> = {}) {
  const link = purpose === "link";
  return page("Check your email", `<h1>Check your email</h1><p>${link ? "Enter the code to verify your sign-in email." : "If this email is linked to a Cayapa account, a code is on its way."}</p>
${invalid ? '<p role="alert">That code is incorrect or expired.</p>' : ""}
<form method="post" action="/${link ? "console/email" : "login/email"}/verify"><label>Six-digit code<input name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></label><input type="hidden" name="next" value="${esc(next)}"><button>${link ? "Verify email" : "Sign in"}</button></form>
<p><a href="${link ? "/console/email" : esc(next)}">Start again</a></p>`, invalid ? 400 : 200, headers);
}

export async function handleEmail(request: Request, env: Env, url: URL) {
  if (!emailAvailable(env, url.origin)) return new Response("Not found", {status: 404});
  const link = url.pathname.startsWith("/console/email");
  const purpose = link ? "link" : "login";
  const owner = link ? sessionToken(request) : null;
  const op = operator(env);
  if (link && !owner) return redirect("/");
  if (link && !(await op.emailRecentlyAuthenticated(owner!))) {
    const access = accessConfig(env, url.origin) ? '<form method="post" action="/login/cloudflare-start"><input type="hidden" name="next" value="/console/email"><button>Continue with Cloudflare</button></form>' : "";
    return page("Verify your identity", `<h1>Verify your identity</h1><p>Use a passkey to manage your sign-in email.</p><button disabled data-passkey="login" data-next="/console/email">Use a passkey</button><p role="status" data-passkey-status></p>${access}${PASSKEY_SCRIPT}<p><a href="/console">Back to account</a></p>`, 403);
  }
  if (link && request.method === "GET" && url.pathname === "/console/email") {
    const linked = await op.emailLinked(owner!);
    if (linked === null) return page("Owner access required", "<p>Sign in as a person to manage your email.</p>", 403);
    return page("Sign-in email", `<h1>Sign-in email</h1>${linked ? '<p>Your email is verified. Removing it signs out browsers that used an email code.</p><form method="post" action="/console/email/remove"><button>Remove sign-in email</button></form>' : emailCodeForm("link", "/console")}<p><a href="/console">Back to account</a></p>`);
  }
  if (request.method !== "POST") return new Response(null, {status: 405});
  const fields = await form(request);
  const next = safeNext(fields.get("next"));
  if (link && url.pathname === "/console/email/remove") {
    const removed = await op.removeEmail(owner!);
    return removed ? redirect("/console") : page("Owner access required", "<p>Sign in as a person to manage your email.</p>", 403);
  }
  const saved = (request.headers.get("Cookie") || "").split(";").map(p => p.trim()).find(p => p.startsWith(ATTEMPT + "="))?.slice(ATTEMPT.length + 1) || "";
  const previous = /^([A-Za-z0-9_-]{43})\.([a-f0-9]{64})$/.exec(saved);
  if (url.pathname.endsWith("/start")) {
    const address = (fields.get("email") || "").trim().toLowerCase();
    if (address.length > 254 || !addressPattern.test(address)) return page("Check email address", `<h1>Enter a valid email address</h1>${emailCodeForm(purpose, next)}`, 400);
    const scope = (nonce: string) => hashToken(JSON.stringify([nonce, purpose, address, next, owner]));
    const nonce = previous && await scope(previous[1]) === previous[2] ? previous[1] : newToken().slice(4);
    const cookie = nonce + "." + await scope(nonce);
    let random: number;
    do { random = crypto.getRandomValues(new Uint32Array(1))[0]; } while (random >= 4_294_000_000);
    const code = String(random % 1_000_000).padStart(6, "0");
    const send = await op.startEmail(owner, purpose, address, nonce, code, next, request.headers.get("CF-Connecting-IP") || "local");
    if (send === null) return page("Owner access required", "<p>Sign in as a person to manage your email.</p>", 403);
    if (send) waitUntil(sendCode(env, address, code));
    return challengePage(purpose, next, false, {"Set-Cookie": cookieValue(cookie, 600)});
  }
  if (!url.pathname.endsWith("/verify")) return new Response(null, {status: 405});
  const nonce = previous?.[1] ?? "";
  const code = fields.get("code") || "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(nonce) || !/^\d{6}$/.test(code)) return challengePage(purpose, next, true);
  const result = await op.finishEmail(owner, purpose, nonce, code, next);
  if (!result) return challengePage(purpose, next, true);
  const response = redirect(link ? "/console/email" : next, {"Set-Cookie": cookieValue("", 0)});
  if (result.session) response.headers.append("Set-Cookie", sessionCookie(result.session, 8 * 3600));
  return response;
}
