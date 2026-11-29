import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useTempDirs } from "../../../__tests__/test-helpers.js";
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
      await wireRationaleHost(ctx);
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

    await wireRationaleHost(ctx);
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
    });

    expect(ctx.rationaleHostService).toBeUndefined();
    expect(createHostService).not.toHaveBeenCalled();
  });
});
