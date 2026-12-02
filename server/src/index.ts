import { OAuthError, OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { type Env, VERSION, bearer, json, operator } from "./env";
import { handleAttachmentHttp } from "./attachment-http";
import { handleHtml } from "./html";
import { handleAdmin, handleApi } from "./http";
import { handleMcp } from "./mcp";
import type { Result } from "./operator";
import { SKILLS, skillBody } from "./skills";
import { protocolCapabilities } from "./durable-send";

export { Operator } from "./operator";

type GrantProps = { cayapaToken: string; actorId: string };

const app = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/capabilities") return request.method === "GET"
      ? json(protocolCapabilities())
      : new Response("Method not allowed", { status: 405, headers: { Allow: "GET" } });
    if (url.pathname === "/health") return json({ ok: true, service: "cayapa", version: VERSION, deployment: env.WORKER_VERSION?.id, revision: env.WORKER_VERSION?.tag });
    if (url.pathname.startsWith("/v0/")) return handleApi(request, env, url.pathname.slice(4));
    if (url.pathname === "/skills") return json({ skills: SKILLS.map((k) => ({ name: k.name, description: k.description, url: `${env.PUBLIC_URL}/skills/${k.name}` })) });
    if (url.pathname.startsWith("/skills/")) {
      const skill = SKILLS.find((k) => k.name === url.pathname.slice("/skills/".length));
      if (!skill) return new Response("Not found", { status: 404 });
      return new Response(`---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n${skillBody(skill, env.PUBLIC_URL)}\n`, { headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "public, max-age=300" } });
    }
    if (url.pathname === "/admin/bootstrap" || url.pathname === "/admin/join-codes" || url.pathname === "/admin/wake-reconcile") return handleAdmin(request, env, url.pathname);
    if (url.pathname.startsWith("/attachments/") || url.pathname.endsWith("/attachments")) {
      const response = await handleAttachmentHttp(request, env, url);
      if (response) return response;
    }
    return handleHtml(request, env, url);
  },
};

const mcpOverOAuth = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleMcp(request, env, (ctx.props as GrantProps | undefined)?.cayapaToken ?? "");
  },
};

let provider: OAuthProvider<Env> | null = null;

function oauthProvider(env: Env): OAuthProvider<Env> {
  provider ??= new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: mcpOverOAuth,
    defaultHandler: app,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    scopesSupported: ["cayapa", "offline_access"],
    resourceMetadata: { resource: `${env.PUBLIC_URL}/mcp`, authorization_servers: [env.PUBLIC_URL] },
    clientIdMetadataDocumentEnabled: true,
    accessTokenTTL: 3600,
    refreshTokenTTL: 90 * 86400,
    refreshTokenIdleTTL: 30 * 86400,
    tokenExchangeCallback: async ({ grantType, props }) => {
      if (grantType !== "refresh_token") return;
      const who = (await operator(env).call((props as GrantProps).cayapaToken, "whoami")) as Result;
      if (!who.ok && who.error.code === "unauthorized") throw new OAuthError("invalid_grant", { description: "This agent's access was revoked or expired." });
      if (!who.ok) throw new OAuthError("temporarily_unavailable", { description: "Try again shortly." });
    },
  });
  return provider;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.hostname === "cayapa.dev") {
      if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
      const asset = await env.ASSETS.fetch(new Request(url, { method: request.method }));
      const headers = new Headers(asset.headers);
      headers.set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("Referrer-Policy", "no-referrer");
      return new Response(asset.body, { status: asset.status, headers });
    }
    const token = bearer(request);
    if (["/mcp","/mcp/apps"].includes(url.pathname) && token?.startsWith("cyp_")) return handleMcp(request, env, token);
    return oauthProvider(env).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
