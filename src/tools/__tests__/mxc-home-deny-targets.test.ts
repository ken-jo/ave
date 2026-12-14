import { afterEach, describe, expect, it } from "vitest";

import { homedir } from "node:os";
import { setLocale } from "../../i18n/runtime.js";
import { mxcLauncherBackendCause, parseMxcLauncherBackendError } from "../../permissions/mxc-windows.js";

const launcherRefusal = (message: string) => `\n${JSON.stringify({ error: { code: "backend_error", message } })}\n`;
const REFUSAL_MESSAGE = "CreateProcessSecurityEnvironment failed (HRESULT = 0x8007000e)";

describe("container launcher backend cause", () => {
  afterEach(() => setLocale("en"));

  it.each([-1, 0xffffffff])("reads the message and normalized HRESULT with exit code %i", (code) => {
    expect(parseMxcLauncherBackendError(code, launcherRefusal(REFUSAL_MESSAGE), 0)).toEqual({
      hresult: "0x8007000E",
      message: REFUSAL_MESSAGE,
    });
  });

  it("redacts the home path before bounding the message", () => {
    const prefix = `${"x".repeat(492)} `;
    const refusal = launcherRefusal(`${prefix}${homedir()}/container ${REFUSAL_MESSAGE}`);
    expect(parseMxcLauncherBackendError(-1, refusal, 0)).toEqual({
      hresult: "0x8007000E",
      message: `${prefix}[home]/`,
    });
  });

  it("rejects non-matching messages", () => {
    expect(parseMxcLauncherBackendError(-1, "HRESULT = 0x80070005", 0)).toBeUndefined();
    expect(parseMxcLauncherBackendError(-1, '{"error":{"code":"other","message":"x (HRESULT = 0x80070005)"}}', 0)).toBeUndefined();
    expect(parseMxcLauncherBackendError(-1, '{"error":{"code":"backend_error","message":5}}', 0)).toBeUndefined();
    expect(parseMxcLauncherBackendError(-1, launcherRefusal("x (HRESULT = 0x8007)"), 0)).toBeUndefined();
  });

  it("ignores a backend error line that a started workload could have written", () => {
    const refusal = launcherRefusal(REFUSAL_MESSAGE);
    expect(parseMxcLauncherBackendError(null, refusal, 0)).toBeUndefined();
    expect(parseMxcLauncherBackendError(0, refusal, 0)).toBeUndefined();
    expect(parseMxcLauncherBackendError(1, refusal, 0)).toBeUndefined();
    expect(parseMxcLauncherBackendError(-1, refusal, 3)).toBeUndefined();
    expect(parseMxcLauncherBackendError(-1, `started\n${refusal}`, 0)).toBeUndefined();
    expect(parseMxcLauncherBackendError(-1, refusal.repeat(2), 0)).toBeUndefined();
  });

  it("names a fixed cause in each language", () => {
    setLocale("ko");
    expect(mxcLauncherBackendCause("0x80070005")).toBe("격리 실행 환경을 만들 권한이 없습니다 (0x80070005).");
    setLocale("en");
    expect(mxcLauncherBackendCause("0x80070005")).toBe("The isolated environment could not be created: permission was denied (0x80070005).");
    expect(mxcLauncherBackendCause("0x80070003")).toContain("a path it needs was not found (0x80070003)");
    expect(mxcLauncherBackendCause("0x8007000E")).toBe("The isolated environment could not be created (0x8007000E).");
  });
});
