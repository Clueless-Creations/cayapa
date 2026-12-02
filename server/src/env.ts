import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { Operator } from "./operator";

export interface Env {
  WORKER_VERSION?: WorkerVersionMetadata;
  MIGRATION_010_PITR?: string;
  MIGRATION_011_PITR?: string;
  ASSETS: Fetcher;
  OPERATOR: DurableObjectNamespace<Operator>;
  ADMIN_TOKEN?: string;
  CF_ACCESS_ISSUER?: string;
  CF_ACCESS_AUD?: string;
  MIGRATION_012_PITR?: string;
  MIGRATION_013_PITR?: string;
  MIGRATION_014_PITR?: string;
  EMAIL?: { send(message: {from: string; to: string; subject: string; text: string}): Promise<unknown> };
  EMAIL_FROM?: string;
  CF_ACCESS_EMAIL?: string;
  CF_ACCESS_OWNER_ID?: string;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  PUBLIC_URL: string;
  SIGNUP?: string;
  WAKE_ENCRYPTION_KEY?: string;
  WAKE_DELIVERY?: string;
  OWNER_NOTICES?: string;
}

export const VERSION = "0.2.0";

export function operator(env: Env) {
  return env.OPERATOR.get(env.OPERATOR.idFromName("operator"));
}

export function bearer(request: Request): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get("Authorization") ?? "");
  return match ? match[1] : null;
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

export const MAX_BODY_BYTES = 65536;

export class BodyTooLarge extends Error {}

export async function readBody(request: Request | Response, decoding?: TextDecoderOptions): Promise<string> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > MAX_BODY_BYTES) throw new BodyTooLarge();
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", decoding).decode(bytes);
}

export function tooLarge(): Response {
  return json({ ok: false, error: { code: "invalid", message: `Request body exceeds ${MAX_BODY_BYTES} bytes`, retryable: false } }, 413);
}
