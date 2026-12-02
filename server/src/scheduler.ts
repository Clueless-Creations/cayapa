export async function acceptAndSchedule<T>(
  storage: DurableObjectStorage,
  accept: () => T | Promise<T>,
  nextDue: () => number | null,
): Promise<T> {
  return storage.transaction(async () => {
    const accepted = await accept();
    const due = nextDue();
    if (due !== null) await storage.setAlarm(Math.max(Date.now() + 1, due));
    else await storage.deleteAlarm();
    return accepted;
  });
}
