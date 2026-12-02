const migrations = { MIGRATION_010_PITR: "010-agent-recipient-purpose", MIGRATION_011_PITR: "011-session-joins", MIGRATION_012_PITR: "012-owner-email", MIGRATION_013_PITR: "013-conversation-files", MIGRATION_014_PITR: "014-owner-inbox" } as const;
const RECOVERY_WINDOW_SECONDS = 30 * 24 * 60 * 60;

type RecoveryStorage = Pick<DurableObjectStorage, "sql" | "getCurrentBookmark" | "getBookmarkForTime">;
type RecoveryEnv = {
  MIGRATION_010_PITR?: string;
  MIGRATION_011_PITR?: string;
  MIGRATION_012_PITR?: string;
  MIGRATION_013_PITR?: string;
  MIGRATION_014_PITR?: string;
  WORKER_VERSION?: WorkerVersionMetadata;
  OAUTH_KV?: Pick<KVNamespace, "put">;
};

async function saveBookmark(storage: RecoveryStorage, objectId: string, env: RecoveryEnv, migration: string) {
  const version = env.WORKER_VERSION;
  if (!version?.id || !env.OAUTH_KV) throw new Error("Recipient migration requires Worker version metadata and recovery receipt storage");
  const capturedAt = Date.now();
  const [bookmark, timeProbe] = await Promise.all([storage.getCurrentBookmark(), storage.getBookmarkForTime(capturedAt)]);
  if (!bookmark || !timeProbe) throw new Error("Recipient migration requires a current PITR bookmark and a successful time lookup");
  const key = "ops:recovery:" + migration + ":" + version.id + ":" + objectId + ":" + bookmark;
  await env.OAUTH_KV.put(key, JSON.stringify({
    migration, objectId, workerVersion: version.id, workerTag: version.tag,
    capturedAt: new Date(capturedAt).toISOString(), bookmark, timeLookupSucceeded: true,
  }), { expirationTtl: RECOVERY_WINDOW_SECONDS });
}

export async function initializeRecipientStorage(storage: RecoveryStorage, objectId: string, env: RecoveryEnv, initialize: () => void) {
  for (const setting of Object.keys(migrations) as (keyof typeof migrations)[]) {
    const mode = env[setting];
    if (mode === undefined) continue;
    const migration = migrations[setting];
    if (mode !== "required") throw new Error("Unrecognized recipient migration recovery mode");
    const tables = storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('actors','owners','meta','schema_migrations')").toArray();
    const hasLedger = tables.some((row) => row.name === "schema_migrations");
    const applied = hasLedger && storage.sql.exec("SELECT 1 FROM schema_migrations WHERE id=?", migration).toArray().length > 0;
    if (tables.length && !applied) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([saveBookmark(storage, objectId, env, migration), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Recipient migration timed out while saving its recovery bookmark")), 10_000);
        })]);
      } finally {
        clearTimeout(timer);
      }
    }
  }
  initialize();
}
