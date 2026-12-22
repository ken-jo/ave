import { describe, expect, it } from "vitest";
import { createMxcExtensionRequest, createMxcHolderRequest } from "../../__tests__/support/mxc-supervisor.js";
import { assertMxcExtensionRequest, requireMxcHolderRequest } from "../mxc-extension-request.js";
import { MxcProcessContractError } from "../mxc-extension-errors.js";

describe("sealed extension request boundary", () => {
  it("accepts the fixed UI-enabled, endpoint-scoped request without widening paths", () => {
    const request = createMxcExtensionRequest(), before = JSON.stringify(request);
    expect(() => assertMxcExtensionRequest(request)).not.toThrow();
    expect(JSON.stringify(request)).toBe(before);
    expect(request.filesystem?.readonlyPaths).not.toContain("C:\\");
  });

  it.each(["ui", "telemetry", "inheritance", "backend", "cwd", "drive-root", "proxy", "environment", "enumeration"])("rejects invalid %s policy", (which) => {
    const request = createMxcExtensionRequest();
    switch (which) {
      case "ui": request.ui!.disable = true; break;
      case "telemetry": Object.assign(request, { telemetry: {} }); break;
      case "inheritance": request.inheritDefaultEnvironment = true; break;
      case "backend": request.containment = { type: "process" }; break;
      case "cwd": request.workingDirectory = "D:\\outside"; break;
      case "drive-root": {
        const paths = request.filesystem?.readonlyPaths;
        if (paths === undefined) throw new Error("Expected fixture read-only paths");
        paths.push("C:\\");
        break;
      }
      case "proxy": request.network!.runtimeConfig!.networkProxy = "http://example.test:80"; break;
      case "environment": request.environment!.MXC_FFI_DIR = "C:\\override"; break;
      case "enumeration": if (request.containment?.type === "processcontainer") delete request.containment.config!.filesystem!.enumeratePaths; break;
    }
    expect(() => assertMxcExtensionRequest(request)).toThrow(MxcProcessContractError);
  });

  it.each(["C:\\", "C:\\profile\\mcp-data", "C:\\profile\\mcp-data\\own"])("rejects enumeration of %s", (path) => {
    const request = createMxcExtensionRequest();
    const paths = request.filesystem?.readonlyPaths;
    if (paths === undefined) throw new Error("Expected fixture read-only paths");
    paths.push("C:\\profile\\mcp-data\\own");
    if (request.containment?.type !== "processcontainer") throw new Error("Expected a process container fixture");
    request.containment.config!.filesystem!.enumeratePaths = [path];
    expect(() => assertMxcExtensionRequest(request)).toThrow(MxcProcessContractError);
  });

  it.each(["MXC_BIN_DIR", "mxc_bin_dir"])("rejects a native binary-directory override named %s", (name) => {
    const request = createMxcExtensionRequest();
    request.environment![name] = "C:\\override";
    expect(() => assertMxcExtensionRequest(request)).toThrow(MxcProcessContractError);
  });

});

it("accepts a browser automation server's persistent HOME and separate disposable temp only for an approved MCP holder", () => {
  const request = createMxcHolderRequest("C:\\Ave\\runtime.exe");
  const home = "C:\\Profile\\mcp-profiles\\0123456789abcdef0123456789abcdef\\home";
  const temp = "C:\\Ave\\staging\\0123456789abcdef0123456789abcdef\\temp";
  const env = request.environment;
  const writes = request.filesystem?.readwritePaths;
  if (!env || !writes) throw new Error("Expected the holder environment and write grants");
  Object.assign(env, { TEMP: temp, TMP: temp, TMPDIR: temp, HOME: home, LOCALAPPDATA: home });
  writes.push(home);
  expect(() => requireMxcHolderRequest(request)).toThrow(MxcProcessContractError);
  request.command = request.command.replace(" --mxc-holder ", " --mxc-mcp-holder ");
  expect(requireMxcHolderRequest(request)).toMatchObject({ ownerApprovedMcp: true });
});
