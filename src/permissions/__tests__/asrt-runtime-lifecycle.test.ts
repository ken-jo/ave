import { afterEach, describe, expect, it, vi } from "vitest";
import { useVerifiedAveHomePrivacy as installVerifiedAveHomePrivacy } from "../../__tests__/support/ave-home-privacy.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { prepareSandboxFixture } from "../../tools/__tests__/support/prepared-shell.js";
import { spawnWithSandbox } from "../../tools/shell-tools.js";
import {
  annotateWithSandboxViolations, cleanupAsrtSandboxAfterCommand, filesystemSandboxBlockForCommand,
  getUserReadDenies, getUserWriteDenies, initializeAsrtSandbox, isAsrtSandboxActive,
  releaseAsrtSandboxForExit, resetAsrtSandbox, subscribeAsrtViolations, wrapToolCommand, wrapWorkerCommand,
} from "../asrt-sandbox.js";
import { openEgressRelay, startEgressRelayService } from "../egress-relay/relay.js";
import { posixContainerOnlyCapability, setActiveSandboxCapability } from "../sandbox-capability.js";

vi.mock("@anthropic-ai/sandbox-runtime", () => { throw new Error("The wrap runtime loaded on POSIX"); });
vi.mock("@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-manager.js", () => { throw new Error("The wrap manager loaded on POSIX"); });

installVerifiedAveHomePrivacy();
const hostPlatform = process.platform;
const commandId = "abcdefghijklmnopqrstuvwxyz";

afterEach(async () => {
  await resetAsrtSandbox();
  setProcessPlatform(hostPlatform);
});

describe.each(["darwin", "linux"] as const)("%s container relay lifecycle", (platform) => {
  it("subscribes before initialization and reports only attributed relay denials and notices", async () => {
    setProcessPlatform(platform);
    const observation = vi.fn();
    await subscribeAsrtViolations(observation);
    await initializeAsrtSandbox({}, async () => false);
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
      expect(await filesystemSandboxBlockForCommand(commandId, "true", process.cwd())).toBeUndefined();
      await cleanupAsrtSandboxAfterCommand();
    } finally {
      await relay.close();
    }
  });

  it("cleans up before and after an aborted startup and invalidates the session at release", async () => {
    setProcessPlatform(platform);
    await resetAsrtSandbox();
    const reason = new Error("stop during boot");
    await expect(initializeAsrtSandbox({}, async () => false, false, AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(isAsrtSandboxActive()).toBe(false);
    const session = await initializeAsrtSandbox({}, async () => false);
    expect(session.isCurrent()).toBe(true);
    await releaseAsrtSandboxForExit();
    expect(session.isCurrent()).toBe(false);
    await resetAsrtSandbox();
    expect(isAsrtSandboxActive()).toBe(false);
  });

  it("does not publish a session when the relay is already owned", async () => {
    setProcessPlatform(platform);
    startEgressRelayService({ ask: async () => false });
    await expect(initializeAsrtSandbox({}, async () => false)).rejects.toThrow("already started");
    expect(isAsrtSandboxActive()).toBe(false);
  });

  it("refuses legacy wrap entry points without a manager or a child start", async () => {
    setProcessPlatform(platform);
    await initializeAsrtSandbox({}, async () => false);
    const options = { commandId, filesystem: { allowWrite: [], allowRead: [] } };
    await expect(wrapToolCommand("true", options)).rejects.toThrow("requires a host-issued container plan");
    await expect(wrapWorkerCommand("true", options)).rejects.toThrow("wrap runtime is unavailable");
  });

  it("does not open a relay without an ask callback", async () => {
    setProcessPlatform(platform);
    const session = await initializeAsrtSandbox({});
    expect(session.isCurrent()).toBe(true);
    await expect(openEgressRelay(commandId)).rejects.toThrow("the service is not started");
  });

  it("retains the trusted deny spellings used by future launch policies", async () => {
    setProcessPlatform(platform);
    const denyRead = ["~/sensitive/*"];
    const denyWrite = ["~/settings"];
    await initializeAsrtSandbox({ denyRead, denyWrite }, async () => false);
    expect(getUserReadDenies()).toEqual(denyRead);
    expect(getUserWriteDenies()).toEqual(denyWrite);
  });

  it("rejects a literal policy path whose expansion would become a pattern", async () => {
    setProcessPlatform(platform);
    using cwd = vi.spyOn(process, "cwd").mockReturnValue("/workspace/[literal]");
    await expect(initializeAsrtSandbox({ denyRead: ["relative-secret"] }, async () => false))
      .rejects.toThrow("filesystem-expansion-glob");
    expect(cwd).toHaveBeenCalled();
    expect(isAsrtSandboxActive()).toBe(false);
  });
});

it.runIf(hostPlatform === "darwin" || hostPlatform === "linux")("rejects a direct confined Bash launch without an issued container plan", async () => {
  const cwd = process.cwd();
  const prepared = prepareSandboxFixture("true", cwd);
  await expect(spawnWithSandbox("true", cwd, [cwd], undefined, prepared)).rejects.toMatchObject({
    name: "PosixShellPlanRequiredError",
    message: "A confined POSIX Bash launch requires a host-issued container plan",
  });
});
