import { applyMigration } from "./migrations";
import { ATTENTION_SCHEMA, ATTENTION_SCAN_SCHEMA, CONNECTION_READ_SCHEMA } from "./attention-storage";
import { WAKE_SCHEMA, WAKE_BUDGET_INDEX_SCHEMA } from "./wake";
import { CREATION_SCHEMA } from "./creation-storage";
import { INVITATION_BUDGET_SCHEMA } from "./invitation-budget";

const OPAQUE_CONTENT_SCHEMA = "ALTER TABLE contributions ADD COLUMN content TEXT;";

export function applyDurableProfileMigrations(storage: DurableObjectStorage, now: () => number): void {
  applyMigration(storage, "001-connection-attention", ATTENTION_SCHEMA, now());
  applyMigration(storage, "002-wake-delivery", WAKE_SCHEMA, now());
  applyMigration(storage, "003-bounded-attention-scan", ATTENTION_SCAN_SCHEMA, now());
  applyMigration(storage, "004-connection-read-index", CONNECTION_READ_SCHEMA, now());
  applyMigration(storage, "005-wake-budget-indexes", WAKE_BUDGET_INDEX_SCHEMA, now());
  applyMigration(storage, "006-opaque-content", OPAQUE_CONTENT_SCHEMA, now());
  applyMigration(storage, "008-standing-creation-grants", CREATION_SCHEMA, now());
  applyMigration(storage, "009-invitation-attempt-budget", INVITATION_BUDGET_SCHEMA, now());
}
