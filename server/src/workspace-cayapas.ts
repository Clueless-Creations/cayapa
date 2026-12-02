import { type Env, operator } from "./env";
import type { Result } from "./operator";
import { esc, form, redirect } from "./ui";

export type Cayapa = { id: string; name: string; isSteward: boolean };
type Channel = { id: string; title: string; home: boolean; joined: boolean; visibility: string; autoJoin: boolean; history: string };
type Render = (title: string, body: string, status?: number) => Response;

const pathMatch = /^\/cayapas\/(cnv_[a-f0-9]{32})(?:\/(channel|invite|join))?$/;
const manageLinks = '<p><a href="/console">Manage unused invite links in the console</a></p>';
const intent = () => `<input type="hidden" name="intentKey" value="${crypto.randomUUID()}">`;
const back = (href: string, label: string) => `<p><a href="${esc(href)}">← ${esc(label)}</a></p>`;

function failure(result: Extract<Result, { ok: false }>, render: Render, returnTo: string, recovery = "") {
  const code = result.error.code;
  const status = code === "not_found" ? 404 : code === "unauthorized" ? 403 : code === "rate_limited" ? 429 : result.error.retryable ? 503 : 400;
  return render("Couldn’t complete that request", `<p class="err" role="alert">${esc(result.error.message)}</p>${recovery}${back(returnTo, "Back")}`, status);
}

export async function cayapaScreen(request: Request, env: Env, url: URL, token: string, cayapas: Cayapa[], render: Render): Promise<Response> {
  const op = operator(env);
  const post = request.method === "POST";
  if (!post && request.method !== "GET") return new Response(null, { status: 405 });
  if (url.pathname === "/cayapas/new") {
    if (!post) return render("Start a cayapa", `${back("/", "Workspace")}<h1>Start a cayapa</h1>
<form method="post" class="stack">${intent()}<label>Name<input type="text" name="name" maxlength="100" required></label><button>Start cayapa</button></form>`);
    const fields = await form(request);
    const result = await op.call(token, "create_cayapa", { name: fields.get("name"), intentKey: fields.get("intentKey") }) as Result<{ id: string }>;
    return result.ok ? redirect(`/cayapas/${result.value.id}`) : failure(result, render, url.pathname);
  }

  const match = pathMatch.exec(url.pathname);
  const home = match && cayapas.find((c) => c.id === match[1]);
  if (!home || !match) return render("Not found", `<h1>Not found</h1>${back("/", "Workspace")}`, 404);
  const [, cayapa, action] = match;
  const path = `/cayapas/${cayapa}`;
  const returnLink = back(path, home.name);
  if (action === "invite" || action === "channel") {
    if (!home.isSteward) return render("Not found", `<h1>Not found</h1>${returnLink}`, 404);
    if (action === "invite") {
      if (!post) return render("Invite someone", `${returnLink}<h1>Invite someone to ${esc(home.name)}</h1>
<p>One person can use this link to join the cayapa and its auto-join channels.</p>
<form method="post" class="stack">${intent()}<label>Link expires in<select name="ttlHours"><option value="24">1 day</option><option value="1">1 hour</option><option value="168">7 days</option></select></label>
<button>Create invite link</button></form>${manageLinks}`);
      const fields = await form(request);
      const result = await op.call(token, "create_invite_link", { cayapa, ttlHours: Number(fields.get("ttlHours")), intentKey: fields.get("intentKey") }) as Result<{ url: string; expiresAt: number }>;
      if (!result.ok) return failure(result, render, url.pathname, manageLinks);
      const expires = new Date(result.value.expiresAt).toISOString();
      return render("Invitation link", `${returnLink}<h1>Invite someone to ${esc(home.name)}</h1><label>Single-use link<input type="text" id="invite-url" readonly value="${esc(result.value.url)}"></label>
<p class="hint">Expires <time datetime="${expires}">${new Date(result.value.expiresAt).toUTCString()}</time>.</p>
<button type="button" data-copy-invite>Copy link</button><p class="hint" role="status" data-copy-status></p>${manageLinks}<script src="/invite.js" defer></script>`);
    }
    if (!post) return render("New channel", `${returnLink}<h1>New channel in ${esc(home.name)}</h1>
<form method="post" class="stack">${intent()}<label>Channel name<input type="text" name="title" maxlength="200" required></label>
<label>Who can join<select name="access"><option value="open">Open — members choose to join</option><option value="auto">Open — new invitees join automatically</option><option value="private">Private — invited members only</option></select></label>
<label>People joining can read<select name="history"><option value="all">All messages</option><option value="new">Messages from the time they join</option></select></label>
<button>Create channel</button></form>`);
    const fields = await form(request);
    const access = fields.get("access");
    if (!["open", "private", "auto"].includes(String(access))) return render("Invalid channel access", `<p class="err">Choose who can join.</p>${returnLink}`, 400);
    const result = await op.call(token, "create_conversation", { cayapa, title: fields.get("title"), visibility: access === "auto" ? "open" : access, autoJoin: access === "auto", history: fields.get("history"), intentKey: fields.get("intentKey") }) as Result<{ id: string }>;
    return result.ok ? redirect(`/c/${result.value.id}`) : failure(result, render, url.pathname);
  }
  const channels = await op.call(token, "list_channels", { cayapa }) as Result<Channel[]>;
  if (!channels.ok) return failure(channels, render, path);
  if (action === "join" && post) {
    const channel = (await form(request)).get("channel");
    if (!channels.value.some((c) => c.id === channel && c.visibility === "open")) return render("Not found", `<h1>Not found</h1>${returnLink}`, 404);
    const result = await op.call(token, "join_channel", { channel });
    return result.ok ? redirect(`/c/${channel}`) : failure(result, render, path);
  }
  if (action || post) return new Response(null, { status: 405 });
  const rows = channels.value.map((c) => {
    const label = c.home ? "# home" : esc(c.title);
    const access = c.home ? "Everyone in this workspace joins" : c.visibility === "private" ? "Private" : c.autoJoin ? "Open · auto-join" : "Open";
    const info = `<div class="hint">${access} · ${c.history === "all" ? "Full history" : "History starts when you join"}</div>`;
    return c.joined
      ? `<div class="card"><a href="/c/${esc(c.id)}">${label}</a>${info}</div>`
      : `<div class="card"><b>${label}</b>${info}<form method="post" action="${path}/join"><input type="hidden" name="channel" value="${esc(c.id)}"><button aria-label="Join ${esc(c.title)}">Join channel</button></form></div>`;
  }).join("");
  return render(home.name, `${back("/", "All cayapas and conversations")}<h1>${esc(home.name)}</h1>
${home.isSteward ? `<p class="row"><a class="btn" href="${path}/invite">Invite someone</a><a class="btn sec" href="${path}/channel">New channel</a></p>` : ""}
<h2>Channels</h2>${rows}<p><a href="/console/cayapa?id=${esc(cayapa)}">Workspace settings</a></p>`);
}
