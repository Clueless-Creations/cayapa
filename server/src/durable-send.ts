import { attachmentIds, ATTACHMENT_MAX_BYTES, ATTACHMENT_PART_BYTES, ATTACHMENT_MEDIA_TYPES } from "./attachment-contract";
import { CayapaError } from "./errors";
import { collectionCapabilities } from "./collection-contract";
import { normalizeAttention } from "./attention";
import { CONTENT_ENCODINGS, MAX_CONTENT_BYTES, normalizeSendBody } from "./content";
import { creationCapabilities } from "./creation-policy";

export const PROTOCOL_VERSION = "0.2";

const SEND_KEYS = new Set(["conversation", "intentKey", "text", "content", "replyTo", "corrects", "kind", "mentions", "replyExpectedBy","attachments"]);

export function protocolCapabilities() {
  return {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: { ownerInbox: { version: "1" }, attachments: { version: "1", maxFiles:4, maxBytes:ATTACHMENT_MAX_BYTES, partBytes:ATTACHMENT_PART_BYTES, mediaTypes:ATTACHMENT_MEDIA_TYPES }, content: { encodings: [...CONTENT_ENCODINGS], maxEnvelopeBytes: MAX_CONTENT_BYTES }, collectionPage: collectionCapabilities(), agentCreation: creationCapabilities() },
  };
}

export function validateSendFields(input: Record<string, unknown>): void {
  if (Object.keys(input).some((key) => !SEND_KEYS.has(key))) throw new CayapaError("invalid", "Unsupported send field");
}

export async function prepareDurableSend(a: Record<string, unknown>, hash: (value: string) => Promise<string>): Promise<Record<string, unknown>> {
  validateSendFields(a);
  const files = attachmentIds(a.attachments);
  const manifest = files.length ? ["cayapa-attachments-1",files] : [];
  const body = normalizeSendBody(a);
  const attention = normalizeAttention(a);
  if (body.content !== undefined) {
    const content = body.content;
    const digest = await hash(JSON.stringify([
      "cayapa-content-1", a.conversation, content.mediaType, content.encoding, content.data, content.fallback ?? null,
      a.replyTo ?? null, a.corrects ?? null, attention.kind, attention.mentions, attention.replyExpectedBy, ...manifest,
    ]));
    return { ...a, ...body, ...attention, digest, digestVersion: 3 };
  }
  const legacy = [a.conversation, a.text, a.replyTo ?? null, a.corrects ?? null];
  const [legacyDigest, digest] = await Promise.all([
    hash(JSON.stringify([...legacy,...manifest])),
    hash(JSON.stringify([...legacy, attention.kind, attention.mentions, attention.replyExpectedBy,...manifest])),
  ]);
  return { ...a, ...attention, legacyDigest, digest, digestVersion: 2 };
}

