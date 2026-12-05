// A holder-route fixture that is refused part way leaves nothing running. A relay left behind made the next case's
// own sandbox start fail with "the service is already started", hiding the first failure behind three more.
import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startEgressRelayService, stopEgressRelayService } from "../permissions/egress-relay/relay.js";

/** Every directory the fixtures under test made. */
const made = vi.hoisted(() => [] as string[]);
vi.mock("node:fs", async (importActual) => {
  const fs = await importActual<typeof import("node:fs")>();
  const mkdtempSync = ((prefix: string, options?: unknown) => {
    const dir = fs.mkdtempSync(prefix, options as undefined);
    made.push(dir);
    return dir;
  }) as typeof fs.mkdtempSync;
  return { ...fs, default: { ...fs, mkdtempSync }, mkdtempSync };
});

vi.mock("../permissions/holder-label-sweep.js", async (importActual) => ({
  ...(await importActual<typeof import("../permissions/holder-label-sweep.js")>()),
  verifyHolderSweepHelper: vi.fn(() => {
    throw new Error("helper refused by the fixture test");
  }),
}));
vi.mock("../permissions/linux-holder-route.js", async (importActual) => ({
  ...(await importActual<typeof import("../permissions/linux-holder-route.js")>()),
  setProvenLinuxHolderRoute: vi.fn((route: unknown) => {
    if (route !== undefined) throw new Error("route refused by the fixture test");
  }),
}));
vi.mock("../permissions/mxc-linux.js", async (importActual) => ({
  ...(await importActual<typeof import("../permissions/mxc-linux.js")>()),
  requireMxcLinuxShellPrograms: vi.fn(async () => ({ helper: "/fixture/helper" })),
  linuxHolderBwrap: vi.fn(() => ({})),
}));
vi.mock("../permissions/mxc-linux-holder-launch.js", async (importActual) => ({
  ...(await importActual<typeof import("../permissions/mxc-linux-holder-launch.js")>()),
  establishLinuxCaptureFolder: vi.fn(() => "/fixture/capture"),
}));

const { MAC_HOLDER_ROUTE, provenMacHolderRoute } = await import("./support/mac-holder-route.js");
const { LINUX_HOLDER_ROUTE, provenLinuxHolderRouteFixture } = await import("./support/linux-holder-route.js");

const routeBasesLeft = () => made.filter((dir) => dir.includes("ave-holder-route-") && existsSync(dir));

afterEach(async () => {
  made.length = 0;
  await stopEgressRelayService();
  vi.unstubAllEnvs();
});

describe("holder-route fixtures refused part way", () => {
  it.runIf(MAC_HOLDER_ROUTE)("leave no relay or route base behind on macOS", () => {
    expect(() => provenMacHolderRoute()).toThrow("helper refused by the fixture test");
    expect(made.length).toBeGreaterThan(0);
    expect(routeBasesLeft()).toEqual([]);
    expect(() => startEgressRelayService({ ask: async () => false })).not.toThrow();
  });

  it.runIf(LINUX_HOLDER_ROUTE)("leave no relay or route base behind on Linux", async () => {
    await expect(provenLinuxHolderRouteFixture()).rejects.toThrow("route refused by the fixture test");
    expect(made.length).toBeGreaterThan(0);
    expect(routeBasesLeft()).toEqual([]);
    expect(() => startEgressRelayService({ ask: async () => false })).not.toThrow();
  });
});
