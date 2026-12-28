// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxCapabilityInfo } from "../../../../shared/sandbox-capability-info.js";
import { useSandboxCapability } from "../use-sandbox-capability.js";
import type { AveApi } from "../../types.js";
import { fakeAppSettings } from "../../../../../test/renderer/fake-app-settings.js";

const CAPABILITY: SandboxCapabilityInfo = {
  workerRestartPending: false,
  platform: "darwin", enabled: false, available: true, kind: "full", reason: "",
  confines: { filesystem: false, process: false, network: false },
  shell: { state: "off", setting: false, envForced: false, causes: [] },
};

describe("useSandboxCapability", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function watch() {
    const settings = vi.fn<AveApi["onSettingsUpdated"]>(() => vi.fn());
    const onSandboxCapabilityChanged = vi.fn((_: () => void) => vi.fn());
    const read = vi.fn<() => Promise<SandboxCapabilityInfo>>().mockResolvedValue(CAPABILITY);
    const permission = { sandboxCapability: read, onSandboxCapabilityChanged };
    const hook = renderHook(() => useSandboxCapability(permission, settings));
    return { ...hook, read, settingsChanged: () => settings.mock.calls[0][0](fakeAppSettings()),
      statusChanged: onSandboxCapabilityChanged.mock.calls[0][0] };
  }

  it("folds pending settings notifications into an immediate status read", async () => {
    const { result, read, settingsChanged, statusChanged } = watch();
    await act(async () => {});
    read.mockResolvedValueOnce({ ...CAPABILITY, enabled: true });
    await act(async () => {
      settingsChanged();
      statusChanged();
      expect(read).toHaveBeenCalledTimes(2);
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.current.capability?.enabled).toBe(true);
    await act(async () => { statusChanged(); });
    expect(read).toHaveBeenCalledTimes(3);
    expect(result.current.capability).toEqual(CAPABILITY);
  });

  it("refreshes immediately after a settings event and ignores an older pending response", async () => {
    const { result, read, settingsChanged, statusChanged } = watch();
    await act(async () => {});
    let resolve!: (value: SandboxCapabilityInfo) => void;
    read.mockReturnValueOnce(new Promise<SandboxCapabilityInfo>(done => { resolve = done; }));
    await act(async () => { statusChanged(); });
    const fresh = { ...CAPABILITY, enabled: true };
    read.mockResolvedValueOnce(fresh);
    await act(async () => {
      settingsChanged();
      const manual = result.current.refresh();
      expect(read).toHaveBeenCalledTimes(3);
      expect(await manual).toEqual(fresh);
      resolve(CAPABILITY);
    });
    expect(read).toHaveBeenCalledTimes(3);
    expect(result.current.capability).toEqual(fresh);
  });

  it("rechecks settings that changed after a status read", async () => {
    const { read, statusChanged, settingsChanged } = watch();
    await act(async () => {
      statusChanged();
      settingsChanged();
      settingsChanged();
    });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("drops a queued settings notification on unmount", async () => {
    const { read, unmount, settingsChanged } = watch();
    await act(async () => {
      settingsChanged();
      unmount();
    });
    expect(read).toHaveBeenCalledOnce();
  });

  it("reports initial query uncertainty and clears it when a bounded retry succeeds", async () => {
    const permission = { sandboxCapability: vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(CAPABILITY) };
    const { result } = renderHook(() => useSandboxCapability(permission));
    await act(async () => {});
    expect(result.current.capability).toBeNull();
    expect(result.current.statusQueryFailed).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(permission.sandboxCapability).toHaveBeenCalledTimes(2);
    expect(result.current.statusQueryFailed).toBe(false);
    expect(result.current.capability).toEqual(CAPABILITY);
  });

  it("stops after three attempts and can recover through an explicit retry", async () => {
    const permission = { sandboxCapability: vi.fn().mockRejectedValue(new Error("offline")) };
    const { result } = renderHook(() => useSandboxCapability(permission));
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(permission.sandboxCapability).toHaveBeenCalledTimes(3);
    expect(result.current.statusQueryFailed).toBe(true);
    permission.sandboxCapability.mockResolvedValue(CAPABILITY);
    await act(async () => { await result.current.refresh(); });
    expect(result.current.statusQueryFailed).toBe(false);
    expect(result.current.capability).toEqual(CAPABILITY);
  });

  it("re-reads the snapshot when main reports a sandbox status change, and stops listening on unmount", async () => {
    const settled: SandboxCapabilityInfo = { ...CAPABILITY, enabled: true };
    let notify: (() => void) | undefined;
    const unsubscribe = vi.fn();
    const permission = {
      sandboxCapability: vi.fn().mockResolvedValueOnce(CAPABILITY).mockResolvedValue(settled),
      onSandboxCapabilityChanged: vi.fn((cb: () => void) => { notify = cb; return unsubscribe; }),
    };
    const { result, unmount } = renderHook(() => useSandboxCapability(permission));
    await act(async () => {});
    expect(result.current.capability).toEqual(CAPABILITY);
    expect(notify).toBeTypeOf("function");
    await act(async () => { notify?.(); });
    expect(permission.sandboxCapability).toHaveBeenCalledTimes(2);
    expect(result.current.capability).toEqual(settled);
    unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("cancels pending retries when the surface unmounts", async () => {
    const permission = { sandboxCapability: vi.fn().mockRejectedValue(new Error("offline")) };
    const { unmount } = renderHook(() => useSandboxCapability(permission));
    await act(async () => {});
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(permission.sandboxCapability).toHaveBeenCalledTimes(1);
  });
});
