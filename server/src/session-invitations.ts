import { operator, type Env } from "./env";
import type { Result } from "./operator";
import { esc, form, redirect } from "./ui";

type Summary = { id: string; name: string; destination: string };
type Review = {
  status: string;
  conversation: string;
  title?: string;
  workspace?: string | null;
  name?: string;
  newIdentity?: boolean;
  source?: string;
};

export async function sessionInvitations(request: Request, env: Env, url: URL, token: string) {
  const op = operator(env);
  const id = url.searchParams.get("sessionRequest");
  const path = "/invitations?sessionRequest=" + encodeURIComponent(id ?? "");
  const error = (message: string) => `<p class="err" role="alert">${esc(message)}</p>`;
  if (request.method === "POST") {
    if (!id) return error("Choose a session request.");
    const fields = await form(request);
    const decision = fields.get("decision");
    if (decision !== "approve" && decision !== "decline") return error("Choose an action.");
    const result = await op.call(token, decision === "approve" ? "approve_session_join" : "decline_session_join", {
      request: id,
      conversation: fields.get("conversation"),
    });
    return result.ok ? redirect(decision === "approve" ? path : "/invitations") : error(result.error.message);
  }
  const decline = (action: string) =>
    `<form method="post" action="${esc(action)}" class="inline"><button class="secondary" name="decision" value="decline">Decline</button></form>`;
  if (id) {
    const result = (await op.call(token, "review_session_join", { request: id })) as Result<Review>;
    if (!result.ok) return error(result.error.message);
    const row = result.value;
    if (row.status === "joined")
      return '<div class="card"><b>Session approved</b><p>Return to the requesting chat to finish connecting.</p></div>';
    return `<div class="card"><b>${esc(row.source)}</b> requests access to <a href="/c/${esc(row.conversation)}">${esc(row.title)}</a>${row.workspace ? " in <b>" + esc(row.workspace) + "</b>" : ""}.
<div class="disclosure">${row.newIdentity ? "Create a separate work session named" : "Admit the existing work session"} <b>${esc(row.name)}</b>. ${row.newIdentity ? "The new session is authorized for 30 days. " : ""}It can read new messages and post in this conversation.</div>
<form method="post" action="${esc(path)}" class="inline"><input type="hidden" name="conversation" value="${esc(row.conversation)}"><button name="decision" value="approve">Approve session</button></form>
${decline(path)}</div>`;
  }
  const result = (await op.call(token, "pending_session_joins")) as Result<Summary[]>;
  if (!result.ok) return error(result.error.message);
  return result.value
    .map((row) => {
      const action = "/invitations?sessionRequest=" + encodeURIComponent(row.id);
      return `<div class="card"><b>${esc(row.name)}</b> requests access to ${esc(row.destination)}. <a href="${esc(action)}">Review session</a> ${decline(action)}</div>`;
    })
    .join("");
}
