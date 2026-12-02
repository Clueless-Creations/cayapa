import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import { operator, readBody, type Env } from "./env";
import { hashToken } from "./store";
import { esc, form, page, redirect, safeNext, sessionCookie } from "./ui";

const START_COOKIE = "__Host-cayapa_access_start";
const SESSION_LIMIT_MS = 8 * 60 * 60 * 1000;
const keysByIssuer = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

export function accessConfig(env: Env, origin: string) {
  if (origin !== env.PUBLIC_URL) return null;
  const { CF_ACCESS_ISSUER: issuer, CF_ACCESS_AUD: audience, CF_ACCESS_EMAIL: email, CF_ACCESS_OWNER_ID: owner } = env;
  if (!issuer || !/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/.test(issuer) ||
      !audience || !/^[a-f0-9]{64}$/.test(audience) || !owner || !/^own_[a-f0-9]{32}$/.test(owner) ||
      !email || !/^[^\s@]+@[^\s@]+$/.test(email)) return null;
  return { issuer, audience, email, owner };
}

class KeysUnavailable extends Error {}

function signingKeys(issuer: string) {
  let keys = keysByIssuer.get(issuer);
  if (keys) return keys;
  let retryAfter = 0;
  keys = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer), {
    timeoutDuration: 4000,
    [customFetch]: async (url, options) => {
      if (Date.now() < retryAfter) throw new KeysUnavailable();
      try {
        const response = await fetch(url, options);
        if (response.status !== 200) throw new KeysUnavailable();
        const body = JSON.parse(await readBody(response));
        if (!Array.isArray(body.keys) || !body.keys.length) throw new KeysUnavailable();
        return Response.json(body);
      } catch {
        retryAfter = Date.now() + 15000;
        console.warn("Cloudflare Access signing keys unavailable");
        throw new KeysUnavailable();
      }
    },
  });
  keysByIssuer.set(issuer, keys);
  return keys;
}

function startCookie(nonce: string, maxAge: number) {
  return `${START_COOKIE}=${nonce}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

export async function handleAccess(request: Request, env: Env, url: URL) {
  const config = accessConfig(env, url.origin);
  if (!config) return new Response("Not found", { status: 404 });
  const op = operator(env);
  if (url.pathname === "/login/cloudflare-start") {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const next = safeNext((await form(request)).get("next"));
    const nonce = crypto.randomUUID();
    const attempt = await hashToken(JSON.stringify([nonce, next]));
    const started = await op.beginAccessLogin(attempt, config.owner, request.headers.get("CF-Connecting-IP") || "local");
    if (!started) return page("Try again later", "<p>Too many sign-in attempts. Try again later.</p>", 429);
    const callback = "/login/cloudflare?" + new URLSearchParams({ next });
    return page("Continue with Cloudflare", `<p><a href="${esc(callback)}">Continue with Cloudflare</a></p>`, 200, {
      "Set-Cookie": startCookie(nonce, 300), Refresh: "0; url=" + callback,
    });
  }
  if (request.method !== "GET") return new Response(null, { status: 405 });
  const denied = () => page("Sign-in unavailable", '<p>Cloudflare sign-in could not be completed.</p><p><a href="/">Return to sign-in</a></p>', 403);
  const nonce = (request.headers.get("Cookie") ?? "").split(";").map(c => c.trim()).find(c => c.startsWith(START_COOKIE + "="))?.slice(START_COOKIE.length + 1);
  const jwt = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!nonce || !/^[a-f0-9-]{36}$/.test(nonce) || !jwt || jwt.length > 16384) return denied();
  const next = safeNext(url.searchParams.get("next"));
  try {
    const { payload } = await jwtVerify(jwt, signingKeys(config.issuer), {
      issuer: config.issuer, audience: config.audience, algorithms: ["RS256"],
      requiredClaims: ["exp", "iat", "sub", "email", "type"],
    });
    if (payload.type !== "app" || typeof payload.sub !== "string" || !payload.sub.trim() ||
        payload.email !== config.email || (payload.email_verified !== undefined && payload.email_verified !== true) ||
        !Number.isSafeInteger(payload.exp) || !Number.isSafeInteger(payload.iat) || payload.iat! > Date.now() / 1000) return denied();
    const expiresAt = Math.min(payload.exp! * 1000, Date.now() + SESSION_LIMIT_MS);
    const attempt = await hashToken(JSON.stringify([nonce, next]));
    const token = await op.completeAccessLogin(attempt, config.owner, expiresAt);
    if (!token) return denied();
    const response = redirect(next, { "Set-Cookie": sessionCookie(token, Math.max(0, Math.floor((expiresAt - Date.now()) / 1000))), "Cache-Control": "no-store" });
    response.headers.append("Set-Cookie", startCookie("", 0));
    return response;
  } catch (error) {
    if (error instanceof KeysUnavailable) return page("Sign-in unavailable", '<p>Cloudflare sign-in is temporarily unavailable.</p><p><a href="/">Return to sign-in</a></p>', 503);
    return denied();
  }
}
