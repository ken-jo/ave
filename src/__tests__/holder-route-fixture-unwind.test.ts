// A holder-route fixture that is refused part way leaves nothing running. A relay left behind made the next case's
// own sandbox start fail with "the service is already started", hiding the first failure behind three more.
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startEgressRelayService, stopEgressRelayService } from "../permissions/egress-relay/relay.js";

/** Every directory the fixtures under test made. */
const made = vi.hoisted(() => [] as string[]);
const linux = vi.hoisted(() => ({ refuse: true, liveRuns: [] as string[] }));
vi.mock("node:fs", async (importActual) => {
  const fs = await importActual<typeof import("node:fs")>();
  const mkdtempSync = ((prefix: string, options?: unknown) => {
    const dir = fs.mkdtempSync(join(tmpdir(), basename(prefix)), options as undefined);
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
    if (route !== undefined && linux.refuse) throw new Error("route refused by the fixture test");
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
vi.mock("../permissions/mxc-runtime-root.js", async (importActual) => ({
  ...(await importActual<typeof import("../permissions/mxc-runtime-root.js")>()),
  ...(process.platform === "linux" || process.platform === "darwin" ? {} : {
    currentMxcRuntimeHost: () => ({ cacheHome: process.env.AVE_TEST_SANDBOX_BASE }),
    establishMxcRuntimeRoot: () => process.env.AVE_TEST_SANDBOX_BASE,
    requireMxcContainerStartRoot: () => process.env.AVE_TEST_SANDBOX_BASE,
  }),
  _liveMxcRunRootsForTest: () => linux.liveRuns,
}));

const { MAC_HOLDER_ROUTE, provenMacHolderRoute } = await import("./support/mac-holder-route.js");
const platform = process.platform;
const { provenLinuxHolderRouteFixture } = await (async () => {
  Object.defineProperty(process, "platform", { value: "linux" });
  try {
    return await import("./support/linux-holder-route.js");
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
  }
})();

const routeBasesLeft = () => made.filter((dir) => dir.includes("ave-holder-route-") && existsSync(dir));

afterEach(async () => {
  made.length = 0;
  linux.refuse = true;
  linux.liveRuns = [];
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

  it("leave no relay or route base behind on Linux", async () => {
    await expect(provenLinuxHolderRouteFixture()).rejects.toThrow("route refused by the fixture test");
    expect(made.length).toBeGreaterThan(0);
    expect(routeBasesLeft()).toEqual([]);
    expect(() => startEgressRelayService({ ask: async () => false })).not.toThrow();
  });
});

it("keeps the Linux route directory until a late holder finishes writing", async () => {
  linux.refuse = false;
  const route = await provenLinuxHolderRouteFixture();
  const [base] = routeBasesLeft();
  if (base === undefined) throw new Error("Linux fixture did not create a route base");
  linux.liveRuns = [join(base, "staging", "late-holder")];
  const release = route.release();
  const lastWrite = setImmediate().then(() => {
    try {
      writeFileSync(join(base, "launcher.log"), "holder stopped");
    } finally {
      linux.liveRuns = [];
    }
  });
  await Promise.all([release, lastWrite]);
  expect(routeBasesLeft()).toEqual([]);
});

it("reports an unverified Linux holder and leaves the route directory for diagnosis", async () => {
  linux.refuse = false;
  const route = await provenLinuxHolderRouteFixture();
  const [base] = routeBasesLeft();
  if (base === undefined) throw new Error("Linux fixture did not create a route base");
  const pending = join(base, "staging", "unverified-holder");
  linux.liveRuns = [pending];
  const waitFor = vi.waitFor.bind(vi);
  const shortWait = vi.spyOn(vi, "waitFor").mockImplementation(callback => waitFor(callback, { timeout: 100 }));
  try {
    await expect(route.release()).rejects.toThrow(pending);
    expect(routeBasesLeft()).toEqual([base]);
  } finally {
    shortWait.mockRestore();
    rmSync(base, { recursive: true, force: true });
  }
});
