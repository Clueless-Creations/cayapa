import { CayapaError } from "./errors";

export type WakeMechanism = "signed_webhook" | "grok_webhook" | "mcp_events";
export type WakeDestination = { url: string; secret: string | null; previousSecret?: string; previousSecretUntil?: number };
export type WakeTransport = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
export type WakeDeliveryOutcome = { accepted: boolean; permanent: boolean; outcome: string; retryAfterMs?: number };

const MAX_RESPONSE_BYTES = 4096;
const TIMEOUT_MS = 5000;
const encoder = new TextEncoder();

export function validateWakeUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) throw new CayapaError("invalid", "Enter a public HTTPS destination");
  let url: URL;
  try { url = new URL(value); } catch { throw new CayapaError("invalid", "Enter a public HTTPS destination"); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.port && url.port !== "443"
    || host.endsWith(".") || !host.includes(".") || host.includes(":") || host.startsWith("[")
    || /^\d+(\.\d+){3}$/.test(host) || /(^|\.)(localhost|local|internal|test|invalid|example)$/.test(host)
    || host === "metadata.google.internal" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new CayapaError("invalid", "Destination must use public HTTPS on its standard port without an IP literal or redirect");
  }
  return url.toString();
}

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) throw new Error();
    return Uint8Array.from(atob(normalized), (c) => c.charCodeAt(0));
  } catch { throw new CayapaError("invalid", "Signing secret must contain valid base64 key material"); }
}

export function validateWakeSecret(mechanism: WakeMechanism, value: unknown, allowMissing = false): string | null {
  if ((value === undefined || value === null || value === "") && allowMissing) return null;
  if (typeof value !== "string" || value.length > 1024 || /[\r\n]/.test(value)) throw new CayapaError("invalid", "A valid destination secret is required");
  if (mechanism === "grok_webhook") {
    if (value.length < 16) throw new CayapaError("invalid", "A valid destination secret is required");
    return value;
  }
  if (mechanism === "mcp_events" && !value.startsWith("whsec_")) throw new CayapaError("invalid", "MCP signing secrets must start with whsec_");
  const bytes = decodeBase64(value.startsWith("whsec_") ? value.slice(6) : value);
  if (bytes.length < 24 || bytes.length > 64) throw new CayapaError("invalid", "Signing secrets must contain between 24 and 64 bytes");
  return value;
}

export function validEncryptionKey(value?: string): boolean {
  try { return !!value && decodeBase64(value).length === 32; } catch { return false; }
}

async function encryptionKey(value?: string): Promise<CryptoKey> {
  if (!validEncryptionKey(value)) throw new CayapaError("unavailable", "Wake delivery encryption is not configured");
  return crypto.subtle.importKey("raw", decodeBase64(value!), "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptDestination(value: WakeDestination, key: string | undefined, context: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(context) }, await encryptionKey(key), encoder.encode(JSON.stringify(value)));
  return JSON.stringify({ v: 1, iv: btoa(String.fromCharCode(...iv)), data: btoa(String.fromCharCode(...new Uint8Array(ciphertext))) });
}

export async function decryptDestination(value: string, key: string | undefined, context: string): Promise<WakeDestination> {
  try {
    const sealed = JSON.parse(value);
    if (sealed.v !== 1) throw new Error();
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: decodeBase64(sealed.iv), additionalData: encoder.encode(context) }, await encryptionKey(key), decodeBase64(sealed.data));
    const target = JSON.parse(new TextDecoder().decode(plain));
    return { url: validateWakeUrl(target.url), secret: typeof target.secret === "string" ? target.secret : null,
      ...(typeof target.previousSecret === "string" && typeof target.previousSecretUntil === "number"
        ? { previousSecret: target.previousSecret, previousSecretUntil: target.previousSecretUntil } : {}) };
  } catch { throw new CayapaError("unavailable", "Wake destination could not be opened; ask the owner to configure it again"); }
}

export async function wakeFingerprint(value: unknown): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("");
}

export function maskWakeTarget(value: string): string {
  const host = new URL(value).hostname;
  return host.length > 48 ? host.slice(0, 45) + "…" : host;
}

async function signedHeaders(secret: string, eventId: string, signedAt: number, body: string, subscriptionId: string): Promise<Record<string, string>> {
  const bytes = decodeBase64(secret.startsWith("whsec_") ? secret.slice(6) : secret);
  const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const timestamp = String(Math.floor(signedAt / 1000));
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(`${eventId}.${timestamp}.${body}`));
  return {
    "webhook-id": eventId,
    "webhook-timestamp": timestamp,
    "webhook-signature": "v1," + btoa(String.fromCharCode(...new Uint8Array(signature))),
    "X-MCP-Subscription-Id": subscriptionId,
  };
}

async function boundedText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) { await reader.cancel(); throw new Error("response_limit"); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

function equalChallenge(expected: string, actual: unknown): boolean {
  if (typeof actual !== "string" || actual.length > 256) return false;
  const left = encoder.encode(expected);
  const right = encoder.encode(actual);
  let different = left.length ^ right.length;
  for (let i = 0; i < left.length; i++) different |= left[i] ^ (right[i] ?? 0);
  return different === 0;
}

export async function deliverWake(input: {
  mechanism: WakeMechanism;
  destination: WakeDestination;
  subscriptionId: string;
  eventId: string;
  occurredAt: number;
  now: number;
  payload: Record<string, unknown>;
  verification?: boolean;
  transport?: WakeTransport;
  beforeSend?: () => boolean;
}): Promise<WakeDeliveryOutcome> {
  const url = validateWakeUrl(input.destination.url);
  if (!input.destination.secret) return { accepted: false, permanent: true, outcome: "missing_secret" };
  const challenge = input.verification ? crypto.randomUUID() : null;
  const value = challenge ? { type: "verification", challenge } : {
    eventId: input.eventId,
    name: input.payload.pending === true ? "cayapa.owner.attention" : "cayapa.attention.requested",
    timestamp: new Date(input.occurredAt).toISOString(),
    data: input.payload,
    cursor: null,
  };
  const body = JSON.stringify(value);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (input.mechanism === "grok_webhook") headers.Authorization = "Bearer " + input.destination.secret;
  else {
    Object.assign(headers, await signedHeaders(input.destination.secret, input.eventId, input.now, body, input.subscriptionId));
    if (input.destination.previousSecret && Number(input.destination.previousSecretUntil) > input.now) {
      const previous = await signedHeaders(input.destination.previousSecret, input.eventId, input.now, body, input.subscriptionId);
      headers["webhook-signature"] += " " + previous["webhook-signature"];
    }
  }
  try {
    if (input.beforeSend && !input.beforeSend()) return { accepted: false, permanent: true, outcome: "authorization_changed" };
    const response = await (input.transport ?? fetch)(url, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (response.status >= 300 && response.status < 400) { await response.body?.cancel(); return { accepted: false, permanent: true, outcome: "redirect_rejected" }; }
    if (input.mechanism === "grok_webhook" && response.ok && response.status !== 200) {
      await response.body?.cancel();
      return { accepted: false, permanent: true, outcome: `http_${response.status}` };
    }
    if (response.ok) {
      if (challenge && input.mechanism !== "grok_webhook") {
        let answer: unknown;
        try { answer = JSON.parse(await boundedText(response)).challenge; } catch { return { accepted: false, permanent: true, outcome: "challenge_failed" }; }
        if (!equalChallenge(challenge, answer)) return { accepted: false, permanent: true, outcome: "challenge_failed" };
      } else await response.body?.cancel();
      return { accepted: true, permanent: false, outcome: input.verification ? "verified" : "accepted" };
    }
    await response.body?.cancel();
    const retry = response.headers.get("Retry-After");
    const retrySeconds = retry !== null && /^\d+$/.test(retry) ? Number(retry) : null;
    const retryAt = retry && retrySeconds === null ? Date.parse(retry) : NaN;
    const retryAfterMs = retrySeconds !== null ? Math.min(retrySeconds * 1000, 3600000) : Number.isFinite(retryAt) ? Math.min(Math.max(retryAt - input.now, 0), 3600000) : undefined;
    const permanent = response.status < 500 && response.status !== 408 && response.status !== 425 && response.status !== 429;
    return { accepted: false, permanent, outcome: `http_${response.status}`, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  } catch {
    return { accepted: false, permanent: false, outcome: "network_or_timeout" };
  }
}
