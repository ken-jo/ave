import { win32 as winPath } from "node:path";
import { describe, expect, it } from "vitest";
import { buildMxcConfinedChildRequest, type MxcConfinedChildRequestInput } from "../mxc-confined-child-request.js";

function input(): MxcConfinedChildRequestInput {
  const stagingRoot = "D:\\mxc-runtime\\staging\\0123456789abcdef0123456789abcdef\\w";
  return {
    command: "C:\\runtime\\runtime.exe", args: ["D:\\staging\\entry.js", "", "a b", 'a"b', "tail\\"],
    stagingRoot, cwd: stagingRoot, home: stagingRoot + "\\home", temp: stagingRoot + "\\temp",
    grants: { readwrite: [stagingRoot], readonly: ["C:\\runtime", "C:\\Windows"], denied: [stagingRoot + "\\private"] },
    baseEnv: { SYSTEMROOT: "C:\\Windows", LOCALAPPDATA: "C:\\profile\\AppData\\Local", ELECTRON_RUN_AS_NODE: "1" },
    proxyUrl: "http://127.0.0.1:43210",
  };
}

describe("per-holder native request", () => {

  it("keeps cross-volume content grants and enumerates only the holder's private parent", () => {
    const spec = input();
    const dataOnlyDirectory = "E:\\profile\\mcp-data\\own";
    const request = buildMxcConfinedChildRequest({ ...spec, dataOnlyDirectory,
      grants: { ...spec.grants, readonly: [...spec.grants.readonly, dataOnlyDirectory] } });
    expect(request.filesystem).toEqual({
      readonlyPaths: [...spec.grants.readonly, dataOnlyDirectory],
      readwritePaths: spec.grants.readwrite,
      deniedPaths: spec.grants.denied,
      clearPolicyOnExit: true,
    });
    expect(request.containment).toEqual({ type: "processcontainer", config: { filesystem: { enumeratePaths: [winPath.dirname(spec.stagingRoot!)] } } });
  });

  it.each([
    ["readonly", "E:\\profile"],
    ["readonly", "E:\\profile\\mcp-data"],
    ["readonly", "E:\\profile\\mcp-data\\sibling"],
    ["readwrite", "E:\\profile\\mcp-data\\own"],
  ] as const)("refuses overlapping %s policy for %s", (rank, path) => {
    const spec = input();
    const dataOnlyDirectory = "E:\\profile\\mcp-data\\own";
    const grants = { ...spec.grants, readonly: [...spec.grants.readonly, dataOnlyDirectory] };
    const overlapping = { ...grants, [rank]: [...grants[rank], path] };
    expect(() => buildMxcConfinedChildRequest({ ...spec, dataOnlyDirectory, grants: overlapping })).toThrow(/marketplace data isolation/);
  });

  it("keeps UI, endpoint scoping and empty enumeration without a staging grant", () => {
    const spec = input();
    const request = buildMxcConfinedChildRequest({ ...spec, stagingRoot: undefined,
      grants: { ...spec.grants, readwrite: [spec.home, spec.temp] }, cwd: spec.home });
    expect(request.ui).toEqual({ disable: false, clipboard: "none", allowInputInjection: false });
    expect(request.network).toEqual({ egress: { default: "deny" }, ingress: { default: "allow", hostLoopback: "allow" },
      runtimeConfig: { networkProxy: input().proxyUrl } });
    expect(request.containment).toEqual({ type: "processcontainer", config: { filesystem: { enumeratePaths: [] } } });
    expect(request.filesystem?.readonlyPaths).toEqual(input().grants.readonly);
    expect(request.filesystem?.clearPolicyOnExit).toBe(true);
    expect(request.command).toBe('C:\\runtime\\runtime.exe D:\\staging\\entry.js "" "a b" "a\\"b" tail\\');
    expect(request).not.toHaveProperty("telemetry");
    expect(request).not.toHaveProperty("timeoutMs");
  });

  it("strips secrets and proxy overrides and gives the holder its own home and temp", () => {
    const spec = input();
    const request = buildMxcConfinedChildRequest({ ...spec, baseEnv: { ...spec.baseEnv,
      PROVIDER_API_KEY: "secret", HTTP_PROXY: "http://evil.test", NODE_OPTIONS: "--require=evil",
      MXC_FFI_DIR: "C:\\override", USERPROFILE: "C:\\host", HOME: "C:\\host", TEMP: "C:\\host", PWD: "C:\\host",
      APPDATA: "C:\\profile\\AppData\\Roaming",
    }, holderEnv: { APPDATA: "C:\\holder\\Roaming", LOCALAPPDATA: "C:\\holder\\Local" } });
    // LOCALAPPDATA is container-owned too: Windows derives the AppContainer TEMP from it.
    expect(request.environment).toMatchObject({ HOME: spec.home, USERPROFILE: spec.home, APPDATA: spec.home, LOCALAPPDATA: spec.home,
      TEMP: spec.temp, TMP: spec.temp, PWD: spec.cwd, ELECTRON_RUN_AS_NODE: "1" });
    for (const host of ["C:\\profile\\AppData\\Local", "C:\\profile\\AppData\\Roaming", "C:\\holder\\Roaming", "C:\\holder\\Local"]) {
      expect(Object.values(request.environment!)).not.toContain(host);
    }
    for (const key of ["PROVIDER_API_KEY", "HTTP_PROXY", "NODE_OPTIONS", "MXC_FFI_DIR"]) expect(request.environment).not.toHaveProperty(key);
    expect(request.inheritDefaultEnvironment).toBe(false);
  });

  it("carries the holder's host-owned variables, leaving wrapper and container-owned keys alone", () => {
    const spec = input();
    const request = buildMxcConfinedChildRequest({ ...spec, holderEnv: {
      AVE_HOOK_TYPE: "pre", PLUGIN_DATA: "D:\\staging\\data", FS_TOKEN: "k", LANG: "ko_KR.UTF-8",
      HTTP_PROXY: "http://evil.test", HOME: "C:\\host", TEMP: "C:\\host", PWD: "C:\\host",
    } });
    expect(request.environment).toMatchObject({ AVE_HOOK_TYPE: "pre", PLUGIN_DATA: "D:\\staging\\data", FS_TOKEN: "k",
      LANG: "ko_KR.UTF-8", HOME: spec.home, TEMP: spec.temp, PWD: spec.cwd });
    expect(request.environment).not.toHaveProperty("HTTP_PROXY");
  });

  it("refuses duplicate or loader-override holder variables", () => {
    expect(() => buildMxcConfinedChildRequest({ ...input(), holderEnv: { Token: "a", TOKEN: "b" } })).toThrow("duplicate");
    expect(() => buildMxcConfinedChildRequest({ ...input(), holderEnv: { NODE_OPTIONS: "--require=x" } })).toThrow();
  });

  it.each(["command", "cwd", "home", "temp"] as const)("refuses unadmitted %s without widening", (field) => {
    const spec = input();
    const bad = field === "command" ? "E:\\outside\\runtime.exe" : "E:\\outside";
    const before = JSON.stringify(spec.grants);
    expect(() => buildMxcConfinedChildRequest({ ...spec, [field]: bad })).toThrow();
    expect(JSON.stringify(spec.grants)).toBe(before);
  });

  it.each(["runner.cmd", "C:\\runtime\\runner.bat", "powershell", "C:\\runtime\\bad\0.exe"])("refuses non-native executable %s", (command) => {
    expect(() => buildMxcConfinedChildRequest({ ...input(), command })).toThrow();
  });

  it("refuses missing runtime variables and command controls", () => {
    expect(() => buildMxcConfinedChildRequest({ ...input(), baseEnv: {} })).toThrow();
    expect(() => buildMxcConfinedChildRequest({ ...input(), args: ["hello\nworld"] })).toThrow();
  });

  it("copies immutable policy arrays and never grants another holder's roots", () => {
    const spec = input();
    const first = buildMxcConfinedChildRequest(spec);
    const stagingRoot = "E:\\mxc-runtime\\staging\\fedcba9876543210fedcba9876543210\\w";
    const home = stagingRoot + "\\home";
    const second = buildMxcConfinedChildRequest({ ...spec, stagingRoot, cwd: stagingRoot, home, temp: stagingRoot + "\\temp",
      grants: { ...spec.grants, readwrite: [stagingRoot] } });
    expect(second.filesystem?.readwritePaths).toEqual([stagingRoot]);
    expect(second.containment).toEqual({ type: "processcontainer", config: { filesystem: { enumeratePaths: [winPath.dirname(stagingRoot)] } } });
    first.filesystem!.readwritePaths!.push("D:\\unrelated");
    expect(spec.grants.readwrite).toEqual([spec.stagingRoot]);
  });
});
