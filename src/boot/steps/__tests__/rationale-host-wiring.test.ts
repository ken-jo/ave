import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useTempDirs } from "../../../__tests__/test-helpers.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import { watchPermissionEvents } from "../../../__tests__/support/permission-events.js";
import { bootWindowsHomeDriftFixture } from "../../../__tests__/support/windows-home-drift.js";
import { useConfigurationOwner as registerConfigurationOwner } from "../../../__tests__/support/configuration-owner.js";
import type { BootContext } from "../../context.js";
import { wireRationaleHost } from "../rationale-host-wiring.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function makeContext(home: string) {
  vi.stubEnv("AVE_HOME", home);
  const encryption = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (value: string) => Buffer.from(value),
    decryptStringAsync: async (value: Buffer) => ({ result: value.toString(), shouldReEncrypt: false }),
  };
  const ctx = {
    host: { encryption },
    approvalGate: {},
    permissionManager: {},
    toolRegistry: { getGeneration: vi.fn(() => "registry-1") },
    get rationaleScopeReviewer() {
      throw new Error("Reviewer must be resolved at invocation");
    },
  } as unknown as BootContext;
  return { ctx, home };
}

describe("wireRationaleHost", () => {
  registerConfigurationOwner();
  const temp = useTempDirs("ave-rationale-boot-");
  it.runIf(process.platform === "win32")("keeps rationale unavailable after home drifts during checkpoint key wrapping", async () => {
    const boundary = bootWindowsHomeDriftFixture(temp());
    const { ctx } = makeContext(boundary.home);
    try {
      const wrapKey = vi.spyOn(ctx.host.encryption, "encryptStringAsync").mockImplementation(async value => {
        boundary.restamp();
        return Buffer.from(value);
      });
      await wireRationaleHost(ctx).settled;
      expect(wrapKey).toHaveBeenCalled();
      expect(ctx.rationaleHostService).toBeUndefined();
      expect(readdirSync(join(boundary.home, "rationale-execution", "keys"))).toEqual([]);
    } finally {
      boundary.close();
    }
  });
  it("opens new execution state while leaving a corrupt previous journal in place", async () => {
    const { ctx, home } = makeContext(temp());
    const oldDir = join(home, "rationale");
    mkdirSync(oldDir);
    const legacy = join(oldDir, "invocation-journal-v1.json");
    writeFileSync(legacy, "corrupt");
    const events: Record<string, unknown>[] = [];
    watchPermissionEvents((event) => events.push(event));

    await wireRationaleHost(ctx).settled;
    expect(ctx.rationaleHostService).toBeDefined();
    expect(events).toContainEqual(expect.objectContaining({ event: "rationale_recovery", recovered: 0 }));
    expect(readFileSync(legacy, "utf8")).toBe("corrupt");
  });

  it("leaves rationale authority unavailable when execution recovery fails", async () => {
    const { ctx } = makeContext(temp());
    const createHostService = vi.fn();

    await wireRationaleHost(ctx, {
      createInvocationJournal: () => ({
        commitStart: vi.fn(),
        commitTerminal: vi.fn(),
        recoverAfterCrash: vi.fn(async () => { throw new Error("Corrupt state"); }),
      }),
      createHostService,
    }).settled;

    expect(ctx.rationaleHostService).toBeUndefined();
    expect(createHostService).not.toHaveBeenCalled();
  });

  it("returns while secure storage remains pending", async () => {
    const { ctx } = makeContext(temp());
    const availability = deferred<boolean>();
    ctx.host.encryption.isAsyncEncryptionAvailable = vi.fn(() => availability.promise);

    const wiring = wireRationaleHost(ctx);
    await Promise.resolve();

    expect(ctx.rationaleHostService).toBeUndefined();
    wiring.stop();
    availability.resolve(true);
    await wiring.settled;
  });

  it("publishes rationale authority after delayed storage recovery", async () => {
    const { ctx } = makeContext(temp());
    const availability = deferred<boolean>();
    ctx.host.encryption.isAsyncEncryptionAvailable = vi.fn(() => availability.promise);
    const recoverAfterCrash = vi.fn(async () => ({ recovered: 0 }));
    const service = { shutdown: vi.fn() };
    const createHostService = vi.fn(() => service as never);

    const wiring = wireRationaleHost(ctx, {
      createInvocationJournal: () => ({
        commitStart: vi.fn(),
        commitTerminal: vi.fn(),
        recoverAfterCrash,
      }),
      createHostService,
    });
    expect(ctx.rationaleHostService).toBeUndefined();

    availability.resolve(true);
    await wiring.settled;

    expect(recoverAfterCrash).toHaveBeenCalledOnce();
    expect(createHostService).toHaveBeenCalledOnce();
    expect(ctx.rationaleHostService).toBe(service);
  });

  it("logs the unavailable event when storage open rejects", async () => {
    const { ctx } = makeContext(temp());
    ctx.host.encryption.isAsyncEncryptionAvailable = vi.fn(async () => {
      throw new Error("Storage unavailable");
    });
    const events: Record<string, unknown>[] = [];
    watchPermissionEvents((event) => events.push(event), "warn");

    await wireRationaleHost(ctx).settled;

    expect(ctx.rationaleHostService).toBeUndefined();
    expect(events).toContainEqual(expect.objectContaining({
      event: "rationale_unavailable",
      reasonCode: "execution-state-unavailable",
    }));
  });

  it("does not recover or start after shutdown wins a pending open", async () => {
    const { ctx, home } = makeContext(temp());
    const availability = deferred<boolean>();
    const encryption = deferred<void>();
    ctx.host.encryption.isAsyncEncryptionAvailable = vi.fn(() => availability.promise);
    ctx.host.encryption.encryptStringAsync = vi.fn(async (value: string) => {
      await encryption.promise;
      return Buffer.from(value);
    });
    const recoverAfterCrash = vi.fn(async () => ({ recovered: 0 }));
    const createHostService = vi.fn();
    const wiring = wireRationaleHost(ctx, {
      createInvocationJournal: () => ({
        commitStart: vi.fn(),
        commitTerminal: vi.fn(),
        recoverAfterCrash,
      }),
      createHostService,
    });

    await vi.waitFor(() => expect(ctx.host.encryption.isAsyncEncryptionAvailable).toHaveBeenCalledOnce());
    wiring.stop();
    availability.resolve(true);
    await vi.waitFor(() => expect(ctx.host.encryption.encryptStringAsync).toHaveBeenCalledOnce());
    encryption.resolve();
    await wiring.settled;

    const keyDir = join(home, "rationale-execution", "keys");
    expect(readdirSync(keyDir)).toEqual([]);
    expect(existsSync(join(keyDir, "store-data.safe-storage-key"))).toBe(false);
    expect(existsSync(join(keyDir, "invocation-execution.key.safe-storage"))).toBe(false);
    expect(recoverAfterCrash).not.toHaveBeenCalled();
    expect(createHostService).not.toHaveBeenCalled();
    expect(ctx.rationaleHostService).toBeUndefined();
  });
});
