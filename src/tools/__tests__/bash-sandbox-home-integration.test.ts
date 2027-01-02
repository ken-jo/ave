import { bindRemoteControllerToSession } from "../../shared/chat-origin.js";
import { runWithEffectGateContext } from "../../permissions/effect-enforcement.js";
import { t } from "../../i18n/index.js";
import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getHostShellExecutionPlan, posixContainerOnlyCapability, setActiveSandboxCapability, setContainerShellSubstrate, setShellSandboxRequestedAtBoot, __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest } from "../../permissions/sandbox-capability.js";
import { prepareMxcPosixShellLaunch } from "../mxc-posix-shell-launch.js";
import { spawnWithSandbox } from "../shell-tools.js";
import { prepareSandboxFixture } from "./support/prepared-shell.js";
import { disposePreparedShellInvocation, preparedShellCommand, type PreparedShellInvocation } from "../prepared-shell-invocation.js";
import { egressInvocationOwner } from "../../permissions/egress-invocations.js";

vi.mock("../mxc-posix-shell-launch.js", () => ({ prepareMxcPosixShellLaunch: vi.fn() }));

function start(command: string, cwd: string, prepared: PreparedShellInvocation, signal?: AbortSignal) {
  return spawnWithSandbox(command, cwd, [cwd], 15, prepared, undefined, undefined, signal, undefined, undefined, undefined, undefined, getHostShellExecutionPlan());
}

describe.skipIf(process.platform === "win32")("spawnWithSandbox isolated HOME", () => {
  beforeEach(() => {
    const platform = process.platform;
    if (platform !== "darwin" && platform !== "linux") throw new Error("Expected a POSIX holder");
    setActiveSandboxCapability(posixContainerOnlyCapability(platform));
    setShellSandboxRequestedAtBoot(true);
    setContainerShellSubstrate(platform, { state: "available" });
    vi.mocked(prepareMxcPosixShellLaunch).mockReset();
  });
  afterEach(() => {
    __resetActiveSandboxCapabilityForTest();
    __resetSandboxRequestedAtBootForTest();
  });
  it("does not launch after cancellation during sandbox preparation", async () => {
    const controller = new AbortController();
    const prepared = prepareSandboxFixture("exit 99", process.cwd());
    const home = preparedShellCommand(prepared).homePath;
    let token: string | undefined;
    vi.mocked(prepareMxcPosixShellLaunch).mockImplementationOnce(async (input) => {
      token = input.egressToken;
      controller.abort();
      controller.signal.throwIfAborted();
      throw new Error("Expected cancellation");
    });
    const result = await start("exit 99", process.cwd(), prepared, controller.signal);
    expect(result).toEqual({
      output: t("sandboxPolicy.containerShellCancelled"), isError: true,
      metadata: { aborted: true, sandboxed: false },
    });
    expect(home).toBeDefined();
    expect(existsSync(home ?? "")).toBe(false);
    expect(token).toBeDefined();
    expect(egressInvocationOwner(token ?? "")).toBeUndefined();
  });

  it("refuses a remote shell when identity changes during asynchronous sandbox preparation", async () => {
    let current = true;
    const binding = { pairingId: "pair", pairingEpoch: 1, shareId: "share", shareEpoch: 1, scope: "scope" };
    const refreshCurrent = vi.fn(async () => current);
    const authority = bindRemoteControllerToSession({ kind: "tailnet-controller", actorId: "tailnet:owner", pairedShare: binding, pairedShareGuard: { isCurrent: () => true, refreshCurrent } }, "main");
    const command = "printf must-not-run", cwd = process.cwd();
    const prepared = prepareSandboxFixture(command, cwd);
    const home = preparedShellCommand(prepared).homePath!;
    vi.mocked(prepareMxcPosixShellLaunch).mockImplementationOnce(async () => { current = false; return { unheldRules: [] as readonly string[] } as Awaited<ReturnType<typeof prepareMxcPosixShellLaunch>>; });
    await expect(runWithEffectGateContext({ headless: false, toolName: "bash", sessionId: "main", permissionContext: { remoteControllerAuthority: authority } }, () => start(command, cwd, prepared))).rejects.toThrow("remote-controller-revoked");
    expect(refreshCurrent).toHaveBeenCalledOnce();
    expect(existsSync(home)).toBe(false);
  });

  it("passes a private HOME and its write grant to the holder", async () => {
    const cwd = process.cwd();
    const command = "printf ready";
    const prepared = prepareSandboxFixture(command, cwd);
    const home = preparedShellCommand(prepared).homePath;
    vi.mocked(prepareMxcPosixShellLaunch).mockRejectedValueOnce(new Error("fixture holder boundary"));
    expect((await start(command, cwd, prepared)).output).toContain("fixture holder boundary");
    expect(home).toBeDefined();
    expect(home).not.toBe(process.env.HOME);
    expect(prepareMxcPosixShellLaunch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      env: expect.objectContaining({ HOME: home }), allowWrite: expect.arrayContaining([home]),
    }), expect.anything());
    expect(existsSync(home ?? "")).toBe(false);
  });

  it("claims once before a pending holder preparation and retains HOME until that work settles", async () => {
    const cwd = process.cwd(), command = "printf ready";
    const prepared = prepareSandboxFixture(command, cwd);
    const path = preparedShellCommand(prepared).homePath!;
    let rejectPreparation: (error: Error) => void = () => { throw new Error("Holder was not prepared"); };
    vi.mocked(prepareMxcPosixShellLaunch).mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectPreparation = reject; }));
    const controller = new AbortController();
    const pending = start(command, cwd, prepared, controller.signal);
    await expect(start(command, cwd, prepared)).rejects.toThrow(/already been claimed/);
    controller.abort(); disposePreparedShellInvocation(prepared);
    expect(existsSync(path)).toBe(true);
    expect(prepareMxcPosixShellLaunch).toHaveBeenCalledOnce();
    rejectPreparation(new Error("cancelled holder preparation"));
    expect((await pending).metadata.aborted).toBe(true);
    expect(existsSync(path)).toBe(false);
  });
});
