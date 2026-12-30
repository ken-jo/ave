import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ reads: 0, floor: [] as string[], bootstrap: undefined as unknown, warnings: [] as string[] }));
vi.mock("../os-sandbox.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../os-sandbox.js")>(), getProtectedReadDenyFloor: () => { h.reads++; return h.floor; },
}));
vi.mock("../mxc-holder-bootstrap.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../mxc-holder-bootstrap.js")>(), resolveOptionalMxcProbeBootstrap: () => h.bootstrap,
}));
vi.mock("../../lib/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/logger.js")>();
  return { ...actual, createLogger: (...args: Parameters<typeof actual.createLogger>) => {
    const log = actual.createLogger(...args);
    return Object.assign(Object.create(log), { warn: (message: string) => { h.warnings.push(message); } });
  } };
});

import { withLocalityDecision } from "../../shared/local-path-io.js";
import { protectedReadDenyMatcher } from "../os-sandbox.js";
import { mxcStartProbeHelper, verifyMxcProbeBootstrap } from "../mxc-holder-bootstrap.js";
import { resolveHostMxcStartProbeHelper } from "../mxc-windows.js";

let root: string;
let helper: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mxc-probe-floor-"));
  mkdirSync(join(root, "resources"));
  helper = join(root, "resources", "ave-job.exe");
  writeFileSync(helper, "pinned helper bytes");
  h.warnings.length = 0;
  h.reads = 0;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const SHA = "4b3a9c17cdb8bd0bbbdf2cdd11e5de9d8b2d5d6a9b1f2e3c4d5e6f708192a3b4";

it("withholds the start-probe grant when the host's protected read floor covers the helper", async () => {
  const { createHash } = await import("node:crypto");
  const sha256 = createHash("sha256").update("pinned helper bytes").digest("hex");
  h.bootstrap = verifyMxcProbeBootstrap(helper, sha256);
  h.floor = [join(root, "elsewhere")];
  expect((await resolveHostMxcStartProbeHelper())?.path).toBe(helper);
  expect(h.reads).toBe(1);
  h.floor = [join(root, "resources")];
  expect(await resolveHostMxcStartProbeHelper()).toBeUndefined();
  h.floor = [helper];
  expect(await resolveHostMxcStartProbeHelper()).toBeUndefined();
  expect(h.reads).toBe(3);
  expect(h.warnings).toEqual([]);
});

it.runIf(process.platform === "win32")("shares physical lookups only inside a single protected-floor judgment", async () => {
  const { createHash } = await import("node:crypto");
  const bootstrap = verifyMxcProbeBootstrap(helper, createHash("sha256").update("pinned helper bytes").digest("hex"));
  h.bootstrap = bootstrap;
  h.floor = Array.from({ length: 50 }, (_, index) => join(root, "elsewhere", String(index)));
  const resolve = vi.spyOn(realpathSync, "native");
  try {
    expect(withLocalityDecision(() => mxcStartProbeHelper(bootstrap, protectedReadDenyMatcher(h.floor)))?.path).toBe(helper);
    const original = resolve.mock.calls.length;
    resolve.mockClear();
    expect((await resolveHostMxcStartProbeHelper())?.path).toBe(helper);
    const shared = resolve.mock.calls.length;
    expect(shared).toBeLessThan(original);
    resolve.mockClear();
    expect((await resolveHostMxcStartProbeHelper())?.path).toBe(helper);
    expect(resolve).toHaveBeenCalledTimes(shared);
  } finally {
    resolve.mockRestore();
  }
});

it("warns by path and reason when the helper at the host path is not the pinned file", async () => {
  h.bootstrap = verifyMxcProbeBootstrap(helper, SHA);
  h.floor = [];
  expect(await resolveHostMxcStartProbeHelper()).toBeUndefined();
  expect(h.warnings).toEqual([`MXC start-probe helper ${helper} is not the pinned ave-job.exe (digest mismatch); capability SIDs not used`]);
});
