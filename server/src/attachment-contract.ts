import { CayapaError } from "./errors";

export const ATTACHMENT_MAX_BYTES = 4 * 1024 * 1024;
export const ATTACHMENT_PART_BYTES = 24 * 1024;
export const ATTACHMENT_MEDIA_TYPES = ["image/png", "image/jpeg", "application/pdf", "text/plain", "text/markdown"] as const;

export function attachmentIds(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 4 || value.some(id => typeof id !== "string" || !/^att_[a-f0-9]{32}$/.test(id)) || new Set(value).size !== value.length) throw new CayapaError("invalid", "Choose up to four different files");
  return value;
}

