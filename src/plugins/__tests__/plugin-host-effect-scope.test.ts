import { describe, expect, it, vi } from "vitest";
import { HostApiGenerationScope } from "../plugin-host-effect-scope.js";
import type { PluginRuntimeGenerationAccess } from "../plugin-host-generation.js";
import { surroundingSwitchOff } from "../switched-off-call.js";

function generationAccess(activeGenerationId: { current: string }): PluginRuntimeGenerationAccess {
  return {
    getActive: vi.fn(() => undefined),
    isExactAdmitted: vi.fn((_pluginId, generationId) =>
      generationId === activeGenerationId.current),
    acquire: vi.fn(async () => { throw new Error("not used"); }),
    acquireExact: vi.fn(async (_pluginId, generationId) => {
      if (generationId !== activeGenerationId.current) throw new Error("not active");
      return {
        generation: { generationId } as never,
        release: vi.fn(),
      };
    }),
    runWithLease: vi.fn(async (_lease, operation) => operation()),
  };
}

describe("HostApiGenerationScope", () => {
  it("runs each disposer once on retirement and retries only the ones that failed", () => {
    const scope = new HostApiGenerationScope("sampleportal");
    let flakyCalls = 0;
    const steady = vi.fn();
    scope.registerDisposer(steady);
    scope.registerDisposer(() => {
      flakyCalls += 1;
      if (flakyCalls === 1) throw new Error("transient cleanup failure");
    });
    expect(scope.retire()).toHaveLength(1);
    expect(scope.retire()).toEqual([]);
    expect(steady).toHaveBeenCalledTimes(1);
    expect(flakyCalls).toBe(2);
    expect(scope.retire()).toEqual([]);
    expect(flakyCalls).toBe(2);
  });

  it("rejects preparing writes and admits them only after exact publish", async () => {
    const active = { current: "g1" };
    const scope = new HostApiGenerationScope("sampleportal");
    const set = vi.fn(async () => undefined);
    const onChange = vi.fn(() => () => {});
    const api = scope.wrapHostApi({ config: { get: vi.fn(), set, onChange } } as never);
    const changed = vi.fn();
    api.config.onChange("mode", changed);
    expect(onChange).toHaveBeenCalledOnce();
    expect(() => api.config.set("mode", "remote")).toThrow(/replacement generation is preparing/);
    expect(set).not.toHaveBeenCalled();
    scope.bindGeneration(generationAccess(active), "g1");
    scope.publish();
    await api.config.set("mode", "remote");
    expect(set).toHaveBeenCalledWith("mode", "remote");
  });

  it("lets a tool call made by a callback end with the extension's switch-off", async () => {
    const scope = new HostApiGenerationScope("sampleportal");
    const access = generationAccess({ current: "g1" });
    const { signal } = new AbortController();
    vi.mocked(access.acquireExact).mockResolvedValue({ generation: {} as never, switchedOff: signal, release: vi.fn() });
    scope.bindGeneration(access, "g1");
    scope.publish();
    let seen: AbortSignal | undefined;
    await scope.wrapCallback(() => { seen = surroundingSwitchOff(); })();
    expect(seen).toBe(signal);
  });

  it("admits callbacks only for the exact active generation and disposes exact resources", async () => {
    const active = { current: "g1" };
    const scope = new HostApiGenerationScope("sampleportal");
    const access = generationAccess(active);
    const callback = vi.fn();
    const dispose = vi.fn();
    scope.registerDisposer(dispose);
    scope.bindGeneration(access, "g1");
    scope.publish();

    await scope.wrapCallback(callback)("first");
    expect(callback).toHaveBeenCalledWith("first");
    expect(access.runWithLease).toHaveBeenCalledTimes(1);
    active.current = "g2";
    await scope.wrapCallback(callback)("stale");
    expect(callback).toHaveBeenCalledTimes(1);

    scope.supersede();
    scope.retire();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("rejects detached HostApi calls after supersede without a live exact admission", () => {
    const active = { current: "g1" };
    const access = generationAccess(active);
    const admitted = vi.mocked(access.isExactAdmitted);
    admitted.mockReturnValue(false);
    const scope = new HostApiGenerationScope("sampleportal");
    const getSecret = vi.fn(() => null);
    const api = scope.wrapHostApi({ getSecret } as never);
    scope.bindGeneration(access, "g1");
    scope.publish();
    scope.supersede();

    expect(() => api.getSecret("plugin.sampleportal.token")).toThrow(/retired generation/);
    expect(getSecret).not.toHaveBeenCalled();
  });

  it("discards a failed candidate and rejects its late work", () => {
    const scope = new HostApiGenerationScope("sampleportal");
    const dispose = vi.fn();
    const api = scope.wrapHostApi({ getSecret: vi.fn(() => null) } as never);
    scope.registerDisposer(dispose);
    scope.discard();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(() => api.getSecret("plugin.sampleportal.token")).toThrow(/retired generation/);
  });

  it("removes and restores generation-owned published effects", () => {
    const active = { current: "g1" };
    const scope = new HostApiGenerationScope("sampleportal");
    const publish = vi.fn();
    const remove = vi.fn();
    scope.stagePublish(publish);
    scope.onSupersede(remove);
    scope.bindGeneration(generationAccess(active), "g1");

    scope.publish();
    scope.supersede();
    scope.resume();

    expect(publish).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("refuses a path the effect SOT does not list, which is what covers callTool", () => {
    // callTool is a UI bridge, not a HostApi member; preparation must not acquire its authority.
    const scope = new HostApiGenerationScope("sampleportal");
    const callTool = vi.fn();
    const api = scope.wrapHostApi({ callTool } as never);

    expect(() => (api as unknown as { callTool: () => void }).callTool()).toThrow(
      /replacement generation is preparing/,
    );
    expect(callTool).not.toHaveBeenCalled();
  });

  it("refuses any other unlisted path the same way", () => {
    // Every path absent from the effect table must be refused, including unknown members.
    const scope = new HostApiGenerationScope("sampleportal");
    const invented = vi.fn();
    const api = scope.wrapHostApi({ someFutureMember: invented } as never);

    expect(() => (api as unknown as { someFutureMember: () => void }).someFutureMember()).toThrow(
      /replacement generation is preparing/,
    );
    expect(invented).not.toHaveBeenCalled();
  });
});
