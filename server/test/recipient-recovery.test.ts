import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { initializeRecipientStorage } from "../src/recipient-recovery";

const migration = "010-agent-recipient-purpose";

async function inObject(run: (sql: SqlStorage) => Promise<void>) {
  const op = env.OPERATOR.get(env.OPERATOR.newUniqueId());
  await runInDurableObject(op, async (_instance, state: DurableObjectState) => run(state.storage.sql));
}

function fixture(sql: SqlStorage) {
  const getCurrentBookmark = vi.fn(async () => "exact-bookmark");
  const getBookmarkForTime = vi.fn(async (_time: number | Date) => "approximate-probe");
  const put = vi.fn(async (_key: string, _value: string, _options?: KVNamespacePutOptions) => {});
  const storage = { sql, getCurrentBookmark, getBookmarkForTime };
  const config = { MIGRATION_010_PITR: "required", WORKER_VERSION: { id: "version", tag: "tested-head", timestamp: "" }, OAUTH_KV: { put } };
  return { storage, config, put };
}

it.each([["010-agent-recipient-purpose", "MIGRATION_010_PITR"], ["011-session-joins", "MIGRATION_011_PITR"], ["012-owner-email", "MIGRATION_012_PITR"], ["013-conversation-files","MIGRATION_013_PITR"], ["014-owner-inbox","MIGRATION_014_PITR"]])("%s persists the exact bookmark and completes its separate time lookup before initialization", async (migration, flag) => {
  await inObject(async (sql) => {
    sql.exec("DELETE FROM schema_migrations WHERE id=?", migration);
    const { storage, config, put } = fixture(sql);
    let persisted = false;
    put.mockImplementationOnce(async (key, value) => {
      expect(key).toBe(`ops:recovery:${migration}:version:operator:exact-bookmark`);
      expect(JSON.parse(value)).toMatchObject({ migration, objectId: "operator", workerVersion: "version", workerTag: "tested-head", bookmark: "exact-bookmark", timeLookupSucceeded: true });
      expect(storage.getBookmarkForTime).toHaveBeenCalledOnce();
      await Promise.resolve();
      persisted = true;
    });
    const initialize = vi.fn(() => expect(persisted).toBe(true));
    await initializeRecipientStorage(storage, "operator", { ...config, MIGRATION_010_PITR: undefined, [flag]: "required" }, initialize);
    expect(put).toHaveBeenCalledOnce();
    expect(initialize).toHaveBeenCalledOnce();
  });
});

it("migration 010 blocks initialization on PITR or receipt failure, and skips remote recovery for fresh, already upgraded or local objects", async () => {
  await inObject(async (sql) => {
    const { storage, config, put } = fixture(sql);
    const initialize = vi.fn();
    await initializeRecipientStorage(storage, "operator", config, initialize);
    sql.exec("DELETE FROM schema_migrations WHERE id=?", migration);
    await initializeRecipientStorage(storage, "operator", {}, initialize);
    expect(initialize).toHaveBeenCalledTimes(2);
    expect(storage.getCurrentBookmark).not.toHaveBeenCalled();
    initialize.mockClear();
    storage.getBookmarkForTime.mockRejectedValueOnce(new Error("PITR unavailable"));
    await expect(initializeRecipientStorage(storage, "operator", config, initialize)).rejects.toThrow("PITR unavailable");
    expect(put).not.toHaveBeenCalled();
    put.mockRejectedValueOnce(new Error("Receipt unavailable"));
    await expect(initializeRecipientStorage(storage, "operator", config, initialize)).rejects.toThrow("Receipt unavailable");
    await expect(initializeRecipientStorage(storage, "operator", { ...config, OAUTH_KV: undefined }, initialize)).rejects.toThrow("recovery receipt storage");
    expect(initialize).not.toHaveBeenCalled();
  });
  const fresh = env.OPERATOR.get(env.OPERATOR.newUniqueId());
  await runInDurableObject(fresh, async (_instance, state: DurableObjectState) => {
    await state.storage.deleteAll();
    const { storage, config } = fixture(state.storage.sql);
    const initialize = vi.fn();
    await initializeRecipientStorage(storage, "fresh", config, initialize);
    expect(initialize).toHaveBeenCalledOnce();
    expect(storage.getCurrentBookmark).not.toHaveBeenCalled();
  });
});
