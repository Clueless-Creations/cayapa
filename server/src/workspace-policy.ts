import { CayapaError } from "./errors";

export type ChannelOptions = { cayapa: string; visibility: "open" | "private"; autoJoin: boolean; history: "all" | "new" };
export type WorkspaceConversation = { id: string; cayapa: string | null; direct: boolean; history: string | null };

export function parseChannelOptions(input: Record<string, unknown>): ChannelOptions | null {
  if (input.cayapa === undefined) {
    if (input.autoJoin !== undefined || input.visibility !== undefined || input.history !== undefined) throw new CayapaError("invalid", "Channel settings require a cayapa");
    return null;
  }
  const visibility = input.visibility ?? "private";
  if (visibility !== "open" && visibility !== "private") throw new CayapaError("invalid", "visibility must be one of open, private");
  if (input.autoJoin !== undefined && typeof input.autoJoin !== "boolean") throw new CayapaError("invalid", "autoJoin must be a boolean");
  if (typeof input.cayapa !== "string") throw new CayapaError("invalid", "cayapa must be a string");
  const history = input.history ?? (visibility === "open" ? "all" : "new");
  if (history !== "all" && history !== "new") throw new CayapaError("invalid", "history must be one of all, new");
  return { cayapa: input.cayapa, visibility, autoJoin: input.autoJoin ?? false, history };
}

export function validateChannelPolicy(channel: ChannelOptions | null): void {
  if (channel?.autoJoin && channel.visibility !== "open") throw new CayapaError("invalid", "Only open channels can be auto-join");
}

export function validateInvitationPlace(conversation: WorkspaceConversation): void {
  if (conversation.direct) throw new CayapaError("invalid", "Start a separate conversation to include someone else");
  if (conversation.cayapa === conversation.id) throw new CayapaError("invalid", "Use an invite link to join a cayapa");
}

export function permitsWorkspaceInvitation(
  conversation: WorkspaceConversation,
  owner: string,
  invitee: { owner: string; kind: string } | null,
  isCayapaMember: () => boolean,
): boolean {
  if (conversation.cayapa && invitee?.owner !== owner) return invitee?.kind === "person" && isCayapaMember();
  return invitee !== null;
}

export function invitationHistory(conversation: WorkspaceConversation, requested: "all" | "new" | undefined): "all" | "new" {
  return conversation.cayapa && conversation.history === "new" ? "new" : requested ?? "new";
}
