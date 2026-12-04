import { TAILNET_PORT_CONFINED_WORKER_RANGE } from "../shared/tailnet-observer-config.js";
import { getWindowsProxyPortRange } from "./asrt-sandbox.js";

/** Read once per selection or admission so every candidate is tested against the same permit. */
export async function readTailnetListenerPortPolicy(): Promise<(port: number) => boolean> {
  if (process.platform !== "win32") return () => true;

  const [first, last] = getWindowsProxyPortRange();
  return port => port < first || port > last;
}

export async function assertTailnetListenerPortAllowed(port: number): Promise<void> {
  const isAllowed = await readTailnetListenerPortPolicy();
  if (!isAllowed(port)) throw new Error(TAILNET_PORT_CONFINED_WORKER_RANGE);
}
