import { createServer, type Server } from "node:net";
import { onTestFinished } from "vitest";
import * as fetchLoopback from "../../shared/fetch-loopback-listener.js";
import { readTailnetListenerPortPolicy } from "../../permissions/tailnet-listener-policy.js";

function closeListener(listener: Server): Promise<void> {
  return new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
}

export async function reserveTailnetFixturePort(): Promise<{ port: number; release: () => Promise<void> }> {
  const isAllowed = await readTailnetListenerPortPolicy();
  let rejected: Server | undefined;
  let candidate = createServer();
  try {
    for (;;) {
      const port = await fetchLoopback.listenFetchLoopback(candidate);
      // Keep the rejected port occupied until the kernel has assigned a different one.
      if (rejected) await closeListener(rejected);
      if (isAllowed(port)) {
        const listener = candidate;
        let closing: Promise<void> | undefined;
        const release = () => closing ??= closeListener(listener);
        onTestFinished(release);
        return { port, release };
      }
      rejected = candidate;
      candidate = createServer();
    }
  } catch (error) {
    await Promise.all([candidate, rejected].map((listener) => listener?.listening ? closeListener(listener) : undefined));
    throw error;
  }
}
