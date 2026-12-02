export const COLLECTIONS = ["agents", "conversations", "members", "invitations", "connections", "subscriptions", "receipts", "contributions", "inbox", "creation_targets"] as const;
export const COLLECTION_MAX_ITEMS = 50;
export const COLLECTION_MAX_BYTES = 65536;
export const COLLECTION_CURSOR_AGE = 86400000;

export function collectionCapabilities() {
  return { version: "1", maxItems: COLLECTION_MAX_ITEMS, maxValueBytes: COLLECTION_MAX_BYTES,
    cursorMaxAgeMs: COLLECTION_CURSOR_AGE, collections: [...COLLECTIONS] };
}
