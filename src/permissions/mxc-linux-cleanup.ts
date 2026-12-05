/** Close listeners before removing the directories they use, even when a cleanup step fails. */
export async function runLinuxCleanup(message: string, steps: readonly (() => void | Promise<void>)[]): Promise<void> {
  const failures: unknown[] = [];
  for (const step of steps) {
    try { await step(); } catch (error) { failures.push(error); }
  }
  if (failures.length > 0) throw new AggregateError(failures, message);
}
