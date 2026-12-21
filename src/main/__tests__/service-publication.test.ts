import { describe, expect, it, vi } from "vitest";
import type { AppServices } from "../../boot/types.js";

describe("service publication", () => {
  it("refuses publication until boot has bound synchronous shutdown", async () => {
    vi.resetModules();
    await import("../app-quit.js");
    const state = await import("../app-state.js");
    const services = {} as AppServices;
    expect(() => state.setServices(services)).toThrow("Service shutdown is not bound");
    expect(state.getServices()).toBeNull();
    await import("../../desktop-boot.js");
    state.setServices(services);
    expect(state.getServices()).toBe(services);
    state.setServices(null);
  });
});
