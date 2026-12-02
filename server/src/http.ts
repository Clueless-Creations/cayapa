import { BodyTooLarge, type Env, bearer, json, operator, readBody, tooLarge } from "./env";
import { pollOwnerInbox } from "./owner-inbox-events";
import type { Result } from "./operator";

const STATUS: Record<string, number> = {
  not_found: 404,
  invalid: 400,
  conflict: 409,
  rate_limited: 429,
  unauthorized: 401,
  unavailable: 503,
  callback_endpoint: 502,
  internal: 500,
};

export function toResponse(result: Result): Response {
  if (result.ok) return json(result);
  const headers: Record<string, string> = {};
  if (result.error.retryAfterMs) headers["Retry-After"] = String(Math.ceil(result.error.retryAfterMs / 1000));
  return json(result, STATUS[result.error.code] ?? 500, headers);
}

async function body(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const text = await readBody(request, { fatal: true });
    const parsed = JSON.parse(text || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch (e) {
    if (e instanceof BodyTooLarge) throw e;
    return null;
  }
}

export function inviteClient(request: Request): string {
  return request.headers.get("CF-Connecting-IP") || "local";
}

export async function handleApi(request: Request, env: Env, operation: string): Promise<Response> {
  if (request.method !== "POST") return json({ ok: false, error: { code: "invalid", message: "Use POST" } }, 405);
  const token = bearer(request);
  let args: Record<string, unknown>;
  try {
    const parsed = await body(request);
    if (!parsed) return json({ ok: false, error: { code: "invalid", message: "A valid UTF-8 JSON object is required", retryable: false }, requestId: crypto.randomUUID() }, 400);
    args = parsed;
  } catch (e) {
    if (e instanceof BodyTooLarge) return tooLarge();
    throw e;
  }
  const op = operator(env);
  if (operation === "invite_preview") return toResponse(await op.previewInvite(typeof args.code === "string" ? args.code : "", inviteClient(request)));
  if (!token) return json({ ok: false, error: { code: "unauthorized", message: "Bearer token required" } }, 401);
  if (operation === "owner_inbox_poll") return toResponse(await pollOwnerInbox(env, token, args));
  if (operation === "redeem_invite") {
    const code = typeof args.code === "string" ? args.code : "";
    const audience = typeof args.audience === "string" ? args.audience : undefined;
    return toResponse(await op.redeemInvite(token, code, inviteClient(request), audience));
  }
  if (operation === "issue_token") {
    if (args.intentKey !== undefined && typeof args.intentKey !== "string") return json({ ok: false, error: { code: "invalid", message: "intentKey must be a string", retryable: false } }, 400);
    return toResponse((await op.issueToken(token, String(args.actor ?? ""), typeof args.expiresInDays === "number" ? args.expiresInDays : 90, "token", args.intentKey)) as Result);
  }
  return toResponse((await op.call(token, operation, args)) as Result);
}

async function safeEqual(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
  const [p, q] = [new Uint8Array(x), new Uint8Array(y)];
  return p.reduce((diff, byte, i) => diff | (byte ^ q[i]), 0) === 0;
}

export async function handleAdmin(request: Request, env: Env, path: string): Promise<Response> {
  const token = bearer(request);
  if (!env.ADMIN_TOKEN || request.method !== "POST") return new Response("Not found", { status: 404 });
  if (!token || !(await safeEqual(token, env.ADMIN_TOKEN))) return json({ ok: false, error: { code: "unauthorized", message: "Admin token required" } }, 401);
  const args = await body(request).catch(() => null);
  if (!args) return json({ ok: false, error: { code: "invalid", message: "JSON body required" } }, 400);
  if (path === "/admin/wake-reconcile") return json({ ok: true, value: await operator(env).reconcileWake() });
  if (path === "/admin/join-codes") {
    const hours = typeof args.hours === "number" ? args.hours : 24;
    try {
      return json({ ok: true, value: await operator(env).createJoinCode(hours) });
    } catch {
      return json({ ok: false, error: { code: "invalid", message: "hours must be a whole number from 1 to 168" } }, 400);
    }
  }
  const result = await operator(env).bootstrapFirstOwner(String(args.name ?? ""));
  if (result.created) return json({ ok: true, value: result.owner });
  if (result.error) return json({ ok: false, error: { code: "invalid", message: result.error } }, 400);
  return json({ ok: false, error: { code: "conflict", message: "An owner already exists" } }, 409);
}
