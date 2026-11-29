import type { Server } from "node:net";

const MAX_BIND_ATTEMPTS = 16;

export async function bindContainmentListener(
  server: Server,
  excludedPorts?: readonly [number, number],
): Promise<number> {
  for (let attempt = 0; attempt < MAX_BIND_ATTEMPTS; attempt++) {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (address !== null && typeof address !== "string" &&
      (excludedPorts === undefined || address.port < excludedPorts[0] || address.port > excludedPorts[1])) {
      return address.port;
    }
    await new Promise<void>((resolve, reject) => {
      server.close(error => { if (error) reject(error); else resolve(); });
    });
  }
  throw new Error("The containment listener could not bind outside the proxy permit range");
}
