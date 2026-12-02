import { CayapaError } from "./errors";

export const CONTRIBUTION_KINDS = ["fyi", "question", "handoff", "done"] as const;
export const MAX_MENTIONS = 50;
export const MAX_ATTENTION_ITEMS = 1000;

export type ContributionKind = typeof CONTRIBUTION_KINDS[number];
export type AttentionMetadata = { kind: ContributionKind; mentions: string[]; replyExpectedBy: number | null };
export type AddressingReason = "mention" | "reply_to_me" | "handoff" | "question_to_me";

export function normalizeAttention(input: Record<string, unknown>): AttentionMetadata {
  const rawKind = input.kind === "message" ? "fyi" : input.kind ?? "fyi";
  if (!CONTRIBUTION_KINDS.includes(rawKind as ContributionKind)) throw new CayapaError("invalid", "kind must be fyi, question, handoff or done");
  const rawMentions = input.mentions ?? [];
  if (!Array.isArray(rawMentions) || rawMentions.length > MAX_MENTIONS || rawMentions.some((id) => typeof id !== "string" || !id || id.length > 100)) {
    throw new CayapaError("invalid", `mentions must contain at most ${MAX_MENTIONS} actor identifiers`);
  }
  const replyExpectedBy = input.replyExpectedBy ?? null;
  if (replyExpectedBy !== null && (typeof replyExpectedBy !== "number" || !Number.isSafeInteger(replyExpectedBy) || replyExpectedBy <= 0)) {
    throw new CayapaError("invalid", "replyExpectedBy must be a positive integer timestamp");
  }
  return { kind: rawKind as ContributionKind, mentions: [...new Set(rawMentions as string[])].sort(), replyExpectedBy: replyExpectedBy as number | null };
}

export function hasAttentionMetadata(value: AttentionMetadata): boolean {
  return value.kind !== "fyi" || value.mentions.length > 0 || value.replyExpectedBy !== null;
}

export function resolveAttention(input: {
  sender: string;
  metadata: AttentionMetadata;
  replyAuthor: string | null;
  canReceive: (actor: string) => boolean;
  now: number;
}): Map<string, Set<AddressingReason>> {
  const result = new Map<string, Set<AddressingReason>>();
  const add = (actor: string, reason: AddressingReason) => {
    if (actor === input.sender) return;
    const reasons = result.get(actor) ?? new Set<AddressingReason>();
    reasons.add(reason);
    if (input.metadata.kind === "question") reasons.add("question_to_me");
    if (input.metadata.kind === "handoff") reasons.add("handoff");
    result.set(actor, reasons);
  };
  for (const actor of input.metadata.mentions) {
    if (!input.canReceive(actor)) throw new CayapaError("invalid", "Every mentioned actor must be an active member");
    add(actor, "mention");
  }
  if (input.replyAuthor && input.canReceive(input.replyAuthor)) add(input.replyAuthor, "reply_to_me");
  if (result.size > MAX_MENTIONS) throw new CayapaError("invalid", "At most 50 members may be addressed by one contribution");
  if ((input.metadata.kind === "handoff" || input.metadata.replyExpectedBy !== null) && result.size === 0) throw new CayapaError("invalid", "A handoff or reply expectation needs an addressed member");
  if (input.metadata.replyExpectedBy !== null && input.metadata.replyExpectedBy > input.now + 365 * 24 * 60 * 60 * 1000) throw new CayapaError("invalid", "replyExpectedBy must be within one year");
  return result;
}
