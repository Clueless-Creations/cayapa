import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import type { Result } from "../src/operator";
import type { Env } from "../src/env";
import { COOKIE } from "../src/ui";
import { hashToken } from "../src/store";
import { handleHtml } from "../src/html";

const base = "https://cayapa.test";
const issuer = "https://fixture.cloudflareaccess.com";
const email = "founder@example.test";
const subject = "6c20c56d-c500-4ab9-bdd5-5dc28d96f1d0";
const audience = "4411".repeat(16);
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
const part = (data: unknown) => encode(new TextEncoder().encode(JSON.stringify(data)));
const keyPair = () => crypto.subtle.generateKey({
  name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]),
}, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;

async function assertion(key: CryptoKey, changes: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const payload = { iss: issuer, email, sub: subject, aud: [audience], iat: now - 2, nbf: now - 2, exp: now + 600, type: "app", ...changes };
  const message = part({ alg: "RS256", kid: "fixture", typ: "JWT" }) + "." + part(payload);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(message));
  return message + "." + encode(new Uint8Array(signature));
}

afterEach(() => vi.unstubAllGlobals());

function visit(config: Env, path: string, init: RequestInit = {}) {
  const url = new URL(path, base);
  return handleHtml(new Request(url, { redirect: "manual", ...init }), config, url);
}

const formPost = (next: string, origin = base): RequestInit => ({
  method: "POST", headers: { Origin: origin, "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ next }),
});

async function start(config: Env) {
  const first = await visit(config, "/login/cloudflare-start", formPost("/console"));
  expect(first.status).toBe(200);
  const target = /^0;\s*url=(.+)$/i.exec(first.headers.get("Refresh") ?? "")?.[1];
  if (!target) throw new Error("Missing Access continuation URL");
  const callback = new URL(target, base);
  expect(callback.origin + callback.pathname).toBe(base + "/login/cloudflare");
  expect(callback.searchParams.get("next")).toBe("/console");
  return { path: callback.href, cookie: first.headers.getSetCookie()[0].split(";")[0] };
}

it("opens only the configured existing owner, validates Access before issuing sessions, and revokes the local session on sign-out", async () => {
  const op = env.OPERATOR.get(env.OPERATOR.idFromName("operator"));
  await op.bootstrapOwner("Other synthetic owner");
  const founder = await op.bootstrapOwner("Configured synthetic owner");
  const config = {
    ...env, PUBLIC_URL: base, OPERATOR: env.OPERATOR,
    CF_ACCESS_ISSUER: issuer, CF_ACCESS_AUD: audience, CF_ACCESS_EMAIL: email, CF_ACCESS_OWNER_ID: founder.ownerId,
  } as unknown as Env;
  const keys = await keyPair();
  const jwk = { ...await crypto.subtle.exportKey("jwk", keys.publicKey), kid: "fixture", alg: "RS256", use: "sig" };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    expect(url).toBe(issuer + "/cdn-cgi/access/certs");
    return Response.json({ keys: [jwk] });
  });

  const disabled = { ...config, CF_ACCESS_OWNER_ID: undefined };
  expect((await visit(disabled, "/login/cloudflare")).status).toBe(404);
  expect((await visit(disabled, "/join")).status).toBe(200);
  expect((await visit(config, "/login/cloudflare-start", formPost("/console", "https://other.test"))).status).toBe(403);
  const callback = (path: string, cookie: string, jwt: string) =>
    visit(config, path, { headers: { Cookie: cookie, "Cf-Access-Jwt-Assertion": jwt } });
  const attempt = await start(config);
  const expires = Math.floor(Date.now() / 1000) + 600;
  const valid = await assertion(keys.privateKey, { exp: expires });
  expect((await callback(attempt.path, "", valid)).status).toBe(403);
  const success = await callback(attempt.path, attempt.cookie, valid);
  expect(success.status).toBe(303);
  expect(success.headers.get("Location")).toBe("/console");
  const session = success.headers.getSetCookie().find(c => c.startsWith(COOKIE + "="))?.split(";")[0];
  if (!session) throw new Error("No native session cookie");
  const token = decodeURIComponent(session.slice(session.indexOf("=") + 1));
  const tokenHash = await hashToken(token);
  const expiry = await runInDurableObject(op, (_instance, state) =>
    state.storage.sql.exec("SELECT expires_at FROM credentials WHERE hash = ?", tokenHash).one().expires_at);
  expect(expiry).toBeLessThanOrEqual(expires * 1000);
  const identity = await op.call(token, "whoami") as Result;
  expect(identity.ok && identity.value).toMatchObject({ owner: { id: founder.ownerId } });
  expect((await callback(attempt.path, attempt.cookie, valid)).status).toBe(403);
  const logout = await visit(config, "/logout", { method: "POST", headers: { Origin: base, Cookie: session } });
  expect(logout.status).toBe(303);
  expect((await op.call(token, "whoami")).ok).toBe(false);
  expect((await op.call(founder.token, "whoami")).ok).toBe(true);

  const otherKey = await keyPair();
  const cases = [
    await assertion(keys.privateKey, { sub: "" }),
    await assertion(keys.privateKey, { email_verified: false }),
    await assertion(keys.privateKey, { email: "other@example.test" }),
    await assertion(keys.privateKey, { aud: ["other-application"] }),
    await assertion(keys.privateKey, { iss: "https://other.cloudflareaccess.com" }),
    await assertion(keys.privateKey, { exp: Math.floor(Date.now() / 1000) - 120 }),
    await assertion(otherKey.privateKey),
  ];
  for (const jwt of cases) {
    const next = await start(config);
    const denied = await callback(next.path, next.cookie, jwt);
    expect(denied.status).toBe(403);
    expect(denied.headers.getSetCookie().some(c => c.startsWith(COOKIE + "="))).toBe(false);
  }
});
