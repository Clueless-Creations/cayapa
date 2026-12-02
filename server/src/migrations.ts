function checksum(value: string): string {
  let hash = 14695981039346656037n;
  for (const byte of new TextEncoder().encode(value)) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 1099511628211n);
  return hash.toString(16).padStart(16, "0");
}

export function applyMigration(
  storage: DurableObjectStorage,
  id: string,
  definition: string,
  at: number,
  apply: () => void = () => { storage.sql.exec(definition); },
): void {
  storage.sql.exec("CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL)");
  storage.transactionSync(() => {
    const prior = storage.sql.exec<{ checksum: string }>("SELECT checksum FROM schema_migrations WHERE id = ?", id).toArray()[0];
    const expected = checksum(definition);
    if (prior) {
      if (prior.checksum !== expected) throw new Error(`Migration ${id} changed after it was applied`);
      return;
    }
    apply();
    storage.sql.exec("INSERT INTO schema_migrations (id, checksum, applied_at) VALUES (?, ?, ?)", id, expected, at);
  });
}
