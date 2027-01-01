import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preparedShellCommand } from "../../tools/prepared-shell-invocation.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useVerifiedAveHomePrivacy as installVerifiedAveHomePrivacy } from "../../__tests__/support/ave-home-privacy.js";
import { initializeRequiredSandbox, shouldSkipNativeSandboxTests } from "../../__tests__/support/native-sandbox.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { registerSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { prepareSandboxFixture } from "../../tools/__tests__/support/prepared-shell.js";
import { spawnWithSandbox } from "../../tools/shell-tools.js";
import {
  annotateWithSandboxViolations,
  buildSandboxConfig,
  getUserReadDenies, getUserWriteDenies, initializeOsSandbox, isOsSandboxActive,
  releaseSandboxForExit, resetOsSandbox, subscribeSandboxViolations,
} from "../os-sandbox.js";
import { openEgressRelay, startEgressRelayService } from "../egress-relay/relay.js";
import { posixContainerOnlyCapability, setActiveSandboxCapability } from "../sandbox-capability.js";


installVerifiedAveHomePrivacy();
const hostPlatform = process.platform;
const commandId = "abcdefghijklmnopqrstuvwxyz";

afterEach(async () => {
  await resetOsSandbox();
  setProcessPlatform(hostPlatform);
});

describe.each(["darwin", "linux"] as const)("%s container relay lifecycle", (platform) => {
  it("subscribes before initialization and reports only attributed relay denials and notices", async () => {
    setProcessPlatform(platform);
    const observation = vi.fn();
    await subscribeSandboxViolations(observation);
    await initializeOsSandbox({}, async () => false);
    const relay = await openEgressRelay(commandId);
    try {
      relay.recordRefusal("example.invalid:443", undefined, "refused for this invocation");
      expect(observation).toHaveBeenLastCalledWith([expect.objectContaining({
        encodedCommand: Buffer.from(commandId).toString("base64"),
      })]);
      setActiveSandboxCapability(posixContainerOnlyCapability(platform));
      relay.recordRefusal("other.example.invalid:443", undefined, "refused after capability publication");
      expect(observation.mock.calls.flatMap(([records]) => records)).toEqual(expect.arrayContaining([
        expect.objectContaining({ encodedCommand: Buffer.from(commandId).toString("base64"), line: expect.stringContaining("refused for this invocation") }),
        expect.objectContaining({ encodedCommand: Buffer.from(commandId).toString("base64"), line: expect.stringContaining("refused after capability publication") }),
      ]));
      const result = await annotateWithSandboxViolations(commandId, "permission denied", "true", ["policy notice"]);
      expect(result).toContain("policy notice");
      expect(result).toContain("refused for this invocation");
    } finally {
      await relay.close();
    }
  });

  it("cleans up before and after an aborted startup and invalidates the session at release", async () => {
    setProcessPlatform(platform);
    await resetOsSandbox();
    const reason = new Error("stop during boot");
    await expect(initializeOsSandbox({}, async () => false, false, AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(isOsSandboxActive()).toBe(false);
    const session = await initializeOsSandbox({}, async () => false);
    expect(session.isCurrent()).toBe(true);
    await releaseSandboxForExit();
    expect(session.isCurrent()).toBe(false);
    await resetOsSandbox();
    expect(isOsSandboxActive()).toBe(false);
  });

  it("does not publish a session when the relay is already owned", async () => {
    setProcessPlatform(platform);
    startEgressRelayService({ ask: async () => false });
    await expect(initializeOsSandbox({}, async () => false)).rejects.toThrow("already started");
    expect(isOsSandboxActive()).toBe(false);
  });


  it("does not open a relay without an ask callback", async () => {
    setProcessPlatform(platform);
    const session = await initializeOsSandbox({});
    expect(session.isCurrent()).toBe(true);
    await expect(openEgressRelay(commandId)).rejects.toThrow("the service is not started");
  });

  it("retains the trusted deny spellings used by future launch policies", async () => {
    setProcessPlatform(platform);
    const denyRead = ["~/sensitive/*"];
    const denyWrite = ["~/settings"];
    await initializeOsSandbox({ denyRead, denyWrite }, async () => false);
    expect(getUserReadDenies()).toEqual(denyRead);
    expect(getUserWriteDenies()).toEqual(denyWrite);
  });

  it("rejects a literal policy path whose expansion would become a pattern", async () => {
    setProcessPlatform(platform);
    using cwd = vi.spyOn(process, "cwd").mockReturnValue("/workspace/[literal]");
    await expect(initializeOsSandbox({ denyRead: ["relative-secret"] }, async () => false))
      .rejects.toThrow("filesystem-expansion-glob");
    expect(cwd).toHaveBeenCalled();
    expect(isOsSandboxActive()).toBe(false);
  });
});

it.runIf(hostPlatform === "darwin" || hostPlatform === "linux")("rejects a direct confined Bash launch without an issued container plan", async () => {
  const cwd = process.cwd();
  const prepared = prepareSandboxFixture("true", cwd);
  const home = preparedShellCommand(prepared).homePath;
  const result = await spawnWithSandbox("true", cwd, [cwd], undefined, prepared, undefined, undefined);
  expect(result).toMatchObject({
    output: expect.stringContaining("POSIX container shell route is unavailable"),
    isError: true,
    metadata: { sandboxed: false, sandboxAttempted: true, isolation: "unavailable" },
  });
  expect(home).toBeDefined();
  expect(existsSync(home ?? "")).toBe(false);
});

describe.skipIf(shouldSkipNativeSandboxTests())("shared config inside a running session", () => {
  it("falls back to the session's user data directory when the settings name none", async () => {
    registerSourceHostResources();
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-userdata-fallback-")));
    const userData = join(root, "userdata");
    const custom = join(root, "custom");
    mkdirSync(userData, { recursive: true });
    mkdirSync(custom, { recursive: true });
    try {
      await initializeRequiredSandbox({ allowedDomains: [], strictAllowlist: true, userDataDir: userData });
      const bare = (entries: readonly (string | { path: string })[]): string[] =>
        entries.map((entry) => (typeof entry === "string" ? entry : entry.path).replace(/\/+$/, ""));
      expect(bare(buildSandboxConfig({}).filesystem.denyRead)).toContain(userData);
      expect(bare(buildSandboxConfig({ userDataDir: custom }).filesystem.denyRead)).not.toContain(userData);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
