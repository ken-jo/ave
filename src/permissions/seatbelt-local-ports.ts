import type { Server } from "node:net";
import { isTailnetListenerPort, onTailnetListenerPortsChanged, tailnetListenerPorts } from "../shared/tailnet-listener-port.js";

// A fixed pool lets new host proxies open while a running shell still uses an immutable profile.
const PROXY_PORT_POOL_START = 44_000;
const PROXY_PORT_POOL = Array.from({ length: 256 }, (_, index) => PROXY_PORT_POOL_START + index);
export interface SeatbeltLocalPortPolicy {
  readonly proxyPort: number;
  readonly reservedPorts: readonly number[];
}

const liveProfiles = new Set<{ readonly deny: ReadonlySet<number>; readonly proxyPort: number }>();
const listeningProxyPorts = new Map<number, number>();
let nextProxyPort = 0;

let readEnabled = (): boolean => false;

export function configureSeatbeltLocalPorts(readSetting: () => boolean): void {
  readEnabled = readSetting;
}

export function seatbeltLocalPortsEnabled(): boolean {
  return readEnabled();
}

export function isSeatbeltListenerPortProtected(port: number): boolean {
  return [...liveProfiles].every(({ deny, proxyPort }) => port !== proxyPort && deny.has(port));
}

onTailnetListenerPortsChanged(() => {
  if (tailnetListenerPorts().some(port => !isSeatbeltListenerPortProtected(port))) {
    throw Object.assign(new Error("Tailnet listener port may be in use by an isolated command block"), { code: "EADDRINUSE" });
  }
});

export function holdSeatbeltLocalPortPolicy(proxyPort: number, sharedProxyPorts: readonly number[]) {
  if (isTailnetListenerPort(proxyPort)) throw new Error("Container proxy port is reserved for Tailnet");
  const pinnedProxyPorts = [...liveProfiles].map(profile => profile.proxyPort);
  const deny = new Set([
    ...tailnetListenerPorts(), ...listeningProxyPorts.keys(), ...pinnedProxyPorts, ...sharedProxyPorts, ...PROXY_PORT_POOL, proxyPort,
  ]);
  const policy: SeatbeltLocalPortPolicy = { proxyPort, reservedPorts: Object.freeze([...deny]) };
  return { ...policy, release: retainSeatbeltLocalPortPolicy(policy) };
}

export function retainSeatbeltLocalPortPolicy({ proxyPort, reservedPorts }: SeatbeltLocalPortPolicy): () => void {
  const policy = { deny: new Set(reservedPorts), proxyPort };
  liveProfiles.add(policy);
  return () => { liveProfiles.delete(policy); };
}

function trackSeatbeltProxyPort(port: number): () => void {
  if (!isSeatbeltListenerPortProtected(port)) throw new Error("Proxy port may be in use by an isolated command block");
  listeningProxyPorts.set(port, (listeningProxyPorts.get(port) ?? 0) + 1);
  return () => {
    const count = listeningProxyPorts.get(port);
    if (count === 1) listeningProxyPorts.delete(port);
    else if (count !== undefined) listeningProxyPorts.set(port, count - 1);
  };
}

function bindLoopback(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      if (address === null || typeof address === "string") reject(new Error("Proxy listener has no TCP address"));
      else resolve(address.port);
    });
  });
}

// A tentative socket cannot forward until its opener receives the registered port.
export async function bindHostProxyLoopback(
  server: Server, assertCanBind?: () => void, isPortAvailable?: (port: number) => boolean,
): Promise<number> {
  assertCanBind?.();
  if (process.platform !== "darwin") return bindLoopback(server, 0);
  for (let attempt = 0; liveProfiles.size === 0; attempt++) {
    const port = await bindLoopback(server, 0);
    if (isSeatbeltListenerPortProtected(port) && (isPortAvailable?.(port) ?? true)) {
      server.once("close", trackSeatbeltProxyPort(port));
      return port;
    }
    // A profile may have been staged during the bind, or the runtime may still hold the port in quarantine.
    await new Promise<void>((resolve, reject) => {
      server.close(error => { if (error) reject(error); else resolve(); });
    });
    if (attempt >= 32 && liveProfiles.size === 0) throw new Error("No unretired loopback port is available");
  }
  for (let attempt = 0; attempt < PROXY_PORT_POOL.length; attempt++) {
    const port = PROXY_PORT_POOL_START + nextProxyPort;
    nextProxyPort = (nextProxyPort + 1) % PROXY_PORT_POOL.length;
    if (isTailnetListenerPort(port) || listeningProxyPorts.has(port)
      || !isSeatbeltListenerPortProtected(port) || isPortAvailable?.(port) === false) continue;
    assertCanBind?.();
    try {
      const bound = await bindLoopback(server, port);
      server.once("close", trackSeatbeltProxyPort(bound));
      return bound;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    }
  }
  throw new Error("No protected proxy port is available");
}
