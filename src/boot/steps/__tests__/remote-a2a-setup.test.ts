import { describe, expect, it, vi } from "vitest";
import type { A2ARemoteRuntime } from "../../../main/a2a-remote-runtime.js";
import type { RemoteA2AActionController } from "../../../main/remote-a2a-action-controller.js";
import type { CreateA2ARemoteRuntimeOptions } from "../../../main/a2a-remote-runtime.js";
import type { A2ARemoteSettings } from "../../../data/settings-store.js";
import { deferredRemoteA2AFactories, remoteA2AStartFailureReason, setupRemoteA2A } from "../remote-a2a-setup.js";

function runtimeDouble(overrides: Partial<{ outboundRouting: boolean; ready: () => Promise<void> }> = {}) {
  const dispose = vi.fn();
  const runtime = {
    gates: { outboundRouting: overrides.outboundRouting ?? true, receiverProfile: false },
    ready: overrides.ready ?? (async () => undefined),
    dispose,
  } as unknown as A2ARemoteRuntime;
  return { runtime, dispose };
}

const controller = {} as RemoteA2AActionController;

function harness() {
  return { audit: vi.fn(), logError: vi.fn() };
}

describe("setupRemoteA2A", () => {
  it("returns nothing and audits nothing when both gates are down", async () => {
    const h = harness();
    const createController = vi.fn();

    await expect(setupRemoteA2A({ createRuntime: () => null, createController, ...h })).resolves.toEqual({});
    expect(createController).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("builds the controller only for the outbound gate", async () => {
    const outbound = runtimeDouble();
    await expect(setupRemoteA2A({
      createRuntime: () => outbound.runtime,
      createController: () => controller,
      ...harness(),
    })).resolves.toEqual({ runtime: outbound.runtime, controller });

    const receiverOnly = runtimeDouble({ outboundRouting: false });
    const createController = vi.fn();
    await expect(setupRemoteA2A({
      createRuntime: () => receiverOnly.runtime,
      createController,
      ...harness(),
    })).resolves.toEqual({ runtime: receiverOnly.runtime });
    expect(createController).not.toHaveBeenCalled();
  });

  it("keeps booting when a switched-on gate has no provisioned config, naming the reason", async () => {
    const h = harness();

    const result = await setupRemoteA2A({
      createRuntime: () => { throw new Error("a2a-remote-outbound-config-incomplete"); },
      createController: () => controller,
      ...h,
    });

    expect(result).toEqual({ startFailureReason: "a2a-remote-outbound-config-incomplete" });
    expect(h.audit).toHaveBeenCalledWith("start-failed:a2a-remote-outbound-config-incomplete");
    expect(h.logError).toHaveBeenCalledTimes(1);
    expect(h.logError.mock.calls[0]?.[1]).toContain("a2a-remote-outbound-config-incomplete");
  });

  it("disposes a runtime whose store failed to open, and drops it", async () => {
    const h = harness();
    const failing = runtimeDouble({ ready: async () => { throw new Error("a2a-remote-store-unreadable"); } });

    await expect(setupRemoteA2A({
      createRuntime: () => failing.runtime,
      createController: () => controller,
      ...h,
    })).resolves.toEqual({ startFailureReason: "a2a-remote-store-unreadable" });
    expect(failing.dispose).toHaveBeenCalledTimes(1);
    expect(h.audit).toHaveBeenCalledWith("start-failed:a2a-remote-store-unreadable");
  });

  it("disposes the runtime when the controller rejects the target registry", async () => {
    const h = harness();
    const built = runtimeDouble();

    await expect(setupRemoteA2A({
      createRuntime: () => built.runtime,
      createController: () => { throw new Error("a2a-remote-target-registry-invalid"); },
      ...h,
    })).resolves.toEqual({ startFailureReason: "a2a-remote-target-registry-invalid" });
    expect(built.dispose).toHaveBeenCalledTimes(1);
    expect(h.audit).toHaveBeenCalledWith("start-failed:a2a-remote-target-registry-invalid");
  });
});

describe("remoteA2AStartFailureReason", () => {
  it("keeps only the runtime's own reason codes and never echoes other text", () => {
    expect(remoteA2AStartFailureReason(new Error("a2a-remote-receiver-secret-missing")))
      .toBe("a2a-remote-receiver-secret-missing");
    expect(remoteA2AStartFailureReason(new Error("ENOENT: /Users/example/.ave/secret")))
      .toBe("a2a-remote-start-failed");
    expect(remoteA2AStartFailureReason("a2a-remote-config-incomplete")).toBe("a2a-remote-start-failed");
  });
});

describe("deferredRemoteA2AFactories", () => {
  const digest = "a".repeat(64);
  const outboundConfig = {
    targets: [{
      targetAgentId: 1, label: "Agent one", interfaceUrl: "https://agent.example.test/a2a", agentCardDigestSha256: digest,
      trustKeyId: 2, credentialBindingId: 3, routePolicyVersion: 4, routePolicyDigestSha256: digest,
      intendedCredentialRevisionId: 11, replayCredentialRevisionIds: [],
    }],
  } as unknown as A2ARemoteSettings;
  // Incomplete on purpose: the real runtime must reject it after OS encryption is confirmed.
  const runtimeOptions = {
    encryption: { isAsyncEncryptionAvailable: async () => true },
    settings: { get: () => ({ targets: [] }), getEncryptedSecret: async () => null },
    agentActionApprover: vi.fn(),
    projectRoot: "/project",
  } as unknown as Omit<CreateA2ARemoteRuntimeOptions, "gates">;

  it("loads neither module and builds nothing while both gates are off", async () => {
    const runtime = vi.fn();
    const controller = vi.fn();
    const factories = deferredRemoteA2AFactories({
      gates: { outboundRouting: false, receiverProfile: false },
      runtime: runtimeOptions,
      controller: () => ({ config: outboundConfig, projectRoot: "/project" }),
      load: { runtime, controller },
    });

    await expect(setupRemoteA2A({ ...factories, ...harness() })).resolves.toEqual({});
    expect(runtime).not.toHaveBeenCalled();
    expect(controller).not.toHaveBeenCalled();
  });

  it("imports the real runtime when a gate is on and surfaces its own start failure", async () => {
    const h = harness();
    const factories = deferredRemoteA2AFactories({
      gates: { outboundRouting: false, receiverProfile: true },
      runtime: runtimeOptions,
      controller: () => ({ config: outboundConfig, projectRoot: "/project" }),
    });

    await expect(setupRemoteA2A({ ...factories, ...h })).resolves.toEqual({
      startFailureReason: "a2a-remote-config-incomplete",
    });
    expect(h.audit).toHaveBeenCalledWith("start-failed:a2a-remote-config-incomplete");
  });

  it("wires the real controller import to the runtime with the gates and the settings read at build time", async () => {
    const outbound = runtimeDouble();
    const createA2ARemoteRuntime = vi.fn(async (_options: CreateA2ARemoteRuntimeOptions) => outbound.runtime);
    const readController = vi.fn(() => ({ config: outboundConfig, projectRoot: "/project" }));
    const gates = { outboundRouting: true, receiverProfile: false };
    const factories = deferredRemoteA2AFactories({
      gates,
      runtime: runtimeOptions,
      controller: readController,
      load: { runtime: async () => ({ createA2ARemoteRuntime }) },
    });

    const setup = await setupRemoteA2A({ ...factories, ...harness() });
    expect(setup.runtime).toBe(outbound.runtime);
    expect(setup.controller?.tasks()).toEqual([]);
    expect(createA2ARemoteRuntime).toHaveBeenCalledWith({ ...runtimeOptions, gates });
    expect(readController).toHaveBeenCalledTimes(1);
  });

  it("surfaces the real controller's own rejection as that reason", async () => {
    const outbound = runtimeDouble();
    const factories = deferredRemoteA2AFactories({
      gates: { outboundRouting: true, receiverProfile: false },
      runtime: runtimeOptions,
      controller: () => ({ config: { targets: [] } as unknown as A2ARemoteSettings, projectRoot: "/project" }),
      load: { runtime: async () => ({ createA2ARemoteRuntime: async () => outbound.runtime }) },
    });

    await expect(setupRemoteA2A({ ...factories, ...harness() })).resolves.toEqual({
      startFailureReason: "a2a-remote-target-registry-invalid",
    });
    expect(outbound.dispose).toHaveBeenCalledTimes(1);
  });

  it("fails with a distinct reason when the controller is built before its module loaded", async () => {
    const factories = deferredRemoteA2AFactories({
      gates: { outboundRouting: true, receiverProfile: false },
      runtime: runtimeOptions,
      controller: () => ({ config: outboundConfig, projectRoot: "/project" }),
    });
    const h = harness();

    await expect(setupRemoteA2A({
      createRuntime: () => runtimeDouble().runtime,
      createController: factories.createController,
      ...h,
    })).resolves.toEqual({ startFailureReason: "a2a-remote-action-controller-not-loaded" });
    expect(remoteA2AStartFailureReason(new Error("a2a-remote-action-controller-not-loaded")))
      .toBe("a2a-remote-action-controller-not-loaded");
  });

  it("reports a failed module import as a start failure instead of booting without remote A2A silently", async () => {
    const h = harness();
    const importError = new Error("Cannot find module chunks/a2a-remote-runtime.js");
    const factories = deferredRemoteA2AFactories({
      gates: { outboundRouting: true, receiverProfile: false },
      runtime: runtimeOptions,
      controller: () => ({ config: outboundConfig, projectRoot: "/project" }),
      load: { runtime: async () => { throw importError; } },
    });

    await expect(setupRemoteA2A({ ...factories, ...h })).resolves.toEqual({ startFailureReason: "a2a-remote-start-failed" });
    expect(h.logError).toHaveBeenCalledWith(importError, expect.stringContaining("a2a-remote-start-failed"));
  });
});
