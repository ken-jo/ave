import { afterEach, expect, it, vi } from "vitest";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { acquireHostInstanceLock, isHostInstanceLockHeld } from "../host-instance-lock.js";

const platform = process.platform;
const owner = vi.hoisted(() => ({
  acquireProfile: vi.fn<(read: () => void) => Promise<void>>(),
  shutdown: vi.fn<() => Promise<void>>(),
  closeReader: vi.fn(),
  begin: vi.fn(),
}));
vi.mock("../windows-paths/query-core.js", () => ({ windowsQueryCore: () => owner }));
vi.mock("../storage/feature-namespace.js", () => ({ openFeatureNamespace: () => ({ dir: "host-runtime" }) }));
vi.mock("../../shared/ave-home.js", () => ({ requireAveHomeEffectSeal: () => {} }));
vi.mock("../../shared/ave-home-configuration-access.js", () => ({
  AveHomeConfigurationNotOwnerError: class extends Error {},
  setAveHomeConfigurationOwner: vi.fn(),
}));
vi.mock("better-sqlite3", () => ({
  default: class {
    inTransaction = true;
    close = owner.closeReader;
    exec = owner.begin;
    pragma() { return "delete"; }
  },
}));

afterEach(() => {
  setProcessPlatform(platform);
  vi.clearAllMocks();
});

it.each(["reader", "confirmation"])("drains a reserved writer before returning a failed %s to the host", async failure => {
  setProcessPlatform("win32");
  const stopping = deferred<void>();
  const stopped = deferred<void>();
  if (failure === "reader") owner.begin.mockImplementationOnce(() => { throw new Error("read refused"); });
  owner.acquireProfile.mockImplementationOnce(async read => {
    read();
    throw new Error("confirmation refused");
  });
  owner.shutdown.mockImplementationOnce(() => {
    stopping.resolve();
    return stopped.promise;
  });
  const boot = expect(acquireHostInstanceLock()).rejects.toThrow();
  await stopping.promise;
  expect(isHostInstanceLockHeld()).toBe(false);
  expect(owner.closeReader).not.toHaveBeenCalled();
  await expect(acquireHostInstanceLock()).rejects.toThrow("host-already-running");
  stopped.resolve();
  await boot;
  expect(owner.acquireProfile).toHaveBeenCalledOnce();
  expect(owner.shutdown).toHaveBeenCalledOnce();
  expect(owner.closeReader).toHaveBeenCalledOnce();
  expect(isHostInstanceLockHeld()).toBe(false);
});
