import { CayapaError } from "./errors";

export const MAX_TEXT_BYTES = 8192;
export const MAX_CONTENT_BYTES = 8192;
export const CONTENT_ENCODINGS = ["utf-8", "base64"] as const;
export const MEDIA_TYPE_PATTERN = "^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}(?![\\s\\S])";

export type Content = {
  mediaType: string;
  encoding: typeof CONTENT_ENCODINGS[number];
  data: string;
  fallback?: string;
};

export type SendBody = { text: string; content?: never } | { content: Content; text?: never };

const CONTENT_KEYS = new Set(["mediaType", "encoding", "data", "fallback"]);
const mediaTypePattern = new RegExp(MEDIA_TYPE_PATTERN);

function wellFormed(value: string): boolean {
  for (const point of value) {
    const code = point.codePointAt(0)!;
    if (code >= 0xd800 && code <= 0xdfff) return false;
  }
  return true;
}

export function normalizeContent(input: unknown): Content {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new CayapaError("invalid", "content must be an object");
  const value = input as Record<string, unknown>;
  if (Object.keys(value).some((key) => !CONTENT_KEYS.has(key))) throw new CayapaError("invalid", "Unsupported content field");
  if (typeof value.mediaType !== "string" || !mediaTypePattern.test(value.mediaType)) {
    throw new CayapaError("invalid", "content.mediaType must be a lowercase type/subtype without parameters");
  }
  if (!CONTENT_ENCODINGS.includes(value.encoding as Content["encoding"])) throw new CayapaError("invalid", "content.encoding must be utf-8 or base64");
  if (typeof value.data !== "string") throw new CayapaError("invalid", "content.data must be a string");
  const content: Content = { mediaType: value.mediaType, encoding: value.encoding as Content["encoding"], data: value.data };
  if (Object.hasOwn(value, "fallback")) {
    if (typeof value.fallback !== "string" || !value.fallback.trim() || !wellFormed(value.fallback)) {
      throw new CayapaError("invalid", "content.fallback must be nonblank, well-formed Unicode text");
    }
    content.fallback = value.fallback;
  }
  if (new TextEncoder().encode(JSON.stringify(content)).length > MAX_CONTENT_BYTES) {
    throw new CayapaError("invalid", `content envelope must be at most ${MAX_CONTENT_BYTES} serialized UTF-8 bytes`);
  }
  if (content.encoding === "utf-8") {
    if (!wellFormed(content.data)) throw new CayapaError("invalid", "content.data must be well-formed Unicode text");
  } else {
    try {
      if (btoa(atob(content.data)) !== content.data) throw new Error("noncanonical");
    } catch {
      throw new CayapaError("invalid", "content.data must be canonical padded base64");
    }
  }
  return content;
}

export function normalizeSendBody(input: { text?: unknown; content?: unknown }): SendBody {
  const hasText = Object.hasOwn(input, "text");
  const hasContent = Object.hasOwn(input, "content");
  if (hasText === hasContent) throw new CayapaError("invalid", "send requires exactly one of text or content");
  if (hasContent) return { content: normalizeContent(input.content) };
  if (typeof input.text !== "string" || !input.text.trim() || new TextEncoder().encode(input.text).length > MAX_TEXT_BYTES) {
    throw new CayapaError("invalid", `Text must be 1 to ${MAX_TEXT_BYTES} bytes`);
  }
  return { text: input.text };
}
