import { describe, expect, it } from "vitest";
import { buildMxcConfinedChildRequest, type MxcConfinedChildRequestInput } from "../mxc-confined-child-request.js";
import { MXC_FIXTURE_BOOTSTRAP, MXC_FIXTURE_IMAGE_IDENTITY } from "../../__tests__/support/mxc-supervisor.js";
import { parseMxcHolderCommand } from "../mxc-holder-command.js";
import { requireMxcHolderRequest } from "../mxc-extension-request.js";
import { WINDOWS_COMMAND_LINE_LIMIT, windowsCommandLine } from "../../shared/windows-command-line.js";

function input(): MxcConfinedChildRequestInput {
  return {
    bootstrap: MXC_FIXTURE_BOOTSTRAP, imageIdentity: MXC_FIXTURE_IMAGE_IDENTITY,
    command: "C:\\runtime\\runtime.exe", args: ["D:\\staging\\entry.js", "", "a b", 'a"b', "tail\\"],
    cwd: "D:\\staging", home: "D:\\staging\\home", temp: "D:\\staging\\temp",
    grants: { readwrite: ["D:\\staging"], readonly: ["C:\\runtime", "C:\\Windows", MXC_FIXTURE_BOOTSTRAP], denied: ["D:\\staging\\private"] },
    baseEnv: { SYSTEMROOT: "C:\\Windows", LOCALAPPDATA: "C:\\profile\\AppData\\Local", ELECTRON_RUN_AS_NODE: "1" },
    proxyUrl: "http://127.0.0.1:43210",
  };
}

describe("per-holder native request", () => {
  it("splits enumeration from file reads only inside the admitted Bun component", () => {
    const spec = input();
    const root = `D:\\ave\\runtime\\local-generations\\${"a".repeat(64)}\\component-0`;
    const files = [`${root}\\entry.js`, `${root}\\lib\\value.js`];
    const grants = { ...spec.grants, readonly: [...spec.grants.readonly, root] };
    const launch = { ...spec, command: "C:\\runtime\\bun.exe", args: [files[0]], cwd: root, grants, bunComponent: { root, files } };
    const request = buildMxcConfinedChildRequest(launch);
    expect(request.containment).toMatchObject({ config: { filesystem: { enumeratePaths: [root] } } });
    expect(request.filesystem).toMatchObject({ readonlyPaths: [...grants.readonly, ...files], readwritePaths: grants.readwrite });
    for (const change of [
      { command: "C:\\runtime\\node.exe" },
      { grants: spec.grants },
      { grants: { ...grants, denied: [files[1]] } },
      { grants: { ...grants, readwrite: [...grants.readwrite, `${root}\\lib`] } },
      ...[[], [`${root}-extra\\other.js`], [`${root}\\..\\secret`], [`${root}\\file:stream`]].map(paths =>
        ({ bunComponent: { root, files: paths } })),
    ]) expect(() => buildMxcConfinedChildRequest({ ...launch, ...change })).toThrow();
  });

  it("keeps cross-volume content grants without granting enumeration", () => {
    const spec = input();
    const dataOnlyDirectory = "E:\\profile\\mcp-data\\own";
    const request = buildMxcConfinedChildRequest({ ...spec, dataOnlyDirectory,
      grants: { ...spec.grants, readwrite: [...spec.grants.readwrite, dataOnlyDirectory] } });
    expect(request.filesystem).toEqual({
      readonlyPaths: spec.grants.readonly,
      readwritePaths: [...spec.grants.readwrite, dataOnlyDirectory],
      deniedPaths: spec.grants.denied,
      clearPolicyOnExit: true,
    });
    expect(request.containment).toEqual({ type: "processcontainer", config: { filesystem: { enumeratePaths: [] } } });
  });

  it.each([
    ["readonly", "E:\\profile"],
    ["readonly", "E:\\profile\\mcp-data"],
    ["readonly", "E:\\profile\\mcp-data\\sibling"],
    ["readonly", "E:\\profile\\mcp-data\\own"],
    ["readwrite", "E:\\profile"],
    ["readwrite", "E:\\profile\\mcp-data"],
    ["readwrite", "E:\\profile\\mcp-data\\sibling"],
  ] as const)("refuses overlapping %s policy for %s", (rank, path) => {
    const spec = input();
    const dataOnlyDirectory = "E:\\profile\\mcp-data\\own";
    const grants = { ...spec.grants, readwrite: [...spec.grants.readwrite, dataOnlyDirectory] };
    const overlapping = { ...grants, [rank]: [...grants[rank], path] };
    expect(() => buildMxcConfinedChildRequest({ ...spec, dataOnlyDirectory, grants: overlapping })).toThrow(/marketplace data isolation/);
  });

  it("keeps UI enabled and endpoint scoping with an empty enumeration policy", () => {
    const request = buildMxcConfinedChildRequest(input());
    expect(request.ui).toEqual({ disable: false, clipboard: "none", allowInputInjection: false });
    expect(request.network).toEqual({ egress: { default: "deny" }, ingress: { default: "allow", hostLoopback: "allow" },
      runtimeConfig: { networkProxy: input().proxyUrl } });
    expect(request.containment).toEqual({ type: "processcontainer", config: { filesystem: { enumeratePaths: [] } } });
    expect(request.filesystem?.readonlyPaths).toEqual(input().grants.readonly);
    expect(request.filesystem?.clearPolicyOnExit).toBe(true);
    expect(requireMxcHolderRequest(request)).toEqual({
      bootstrap: MXC_FIXTURE_BOOTSTRAP, imageIdentity: MXC_FIXTURE_IMAGE_IDENTITY, originalImage: input().command,
      originalLine: 'C:\\runtime\\runtime.exe D:\\staging\\entry.js "" "a b" "a\\"b" tail\\',
    });
    expect(request).not.toHaveProperty("telemetry");
    expect(request).not.toHaveProperty("timeoutMs");
  });

  it("round-trips the holder image identity and preserves the original arguments verbatim", () => {
    const spec = { ...input(), command: "C:\\runtime\\runtime with spaces.exe", args: ["", "a b\\", 'a\\"b', "한글", "&|<>^%"] };
    const request = buildMxcConfinedChildRequest(spec);
    const original = windowsCommandLine(spec.command, spec.args);
    expect(request.command).toBe(`${windowsCommandLine(MXC_FIXTURE_BOOTSTRAP, ["--mxc-holder", "--image-id", spec.imageIdentity])} ${original}`);
    expect(parseMxcHolderCommand(request.command)).toEqual({
      bootstrap: spec.bootstrap, imageIdentity: spec.imageIdentity, originalImage: spec.command, originalLine: original,
    });
    request.command = request.command.replace(" --mxc-holder ", "  --mxc-holder ");
    expect(() => requireMxcHolderRequest(request)).toThrow(/bootstrap request/);
  });

  it.each([
    ["missing option and token", ""],
    ["missing token", "--image-id "],
    ["short token", `--image-id ${"a".repeat(47)} `],
    ["long token", `--image-id ${"a".repeat(49)} `],
    ["uppercase token", `--image-id ${"A".repeat(48)} `],
    ["non-hex token", `--image-id ${"g".repeat(48)} `],
    ["quoted token", `--image-id "${"a".repeat(48)}" `],
  ])("refuses a holder command with %s", (_label, option) => {
    const spec = input();
    const prefix = windowsCommandLine(spec.bootstrap, ["--mxc-holder"]);
    expect(parseMxcHolderCommand(`${prefix} ${option}${windowsCommandLine(spec.command, spec.args)}`)).toBeUndefined();
  });

  it("requires the exact helper leaf and refuses a hard deny over it", () => {
    const spec = input();
    const parent = MXC_FIXTURE_BOOTSTRAP.slice(0, MXC_FIXTURE_BOOTSTRAP.lastIndexOf("\\"));
    const request = buildMxcConfinedChildRequest(spec);
    expect(request.filesystem?.readonlyPaths?.filter(path => path.startsWith(parent))).toEqual([MXC_FIXTURE_BOOTSTRAP]);
    const readonly = spec.grants.readonly.filter(path => path !== MXC_FIXTURE_BOOTSTRAP);
    expect(() => buildMxcConfinedChildRequest({ ...spec, grants: { ...spec.grants, readonly: [...readonly, parent] } })).toThrow(/bootstrap request/);
    expect(() => buildMxcConfinedChildRequest({ ...spec, grants: { ...spec.grants, denied: [parent] } })).toThrow(/denied path/);
  });

  it("counts the complete wrapper against the UTF-16 command-line limit", () => {
    const spec = input();
    const prefix = buildMxcConfinedChildRequest({ ...spec, args: [] }).command.length;
    const arg = "x".repeat(WINDOWS_COMMAND_LINE_LIMIT - prefix - 2);
    expect(buildMxcConfinedChildRequest({ ...spec, args: [arg] }).command.length + 1).toBe(WINDOWS_COMMAND_LINE_LIMIT);
    expect(() => buildMxcConfinedChildRequest({ ...spec, args: [`${arg}x`] })).toThrow(/process limit/);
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
    const first = buildMxcConfinedChildRequest(input());
    const spec = input();
    const second = buildMxcConfinedChildRequest({ ...spec, cwd: "E:\\other", home: "E:\\other\\home", temp: "E:\\other\\temp",
      grants: { ...spec.grants, readwrite: ["E:\\other"] } });
    expect(second.filesystem?.readwritePaths).not.toContain("D:\\staging");
    first.filesystem!.readwritePaths!.push("D:\\unrelated");
    expect(input().grants.readwrite).toEqual(["D:\\staging"]);
  });
});
