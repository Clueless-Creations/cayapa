import { appExtension } from "./app-session";
import { ATTENTION_EVENT, EVENTS } from "./events";
import { json, operator, type Env, VERSION } from "./env";
import { OWNER_INBOX_EVENT, ownerInboxEvent, pollOwnerInbox } from "./owner-inbox-events";
import { INSTRUCTIONS } from "./skills";

export const MODERN_VERSION = "2026-07-28";
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const EVENT_EXTENSION = "io.modelcontextprotocol/events";
export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const SUPPORTED = [MODERN_VERSION, ...LEGACY_VERSIONS];
const NAMED = new Set(["tools/call", "prompts/get", "resources/read", "events/poll", "events/stream", "events/subscribe", "events/unsubscribe"]);
type Params = Record<string, any>;
type Id = string | number | null | undefined;

export function modernError(id: Id, code: number, message: string, status = 200, data?: unknown) {
  return json({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } }, status);
}

export function isModern(headers: Headers, method: string, params?: Params) {
  const ver = headers.get("MCP-Protocol-Version");
  return method === "server/discover" || params?._meta?.[VERSION_KEY] !== undefined || (ver !== null && !LEGACY_VERSIONS.includes(ver));
}

export function checkModernHeaders(request: Request, id: Id, method: string, params: Params) {
  const mismatch = () => modernError(id, -32020, "MCP request headers must match the request body", 400);
  const version = params._meta?.[VERSION_KEY];
  const headers = request.headers;
  if (typeof version !== "string" || headers.get("MCP-Protocol-Version") !== version || headers.get("Mcp-Method") !== method) return mismatch();
  if (version !== MODERN_VERSION) return modernError(id, -32022, "Unsupported protocol version", 400, { requested: version, supported: SUPPORTED });
  const capabilities = params._meta?.["io.modelcontextprotocol/clientCapabilities"];
  if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) {
    return modernError(id, -32602, "Per-request clientCapabilities must be an object", 400);
  }
  if (NAMED.has(method)) {
    const name = method === "resources/read" ? params.uri : params.name;
    let mirror = headers.get("Mcp-Name");
    if (mirror?.startsWith("=?base64?") && mirror.endsWith("?=")) {
      try { mirror = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(mirror.slice(9, -2)), c => c.charCodeAt(0))); }
      catch { return mismatch(); }
    }
    if (typeof name !== "string" || mirror !== name) return mismatch();
  }
  return null;
}

export const cacheHints = { ttlMs: 0, cacheScope: "private" };
export function describeServer() {
  return { supportedVersions: SUPPORTED, capabilities: { tools: {}, resources:{}, prompts:{}, extensions:{[EVENT_EXTENSION]:{}, ...appExtension} },
    _meta: { "io.modelcontextprotocol/serverInfo": { name: "cayapa", version: VERSION } }, instructions: INSTRUCTIONS, ...cacheHints };
}

const pollEvent = { ...EVENTS[0], delivery: ["poll"], inputSchema: { type: "object", additionalProperties: false,
  properties: { conversation: { type: "string", minLength: 1, maxLength: 128, description: "Conversation ID returned by a join or list_conversations." } }, required: ["conversation"] } };

export async function modernEvents(env: Env, token: string, id: Id, method: string, p: Params) {
  const complete = (value: object) => json({ jsonrpc: "2.0", id, result: { ...value, resultType: "complete" } });
  if (method === "events/list") {
    if (p.cursor != null) return modernError(id, -32602, "Unknown events list cursor");
    return complete({ events: [pollEvent, ownerInboxEvent] });
  }
  const modes: Record<string, string> = { "events/subscribe": "webhook", "events/unsubscribe": "webhook", "events/stream": "push" };
  if (method !== "events/poll" && !Object.hasOwn(modes, method)) return modernError(id, -32601, "Method not found", 404);
  if (p.name !== ATTENTION_EVENT && p.name !== OWNER_INBOX_EVENT) return modernError(id, -32023, "Unknown event", 200, { kind: "event" });
  if (method !== "events/poll") return modernError(id, -32026, "Choose a supported delivery mode", 200, { feature: "deliveryMode", value: modes[method] });
  if (p.name === OWNER_INBOX_EVENT) {
    if (p.arguments !== undefined && (!p.arguments || typeof p.arguments !== "object" || Array.isArray(p.arguments) || Object.keys(p.arguments).length))
      return modernError(id, -32602, "The owner inbox event has no subscription arguments");
    const result = await pollOwnerInbox(env, token, { cursor: p.cursor, maxEvents: p.maxEvents, maxAgeMs: p.maxAgeMs });
    if (result.ok) return complete(result.value);
    if (result.error.code === "invalid") return modernError(id, -32602, result.error.message);
    if (result.error.code === "unauthorized" || result.error.code === "not_found") return modernError(id, -32024, "Inbox access unavailable");
    return modernError(id, -32603, "Inbox read unavailable", 500);
  }
  const conv = p.arguments?.conversation;
  if (typeof conv !== "string" || !conv.length || conv.length > 128 || Object.keys(p.arguments).length !== 1
    || (p.cursor != null && (typeof p.cursor !== "string" || p.cursor.length > 512))
    || (p.maxEvents !== undefined && (!Number.isSafeInteger(p.maxEvents) || p.maxEvents < 1))
    || (p.maxAgeMs !== undefined && (!Number.isSafeInteger(p.maxAgeMs) || p.maxAgeMs < 0))) {
    return modernError(id, -32602, "Invalid event subscription arguments or replay limits");
  }
  const result = await operator(env).pollAttention(token, conv, p.cursor ?? null, Math.min(p.maxEvents ?? 50, 50), p.maxAgeMs);
  if (result.ok) return complete(result.value);
  if (result.error.code === "not_found" || result.error.code === "unauthorized") return modernError(id, -32024, "Conversation access unavailable");
  return modernError(id, -32603, "Event read unavailable", 500);
}
