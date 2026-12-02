import { emailAvailable, handleEmail } from "./email-signin";
import { accessConfig, handleAccess } from "./cloudflare-access";
import { handleJoin } from "./invite-ui";
import { handleAuthorize } from "./authorize";
import { handleConsole } from "./console";
import { composerBody } from "./rich-text";
import { handleWorkspace } from "./workspace";
import { BodyTooLarge, type Env, operator, tooLarge } from "./env";
import type { Result } from "./operator";
import type { Contribution } from "./store";
import workspaceNav from "./static/workspace-nav.js.txt";
import composerScript from "./static/composer.js.txt";
import liveScript from "./static/live.js.txt";
import passkeyScript from "./static/passkey.js.txt";
import { PASSKEY_SCRIPT, esc, form, header, loginPage, page, redirect, safeNext, sessionCookie, sessionToken } from "./ui";
import { readBody, json } from "./env";

export async function handleHtml(request: Request, env: Env, url: URL): Promise<Response> {
  try {
    return await route(request, env, url);
  } catch (e) {
    if (e instanceof BodyTooLarge) return tooLarge();
    throw e;
  }
}

async function route(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method === "POST" && request.headers.get("Origin") !== url.origin) return page("Forbidden", "<p>Cross-site request refused.</p>", 403);
  if (url.pathname === "/login/cloudflare-start" || url.pathname === "/login/cloudflare") return handleAccess(request, env, url);
  if (/^\/(?:login\/email\/(?:start|verify)|console\/email(?:\/(?:start|verify|remove))?)$/.test(url.pathname)) return handleEmail(request, env, url);
  const op = operator(env);

  if (url.pathname === "/login" && request.method === "POST") {
    const fields = await form(request);
    const token = String(fields.get("token") ?? "").trim();
    const next = safeNext(fields.get("next"));
    const who = (await op.call(token, "whoami")) as Result;
    if (!who.ok) return loginPage("That token is not valid.", 401, next, !!accessConfig(env, url.origin), emailAvailable(env, url.origin));
    return redirect(next, { "Set-Cookie": sessionCookie(token, 60 * 60 * 24 * 30) });
  }
  if (url.pathname === "/logout" && request.method === "POST") {
    const current = sessionToken(request);
    if (current) await op.endSession(current);
    return redirect("/", { "Set-Cookie": sessionCookie("", 0) });
  }

  if (["/signup", "/waitlist", "/join", "/join/preview", "/invite.js"].includes(url.pathname)) return handleJoin(request, env, url);

  if (url.pathname === "/authorize") return handleAuthorize(request, env, url);
  if (url.pathname === "/passkey.js") {
    return new Response(passkeyScript, { headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" } });
  }
  if (url.pathname === "/workspace-nav.js") return new Response(workspaceNav, {headers: {"Content-Type": "text/javascript; charset=utf-8", "Cache-Control":"public, max-age=300", "X-Content-Type-Options":"nosniff"}});
  if (url.pathname === "/live.js" || url.pathname === "/composer.js") {
    return new Response(url.pathname === "/live.js" ? liveScript : composerScript, { headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" } });
  }
  if (url.pathname.startsWith("/passkey/") && request.method === "POST") return handlePasskey(request, env, url);

  const token = sessionToken(request);
  const destination = request.method === "GET" ? safeNext(url.pathname + url.search) : "/";
  if (!token) {
    return request.method === "GET" && (url.pathname === "/" || destination !== "/")
      ? loginPage("", 200, destination, !!accessConfig(env, url.origin), emailAvailable(env, url.origin))
      : redirect("/");
  }
  const who = (await op.call(token, "whoami")) as Result<any>;
  if (!who.ok) return redirect(destination, { "Set-Cookie": sessionCookie("", 0) });
  const me = who.value;

  if (url.pathname === "/console" || url.pathname.startsWith("/console/")) return handleConsole(request, env, url, token, me);

  if (url.pathname === "/agents") return handleConsole(request, env, url, token, me);
  const workspace = await handleWorkspace(request, env, url, token, me);
  if (workspace) return workspace;

  const match = /^\/c\/(cnv_[a-f0-9]{32})$/.exec(url.pathname);
  if (!match) return page("Not found", `${header(me)}<p>Not found.</p>`, 404);
  const conversation = match[1];

  if (request.method === "POST") {
    const fields = await form(request);
    const mentions = fields.has("clearMentions") ? [] : fields.getAll("mention").filter(Boolean);
    const format = fields.get("format");
    const attachments = fields.has("clearAttachments") ? [] : fields.getAll("attachment");
    const draft = fields.get("text") ?? "";
    const sent = (await op.call(token, "send", {
      conversation,
      ...composerBody(!draft.trim() && attachments.length ? "Shared files" : draft, format),
      ...(attachments.length ? { attachments } : {}),
      intentKey: String(fields.get("intentKey") ?? ""),
      mentions,
      replyTo: fields.get("replyTo") ? String(fields.get("replyTo")) : null,
    })) as Result;
    if (!sent.ok) {
      const status = sent.error.code === "rate_limited" ? 429 : sent.error.code === "not_found" ? 404 : 400;
      const retry = sent.error.retryAfterMs ? ` Try again in ${Math.ceil(sent.error.retryAfterMs / 1000)} seconds.` : "";
      const knownRejected = sent.error.code === "invalid" || sent.error.code === "not_found";
      const retryMentions = mentions.map(id => `<input type="hidden" name="mention" value="${esc(id)}">`).join("");
      const clearMentions = mentions.length && knownRejected
        ? `<label><input type="checkbox" name="clearMentions"> Send without the selected mentions (${mentions.length})</label>`
        : "";
      const retryFiles = attachments.map(id => `<input type="hidden" name="attachment" value="${esc(id)}">`).join("");
      const clearFiles = attachments.length && knownRejected ? '<label><input type="checkbox" name="clearAttachments"> Send without the attached files</label>' : "";
      const retryFormat = format === "markdown" ? '<input type="hidden" name="format" value="markdown">' : "";
      return page("Not sent", `${header(me)}<h1>Not sent</h1><p class="err" role="alert">${esc(sent.error.message)}${esc(retry)}</p>
<form method="post"><input type="hidden" name="intentKey" value="${esc(fields.get("intentKey"))}"><input type="hidden" name="replyTo" value="${esc(fields.get("replyTo"))}">
${retryFiles}${clearFiles}${retryFormat}${retryMentions}${clearMentions}<label>Your draft<textarea name="text" maxlength="8192"${attachments.length ? "" : " required"}${knownRejected ? "" : " readonly"}>${esc(fields.get("text"))}</textarea></label><button>Try sending again</button></form>
<p><a href="/c/${conversation}">Back to the conversation</a></p>`, status);
    }
    return redirect(`/c/${conversation}#bottom`);
  }
  return page("Not found", `${header(me)}<p>Not found.</p>`, 404);
}

async function jsonBody(request: Request): Promise<Record<string, any>> {
  try {
    const parsed = JSON.parse((await readBody(request)) || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function handlePasskey(request: Request, env: Env, url: URL): Promise<Response> {
  const op = operator(env);
  const body = await jsonBody(request);
  const token = sessionToken(request);
  switch (url.pathname) {
    case "/passkey/register/options":
      return json(await op.passkeyRegisterOptions(token ?? ""));
    case "/passkey/register/verify":
      return json(await op.passkeyRegisterVerify(token ?? "", body.response, String(body.label ?? "")));
    case "/passkey/login/options":
      return json({ ok: true, value: await op.passkeyLoginOptions() });
    case "/passkey/login/verify": {
      const result = (await op.passkeyLogin(body.response)) as Result<{ token: string }>;
      if (!result.ok) return json(result, 401);
      return json({ ok: true, value: { next: safeNext(typeof body.next === "string" ? body.next : null) } }, 200, { "Set-Cookie": sessionCookie(result.value.token, 60 * 60 * 24 * 30) });
    }
    default:
      return json({ ok: false, error: { code: "not_found", message: "Not found" } }, 404);
  }
}
