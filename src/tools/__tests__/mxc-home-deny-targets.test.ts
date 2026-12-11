import { afterEach, describe, expect, it } from "vitest";

import { setLocale } from "../../i18n/runtime.js";
import { mxcLauncherBackendCause, mxcLauncherBackendHresult } from "../../permissions/mxc-windows.js";

const launcherRefusal = (hresult: string) =>
  `\n{"error":{"code":"backend_error","message":"failed to create the process security environment: CreateProcessSecurityEnvironment failed (HRESULT = ${hresult})"}}\n`;

describe("container launcher backend cause", () => {
  afterEach(() => setLocale("en"));

  it("reads only the HRESULT of the launcher's backend error", () => {
    expect(mxcLauncherBackendHresult(4294967295, launcherRefusal("0x80070005"), 0)).toBe("0x80070005");
    expect(mxcLauncherBackendHresult(-1, launcherRefusal("0x80070003"), 0)).toBe("0x80070003");
    expect(mxcLauncherBackendHresult(0, launcherRefusal("0x80070005"), 0)).toBeUndefined();
    expect(mxcLauncherBackendHresult(4294967295, "HRESULT = 0x80070005", 0)).toBeUndefined();
    expect(mxcLauncherBackendHresult(4294967295, '{"error":{"code":"other","message":"x (HRESULT = 0x80070005)"}}', 0)).toBeUndefined();
    expect(mxcLauncherBackendHresult(4294967295, '{"error":{"code":"backend_error","message":"C:\\\\x (HRESULT = 0x8007)"}}', 0)).toBeUndefined();
  });

  it("ignores a backend error line that a started workload could have written", () => {
    expect(mxcLauncherBackendHresult(1, launcherRefusal("0x80070005"), 0)).toBeUndefined();
    expect(mxcLauncherBackendHresult(4294967295, launcherRefusal("0x80070005"), 3)).toBeUndefined();
    expect(mxcLauncherBackendHresult(4294967295, `started\n${launcherRefusal("0x80070005")}`, 0)).toBeUndefined();
    expect(mxcLauncherBackendHresult(4294967295, launcherRefusal("0x80070005").repeat(2), 0)).toBeUndefined();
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
