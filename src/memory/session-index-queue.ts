// A batch may contain several commands. Serialize at the transaction boundary,
// including reads, so a queued command never observes an unpublished generation.
let pending: Promise<void> | undefined;
let publication: Promise<void> | undefined;
let finishPublication: (() => void) | undefined;

function finishTransaction(): void {
  finishPublication?.();
  finishPublication = undefined;
  publication = undefined;
}

export function runIndexTransaction<T>(work: () => Promise<T>): Promise<T> {
  const result = pending ? pending.then(work) : work();
  const tail = result.then(finishTransaction, finishTransaction);
  pending = tail;
  void tail.then(() => { if (pending === tail) pending = undefined; });
  return result;
}

/** Called once by the transaction that starts staging an incremental update. */
export function beginIndexPublication(): void {
  publication = new Promise<void>(resolve => { finishPublication = resolve; });
}

/** Do not wait for a read, an inventory pass, a rebuild or the rest of the queue. */
export function activeIndexPublication(): Promise<void> | undefined {
  return publication;
}

export async function indexTransactionsIdle(): Promise<void> {
  while (pending) await pending;
}
