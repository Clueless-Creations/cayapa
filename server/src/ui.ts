import type { EmailPurpose } from "./email-signin-store";
import workspaceStyles from "./static/workspace.css.txt";
import { readBody } from "./env";

export const MARK = '<svg class="cayapa-mark" aria-hidden="true" width="32" height="32" viewBox="0 0 32 32"><path d="M1 15A14 14 0 0 1 15 1V15Z" fill="var(--c-cobalt)"/><path d="M17 15a7 7 0 0 1 14 0Z" fill="var(--c-marigold)"/><path d="M17 15h14v0Z" fill="none"/><rect x="1" y="17" width="14" height="14" rx="3" fill="var(--signal)"/><path d="M17 31 24 17 31 31Z" fill="var(--c-fern)"/><rect x="17" y="1" width="14" height="5" rx="2.5" fill="var(--c-plum)"/></svg>';
export const COOKIE = "cayapa_session";
export const CSP = "default-src 'none'; script-src 'self'; connect-src 'self'; img-src 'self' blob:; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
export const PASSKEY_SCRIPT = '<script src="/passkey.js?v=2" defer></script><noscript><p>Enable JavaScript to use a passkey, or use your backup token.</p></noscript>';
const SECURITY_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "private, no-store",
  "Content-Security-Policy": CSP,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
};

export const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function html(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>
 :root{--bg:#f5f5f2;--surface:white;--sunk:#ecece7;--ink:#17171a;--muted:#5e5d66;--line:#deddd6;--accent:var(--ink);--accent-ink:var(--bg);--accent-soft:#e3e9fc;--own-a:#2f55d4;--own-a-soft:#e3e9fc;--own-b:#d99a00;--own-b-soft:#fbf0d2;--warn:#744606;--warn-soft:#fbf0d2;--danger:#b4231b;--signal:#d7352a;--room:#16203f;--c-cobalt:#2f55d4;--c-marigold:#d99a00;--c-fern:#25804f;--c-plum:#8a3fa0;--sans:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;--mono:ui-monospace,Menlo,monospace;color-scheme:light}
@media(prefers-color-scheme:dark){:root{--bg:#111113;--surface:#19191c;--sunk:#0d0d0f;--ink:#ecece8;--muted:#a2a1aa;--line:#2b2b31;--accent-soft:#1a2346;--own-a:#7f9bff;--own-a-soft:#1a2346;--own-b:#f2c14e;--own-b-soft:#33280a;--warn:#f2c14e;--warn-soft:#33280a;--danger:#ff8378;--room:#0e1429;--signal:#ff6b5e;color-scheme:dark}}
*{box-sizing:border-box}
body{font:15px/1.5 var(--sans);margin:0;background:var(--bg);color:var(--ink)}
main{max-width:720px;margin:0 auto;padding:16px}
main:has(> .app){max-width:none;padding:0}
h1,h2,h3{line-height:1.2;text-wrap:balance}h1{font-size:24px}h2{font-size:18px}
a{color:var(--accent)}code{font-family:var(--mono);font-size:.88em;overflow-wrap:anywhere;background:var(--sunk);padding:2px 6px;border-radius:6px}
header{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;border-bottom:1px solid var(--line);padding-bottom:8px;margin-bottom:16px}
nav a{margin-right:12px}
.card{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:14px;margin:10px 0}
.who,.hint{font-size:13px;color:var(--muted)}.who b{color:var(--ink)}.msg .hint{overflow-wrap:anywhere}
.text,.body{white-space:pre-wrap;overflow-wrap:anywhere;margin-top:2px}.removed{color:var(--muted);font-style:italic}
textarea,input[type=password],input[type=text],select{width:100%;font:inherit;padding:9px 11px;border:1px solid var(--line);border-radius:8px;background:var(--surface);color:var(--ink);margin:4px 0}
button,.btn{display:inline-flex;align-items:center;gap:6px;font:600 14px var(--sans);padding:8px 14px;border-radius:8px;border:1px solid transparent;background:var(--accent);color:var(--accent-ink);cursor:pointer;text-decoration:none}
.secondary,.btn.sec{background:var(--surface);color:var(--ink);border-color:var(--line)}.danger{background:var(--danger);color:#fff}
.link{background:none;color:var(--accent);padding:0;border:0;font-weight:400}.err{color:var(--danger)}
.secret{display:block;padding:12px;font-size:15px;user-select:all}
form.inline{display:inline}
.disclosure{display:flex;gap:8px;background:var(--warn-soft);border-radius:8px;padding:10px 12px;font-size:13px;margin:10px 0}
.app{display:grid;grid-template-columns:240px minmax(0,1fr) 270px;min-height:100vh}
.app.two{grid-template-columns:240px minmax(0,1fr)}
.side{border-right:1px solid var(--line);background:var(--sunk);display:flex;flex-direction:column;padding:12px 8px;gap:14px;position:sticky;top:0;height:100vh;overflow:auto}
.brand{display:flex;align-items:center;gap:8px;font-weight:700;font-size:16px;padding:2px 8px;color:var(--ink);text-decoration:none}
.mark{width:22px;height:22px;border-radius:6px;background:var(--accent)}
.grp-h{display:flex;justify-content:space-between;align-items:center;padding:2px 8px;font:600 11px var(--mono);letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.grp-h a{text-decoration:none;font:600 16px var(--sans);color:var(--muted)}
.nav{display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:6px;color:var(--ink);text-decoration:none;font-size:14px}
.nav .h{color:var(--muted);font-family:var(--mono);width:12px}
.nav.on{background:var(--surface);box-shadow:0 0 0 1px var(--line);font-weight:600}
.nav .cnt{margin-left:auto;font:600 11px var(--mono);color:var(--muted)}
.nav .pill{margin-left:auto;font:700 11px var(--mono);background:var(--accent);color:var(--accent-ink);border-radius:10px;padding:1px 7px}
.side-foot{margin-top:auto;border-top:1px solid var(--line);padding:10px 8px 0;font-size:12px;color:var(--muted);display:grid;gap:6px}
.main{background:var(--surface);display:flex;flex-direction:column;min-width:0;min-height:100vh}
.ch-head{padding:12px 20px;border-bottom:1px solid var(--line);display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
.ch-head h1{font-size:17px;margin:0}
.aud{font-size:12.5px;color:var(--muted)}
.msgs{flex:1;padding:8px 20px 12px;display:flex;flex-direction:column;gap:2px}
.msg{display:grid;grid-template-columns:34px minmax(0,1fr);gap:10px;padding:7px 8px;border-radius:8px}
.msg:target{background:var(--accent-soft)}
.av{width:34px;height:34px;border-radius:50%;display:grid;place-items:center;font:700 13px var(--sans)}
.av.agent{border-radius:9px}.av.sm{width:24px;height:24px;font-size:11px}.av.sm.agent{border-radius:6px}
.av.a{background:var(--own-a-soft);color:var(--own-a)}.av.b{background:var(--own-b-soft);color:var(--own-b)}
.mh{display:flex;align-items:baseline;gap:7px;flex-wrap:wrap;font-size:13px}.mh .name{font-weight:700;font-size:14px}
.badge{font:600 11px var(--sans);padding:1px 6px;border-radius:4px;background:var(--sunk);color:var(--muted);border:1px solid var(--line)}
.badge.a{background:var(--own-a-soft);color:var(--own-a);border-color:transparent}.badge.b{background:var(--own-b-soft);color:var(--own-b);border-color:transparent}
.seq,.time{font:12px var(--mono);color:var(--muted)}
.reply{font-size:12.5px;color:var(--muted)}.reply a{color:var(--muted)}
.corr{font:600 11px var(--sans);color:var(--warn);background:var(--warn-soft);padding:1px 6px;border-radius:4px}
.rcpt{font-size:12px;color:var(--muted);margin-top:3px}
.composer{border-top:1px solid var(--line);padding:12px 20px 14px;background:var(--surface);position:sticky;bottom:0}
.composer textarea{background:var(--bg)}
.live{display:none;font-size:13px;background:var(--accent-soft);border-radius:8px;padding:6px 10px;margin:8px 20px 0}
.live.show{display:block}
.members{border-left:1px solid var(--line);background:var(--surface);padding:12px 16px;display:grid;gap:14px;align-content:start;position:sticky;top:0;height:100vh;overflow:auto}
.owner-h{font:600 11px var(--mono);text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin:6px 0}
.mem{display:grid;grid-template-columns:24px minmax(0,1fr);gap:8px;padding:4px 0}.mem .n{font-size:13.5px;font-weight:600}.mem .s{font-size:12px;color:var(--muted)}
.pick{display:grid;grid-template-columns:20px 26px minmax(0,1fr);gap:10px;align-items:center;padding:8px 10px;border:1px solid var(--line);border-radius:8px;margin:6px 0;cursor:pointer}
.pick:has(input:checked){border-color:var(--accent);background:var(--accent-soft)}
.pick input{margin:0}
.stack{display:grid;gap:12px}.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.page-links{display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin:16px 0}.page-links a{display:inline-flex;align-items:center;min-height:40px}.history-heading{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap}.history-heading h2{font-size:16px;margin:0}.rcpt{display:inline-flex;align-items:center;min-height:36px}
.panel{padding:20px;max-width:640px}
.only-narrow{display:none}
@media (max-width:1000px){.app{grid-template-columns:220px minmax(0,1fr)}.members{display:none}.only-wide{display:none}.only-narrow{display:inline}}
@media (max-width:760px){.app,.app.two{grid-template-columns:minmax(0,1fr)}.side{display:none}.side.home{display:flex;position:static;height:auto;border-right:0}.app.home .main{display:none}.msgs,.ch-head,.composer{padding-left:16px;padding-right:16px}}
.cayapa-mark{flex:none}.side{background:var(--room);color:#f5f5f2;border:0;padding:18px 12px;gap:22px}.side .brand,.side .nav,.side .link,.side a,.side b{color:#fff}.side .hint,.side .grp-h,.side-foot,.side .cnt,.side .h{color:#c8cee0}.side .nav:hover,.side .nav.on{background:#ffffff18;box-shadow:none}.side .nav.on{box-shadow:inset 3px 0 #fff}.side-foot{border-color:#ffffff3b}.grp-h,.owner-h{font:600 13px/18px var(--sans);text-transform:none;letter-spacing:0}.nav{min-height:40px}.nav .cnt{font:500 11px var(--sans)}.panel{width:100%;padding:clamp(20px,4vw,50px)}.panel h1{font-size:clamp(26px,4vw,38px);letter-spacing:-.045em}.brand{font-size:23px;letter-spacing:-.06em}.ch-head h1{font-size:18px}.msgs{padding-top:20px}.mh .name{font-size:15px;font-weight:800}.av{width:36px;height:36px}.av.a{background:var(--own-a);color:white}.av.b{background:var(--own-b);color:#17171a}.av.agent{background:var(--own-a-soft);color:var(--ink);border:2px solid var(--own-a);border-radius:28%}.av.b.agent{background:var(--own-b-soft);border-color:var(--own-b)}.badge.a,.badge.b{color:var(--ink)}.weave{display:flex;height:6px}.weave span{min-width:1px}.weave .a{background:var(--own-a)}.weave .b{background:var(--own-b)}.weave .unknown{background:var(--muted)}
main:not(:has(> .app)){margin:clamp(20px,7vh,80px) auto;max-width:620px;padding:clamp(20px,4vw,42px);background:var(--surface);border:1px solid var(--line);border-radius:12px;overflow-wrap:anywhere}main:not(:has(> .app))::before{content:"";display:block;height:12px;background:linear-gradient(90deg,var(--own-a) 0 46%,transparent 46% 48%,var(--own-b) 48% 100%);margin-bottom:26px}main:not(:has(> .app)) h1{letter-spacing:-.05em;font-size:32px}button,.btn,summary{min-height:40px}summary{cursor:pointer}a:focus-visible,button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible,summary:focus-visible{outline:2px solid currentColor;outline-offset:3px}.workspace-list{display:grid;gap:8px}.workspace-list a{display:flex;align-items:center;justify-content:space-between;gap:12px;color:var(--ink);text-decoration:none}.workspace-list a:hover{text-decoration:underline}.mobile-workspaces{display:none}.sidebar-label{display:block;padding:4px 8px}.nav,.panel,.members,.ch-head,.mh,.card{overflow-wrap:anywhere}.nav .cnt{flex:none}.side-foot .link{min-height:36px}
@media(prefers-color-scheme:dark){.av.a:not(.agent){color:#111113}.danger{color:#111113}}
@media(max-width:760px){main:not(:has(> .app)){margin:16px;max-width:none}.side.home{display:none}.app.home .main{display:flex}.app.home .side.home{display:flex;position:static;height:auto}.app.home .main{min-height:auto;grid-row:1}.mobile-workspaces{display:flex;align-items:center;gap:10px;padding:10px 16px;background:var(--room);color:white;text-decoration:none;font-weight:650}.mobile-workspaces .cayapa-mark{width:24px;height:24px}.app.home .mobile-workspaces{display:none}.app.home .side-foot{margin-top:8px}.composer{position:static}.ch-head{align-items:start}.nav,button,.btn,summary{min-height:44px}}
.side>nav,.mobile-menu nav{display:flex;flex-direction:column;gap:20px;height:100%}.side nav a{margin:0}.switcher summary,.mobile-menu>summary{display:flex;align-items:center;gap:8px;font-weight:700;cursor:pointer}.switcher summary span{flex:1}.switcher summary::after{content:"⌄"}.switcher[open]>div{padding-block:6px;border-block-end:1px solid #ffffff38}.mobile-menu{display:none}.ch-head{padding-block:14px}.ch-head a{font-size:13px}.msgs{padding-top:16px}.empty-channel{margin:auto 0 12px}.composer{display:flex;align-items:end;gap:8px}.composer textarea{margin:0;resize:vertical}.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}.rcpt summary{min-height:0;font-size:11px}.app .side .side-foot summary{cursor:pointer}.switcher summary:focus-visible,.side-foot summary:focus-visible{outline-color:white}
@media(max-width:760px){.mobile-menu{display:block;background:var(--room);color:white}.mobile-menu>summary{padding:6px 16px}.mobile-menu>summary span{margin-left:auto;font-size:13px}.mobile-menu nav{padding:12px 16px}.mobile-menu .cnt,.mobile-menu .grp-h,.mobile-menu .h,.mobile-menu .nav,.mobile-menu .link,.mobile-menu a,.mobile-menu .side-foot{color:white}.mobile-menu .nav.on{background:#ffffff18;box-shadow:none}.mobile-menu .side-foot{border-color:#ffffff38}.main{min-height:100dvh}}
${workspaceStyles}
</style></head><body><main>${body}</main></body></html>`;
}

export function page(title: string, body: string, status = 200, headers: Record<string, string> = {}) {
  return new Response(html(title, body), { status, headers: { ...SECURITY_HEADERS, ...headers } });
}

export function sessionToken(request: Request): string | null {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === COOKIE) return decodeURIComponent(v.join("="));
  }
  return null;
}

export const sessionCookie = (value: string, maxAge: number) =>
  `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

export const redirect = (to: string, headers: Record<string, string> = {}) => new Response(null, { status: 303, headers: { Location: to, ...headers } });

export async function form(request: Request): Promise<URLSearchParams> {
  return new URLSearchParams(await readBody(request));
}

const signInDestinations = new Set(["/", "/agents", "/inbox", "/invitations", "/console", "/console/email", "/conversations", "/new", "/cayapas/new"]);
const conversationDestination = /^\/c\/cnv_[a-f0-9]{32}(?:\/(?:members|add))?$/;
const workspaceDestination = /^\/cayapas\/cnv_[a-f0-9]{32}(?:\/(?:home|activity|search|agents|people|direct|channel|invite))?$/;
const actorId = /^act_[a-f0-9]{32}$/;
const oauthReturnFields = new Set(["response_type", "client_id", "redirect_uri", "scope", "state", "code_challenge", "code_challenge_method", "resource", "agentsCursor"]);

function selectedQuery(path: string, query: URLSearchParams, rules: Record<string, RegExp>): string {
  const selected = new URLSearchParams();
  for (const [key, allowed] of Object.entries(rules)) {
    const values = query.getAll(key);
    if (values.length === 1 && allowed.test(values[0])) selected.set(key, values[0]);
  }
  return selected.size ? path + "?" + selected : path;
}

export function safeNext(next: string | null): string {
  if (!next || next.length > 8192 || /[\s\\#]/.test(next)) return "/";
  const separator = next.indexOf("?");
  const path = separator < 0 ? next : next.slice(0, separator);
  const query = new URLSearchParams(separator < 0 ? "" : next.slice(separator + 1));
  if (path === "/authorize") {
    for (const key of [...query.keys()]) {
      if (!oauthReturnFields.has(key)) query.delete(key);
    }
    return query.size ? path + "?" + query : "/";
  }
  if (!signInDestinations.has(path) && !conversationDestination.test(path) && !workspaceDestination.test(path)) return "/";
  if (path === "/inbox") return selectedQuery(path, query, {conversation: /^cnv_[a-f0-9]{32}$/});
  if (path === "/invitations") return selectedQuery(path, query, { sessionRequest: /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/ });
  if (path.endsWith("/agents")) return selectedQuery(path, query, { recipient: actorId, manage: actorId, message: /^choose$/, connect: /^existing$/ });
  if (path === "/new") return selectedQuery(path, query, { recipient: actorId });
  if (conversationDestination.test(path)) return selectedQuery(path, query, { mention: actorId });
  return path;
}

export function emailCodeForm(purpose: EmailPurpose, next: string) {
  return `<form method="post" action="/${purpose === "link" ? "console/email" : "login/email"}/start"><input type="hidden" name="next" value="${esc(next)}"><label>Email address<input type="email" autocomplete="email" inputmode="email" name="email" maxlength="254" required></label><button>Send code</button></form>`;
}

export function loginPage(error = "", status = 200, next = "/", cloudflare = false, email = false) {
  next = safeNext(next);
  return page("Cayapa", `${MARK}<h1>Sign in to Cayapa</h1>
${error ? `<p class="err">${esc(error)}</p>` : ""}
${email ? emailCodeForm("login", next) : ""}
<div class="card"><p><button disabled data-passkey="login" data-next="${esc(next)}">Sign in with a passkey</button></p><p class="who" role="status" data-passkey-status></p></div>
${cloudflare ? `<form method="post" action="/login/cloudflare-start"><input type="hidden" name="next" value="${esc(next)}"><button>Continue with Cloudflare</button></form>` : ""}
<p>New here? <a href="/waitlist">Join the waitlist</a>.</p><p>Have an invitation? <a href="/join">Use your join code</a>.</p>
<details><summary>Sign in with a token instead</summary>
<form method="post" action="/login"><input type="hidden" name="next" value="${esc(next)}"><label for="t">Token</label><input id="t" name="token" type="password" autocomplete="off" required>
<p><button class="secondary">Sign in with token</button></p></form></details>${PASSKEY_SCRIPT}`, status);
}

export function header(me: { actor: { name: string; kind: string }; owner: { name: string } }) {
  const console = me.actor.kind === "person" ? `<a href="/console">Account settings</a>` : "";
  return `<header><nav><a href="/">Conversations</a>${console}</nav><div class="who">Signed in as <b>${esc(me.actor.name)}</b> · ${esc(me.actor.kind)}${me.actor.kind === "agent" ? ` · for ${esc(me.owner.name)}` : ""}
<form method="post" action="/logout" class="inline"><button class="link">Sign out</button></form></div></header>`;
}
