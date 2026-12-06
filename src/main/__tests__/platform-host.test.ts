// Platform host members delegate to their owners on win32 and are bare on POSIX, on every host.
import { beforeEach, describe, expect, it, vi } from "vitest";

const owners = vi.hoisted(() => ({
  withLocalityDecision: vi.fn((fn: () => unknown) => fn()),
  retryOnTransientFsLock: vi.fn((op: () => Promise<unknown>) => op()),
  chmodSync: vi.fn(),
}));
vi.mock("../../shared/local-path-io.js", () => ({ withLocalityDecision: owners.withLocalityDecision }));
vi.mock("../../lib/transient-fs-lock-retry.js", () => ({ retryOnTransientFsLock: owners.retryOnTransientFsLock }));
vi.mock("node:fs", async (importOriginal) => ({ ...await importOriginal<typeof import("node:fs")>(), chmodSync: owners.chmodSync }));

const { platformHost, platformHostFor } = await import("../platform-host.js");

beforeEach(() => vi.clearAllMocks());

describe("platformHostFor(win32)", () => {
  const host = platformHostFor("win32");

  it("runs fn inside the local-path-io locality decision", () => {
    const fn = () => 7;
    expect(host.withLocality(fn)).toBe(7);
    expect(owners.withLocalityDecision).toHaveBeenCalledExactlyOnceWith(fn);
  });

  it("retries transient locks through the owner with the given attempts", async () => {
    const op = async () => "ok";
    await expect(host.retryTransientLock(op, 3)).resolves.toBe("ok");
    expect(owners.retryOnTransientFsLock).toHaveBeenCalledExactlyOnceWith(op, { attempts: 3 });
  });

  it("never chmods", () => {
    host.chmodPrivate("C:\\x", 0o700);
    expect(owners.chmodSync).not.toHaveBeenCalled();
  });
});

describe.each(["darwin", "linux"] as const)("platformHostFor(%s)", (os) => {
  const host = platformHostFor(os);

  it("calls fn bare, without a locality decision", () => {
    const thenable = Promise.resolve(1);
    expect(host.withLocality(() => thenable)).toBe(thenable);
    expect(owners.withLocalityDecision).not.toHaveBeenCalled();
  });

  it("runs the operation once without the retry owner", async () => {
    const op = vi.fn(async () => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); });
    await expect(host.retryTransientLock(op, 3)).rejects.toThrow("busy");
    expect(op).toHaveBeenCalledOnce();
    expect(owners.retryOnTransientFsLock).not.toHaveBeenCalled();
  });

  it("chmods with the exact mode", () => {
    host.chmodPrivate("/tmp/x", 0o700);
    expect(owners.chmodSync).toHaveBeenCalledExactlyOnceWith("/tmp/x", 0o700);
  });
});

describe("platformHost", () => {
  it("follows process.platform on every access", () => {
    const original = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
    try {
      for (const os of ["win32", "linux"] as const) {
        Object.defineProperty(process, "platform", { configurable: true, value: os });
        expect(platformHost.withLocality).toBe(platformHostFor(os).withLocality);
      }
    } finally {
      Object.defineProperty(process, "platform", original);
    }
  });
});
