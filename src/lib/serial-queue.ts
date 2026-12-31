export interface SerialQueue {
  <T>(work: () => Promise<T>): Promise<T>;
  /** Wait for work already submitted. Results and errors belong to the individual callers. */
  flush(): Promise<void>;
}

/** In-process FIFO. A rejected task must not wedge later tasks. */
export function createSerialQueue(): SerialQueue {
  let tail = Promise.resolve();
  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = tail.then(() => work());
    tail = next.then(() => undefined, () => undefined);
    return next;
  }
  enqueue.flush = () => tail;
  return enqueue;
}
