import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { setLocale } from "../../i18n/runtime.js";
import { mxcLauncherBackendCause, mxcLauncherBackendHresult } from "../../permissions/mxc-windows.js";
import { materializeHomeDenyTargets } from "../../permissions/sandbox-process-home.js";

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

describe.runIf(process.platform === "win32")("container HOME deny targets", () => {
  const roots: string[] = [];
  afterEach(async () => { for (const root of roots.splice(0)) await cleanupTmpDir(root); });
  const fixture = () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "ave-home-deny-")));
    roots.push(base);
    const home = join(base, "home");
    mkdirSync(home);
    return { base, home };
  };

  it("creates each missing target inside the HOME as an empty directory, missing parents included", () => {
    const { base, home } = fixture();
    const outside = join(base, "project", ".vscode");
    const created = materializeHomeDenyTargets(home, [
      join(home, ".vscode"), join(home, ".config", "git"), join(home.toUpperCase(), ".agents"), outside, join(home, "*.npmrc"), home,
    ]);
    expect(created).toEqual([join(home, ".vscode"), join(home, ".config"), join(home, ".config", "git"), join(home, ".agents")]);
    for (const path of created) expect(lstatSync(path).isDirectory()).toBe(true);
    expect(existsSync(join(base, "project"))).toBe(false);
    expect(materializeHomeDenyTargets(home, [join(home, ".vscode")])).toEqual([]);
  });

  it("keeps an existing file target and refuses a link or a file on the way", () => {
    const { base, home } = fixture();
    writeFileSync(join(home, ".bashrc"), "");
    expect(materializeHomeDenyTargets(home, [join(home, ".bashrc")])).toEqual([]);
    expect(() => materializeHomeDenyTargets(home, [join(home, ".bashrc", "x")])).toThrow("not a plain directory");
    mkdirSync(join(base, "elsewhere"));
    symlinkSync(join(base, "elsewhere"), join(home, ".config"), "junction");
    expect(() => materializeHomeDenyTargets(home, [join(home, ".config", "git")])).toThrow("not a plain directory");
    expect(existsSync(join(base, "elsewhere", "git"))).toBe(false);
  });
});
