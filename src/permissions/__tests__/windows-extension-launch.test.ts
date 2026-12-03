import { describe, expect, it } from "vitest";
import { admitWindowsExtensionStart, type WindowsExtensionAdmissionInput } from "../windows-extension-launch.js";

const definition = Object.freeze({ componentId: "fixture" });
const platformCause = { kind: "unsupported-isolation-backend", code: "mxc-base-container-unavailable" } as const;
const optionalLocalStart = {
  definition,
  ownerPresent: true,
  origin: "local-desktop",
  isolation: "optional",
  component: "mcp-stdio",
  confinedAncestor: false,
  liveDeny: false,
  backend: { kind: "unsupported", cause: platformCause, current: true, helperHealthy: true },
} satisfies WindowsExtensionAdmissionInput<unknown, unknown, typeof definition>;

describe("Windows extension start admission", () => {
  it("admits exact host approval for a completed supported incompatibility code", () => {
    expect(admitWindowsExtensionStart(optionalLocalStart)).toEqual({ route: "ordinary-windows", cause: platformCause, definition });
  });

  it.each([
    { isolation: "required" }, { confinedAncestor: true }, { component: "process-kind" }, { component: "worker" },
    { origin: "remote" }, { origin: "headless" }, { origin: "scheduled" }, { origin: "unattended" },
    { ownerPresent: false }, { liveDeny: true },
    { backend: { ...optionalLocalStart.backend, current: false } },
    { backend: { ...optionalLocalStart.backend, helperHealthy: false } },
    { backend: { kind: "refused" } },
  ] as const)("refuses ordinary launch with %j", override => {
    expect(admitWindowsExtensionStart({ ...optionalLocalStart, ...override }).route).toBe("deny");
  });

  it("keeps a proven MXC plan ahead of host approval", () => {
    const plan = Object.freeze({ holder: "fixture" });
    expect(admitWindowsExtensionStart({ ...optionalLocalStart, backend: { kind: "mxc", plan } })).toEqual({ route: "mxc", plan });
  });
});
